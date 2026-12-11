import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { readDataDocument, HISTORY_IMAGE_DIR } from '../engine/data-io.mjs'
import { listHistoryImageFiles, readHistoryImage } from '../engine/history-io.mjs'
import { isPngBuffer } from '../engine/png.mjs'
import { loadDataContractVersion } from '../engine/paths.mjs'
import { generate } from '../engine/runner.mjs'
import '../topics/base.mjs'
import '../topics/workspace-showcase.mjs'
import '../presets.mjs'
import { REPO_ROOT, createTempDir } from './test-helpers.mjs'

const CONTRACT = loadDataContractVersion(REPO_ROOT)

function generateShowcase(t, seed = 20261211) {
  const outDir = path.join(createTempDir(t, 'showcase'), 'out')
  const result = generate({ outDir, preset: 'showcase', seed })
  return { outDir, result }
}

function readHistory(outDir) {
  return JSON.parse(fs.readFileSync(path.join(outDir, 'history.json'), 'utf8'))
}

test('showcase：多空间、占位供应商、模板、问答历史与 PNG 附件全部合法', (t) => {
  const { outDir, result } = generateShowcase(t)
  assert.deepEqual(result.topics, ['base', 'workspace-showcase'])
  assert.deepEqual(result.counts['workspace-showcase'], {
    providers: 3,
    spaces: 3,
    templates: 5,
    historyEntries: 5,
    images: 2,
  })

  const data = readDataDocument(outDir)
  assert.equal(data.version, CONTRACT.dataVersion)
  assert.equal(data.settings.providers.length, 4)
  const showcaseProviders = data.settings.providers.filter((provider) =>
    provider.name.startsWith('演示供应商 '),
  )
  assert.equal(showcaseProviders.length, 3)
  for (const provider of showcaseProviders) {
    assert.match(provider.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/u)
    assert.match(provider.apiKey, /^td-ai-once-placeholder-key-b001-\d{2}$/u)
    assert.equal(provider.apiKey.startsWith('sk-'), false)
    assert.equal(provider.modelsCache.items.length, 2)
    assert.equal(provider.modelsCache.fetchedAt > 0, true)
  }
  assert.ok(
    showcaseProviders.some((provider) => provider.id === data.settings.activeProviderId),
    '启用供应商应切换为演示供应商',
  )

  const showcaseSpaces = data.spaces.filter((space) => space.name.startsWith('研发演示空间')
    || space.name.startsWith('写作演示空间')
    || space.name.startsWith('资料演示空间'))
  assert.equal(showcaseSpaces.length, 3)
  assert.deepEqual(
    showcaseSpaces.map((space) => space.name),
    ['研发演示空间 b001-01', '写作演示空间 b001-02', '资料演示空间 b001-03'],
  )
  for (const space of showcaseSpaces) {
    assert.equal(space.updatedAt, Date.UTC(2026, 0, 1) + 86400000)
    assert.equal(space.history.limit, CONTRACT.defaults.historyLimit)
    assert.ok(space.templates.length >= 1)
    assert.ok(space.templates.some((template) => template.id === space.activeTemplateId))
    for (const template of space.templates) {
      assert.match(template.name, /^.+ b001-\d{2}-\d{2}$/u)
      assert.notEqual(template.systemPrompt, '')
    }
  }

  const history = readHistory(outDir)
  assert.equal(history.schemaVersion, CONTRACT.historySchemaVersion)
  assert.equal(history.dataVersion, CONTRACT.dataVersion)
  assert.equal(history.items.length, 5)

  const providerIds = new Set(data.settings.providers.map((provider) => provider.id))
  const spaceById = new Map(data.spaces.map((space) => [space.id, space]))
  const templateIds = new Set(data.spaces.flatMap((space) => space.templates.map((template) => template.id)))
  const historyIds = new Set()
  let previousTime = Number.POSITIVE_INFINITY
  let imageCount = 0
  for (const entry of history.items) {
    assert.equal(historyIds.has(entry.id), false, `历史 ID 重复：${entry.id}`)
    historyIds.add(entry.id)
    assert.ok(spaceById.has(entry.spaceId), `历史引用了不存在的空间：${entry.spaceId}`)
    assert.ok(templateIds.has(entry.templateId), `历史引用了不存在的模板：${entry.templateId}`)
    assert.ok(providerIds.has(entry.providerId), `历史引用了不存在的供应商：${entry.providerId}`)
    assert.notEqual(entry.input, '')
    assert.notEqual(entry.output, '')
    const createdAt = Date.parse(entry.createdAt)
    assert.ok(createdAt <= previousTime, '历史记录必须按时间倒序排列')
    previousTime = createdAt
    for (const image of entry.images) {
      imageCount += 1
      const buffer = readHistoryImage(outDir, image.fileName)
      assert.ok(isPngBuffer(buffer), `历史附件不是合法 PNG：${image.fileName}`)
      assert.equal(image.size, buffer.length)
      assert.equal(image.type, 'image/png')
      assert.equal(image.dataUrl, undefined)
    }
  }
  assert.equal(imageCount, 2)

  const imageFiles = listHistoryImageFiles(outDir)
  assert.equal(imageFiles.length, 2)
  assert.equal(fs.existsSync(path.join(outDir, HISTORY_IMAGE_DIR)), true)
})

test('showcase：--append 新批次与既有批次去重共存', (t) => {
  const workspace = createTempDir(t, 'showcase-append')
  const outDir = path.join(workspace, 'out')
  generate({ outDir, preset: 'showcase' })
  const firstData = readDataDocument(outDir)
  const firstHistory = readHistory(outDir)
  const firstSpaceIds = new Set(firstData.spaces.map((space) => space.id))
  const firstEntryIds = new Set(firstHistory.items.map((item) => item.id))

  const appended = generate({ outDir, mode: 'append', preset: 'showcase' })
  assert.equal(appended.batchIndex, 2)
  assert.deepEqual(appended.counts['workspace-showcase'], {
    providers: 3,
    spaces: 3,
    templates: 5,
    historyEntries: 5,
    images: 2,
  })

  const secondData = readDataDocument(outDir)
  const secondHistory = readHistory(outDir)
  assert.equal(secondData.spaces.length, 7)
  assert.equal(secondHistory.items.length, 10)
  const allIds = [
    ...secondData.settings.providers.map((provider) => provider.id),
    ...secondData.spaces.map((space) => space.id),
    ...secondData.spaces.flatMap((space) => space.templates.map((template) => template.id)),
    ...secondHistory.items.map((item) => item.id),
    ...secondHistory.items.flatMap((item) => item.images.map((image) => image.id)),
  ]
  assert.equal(new Set(allIds).size, allIds.length, '追加批次后所有 ID 必须全局唯一')
  for (const spaceId of firstSpaceIds) {
    assert.ok(secondData.spaces.some((space) => space.id === spaceId))
  }
  for (const entryId of firstEntryIds) {
    assert.ok(secondHistory.items.some((item) => item.id === entryId))
  }
  const names = secondData.spaces.map((space) => space.name)
  assert.equal(new Set(names).size, names.length, '空间名称必须全局唯一')
  assert.equal(listHistoryImageFiles(outDir).length, 4)
})

test('showcase：相同种子逐字节一致，不同种子内容不同', (t) => {
  const workspace = createTempDir(t, 'showcase-seeds')
  const outA = path.join(workspace, 'a')
  const outB = path.join(workspace, 'b')
  const outC = path.join(workspace, 'c')
  generate({ outDir: outA, preset: 'showcase', seed: 20261211 })
  generate({ outDir: outB, preset: 'showcase', seed: 20261211 })
  generate({ outDir: outC, preset: 'showcase', seed: 777 })

  for (const fileName of ['data.json', 'history.json', '.testdata-manifest.json']) {
    const left = fs.readFileSync(path.join(outA, fileName))
    const right = fs.readFileSync(path.join(outB, fileName))
    assert.ok(left.equals(right), `相同种子产物字节不一致：${fileName}`)
  }
  const historyA = fs.readFileSync(path.join(outA, 'history.json'))
  const historyC = fs.readFileSync(path.join(outC, 'history.json'))
  assert.equal(historyA.equals(historyC), false, '不同种子应改变确定性文本产物')
})
