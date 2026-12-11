import {
  createSpace,
  createTemplate,
  readDataDocument,
  writeDataDocument,
} from '../engine/data-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { createHistoryEntry, readHistoryDocument, writeHistoryDocument } from '../engine/history-io.mjs'
import { registerTopic } from '../engine/registry.mjs'

const TEMPLATES_PER_SCALE = 6
const HISTORY_ENTRIES_PER_SCALE = 60
const HISTORY_INTERVAL_MS = 60000

const OUTPUT_FLAVORS = Object.freeze([
  '压力样本用于验证历史记录在大批量下的读取与裁剪行为。',
  '该条记录由固定种子与批次序号共同派生。',
  '同一输入再次生成会得到逐字节一致的结果。',
])

function activeProvider(data) {
  return data.settings.providers.find(
    (provider) => provider.id === data.settings.activeProviderId,
  )
}

function resolveModel(provider, fallback) {
  if (Array.isArray(provider.modelsCache.items) && provider.modelsCache.items.length > 0) {
    return provider.modelsCache.items[0]
  }
  return fallback
}

export const bulkHistoryTopic = {
  name: 'bulk-history',
  category: 'synthetic',
  description: '按 --scale 线性放缩的确定性提示词模板与大规模历史问答记录',
  standaloneRaw: false,
  generate(context) {
    const data = readDataDocument(context.outDir)
    const history = readHistoryDocument(context.outDir, context)

    const templateCount = TEMPLATES_PER_SCALE * context.scale
    const entryCount = HISTORY_ENTRIES_PER_SCALE * context.scale
    const spaceName = `压力演示空间 ${context.batchPrefix}-01`
    if (data.spaces.some((space) => space.name === spaceName)) {
      throw new TestDataError(`空间名称已存在，拒绝重复写入：${spaceName}`)
    }

    const provider = activeProvider(data)
    const providerId = data.settings.activeProviderId
    const fallbackModel = provider
      ? resolveModel(provider, `demo-model-${context.batchPrefix}-bulk`)
      : `demo-model-${context.batchPrefix}-bulk`

    const templates = []
    for (let index = 0; index < templateCount; index += 1) {
      const ordinal = String(index + 1).padStart(2, '0')
      templates.push(
        createTemplate({
          id: context.alloc.next('tpl'),
          name: `压力模板 ${context.batchPrefix}-01-${ordinal}`,
          systemPrompt: `你是压力测试模板 ${ordinal}：请用确定性的结构回答长历史查询。`,
        }),
      )
    }

    const spaceId = context.alloc.next('space')
    const space = createSpace({
      id: spaceId,
      name: spaceName,
      createdAtMs: context.baseTimeMs,
      updatedAtMs: context.baseTimeMs,
      defaultModelByProvider: { [providerId]: fallbackModel },
      activeTemplateId: templates[0].id,
      templates,
      // 压力空间显式覆盖历史上限，保证侧车启动裁剪后仍保留本批次的全部记录。
      history: {
        override: true,
        enabled: true,
        limit: entryCount,
      },
    })

    const entries = []
    for (let index = 0; index < entryCount; index += 1) {
      const template = templates[index % templates.length]
      entries.push(
        createHistoryEntry({
          id: context.alloc.next('hist', 6),
          spaceId,
          templateId: template.id,
          providerId,
          model: fallbackModel,
          input: `压力问题 ${String(index + 1).padStart(3, '0')}：请按模板「${template.name}」给出结构化回答。`,
          output: `压力回答 ${String(index + 1).padStart(3, '0')}：${context.rng.pick(OUTPUT_FLAVORS)}`,
          images: [],
          createdAtMs: context.baseTimeMs - index * HISTORY_INTERVAL_MS,
        }),
      )
    }

    data.spaces.push(space)
    writeDataDocument(context.outDir, data)

    history.items = [...entries, ...history.items]
    writeHistoryDocument(context.outDir, history, context)

    return {
      counts: {
        templates: templates.length,
        historyEntries: entries.length,
      },
      notes: [`历史上限已按压力空间设置为 ${entryCount}，避免启动裁剪`],
    }
  },
}

registerTopic(bulkHistoryTopic)
