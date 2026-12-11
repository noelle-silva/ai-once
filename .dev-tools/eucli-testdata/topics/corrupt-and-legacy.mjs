import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic, writeJsonAtomic } from '../engine/atomic-file.mjs'
import { APP_ID, createDefaultDataDocument, META_FILE } from '../engine/data-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { registerTopic } from '../engine/registry.mjs'
import { isPlainObject } from '../engine/validation.mjs'

// 冻结样本的时间戳刻意固定：绝不随当前时钟漂移，保证跨运行逐字节一致。
const FROZEN_TIMESTAMP = '2024-01-01T00:00:00.000Z'
const FROZEN_TIMESTAMP_MS = Date.UTC(2024, 0, 1, 0, 0, 0)
const SETTINGS_FILE = 'settings.json'
const DATA_FILE = 'data.json'
const HISTORY_FILE = 'history.json'
const ALL_VARIANTS_SELECTOR = 'all-variants'

const VARIANT_NAMES = Object.freeze(['corrupt-data', 'corrupt-history', 'legacy-settings'])
const LEGAL_VARIANTS = Object.freeze([...VARIANT_NAMES, ALL_VARIANTS_SELECTOR])
const LEGAL_VARIANTS_TEXT = LEGAL_VARIANTS.join('、')

// 旧版 settings.json：命中 backend-go/service.go 的 migrateOrDefault 读取路径。
// 占位密钥刻意采用低熵测试标识，绝不使用真实供应商的密钥格式。
const LEGACY_SETTINGS_TEXT = `{
  "providerName": "历史迁移供应商",
  "baseUrl": "http://127.0.0.1:19001/v1",
  "apiKey": "td-legacy-placeholder-key",
  "model": "legacy-demo-model",
  "systemPrompt": "你是一个历史迁移样本助手。",
  "temperature": 0.7
}
`

// 冻结变体之一：data.json 写入过程中被截断，启动期 json.Unmarshal 显式失败。
const CORRUPT_DATA_TEXT = `{
  "settings": {
    "providers": [
`

// 冻结变体之二：history.json 被截断，data.json 合法可读，启动期历史裁剪显式失败。
function corruptHistoryText(context) {
  return `{
  "schemaVersion": ${context.historySchemaVersion},
  "dataVersion": ${context.dataVersion},
  "items": [
`
}

function frozenIds() {
  const values = {
    prov: 'prov-frozen-01',
    space: 'space-frozen-01',
    tpl: 'tpl-frozen-01',
  }
  return {
    next(kind) {
      const value = values[kind]
      if (!value) {
        throw new TestDataError(`冻结数据不支持分配 ${kind} ID`)
      }
      return value
    },
  }
}

function writeMeta(outDir, context) {
  writeJsonAtomic(path.join(outDir, META_FILE), {
    schemaVersion: context.dataSchemaVersion,
    createdAt: FROZEN_TIMESTAMP,
    app: APP_ID,
  })
}

function writeVariant(outDir, variantName, context) {
  const variantDir = path.join(outDir, variantName)
  fs.mkdirSync(variantDir, { recursive: true })

  if (variantName === 'legacy-settings') {
    // 仅含旧版 settings.json，用于触发真实侧车的 migrateOrDefault 迁移路径。
    writeFileAtomic(path.join(variantDir, SETTINGS_FILE), LEGACY_SETTINGS_TEXT)
    return 1
  }

  if (variantName === 'corrupt-data') {
    writeMeta(variantDir, context)
    writeFileAtomic(path.join(variantDir, DATA_FILE), CORRUPT_DATA_TEXT)
    return 2
  }

  // corrupt-history：data.json 合法，history.json 被截断。
  const data = createDefaultDataDocument({
    dataVersion: context.dataVersion,
    defaults: context.defaults,
    ids: frozenIds(),
    baseTimeMs: FROZEN_TIMESTAMP_MS,
  })
  writeJsonAtomic(path.join(variantDir, DATA_FILE), data)
  writeMeta(variantDir, context)
  writeFileAtomic(path.join(variantDir, HISTORY_FILE), corruptHistoryText(context))
  return 3
}

function variantError(reason) {
  return new TestDataError(`${reason}；合法变体：${LEGAL_VARIANTS_TEXT}`)
}

// 变体选择：缺省或 variant 为空时生成全部隔离变体；
// 未知变体与非法规格立即抛错，绝不静默回退。
function selectVariants(customSpecRaw) {
  if (customSpecRaw === null || customSpecRaw === undefined) {
    return [...VARIANT_NAMES]
  }

  let spec
  try {
    spec = JSON.parse(customSpecRaw)
  } catch (error) {
    throw new TestDataError(`corrupt-and-legacy 的 customSpecRaw 不是合法 JSON；合法变体：${LEGAL_VARIANTS_TEXT}`, {
      cause: error,
    })
  }
  if (!isPlainObject(spec)) {
    throw variantError('corrupt-and-legacy 的 customSpecRaw 必须是形如 {"variant":"corrupt-data"} 的 JSON 对象')
  }
  const unknownKeys = Object.keys(spec).filter((key) => key !== 'variant')
  if (unknownKeys.length > 0) {
    throw variantError(`corrupt-and-legacy 的 customSpecRaw 含未知字段：${unknownKeys.join('、')}`)
  }

  const rawVariant = spec.variant
  if (rawVariant === undefined || rawVariant === null) {
    return [...VARIANT_NAMES]
  }
  if (typeof rawVariant !== 'string') {
    throw variantError('corrupt-and-legacy 的 customSpecRaw.variant 必须是字符串')
  }

  const variant = rawVariant.trim()
  if (variant === '' || variant === ALL_VARIANTS_SELECTOR) {
    return [...VARIANT_NAMES]
  }
  if (!VARIANT_NAMES.includes(variant)) {
    throw variantError(`corrupt-and-legacy 的未知变体「${rawVariant}」`)
  }
  return [variant]
}

export const corruptAndLegacyTopic = {
  name: 'corrupt-and-legacy',
  category: 'legacy',
  description: '冻结旧版迁移样本与截断数据/历史记录的隔离快照',
  standaloneRaw: true,
  generate(context) {
    const variants = selectVariants(context.customSpecRaw)
    let files = 0
    for (const variantName of variants) {
      files += writeVariant(context.outDir, variantName, context)
    }
    return {
      counts: { variants: variants.length, files },
      notes: [`已生成冻结变体：${variants.join('、')}`],
    }
  },
}

registerTopic(corruptAndLegacyTopic)
