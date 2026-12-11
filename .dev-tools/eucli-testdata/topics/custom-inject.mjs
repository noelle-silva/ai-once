import {
  createHistoryEntry,
  isValidRfc3339,
  readHistoryDocument,
  writeHistoryDocument,
} from '../engine/history-io.mjs'
import { createSpace, createTemplate, readDataDocument, writeDataDocument } from '../engine/data-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { registerTopic } from '../engine/registry.mjs'
import {
  assertNonEmptyString,
  assertPlainObject,
  assertString,
  isNonEmptyString,
  isPlainObject,
} from '../engine/validation.mjs'

const TOP_LEVEL_KEYS = ['spaces']
const SPACE_KEYS = ['name', 'templates', 'history']
const TEMPLATE_KEYS = ['name', 'systemPrompt']
const HISTORY_KEYS = ['templateName', 'providerName', 'model', 'input', 'output', 'error', 'createdAt']

const SPEC_EXAMPLE = `{
  "spaces": [
    {
      "name": "自定义演示空间",
      "templates": [{ "name": "自定义模板", "systemPrompt": "你是定向注入的模板。" }],
      "history": [
        {
          "templateName": "自定义模板",
          "model": "demo-model",
          "input": "自定义问题",
          "output": "自定义回答"
        }
      ]
    }
  ]
}`

function specError(message, cause) {
  return new TestDataError(`${message}\n示例：\n${SPEC_EXAMPLE}`, cause === undefined ? undefined : { cause })
}

function assertKnownKeys(value, allowed, label) {
  const unknownKeys = Object.keys(value).filter((key) => !allowed.includes(key))
  if (unknownKeys.length > 0) {
    throw specError(`${label} 含未知字段：${unknownKeys.join('、')}；仅允许 ${allowed.join('、')}。`)
  }
}

function parseSpec(raw) {
  if (!isNonEmptyString(raw)) {
    throw specError('custom-inject 需要 JSON 规格：请通过 --custom-file 或 --custom-json 提供。')
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw specError(`custom-inject 规格不是合法 JSON：${detail}`, error)
  }
  if (!isPlainObject(parsed)) {
    throw specError('custom-inject 规格必须是 JSON 对象。')
  }
  assertKnownKeys(parsed, TOP_LEVEL_KEYS, 'custom-inject 规格')

  if (!Array.isArray(parsed.spaces) || parsed.spaces.length === 0) {
    throw specError('custom-inject 规格的 spaces 必须是非空数组。')
  }
  parsed.spaces.forEach((space, index) => {
    assertPlainObject(space, `custom-inject 规格 spaces[${index}]`)
    assertKnownKeys(space, SPACE_KEYS, `custom-inject 规格 spaces[${index}]`)
    assertNonEmptyString(space.name, `custom-inject 规格 spaces[${index}].name`)

    if (space.templates !== undefined) {
      if (!Array.isArray(space.templates) || space.templates.length === 0) {
        throw specError(`custom-inject 规格 spaces[${index}].templates 必须是非空数组。`)
      }
      space.templates.forEach((template, templateIndex) => {
        assertPlainObject(template, `custom-inject 规格 spaces[${index}].templates[${templateIndex}]`)
        assertKnownKeys(
          template,
          TEMPLATE_KEYS,
          `custom-inject 规格 spaces[${index}].templates[${templateIndex}]`,
        )
        assertNonEmptyString(
          template.name,
          `custom-inject 规格 spaces[${index}].templates[${templateIndex}].name`,
        )
        if (template.systemPrompt !== undefined) {
          assertString(
            template.systemPrompt,
            `custom-inject 规格 spaces[${index}].templates[${templateIndex}].systemPrompt`,
          )
        }
      })
    }

    if (space.history !== undefined) {
      if (!Array.isArray(space.history)) {
        throw specError(`custom-inject 规格 spaces[${index}].history 必须是数组。`)
      }
      space.history.forEach((entry, historyIndex) => {
        assertPlainObject(entry, `custom-inject 规格 spaces[${index}].history[${historyIndex}]`)
        assertKnownKeys(
          entry,
          HISTORY_KEYS,
          `custom-inject 规格 spaces[${index}].history[${historyIndex}]`,
        )
        assertNonEmptyString(
          entry.input,
          `custom-inject 规格 spaces[${index}].history[${historyIndex}].input`,
        )
        if (entry.output !== undefined) {
          assertString(
            entry.output,
            `custom-inject 规格 spaces[${index}].history[${historyIndex}].output`,
          )
        }
        for (const field of ['templateName', 'providerName', 'model', 'error']) {
          if (entry[field] !== undefined) {
            assertString(
              entry[field],
              `custom-inject 规格 spaces[${index}].history[${historyIndex}].${field}`,
            )
          }
        }
        if (entry.createdAt !== undefined && !isValidRfc3339(entry.createdAt)) {
          throw specError(
            `custom-inject 规格 spaces[${index}].history[${historyIndex}].createdAt 必须是 RFC3339 字符串。`,
          )
        }
      })
    }
  })

  return parsed
}

// 定向注入的名称冲突消解：保留首个可用名称，后续追加批次标识，绝不覆盖既有空间。
function resolveUniqueName(desiredName, existingNames, batchPrefix) {
  if (!existingNames.has(desiredName)) {
    existingNames.add(desiredName)
    return desiredName
  }
  const baseName = `${desiredName} ·${batchPrefix}`
  if (!existingNames.has(baseName)) {
    existingNames.add(baseName)
    return baseName
  }
  let suffix = 2
  for (;;) {
    const candidate = `${baseName}-${suffix}`
    if (!existingNames.has(candidate)) {
      existingNames.add(candidate)
      return candidate
    }
    suffix += 1
  }
}

function resolveProvider(data, providerName, spaceLabel) {
  if (providerName === undefined || providerName.trim() === '') {
    const active = data.settings.providers.find(
      (provider) => provider.id === data.settings.activeProviderId,
    )
    if (!active) {
      throw new TestDataError(`custom-inject 无法确定 ${spaceLabel} 的供应商：当前活动供应商不存在`)
    }
    return active
  }
  const provider = data.settings.providers.find((item) => item.name === providerName)
  if (!provider) {
    throw specError(
      `custom-inject 的 ${spaceLabel} 引用了不存在的供应商：${providerName}；` +
        `可用供应商：${data.settings.providers.map((item) => item.name).join('、')}`,
    )
  }
  return provider
}

function defaultModelFor(provider, batchPrefix) {
  if (provider.modelsCache.items.length > 0) {
    return provider.modelsCache.items[0]
  }
  return `demo-model-${batchPrefix}-custom`
}

export const customInjectTopic = {
  name: 'custom-inject',
  category: 'custom',
  description: '按 JSON 规格定向注入自定义空间、提示词模板与问答历史记录',
  standaloneRaw: false,
  generate(context) {
    const spec = parseSpec(context.customSpecRaw)
    const data = readDataDocument(context.outDir)
    const history = readHistoryDocument(context.outDir, context)

    const existingSpaceNames = new Set(data.spaces.map((space) => space.name))
    const newSpaces = []
    const entries = []
    let templateCount = 0

    for (let spaceIndex = 0; spaceIndex < spec.spaces.length; spaceIndex += 1) {
      const specSpace = spec.spaces[spaceIndex]
      const spaceLabel = `spaces[${spaceIndex}]`
      const spaceName = resolveUniqueName(specSpace.name.trim(), existingSpaceNames, context.batchPrefix)

      const injectedTemplates = (specSpace.templates ?? []).map((template) => ({
        name: template.name.trim(),
        systemPrompt: template.systemPrompt ?? '',
      }))
      const seenTemplateNames = new Set()
      for (const template of injectedTemplates) {
        if (seenTemplateNames.has(template.name)) {
          throw specError(`custom-inject 的 ${spaceLabel} 模板名称重复：${template.name}`)
        }
        seenTemplateNames.add(template.name)
      }
      if (injectedTemplates.length === 0) {
        injectedTemplates.push({
          name: `自定义模板 ${context.batchPrefix}-${String(spaceIndex + 1).padStart(2, '0')}`,
          systemPrompt: '',
        })
      }

      const spaceTemplates = injectedTemplates.map((template) =>
        createTemplate({
          id: context.alloc.next('tpl'),
          name: template.name,
          systemPrompt: template.systemPrompt,
        }),
      )
      templateCount += spaceTemplates.length
      const templateByName = new Map(spaceTemplates.map((template) => [template.name, template]))
      const spaceId = context.alloc.next('space')

      const modelsByProvider = {}
      const spaceEntries = []
      const specHistory = specSpace.history ?? []
      for (let historyIndex = 0; historyIndex < specHistory.length; historyIndex += 1) {
        const historySpec = specHistory[historyIndex]
        const provider = resolveProvider(data, historySpec.providerName, spaceLabel)
        const templateName = historySpec.templateName ?? spaceTemplates[0].name
        const template = templateByName.get(templateName)
        if (!template) {
          throw specError(
            `custom-inject 的 ${spaceLabel} 历史记录引用了不存在的模板：${templateName}；` +
              `可用模板：${spaceTemplates.map((item) => item.name).join('、')}`,
          )
        }
        const model = isNonEmptyString(historySpec.model)
          ? historySpec.model.trim()
          : defaultModelFor(provider, context.batchPrefix)
        modelsByProvider[provider.id] = model
        spaceEntries.push(
          createHistoryEntry({
            id: context.alloc.next('hist', 4),
            spaceId,
            templateId: template.id,
            providerId: provider.id,
            model,
            input: historySpec.input.trim(),
            output: historySpec.output ?? '',
            error: historySpec.error,
            images: [],
            createdAtMs: historySpec.createdAt
              ? Date.parse(historySpec.createdAt)
              : context.baseTimeMs - historyIndex * 60000,
          }),
        )
      }

      const providersInSpace = Object.keys(modelsByProvider)
      const defaultProviderId = providersInSpace.length > 0
        ? providersInSpace[0]
        : data.settings.activeProviderId
      if (modelsByProvider[defaultProviderId] === undefined) {
        modelsByProvider[defaultProviderId] = defaultModelFor(
          resolveProvider(data, undefined, spaceLabel),
          context.batchPrefix,
        )
      }

      newSpaces.push(
        createSpace({
          id: spaceId,
          name: spaceName,
          createdAtMs: context.baseTimeMs,
          updatedAtMs: context.baseTimeMs,
          defaultModelByProvider: modelsByProvider,
          activeTemplateId: spaceTemplates[0].id,
          templates: spaceTemplates,
          history: {
            override: false,
            enabled: true,
            limit: context.defaults.historyLimit,
          },
        }),
      )
      entries.push(...spaceEntries)
    }

    data.spaces.push(...newSpaces)
    writeDataDocument(context.outDir, data)

    history.items = [...entries, ...history.items]
    writeHistoryDocument(context.outDir, history, context)

    return {
      counts: {
        spaces: newSpaces.length,
        templates: templateCount,
        historyEntries: entries.length,
      },
      notes: ['已按规格注入自定义空间、模板与历史记录'],
    }
  },
}

registerTopic(customInjectTopic)
