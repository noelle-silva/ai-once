import { TestDataError } from './errors.mjs'
import { assertNonEmptyString } from './validation.mjs'

const KIND_PATTERN = /^[A-Za-z0-9]+$/u
const PREFIX_PATTERN = /^b\d{3,}$/u

// 批次内全局 ID 分配器：同一批次的所有主题共用一套计数，
// 保证 providers / spaces / templates / history / images 的 ID 在整份数据里全局唯一。
// 批次前缀参与 ID，append 产生的新批次天然不会与历史批次冲突。
export function createIdAllocator(batchPrefix) {
  assertNonEmptyString(batchPrefix, 'batchPrefix')
  if (!PREFIX_PATTERN.test(batchPrefix)) {
    throw new TestDataError(`batchPrefix 必须形如 b001，实际为 ${batchPrefix}`)
  }

  const counters = new Map()

  return {
    batchPrefix,
    next(kind, width = 2) {
      assertNonEmptyString(kind, 'ID 类别')
      if (!KIND_PATTERN.test(kind)) {
        throw new TestDataError(`ID 类别必须由字母或数字组成，实际为 ${kind}`)
      }
      if (!Number.isSafeInteger(width) || width < 1) {
        throw new TestDataError('ID 序号宽度必须是正整数')
      }
      const nextValue = (counters.get(kind) ?? 0) + 1
      counters.set(kind, nextValue)
      return `${kind}-${batchPrefix}-${String(nextValue).padStart(width, '0')}`
    },
  }
}
