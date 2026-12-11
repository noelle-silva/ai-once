#!/usr/bin/env node
// verify-testdata：ai-once 测试数据生成器端到端验收原子。
//
// 场景 A（托管租约全链路验收）：
//   在 eucli-inst 命名租约内用 eucli-testdata 灌入 showcase 预设，再以
//   --append --topics custom-inject 追加定向标记；通过 eucli-inst up 拉起真实
//   轻量托管实例（真实编译的 ai-once-backend.exe 与 Vite 开发桥接），经真实
//   WebSocket RPC 逐项核验 aiOnce.health / aiOnce.data.get / aiOnce.history.list /
//   aiOnce.history.entry 的读取结果，并校验 history-images/ 下 PNG 附件文件头；
//   最后断言 down 的 protectReport.clean 与租约释放。
//
// 场景 B（冻结异常反证、旧版迁移与安全回收）：
//   用真实编译的 ai-once-backend.exe 实测 corrupt-data 启动期显式失败且不静默
//   覆盖原损坏字节；实测 corrupt-history 同样在启动期显式失败；实测 legacy-settings
//   副本能被真实侧车迁移为 data.json + _migrations.json（不修改原冻结目录）；
//   最后验证 eucli-testdata clean 的安全回收与非生成器目录拒绝。
//
// 协议对齐 backend-go/rpc.go：
//   - WebSocket 地址来自 ready 帧 ipc.url，鉴权令牌是启动时注入的会话令牌；
//   - 请求帧 { id, type: "request", method, params }；
//   - 响应帧 { id, type: "response", ok, result?, error? }。
//
// 全程零源码工作区污染：侧车编译到系统临时目录，所有租约在 finally 中回收。

import nodeAssert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-testdata/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const TESTDATA_CLI = path.join(REPO_ROOT, '.dev-tools', 'eucli-testdata', 'cli.mjs')

const IS_WINDOWS = process.platform === 'win32'
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const E2E_SPACE_NAME = 'E2E 注入空间'
const E2E_TEMPLATE_NAME = 'E2E 注入模板'
const E2E_INPUT = 'E2E 注入问题'
const E2E_OUTPUT = 'E2E 注入回答'
const E2E_MODEL = 'demo-e2e-model'

const CUSTOM_INJECT_SPEC = JSON.stringify({
  spaces: [
    {
      name: E2E_SPACE_NAME,
      templates: [
        { name: E2E_TEMPLATE_NAME, systemPrompt: '你是端到端验收注入的模板。' },
      ],
      history: [
        {
          templateName: E2E_TEMPLATE_NAME,
          model: E2E_MODEL,
          input: E2E_INPUT,
          output: E2E_OUTPUT,
        },
      ],
    },
  ],
})

const BACKEND_BUILD_TIMEOUT_MS = 180000
const INST_COMMAND_TIMEOUT_MS = 60000
const INST_UP_TIMEOUT_MS = 180000
const INST_DOWN_TIMEOUT_MS = 60000
const SIDECAR_READY_TIMEOUT_MS = 20000
const SIDECAR_EXIT_TIMEOUT_MS = 30000
const DEV_ENDPOINT_TIMEOUT_MS = 30000
const DEV_ENDPOINT_REQUEST_TIMEOUT_MS = 5000
const RPC_CONNECT_TIMEOUT_MS = 10000
const RPC_REQUEST_TIMEOUT_MS = 10000
const POLL_INTERVAL_MS = 250
const STOP_CHILD_TIMEOUT_MS = 5000

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function log(message) {
  process.stdout.write(`[verify-testdata] ${message}\n`)
}

function warn(message) {
  process.stderr.write(`[verify-testdata] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function compactOutput(text, limit = 3000) {
  const value = String(text || '').trim()
  return value.length > limit ? `${value.slice(0, limit)}…（已截断）` : value
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function pollUntil(description, probe, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastObservation = null
  while (Date.now() <= deadline) {
    try {
      const value = await probe()
      if (value !== undefined) return value
      lastObservation = value
    } catch (error) {
      lastObservation = { error: errorText(error) }
    }
    await delay(POLL_INTERVAL_MS)
  }
  throw new Error(
    `等待「${description}」超时（${timeoutMs}ms）；最后一次观测：${compactOutput(JSON.stringify(lastObservation))}`,
  )
}

function normalizedPathForCompare(value) {
  const resolved = path.resolve(String(value || ''))
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

function samePath(left, right) {
  const leftPath = normalizedPathForCompare(left)
  const rightPath = normalizedPathForCompare(right)
  return IS_WINDOWS ? leftPath.toLowerCase() === rightPath.toLowerCase() : leftPath === rightPath
}

function runProcess(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs ?? INST_COMMAND_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    env: options.env ?? process.env,
  })
  if (result.error) throw new Error(`无法执行 ${command}：${errorText(result.error)}`)
  return result
}

export function parseJsonOutput(stdout, label = '命令输出') {
  const text = String(stdout ?? '').trim()
  assert(text !== '', `${label}为空，无法解析 JSON`)
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label}不是合法 JSON：${errorText(error)}\n原文：${compactOutput(text)}`)
  }
}

function parseOptionalJson(stdout) {
  const text = String(stdout ?? '').trim()
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function runTestdata(args, label) {
  const result = runProcess(process.execPath, [TESTDATA_CLI, ...args], { timeoutMs: 120000 })
  if (result.status !== 0) {
    throw new Error(
      `${label}失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr || result.stdout)}`,
    )
  }
  return parseJsonOutput(result.stdout, label)
}

function runInst(args, label, options = {}) {
  const result = runProcess('eucli-inst', args, { timeoutMs: options.timeoutMs ?? INST_COMMAND_TIMEOUT_MS })
  const payload = parseOptionalJson(result.stdout)
  if (result.status !== 0 && !options.allowFailure) {
    const detail = isPlainObject(payload?.error)
      ? `${payload.error.code || 'UNKNOWN'} ${payload.error.message || ''}`.trim()
      : compactOutput(result.stderr || result.stdout)
    throw new Error(`${label}失败（退出码 ${result.status ?? 'null'}）：${detail}`)
  }
  return {
    status: result.status,
    payload,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  }
}

function expectInstSuccess(args, label, options = {}) {
  const run = runInst(args, label, options)
  assert(run.payload?.ok === true, `${label}未返回 ok: true：${compactOutput(run.stdout || run.stderr)}`)
  return run.payload.data
}

function readJsonFile(filePath, label) {
  const text = fs.readFileSync(filePath, 'utf8')
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label}不是合法 JSON：${filePath}：${errorText(error)}`)
  }
}

// ---------------------------------------------------------------------------
// 可独立测试的断言与解析
// ---------------------------------------------------------------------------

export function assertHealthPayload(result, expectedDataVersion) {
  assert(isPlainObject(result), 'aiOnce.health 结果不是对象')
  assert(result.ok === true, `aiOnce.health ok 应为 true，实际 ${String(result.ok)}`)
  assert(
    Number.isSafeInteger(result.version),
    `aiOnce.health version 应为安全整数，实际 ${String(result.version)}`,
  )
  assert(
    result.version === expectedDataVersion,
    `aiOnce.health version 应为 ${expectedDataVersion}，实际 ${result.version}`,
  )
  assert(
    typeof result.dataDir === 'string' && result.dataDir !== '',
    'aiOnce.health dataDir 必须是非空字符串',
  )
  return { ok: true, version: result.version, dataDir: result.dataDir }
}

// 严格回读比对：aiOnce.data.get 的返回值必须与生成器落盘的 data.json 完全一致。
export function assertDataPayload(result, expectedData) {
  assert(isPlainObject(expectedData), '期望的 data.json 不是对象')
  assert(isPlainObject(result), 'aiOnce.data.get 结果不是对象')
  assert(
    result.version === expectedData.version,
    `aiOnce.data.get version 应为 ${expectedData.version}，实际 ${String(result.version)}`,
  )
  nodeAssert.deepEqual(result, expectedData)
  return {
    version: result.version,
    providerCount: result.settings.providers.length,
    spaceCount: result.spaces.length,
    templateCount: result.spaces.reduce((total, space) => total + space.templates.length, 0),
  }
}

// aiOnce.history.list 返回剥离 dataUrl 的历史文档，必须与生成器落盘的 history.json 完全一致。
export function assertHistoryPayload(result, expectedHistory) {
  assert(isPlainObject(expectedHistory), '期望的 history.json 不是对象')
  assert(isPlainObject(result), 'aiOnce.history.list 结果不是对象')
  assert(
    result.schemaVersion === expectedHistory.schemaVersion,
    `history.list schemaVersion 应为 ${expectedHistory.schemaVersion}，实际 ${String(result.schemaVersion)}`,
  )
  assert(
    result.dataVersion === expectedHistory.dataVersion,
    `history.list dataVersion 应为 ${expectedHistory.dataVersion}，实际 ${String(result.dataVersion)}`,
  )
  nodeAssert.deepEqual(result, expectedHistory)
  const imageCount = result.items.reduce((total, item) => total + item.images.length, 0)
  return {
    schemaVersion: result.schemaVersion,
    dataVersion: result.dataVersion,
    itemCount: result.items.length,
    imageCount,
  }
}

export function decodeHistoryImageDataUrl(image, label = '历史图片') {
  assert(isPlainObject(image), `${label}不是对象`)
  assert(typeof image.type === 'string' && image.type !== '', `${label}.type 必须是非空字符串`)
  const prefix = `data:${image.type};base64,`
  assert(
    typeof image.dataUrl === 'string' && image.dataUrl.startsWith(prefix),
    `${label}.dataUrl 必须以 ${prefix} 开头`,
  )
  return Buffer.from(image.dataUrl.slice(prefix.length), 'base64')
}

export function isPngBuffer(buffer) {
  return Buffer.isBuffer(buffer)
    && buffer.length > PNG_SIGNATURE.length
    && buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
}

// aiOnce.history.entry 返回已水合的图片 dataUrl：逐字段比对，并把 base64 解码为
// 真实文件字节做 PNG 文件头与长度校验。
export function assertHistoryEntryPayload(entry, expectedEntry, readImageBytes) {
  assert(isPlainObject(expectedEntry), '期望的历史记录不是对象')
  assert(isPlainObject(entry), 'aiOnce.history.entry 结果不是对象')
  assert(readImageBytes instanceof Function, 'assertHistoryEntryPayload 需要 readImageBytes 回调')

  const { images: actualImages, ...actualRest } = entry
  const { images: expectedImages, ...expectedRest } = expectedEntry
  nodeAssert.deepEqual(actualRest, expectedRest)
  assert(Array.isArray(actualImages), 'history.entry images 必须是数组')
  nodeAssert.equal(actualImages.length, expectedImages.length, 'history.entry 图片数量不一致')

  let totalBytes = 0
  actualImages.forEach((actualImage, index) => {
    const expectedImage = expectedImages[index]
    const { dataUrl, ...actualImageRest } = actualImage
    const { dataUrl: expectedDataUrl, ...expectedImageRest } = expectedImage
    nodeAssert.equal(expectedDataUrl, undefined, '生成器不应预置 dataUrl')
    nodeAssert.deepEqual(actualImageRest, expectedImageRest)
    const buffer = decodeHistoryImageDataUrl(actualImage, `history.entry images[${index}]`)
    nodeAssert.ok(isPngBuffer(buffer), `history.entry images[${index}] 不是合法 PNG`)
    const fileBytes = readImageBytes(actualImage.fileName)
    nodeAssert.ok(buffer.equals(fileBytes), `history.entry images[${index}] 与磁盘字节不一致`)
    nodeAssert.equal(actualImage.size, buffer.length, '图片 size 与解码字节长度不一致')
    totalBytes += buffer.length
  })

  return { id: entry.id, imageCount: actualImages.length, imageBytes: totalBytes }
}

export function assertHistoryImages(dataDir, expectedCount) {
  const imageDir = path.join(dataDir, 'history-images')
  assert(fs.existsSync(imageDir) && fs.statSync(imageDir).isDirectory(), `历史图片目录不存在：${imageDir}`)
  const fileNames = fs.readdirSync(imageDir)
    .filter((name) => name.toLowerCase().endsWith('.png'))
    .sort()
  if (expectedCount !== undefined) {
    nodeAssert.equal(fileNames.length, expectedCount, `历史图片数量应为 ${expectedCount}，实际 ${fileNames.length}`)
  }
  for (const fileName of fileNames) {
    assert(/^[A-Za-z0-9_-]{1,64}\.png$/u.test(fileName), `历史图片文件名不合法：${fileName}`)
    const buffer = fs.readFileSync(path.join(imageDir, fileName))
    nodeAssert.ok(isPngBuffer(buffer), `历史图片不是合法 PNG：${fileName}`)
  }
  return { count: fileNames.length, fileNames }
}

// ---------------------------------------------------------------------------
// 侧车真实 WebSocket 帧客户端
// ---------------------------------------------------------------------------

class SidecarRpcClient {
  constructor(ws, timeoutMs) {
    this.ws = ws
    this.timeoutMs = timeoutMs
    this.pending = new Map()
    this.nextId = 1
    this.closed = false
    ws.addEventListener('message', (event) => this.handleMessage(event))
    ws.addEventListener('close', () => this.handleClose())
  }

  static connect(url, token, timeoutMs = RPC_CONNECT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const target = `${url}?token=${encodeURIComponent(token)}`
      const ws = new WebSocket(target)
      let settled = false
      let timer = null

      const onOpen = () => settle(null)
      const onError = () => settle(new Error(`无法连接侧车 WebSocket：${url}`))
      const settle = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('error', onError)
        if (error) {
          try {
            ws.close()
          } catch {
            // 连接尚未建立时 close 可能失败，这里无需处理。
          }
          reject(error)
          return
        }
        resolve(new SidecarRpcClient(ws, RPC_REQUEST_TIMEOUT_MS))
      }

      timer = setTimeout(() => settle(new Error(`连接侧车 WebSocket 超时（${timeoutMs}ms）：${url}`)), timeoutMs)
      ws.addEventListener('open', onOpen)
      ws.addEventListener('error', onError)
    })
  }

  handleMessage(event) {
    const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')
    let frame = null
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!isPlainObject(frame) || frame.type !== 'response' || typeof frame.id !== 'string') return
    const entry = this.pending.get(frame.id)
    if (!entry) return
    this.pending.delete(frame.id)
    clearTimeout(entry.timer)
    entry.resolve(frame)
  }

  handleClose() {
    this.closed = true
    const error = new Error('侧车 WebSocket 已关闭')
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  request(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('侧车 WebSocket 已关闭'))
    const id = `verify-${this.nextId}`
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Error(`RPC 超时（${this.timeoutMs}ms）：${method}`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, type: 'request', method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`发送 RPC 失败：${errorText(error)}`))
      }
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.ws.close()
    } catch {
      // 已关闭的连接再次 close 可能失败，这里无需处理。
    }
    this.handleClose()
  }
}

async function requestOk(rpc, method, params, label) {
  const frame = await rpc.request(method, params)
  if (frame.ok !== true) {
    const code = frame.error?.code || 'UNKNOWN'
    const message = frame.error?.message || '(无错误信息)'
    throw new Error(`${label} 返回错误：${code} ${message}`)
  }
  return frame.result
}

// ---------------------------------------------------------------------------
// 记录与报告
// ---------------------------------------------------------------------------

const checks = []

function recordCheck(name, detail) {
  checks.push({ name, detail })
  log(`PASS ${name}：${JSON.stringify(detail)}`)
}

// ---------------------------------------------------------------------------
// 场景 A：命名租约 + 开发桥接托管 + 真实本地侧车 RPC
// ---------------------------------------------------------------------------

function acquireLease(leaseName, backendExe) {
  const data = expectInstSuccess(
    [
      'lease',
      'acquire',
      '--repo',
      REPO_ROOT,
      '--name',
      leaseName,
      '--var',
      `backend_exe=${backendExe}`,
      '--json',
    ],
    '租约申请',
  )
  assert(typeof data?.leaseId === 'string' && data.leaseId !== '', '租约申请结果缺少 leaseId')
  assert(typeof data?.dirs?.data === 'string' && data.dirs.data !== '', '租约申请结果缺少 dirs.data')
  assert(Number.isInteger(data?.ports?.web), '租约申请结果缺少 ports.web')
  return data
}

function releaseLease(leaseName) {
  const data = expectInstSuccess(['lease', 'release', leaseName, '--json'], '租约释放')
  assert(typeof data?.leaseId === 'string', '租约释放结果缺少 leaseId')
  return data
}

function startInstance(leaseName, backendExe) {
  const data = expectInstSuccess(
    ['up', '--repo', REPO_ROOT, '--name', leaseName, '--var', `backend_exe=${backendExe}`, '--json'],
    '实例启动',
    { timeoutMs: INST_UP_TIMEOUT_MS },
  )
  assert(data?.state === 'running', `实例启动后 state 应为 running，实际 ${String(data?.state)}`)
  assert(Number.isInteger(data?.ports?.web), '实例启动结果缺少 ports.web')
  const processes = Array.isArray(data.processes) ? data.processes : []
  const devWeb = processes.find((item) => item?.name === 'dev-web')
  assert(devWeb !== undefined, '实例启动结果缺少 dev-web 进程记录')
  assert(devWeb.ready === true, 'dev-web 进程未就绪')
  assert(devWeb.running === true, 'dev-web 进程未运行')
  return data
}

function stopInstance(leaseName) {
  const run = runInst(['down', leaseName, '--json'], '实例停止', {
    allowFailure: true,
    timeoutMs: INST_DOWN_TIMEOUT_MS,
  })
  const data = run.payload?.data
  const report = data?.protectReport
  assert(
    run.status === 0,
    `实例停止失败（退出码 ${run.status ?? 'null'}）：${compactOutput(run.stderr || run.stdout)}`,
  )
  assert(run.payload?.ok === true, `实例停止未返回 ok: true：${compactOutput(run.stdout || run.stderr)}`)
  assert(isPlainObject(report), '实例停止结果缺少 protectReport')
  assert(report.clean === true, `实例停止后 protectReport.clean 不为 true：${compactOutput(JSON.stringify(report))}`)
  return {
    clean: report.clean,
    gitChanged: report.git?.changed === true,
    directoryCount: Array.isArray(report.directories) ? report.directories.length : 0,
  }
}

function assertLeaseAbsent(leaseName, leaseId) {
  const data = expectInstSuccess(['ls', '--json'], '租约列表查询')
  const leases = Array.isArray(data) ? data : []
  const stillActive = leases.some(
    (lease) => String(lease?.leaseId || '') === leaseId || String(lease?.name || '') === leaseName,
  )
  assert(!stillActive, `本次租约仍残留在活跃列表中：${leaseName}（${leaseId}）`)
  return { activeLeases: leases.length }
}

function generateManagedFixtures(dataDir) {
  const showcase = runTestdata(
    ['generate', '--out', dataDir, '--preset', 'showcase', '--json'],
    'showcase 批次生成',
  )
  assert(showcase.ok === true, 'showcase 批次未返回 ok: true')
  assert(Array.isArray(showcase.topics), 'showcase 批次缺少 topics')
  assert(showcase.topics.includes('base') && showcase.topics.includes('workspace-showcase'), 'showcase 未展开演示主题')
  const showcaseCounts = showcase.counts?.['workspace-showcase'] ?? {}
  assert(Number.isInteger(showcaseCounts.images) && showcaseCounts.images > 0, 'showcase 未产出历史图片')

  const append = runTestdata(
    [
      'generate',
      '--out',
      dataDir,
      '--append',
      '--topics',
      'custom-inject',
      '--custom-json',
      CUSTOM_INJECT_SPEC,
      '--json',
    ],
    'custom-inject 追加批次生成',
  )
  assert(append.ok === true, 'custom-inject 追加批次未返回 ok: true')
  assert(append.reused === true, 'custom-inject 追加批次未复用已有基底')
  const injectCounts = append.counts?.['custom-inject'] ?? {}
  assert(injectCounts.spaces === 1, 'custom-inject 未注入 1 个空间')
  assert(injectCounts.historyEntries === 1, 'custom-inject 未注入 1 条历史记录')

  const expectedData = readJsonFile(path.join(dataDir, 'data.json'), '生成的 data.json')
  const expectedHistory = readJsonFile(path.join(dataDir, 'history.json'), '生成的 history.json')
  assert(
    expectedData.spaces.some((space) => space.name === E2E_SPACE_NAME),
    `生成的 data.json 缺少注入空间：${E2E_SPACE_NAME}`,
  )
  assert(
    expectedHistory.items.some((item) => item.input === E2E_INPUT),
    `生成的 history.json 缺少注入记录：${E2E_INPUT}`,
  )

  return {
    dataVersion: showcase.dataVersion,
    showcaseCounts,
    injectCounts,
    expectedData,
    expectedHistory,
  }
}

async function waitForDevEndpoint(port, expectedDataDir) {
  const endpointUrl = `http://127.0.0.1:${port}/__ai_once_dev_endpoint`
  return pollUntil(
    'dev-web 开发桥接端点',
    async () => {
      let response
      try {
        response = await fetch(endpointUrl, {
          cache: 'no-store',
          signal: AbortSignal.timeout(DEV_ENDPOINT_REQUEST_TIMEOUT_MS),
        })
      } catch {
        return undefined
      }
      if (response.status !== 200) {
        throw new Error(`开发桥接端点状态码应为 200，实际 ${response.status}`)
      }
      const cacheControl = String(response.headers.get('cache-control') || '')
      assert(cacheControl.toLowerCase().includes('no-store'), `开发桥接端点 Cache-Control 缺少 no-store：${cacheControl || '(空)'}`)
      const payload = await response.json()
      const url = String(payload?.url || '').trim()
      const token = String(payload?.token || '').trim()
      const dataDir = String(payload?.dataDir || '').trim()
      assert(url.startsWith('ws://127.0.0.1:'), `开发桥接端点 url 不是本机 WebSocket 地址：${url || '(空)'}`)
      assert(token !== '', '开发桥接端点 token 为空')
      assert(dataDir !== '', '开发桥接端点 dataDir 为空')
      assert(samePath(dataDir, expectedDataDir), `开发桥接端点 dataDir 与租约目录不一致：${dataDir} ≠ ${expectedDataDir}`)
      return { url, token, dataDir, endpointUrl, cacheControl }
    },
    DEV_ENDPOINT_TIMEOUT_MS,
  )
}

async function verifySidecarRpc(endpoint, fixture) {
  const rpc = await SidecarRpcClient.connect(endpoint.url, endpoint.token)
  try {
    const health = await requestOk(rpc, 'aiOnce.health', {}, 'aiOnce.health')
    recordCheck('health', assertHealthPayload(health, fixture.dataVersion))

    const data = await requestOk(rpc, 'aiOnce.data.get', {}, 'aiOnce.data.get')
    recordCheck('data.get', assertDataPayload(data, fixture.expectedData))

    const history = await requestOk(rpc, 'aiOnce.history.list', {}, 'aiOnce.history.list')
    recordCheck('history.list', assertHistoryPayload(history, fixture.expectedHistory))

    let matchedEntries = 0
    let matchedImages = 0
    for (const expectedEntry of fixture.expectedHistory.items) {
      const entry = await requestOk(
        rpc,
        'aiOnce.history.entry',
        { id: expectedEntry.id },
        `aiOnce.history.entry(${expectedEntry.id})`,
      )
      const detail = assertHistoryEntryPayload(
        entry,
        expectedEntry,
        (fileName) => fs.readFileSync(path.join(endpoint.dataDir, 'history-images', fileName)),
      )
      matchedEntries += 1
      matchedImages += detail.imageCount
    }
    recordCheck('history.entry', { entries: matchedEntries, images: matchedImages })
  } finally {
    rpc.close()
  }
}

async function runManagedScenario(backendExe) {
  const leaseName = `verify-testdata-${process.pid}-${Date.now().toString(36)}`
  let lease = null
  let running = false
  try {
    lease = acquireLease(leaseName, backendExe)
    recordCheck('lease-acquire', { leaseId: lease.leaseId, leaseName })

    const fixture = generateManagedFixtures(lease.dirs.data)
    recordCheck('generate-fixtures', {
      dataVersion: fixture.dataVersion,
      showcase: fixture.showcaseCounts,
      inject: fixture.injectCounts,
    })

    const up = startInstance(leaseName, backendExe)
    running = true
    assert(up.leaseId === lease.leaseId, `up 复用的租约与申请不一致：${up.leaseId} ≠ ${lease.leaseId}`)
    recordCheck('instance-up', { leaseId: up.leaseId, webPort: up.ports.web })

    const endpoint = await waitForDevEndpoint(up.ports.web, lease.dirs.data)
    recordCheck('dev-endpoint', {
      url: endpoint.url,
      dataDir: endpoint.dataDir,
      cacheControl: endpoint.cacheControl,
    })

    await verifySidecarRpc(endpoint, fixture)

    const images = assertHistoryImages(lease.dirs.data, fixture.showcaseCounts.images)
    recordCheck('history-images', images)

    const protect = stopInstance(leaseName)
    running = false
    recordCheck('protect-clean', protect)

    const released = releaseLease(leaseName)
    assert(released.leaseId === lease.leaseId, '租约释放返回的 leaseId 与申请不一致')
    lease = null
    recordCheck('lease-release', { leaseId: released.leaseId })

    const remaining = assertLeaseAbsent(leaseName, released.leaseId)
    recordCheck('lease-list', remaining)
  } finally {
    if (lease) {
      if (running) {
        try {
          stopInstance(leaseName)
        } catch (error) {
          warn(`清理时停止实例失败：${errorText(error)}`)
        }
      }
      try {
        releaseLease(leaseName)
      } catch (error) {
        warn(`清理时释放租约失败：${errorText(error)}`)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 场景 B：冻结异常样本反证、旧版迁移与 clean 安全回收
// ---------------------------------------------------------------------------

function sidecarEnvironment(dataDir, token) {
  return {
    ...process.env,
    FW_APP_SESSION_TOKEN: token,
    FW_APP_DATA_DIR: dataDir,
  }
}

function waitForSidecarReady(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let settled = false
    const timer = setTimeout(() => settle(new Error(`等待侧车 ready 帧超时（${timeoutMs}ms）`)), timeoutMs)

    function settle(error, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
      if (error) reject(error)
      else resolve(value)
    }

    function onData(chunk) {
      buffer += chunk.toString('utf8')
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (line === '') continue
        let frame = null
        try {
          frame = JSON.parse(line)
        } catch {
          continue
        }
        if (frame?.type !== 'ready') continue
        const url = String(frame?.ipc?.url || '').trim()
        if (!url.startsWith('ws://127.0.0.1:')) {
          settle(new Error(`侧车 ready 帧的 ipc.url 不合法：${url || '(空)'}`))
          return
        }
        settle(null, { url })
      }
    }

    function onExit(code, signal) {
      settle(new Error(`侧车在就绪前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`))
    }

    function onError(error) {
      settle(new Error(`侧车启动失败：${errorText(error)}`))
    }

    child.stdout.on('data', onData)
    child.once('exit', onExit)
    child.once('error', onError)
  })
}

function stopSidecar(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // 进程可能已经退出，这里无需处理。
      }
    }, STOP_CHILD_TIMEOUT_MS)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    try {
      child.kill()
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

function copyDirectory(sourceDir, targetDir) {
  fs.cpSync(sourceDir, targetDir, { recursive: true })
}

function assertStartupRejected(backendExe, sourceDir, workRoot, variantName, corruptFileName) {
  const dataDir = path.join(workRoot, `${variantName}-copy`)
  copyDirectory(sourceDir, dataDir)
  const corruptPath = path.join(dataDir, corruptFileName)
  const originalBytes = fs.readFileSync(corruptPath)
  const token = crypto.randomBytes(32).toString('hex')

  const result = spawnSync(backendExe, [], {
    cwd: REPO_ROOT,
    env: sidecarEnvironment(dataDir, token),
    encoding: 'utf8',
    windowsHide: true,
    timeout: SIDECAR_EXIT_TIMEOUT_MS,
  })
  if (result.error) throw new Error(`${variantName} 侧车无法执行：${errorText(result.error)}`)
  const stderr = String(result.stderr || '')
  assert(
    result.status !== 0 && result.status !== null,
    `${variantName} 侧车应显式失败，实际退出码 ${result.status ?? 'null'}`,
  )
  assert(
    stderr.includes('unexpected end of JSON input'),
    `${variantName} 侧车 stderr 未报告 JSON 解析失败：${compactOutput(stderr)}`,
  )
  const afterBytes = fs.readFileSync(corruptPath)
  nodeAssert.ok(afterBytes.equals(originalBytes), `${variantName} 的损坏字节被侧车静默覆盖`)
  return { status: result.status, errorLine: compactOutput(stderr, 300) }
}

async function runLegacyMigration(backendExe, sourceDir, workRoot, expectedDataVersion) {
  const dataDir = path.join(workRoot, 'legacy-settings-copy')
  copyDirectory(sourceDir, dataDir)
  assert(
    fs.readdirSync(dataDir).length === 1 && fs.existsSync(path.join(dataDir, 'settings.json')),
    '迁移副本初始状态必须是仅含 settings.json',
  )

  const token = crypto.randomBytes(32).toString('hex')
  const child = spawn(backendExe, [], {
    cwd: REPO_ROOT,
    env: sidecarEnvironment(dataDir, token),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
  })

  let rpc = null
  try {
    const ready = await waitForSidecarReady(child, SIDECAR_READY_TIMEOUT_MS)
    rpc = await SidecarRpcClient.connect(ready.url, token)
    const health = await requestOk(rpc, 'aiOnce.health', {}, 'aiOnce.health（legacy-settings）')
    assertHealthPayload(health, expectedDataVersion)
    const data = await requestOk(rpc, 'aiOnce.data.get', {}, 'aiOnce.data.get（legacy-settings）')
    return { data }
  } catch (error) {
    throw new Error(`${errorText(error)}${stderr ? `\n侧车 stderr：${compactOutput(stderr)}` : ''}`)
  } finally {
    if (rpc) rpc.close()
    await stopSidecar(child)
  }
}

function assertMigratedDocuments(dataDir, expectedDataVersion) {
  for (const fileName of ['data.json', '_migrations.json', '_meta.json', 'history.json']) {
    assert(fs.existsSync(path.join(dataDir, fileName)), `迁移后缺少文件：${fileName}`)
  }
  const data = readJsonFile(path.join(dataDir, 'data.json'), '迁移后的 data.json')
  const provider = data.settings.providers[0]
  const space = data.spaces[0]
  const migrations = readJsonFile(path.join(dataDir, '_migrations.json'), '迁移后的 _migrations.json')

  nodeAssert.equal(data.version, expectedDataVersion)
  nodeAssert.equal(provider.name, '历史迁移供应商')
  nodeAssert.equal(provider.baseUrl, 'http://127.0.0.1:19001/v1')
  nodeAssert.equal(provider.apiKey, 'td-legacy-placeholder-key')
  nodeAssert.equal(space.defaultModelByProvider[provider.id], 'legacy-demo-model')
  nodeAssert.equal(space.templates[0].systemPrompt, '你是一个历史迁移样本助手。')
  nodeAssert.equal(migrations.items.length, 1)
  nodeAssert.equal(migrations.items[0].id, `to-data-v${expectedDataVersion}`)
  nodeAssert.equal(migrations.items[0].source, 'settings.json/history.json')
  return data
}

async function runLegacyScenario(backendExe, tempRoot) {
  const outDir = path.join(tempRoot, 'frozen')
  const generated = runTestdata(
    ['generate', '--out', outDir, '--topics', 'corrupt-and-legacy', '--json'],
    'corrupt-and-legacy 生成',
  )
  assert(generated.ok === true, 'corrupt-and-legacy 生成未返回 ok: true')
  const variantCounts = generated.counts?.['corrupt-and-legacy'] ?? {}
  for (const variant of ['corrupt-data', 'corrupt-history', 'legacy-settings']) {
    assert(fs.existsSync(path.join(outDir, variant)), `缺少冻结变体目录：${variant}`)
  }
  recordCheck('legacy-generate', {
    topics: generated.topics,
    variants: variantCounts.variants,
    files: variantCounts.files,
  })

  const legacySource = path.join(outDir, 'legacy-settings')
  const legacySourceBytes = fs.readFileSync(path.join(legacySource, 'settings.json'))
  const legacy = await runLegacyMigration(backendExe, legacySource, tempRoot, generated.dataVersion)
  const migratedData = assertMigratedDocuments(
    path.join(tempRoot, 'legacy-settings-copy'),
    generated.dataVersion,
  )
  nodeAssert.deepEqual(legacy.data, migratedData, '迁移后的 RPC 读回结果与磁盘文件不一致')
  nodeAssert.equal(
    fs.readdirSync(legacySource).length,
    1,
    '原冻结目录不应被迁移过程修改',
  )
  nodeAssert.ok(
    fs.readFileSync(path.join(legacySource, 'settings.json')).equals(legacySourceBytes),
    '原冻结目录的 settings.json 字节不应变化',
  )
  recordCheck('legacy-migrated', {
    version: migratedData.version,
    provider: migratedData.settings.providers[0].name,
    source: 'settings.json/history.json',
  })

  const corruptData = assertStartupRejected(
    backendExe,
    path.join(outDir, 'corrupt-data'),
    tempRoot,
    'corrupt-data',
    'data.json',
  )
  recordCheck('corrupt-data-rejected', corruptData)

  const corruptHistory = assertStartupRejected(
    backendExe,
    path.join(outDir, 'corrupt-history'),
    tempRoot,
    'corrupt-history',
    'history.json',
  )
  recordCheck('corrupt-history-rejected', corruptHistory)

  const cleaned = runTestdata(['clean', '--out', outDir, '--json'], '测试数据清理')
  assert(cleaned.ok === true, 'eucli-testdata clean 未返回 ok: true')
  assert(cleaned.removed === true, 'eucli-testdata clean 未返回 removed: true')
  assert(!fs.existsSync(outDir), `eucli-testdata clean 后目录仍然存在：${outDir}`)
  recordCheck('clean-removed', { outDir, removed: cleaned.removed })

  const plainDir = path.join(tempRoot, 'plain-dir')
  const keepPath = path.join(plainDir, 'keep.txt')
  fs.mkdirSync(plainDir, { recursive: true })
  fs.writeFileSync(keepPath, 'keep')
  const refused = runProcess(
    process.execPath,
    [TESTDATA_CLI, 'clean', '--out', plainDir, '--json'],
    { timeoutMs: 60000 },
  )
  assert(refused.status === 1, `非生成器目录 clean 应失败，实际退出码 ${refused.status ?? 'null'}`)
  const refusedPayload = parseJsonOutput(refused.stderr, 'clean 拒绝输出')
  assert(refusedPayload.ok === false, 'clean 拒绝输出应包含 ok: false')
  assert(/清单/u.test(String(refusedPayload.error)), `clean 拒绝原因未指向清单：${String(refusedPayload.error)}`)
  nodeAssert.equal(fs.readFileSync(keepPath, 'utf8'), 'keep')
  recordCheck('clean-refused', { error: refusedPayload.error })
}

// ---------------------------------------------------------------------------
// 源码零污染与入口
// ---------------------------------------------------------------------------

function readGitStatus() {
  const result = runProcess('git', ['status', '--porcelain=v1', '--untracked-files=all'], { timeoutMs: 30000 })
  if (result.status !== 0) {
    throw new Error(`git status 失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr)}`)
  }
  return String(result.stdout || '')
}

async function main() {
  const startedAt = Date.now()
  let tempRoot = ''
  const beforeStatus = readGitStatus()

  try {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-once-verify-testdata-'))
    log(`临时目录：${tempRoot}`)

    const exeName = IS_WINDOWS ? 'ai-once-backend.exe' : 'ai-once-backend'
    const backendExe = path.join(tempRoot, exeName)
    log('现场编译最新 backend-go 侧车到临时目录…')
    const build = spawnSync('go', ['-C', 'backend-go', 'build', '-o', backendExe, '.'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      windowsHide: true,
      timeout: BACKEND_BUILD_TIMEOUT_MS,
      env: process.env,
    })
    if (build.error) throw new Error(`无法执行 go 编译：${errorText(build.error)}`)
    if (build.status !== 0) throw new Error(`go build 失败（退出码 ${build.status ?? 'null'}）`)
    assert(fs.existsSync(backendExe) && fs.statSync(backendExe).size > 0, `go build 未产出有效侧车：${backendExe}`)
    recordCheck('backend-build', { backendExe })

    await runManagedScenario(backendExe)
    await runLegacyScenario(backendExe, tempRoot)

    const afterStatus = readGitStatus()
    assert(
      afterStatus === beforeStatus,
      `源码工作区 git status 前后不一致：\n变更前：\n${compactOutput(beforeStatus)}\n变更后：\n${compactOutput(afterStatus)}`,
    )
    recordCheck('git-status-unchanged', { entries: beforeStatus === '' ? 0 : beforeStatus.split('\n').length })

    log(`PASS：verify-testdata 全部 ${checks.length} 项检查通过（总耗时 ${Date.now() - startedAt}ms）`)
    return 0
  } catch (error) {
    warn(`失败：${errorText(error)}`)
    return 1
  } finally {
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true })
      log(`已清理临时目录：${tempRoot}`)
    }
  }
}

const invokedUrl = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
const isMain = IS_WINDOWS
  ? invokedUrl.toLowerCase() === import.meta.url.toLowerCase()
  : invokedUrl === import.meta.url

if (isMain) {
  main().then((code) => {
    process.exitCode = code
  })
}
