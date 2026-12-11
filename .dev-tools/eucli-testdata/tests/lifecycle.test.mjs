import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import '../topics/base.mjs'
import '../topics/workspace-showcase.mjs'
import '../presets.mjs'
import { clean } from '../engine/lifecycle.mjs'
import { readManifest } from '../engine/manifest.mjs'
import { loadDataContractVersion } from '../engine/paths.mjs'
import { generate } from '../engine/runner.mjs'
import { REPO_ROOT, createTempDir, readJson } from './test-helpers.mjs'

const DAY_MS = 86400000
const BASE_TIME_EPOCH_MS = Date.UTC(2026, 0, 1)

test('fresh → append → reset → clean 全生命周期', (t) => {
  const workspace = createTempDir(t, 'lifecycle')
  const outDir = path.join(workspace, 'out')
  const metaPath = path.join(outDir, '_meta.json')
  const migrationsPath = path.join(outDir, '_migrations.json')
  const dataPath = path.join(outDir, 'data.json')
  const historyPath = path.join(outDir, 'history.json')
  const contract = loadDataContractVersion(REPO_ROOT)

  // fresh：在不存在目录中铺设必备基底。
  const fresh = generate({ outDir })
  assert.equal(fresh.ok, true)
  assert.equal(fresh.mode, 'fresh')
  assert.equal(fresh.batchIndex, 1)
  assert.equal(fresh.batchPrefix, 'b001')
  assert.equal(fresh.preset, 'fresh-empty')
  assert.deepEqual(fresh.topics, ['base'])
  assert.equal(fresh.reused, false)
  assert.deepEqual(fresh.counts, { base: { meta: 1, migrations: 1, data: 1, history: 1 } })
  assert.equal(fresh.dataVersion, contract.dataVersion)
  assert.equal(fresh.dataSchemaVersion, contract.dataSchemaVersion)

  const expectedCreatedAt = new Date(BASE_TIME_EPOCH_MS + DAY_MS).toISOString()
  assert.deepEqual(readJson(metaPath), {
    schemaVersion: fresh.dataSchemaVersion,
    createdAt: expectedCreatedAt,
    app: 'ai-once',
  })
  assert.deepEqual(readJson(migrationsPath), {
    schemaVersion: contract.migrationSchemaVersion,
    items: [
      {
        id: `to-data-v${fresh.dataVersion}`,
        source: 'fresh',
        createdAt: expectedCreatedAt,
      },
    ],
  })

  const data = readJson(dataPath)
  assert.equal(data.version, fresh.dataVersion)
  assert.equal(data.settings.providers.length, 1)
  assert.equal(data.settings.providers[0].name, '默认供应商')
  assert.equal(data.settings.providers[0].baseUrl, 'https://api.openai.com/v1')
  assert.equal(data.settings.providers[0].apiKey, '')
  assert.deepEqual(data.settings.providers[0].modelsCache, { items: [], fetchedAt: 0 })
  assert.equal(data.settings.activeProviderId, data.settings.providers[0].id)
  assert.equal(data.settings.imageMaxCount, contract.defaults.imageMaxCount)
  assert.equal(data.settings.imageMaxMb, contract.defaults.imageMaxMB)
  assert.deepEqual(data.settings.history, { enabled: true, limit: contract.defaults.historyLimit })
  assert.deepEqual(data.settings.timeouts, {
    modelRequestTimeoutSeconds: contract.defaults.requestWaitSeconds,
  })
  assert.equal(data.spaces.length, 1)
  assert.equal(data.spaces[0].name, '默认空间')
  assert.equal(data.spaces[0].createdAt, BASE_TIME_EPOCH_MS + DAY_MS)
  assert.deepEqual(data.spaces[0].defaultModelByProvider, {})
  assert.equal(data.spaces[0].templates.length, 1)
  assert.equal(data.spaces[0].templates[0].name, '默认')
  assert.equal(data.spaces[0].templates[0].systemPrompt, '你是一个严谨、直接、可执行的助手。')
  assert.equal(data.spaces[0].activeTemplateId, data.spaces[0].templates[0].id)
  assert.deepEqual(data.spaces[0].history, {
    override: false,
    enabled: true,
    limit: contract.defaults.historyLimit,
  })

  assert.deepEqual(readJson(historyPath), {
    schemaVersion: contract.historySchemaVersion,
    dataVersion: contract.dataVersion,
    items: [],
  })

  const freshManifest = readManifest(outDir)
  assert.equal(freshManifest.tool, 'ai-once-testdata')
  assert.equal(freshManifest.batches.length, 1)
  assert.equal(freshManifest.batches[0].mode, 'fresh')
  assert.deepEqual(freshManifest.batches[0].topics, ['base'])

  // append：批次顺延，且绝不复写既有基底文件。
  const dataBytesBefore = fs.readFileSync(dataPath)
  const historyBytesBefore = fs.readFileSync(historyPath)
  const metaBytesBefore = fs.readFileSync(metaPath)
  const migrationsBytesBefore = fs.readFileSync(migrationsPath)

  const append = generate({ outDir, mode: 'append' })
  assert.equal(append.ok, true)
  assert.equal(append.mode, 'append')
  assert.equal(append.batchIndex, 2)
  assert.equal(append.batchPrefix, 'b002')
  assert.equal(append.reused, true)
  assert.deepEqual(append.counts, {
    base: { meta: 0, migrations: 0, data: 0, history: 0 },
  })
  assert.match(append.notes[0], /复用已有基底文件/u)

  assert.ok(fs.readFileSync(dataPath).equals(dataBytesBefore))
  assert.ok(fs.readFileSync(historyPath).equals(historyBytesBefore))
  assert.ok(fs.readFileSync(metaPath).equals(metaBytesBefore))
  assert.ok(fs.readFileSync(migrationsPath).equals(migrationsBytesBefore))

  const appendedManifest = readManifest(outDir)
  assert.equal(appendedManifest.batches.length, 2)
  assert.deepEqual(
    appendedManifest.batches.map((batch) => batch.batchIndex),
    [1, 2],
  )
  assert.deepEqual(
    appendedManifest.batches.map((batch) => batch.batchPrefix),
    ['b001', 'b002'],
  )

  // reset：清空重建，批次回到 1。
  const reset = generate({ outDir, mode: 'reset' })
  assert.equal(reset.ok, true)
  assert.equal(reset.mode, 'reset')
  assert.equal(reset.batchIndex, 1)
  assert.equal(reset.batchPrefix, 'b001')
  assert.deepEqual(readJson(historyPath), {
    schemaVersion: contract.historySchemaVersion,
    dataVersion: contract.dataVersion,
    items: [],
  })
  assert.equal(readManifest(outDir).batches.length, 1)
  assert.equal(readManifest(outDir).batches[0].mode, 'reset')

  // clean：仅凭本工具合法清单递归删除。
  const cleaned = clean({ outDir, root: REPO_ROOT })
  assert.deepEqual(cleaned, {
    ok: true,
    outDir: path.resolve(outDir),
    removed: true,
  })
  assert.equal(fs.existsSync(outDir), false)
})

test('fresh 接受已存在的空目录', (t) => {
  const workspace = createTempDir(t, 'empty-fresh')
  const outDir = path.join(workspace, 'empty')
  fs.mkdirSync(outDir)
  const result = generate({ outDir })
  assert.equal(result.batchIndex, 1)
  assert.equal(fs.existsSync(path.join(outDir, '.testdata-manifest.json')), true)
})

test('append 的基准时间随批次序号推进且保留既有多空间', (t) => {
  const workspace = createTempDir(t, 'batch-time')
  const outDir = path.join(workspace, 'out')
  const first = generate({ outDir, preset: 'showcase' })
  const firstData = readJson(path.join(outDir, 'data.json'))
  const firstSpaceIds = firstData.spaces.map((space) => space.id)
  const firstEntryIds = readJson(path.join(outDir, 'history.json')).items.map((item) => item.id)

  const append = generate({ outDir, mode: 'append', preset: 'showcase' })
  assert.equal(append.batchIndex, 2)
  assert.equal(append.batchPrefix, 'b002')

  const secondData = readJson(path.join(outDir, 'data.json'))
  const secondHistory = readJson(path.join(outDir, 'history.json'))
  for (const spaceId of firstSpaceIds) {
    assert.ok(secondData.spaces.some((space) => space.id === spaceId), `首批空间必须保留：${spaceId}`)
  }
  for (const entryId of firstEntryIds) {
    assert.ok(secondHistory.items.some((item) => item.id === entryId), `首批历史必须保留：${entryId}`)
  }
  const secondBatchSpaces = secondData.spaces.filter((space) =>
    space.name.endsWith('b002-01') || space.name.endsWith('b002-02') || space.name.endsWith('b002-03'),
  )
  assert.equal(secondBatchSpaces.length, 3)
  for (const space of secondBatchSpaces) {
    assert.equal(space.updatedAt, BASE_TIME_EPOCH_MS + 2 * DAY_MS)
  }
  assert.equal(first.counts['workspace-showcase'].spaces, 3)
})
