#!/usr/bin/env node
// 统一静态检查原子：TypeScript 类型检查、TS/React Lint、Go Lint、Rust Clippy。
//
// --rust-test 模式复用同一套 Rust 零污染保护执行 cargo test。
// 纯 Node ESM、零第三方依赖；任一步失败立即非零退出。
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const IS_WINDOWS = process.platform === 'win32'

const RUST_TARGET_DIR_NAME = 'ai-once-cargo-target'
const RUST_TARGET_PATH_LENGTH_LIMIT = 100

const HELP_TEXT = `统一静态检查（verify-static-lint）

用法：
  node .dev-tools/general-verification-tools/verify-static-lint/run.mjs [选项]

选项：
  --rust-test  只执行 Rust 测试（cargo test），复用 Rust 零污染保护
  -h, --help   显示本帮助

默认模式依次执行：
  1. pnpm run typecheck（tsc --noEmit -p tsconfig.json）
  2. pnpm run lint（eslint .）
  3. golangci-lint config verify + run（backend-go）
  4. cargo clippy --all-targets -- -D warnings（src-tauri，带零污染保护）
`

function runCommand(label, command, args, options = {}) {
  process.stdout.write(`\n[verify-static-lint] ${label}\n`)
  process.stdout.write(
    `[verify-static-lint] 执行：${command} ${args.join(' ')}\n`,
  )
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    cwd: REPO_ROOT,
    ...options,
  })
  if (result.error) {
    process.stderr.write(
      `[verify-static-lint] 无法启动命令（${command}）：${result.error.message}\n`,
    )
    return 2
  }
  const exitCode = result.status ?? 1
  if (exitCode !== 0) {
    process.stderr.write(
      `[verify-static-lint] ${label} 未通过（退出码 ${exitCode}）\n`,
    )
  }
  return exitCode
}

function pnpmRun(script) {
  return IS_WINDOWS
    ? { command: 'cmd.exe', args: ['/d', '/c', 'pnpm', 'run', script] }
    : { command: 'pnpm', args: ['run', script] }
}

function runTypecheck() {
  const { command, args } = pnpmRun('typecheck')
  return runCommand('TypeScript 类型检查', command, args)
}

function runEslint() {
  const { command, args } = pnpmRun('lint')
  return runCommand('TypeScript / React Lint', command, args)
}

function runGoLint() {
  const goRoot = path.join(REPO_ROOT, 'backend-go')
  const verifyExit = runCommand(
    'Go Lint 配置校验',
    'golangci-lint',
    ['config', 'verify', '--config', '.golangci.yml'],
    { cwd: goRoot },
  )
  if (verifyExit !== 0) return verifyExit
  return runCommand(
    'Go Lint',
    'golangci-lint',
    [
      'run',
      '--config',
      '.golangci.yml',
      '--max-issues-per-linter=0',
      '--max-same-issues=0',
      './...',
    ],
    { cwd: goRoot },
  )
}

function detectHostTriple() {
  const result = spawnSync('rustc', ['-vV'], { encoding: 'utf8' })
  if (result.error) {
    throw new Error(`无法执行 rustc -vV：${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`rustc -vV 退出码 ${result.status}：${result.stderr}`)
  }
  const match = /^host:\s*(\S+)$/m.exec(result.stdout)
  if (!match) {
    throw new Error('无法从 rustc -vV 输出中解析 host 三元组')
  }
  return match[1]
}

function snapshotSchemaFiles(schemasDir) {
  const snapshot = new Map()
  if (!fs.existsSync(schemasDir)) return snapshot
  for (const name of fs.readdirSync(schemasDir)) {
    if (!name.endsWith('.json')) continue
    const filePath = path.join(schemasDir, name)
    if (!fs.statSync(filePath).isFile()) continue
    snapshot.set(name, fs.readFileSync(filePath))
  }
  return snapshot
}

function restoreSchemaFiles(schemasDir, snapshot) {
  if (!fs.existsSync(schemasDir)) return
  const currentNames = fs
    .readdirSync(schemasDir)
    .filter((name) => name.endsWith('.json'))
  for (const name of currentNames) {
    const filePath = path.join(schemasDir, name)
    if (!fs.statSync(filePath).isFile()) continue
    const original = snapshot.get(name)
    if (original === undefined) {
      fs.rmSync(filePath, { force: true })
      process.stdout.write(
        `[verify-static-lint] 已删除本次新生成的 schema：${path.relative(REPO_ROOT, filePath)}\n`,
      )
      continue
    }
    const current = fs.readFileSync(filePath)
    if (!current.equals(original)) {
      fs.writeFileSync(filePath, original)
      process.stdout.write(
        `[verify-static-lint] 已恢复被改写的 schema：${path.relative(REPO_ROOT, filePath)}\n`,
      )
    }
  }
  for (const [name, original] of snapshot) {
    const filePath = path.join(schemasDir, name)
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, original)
      process.stdout.write(
        `[verify-static-lint] 已补回被删除的 schema：${path.relative(REPO_ROOT, filePath)}\n`,
      )
    }
  }
}

function ensurePlaceholderFile(filePath, content, createdFiles, createdDirs) {
  if (fs.existsSync(filePath)) return
  const missingDirs = []
  let dir = path.dirname(filePath)
  while (!fs.existsSync(dir)) {
    missingDirs.push(dir)
    dir = path.dirname(dir)
  }
  for (const missingDir of missingDirs.reverse()) {
    fs.mkdirSync(missingDir)
    createdDirs.push(missingDir)
  }
  fs.writeFileSync(filePath, content)
  createdFiles.push(filePath)
  process.stdout.write(
    `[verify-static-lint] 已创建临时占位：${path.relative(REPO_ROOT, filePath)}\n`,
  )
}

function removeCreatedPlaceholders(createdFiles, createdDirs) {
  for (const filePath of [...createdFiles].reverse()) {
    fs.rmSync(filePath, { force: true })
    process.stdout.write(
      `[verify-static-lint] 已删除临时占位：${path.relative(REPO_ROOT, filePath)}\n`,
    )
  }
  for (const dir of [...createdDirs].reverse()) {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir)
    }
  }
}

// Rust 零污染保护：schema 快照恢复、最小占位自建自删、target 目录落盘到临时目录。
// 必须在 try / finally 中执行，确保任何退出路径都能还原工作树。
function runRustWithIsolation(label, cargoArgs) {
  const schemasDir = path.join(REPO_ROOT, 'src-tauri', 'gen', 'schemas')
  const snapshot = snapshotSchemaFiles(schemasDir)
  const createdFiles = []
  const createdDirs = []
  const env = { ...process.env }

  try {
    const sidecarSuffix = IS_WINDOWS ? '.exe' : ''
    const hostTriple = detectHostTriple()
    ensurePlaceholderFile(
      path.join(REPO_ROOT, 'dist', 'index.html'),
      '<!doctype html><html><body>verify-static-lint placeholder</body></html>\n',
      createdFiles,
      createdDirs,
    )
    ensurePlaceholderFile(
      path.join(
        REPO_ROOT,
        'src-tauri',
        'binaries',
        `ai-once-backend-${hostTriple}${sidecarSuffix}`,
      ),
      '',
      createdFiles,
      createdDirs,
    )

    const defaultTargetDir = path.join(REPO_ROOT, 'src-tauri', 'target')
    if (
      !env.CARGO_TARGET_DIR &&
      defaultTargetDir.length > RUST_TARGET_PATH_LENGTH_LIMIT
    ) {
      env.CARGO_TARGET_DIR = path.join(os.tmpdir(), RUST_TARGET_DIR_NAME)
      process.stdout.write(
        `[verify-static-lint] 默认 target 路径超过 ${RUST_TARGET_PATH_LENGTH_LIMIT} 字符，改用 ${env.CARGO_TARGET_DIR}\n`,
      )
    }

    return runCommand(label, 'cargo', cargoArgs, { env })
  } finally {
    restoreSchemaFiles(schemasDir, snapshot)
    removeCreatedPlaceholders(createdFiles, createdDirs)
  }
}

function runRustClippy() {
  return runRustWithIsolation('Rust Clippy', [
    'clippy',
    '--manifest-path',
    'src-tauri/Cargo.toml',
    '--all-targets',
    '--',
    '-D',
    'warnings',
  ])
}

function runRustTest() {
  return runRustWithIsolation('Rust 测试', [
    'test',
    '--manifest-path',
    'src-tauri/Cargo.toml',
  ])
}

export function main(argv = process.argv.slice(2)) {
  const knownFlags = new Set(['--rust-test', '-h', '--help'])
  for (const arg of argv) {
    if (!knownFlags.has(arg)) {
      throw new Error(`未知参数：${arg}；使用 --help 查看用法`)
    }
  }
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(HELP_TEXT)
    return 0
  }
  if (argv.includes('--rust-test')) {
    return runRustTest()
  }

  const steps = [runTypecheck, runEslint, runGoLint, runRustClippy]
  for (const step of steps) {
    const exitCode = step()
    if (exitCode !== 0) return exitCode
  }
  process.stdout.write('\n[verify-static-lint] 全部静态检查通过\n')
  return 0
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectRun) {
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(
      `[verify-static-lint] ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 2
  }
}
