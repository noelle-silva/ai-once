#!/usr/bin/env node
// 静态密钥扫描原子：以仓根 .gitleaks.toml 驱动 gitleaks 扫描工作区、暂存区与全部提交历史。
//
// 设计约束：
//   - 纯 Node ESM、零第三方依赖；
//   - gitleaks 定位按三级优先级：--gitleaks-bin > GITLEAKS_BIN > PATH；
//   - 任何一条扫描命令失败立即非零退出，绝不吞错。
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const SCAN_MODES = ['all', 'dir', 'staged', 'git']

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))

const HELP_TEXT = `静态密钥扫描（gitleaks）

用法：
  node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs [选项]

选项：
  --root <dir>           仓库根目录；缺省从脚本上溯 3 级，并要求同时存在
                         fw-app.json 与 .gitleaks.toml
  --gitleaks-bin <path>  指定 gitleaks 可执行文件（优先级最高）
  --mode <mode>          扫描模式：all（默认）| dir | staged | git
  -h, --help             显示本帮助

gitleaks 定位优先级：
  1. --gitleaks-bin <path>
  2. GITLEAKS_BIN 环境变量
  3. 从 PATH 中查找

扫描模式：
  dir     扫描工作区文件（gitleaks dir）
  staged  扫描暂存区改动（gitleaks git --staged）
  git     扫描全部提交历史（gitleaks git --log-opts=--all）
  all     依次执行 dir、staged、git，任一步失败立即非零退出
`

export function parseArgs(argv) {
  const options = {
    root: undefined,
    gitleaksBin: undefined,
    mode: 'all',
    help: false,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const [flag, inlineValue] = arg.includes('=')
      ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
      : [arg, undefined]

    const takeValue = () => {
      if (inlineValue !== undefined) return inlineValue
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('-')) {
        throw new Error(`参数 ${flag} 缺少取值`)
      }
      index += 1
      return value
    }

    switch (flag) {
      case '-h':
      case '--help':
        options.help = true
        break
      case '--root':
        options.root = takeValue()
        break
      case '--gitleaks-bin':
        options.gitleaksBin = takeValue()
        break
      case '--mode': {
        const mode = takeValue()
        if (!SCAN_MODES.includes(mode)) {
          throw new Error(
            `不支持的扫描模式：${mode}；可选值：${SCAN_MODES.join(' / ')}`,
          )
        }
        options.mode = mode
        break
      }
      default:
        throw new Error(`未知参数：${arg}；使用 --help 查看用法`)
    }
  }

  return options
}

export function defaultRepoRoot() {
  return path.resolve(SCRIPT_DIR, '..', '..', '..')
}

export function assertRepoRoot(root) {
  const resolvedRoot = path.resolve(root)
  const missing = ['fw-app.json', '.gitleaks.toml'].filter(
    (name) => !fs.existsSync(path.join(resolvedRoot, name)),
  )
  if (missing.length > 0) {
    throw new Error(
      `仓库根目录 ${resolvedRoot} 缺少 ${missing.join('、')}；请用 --root <dir> 指向 ai-once 仓库根目录`,
    )
  }
  return resolvedRoot
}

export function resolveGitleaksBin({
  explicit,
  env = process.env.GITLEAKS_BIN,
  pathEnv = process.env.PATH ?? '',
  platform = process.platform,
  pathDelimiter = path.delimiter,
} = {}) {
  if (explicit) {
    if (!fs.existsSync(explicit)) {
      throw new Error(`--gitleaks-bin 指向的可执行文件不存在：${explicit}`)
    }
    return path.resolve(explicit)
  }
  if (env) {
    if (!fs.existsSync(env)) {
      throw new Error(`GITLEAKS_BIN 指向的可执行文件不存在：${env}`)
    }
    return path.resolve(env)
  }

  const candidateNames =
    platform === 'win32'
      ? ['gitleaks.exe', 'gitleaks.cmd', 'gitleaks.bat', 'gitleaks']
      : ['gitleaks']
  for (const directory of pathEnv.split(pathDelimiter)) {
    if (!directory) continue
    for (const name of candidateNames) {
      const candidate = path.join(directory, name)
      if (fs.existsSync(candidate)) return candidate
    }
  }

  throw new Error(
    '未找到 gitleaks：请安装 gitleaks 并加入 PATH，或设置 GITLEAKS_BIN 环境变量，或用 --gitleaks-bin <path> 指定可执行文件',
  )
}

export function buildScanArgs(mode, root) {
  const configPath = path.join(path.resolve(root), '.gitleaks.toml')
  const commonArgs = ['--config', configPath, '--no-banner', '--redact']
  const commands = {
    dir: () => ({ label: 'dir', args: ['dir', '.', ...commonArgs] }),
    staged: () => ({
      label: 'staged',
      args: ['git', '--staged', ...commonArgs],
    }),
    git: () => ({
      label: 'git',
      args: ['git', '--log-opts=--all', ...commonArgs],
    }),
  }

  if (!SCAN_MODES.includes(mode)) {
    throw new Error(
      `不支持的扫描模式：${mode}；可选值：${SCAN_MODES.join(' / ')}`,
    )
  }
  if (mode === 'all') {
    return [commands.dir(), commands.staged(), commands.git()]
  }
  return [commands[mode]()]
}

function runGitleaks(bin, args, cwd) {
  const result = spawnSync(bin, args, { cwd, stdio: 'inherit' })
  if (result.error) {
    throw new Error(`无法启动 gitleaks（${bin}）：${result.error.message}`)
  }
  return result.status ?? 1
}

export function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  if (options.help) {
    process.stdout.write(HELP_TEXT)
    return 0
  }

  const root = assertRepoRoot(options.root ?? defaultRepoRoot())
  const bin = resolveGitleaksBin({ explicit: options.gitleaksBin })
  const commands = buildScanArgs(options.mode, root)

  for (const command of commands) {
    process.stdout.write(
      `[verify-secret-scan] 模式 ${command.label}：${bin} ${command.args.join(' ')}\n`,
    )
    const exitCode = runGitleaks(bin, command.args, root)
    if (exitCode !== 0) {
      process.stderr.write(
        `[verify-secret-scan] 模式 ${command.label} 扫描未通过（退出码 ${exitCode}）\n`,
      )
      return exitCode
    }
    process.stdout.write(`[verify-secret-scan] 模式 ${command.label} 扫描通过\n`)
  }

  return 0
}

const isDirectRun =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isDirectRun) {
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(
      `[verify-secret-scan] ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 2
  }
}
