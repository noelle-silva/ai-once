import fs from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic } from './atomic-file.mjs'
import { TestDataError } from './errors.mjs'
import {
  assertBoolean,
  assertNonEmptyString,
  assertNonNegativeInteger,
  assertPlainObject,
  assertPositiveInteger,
  assertString,
  assertStringArray,
} from './validation.mjs'

// 数据契约中的文件名与默认值全部来自 backend-go/service.go、types.go 与 history.go。
export const DATA_FILE = 'data.json'
export const META_FILE = '_meta.json'
export const MIGRATIONS_FILE = '_migrations.json'
export const HISTORY_FILE = 'history.json'
export const HISTORY_IMAGE_DIR = 'history-images'
export const APP_ID = 'ai-once'
export const DEFAULT_PROVIDER_NAME = '默认供应商'
export const DEFAULT_PROVIDER_BASE_URL = 'https://api.openai.com/v1'
export const DEFAULT_SPACE_NAME = '默认空间'
export const DEFAULT_TEMPLATE_NAME = '默认'
export const DEFAULT_SYSTEM_PROMPT = '你是一个严谨、直接、可执行的助手。'

export function dataDocumentPath(outDir) {
  return path.join(outDir, DATA_FILE)
}

export function historyDocumentPath(outDir) {
  return path.join(outDir, HISTORY_FILE)
}

export function metaDocumentPath(outDir) {
  return path.join(outDir, META_FILE)
}

export function migrationsDocumentPath(outDir) {
  return path.join(outDir, MIGRATIONS_FILE)
}

export function createProvider(options) {
  const { id, name, baseUrl, apiKey = '', models = [], fetchedAt = 0 } = options
  const provider = {
    id,
    name,
    baseUrl,
    apiKey,
    modelsCache: {
      items: [...models],
      fetchedAt,
    },
  }
  assertProvider(provider, '供应商')
  return provider
}

export function createTemplate(options) {
  const template = {
    id: options.id,
    name: options.name,
    systemPrompt: options.systemPrompt,
  }
  assertTemplate(template, '模板')
  return template
}

export function createSpace(options) {
  const {
    id,
    name,
    createdAtMs,
    updatedAtMs,
    defaultModelByProvider = {},
    activeTemplateId,
    templates,
    history,
  } = options
  const space = {
    id,
    name,
    createdAt: createdAtMs,
    updatedAt: updatedAtMs,
    defaultModelByProvider: { ...defaultModelByProvider },
    activeTemplateId,
    templates: [...templates],
    history: { ...history },
  }
  assertSpace(space, '空间')
  return space
}

// 默认 data.json：与 backend-go/service.go 的 defaultData 字段一一对应，
// 但 ID 与时间戳改由确定性批次分配器与批次基准时间提供。
export function createDefaultDataDocument(options) {
  const { dataVersion, defaults, ids, baseTimeMs } = options
  const providerId = ids.next('prov')
  const spaceId = ids.next('space')
  const templateId = ids.next('tpl')

  return {
    version: dataVersion,
    settings: {
      providers: [
        createProvider({
          id: providerId,
          name: DEFAULT_PROVIDER_NAME,
          baseUrl: DEFAULT_PROVIDER_BASE_URL,
          apiKey: '',
          models: [],
          fetchedAt: 0,
        }),
      ],
      activeProviderId: providerId,
      imageMaxCount: defaults.imageMaxCount,
      imageMaxMb: defaults.imageMaxMB,
      history: {
        enabled: true,
        limit: defaults.historyLimit,
      },
      timeouts: {
        modelRequestTimeoutSeconds: defaults.requestWaitSeconds,
      },
    },
    spaces: [
      createSpace({
        id: spaceId,
        name: DEFAULT_SPACE_NAME,
        createdAtMs: baseTimeMs,
        updatedAtMs: baseTimeMs,
        defaultModelByProvider: {},
        activeTemplateId: templateId,
        templates: [
          createTemplate({
            id: templateId,
            name: DEFAULT_TEMPLATE_NAME,
            systemPrompt: DEFAULT_SYSTEM_PROMPT,
          }),
        ],
        history: {
          override: false,
          enabled: true,
          limit: defaults.historyLimit,
        },
      }),
    ],
  }
}

function assertProvider(provider, label) {
  assertPlainObject(provider, label)
  assertNonEmptyString(provider.id, `${label}.id`)
  assertNonEmptyString(provider.name, `${label}.name`)
  assertString(provider.baseUrl, `${label}.baseUrl`)
  assertString(provider.apiKey, `${label}.apiKey`)
  assertPlainObject(provider.modelsCache, `${label}.modelsCache`)
  assertStringArray(provider.modelsCache.items, `${label}.modelsCache.items`)
  assertNonNegativeInteger(provider.modelsCache.fetchedAt, `${label}.modelsCache.fetchedAt`)
}

function assertTemplate(template, label) {
  assertPlainObject(template, label)
  assertNonEmptyString(template.id, `${label}.id`)
  assertNonEmptyString(template.name, `${label}.name`)
  assertString(template.systemPrompt, `${label}.systemPrompt`)
}

function assertHistorySettings(settings, label, { space }) {
  assertPlainObject(settings, label)
  if (space) {
    assertBoolean(settings.override, `${label}.override`)
  }
  assertBoolean(settings.enabled, `${label}.enabled`)
  assertPositiveInteger(settings.limit, `${label}.limit`)
}

function assertSpace(space, label) {
  assertPlainObject(space, label)
  assertNonEmptyString(space.id, `${label}.id`)
  assertNonEmptyString(space.name, `${label}.name`)
  assertPositiveInteger(space.createdAt, `${label}.createdAt`)
  assertPositiveInteger(space.updatedAt, `${label}.updatedAt`)
  assertPlainObject(space.defaultModelByProvider, `${label}.defaultModelByProvider`)
  for (const [providerId, model] of Object.entries(space.defaultModelByProvider)) {
    assertNonEmptyString(providerId, `${label}.defaultModelByProvider 的键`)
    assertString(model, `${label}.defaultModelByProvider.${providerId}`)
  }
  if (!Array.isArray(space.templates) || space.templates.length === 0) {
    throw new TestDataError(`${label}.templates 必须是非空数组`)
  }
  const templateIds = new Set()
  space.templates.forEach((template, index) => {
    assertTemplate(template, `${label}.templates[${index}]`)
    if (templateIds.has(template.id)) {
      throw new TestDataError(`${label}.templates 包含重复 ID：${template.id}`)
    }
    templateIds.add(template.id)
  })
  assertNonEmptyString(space.activeTemplateId, `${label}.activeTemplateId`)
  if (!templateIds.has(space.activeTemplateId)) {
    throw new TestDataError(`${label}.activeTemplateId 未指向空间内的模板：${space.activeTemplateId}`)
  }
  assertHistorySettings(space.history, `${label}.history`, { space: true })
}

// data.json 结构校验：引用完整性、ID 唯一性与 Go 归一化后的必备容器齐备。
export function assertDataDocument(data, label = 'data.json') {
  assertPlainObject(data, label)
  assertPositiveInteger(data.version, `${label}.version`)

  assertPlainObject(data.settings, `${label}.settings`)
  if (!Array.isArray(data.settings.providers) || data.settings.providers.length === 0) {
    throw new TestDataError(`${label}.settings.providers 必须是非空数组`)
  }
  const providerIds = new Set()
  data.settings.providers.forEach((provider, index) => {
    assertProvider(provider, `${label}.settings.providers[${index}]`)
    if (providerIds.has(provider.id)) {
      throw new TestDataError(`${label}.settings.providers 包含重复 ID：${provider.id}`)
    }
    providerIds.add(provider.id)
  })
  assertNonEmptyString(data.settings.activeProviderId, `${label}.settings.activeProviderId`)
  if (!providerIds.has(data.settings.activeProviderId)) {
    throw new TestDataError(`${label}.settings.activeProviderId 未指向已存在的供应商`)
  }
  assertPositiveInteger(data.settings.imageMaxCount, `${label}.settings.imageMaxCount`)
  if (typeof data.settings.imageMaxMb !== 'number' || !Number.isFinite(data.settings.imageMaxMb) || data.settings.imageMaxMb <= 0) {
    throw new TestDataError(`${label}.settings.imageMaxMb 必须是正数`)
  }
  assertHistorySettings(data.settings.history, `${label}.settings.history`, { space: false })
  assertPlainObject(data.settings.timeouts, `${label}.settings.timeouts`)
  assertPositiveInteger(
    data.settings.timeouts.modelRequestTimeoutSeconds,
    `${label}.settings.timeouts.modelRequestTimeoutSeconds`,
  )

  if (!Array.isArray(data.spaces) || data.spaces.length === 0) {
    throw new TestDataError(`${label}.spaces 必须是非空数组`)
  }
  const spaceIds = new Set()
  const templateIds = new Set()
  data.spaces.forEach((space, index) => {
    assertSpace(space, `${label}.spaces[${index}]`)
    if (spaceIds.has(space.id)) {
      throw new TestDataError(`${label}.spaces 包含重复 ID：${space.id}`)
    }
    spaceIds.add(space.id)
    for (const providerId of Object.keys(space.defaultModelByProvider)) {
      if (!providerIds.has(providerId)) {
        throw new TestDataError(`${label}.spaces[${index}].defaultModelByProvider 引用了不存在的供应商：${providerId}`)
      }
    }
    for (const template of space.templates) {
      if (templateIds.has(template.id)) {
        throw new TestDataError(`${label} 的模板 ID 全局重复：${template.id}`)
      }
      templateIds.add(template.id)
    }
  })
  return data
}

function parseJsonFile(filePath, label) {
  let payload
  try {
    payload = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new TestDataError(`缺少${label}：${filePath}`)
    }
    throw new TestDataError(`读取${label}失败：${filePath}`, { cause: error })
  }
  try {
    return JSON.parse(payload)
  } catch (error) {
    throw new TestDataError(`${label}不是合法 JSON：${filePath}`, { cause: error })
  }
}

export function readDataDocument(outDir) {
  const data = parseJsonFile(dataDocumentPath(outDir), '数据文件')
  return assertDataDocument(data)
}

export function writeDataDocument(outDir, data) {
  assertDataDocument(data)
  writeJsonAtomic(dataDocumentPath(outDir), data, { mode: 0o600 })
  return data
}

// _meta.json 与 _migrations.json 的只读解析：用于 append 批次核验。
export function readJsonObjectDocument(outDir, fileName, label) {
  const value = parseJsonFile(path.join(outDir, fileName), label)
  assertPlainObject(value, label)
  return value
}

export function assertContractVersion(value, expected, label) {
  assertPositiveInteger(value, label)
  if (value !== expected) {
    throw new TestDataError(`${label} 为 ${value}，与当前仓库期望的 ${expected} 不一致`)
  }
}
