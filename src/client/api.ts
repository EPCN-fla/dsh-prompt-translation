import type { SettingsPathOp } from '../options.js'
import type { Catalog, CatalogGroup, DescribeReply, Reply, SettingsApi } from './settings.js'

export interface ConnectionRpcLike {
  call(channel: '/api', endpoint: string, payload: unknown): Promise<unknown>
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function isReply(value: unknown): value is Reply<unknown> {
  if (!isRecord(value) || typeof value.ok !== 'boolean') return false
  if (value.ok) return 'value' in value
  return isRecord(value.error) && typeof value.error.code === 'string' && typeof value.error.message === 'string'
}
function isDescribeReply(value: unknown): value is DescribeReply {
  if (!isReply(value) || !value.ok) return isReply(value)
  const result = value.value
  return isRecord(result) && typeof result.writable === 'boolean' && Array.isArray(result.namespaces)
    && result.namespaces.every(row => isRecord(row) && typeof row.ns === 'string' && typeof row.revision === 'number' && isRecord(row.value))
}

/** Adapt the public Connection RPC carrier to the existing settings controller. */
export function createSettingsApi(rpc: ConnectionRpcLike, notify: () => void): SettingsApi {
  return {
    async describe() {
      const reply = await rpc.call('/api', 'promptTranslation/describe', { args: {} })
      if (!isDescribeReply(reply)) throw new Error('翻译配置接口返回无效响应')
      return reply
    },
    async mutate(ns: string, ops: SettingsPathOp[], revision: number) {
      const reply = await rpc.call('/api', 'promptTranslation/mutate', { args: { ns, ops, revision } })
      if (!isReply(reply)) throw new Error('翻译配置接口返回无效响应')
      if (reply.ok) notify()
      return reply
    },
  }
}

function hasIdAndName(item: unknown): item is Record<string, unknown> & { id: string; name: string } {
  return isRecord(item) && typeof item.id === 'string' && typeof item.name === 'string'
}

function isCatalogGroup(group: unknown): group is CatalogGroup {
  if (!hasIdAndName(group) || !Array.isArray(group.models)) return false
  return group.models.every(model => {
    if (!hasIdAndName(model)) return false
    const { reasoning } = model
    return reasoning === undefined || (isRecord(reasoning) && Array.isArray(reasoning.efforts) && reasoning.efforts.every(hasIdAndName))
  })
}

/** Read the global catalog over the same Connection RPC as plugin settings. */
export function createModelCatalog(rpc: ConnectionRpcLike): Catalog {
  return {
    async modelCatalog() {
      const reply = await rpc.call('/api', 'models/catalog', { args: {} })
      if (isReply(reply)) {
        if (!reply.ok) return reply
        if (isRecord(reply.value) && Array.isArray(reply.value.groups) && reply.value.groups.every(isCatalogGroup)) {
          return { ok: true, value: { groups: reply.value.groups } }
        }
      }
      throw new Error('模型列表接口返回无效响应')
    },
  }
}
