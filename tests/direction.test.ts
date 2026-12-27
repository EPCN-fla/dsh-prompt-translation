import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, markAgentLoopRequest, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { apply } from '../src/index.js'
import { StoredConfig, readConfig, readSessionConfig } from '../src/config.js'
import { defaults } from '../src/options.js'
import { detectLanguage, normalizeLanguage } from '../src/direction.js'
import { traditional } from '../src/translation.js'
import { createStorage, stubTypert } from './storage.js'

// DSH 0.2.2 requires the selected model on every pre-step decision.
const targetModelSelection = { modelSelection: { provider: 'fixture', model: 'main' } }

it('normalizes provider detection codes without inventing unknown languages', () => {
  expect(normalizeLanguage('ZH-HANT')).toBe('zh-TW')
  expect(normalizeLanguage('jp')).toBe('ja')
  expect(normalizeLanguage('fra')).toBe('fr')
  expect(normalizeLanguage('unknown')).toBeUndefined()
  expect(normalizeLanguage('auto')).toBeUndefined()
})
it.each([
  ['google', { data: { translations: [{ translatedText: 'x', detectedSourceLanguage: 'zh-CN' }] } }, 'zh-CN'],
  ['baidu', { from: 'zh', trans_result: [{ dst: 'x' }] }, 'zh'],
  ['deepl', { translations: [{ text: 'x', detected_source_language: 'ZH' }] }, 'ZH'],
  ['microsoft', [{ detectedLanguage: { language: 'zh-Hans' }, translations: [{ text: 'x' }] }], 'zh-Hans'],
] as const)('reads %s source detection from provider metadata', async (engine, response, code) => {
  const detected = vi.fn()
  await traditional('你好', { ...defaults, engine, apiKey: 'k', appId: 'id' }, new AbortController().signal, vi.fn().mockResolvedValue(Response.json(response)), detected)
  expect(detected).toHaveBeenCalledWith(code)
})
it('isolates return languages and preserves failed input until a terminal error before main dispatch', async () => {
  const ctx = new Context()
  const calls: GenerateOptions[] = []
  const llm = { async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    calls.push(request)
    const block = request.messages[0]?.content[0]
    const text = block?.type === 'text' ? block.text : ''
    if (text === 'FAIL') throw new Error('translation failed')
    const output = request.system?.startsWith('Detect') ? (text === '你好' ? 'zh' : 'fr') : `translated:${text}`
    yield { type: 'block-end', index: 0, block: { type: 'text', text: output } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  ctx.reflect.provide('llm', llm)
  const config = { ...defaults, enabled: true, type: 'agent' as const, target: 'ja' as const, provider: 'fixture', model: 'translator', reasoning: true, output: true }
  const storage = createStorage(config)
  stubTypert(ctx)
  apply(ctx, config, storage.store)
  const admit = async (id: string, text: string) => {
    const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const decision = await ctx.waterfall('agent/pre-step', { ...targetModelSelection, agent: { session: { id }, ctx } as never, signal: new AbortController().signal, messages: [message], turn: 1, step: 1 }, async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [message] }))
    return { message, decision }
  }
  const main = vi.fn(async function* (): AsyncIterable<StreamChunk> {
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'answer' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const answer = async (id: string) => {
    const request = markAgentLoopRequest({ provider: 'fixture', model: 'main', sessionId: id as never, messages: [] })
    const chunks = []
    for await (const chunk of ctx.waterfall('llm/stream', request, main)) chunks.push(chunk)
    return chunks
  }
  try {
    await admit('chinese', '你好')
    await admit('french', 'Bonjour')
    await answer('french')
    expect(calls.at(-1)?.system).toContain('to Français.')
    await answer('chinese')
    expect(calls.at(-1)?.system).toContain('to 简体中文.')
    expect(calls.filter(call => call.system?.includes('to 日本語.'))).toHaveLength(2)
    const { message, decision } = await admit('failure', 'FAIL')
    expect(decision).toEqual({ kind: 'enter', messages: [message] })
    const before = main.mock.calls.length
    expect(await answer('failure')).toMatchObject([{ type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSLATION_FAILED' } } }])
    expect(main.mock.calls).toHaveLength(before)
    // The next human turn clears the failure and can complete normally.
    await admit('failure', '你好')
    expect((await answer('failure')).at(-1)).toMatchObject({ reason: { kind: 'stop' } })
  } finally { await ctx.fiber.dispose(); storage.cleanup() }
})
it('rejects uncertain detection and cancels a nonresponsive detector', async () => {
  const options = { ...defaults, type: 'agent' as const, provider: 'p', model: 'm' }
  const unknown = { async *stream(): AsyncIterable<StreamChunk> { yield { type: 'text-delta', index: 0, text: 'unknown' }; yield { type: 'finish', reason: { kind: 'stop' } } } }
  await expect(detectLanguage('?', options, unknown, new AbortController().signal)).rejects.toThrow('明确选择')
  const abort = new AbortController()
  const pending = detectLanguage('hello', options, { async *stream(): AsyncIterable<StreamChunk> { await new Promise(() => {}); yield { type: 'finish', reason: { kind: 'stop' } } } }, abort.signal)
  abort.abort(new Error('cancelled'))
  await expect(pending).rejects.toThrow('cancelled')
})

it('reads a new target for the next turn and pins the current return direction during edits', async () => {
  const ctx = new Context()
  const calls: GenerateOptions[] = []
  const llm = { async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    calls.push(request)
    yield { type: 'block-end', index: 0, block: { type: 'text', text: request.system?.includes('to 日本語.') ? '日语' : 'English' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  ctx.reflect.provide('llm', llm)
  const config = { ...defaults, enabled: true, type: 'agent' as const, provider: 'fixture', model: 'translator', output: true, target: 'ja' as const, source: 'zh' as const }
  const storage = createStorage(config)
  stubTypert(ctx)
  apply(ctx, config, storage.store)
  const agent = { session: { id: 'switch' }, ctx } as never
  const admit = async (turn: number) => {
    const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] })
    return ctx.waterfall('agent/pre-step', { ...targetModelSelection, agent, signal: new AbortController().signal, messages: [message], turn, step: 1 }, async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [message] }))
  }
  try {
    await admit(1)
    expect(calls.at(-1)?.system).toContain('to 日本語.')
    storage.store.mutate([{ op: 'set', path: ['target'], value: 'en' }], storage.store.revision)
    await admit(2)
    expect(calls.at(-1)?.system).toContain('to English.')
    storage.store.mutate([{ op: 'set', path: ['source'], value: 'fr' }], storage.store.revision) // An edit during generation must not change this turn's return language.
    const request = markAgentLoopRequest({ provider: 'fixture', model: 'main', sessionId: 'switch' as never, messages: [] })
    const output = ctx.waterfall('llm/stream', request, async function* (): AsyncIterable<StreamChunk> {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'reply' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    for await (const _chunk of output) { /* consume */ }
    expect(calls.at(-1)?.system).toContain('to 简体中文.')
  } finally { await ctx.fiber.dispose(); storage.cleanup() }
})


it('parses persistent per-Session quick dictionaries while keeping global defaults separate', () => {
  const config = StoredConfig({ sessionOverrides: { a: { enabled: true, source: 'zh', target: 'ja' } } })
  expect(readSessionConfig(config, 'a')).toMatchObject({ enabled: true, source: 'zh', target: 'ja' })
  expect(readSessionConfig(config, 'b')).toMatchObject({ enabled: false, source: 'auto', target: 'en' })
  expect(readConfig(config)).not.toHaveProperty('sessionOverrides')
  expect(() => StoredConfig({ sessionOverrides: { incomplete: { enabled: true } } } as never)).toThrow()
})

it('keeps composition Config non-volatile so Host Settings does not persist fallback fields to the Profile', async () => {
  const { Config } = await import('../src/config.js')
  const parsed = Config({ enabled: true, target: 'ja' })
  expect(typeof (parsed as unknown as { enabled?: { get?: unknown } }).enabled?.get).not.toBe('function')
  expect(readConfig(parsed)).toMatchObject({ enabled: true, target: 'ja' })
  expect(Config.simplify(parsed)).toEqual({ enabled: true, target: 'ja' })
})

it('applies quick overrides only to their own Session, including the no-turn stream fallback', async () => {
  const ctx = new Context()
  const calls: GenerateOptions[] = []
  const llm = { async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    calls.push(request)
    const block = request.messages[0]?.content[0]
    const text = block?.type === 'text' ? block.text : ''
    yield { type: 'block-end', index: 0, block: { type: 'text', text: `translated:${text}` } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  ctx.reflect.provide('llm', llm)
  const config = { ...defaults, enabled: true, type: 'agent' as const, provider: 'fixture', model: 'translator', source: 'zh' as const, target: 'ja' as const, output: true }
  const storage = createStorage(config)
  storage.setSession('off', { enabled: false, source: 'zh', target: 'ja' })
  stubTypert(ctx)
  apply(ctx, config, storage.store)
  const admit = async (id: string) => {
    const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '原文' }] })
    const decision = await ctx.waterfall('agent/pre-step', { ...targetModelSelection, agent: { session: { id }, ctx } as never, signal: new AbortController().signal, messages: [message], turn: 1, step: 1 }, async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [message] }))
    return { message, decision }
  }
  const main = vi.fn(async function* (): AsyncIterable<StreamChunk> {
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'answer' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const answer = async (id: string) => {
    const request = markAgentLoopRequest({ provider: 'fixture', model: 'main', sessionId: id as never, messages: [] })
    const chunks = []
    for await (const chunk of ctx.waterfall('llm/stream', request, main)) chunks.push(chunk)
    return chunks
  }
  try {
    const off = await admit('off')
    expect(off.decision).toEqual({ kind: 'enter', messages: [off.message] })
    expect((await answer('off'))[0]).toMatchObject({ type: 'block-end', block: { text: 'answer' } })
    expect(calls).toHaveLength(0)
    const on = await admit('on')
    if (on.decision.kind !== 'enter') throw new Error('Expected enabled Session to enter')
    expect(on.decision.messages[0]?.content[0]).toMatchObject({ type: 'text', text: 'translated:原文' })
    const onChunks = await answer('on')
    expect(onChunks.find(chunk => chunk.type === 'block-end')).toMatchObject({ type: 'block-end', block: { text: 'translated:answer' } })
    expect(calls.length).toBeGreaterThan(0)
    expect(main).toHaveBeenCalledTimes(2)
  } finally { await ctx.fiber.dispose(); storage.cleanup() }
})

it('pins a disabled admitted turn even when translation is enabled before its main stream', async () => {
  const ctx = new Context()
  const calls: GenerateOptions[] = []
  const llm = { async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    calls.push(request)
    const block = request.messages[0]?.content[0]
    const text = block?.type === 'text' ? block.text : ''
    yield { type: 'block-end', index: 0, block: { type: 'text', text: `translated:${text}` } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  ctx.reflect.provide('llm', llm)
  const config = { ...defaults, enabled: true, type: 'agent' as const, provider: 'fixture', model: 'translator', source: 'zh' as const, target: 'ja' as const, output: true }
  const storage = createStorage(config)
  storage.setSession('switch', { enabled: false, source: 'zh', target: 'ja' })
  stubTypert(ctx)
  apply(ctx, config, storage.store)
  const admit = async (turn: number) => {
    const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '原文' }] })
    return ctx.waterfall('agent/pre-step', { ...targetModelSelection, agent: { session: { id: 'switch' }, ctx } as never, signal: new AbortController().signal, messages: [message], turn, step: 1 }, async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [message] }))
  }
  const main = vi.fn(async function* (): AsyncIterable<StreamChunk> {
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'answer' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const answer = async () => {
    const request = markAgentLoopRequest({ provider: 'fixture', model: 'main', sessionId: 'switch' as never, messages: [] })
    const chunks = []
    for await (const chunk of ctx.waterfall('llm/stream', request, main)) chunks.push(chunk)
    return chunks
  }
  try {
    const disabled = await admit(1)
    expect(disabled.kind).toBe('enter')
    storage.setSession('switch', { enabled: true, source: 'zh', target: 'ja' })
    expect((await answer())[0]).toMatchObject({ type: 'block-end', block: { text: 'answer' } })
    expect(calls).toHaveLength(0)
    const enabled = await admit(2)
    if (enabled.kind !== 'enter') throw new Error('Expected newly enabled turn to enter')
    expect(enabled.messages[0]?.content[0]).toMatchObject({ type: 'text', text: 'translated:原文' })
    expect((await answer()).find(chunk => chunk.type === 'block-end')).toMatchObject({ type: 'block-end', block: { text: 'translated:answer' } })
    expect(calls.length).toBeGreaterThan(0)
    expect(main).toHaveBeenCalledTimes(2)
  } finally { await ctx.fiber.dispose(); storage.cleanup() }
})

it('emits a terminal TRANSLATION_FAILED finish chunk when output translation fails and isolates agent teardown', async () => {
  const ctx = new Context()
  const llm = { async *stream(): AsyncIterable<StreamChunk> { throw new Error('translator down') } }
  ctx.reflect.provide('llm', llm)
  const config = { ...defaults, enabled: true, type: 'agent' as const, provider: 'fixture', model: 'translator', source: 'zh' as const, target: 'en' as const, output: true }
  const storage = createStorage(config)
  stubTypert(ctx)
  apply(ctx, config, storage.store)
  let agent1Ctx!: Context
  let agent2Ctx!: Context
  ctx.plugin(c => { agent1Ctx = c })
  ctx.plugin(c => { agent2Ctx = c })
  const userMessage = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] })
  try {
    // Emit output failure as a terminal finish chunk rather than an uncaught throw.
    const request = markAgentLoopRequest({ provider: 'fixture', model: 'main', sessionId: 'out-fail' as never, messages: [] })
    const chunks: StreamChunk[] = []
    for await (const chunk of ctx.waterfall('llm/stream', request, async function* () {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'reply' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSLATION_FAILED', message: 'translator down' } } })

    // A stale agent's teardown must not delete a newer agent's state for the same session.
    const agent1 = { session: { id: 'shared-session' }, ctx: agent1Ctx } as never
    const agent2 = { session: { id: 'shared-session' }, ctx: agent2Ctx } as never
    await ctx.waterfall('agent/pre-step', { ...targetModelSelection, agent: agent1, signal: new AbortController().signal, messages: [userMessage], turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [userMessage] }))
    await ctx.waterfall('agent/pre-step', { ...targetModelSelection, agent: agent2, signal: new AbortController().signal, messages: [userMessage], turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [userMessage] }))
    await agent1Ctx.fiber.dispose()
    const afterStaleDispose: StreamChunk[] = []
    for await (const chunk of ctx.waterfall('llm/stream', markAgentLoopRequest({ provider: 'fixture', model: 'main', sessionId: 'shared-session' as never, messages: [] }), async function* () {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'reply' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })) afterStaleDispose.push(chunk)
    expect(afterStaleDispose.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSLATION_FAILED' } } })
  } finally { await ctx.fiber.dispose(); storage.cleanup() }
})
