#!/usr/bin/env node
// 界面级随机属性探索原子。
//
// 外层：编译（或复用）最新 Go 侧车，交给 eucli-inst 在临时租约内拉起开发桥接，
// 结束后核验零污染、租约回收与留证文件。
// 内层（--inner）：以确定性 Mulberry32 伪随机序列驱动无头 playwright-cli 连续执行
// 加权交互动作，每一步都校验硬不变量；失败时保留故障截图、完整动作轨迹与可复现命令。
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
const REPORT_NAME = 'verify-ui-property.report.json'
const FINAL_SCREENSHOT_NAME = 'ui-property-final.png'
const FAILURE_SCREENSHOT_NAME = 'ui-property-failure.png'
const BOOTSTRAP_NAME = 'ui-property.bootstrap.js'

const DEFAULT_SEED = 20261210
const DEFAULT_STEPS = 24
const MIN_STEPS = 1
const MAX_STEPS = 500
const MAX_SPACES = 8
const SEED_LIMIT = Number.MAX_SAFE_INTEGER

const HELP_TEXT = `界面级随机属性探索（verify-ui-property）

用法：
  node .dev-tools/general-verification-tools/verify-ui-property/run.mjs [选项]

选项：
  --seed <safeInt>      非负安全整数伪随机种子，默认 ${DEFAULT_SEED}
  --steps <1..${MAX_STEPS}>  随机交互步数，默认 ${DEFAULT_STEPS}
  --backend-exe <path>  复用指定 ai-once-backend.exe；缺省在 os.tmpdir() 现场编译并在结束后清理
  -h, --help            显示本帮助

外层通过 eucli-inst run 托管 launch/eucli-inst.toml，内层自动以 --inner 运行。
同一 seed 与 steps 会得到完全相同的动作序列；失败报告包含可直接复现的命令。
`

function parseSafeInt(raw, label, { min, max }) {
  const text = String(raw)
  if (!/^\d+$/.test(text)) throw new Error(`参数 ${label} 必须是十进制非负整数，收到：${text}`)
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`参数 ${label} 超出允许范围 ${min}..${max}：${text}`)
  }
  return value
}

function parseArgs(argv) {
  const options = {
    seed: DEFAULT_SEED,
    steps: DEFAULT_STEPS,
    backendExe: '',
    inner: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '--seed' || arg === '--steps' || arg === '--backend-exe') {
      const value = argv[index + 1]
      if (!value || value.startsWith('-')) throw new Error(`参数 ${arg} 缺少取值`)
      if (arg === '--seed') options.seed = parseSafeInt(value, '--seed', { min: 0, max: SEED_LIMIT })
      if (arg === '--steps') options.steps = parseSafeInt(value, '--steps', { min: MIN_STEPS, max: MAX_STEPS })
      if (arg === '--backend-exe') options.backendExe = value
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

async function waitFor(label, probe, { timeoutMs = 60_000, intervalMs = 250 } = {}) {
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
  return `ai-once-ui-property-${safe}`
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function writeBootstrapFile(filePath, webPort) {
  const content = `async (page) => {
  await page.addInitScript(() => {
    window.__aiOncePropertyErrors = []
    window.addEventListener('error', (event) => {
      window.__aiOncePropertyErrors.push({ type: 'error', message: String(event.message || event.error || '') })
    })
    window.addEventListener('unhandledrejection', (event) => {
      window.__aiOncePropertyErrors.push({ type: 'unhandledrejection', message: String(event.reason || '') })
    })
  })
  await page.goto('http://127.0.0.1:${webPort}/')
  return true
}
`
  fs.writeFileSync(filePath, content, 'utf8')
}

/** 纯确定性伪随机数生成器：同一 seed 必然产生同一序列。 */
function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

const READY_EXPRESSION = `() => { const candidates = Array.from(document.querySelectorAll('button')).filter(item => (item.getAttribute('aria-label') || '').includes('新建空间') || (item.textContent || '').includes('新建空间')); const button = candidates.find(item => item.offsetParent !== null) || candidates[0]; const visible = !!button && button.offsetParent !== null; return { ready: visible && !button.disabled && !document.body.innerText.includes('后台启动失败'), visible, disabled: button ? button.disabled : null, text: document.body.innerText.slice(0, 300) }; }`

const ENSURE_LISTENERS_EXPRESSION = `() => { if (!Array.isArray(window.__aiOncePropertyErrors)) { window.__aiOncePropertyErrors = []; window.addEventListener('error', event => { window.__aiOncePropertyErrors.push({ type: 'error', message: String(event.message || event.error || '') }) }); window.addEventListener('unhandledrejection', event => { window.__aiOncePropertyErrors.push({ type: 'unhandledrejection', message: String(event.reason || '') }) }) } return true }`

const UNCAUGHT_ERRORS_EXPRESSION = `() => Array.isArray(window.__aiOncePropertyErrors) ? window.__aiOncePropertyErrors : []`

const DIALOG_STATE_EXPRESSION = `() => { const dialog = document.querySelector('[role=dialog]'); return { open: !!dialog, text: dialog ? String(dialog.innerText || '').slice(0, 200) : '' }; }`

const DIALOG_INPUT_READY_EXPRESSION = `() => !!document.querySelector('[role=dialog] input')`

const DIALOG_CLOSED_EXPRESSION = `() => !document.querySelector('[role=dialog]')`

const SPACE_COUNT_EXPRESSION = `() => Array.from(document.querySelectorAll('[aria-label]')).filter(item => (item.getAttribute('aria-label') || '').startsWith('打开空间 ')).length`

const VIEWPORT_EXPRESSION = `() => ({ width: window.innerWidth, height: window.innerHeight })`

const PAGE_STATE_EXPRESSION = `() => { const topbar = document.querySelector('[data-area=topbar]'); const content = document.querySelector('[data-area=content]'); const bodyText = String(document.body?.innerText || '').trim(); const root = document.documentElement; return { topbarHeight: topbar ? topbar.getBoundingClientRect().height : 0, contentHeight: content ? content.getBoundingClientRect().height : 0, bodyTextLength: bodyText.length, startupFailed: bodyText.includes('后台启动失败'), overflowX: Math.max(0, root.scrollWidth - root.clientWidth), viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, visibleButtons: Array.from(document.querySelectorAll('button')).filter(item => item.offsetParent !== null).length, dialogOpen: !!document.querySelector('[role=dialog]') }; }`

async function waitForReady(session) {
  return waitFor('主界面就绪', async () => {
    const state = evalInPage(session, READY_EXPRESSION)
    return { ok: state?.ready === true, state }
  })
}

async function waitForDialogOpen(session) {
  return waitFor('对话框打开', async () => {
    const state = evalInPage(session, DIALOG_STATE_EXPRESSION)
    return { ok: state?.open === true, state }
  })
}

async function waitForDialogInput(session) {
  return waitFor('对话框输入框就绪', async () => {
    const readyState = evalInPage(session, DIALOG_INPUT_READY_EXPRESSION)
    return { ok: readyState === true, state: readyState }
  })
}

async function waitForDialogClosed(session) {
  return waitFor('对话框关闭', async () => {
    const closed = evalInPage(session, DIALOG_CLOSED_EXPRESSION)
    return { ok: closed === true, state: closed }
  })
}

function clickButton(session, text) {
  runPlaywrightJson(session, ['click', `button:has-text('${text}')`])
}

function clickDialogButton(session, text) {
  runPlaywrightJson(session, ['click', `[role='dialog'] button:has-text('${text}')`])
}

const VIEWPORTS = [
  [1280, 800],
  [1100, 780],
  [920, 860],
  [1440, 900],
  [760, 720],
]

const NAVIGATION_KEYS = ['Tab', 'Shift+Tab', 'Escape', 'ArrowDown', 'ArrowUp']

const SETTINGS_TARGETS = [
  { open: '供应商设置', close: '取消' },
  { open: '应用设置', close: '关闭' },
]

const ACTION_WEIGHTS = [
  { name: 'open_create_space_and_cancel', weight: 3 },
  { name: 'create_space_or_fill_name', weight: 3 },
  { name: 'toggle_settings_dialog', weight: 2 },
  { name: 'reload_page', weight: 1 },
  { name: 'resize_viewport', weight: 2 },
  { name: 'press_navigation_key', weight: 2 },
]

async function actionOpenCreateSpaceAndCancel(context) {
  const { session } = context
  const before = evalInPage(session, SPACE_COUNT_EXPRESSION)
  clickButton(session, '新建空间')
  await waitForDialogInput(session)
  clickDialogButton(session, '取消')
  await waitForDialogClosed(session)
  const after = evalInPage(session, SPACE_COUNT_EXPRESSION)
  if (after !== before) {
    throw new Error(`取消新建空间后空间数量变化：${before} -> ${after}`)
  }
  return { mode: 'cancel', spaceCount: before }
}

async function actionCreateSpaceOrFillName(context) {
  const { session, step } = context
  const before = evalInPage(session, SPACE_COUNT_EXPRESSION)
  clickButton(session, '新建空间')
  await waitForDialogInput(session)
  const name = `属性空间-${String(step).padStart(3, '0')}`
  runPlaywrightJson(session, ['fill', "[role='dialog'] input", name])

  if (before >= MAX_SPACES) {
    clickDialogButton(session, '取消')
    await waitForDialogClosed(session)
    const after = evalInPage(session, SPACE_COUNT_EXPRESSION)
    if (after !== before) {
      throw new Error(`空间数量达到上限后取消仍发生变化：${before} -> ${after}`)
    }
    return { mode: 'cancel-at-cap', name, spaceCount: before }
  }

  clickDialogButton(session, '创建')
  await waitFor('空间创建完成', async () => {
    const state = evalInPage(session, DIALOG_STATE_EXPRESSION)
    const count = evalInPage(session, SPACE_COUNT_EXPRESSION)
    return { ok: state?.open === false && count === before + 1, state: { dialog: state, count } }
  })
  return { mode: 'create', name, spaceCount: before + 1 }
}

async function actionToggleSettingsDialog(context) {
  const { session, rng } = context
  const target = SETTINGS_TARGETS[Math.floor(rng() * SETTINGS_TARGETS.length)]
  clickButton(session, target.open)
  const opened = await waitForDialogOpen(session)
  clickDialogButton(session, target.close)
  await waitForDialogClosed(session)
  return { opened: target.open, closedBy: target.close, dialogText: opened.state?.text ?? '' }
}

async function actionResizeViewport(context) {
  const { session, rng } = context
  const viewport = VIEWPORTS[Math.floor(rng() * VIEWPORTS.length)]
  const [width, height] = viewport
  runPlaywrightJson(session, ['resize', String(width), String(height)])
  const applied = await waitFor(
    `视口调整为 ${width}x${height}`,
    async () => {
      const size = evalInPage(session, VIEWPORT_EXPRESSION)
      return { ok: Math.abs(size.width - width) <= 1 && Math.abs(size.height - height) <= 1, state: size }
    },
    { timeoutMs: 15_000 },
  )
  return { requested: { width, height }, applied: applied.state }
}

async function actionPressNavigationKey(context) {
  const { session, rng } = context
  const key = NAVIGATION_KEYS[Math.floor(rng() * NAVIGATION_KEYS.length)]
  runPlaywrightJson(session, ['press', key])
  return { key }
}

async function actionReloadPage(context) {
  const { session } = context
  const spaceCountBefore = evalInPage(session, SPACE_COUNT_EXPRESSION)
  runPlaywrightJson(session, ['reload'])
  evalInPage(session, ENSURE_LISTENERS_EXPRESSION)
  await waitForReady(session)
  const persisted = await waitFor('刷新后空间列表恢复', async () => {
    const spaceCount = evalInPage(session, SPACE_COUNT_EXPRESSION)
    return { ok: spaceCount === spaceCountBefore, state: spaceCount }
  })
  return { reloaded: true, spaceCount: persisted.state }
}

const ACTION_HANDLERS = {
  open_create_space_and_cancel: actionOpenCreateSpaceAndCancel,
  create_space_or_fill_name: actionCreateSpaceOrFillName,
  toggle_settings_dialog: actionToggleSettingsDialog,
  resize_viewport: actionResizeViewport,
  press_navigation_key: actionPressNavigationKey,
  reload_page: actionReloadPage,
}

function pickWeightedAction(rng) {
  const total = ACTION_WEIGHTS.reduce((sum, action) => sum + action.weight, 0)
  let cursor = rng() * total
  for (const action of ACTION_WEIGHTS) {
    cursor -= action.weight
    if (cursor < 0) return action
  }
  return ACTION_WEIGHTS[ACTION_WEIGHTS.length - 1]
}

function collectInvariants(session) {
  const pageState = evalInPage(session, PAGE_STATE_EXPRESSION)
  const uncaughtErrors = evalInPage(session, UNCAUGHT_ERRORS_EXPRESSION)
  const consoleErrorCount = countConsoleErrors(session)
  const overflowTolerance = Math.max(24, Math.ceil(pageState.viewportWidth * 0.02))
  const checks = {
    noUncaughtErrors: Array.isArray(uncaughtErrors) && uncaughtErrors.length === 0,
    noConsoleErrors: consoleErrorCount === 0,
    topbarMounted: pageState.topbarHeight > 20,
    contentMounted: pageState.contentHeight > 0,
    notStartupFailed: pageState.startupFailed === false && pageState.bodyTextLength > 20,
    noHorizontalOverflow: pageState.overflowX <= overflowTolerance,
    interactiveControls: pageState.visibleButtons > 0,
  }
  const failed = Object.entries(checks)
    .filter(([, passed]) => passed !== true)
    .map(([name]) => name)
  return { checks, failed, pageState, uncaughtErrors, consoleErrorCount }
}

async function runInner(options) {
  const webPort = readPortEnv('EUCLI_INST_PORT_WEB')
  const dataDir = readRequiredEnv('EUCLI_INST_DATA_DIR')
  const evidenceDir = readRequiredEnv('EUCLI_INST_EVIDENCE_DIR')
  const leaseId = readRequiredEnv('EUCLI_INST_LEASE_ID')
  const session = sessionName(leaseId)
  const pageUrl = `http://127.0.0.1:${webPort}/`
  const { seed, steps } = options
  const reproduceCommand = `node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed ${seed} --steps ${steps}`

  fs.mkdirSync(evidenceDir, { recursive: true })
  process.chdir(evidenceDir)

  const report = {
    ok: false,
    mode: 'inner',
    seed,
    steps,
    leaseId,
    session,
    pageUrl,
    dataDir,
    actionSpace: ACTION_WEIGHTS.map(action => ({ name: action.name, weight: action.weight })),
    trace: [],
    failedStep: null,
    consoleErrorCount: 0,
    uncaughtErrors: [],
    screenshot: null,
    reproduceCommand,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
  }
  let browserOpened = false
  const rng = mulberry32(seed)

  try {
    runPlaywrightJson(session, ['open', 'about:blank'])
    browserOpened = true
    runPlaywrightJson(session, ['resize', '1280', '800'])
    writeBootstrapFile(path.join(evidenceDir, BOOTSTRAP_NAME), webPort)
    runPlaywrightJson(session, ['run-code', '--filename', BOOTSTRAP_NAME])
    evalInPage(session, ENSURE_LISTENERS_EXPRESSION)
    await waitForReady(session)

    for (let step = 1; step <= steps; step += 1) {
      const action = pickWeightedAction(rng)
      const enteredAt = new Date().toISOString()
      const entry = {
        step,
        action: action.name,
        weight: action.weight,
        detail: null,
        checks: null,
        pageState: null,
        uncaughtErrors: [],
        consoleErrorCount: 0,
        error: null,
        enteredAt,
        finishedAt: null,
      }
      report.trace.push(entry)
      try {
        entry.detail = await ACTION_HANDLERS[action.name]({ session, rng, step })
        await waitForReady(session)
        const invariants = collectInvariants(session)
        entry.checks = invariants.checks
        entry.pageState = invariants.pageState
        entry.uncaughtErrors = invariants.uncaughtErrors
        entry.consoleErrorCount = invariants.consoleErrorCount
        report.consoleErrorCount = Math.max(report.consoleErrorCount, invariants.consoleErrorCount)
        if (Array.isArray(invariants.uncaughtErrors)) {
          report.uncaughtErrors.push(...invariants.uncaughtErrors)
        }
        if (invariants.failed.length > 0) {
          throw new Error(
            `第 ${step} 步（${action.name}）不变量未通过：${invariants.failed.join('、')}；状态：${JSON.stringify(invariants.pageState)}`,
          )
        }
      } catch (error) {
        entry.error = String(error?.message || error)
        entry.finishedAt = new Date().toISOString()
        report.failedStep = step
        throw error
      }
      entry.finishedAt = new Date().toISOString()
    }

    runPlaywrightJson(session, ['screenshot', '--filename', FINAL_SCREENSHOT_NAME])
    const screenshotPath = path.join(evidenceDir, FINAL_SCREENSHOT_NAME)
    const screenshotBytes = fs.existsSync(screenshotPath) ? fs.statSync(screenshotPath).size : 0
    report.screenshot = { file: FINAL_SCREENSHOT_NAME, bytes: screenshotBytes }
    if (screenshotBytes <= 1024) {
      throw new Error(`终态截图缺失或小于 1KB：${screenshotPath}（${screenshotBytes} 字节）`)
    }
    report.ok = true
  } catch (error) {
    report.error = String(error?.message || error)
    if (browserOpened) {
      try {
        runPlaywrightJson(session, ['screenshot', '--filename', FAILURE_SCREENSHOT_NAME])
        const failurePath = path.join(evidenceDir, FAILURE_SCREENSHOT_NAME)
        const failureBytes = fs.existsSync(failurePath) ? fs.statSync(failurePath).size : 0
        report.screenshot = { file: FAILURE_SCREENSHOT_NAME, bytes: failureBytes }
      } catch (screenshotError) {
        process.stderr.write(
          `[verify-ui-property] 故障截图失败：${String(screenshotError?.message || screenshotError)}\n`,
        )
      }
    }
  } finally {
    if (browserOpened) {
      const closeResult = runPlaywrightRaw(session, ['close'], { timeout: 30_000 })
      if (closeResult.error || closeResult.status !== 0) {
        process.stderr.write(
          `[verify-ui-property] 无头浏览器回收告警：${formatCommandFailure('playwright-cli close', closeResult)}\n`,
        )
      }
    }
    report.finishedAt = new Date().toISOString()
    writeJson(path.join(evidenceDir, REPORT_NAME), report)
  }

  if (!report.ok) {
    const reportPath = path.join(evidenceDir, REPORT_NAME)
    process.stderr.write(`[verify-ui-property] 内层探索失败：${report.error}\n`)
    process.stderr.write(`[verify-ui-property] 故障留证：${reportPath}\n`)
    process.stderr.write(`[verify-ui-property] 复现命令：${reproduceCommand}\n`)
    return 1
  }
  process.stdout.write(
    `[verify-ui-property] 内层探索通过：${steps} 步，seed=${seed}，报告：${path.join(evidenceDir, REPORT_NAME)}\n`,
  )
  return 0
}

function buildBackend(tempDir) {
  const backendExe = path.join(tempDir, 'ai-once-backend.exe')
  process.stdout.write('[verify-ui-property] 编译最新 Go 侧车到临时目录\n')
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
  const lingering = leases.find(lease => lease?.leaseId === leaseId)
  if (lingering) throw new Error(`本次租约未回收：${leaseId}`)
}

async function runOuter(options) {
  const { seed, steps } = options
  let tempDir = null
  let backendExe = options.backendExe ? path.resolve(options.backendExe) : ''
  try {
    if (backendExe) {
      if (!fs.existsSync(backendExe) || !fs.statSync(backendExe).isFile()) {
        throw new Error(`--backend-exe 指向的文件不存在：${backendExe}`)
      }
      process.stdout.write(`[verify-ui-property] 复用侧车：${backendExe}\n`)
    } else {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-once-ui-property-backend-'))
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
      '--seed',
      String(seed),
      '--steps',
      String(steps),
    ]
    process.stdout.write(`[verify-ui-property] 托管运行：eucli-inst ${command.join(' ')}\n`)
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

    const screenshotPath = path.join(evidenceDir, FINAL_SCREENSHOT_NAME)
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
    if (innerReport.seed !== seed || innerReport.steps !== steps) {
      throw new Error(
        `内层报告参数不一致：seed=${innerReport.seed}/${seed}，steps=${innerReport.steps}/${steps}`,
      )
    }
    if (!Array.isArray(innerReport.trace) || innerReport.trace.length !== steps) {
      throw new Error(`内层报告动作轨迹不完整：期望 ${steps} 步，实际 ${innerReport.trace?.length}`)
    }

    process.stdout.write(
      `[verify-ui-property] 全部通过：lease=${leaseId} evidence=${evidenceDir} steps=${steps} seed=${seed} screenshot=${screenshotBytes}B\n`,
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
  if (options.inner) return await runInner(options)
  return await runOuter(options)
}

main(process.argv.slice(2))
  .then(code => {
    process.exitCode = code
  })
  .catch(error => {
    process.stderr.write(`[verify-ui-property] ${String(error?.message || error)}\n`)
    process.exitCode = 2
  })
