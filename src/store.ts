import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { parse, stringify } from 'yaml'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { StoredConfig, readConfig, readSessionOverrides, quickFields, type LiveConfig } from './config.js'
import { defaults, type Options, type SessionOverrides, type SettingsPathOp } from './options.js'

export const namespace = 'prompt-translation'
export interface NamespaceDocument {
  ns: string
  value: Partial<Options> & { sessionOverrides?: SessionOverrides }
  revision: number
}
export interface DescribeValue { namespaces: NamespaceDocument[]; writable: boolean }

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'settings/rejected': { readonly ns: string }
    'settings/conflict': { readonly ns: string; readonly expected: number; readonly actual: number }
  }
}

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const QUICK_FIELD_SET: ReadonlySet<string> = new Set(quickFields)

/**
 * Validate the raw sessionOverrides dictionary before StoredConfig merges unknown keys
 * (Schemastery's object merge keeps extra keys, which could otherwise override Options
 * fields such as apiKey in read() and leak them through describe()).
 */
function sanitizeOverrides(raw: unknown): SessionOverrides {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('sessionOverrides 必须是对象')
  const clean: SessionOverrides = {}
  for (const key of Object.keys(raw)) {
    if (RESERVED_KEYS.has(key)) throw new Error(`不支持的会话配置键：${key}`)
    const entry: unknown = Reflect.get(raw, key)
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`会话 ${key} 的快捷配置必须是对象`)
    const extra = Object.keys(entry).filter(field => !QUICK_FIELD_SET.has(field))
    if (extra.length > 0) throw new Error(`会话 ${key} 包含不支持的快捷配置字段：${extra.join(', ')}`)
    const value: Record<string, unknown> = {}
    for (const field of quickFields) {
      if (Object.hasOwn(entry, field)) value[field] = Reflect.get(entry, field)
    }
    clean[key] = value as SessionOverrides[string]
  }
  return clean
}

function cloneOverrides(overrides: SessionOverrides | undefined): SessionOverrides {
  const clean: SessionOverrides = {}
  if (!overrides) return clean
  for (const key of Object.keys(overrides)) {
    if (!RESERVED_KEYS.has(key) && Object.hasOwn(overrides, key)) clean[key] = overrides[key]!
  }
  return clean
}

/** Resolve the independent user file; tests and launchers isolate it with DSH_HOME. */
export function defaultStorePath(): string {
  const base = process.env.DSH_HOME?.trim()
  return resolve(base || join(homedir(), '.dsh'), 'prompt-translation.yml')
}

/** Lifecycle-owned YAML configuration with complete Session quick snapshots. */
export class TranslationStore {
  private options: Options
  private overrides: SessionOverrides = {}
  private currentRevision = 0

  constructor(readonly path: string, fallback: Partial<LiveConfig> = {}) {
    this.options = readConfig(fallback)
    if (!existsSync(path)) return
    const parsed: unknown = parse(readFileSync(path, 'utf8'))
    if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
      throw new Error('翻译配置文件必须是 YAML 对象')
    }
    const record = (parsed ?? {}) as Record<string, unknown>
    const stored = StoredConfig({ ...record, sessionOverrides: sanitizeOverrides(record.sessionOverrides) })
    this.options = readConfig(stored)
    this.overrides = cloneOverrides(readSessionOverrides(stored))
  }

  get revision(): number { return this.currentRevision }

  /** Read the global defaults or one Session's effective options. */
  read(sessionId?: string): Options {
    const override = sessionId !== undefined && Object.hasOwn(this.overrides, sessionId) ? this.overrides[sessionId] : undefined
    return override ? { ...this.options, ...override } : { ...this.options }
  }

  /** Return a redacted Settings-like view for the browser. */
  describe(): DescribeValue {
    return {
      writable: true,
      namespaces: [{
        ns: namespace,
        value: { ...this.options, apiKey: '', sessionOverrides: cloneOverrides(this.overrides) },
        revision: this.currentRevision,
      }],
    }
  }

  /** Validate and atomically persist path edits without restating secrets. */
  mutate(ops: readonly SettingsPathOp[], expectedRevision: number): void {
    if (expectedRevision !== this.currentRevision) {
      throw new RemoteError('settings/conflict', '翻译配置已被其他修改更新，请重试', {
        ns: namespace, expected: expectedRevision, actual: this.currentRevision,
      })
    }
    if (ops.length === 0) return
    let options = { ...this.options }
    let overrides = cloneOverrides(this.overrides)
    for (const op of ops) {
      if (!op || op.op !== 'set' || !Array.isArray(op.path)) {
        throw new RemoteError('settings/rejected', '不支持的翻译配置操作', { ns: namespace })
      }
      if (op.path[0] === 'sessionOverrides' && op.path.length === 2 && typeof op.path[1] === 'string' && op.path[1]) {
        let sanitized: SessionOverrides
        try {
          sanitized = sanitizeOverrides({ [op.path[1]]: op.value })
        } catch (error) {
          throw new RemoteError('settings/rejected', error instanceof Error ? error.message : '会话快捷配置无效', { ns: namespace })
        }
        overrides = { ...overrides, [op.path[1]]: sanitized[op.path[1]]! }
      } else if (op.path.length === 1 && Object.hasOwn(defaults, op.path[0]!)) {
        options = { ...options, [op.path[0]!]: op.value }
      } else {
        throw new RemoteError('settings/rejected', `不支持的翻译配置路径：${op.path.join('.')}`, { ns: namespace })
      }
    }
    let stored
    try {
      stored = StoredConfig({ ...options, sessionOverrides: overrides })
    } catch (error) {
      throw new RemoteError('settings/rejected', error instanceof Error ? error.message : '翻译配置无效', { ns: namespace })
    }
    const nextOptions = readConfig(stored)
    const nextOverrides = cloneOverrides(readSessionOverrides(stored))
    this.persist(nextOptions, nextOverrides)
    this.options = nextOptions
    this.overrides = nextOverrides
    this.currentRevision += 1
  }

  private persist(options: Options, overrides: SessionOverrides): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, stringify({ ...options, sessionOverrides: overrides }), { flag: 'wx', mode: 0o600 })
      renameSync(temporary, this.path)
      chmodSync(this.path, 0o600)
    } finally {
      try { unlinkSync(temporary) } catch {}
    }
  }
}
