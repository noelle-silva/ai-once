import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { clean } from '../engine/lifecycle.mjs'
import { MANIFEST_FILE } from '../engine/manifest.mjs'
import { loadDataContractVersion } from '../engine/paths.mjs'
import { generate } from '../engine/runner.mjs'
import '../topics/base.mjs'
import { corruptAndLegacyTopic } from '../topics/corrupt-and-legacy.mjs'
import { REPO_ROOT, createTempDir } from './test-helpers.mjs'

const TOPIC_NAME = 'corrupt-and-legacy'
const CONTRACT = loadDataContractVersion(REPO_ROOT)
const FROZEN_TIMESTAMP = '2024-01-01T00:00:00.000Z'
const VARIANT_NAMES = Object.freeze(['corrupt-data', 'corrupt-history', 'legacy-settings'])
const ALL_VARIANTS = Object.freeze([...VARIANT_NAMES, 'all-variants'])

const INPUT_CASES = Object.freeze([
  { id: 'corrupt-data', spec: '{"variant":"corrupt-data"}', variants: ['corrupt-data'], files: 2 },
  { id: 'corrupt-history', spec: '{"variant":"corrupt-history"}', variants: ['corrupt-history'], files: 3 },
  { id: 'legacy-settings', spec: '{"variant":"legacy-settings"}', variants: ['legacy-settings'], files: 1 },
  { id: 'all-variants', spec: '{"variant":"all-variants"}', variants: VARIANT_NAMES, files: 6 },
  { id: 'empty-variant', spec: '{"variant":""}', variants: VARIANT_NAMES, files: 6 },
  { id: 'default', spec: null, variants: VARIANT_NAMES, files: 6 },
])

function readVariantFile(outDir, variant, fileName) {
  return fs.readFileSync(path.join(outDir, variant, fileName), 'utf8')
}

function verifyFrozenVariant(outDir, variant) {
  if (variant === 'legacy-settings') {
    assert.deepEqual(fs.readdirSync(path.join(outDir, variant)), ['settings.json'])
    const settings = JSON.parse(readVariantFile(outDir, variant, 'settings.json'))
    assert.equal(settings.providerName, '历史迁移供应商')
    assert.equal(settings.baseUrl, 'http://127.0.0.1:19001/v1')
    assert.equal(settings.apiKey, 'td-legacy-placeholder-key')
    assert.equal(settings.model, 'legacy-demo-model')
    assert.equal(settings.systemPrompt, '你是一个历史迁移样本助手。')
    return
  }

  const meta = JSON.parse(readVariantFile(outDir, variant, '_meta.json'))
  assert.equal(meta.schemaVersion, CONTRACT.dataSchemaVersion)
  assert.equal(meta.createdAt, FROZEN_TIMESTAMP)
  assert.equal(meta.app, 'ai-once')

  if (variant === 'corrupt-data') {
    assert.deepEqual(fs.readdirSync(path.join(outDir, variant)).sort(), ['_meta.json', 'data.json'])
    const dataText = readVariantFile(outDir, variant, 'data.json')
    assert.throws(() => JSON.parse(dataText), SyntaxError)
    assert.equal(dataText.trimEnd().endsWith('}'), false)
    return
  }

  assert.deepEqual(
    fs.readdirSync(path.join(outDir, variant)).sort(),
    ['_meta.json', 'data.json', 'history.json'],
  )
  const data = JSON.parse(readVariantFile(outDir, variant, 'data.json'))
  assert.equal(data.version, CONTRACT.dataVersion)
  assert.equal(data.spaces.length, 1)
  assert.equal(data.spaces[0].id, 'space-frozen-01')
  assert.equal(data.settings.providers[0].id, 'prov-frozen-01')
  const historyText = readVariantFile(outDir, variant, 'history.json')
  assert.throws(() => JSON.parse(historyText), SyntaxError)
  assert.match(historyText, new RegExp(`"schemaVersion": ${CONTRACT.historySchemaVersion}`, 'u'))
  assert.match(historyText, new RegExp(`"dataVersion": ${CONTRACT.dataVersion}`, 'u'))
  assert.equal(historyText.trimEnd().endsWith('}'), false)
}

test('主题声明为 legacy 独立原始主题并自动注册进默认注册表', () => {
  assert.equal(corruptAndLegacyTopic.name, TOPIC_NAME)
  assert.equal(corruptAndLegacyTopic.category, 'legacy')
  assert.equal(corruptAndLegacyTopic.standaloneRaw, true)
  assert.equal(typeof corruptAndLegacyTopic.generate, 'function')
})

test('与常规主题混跑及 --append 均被引擎明确拒绝', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-reject')

  const mixedDir = path.join(workspace, 'mixed')
  assert.throws(
    () => generate({ outDir: mixedDir, topics: [TOPIC_NAME, 'base'] }),
    /禁止与常规主题/u,
  )
  assert.equal(fs.existsSync(mixedDir), false)

  const appendDir = path.join(workspace, 'append')
  assert.throws(
    () => generate({ outDir: appendDir, mode: 'append', topics: [TOPIC_NAME] }),
    /不支持 --append/u,
  )
  assert.equal(fs.existsSync(appendDir), false)
})

test('全部输入形式的落盘路径、冻结内容与两次运行逐字节一致', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-inputs')

  for (const inputCase of INPUT_CASES) {
    const firstDir = path.join(workspace, `${inputCase.id}-first`)
    const secondDir = path.join(workspace, `${inputCase.id}-second`)
    const request = { topics: [TOPIC_NAME], outDir: firstDir }
    if (inputCase.spec !== null) request.customSpecRaw = inputCase.spec

    const first = generate(request)
    const second = generate({ ...request, outDir: secondDir })

    assert.deepEqual(first.topics, [TOPIC_NAME])
    assert.equal(first.counts[TOPIC_NAME].variants, inputCase.variants.length)
    assert.equal(first.counts[TOPIC_NAME].files, inputCase.files)
    assert.deepEqual(second.counts, first.counts)

    assert.deepEqual(
      fs.readdirSync(firstDir).sort(),
      [MANIFEST_FILE, ...inputCase.variants].sort(),
    )
    for (const variant of inputCase.variants) {
      verifyFrozenVariant(firstDir, variant)
    }
    for (const relativePath of fs.readdirSync(firstDir)) {
      if (relativePath === MANIFEST_FILE) continue
      for (const fileName of fs.readdirSync(path.join(firstDir, relativePath))) {
        const left = fs.readFileSync(path.join(firstDir, relativePath, fileName))
        const right = fs.readFileSync(path.join(secondDir, relativePath, fileName))
        assert.ok(left.equals(right), `冻结快照字节不一致：${relativePath}/${fileName}`)
      }
    }
  }
})

test('未知变体、坏 JSON、非对象与未知字段均显式报错并列出全部合法变体', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-errors')
  const cases = [
    { id: 'unknown', raw: '{"variant":"mystery"}', pattern: /未知变体/u },
    { id: 'bad-json', raw: '{"variant":', pattern: /不是合法 JSON/u },
    { id: 'non-object', raw: '["corrupt-data"]', pattern: /JSON 对象/u },
    { id: 'non-string', raw: '{"variant":42}', pattern: /必须是字符串/u },
    { id: 'unknown-field', raw: '{"variant":"corrupt-data","extra":1}', pattern: /未知字段/u },
  ]

  for (const item of cases) {
    const outDir = path.join(workspace, item.id)
    let captured = null
    assert.throws(
      () => generate({ topics: [TOPIC_NAME], outDir, customSpecRaw: item.raw }),
      (error) => {
        captured = error
        assert.match(error.message, item.pattern)
        for (const variantName of ALL_VARIANTS) {
          assert.ok(error.message.includes(variantName), `错误消息应列出合法变体：${variantName}`)
        }
        return true
      },
    )
    assert.ok(captured)
    assert.equal(fs.existsSync(outDir), false)
  }
})

test('clean 依据清单彻底回收含全部变体子目录的输出目录', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-clean')
  const outDir = path.join(workspace, 'out')
  generate({ topics: [TOPIC_NAME], outDir })

  for (const variant of VARIANT_NAMES) {
    assert.ok(fs.existsSync(path.join(outDir, variant)))
  }
  assert.ok(fs.existsSync(path.join(outDir, MANIFEST_FILE)))

  const result = clean({ outDir, root: REPO_ROOT })
  assert.deepEqual(result, { ok: true, outDir: path.resolve(outDir), removed: true })
  assert.equal(fs.existsSync(outDir), false)
})
