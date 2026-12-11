import { createPngBuffer } from '../engine/png.mjs'
import {
  createProvider,
  createSpace,
  createTemplate,
  readDataDocument,
  writeDataDocument,
} from '../engine/data-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import {
  createHistoryEntry,
  createImageMeta,
  readHistoryDocument,
  writeHistoryDocument,
  writeHistoryImage,
} from '../engine/history-io.mjs'
import { registerTopic } from '../engine/registry.mjs'

// 演示态蓝图：固定的空间、模板与问答结构，具体文本细节由确定性随机源补足。
const SPACE_BLUEPRINTS = Object.freeze([
  {
    name: '研发演示空间',
    templates: [
      { name: '代码讲解', systemPrompt: '你是资深代码讲解助手：先给结论，再给关键依据。' },
      { name: '评审清单', systemPrompt: '你是严格的代码评审助手：按风险优先级列出问题与修改建议。' },
    ],
    history: [
      { templateIndex: 0, input: '请用三句话说明这个工作区数据分了哪几层。', output: '数据分为契约元信息、规范化数据与历史记录三层；图片附件独立存放在历史图片目录；迁移账本负责记录版本演进来源。', withImage: true },
      { templateIndex: 1, input: '请给出一次最小改动的代码评审清单。', output: '先核对行为不变量，再看错误处理是否显式，最后确认测试覆盖了新增分支。' },
    ],
  },
  {
    name: '写作演示空间',
    templates: [
      { name: '结构整理', systemPrompt: '你是结构整理助手：先搭骨架，再补细节。' },
    ],
    history: [
      { templateIndex: 0, input: '把一份需求草稿整理成三段式提纲。', output: '第一段说明目标与受众；第二段列出关键事实与约束；第三段给出可执行的下一步。' },
      { templateIndex: 0, input: '为这份提纲补一个收尾段落。', output: '收尾段落重申目标，指出仍需确认的问题，并给出明确的后续动作。', withImage: true },
    ],
  },
  {
    name: '资料演示空间',
    templates: [
      { name: '资料摘要', systemPrompt: '你是资料摘要助手：只保留与问题相关的事实。' },
      { name: '术语对照', systemPrompt: '你是术语对照助手：给出中英文术语与一句话解释。' },
    ],
    history: [
      { templateIndex: 0, input: '把这份资料压缩成三条可核查的事实。', output: '第一条事实来自契约元信息；第二条事实来自数据文件版本；第三条事实来自迁移账本条目。' },
    ],
  },
])

const OUTPUT_FLAVORS = Object.freeze([
  '以上结论均可在本目录的数据文件中核对。',
  '如需复核，请对照历史记录与图片附件。',
  '该回答由测试数据生成器确定性产出。',
])

const PROVIDER_COUNT = 3
const BASE_URL_PORT_BASE = 19001

function assertBlueprintNamesAvailable(data, spaceNames, providerNames) {
  const existingSpaceNames = new Set(data.spaces.map((space) => space.name))
  const existingProviderNames = new Set(data.settings.providers.map((provider) => provider.name))
  for (const name of spaceNames) {
    if (existingSpaceNames.has(name)) {
      throw new TestDataError(`空间名称已存在，拒绝重复写入：${name}`)
    }
  }
  for (const name of providerNames) {
    if (existingProviderNames.has(name)) {
      throw new TestDataError(`供应商名称已存在，拒绝重复写入：${name}`)
    }
  }
}

function createShowcaseProviders(context) {
  const providers = []
  for (let index = 0; index < PROVIDER_COUNT; index += 1) {
    const ordinal = String(index + 1).padStart(2, '0')
    const models = [
      `demo-model-${context.batchPrefix}-${ordinal}-a`,
      `demo-model-${context.batchPrefix}-${ordinal}-b`,
    ]
    providers.push(
      createProvider({
        id: context.alloc.next('prov'),
        name: `演示供应商 ${context.batchPrefix}-${ordinal}`,
        baseUrl: `http://127.0.0.1:${BASE_URL_PORT_BASE + index}/v1`,
        apiKey: `td-ai-once-placeholder-key-${context.batchPrefix}-${ordinal}`,
        models,
        fetchedAt: context.baseTimeMs,
      }),
    )
  }
  return providers
}

function createShowcaseSpaces(context, providers) {
  const spaces = []
  const templates = []
  const entries = []

  for (let spaceIndex = 0; spaceIndex < SPACE_BLUEPRINTS.length; spaceIndex += 1) {
    const blueprint = SPACE_BLUEPRINTS[spaceIndex]
    const ordinal = String(spaceIndex + 1).padStart(2, '0')
    const spaceId = context.alloc.next('space')
    const spaceTemplates = blueprint.templates.map((templateBlueprint, templateIndex) =>
      createTemplate({
        id: context.alloc.next('tpl'),
        name: `${templateBlueprint.name} ${context.batchPrefix}-${ordinal}-${String(templateIndex + 1).padStart(2, '0')}`,
        systemPrompt: templateBlueprint.systemPrompt,
      }),
    )
    const defaultModelByProvider = {}
    for (const provider of providers) {
      defaultModelByProvider[provider.id] = provider.modelsCache.items[0]
    }
    const space = createSpace({
      id: spaceId,
      name: `${blueprint.name} ${context.batchPrefix}-${ordinal}`,
      createdAtMs: context.baseTimeMs - (spaceIndex + 1) * 3600000,
      updatedAtMs: context.baseTimeMs,
      defaultModelByProvider,
      activeTemplateId: spaceTemplates[0].id,
      templates: spaceTemplates,
      history: {
        override: false,
        enabled: true,
        limit: context.defaults.historyLimit,
      },
    })
    spaces.push(space)
    templates.push(...spaceTemplates)

    for (let historyIndex = 0; historyIndex < blueprint.history.length; historyIndex += 1) {
      const historyBlueprint = blueprint.history[historyIndex]
      const template = spaceTemplates[historyBlueprint.templateIndex]
      const provider = providers[historyIndex % providers.length]
      const images = []
      if (historyBlueprint.withImage) {
        const imageId = context.alloc.next('img', 4)
        const fileName = `${imageId}.png`
        const buffer = createPngBuffer({
          width: 1,
          height: 1,
          color: [255 - spaceIndex * 40, 200 - historyIndex * 20, 120 + spaceIndex * 30, 255],
        })
        writeHistoryImage(context.outDir, fileName, buffer)
        images.push(
          createImageMeta({
            id: imageId,
            name: `演示附件 ${context.batchPrefix}-${ordinal}-${String(historyIndex + 1).padStart(2, '0')}.png`,
            type: 'image/png',
            size: buffer.length,
            fileName,
          }),
        )
      }
      const createdAtMs =
        context.baseTimeMs - (spaceIndex * 3 + historyIndex + 1) * 600000
      entries.push(
        createHistoryEntry({
          id: context.alloc.next('hist', 4),
          spaceId,
          templateId: template.id,
          providerId: provider.id,
          model: provider.modelsCache.items[historyIndex % provider.modelsCache.items.length],
          input: historyBlueprint.input,
          output: `${historyBlueprint.output}${context.rng.pick(OUTPUT_FLAVORS)}`,
          images,
          createdAtMs,
        }),
      )
    }
  }

  return { spaces, templates, entries }
}

export const workspaceShowcaseTopic = {
  name: 'workspace-showcase',
  category: 'curated',
  description: '多工作区空间、占位供应商、多套提示词模板、问答历史与 PNG 历史附件演示态',
  standaloneRaw: false,
  generate(context) {
    const data = readDataDocument(context.outDir)
    const history = readHistoryDocument(context.outDir, context)

    const providers = createShowcaseProviders(context)
    const { spaces, templates, entries } = createShowcaseSpaces(context, providers)

    assertBlueprintNamesAvailable(
      data,
      spaces.map((space) => space.name),
      providers.map((provider) => provider.name),
    )

    data.settings.providers.push(...providers)
    data.spaces.push(...spaces)
    if (context.mode !== 'append') {
      data.settings.activeProviderId = providers[0].id
    }
    writeDataDocument(context.outDir, data)

    // 与 Go 侧 recordHistory 的语义一致：新记录排在既有记录之前。
    history.items = [...entries, ...history.items]
    writeHistoryDocument(context.outDir, history, context)

    return {
      counts: {
        providers: providers.length,
        spaces: spaces.length,
        templates: templates.length,
        historyEntries: entries.length,
        images: entries.reduce((total, entry) => total + entry.images.length, 0),
      },
      notes: ['已生成演示空间、模板、问答历史与 1×1 PNG 历史附件'],
    }
  },
}

registerTopic(workspaceShowcaseTopic)
