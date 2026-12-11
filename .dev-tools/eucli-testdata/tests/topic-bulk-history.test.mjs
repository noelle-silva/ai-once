import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRegistry } from '../engine/registry.mjs'
import { generate } from '../engine/runner.mjs'
import { registerBaseTopic } from '../topics/base.mjs'
import { bulkHistoryTopic } from '../topics/bulk-history.mjs'
import { createTempDir, readJson } from './test-helpers.mjs'

function createBulkRegistry() {
  const registry = createRegistry()
  registerBaseTopic(registry)
  registry.registerTopic(bulkHistoryTopic)
  return registry
}

function readData(outDir) {
  return readJson(path.join(outDir, 'data.json'))
}

function readHistory(outDir) {
  return readJson(path.join(outDir, 'history.json'))
}

function stressSpace(outDir) {
  return readData(outDir).spaces.find((space) => space.name.startsWith('压力演示空间 '))
}

test('bulk-history：scale 线性放缩模板与历史记录，并显式提高历史上限', (t) => {
  const workspace = createTempDir(t, 'bulk-scale')
  const registry = createBulkRegistry()
  const outOne = path.join(workspace, 'one')
  const outTwo = path.join(workspace, 'two')

  const one = generate({ outDir: outOne, topics: ['bulk-history'], seed: 7, scale: 1 }, registry)
  const two = generate({ outDir: outTwo, topics: ['bulk-history'], seed: 7, scale: 2 }, registry)

  assert.deepEqual(one.counts['bulk-history'], { templates: 6, historyEntries: 60 })
  assert.deepEqual(two.counts['bulk-history'], { templates: 12, historyEntries: 120 })

  const spaceOne = stressSpace(outOne)
  assert.deepEqual(spaceOne.history, { override: true, enabled: true, limit: 60 })
  assert.equal(spaceOne.templates.length, 6)
  assert.equal(new Set(spaceOne.templates.map((template) => template.id)).size, 6)
  assert.equal(new Set(spaceOne.templates.map((template) => template.name)).size, 6)

  const historyOne = readHistory(outOne)
  assert.equal(historyOne.items.length, 60)
  assert.ok(historyOne.items.every((item) => item.spaceId === spaceOne.id))
  assert.ok(historyOne.items.every((item) => item.images.length === 0))
  assert.equal(new Set(historyOne.items.map((item) => item.id)).size, 60)

  const spaceTwo = stressSpace(outTwo)
  assert.equal(spaceTwo.templates.length, 12)
  assert.deepEqual(spaceTwo.history, { override: true, enabled: true, limit: 120 })
  assert.equal(readHistory(outTwo).items.length, 120)
})

test('bulk-history：相同种子与规模逐字节一致，不同规模内容不同', (t) => {
  const workspace = createTempDir(t, 'bulk-bytes')
  const registry = createBulkRegistry()
  const outA = path.join(workspace, 'a')
  const outB = path.join(workspace, 'b')
  const outC = path.join(workspace, 'c')

  generate({ outDir: outA, topics: ['bulk-history'], seed: 20261211, scale: 2 }, registry)
  generate({ outDir: outB, topics: ['bulk-history'], seed: 20261211, scale: 2 }, registry)
  generate({ outDir: outC, topics: ['bulk-history'], seed: 20261211, scale: 3 }, registry)

  for (const fileName of ['data.json', 'history.json', '.testdata-manifest.json']) {
    assert.ok(fs.readFileSync(path.join(outA, fileName)).equals(fs.readFileSync(path.join(outB, fileName))))
  }
  assert.equal(
    fs.readFileSync(path.join(outA, 'history.json')).equals(fs.readFileSync(path.join(outC, 'history.json'))),
    false,
  )
})

test('bulk-history：--append 批次隔离且历史并存', (t) => {
  const workspace = createTempDir(t, 'bulk-append')
  const registry = createBulkRegistry()
  const outDir = path.join(workspace, 'out')

  generate({ outDir, topics: ['bulk-history'], seed: 20261211, scale: 1 }, registry)
  const firstItems = readHistory(outDir).items
  const second = generate(
    { outDir, mode: 'append', topics: ['bulk-history'], seed: 20261211, scale: 1 },
    registry,
  )

  assert.equal(second.batchIndex, 2)
  const secondData = readData(outDir)
  const stressSpaces = secondData.spaces.filter((space) => space.name.startsWith('压力演示空间 '))
  assert.equal(stressSpaces.length, 2)
  assert.deepEqual(
    stressSpaces.map((space) => space.name),
    ['压力演示空间 b001-01', '压力演示空间 b002-01'],
  )
  const secondHistory = readHistory(outDir)
  assert.equal(secondHistory.items.length, 120)
  for (const item of firstItems) {
    assert.ok(secondHistory.items.some((entry) => entry.id === item.id))
  }
  const ids = secondHistory.items.map((item) => item.id)
  assert.equal(new Set(ids).size, ids.length)
})
