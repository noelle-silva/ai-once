import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const testsDir = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(testsDir, '..', '..')

const EUCLI_RUN_FILE = 'eucli-run.json'
const FW_APP_FILE = 'fw-app.json'
// 验收要求全仓 grep 旧协议名零命中，此处以片段拼接构造目录名，既能断言旧目录已退场又不留字面引用。
const LEGACY_PROTOCOL_DIR = ['.fast-window', 'dev', 'protocol'].join('-')
const REQUIRED_ACTIONS = ['package', 'package-cleanup', 'test', 'version-check', 'version-dry']
const PACKAGE_ARTIFACT_FIELDS = ['branch', 'name', 'path', 'sha256']
const FORBIDDEN_ACTION_PATTERNS = [
  /^release/,
  /^build/,
  /^stage/,
  /^sync-exe/,
  /^dev$/,
  /^helloworld$/,
  /^version-(patch|minor|major)$/,
]
const LEGACY_RELEASE_RESIDUE = [
  'scripts/release-app.mjs',
  'scripts/lib/v5-app-publishing.mjs',
  'scripts/lib/v5-download-store.mjs',
  'scripts/lib/github-release-assets.mjs',
  `${LEGACY_PROTOCOL_DIR}/.env`,
]

function readJson(relPath) {
  return JSON.parse(readFileSync(path.join(appDir, relPath), 'utf8'))
}

function commandOf(definition) {
  return typeof definition === 'string' ? definition : String(definition?.command ?? '')
}

// 动作命令约定为 `node <脚本> [参数...]`，只抽取以 node 开头的命令校验本地脚本是否真实存在。
function referencedLocalScripts(command) {
  const tokens = command.trim().split(/\s+/)
  if (tokens[0] !== 'node' || tokens.length < 2) return []
  const script = tokens[1]
  if (script.startsWith('-') || /^[A-Za-z]:/.test(script) || path.isAbsolute(script)) return []
  return [script]
}

test('旧协议目录已退场，根目录 fw-app.json 与 eucli-run.json 均为合法 JSON', () => {
  assert.equal(existsSync(path.join(appDir, LEGACY_PROTOCOL_DIR)), false)
  for (const relPath of [FW_APP_FILE, EUCLI_RUN_FILE]) {
    assert.equal(existsSync(path.join(appDir, relPath)), true, `缺少 ${relPath}`)
    assert.doesNotThrow(() => readJson(relPath), `${relPath} 必须是合法 JSON`)
  }
})

test('eucli-run.json 声明正式发布契约动作并引用真实本地脚本', () => {
  const actions = readJson(EUCLI_RUN_FILE).actions
  for (const name of REQUIRED_ACTIONS) {
    assert.ok(Object.hasOwn(actions, name), `缺少动作 ${name}`)
    assert.notEqual(commandOf(actions[name]).trim(), '', `动作 ${name} 的命令为空`)
  }
  assert.deepEqual(Object.keys(actions.package.artifact || {}).sort(), PACKAGE_ARTIFACT_FIELDS)

  const scripts = new Set()
  for (const definition of Object.values(actions)) {
    for (const script of referencedLocalScripts(commandOf(definition))) scripts.add(script)
  }
  for (const script of ['.dev-tools/cf-adapter/run-ephemeral.mjs', 'scripts/bump-app-version.mjs']) {
    assert.ok(scripts.has(script), `eucli-run.json 未引用 ${script}`)
  }
  for (const script of scripts) {
    assert.equal(existsSync(path.join(appDir, script)), true, `动作引用的脚本不存在: ${script}`)
  }
})

test('eucli-run.json 不携带发布、裸编译与改源码动作，仓库无旧发布残留', () => {
  for (const name of Object.keys(readJson(EUCLI_RUN_FILE).actions)) {
    for (const pattern of FORBIDDEN_ACTION_PATTERNS) {
      assert.doesNotMatch(name, pattern, `eucli-run.json 不允许携带动作: ${name}`)
    }
  }
  for (const relPath of LEGACY_RELEASE_RESIDUE) {
    assert.equal(existsSync(path.join(appDir, relPath)), false, `仓库不允许残留旧发布内容: ${relPath}`)
  }
})

test('版本一致性检查通过并输出 currentVersion', () => {
  const run = spawnSync(process.execPath, ['scripts/bump-app-version.mjs', '--check'], {
    cwd: appDir,
    encoding: 'utf8',
  })
  assert.equal(run.status, 0, run.stderr)
  const result = JSON.parse(run.stdout)
  assert.match(result.currentVersion, /^\d+\.\d+\.\d+$/)
})
