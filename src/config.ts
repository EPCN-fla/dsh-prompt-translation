import Schema from '@deepseek-ai/schemastery'
import { languages, defaults, type Language, type Options, type SessionOverrides } from './options.js'
export { languages, defaults, type Options, type Language } from './options.js'
const lang = Object.keys(languages) as Language[]
const targetLang = lang.filter((x): x is Exclude<Language, 'auto'> => x !== 'auto')
// Composition config is static fallback only; user edits persist in prompt-translation.yml.
// Non-volatile fields keep Host Settings from serving a second profile-patch form.
const field = <T>(schema: Schema<T>, description: string) => schema.description(description)
const QuickConfig = Schema.object({
  enabled: Schema.boolean().required(),
  source: Schema.union(lang).required(),
  target: Schema.union(targetLang).required(),
})
const fields = {
  enabled: field(Schema.boolean().default(false), '启用翻译'),
  source: field(Schema.union(lang).default('auto'), '原始语言（自动检测）'),
  target: field(Schema.union(targetLang).default('en'), '目标语言'),
  type: field(Schema.union(['traditional', 'agent']).default('traditional'), '翻译类型：传统接口 / 智能体'),
  userPrompt: field(Schema.boolean().default(true), '翻译用户提示词'),
  reasoning: field(Schema.boolean().default(false), '翻译思考内容'),
  output: field(Schema.boolean().default(false), '翻译输出内容'),
  engine: field(Schema.union(['google', 'baidu', 'deepl', 'microsoft']).default('google'), '传统翻译服务'),
  apiKey: field(Schema.string().role('secret').default(''), '翻译 API 密钥（百度为密钥，非 App ID）'),
  appId: field(Schema.string().default(''), '百度 App ID'),
  region: field(Schema.string().default(''), '微软资源区域'),
  deeplFree: field(Schema.boolean().default(true), '使用 DeepL Free API'),
  provider: field(Schema.string().default(''), '已有模型提供商 ID'),
  model: field(Schema.string().default(''), '已有模型 ID'),
  reasoningEffort: field(Schema.string().default(''), '推理强度 ID，空值使用模型默认值'),
  timeoutMs: field(Schema.number().min(1000).max(300000).step(1).default(60000), '翻译超时（毫秒）'),
  maxChars: field(Schema.number().min(100).max(4000).step(1).default(2000), '每次翻译最大 Unicode 字符数'),
}
export type LiveConfig = { [K in keyof Options]: Options[K] | { get(): Options[K] | undefined } } & {
  sessionOverrides?: SessionOverrides | { get(): SessionOverrides | undefined }
}
export interface Config extends Partial<LiveConfig> {}
export const Config = Schema.object(fields)
export type StoredOptions = Options & { sessionOverrides: SessionOverrides }
export const StoredConfig: Schema<Partial<StoredOptions>, StoredOptions> = Schema.object({
  ...fields,
  sessionOverrides: field(Schema.dict(QuickConfig).default({}), '每个会话独立的快捷翻译设置'),
}) as unknown as Schema<Partial<StoredOptions>, StoredOptions>
export const quickFields = ['enabled', 'source', 'target'] as const

/** Read one consistent configuration snapshot for a translation operation. */
export function readConfig(config: Partial<LiveConfig>): Options {
  const result = { ...defaults }
  for (const key of Object.keys(defaults) as (keyof Options)[]) {
    const value = config[key]
    const unwrapped = value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function'
      ? (value as { get(): Options[typeof key] | undefined }).get()
      : value
    if (typeof unwrapped === typeof defaults[key]) Object.assign(result, { [key]: unwrapped })
  }
  return result
}
/** Read the independent file's Session override dictionary. */
export function readSessionOverrides(config: Partial<LiveConfig>): SessionOverrides | undefined {
  const configured = config.sessionOverrides
  const value = configured !== null && configured !== undefined && typeof (configured as { get?: unknown }).get === 'function'
    ? (configured as { get(): SessionOverrides | undefined }).get()
    : configured as SessionOverrides | undefined
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}
/** Resolve global defaults with only the addressed Session's quick choices. */
export function readSessionConfig(config: Partial<LiveConfig>, sessionId: string): Options {
  const result = readConfig(config)
  const overrides = readSessionOverrides(config)
  const override = overrides && Object.hasOwn(overrides, sessionId) ? overrides[sessionId] : undefined
  return override ? { ...result, ...override } : result
}
