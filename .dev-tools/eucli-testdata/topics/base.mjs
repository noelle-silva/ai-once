import fs from 'node:fs'
import { writeJsonAtomic } from '../engine/atomic-file.mjs'
import {
  APP_ID,
  assertContractVersion,
  createDefaultDataDocument,
  META_FILE,
  MIGRATIONS_FILE,
  metaDocumentPath,
  migrationsDocumentPath,
  readDataDocument,
  readJsonObjectDocument,
  writeDataDocument,
} from '../engine/data-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import {
  assertHistoryDocument,
  emptyHistoryDocument,
  readHistoryDocument,
  writeHistoryDocument,
} from '../engine/history-io.mjs'
import { defaultRegistry } from '../engine/registry.mjs'
import { assertNonEmptyString, assertPlainObject } from '../engine/validation.mjs'

export const MIGRATION_SOURCE_FRESH = 'fresh'

function assertMetaDocument(meta, context) {
  assertPlainObject(meta, '数据契约元信息')
  assertContractVersion(meta.schemaVersion, context.dataSchemaVersion, '数据契约元信息 schemaVersion')
  if (meta.app !== APP_ID) {
    throw new TestDataError(`数据契约元信息 app 必须是 "${APP_ID}"，实际为 ${String(meta.app)}`)
  }
  assertNonEmptyString(meta.createdAt, '数据契约元信息 createdAt')
}

function assertMigrationsDocument(migrations, context) {
  assertPlainObject(migrations, '数据迁移账本')
  assertContractVersion(migrations.schemaVersion, context.migrationSchemaVersion, '数据迁移账本 schemaVersion')
  if (!Array.isArray(migrations.items)) {
    throw new TestDataError('数据迁移账本 items 必须是数组')
  }
}

// append 批次只核验既有基底，绝不覆盖任何已有文件内容。
function reuseExistingBase(context) {
  const meta = readJsonObjectDocument(context.outDir, META_FILE, '数据契约元信息')
  assertMetaDocument(meta, context)

  const migrations = readJsonObjectDocument(context.outDir, MIGRATIONS_FILE, '数据迁移账本')
  assertMigrationsDocument(migrations, context)

  const data = readDataDocument(context.outDir)
  assertContractVersion(data.version, context.dataVersion, '数据文件 version')

  const history = readHistoryDocument(context.outDir, context)
  assertHistoryDocument(history, context)

  return {
    counts: { meta: 0, migrations: 0, data: 0, history: 0 },
    notes: ['复用已有基底文件，未覆盖任何内容'],
  }
}

function writeFreshBase(context) {
  fs.mkdirSync(context.outDir, { recursive: true })
  writeJsonAtomic(metaDocumentPath(context.outDir), {
    schemaVersion: context.dataSchemaVersion,
    createdAt: context.baseTimeISO,
    app: APP_ID,
  })
  writeJsonAtomic(migrationsDocumentPath(context.outDir), {
    schemaVersion: context.migrationSchemaVersion,
    items: [
      {
        id: `to-data-v${context.dataVersion}`,
        source: MIGRATION_SOURCE_FRESH,
        createdAt: context.baseTimeISO,
      },
    ],
  })
  writeDataDocument(
    context.outDir,
    createDefaultDataDocument({
      dataVersion: context.dataVersion,
      defaults: context.defaults,
      ids: context.alloc,
      baseTimeMs: context.baseTimeMs,
    }),
  )
  writeHistoryDocument(context.outDir, emptyHistoryDocument(context), context)

  return {
    counts: { meta: 1, migrations: 1, data: 1, history: 1 },
    notes: [],
  }
}

export const baseTopic = {
  name: 'base',
  category: 'base',
  description: '必备基底：契约元信息、迁移账本、规范化默认数据与空历史记录',
  standaloneRaw: false,
  generate(context) {
    if (context.mode === 'append') return reuseExistingBase(context)
    return writeFreshBase(context)
  },
}

export function registerBaseTopic(registry) {
  if (!registry || typeof registry.registerTopic !== 'function') {
    throw new TestDataError('registerBaseTopic 需要有效的主题注册表')
  }
  registry.registerTopic(baseTopic)
  return registry
}

registerBaseTopic(defaultRegistry)
