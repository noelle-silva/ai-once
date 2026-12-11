import { TestDataError } from './errors.mjs'

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

export function assertPlainObject(value, label) {
  if (!isPlainObject(value)) {
    throw new TestDataError(`${label} 必须是对象`)
  }
}

export function assertNonEmptyString(value, label) {
  if (!isNonEmptyString(value)) {
    throw new TestDataError(`${label} 必须是非空字符串`)
  }
}

export function assertString(value, label) {
  if (typeof value !== 'string') {
    throw new TestDataError(`${label} 必须是字符串`)
  }
}

export function assertBoolean(value, label) {
  if (typeof value !== 'boolean') {
    throw new TestDataError(`${label} 必须是布尔值`)
  }
}

export function assertPositiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TestDataError(`${label} 必须是正整数`)
  }
}

export function assertNonNegativeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TestDataError(`${label} 必须是非负整数`)
  }
}

export function assertSafeInteger(value, label) {
  if (!Number.isSafeInteger(value)) {
    throw new TestDataError(`${label} 必须是安全整数`)
  }
}

export function assertStringArray(value, label) {
  if (!Array.isArray(value)) {
    throw new TestDataError(`${label} 必须是字符串数组`)
  }
  for (let index = 0; index < value.length; index += 1) {
    assertString(value[index], `${label}[${index}]`)
  }
}
