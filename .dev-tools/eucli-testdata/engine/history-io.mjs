import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic, writeJsonAtomic } from './atomic-file.mjs'
import { HISTORY_IMAGE_DIR, historyDocumentPath } from './data-io.mjs'
import { TestDataError } from './errors.mjs'
import {
  assertNonEmptyString,
  assertPlainObject,
  assertPositiveInteger,
  assertSafeInteger,
  assertString,
} from './validation.mjs'

const RFC3339_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u
const IMAGE_FILE_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}\.png$/u

export function historyImageDirectory(outDir) {
  return path.join(outDir, HISTORY_IMAGE_DIR)
}

export function historyImagePath(outDir, fileName) {
  if (typeof fileName !== 'string' || !IMAGE_FILE_NAME_PATTERN.test(fileName)) {
    throw new TestDataError(`历史图片文件名不合法：${String(fileName)}`)
  }
  return path.join(historyImageDirectory(outDir), fileName)
}

export function isHistoryImageFileName(value) {
  return typeof value === 'string' && IMAGE_FILE_NAME_PATTERN.test(value)
}

export function emptyHistoryDocument(contract) {
  return {
    schemaVersion: contract.historySchemaVersion,
    dataVersion: contract.dataVersion,
    items: [],
  }
}

export function createImageMeta(options) {
  const image = {
    id: options.id,
    name: options.name,
    type: options.type ?? 'image/png',
    size: options.size,
    fileName: options.fileName,
  }
  assertImageMeta(image, '历史图片')
  return image
}

// createdAtMs 一律由批次基准时间派生，绝不读取当前时钟。
export function createHistoryEntry(options) {
  const createdAtMs = options.createdAtMs
  assertSafeInteger(createdAtMs, 'createdAtMs')
  const entry = {
    id: options.id,
    spaceId: options.spaceId,
    templateId: options.templateId,
    providerId: options.providerId,
    model: options.model,
    input: options.input,
    output: options.output,
  }
  if (options.error !== undefined && options.error !== '') {
    entry.error = options.error
  }
  entry.images = (options.images ?? []).map((image) => ({ ...image }))
  entry.createdAt = new Date(createdAtMs).toISOString()
  assertHistoryEntry(entry, '历史记录')
  return entry
}

function assertImageMeta(image, label) {
  assertPlainObject(image, label)
  assertNonEmptyString(image.id, `${label}.id`)
  assertNonEmptyString(image.name, `${label}.name`)
  assertNonEmptyString(image.type, `${label}.type`)
  assertPositiveInteger(image.size, `${label}.size`)
  if (!isHistoryImageFileName(image.fileName)) {
    throw new TestDataError(`${label}.fileName 必须形如 img-b001-0001.png，实际为 ${String(image.fileName)}`)
  }
}

function assertHistoryEntry(entry, label) {
  assertPlainObject(entry, label)
  assertNonEmptyString(entry.id, `${label}.id`)
  assertNonEmptyString(entry.spaceId, `${label}.spaceId`)
  assertNonEmptyString(entry.templateId, `${label}.templateId`)
  assertNonEmptyString(entry.providerId, `${label}.providerId`)
  assertString(entry.model, `${label}.model`)
  assertString(entry.input, `${label}.input`)
  assertString(entry.output, `${label}.output`)
  if (entry.error !== undefined) {
    assertString(entry.error, `${label}.error`)
  }
  if (!Array.isArray(entry.images)) {
    throw new TestDataError(`${label}.images 必须是数组`)
  }
  entry.images.forEach((image, index) => assertImageMeta(image, `${label}.images[${index}]`))
  if (typeof entry.createdAt !== 'string' || !RFC3339_PATTERN.test(entry.createdAt)) {
    throw new TestDataError(`${label}.createdAt 必须是 RFC3339 字符串`)
  }
}

export function assertHistoryDocument(doc, contract, label = 'history.json') {
  assertPlainObject(doc, label)
  assertPositiveInteger(doc.schemaVersion, `${label}.schemaVersion`)
  if (doc.schemaVersion !== contract.historySchemaVersion) {
    throw new TestDataError(
      `${label}.schemaVersion 为 ${doc.schemaVersion}，与当前仓库期望的 ${contract.historySchemaVersion} 不一致`,
    )
  }
  assertPositiveInteger(doc.dataVersion, `${label}.dataVersion`)
  if (doc.dataVersion !== contract.dataVersion) {
    throw new TestDataError(
      `${label}.dataVersion 为 ${doc.dataVersion}，与当前仓库期望的 ${contract.dataVersion} 不一致`,
    )
  }
  if (!Array.isArray(doc.items)) {
    throw new TestDataError(`${label}.items 必须是数组`)
  }
  const ids = new Set()
  doc.items.forEach((entry, index) => {
    // 真实侧车可能把缺失的图片列表写成 null，读取时统一归一为空数组。
    if (entry !== null && typeof entry === 'object' && !Array.isArray(entry) && entry.images == null) {
      entry.images = []
    }
    assertHistoryEntry(entry, `${label}.items[${index}]`)
    if (ids.has(entry.id)) {
      throw new TestDataError(`${label}.items 包含重复 ID：${entry.id}`)
    }
    ids.add(entry.id)
  })
  return doc
}

export function readHistoryDocument(outDir, contract) {
  const filePath = historyDocumentPath(outDir)
  let payload
  try {
    payload = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new TestDataError(`缺少历史记录文件：${filePath}`)
    }
    throw new TestDataError(`读取历史记录失败：${filePath}`, { cause: error })
  }
  let parsed
  try {
    parsed = JSON.parse(payload)
  } catch (error) {
    throw new TestDataError(`历史记录不是合法 JSON：${filePath}`, { cause: error })
  }
  return assertHistoryDocument(parsed, contract)
}

export function writeHistoryDocument(outDir, doc, contract) {
  doc.schemaVersion = contract.historySchemaVersion
  doc.dataVersion = contract.dataVersion
  assertHistoryDocument(doc, contract)
  writeJsonAtomic(historyDocumentPath(outDir), doc, { mode: 0o600 })
  return doc
}

export function writeHistoryImage(outDir, fileName, buffer) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TestDataError('历史图片内容必须是 Buffer')
  }
  const targetPath = historyImagePath(outDir, fileName)
  fs.mkdirSync(historyImageDirectory(outDir), { recursive: true })
  writeFileAtomic(targetPath, buffer, { mode: 0o600 })
  return { fileName, size: buffer.length }
}

export function listHistoryImageFiles(outDir) {
  const directory = historyImageDirectory(outDir)
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory)
    .filter((name) => name.toLowerCase().endsWith('.png'))
    .sort()
}

export function readHistoryImage(outDir, fileName) {
  return fs.readFileSync(historyImagePath(outDir, fileName))
}

export function isValidRfc3339(value) {
  return typeof value === 'string' && RFC3339_PATTERN.test(value)
}
