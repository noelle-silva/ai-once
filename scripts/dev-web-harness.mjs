#!/usr/bin/env node
// 轻量快检档开发桥接：拉起 Go 侧车，解析就绪帧后启动 Vite 开发服务器。
//
// 纯 Node ESM、零第三方依赖；所有运行数据由 eucli-inst 注入的租约目录承载。
// 进程树由 eucli-inst 托管，本脚本额外监听信号与子进程意外退出，Windows 下用
// taskkill /T /F 兜底回收，确保不遗留 Vite 或侧车进程。
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const REQUIRED_ENV = [
  'AI_ONCE_HARNESS_WEB_PORT',
  'AI_ONCE_HARNESS_DATA_DIR',
  'AI_ONCE_HARNESS_TEMP_DIR',
  'AI_ONCE_HARNESS_BACKEND_EXE',
]

function readEnv(name) {
  const value = String(process.env[name] ?? '').trim()
  if (!value) throw new Error(`缺少环境变量 ${name}`)
  return value
}

function readPort(name) {
  const raw = readEnv(name)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`环境变量 ${name} 不是合法端口：${raw}`)
  }
  return port
}

function log(message) {
  process.stderr.write(`[dev-web-harness] ${message}\n`)
}

const webPort = readPort('AI_ONCE_HARNESS_WEB_PORT')
const dataDir = path.resolve(readEnv('AI_ONCE_HARNESS_DATA_DIR'))
const tempDir = path.resolve(readEnv('AI_ONCE_HARNESS_TEMP_DIR'))
const backendExe = path.resolve(readEnv('AI_ONCE_HARNESS_BACKEND_EXE'))

if (!fs.existsSync(backendExe) || !fs.statSync(backendExe).isFile()) {
  throw new Error(`侧车可执行文件不存在：${backendExe}`)
}

const sessionToken = crypto.randomBytes(32).toString('hex')
const viteEntry = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
if (!fs.existsSync(viteEntry)) {
  throw new Error(`Vite 入口不存在：${viteEntry}；请先运行 pnpm install`)
}

let backend = null
let vite = null
let backendReady = false
let shuttingDown = false

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    return
  }
  try {
    child.kill('SIGTERM')
  } catch {
    // 子进程已退出时无需处理。
  }
}

function shutdown(exitCode) {
  if (shuttingDown) return
  shuttingDown = true
  killProcessTree(vite)
  killProcessTree(backend)
  process.exit(exitCode)
}

function startVite(backendUrl) {
  if (vite || shuttingDown) return
  log(`侧车就绪：${backendUrl}；启动 Vite（端口 ${webPort}）`)
  vite = spawn(
    process.execPath,
    [
      viteEntry,
      '--host',
      '127.0.0.1',
      '--port',
      String(webPort),
      '--strictPort',
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        AI_ONCE_DEV_BACKEND_URL: backendUrl,
        AI_ONCE_DEV_BACKEND_TOKEN: sessionToken,
        AI_ONCE_DEV_DATA_DIR: dataDir,
      },
      stdio: 'inherit',
      windowsHide: true,
    },
  )
  vite.on('error', (error) => {
    log(`Vite 启动失败：${error.message}`)
    shutdown(1)
  })
  vite.on('exit', (code, signal) => {
    if (shuttingDown) return
    log(`Vite 已退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`)
    shutdown(code && code > 0 ? code : 1)
  })
}

function handleBackendLine(line) {
  if (!line) return
  let frame = null
  try {
    frame = JSON.parse(line)
  } catch {
    log(`侧车输出：${line}`)
    return
  }
  if (frame?.type !== 'ready') {
    log(`侧车输出：${line}`)
    return
  }
  const url = String(frame?.ipc?.url ?? '')
  if (!url.startsWith('ws://127.0.0.1:')) {
    log(`侧车就绪帧的 url 不合法：${url || '(空)'}`)
    shutdown(1)
    return
  }
  backendReady = true
  startVite(url)
}

function startBackend() {
  log(`启动侧车：${backendExe}`)
  log(`租约数据目录：${dataDir}`)
  log(`租约临时目录：${tempDir}`)
  backend = spawn(backendExe, [], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      FW_APP_SESSION_TOKEN: sessionToken,
      FW_APP_DATA_DIR: dataDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let buffer = ''
  backend.stdout.setEncoding('utf8')
  backend.stdout.on('data', (chunk) => {
    buffer += chunk
    let newlineIndex = buffer.indexOf('\n')
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).trim()
      buffer = buffer.slice(newlineIndex + 1)
      handleBackendLine(line)
      newlineIndex = buffer.indexOf('\n')
    }
  })
  backend.stderr.setEncoding('utf8')
  backend.stderr.on('data', (chunk) => {
    process.stderr.write(chunk)
  })
  backend.on('error', (error) => {
    log(`侧车启动失败：${error.message}`)
    shutdown(1)
  })
  backend.on('exit', (code, signal) => {
    if (shuttingDown) return
    if (buffer.trim()) handleBackendLine(buffer.trim())
    log(
      `${backendReady ? '侧车意外退出' : '侧车启动阶段退出'}（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`,
    )
    shutdown(code && code > 0 ? code : 1)
  })
}

process.on('SIGINT', () => {
  log('收到 SIGINT，回收进程树')
  shutdown(0)
})
process.on('SIGTERM', () => {
  log('收到 SIGTERM，回收进程树')
  shutdown(0)
})

try {
  startBackend()
} catch (error) {
  log(String(error?.message || error))
  shutdown(1)
}
