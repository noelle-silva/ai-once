// 域纯函数属性测试：以固定种子与固定运行次数锁定 ai-once 的数学与业务不变量。
//
// 种子默认 20261210，可通过 PROPERTY_SEED 覆盖以复现或抽测；非法取值立即抛错，
// 不静默回落。本文件不使用 Date.now() / Math.random()，失败时 fast-check 会给出
// 可直接复现的输入。
import { describe, expect, test } from 'vitest'
import fc from 'fast-check'
import type { HistorySettings, Space, SpaceHistorySettings } from '../types'
import {
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_LAUNCH_INFO,
  DEFAULT_MODEL_REQUEST_TIMEOUT_SECONDS,
  MAX_REQUEST_TIMEOUT_SECONDS,
  MIN_REQUEST_TIMEOUT_SECONDS,
  appRequestTimeoutMs,
  appRequestTimeoutSeconds,
  createDefaultProvider,
  createDefaultSpace,
  createDefaultTemplate,
  effectiveHistorySettings,
  errorMessage,
  formatBytes,
  modelCoordinate,
  normalizeHistoryLimit,
  normalizeRequestTimeoutSeconds,
  normalizeTimeoutSettings,
  parseModelCoordinate,
} from './aiOnceDomain'
import { createAiOnceUiState } from '../ui/state'

const DEFAULT_SEED = 20261210
const NUM_RUNS = 100

/** 解析外部种子：缺省用固定种子，任何非法值立即抛错，绝不静默回落。 */
function resolveSeed(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_SEED
  const text = raw.trim()
  if (!/^\d+$/.test(text)) {
    throw new Error(`PROPERTY_SEED 必须是十进制的非负整数，收到：${JSON.stringify(raw)}`)
  }
  const seed = Number(text)
  if (!Number.isSafeInteger(seed)) {
    throw new Error(`PROPERTY_SEED 超出安全整数范围：${JSON.stringify(raw)}`)
  }
  return seed
}

const PROPERTY_SEED = resolveSeed(process.env.PROPERTY_SEED)
const RUN_OPTIONS = { seed: PROPERTY_SEED, numRuns: NUM_RUNS } as const

/** 覆盖有限、非有限、负数与超大值的数值输入域。 */
const arbitraryNumber = fc.oneof(
  fc.double({ noNaN: false, noDefaultInfinity: false }),
  fc.integer(),
  fc.constant(Number.NaN),
  fc.constant(Number.POSITIVE_INFINITY),
  fc.constant(Number.NEGATIVE_INFINITY),
  fc.constant(Number.MAX_SAFE_INTEGER),
  fc.constant(Number.MIN_SAFE_INTEGER),
)

/** 不含分隔符的模型坐标片段，保证字符串拼接后仍可无歧义解析。 */
const arbitraryCoordinatePart = fc
  .string({ minLength: 1 })
  .map(value => value.replace(/\//g, '_'))

function arbitraryHistorySettings(): fc.Arbitrary<HistorySettings> {
  return fc.record({ enabled: fc.boolean(), limit: arbitraryNumber })
}

function spaceWithHistory(history: SpaceHistorySettings): Space {
  return {
    id: 'space-property',
    name: '属性空间',
    createdAt: 0,
    updatedAt: 0,
    defaultModelByProvider: {},
    activeTemplateId: '',
    templates: [],
    history,
  }
}

const arbitrarySpaceOrNull: fc.Arbitrary<Space | null> = fc.oneof(
  fc.constant(null),
  fc
    .record({ override: fc.boolean(), enabled: fc.boolean(), limit: arbitraryNumber })
    .map(spaceWithHistory),
)

describe('域纯函数属性不变量', () => {
  test('请求等待秒数归一化始终收敛到合法闭区间且幂等', () => {
    fc.assert(
      fc.property(arbitraryNumber, value => {
        const normalized = normalizeRequestTimeoutSeconds(value)
        expect(Number.isInteger(normalized)).toBe(true)
        expect(normalized).toBeGreaterThanOrEqual(MIN_REQUEST_TIMEOUT_SECONDS)
        expect(normalized).toBeLessThanOrEqual(MAX_REQUEST_TIMEOUT_SECONDS)
        expect(normalizeRequestTimeoutSeconds(normalized)).toBe(normalized)
      }),
      RUN_OPTIONS,
    )
  })

  test('请求等待秒数在任意有限回落值下仍收敛到合法闭区间', () => {
    fc.assert(
      fc.property(
        arbitraryNumber,
        fc.double({ noNaN: true, noDefaultInfinity: true }),
        (value, fallback) => {
          const normalized = normalizeRequestTimeoutSeconds(value, fallback)
          expect(Number.isInteger(normalized)).toBe(true)
          expect(normalized).toBeGreaterThanOrEqual(MIN_REQUEST_TIMEOUT_SECONDS)
          expect(normalized).toBeLessThanOrEqual(MAX_REQUEST_TIMEOUT_SECONDS)
        },
      ),
      RUN_OPTIONS,
    )
  })

  test('等待设置归一化幂等，应用等待毫秒始终等于秒数的一千倍', () => {
    const arbitrarySettings = fc.oneof(
      fc.constant(undefined),
      fc.constant(null),
      fc.record({ modelRequestTimeoutSeconds: arbitraryNumber }),
    )
    fc.assert(
      fc.property(arbitrarySettings, settings => {
        const first = normalizeTimeoutSettings(settings)
        const second = normalizeTimeoutSettings(first)
        expect(second).toEqual(first)
        expect(first.modelRequestTimeoutSeconds).toBeGreaterThanOrEqual(MIN_REQUEST_TIMEOUT_SECONDS)
        expect(first.modelRequestTimeoutSeconds).toBeLessThanOrEqual(MAX_REQUEST_TIMEOUT_SECONDS)

        const seconds = appRequestTimeoutSeconds(settings)
        expect(seconds).toBe(first.modelRequestTimeoutSeconds + 15)
        expect(appRequestTimeoutMs(settings)).toBe(seconds * 1000)
      }),
      RUN_OPTIONS,
    )
  })

  test('历史条数归一化下界恒为一且幂等', () => {
    fc.assert(
      fc.property(arbitraryNumber, value => {
        const limit = normalizeHistoryLimit(value)
        expect(Number.isInteger(limit)).toBe(true)
        expect(limit).toBeGreaterThanOrEqual(1)
        expect(normalizeHistoryLimit(limit)).toBe(limit)
      }),
      RUN_OPTIONS,
    )
  })

  test('有效历史设置取数正确、条数合法、幂等且不修改输入', () => {
    fc.assert(
      fc.property(
        arbitraryHistorySettings(),
        arbitrarySpaceOrNull,
        (globalSettings, space) => {
          const frozenGlobal = Object.freeze({ ...globalSettings })
          const frozenSpace = space
            ? Object.freeze({ ...space, history: Object.freeze({ ...space.history }) })
            : null

          const effective = effectiveHistorySettings(frozenSpace, frozenGlobal)
          expect(Number.isInteger(effective.limit)).toBe(true)
          expect(effective.limit).toBeGreaterThanOrEqual(1)
          if (frozenSpace?.history.override) {
            expect(effective.enabled).toBe(frozenSpace.history.enabled)
            expect(effective.limit).toBe(normalizeHistoryLimit(frozenSpace.history.limit))
          } else {
            expect(effective.enabled).toBe(frozenGlobal.enabled)
            expect(effective.limit).toBe(normalizeHistoryLimit(frozenGlobal.limit))
          }

          const again = effectiveHistorySettings(frozenSpace, effective)
          expect(again).toEqual(effective)
          expect(frozenGlobal).toEqual(globalSettings)
          if (frozenSpace && space) expect(frozenSpace).toEqual(space)
        },
      ),
      RUN_OPTIONS,
    )
  })

  test('errorMessage 对任意错误形态都不抛错且返回非空字符串', () => {
    // 覆盖任务约定的错误载体：Error、普通对象、字符串、数字、布尔、null 与 undefined。
    const arbitraryError = fc.oneof(
      fc.string().map(message => new Error(message)),
      fc.object(),
      fc.string(),
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
      fc.constant(undefined),
    )
    fc.assert(
      fc.property(arbitraryError, fc.string({ minLength: 1 }), (error, fallback) => {
        let message = ''
        expect(() => {
          message = errorMessage(error, fallback)
        }).not.toThrow()
        expect(typeof message).toBe('string')
        expect(message.length).toBeGreaterThan(0)
      }),
      RUN_OPTIONS,
    )
  })

  test('errorMessage 优先取 message，其次取原值，最后回落文本', () => {
    expect(errorMessage(new Error('后台启动失败'), '回落')).toBe('后台启动失败')
    expect(errorMessage('直接消息', '回落')).toBe('直接消息')
    expect(errorMessage('', '回落')).toBe('回落')
    expect(errorMessage(null, '回落')).toBe('回落')
    expect(errorMessage(undefined, '回落')).toBe('回落')
    expect(errorMessage(0, '回落')).toBe('回落')
    expect(errorMessage({ message: '' }, '回落')).toBe('[object Object]')
  })

  test('界面初始状态默认值恒成立，且每次创建互不共享引用', () => {
    fc.assert(
      fc.property(
        fc.record({ prompt: fc.string(), answer: fc.string(), spaceName: fc.string() }),
        patch => {
          const first = createAiOnceUiState()
          expect(first).toEqual(createAiOnceUiState())
          expect(first.phase).toBe('starting')
          expect(first.view).toBe('spaces')
          expect(first.dialog).toBe('')
          expect(first.busy).toBe(false)
          expect(first.asking).toBe(false)
          expect(first.error).toBe('')
          expect(first.history).toEqual([])
          expect(first.launchInfo).toEqual(DEFAULT_LAUNCH_INFO)
          expect(first.spaceRename.open).toBe(false)
          expect(first.confirmDeleteSpace.open).toBe(false)

          first.prompt = patch.prompt
          first.answer = patch.answer
          first.spaceName = patch.spaceName
          first.history.push({
            id: 'history-1',
            spaceId: 'space-1',
            templateId: 'template-1',
            providerId: 'provider-1',
            model: 'model-1',
            input: '',
            output: '',
            images: [],
            createdAt: '2026-12-11T00:00:00.000Z',
          })
          first.launchInfo.launched = true
          first.spaceRename.open = true

          const second = createAiOnceUiState()
          expect(second).toEqual(createAiOnceUiState())
          expect(second.history).toEqual([])
          expect(second.launchInfo).toEqual(DEFAULT_LAUNCH_INFO)
          expect(second.spaceRename.open).toBe(false)
          expect(second.history).not.toBe(first.history)
          expect(second.launchInfo).not.toBe(first.launchInfo)
          expect(DEFAULT_LAUNCH_INFO.launched).toBe(false)
        },
      ),
      RUN_OPTIONS,
    )
  })

  test('模型坐标拼接与解析在不含分隔符时严格互逆', () => {
    fc.assert(
      fc.property(arbitraryCoordinatePart, arbitraryCoordinatePart, (providerName, modelId) => {
        const coordinate = modelCoordinate(providerName, modelId)
        expect(coordinate).toBe(`${providerName}/${modelId}`)
        expect(parseModelCoordinate(coordinate)).toEqual({
          providerName: providerName.trim(),
          modelId: modelId.trim(),
        })
      }),
      RUN_OPTIONS,
    )
  })

  test('模型坐标任一片段为空时整体为空，解析任意值都不抛错', () => {
    fc.assert(
      fc.property(arbitraryCoordinatePart, arbitraryCoordinatePart, fc.string(), (providerName, modelId, raw) => {
        expect(modelCoordinate('', modelId)).toBe('')
        expect(modelCoordinate(providerName, '')).toBe('')
        expect(modelCoordinate('', '')).toBe('')

        const parsed = parseModelCoordinate(raw)
        expect(typeof parsed.providerName).toBe('string')
        expect(typeof parsed.modelId).toBe('string')
        expect(parsed.providerName.includes('/')).toBe(false)
        if (raw.indexOf('/') <= 0) expect(parsed.providerName).toBe('')
      }),
      RUN_OPTIONS,
    )
  })

  test('字节格式化对非正数与非有限值恒为 0 B，对正常范围输出固定单位形态', () => {
    fc.assert(
      fc.property(fc.oneof(fc.constant(Number.NaN), fc.double({ max: 0, noNaN: true })), value => {
        expect(formatBytes(value)).toBe('0 B')
      }),
      RUN_OPTIONS,
    )
    fc.assert(
      fc.property(fc.double({ min: 0, max: 2 ** 50, noNaN: true, noDefaultInfinity: true }), value => {
        expect(formatBytes(value)).toMatch(/^\d+(?:\.\d)? (?:B|KB|MB)$/)
      }),
      RUN_OPTIONS,
    )
  })

  test('默认域构造函数保留稳定默认值并返回独立对象', () => {
    fc.assert(
      fc.property(fc.constant(null), () => {
        expect(createDefaultTemplate().name).toBe('默认')
        expect(createDefaultSpace().name).toBe('默认空间')
        expect(createDefaultSpace().templates.length).toBe(1)
        expect(createDefaultProvider().baseUrl).toBe('https://api.openai.com/v1')
        expect(DEFAULT_HISTORY_LIMIT).toBeGreaterThanOrEqual(1)
        expect(DEFAULT_MODEL_REQUEST_TIMEOUT_SECONDS).toBe(600)
        expect(DEFAULT_MODEL_REQUEST_TIMEOUT_SECONDS).toBeLessThanOrEqual(MAX_REQUEST_TIMEOUT_SECONDS)
      }),
      RUN_OPTIONS,
    )
  })
})
