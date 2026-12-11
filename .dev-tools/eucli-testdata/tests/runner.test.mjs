import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { loadDataContractVersion } from '../engine/paths.mjs'
import { createRegistry } from '../engine/registry.mjs'
import { generate } from '../engine/runner.mjs'
import { registerBaseTopic } from '../topics/base.mjs'
import { REPO_ROOT, createTempDir } from './test-helpers.mjs'

const DAY_MS = 86400000
const BASE_TIME_EPOCH_MS = Date.UTC(2026, 0, 1, 0, 0, 0)

test('BatchContext 携带完整字段、共享 state 与确定性基准时间', (t) => {
  const registry = createRegistry()
  registerBaseTopic(registry)

  let captured = null
  let observedSharedState = null
  registry.registerTopic({
    name: 'capture',
    category: 'custom',
    description: '捕获批次上下文的测试主题',
    standaloneRaw: false,
    generate(context) {
      captured = context
      context.state.sharedMarker = 'from-capture'
      context.state.allocMark = context.alloc.next('prov')
      return { counts: { files: 1 }, notes: ['已捕获'] }
    },
  })
  registry.registerTopic({
    name: 'observer',
    category: 'custom',
    description: '核验共享状态的测试主题',
    standaloneRaw: false,
    generate(context) {
      observedSharedState = context.state
      return { counts: { files: 0 } }
    },
  })
  registry.registerPreset({
    name: 'capture-preset',
    description: '捕获预设',
    topics: ['capture', 'observer'],
    defaults: { demoFlag: true },
  })

  const workspace = createTempDir(t, 'context')
  const outDir = path.join(workspace, 'out')
  const result = generate(
    {
      outDir,
      seed: 99,
      scale: 3,
      preset: 'capture-preset',
      customSpecRaw: '{"demo":true}',
    },
    registry,
  )

  assert.ok(captured)
  assert.equal(observedSharedState, captured.state)
  assert.equal(captured.state.sharedMarker, 'from-capture')
  assert.equal(captured.state.allocMark, 'prov-b001-02')
  assert.deepEqual(captured.state.presetDefaults, { demoFlag: true })

  const contract = loadDataContractVersion(REPO_ROOT)
  assert.equal(captured.outDir, outDir)
  assert.equal(captured.repoRoot, REPO_ROOT)
  assert.equal(captured.dataSchemaVersion, contract.dataSchemaVersion)
  assert.equal(captured.dataVersion, contract.dataVersion)
  assert.equal(captured.migrationSchemaVersion, contract.migrationSchemaVersion)
  assert.equal(captured.historySchemaVersion, contract.historySchemaVersion)
  assert.deepEqual(captured.defaults, contract.defaults)
  assert.equal(captured.seed, 99)
  assert.equal(captured.batchIndex, 1)
  assert.equal(captured.batchPrefix, 'b001')
  assert.equal(captured.scale, 3)
  assert.equal(captured.mode, 'fresh')
  assert.equal(captured.baseTimeMs, BASE_TIME_EPOCH_MS + DAY_MS)
  assert.equal(captured.baseTimeISO, new Date(captured.baseTimeMs).toISOString())
  assert.equal(typeof captured.rng.next, 'function')
  assert.equal(typeof captured.rng.int, 'function')
  assert.equal(typeof captured.rng.intRange, 'function')
  assert.equal(typeof captured.rng.pick, 'function')
  assert.equal(captured.customSpecRaw, '{"demo":true}')

  assert.equal(result.preset, 'capture-preset')
  assert.deepEqual(result.topics, ['base', 'capture', 'observer'])
  assert.deepEqual(result.counts, {
    base: { meta: 1, migrations: 1, data: 1, history: 1 },
    capture: { files: 1 },
    observer: { files: 0 },
  })
  assert.deepEqual(result.notes, ['[capture] 已捕获'])

  const appended = generate(
    {
      outDir,
      mode: 'append',
      seed: 99,
      scale: 3,
      preset: 'capture-preset',
    },
    registry,
  )
  assert.equal(appended.batchIndex, 2)
  assert.equal(captured.batchIndex, 2)
  assert.equal(captured.baseTimeMs, BASE_TIME_EPOCH_MS + 2 * DAY_MS)
  assert.equal(captured.baseTimeISO, new Date(captured.baseTimeMs).toISOString())
  assert.equal(captured.mode, 'append')
  assert.deepEqual(appended.counts, {
    base: { meta: 0, migrations: 0, data: 0, history: 0 },
    capture: { files: 1 },
    observer: { files: 0 },
  })
})

test('非法生成请求立即抛错', () => {
  assert.throws(() => generate(null), /生成请求必须是对象/u)
  assert.throws(() => generate({ outDir: '' }), /输出目录/u)
  assert.throws(() => generate({ outDir: path.join(process.cwd(), 'x'), scale: 0 }), /scale/u)
  assert.throws(() => generate({ outDir: path.join(process.cwd(), 'x'), customSpecRaw: 1 }), /customSpecRaw/u)
})
