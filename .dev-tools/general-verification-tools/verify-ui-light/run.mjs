#!/usr/bin/env node
// 轻量快检档界面自动化验收原子。
//
// 外层：编译（或复用）最新 Go 侧车，交给 eucli-inst 在临时租约内拉起开发桥接，
// 结束后核验零污染、租约回收与留证文件。
// 内层（--inner）：在租约证据目录内用无头 playwright-cli 驱动真实页面，完成
// 新建空间交互与刷新后持久化回环，断言无控制台错误与未捕获异常。
//
// 纯 Node ESM、零第三方依赖；所有等待均为带上限的条件轮询，不使用盲目 sleep。
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const SCRIPT_PATH = fileURLToPath(import.meta.url)
const IS_WINDOWS = process.platform === 'win32'

const MANIFEST_REL = 'launch/eucli-inst.toml'
const SCREENSHOT_NAME = 'ui-light-verified.png'
const REPORT_NAME = 'verify-ui-light.report.json'
const BOOTSTRAP_NAME = 'ui-light.bootstrap.js'
const SMOKE_SPACE_NAME = '烟测空间-01'

const HELP_TEXT = `轻量快检档界面自动化验收（verify-ui-light）

用法：
  node .dev-tools/general-verification-tools/verify-ui-light/run.mjs [选项]

选项：
  --backend-exe <path>  复用指定 ai-once-backend.exe；缺省在 os.tmpdir() 现场编译并在结束后清理
  -h, --help            显示本帮助

外层通过 eucli-inst run 托管 launch/eucli-inst.toml，内层自动以 --inner 运行。
`

function parseArgs(argv) {
  const options = { backendExe: '', inner: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '--backend-exe') {
      const value = argv[index + 1]
      if (!value || value.startsWith('-')) throw new Error('参数 --backend-exe 缺少取值')
      options.backendExe = value
      index += 1
      continue
    }
    if (arg === '-h' || arg === '--help') {
      options.help = true
      continue
    }
    throw new Error(`未知参数：${arg}；使用 --help 查看用法`)
  }
  return options
}

// Windows 下 playwright-cli 是 .cmd 启动器，必须经 cmd.exe 解析；其余平台直接派生。
function quoteCommandArg(value) {
  const text = String(value)
  if (text === '') return '""'
  if (!/[^A-Za-z0-9_./:=+\\-]/.test(text)) return text
  return `"${text.replaceAll('"', '\\"')}"`
}

function runCommand(command, args, options = {}) {
  const { cwd = REPO_ROOT, ...rest } = options
  const common = {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    ...rest,
  }
  if (IS_WINDOWS) {
    const line = [command, ...args].map(quoteCommandArg).join(' ')
    return spawnSync(line, { ...common, shell: true })
  }
  return spawnSync(command, args, common)
}

function formatCommandFailure(label, result) {
  const stdout = String(result.stdout ?? '').trim()
  const stderr = String(result.stderr ?? '').trim()
  const parts = [`${label} 执行失败（status=${result.status ?? 'null'}）`]
  if (result.error) parts.push(`error=${result.error.message}`)
  if (stderr) parts.push(`stderr:\n${stderr}`)
  if (stdout) parts.push(`stdout:\n${stdout}`)
  return parts.join('\n')
}

function runPlaywrightRaw(session, args, options = {}) {
  return runCommand(
    'playwright-cli',
    ['--json', `-s=${session}`, ...args],
    { cwd: process.cwd(), timeout: 120_000, ...options },
  )
}

function runPlaywrightJson(session, args, options = {}) {
  const result = runPlaywrightRaw(session, args, options)
  if (result.error) throw new Error(formatCommandFailure(`playwright-cli ${args[0]}`, result))
  if (result.status !== 0) throw new Error(formatCommandFailure(`playwright-cli ${args[0]}`, result))
  const payload = JSON.parse(String(result.stdout ?? '').trim() || '{}')
  if (payload.isError) {
    throw new Error(`playwright-cli ${args[0]} 失败：${payload.error ?? '未知错误'}`)
  }
  return payload
}

function evalInPage(session, expression) {
  const payload = runPlaywrightJson(session, ['eval', expression])
  const raw = typeof payload.result === 'string' ? payload.result : JSON.stringify(payload.result)
  if (raw === 'undefined') return undefined
  return JSON.parse(raw)
}

function countConsoleErrors(session) {
  const payload = runPlaywrightJson(session, ['console', 'error'])
  const text = String(payload.result ?? '')
  const match = /Errors:\s*(\d+)/.exec(text)
  if (!match) throw new Error(`无法解析控制台错误统计：${text}`)
  return Number(match[1])
}

async function waitFor(label, probe, { timeoutMs = 60_000, intervalMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastState
  while (Date.now() < deadline) {
    lastState = await probe()
    if (lastState?.ok) return lastState
    await delay(intervalMs)
  }
  throw new Error(`${label} 超时（${timeoutMs}ms）；最后状态：${JSON.stringify(lastState)}`)
}

function readRequiredEnv(name) {
  const value = String(process.env[name] ?? '').trim()
  if (!value) throw new Error(`缺少环境变量 ${name}`)
  return value
}

function readPortEnv(name) {
  const raw = readRequiredEnv(name)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`环境变量 ${name} 不是合法端口：${raw}`)
  }
  return port
}

function sessionName(leaseId) {
  const safe = leaseId.replace(/[^A-Za-z0-9_-]/g, '_')
  return `ai-once-ui-light-${safe}`
}

function sameDirectory(left, right) {
  const normalizedLeft = path.resolve(left)
  const normalizedRight = path.resolve(right)
  if (IS_WINDOWS) return normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
  return normalizedLeft === normalizedRight
}

const READY_EXPRESSION = `() => { const candidates = Array.from(document.querySelectorAll('button')).filter(item => (item.getAttribute('aria-label') || '').includes('新建空间') || (item.textContent || '').includes('新建空间')); const button = candidates.find(item => item.offsetParent !== null) || candidates[0]; const visible = !!button && button.offsetParent !== null; return { ready: visible && !button.disabled && !document.body.innerText.includes('后台启动失败'), visible, disabled: button ? button.disabled : null, text: document.body.innerText.slice(0, 300) }; }`

const ENSURE_LISTENERS_EXPRESSION = `() => { if (!Array.isArray(window.__aiOnceVerifyErrors)) { window.__aiOnceVerifyErrors = []; window.addEventListener('error', event => { window.__aiOnceVerifyErrors.push({ type: 'error', message: String(event.message || event.error || '') }) }); window.addEventListener('unhandledrejection', event => { window.__aiOnceVerifyErrors.push({ type: 'unhandledrejection', message: String(event.reason || '') }) }) } return true }`

const UNCAUGHT_ERRORS_EXPRESSION = `() => Array.isArray(window.__aiOnceVerifyErrors) ? window.__aiOnceVerifyErrors : []`

const SPACE_STATE_EXPRESSION = `() => ({ present: document.body.innerText.includes('${SMOKE_SPACE_NAME}'), inList: Array.from(document.querySelectorAll('[aria-label]')).some(item => item.getAttribute('aria-label') === '打开空间 ${SMOKE_SPACE_NAME}'), dialogOpen: !!document.querySelector('[role=dialog]') })`

const DIALOG_READY_EXPRESSION = `() => !!document.querySelector('[role=dialog] input')`

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function writeBootstrapFile(filePath, webPort) {
  const content = `async (page) => {
  await page.addInitScript(() => {
    window.__aiOnceVerifyErrors = []
    window.addEventListener('error', (event) => {
      window.__aiOnceVerifyErrors.push({ type: 'error', message: String(event.message || event.error || '') })
    })
    window.addEventListener('unhandledrejection', (event) => {
      window.__aiOnceVerifyErrors.push({ type: 'unhandledrejection', message: String(event.reason || '') })
    })
  })
  await page.goto('http://127.0.0.1:${webPort}/')
  return true
}
`
  fs.writeFileSync(filePath, content, 'utf8')
}

async function runInner() {
  const webPort = readPortEnv('EUCLI_INST_PORT_WEB')
  const dataDir = readRequiredEnv('EUCLI_INST_DATA_DIR')
  const evidenceDir = readRequiredEnv('EUCLI_INST_EVIDENCE_DIR')
  const leaseId = readRequiredEnv('EUCLI_INST_LEASE_ID')
  const session = sessionName(leaseId)
  const pageUrl = `http://127.0.0.1:${webPort}/`

  fs.mkdirSync(evidenceDir, { recursive: true })
  process.chdir(evidenceDir)

  const report = {
    ok: false,
    leaseId,
    session,
    pageUrl,
    dataDir,
    endpoint: null,
    checks: {},
    details: {},
    consoleErrorCount: null,
    consoleErrorCountBeforeReload: null,
    uncaughtErrors: null,
    screenshot: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
  }
  let browserOpened = false

  try {
    const response = await fetch(`http://127.0.0.1:${webPort}/__ai_once_dev_endpoint`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    })
    const cacheControl = String(response.headers.get('cache-control') ?? '')
    const endpoint = response.ok ? await response.json() : null
    const endpointUrl = String(endpoint?.url ?? '')
    const endpointToken = String(endpoint?.token ?? '')
    const endpointDataDir = String(endpoint?.dataDir ?? '')
    report.endpoint = {
      status: response.status,
      cacheControl,
      url: endpointUrl,
      dataDir: endpointDataDir,
      tokenPresent: endpointToken.length > 0,
    }
    report.checks.devEndpoint =
      response.status === 200 &&
      cacheControl.toLowerCase().includes('no-store') &&
      endpointUrl.startsWith('ws://127.0.0.1:') &&
      endpointToken.length > 0 &&
      endpointDataDir.length > 0 &&
      sameDirectory(endpointDataDir, dataDir)
    if (!report.checks.devEndpoint) {
      throw new Error(`开发桥接端点校验失败：${JSON.stringify(report.endpoint)}`)
    }

    runPlaywrightJson(session, ['open', 'about:blank'])
    browserOpened = true
    runPlaywrightJson(session, ['resize', '1280', '800'])
    writeBootstrapFile(path.join(evidenceDir, BOOTSTRAP_NAME), webPort)
    runPlaywrightJson(session, ['run-code', '--filename', BOOTSTRAP_NAME])
    evalInPage(session, ENSURE_LISTENERS_EXPRESSION)

    const ready = await waitFor('主界面就绪', async () => {
      const state = evalInPage(session, READY_EXPRESSION)
      return { ok: state?.ready === true, state }
    })
    report.checks.mainReady = true
    report.details.mainReady = ready.state

    runPlaywrightJson(session, ['click', "button:has-text('新建空间')"])
    await waitFor('新建空间弹窗', async () => {
      const readyState = evalInPage(session, DIALOG_READY_EXPRESSION)
      return { ok: readyState === true, state: readyState }
    })
    runPlaywrightJson(session, ['fill', "[role='dialog'] input", SMOKE_SPACE_NAME])
    runPlaywrightJson(session, ['click', "[role='dialog'] button:has-text('创建')"])

    const created = await waitFor('空间创建结果', async () => {
      const state = evalInPage(session, SPACE_STATE_EXPRESSION)
      return { ok: state?.present === true && state?.inList === true && state?.dialogOpen === false, state }
    })
    report.checks.spaceCreated = true
    report.details.spaceCreated = created.state
    report.details.uncaughtErrorsBeforeReload = evalInPage(session, UNCAUGHT_ERRORS_EXPRESSION)
    report.consoleErrorCountBeforeReload = countConsoleErrors(session)

    runPlaywrightJson(session, ['reload'])
    evalInPage(session, ENSURE_LISTENERS_EXPRESSION)
    await waitFor('刷新后主界面就绪', async () => {
      const state = evalInPage(session, READY_EXPRESSION)
      return { ok: state?.ready === true, state }
    })
    const persisted = await waitFor('刷新后空间持久化', async () => {
      const state = evalInPage(session, SPACE_STATE_EXPRESSION)
      return { ok: state?.present === true && state?.inList === true, state }
    })
    report.checks.spacePersistedAfterReload = true
    report.details.spacePersisted = persisted.state

    const uncaughtAfterReload = evalInPage(session, UNCAUGHT_ERRORS_EXPRESSION)
    report.details.uncaughtErrorsAfterReload = uncaughtAfterReload
    const beforeReload = Array.isArray(report.details.uncaughtErrorsBeforeReload)
      ? report.details.uncaughtErrorsBeforeReload
      : []
    const afterReload = Array.isArray(uncaughtAfterReload) ? uncaughtAfterReload : []
    report.uncaughtErrors = [...beforeReload, ...afterReload]
    report.checks.noUncaughtErrors = report.uncaughtErrors.length === 0

    const consoleErrorCountAfterReload = countConsoleErrors(session)
    report.consoleErrorCount = Math.max(
      report.consoleErrorCountBeforeReload,
      consoleErrorCountAfterReload,
    )
    report.checks.noConsoleErrors = report.consoleErrorCount === 0

    runPlaywrightJson(session, ['screenshot', '--filename', SCREENSHOT_NAME])
    const screenshotPath = path.join(evidenceDir, SCREENSHOT_NAME)
    const screenshotBytes = fs.existsSync(screenshotPath) ? fs.statSync(screenshotPath).size : 0
    report.screenshot = { file: SCREENSHOT_NAME, bytes: screenshotBytes }
    report.checks.screenshot = screenshotBytes > 1024

    const failedChecks = Object.entries(report.checks).filter(([, value]) => value !== true)
    if (failedChecks.length > 0) {
      throw new Error(`验收项未通过：${failedChecks.map(([name]) => name).join('、')}`)
    }
    report.ok = true
  } catch (error) {
    report.error = String(error?.message || error)
  } finally {
    if (browserOpened) {
      const closeResult = runPlaywrightRaw(session, ['close'], { timeout: 30_000 })
      if (closeResult.error || closeResult.status !== 0) {
        process.stderr.write(
          `[verify-ui-light] 无头浏览器回收告警：${formatCommandFailure('playwright-cli close', closeResult)}\n`,
        )
      }
    }
    report.finishedAt = new Date().toISOString()
    writeJson(path.join(evidenceDir, REPORT_NAME), report)
  }

  if (!report.ok) {
    process.stderr.write(`[verify-ui-light] 内层验收失败：${report.error}\n`)
    return 1
  }
  process.stdout.write(`[verify-ui-light] 内层验收通过：${path.join(evidenceDir, REPORT_NAME)}\n`)
  return 0
}

function buildBackend(tempDir) {
  const backendExe = path.join(tempDir, 'ai-once-backend.exe')
  process.stdout.write('[verify-ui-light] 编译最新 Go 侧车到临时目录\n')
  const result = spawnSync(
    'go',
    ['-C', 'backend-go', 'build', '-o', backendExe, '.'],
    {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      windowsHide: true,
    },
  )
  if (result.error) throw new Error(`无法启动 go build：${result.error.message}`)
  if (result.status !== 0) throw new Error(`go build 失败（退出码 ${result.status}）`)
  if (!fs.existsSync(backendExe)) throw new Error(`go build 未产出侧车：${backendExe}`)
  return backendExe
}

function parseRunSummary(output) {
  const lease = /run finished: lease (\S+)/.exec(output)
  const evidence = /^\s*evidence: (.+)$/m.exec(output)
  if (!lease) throw new Error('无法从 eucli-inst 输出解析本次租约标识')
  if (!evidence) throw new Error('无法从 eucli-inst 输出解析证据目录')
  return { leaseId: lease[1], evidenceDir: evidence[1].trim() }
}

function assertLeaseReleased(leaseId) {
  const result = runCommand('eucli-inst', ['ls', '--json'])
  if (result.error) throw new Error(formatCommandFailure('eucli-inst ls --json', result))
  if (result.status !== 0) throw new Error(formatCommandFailure('eucli-inst ls --json', result))
  const payload = JSON.parse(String(result.stdout ?? '').trim() || '{}')
  const leases = Array.isArray(payload.data) ? payload.data : []
  const lingering = leases.find((lease) => lease?.leaseId === leaseId)
  if (lingering) throw new Error(`本次租约未回收：${leaseId}`)
}

async function runOuter(options) {
  let tempDir = null
  let backendExe = options.backendExe ? path.resolve(options.backendExe) : ''
  try {
    if (backendExe) {
      if (!fs.existsSync(backendExe) || !fs.statSync(backendExe).isFile()) {
        throw new Error(`--backend-exe 指向的文件不存在：${backendExe}`)
      }
      process.stdout.write(`[verify-ui-light] 复用侧车：${backendExe}\n`)
    } else {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-once-ui-light-backend-'))
      backendExe = buildBackend(tempDir)
    }

    const command = [
      'run',
      '--repo',
      REPO_ROOT,
      '--manifest',
      MANIFEST_REL,
      '--var',
      `backend_exe=${backendExe}`,
      '--',
      process.execPath,
      SCRIPT_PATH,
      '--inner',
    ]
    process.stdout.write(`[verify-ui-light] 托管运行：eucli-inst ${command.join(' ')}\n`)
    const result = spawnSync('eucli-inst', command, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    })
    const stdout = String(result.stdout ?? '')
    const stderr = String(result.stderr ?? '')
    if (stdout) process.stdout.write(stdout)
    if (stderr) process.stderr.write(stderr)
    if (result.error) throw new Error(`无法启动 eucli-inst：${result.error.message}`)
    if (result.status !== 0) {
      throw new Error(`eucli-inst run 未通过（退出码 ${result.status}）`)
    }

    const output = `${stdout}\n${stderr}`
    if (!output.includes('protect: clean')) {
      throw new Error('eucli-inst 输出缺少 protect: clean（零污染核验未通过）')
    }
    const { leaseId, evidenceDir } = parseRunSummary(output)
    assertLeaseReleased(leaseId)

    const screenshotPath = path.join(evidenceDir, SCREENSHOT_NAME)
    const screenshotBytes = fs.existsSync(screenshotPath) ? fs.statSync(screenshotPath).size : 0
    if (screenshotBytes <= 1024) {
      throw new Error(`留证截图缺失或小于 1KB：${screenshotPath}（${screenshotBytes} 字节）`)
    }
    const reportPath = path.join(evidenceDir, REPORT_NAME)
    if (!fs.existsSync(reportPath)) {
      throw new Error(`内层留证报告缺失：${reportPath}`)
    }
    const innerReport = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
    if (innerReport.ok !== true) {
      throw new Error(`内层留证报告未通过：${reportPath}`)
    }

    process.stdout.write(
      `[verify-ui-light] 全部通过：lease=${leaseId} evidence=${evidenceDir} screenshot=${screenshotBytes}B\n`,
    )
    return 0
  } finally {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

async function main(argv) {
  const options = parseArgs(argv)
  if (options.help) {
    process.stdout.write(HELP_TEXT)
    return 0
  }
  if (options.inner) return await runInner()
  return await runOuter(options)
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    process.stderr.write(`[verify-ui-light] ${String(error?.message || error)}\n`)
    process.exitCode = 2
  })
