import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { TestDataError } from '../engine/errors.mjs'
import { generate } from '../engine/runner.mjs'
import '../topics/base.mjs'
import '../topics/custom-inject.mjs'
import { createTempDir, readJson } from './test-helpers.mjs'

function readData(outDir) {
  return readJson(path.join(outDir, 'data.json'))
}

function readHistory(outDir) {
  return readJson(path.join(outDir, 'history.json'))
}

function makeSpec(overrides = {}) {
  return {
    spaces: [
      {
        name: '自定义演示空间',
        templates: [
          { name: '自定义模板', systemPrompt: '你是自定义注入模板。' },
          { name: '补充模板', systemPrompt: '' },
        ],
        history: [
          {
            templateName: '自定义模板',
            model: 'demo-custom-model',
            input: '自定义问题',
            output: '自定义回答',
          },
        ],
      },
    ],
    ...overrides,
  }
}

test('custom-inject：注入空间、模板与历史记录并保持引用完整', (t) => {
  const outDir = path.join(createTempDir(t, 'custom-inject-merge'), 'out')
  const spec = makeSpec()
  const result = generate({
    outDir,
    topics: ['custom-inject'],
    customSpecRaw: JSON.stringify(spec),
  })

  assert.deepEqual(result.counts['custom-inject'], {
    spaces: 1,
    templates: 2,
    historyEntries: 1,
  })

  const data = readData(outDir)
  const space = data.spaces.find((item) => item.name === '自定义演示空间')
  assert.ok(space)
  assert.equal(space.templates.length, 2)
  assert.equal(space.templates[0].systemPrompt, '你是自定义注入模板。')
  assert.equal(space.templates[1].systemPrompt, '')
  assert.ok(space.templates.some((template) => template.id === space.activeTemplateId))
  assert.equal(space.history.limit, readData(outDir).settings.history.limit)

  const history = readHistory(outDir)
  assert.equal(history.items.length, 1)
  const entry = history.items[0]
  assert.equal(entry.spaceId, space.id)
  assert.equal(entry.templateId, space.templates[0].id)
  assert.equal(entry.providerId, data.settings.activeProviderId)
  assert.equal(entry.model, 'demo-custom-model')
  assert.equal(entry.input, '自定义问题')
  assert.equal(entry.output, '自定义回答')
  assert.deepEqual(entry.images, [])
})

test('custom-inject：显式供应商、默认模型与可选错误字段', (t) => {
  const outDir = path.join(createTempDir(t, 'custom-inject-provider'), 'out')
  generate({ outDir, topics: ['base'] })
  const baseData = readData(outDir)
  const activeName = baseData.settings.providers[0].name

  const spec = {
    spaces: [
      {
        name: '供应商覆盖空间',
        history: [
          {
            providerName: activeName,
            input: '无模型问题',
            output: '',
            error: '演示错误',
          },
        ],
      },
    ],
  }
  generate({ outDir, mode: 'append', topics: ['custom-inject'], customSpecRaw: JSON.stringify(spec) })

  const data = readData(outDir)
  const space = data.spaces.find((item) => item.name === '供应商覆盖空间')
  assert.ok(space)
  // 未提供 templates 时自动生成一颗默认模板。
  assert.equal(space.templates.length, 1)
  assert.match(space.templates[0].name, /^自定义模板 b002-01$/u)
  const entry = readHistory(outDir).items[0]
  assert.equal(entry.providerId, baseData.settings.providers[0].id)
  assert.equal(entry.model, 'demo-model-b002-custom')
  assert.equal(entry.output, '')
  assert.equal(entry.error, '演示错误')
})

test('custom-inject：相同规格重复 append 时名称自动去重且互不覆盖', (t) => {
  const workspace = createTempDir(t, 'custom-inject-unique')
  const outDir = path.join(workspace, 'out')
  const raw = JSON.stringify(makeSpec())

  generate({ outDir, topics: ['base'] })
  const first = generate({ outDir, mode: 'append', topics: ['custom-inject'], customSpecRaw: raw })
  const second = generate({ outDir, mode: 'append', topics: ['custom-inject'], customSpecRaw: raw })
  assert.equal(first.batchIndex, 2)
  assert.equal(second.batchIndex, 3)

  const data = readData(outDir)
  const names = data.spaces.map((space) => space.name)
  assert.equal(new Set(names).size, names.length)
  assert.equal(names.includes('自定义演示空间'), true)
  assert.equal(names.includes('自定义演示空间 ·b003'), true)
  assert.equal(readHistory(outDir).items.length, 2)
})

test('custom-inject：非法规格显式报错并回滚输出目录', (t) => {
  const workspace = createTempDir(t, 'custom-inject-errors')
  const cases = [
    { id: 'missing-raw', raw: null, pattern: /custom-inject 需要/u },
    { id: 'empty-object', raw: '{}', pattern: /spaces 必须是非空数组/u },
    { id: 'invalid-json', raw: '{invalid', pattern: /不是合法 JSON/u },
    {
      id: 'unknown-top-level',
      raw: JSON.stringify({ spaces: [], extra: {} }),
      pattern: /未知字段/u,
    },
    {
      id: 'unknown-template',
      raw: JSON.stringify({
        spaces: [{ name: '空间', templates: [{ name: '模板' }], history: [{ templateName: '缺失', input: '问题' }] }],
      }),
      pattern: /不存在的模板/u,
    },
    {
      id: 'unknown-provider',
      raw: JSON.stringify({
        spaces: [{ name: '空间', history: [{ providerName: '缺失供应商', input: '问题' }] }],
      }),
      pattern: /不存在的供应商/u,
    },
    {
      id: 'duplicate-template',
      raw: JSON.stringify({
        spaces: [{ name: '空间', templates: [{ name: '模板' }, { name: '模板' }] }],
      }),
      pattern: /模板名称重复/u,
    },
    {
      id: 'unknown-history-field',
      raw: JSON.stringify({
        spaces: [{ name: '空间', history: [{ input: '问题', images: [] }] }],
      }),
      pattern: /未知字段/u,
    },
    {
      id: 'bad-created-at',
      raw: JSON.stringify({
        spaces: [{ name: '空间', history: [{ input: '问题', createdAt: '2026/01/01' }] }],
      }),
      pattern: /RFC3339/u,
    },
  ]

  for (const item of cases) {
    const outDir = path.join(workspace, item.id)
    let captured = null
    assert.throws(
      () => generate({ outDir, topics: ['custom-inject'], customSpecRaw: item.raw }),
      (error) => {
        captured = error
        assert.ok(error instanceof TestDataError)
        assert.match(error.message, item.pattern)
        assert.match(error.message, /示例/u)
        return true
      },
      `${item.id} 未按其语义显式报错`,
    )
    assert.ok(captured)
    assert.equal(fs.existsSync(outDir), false, `${item.id} 失败后应回滚输出目录`)
  }
})
