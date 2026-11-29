import { spawn } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const PACKAGE_BRANCH_PREFIX = '000-ephemeral/pkg-'
const TEST_BRANCH_PREFIX = '000-ephemeral/test-'
const WAIT_TIMEOUT_SECONDS = '300'
const WAIT_MAX_ROUNDS = 6

function cmdQuote(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (!/[\s"^&|<>%]/.test(raw)) return raw
  return `"${raw.replaceAll('%', '%%').replace(/["^]/g, m => `^${m}`)}"`
}

function cfSpawnSpec(args) {
  if (process.platform === 'win32') {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', ['eucli-cf.cmd', ...args].map(cmdQuote).join(' ')],
    }
  }
  return { command: 'eucli-cf', args }
}

function spawnCf(args, options) {
  const { command, args: commandArgs } = cfSpawnSpec(args)
  return spawn(command, commandArgs, { shell: false, ...options })
}

async function cfJson(args, cwd) {
  const { code, stdout } = await new Promise((resolve, reject) => {
    const child = spawnCf(args, { cwd, stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { out += chunk })
    child.on('error', reject)
    child.on('close', exitCode => resolve({ code: exitCode ?? 1, stdout: out }))
  })

  const text = stdout.trim()
  let parsed = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }
  if (code !== 0) {
    throw new Error(parsed?.reason || text || `eucli-cf ${args.join(' ')} 失败（退出码 ${code}）`)
  }
  if (!parsed) throw new Error(`eucli-cf ${args.join(' ')} 未输出合法 JSON`)
  return parsed
}

async function waitJob(jobId, cwd) {
  let job = null
  for (let round = 0; round < WAIT_MAX_ROUNDS; round += 1) {
    job = await cfJson(['wait', jobId, '--timeout', WAIT_TIMEOUT_SECONDS], cwd)
    if (job.state !== 'running') break
  }
  if (job?.state !== 'succeeded') {
    throw new Error(`作业 ${jobId} 未成功（state=${job?.state ?? 'unknown'}）`)
  }
  return job.result || {}
}

async function requestBranch(branch, cwd) {
  const job = await cfJson(['branch', 'new', branch], cwd)
  return job.id
}

async function waitBranchReady(branch, jobId, cwd) {
  const result = await waitJob(jobId, cwd)
  const worktree = String(result.worktree || '').trim()
  if (!worktree) throw new Error(`临时分支 ${branch} 未返回工作树路径`)
  if (result.depsStatus === 'failed') throw new Error(`临时分支 ${branch} 依赖准备失败`)
  return worktree
}

async function retireBranch(branch, cwd) {
  const job = await cfJson(['branch', 'retire', branch], cwd)
  await waitJob(job.id, cwd)
  process.stderr.write(`[cf-ephemeral] retired ${branch}\n`)
}

function runInBranch(branch, command, worktree, stdio) {
  return new Promise((resolve, reject) => {
    const child = spawnCf(['exec', '--branch', branch, '--', ...command], { cwd: worktree, stdio })
    child.on('error', reject)
    child.on('exit', code => resolve(code ?? 1))
  })
}

async function captureInBranch(branch, command, worktree) {
  let stdout = ''
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawnCf(['exec', '--branch', branch, '--', ...command], {
      cwd: worktree,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.on('error', reject)
    child.on('exit', code => resolve(code ?? 1))
  })
  if (exitCode !== 0) {
    throw new Error(`临时分支 ${branch} 执行 ${command.join(' ')} 失败（退出码 ${exitCode}）`)
  }
  return stdout
}

async function packageCommand() {
  const branch = `${PACKAGE_BRANCH_PREFIX}${Date.now().toString(36)}-${process.pid}`
  let branchCreated = false
  try {
    const jobId = await requestBranch(branch, repoRoot)
    branchCreated = true
    const worktree = await waitBranchReady(branch, jobId, repoRoot)
    const stdout = await captureInBranch(branch, ['node', '.dev-tools/cf-adapter/index.mjs', 'package'], worktree)

    let parsed = null
    try {
      parsed = JSON.parse(stdout.trim())
    } catch {
      parsed = null
    }
    if (!parsed) throw new Error(`临时分支 ${branch} 的打包回执不是合法 JSON: ${stdout.trim() || '(空)'}`)
    if (!parsed.zipPath) throw new Error(`临时分支 ${branch} 的打包回执缺少 zipPath`)

    process.stdout.write(`${JSON.stringify({ ...parsed, branch })}\n`)
  } catch (error) {
    if (branchCreated) {
      try {
        await retireBranch(branch, repoRoot)
      } catch (retireError) {
        process.stderr.write(`[cf-ephemeral] 退役临时分支 ${branch} 失败: ${retireError.message}\n`)
      }
    }
    process.stderr.write(`[cf-ephemeral] ${error.message}\n`)
    process.exitCode = 1
  }
}

async function packageCleanupCommand() {
  const targetBranch = String(process.argv[3] || '').trim()
  const retired = []
  if (targetBranch) {
    if (!targetBranch.startsWith(PACKAGE_BRANCH_PREFIX)) {
      throw new Error(`拒绝退役非临时打包分支: ${targetBranch}`)
    }
    await retireBranch(targetBranch, repoRoot)
    retired.push(targetBranch)
  } else {
    const status = await cfJson(['status'], repoRoot)
    const branches = Array.isArray(status.branches) ? status.branches : []
    for (const item of branches) {
      const name = String(item?.name || '')
      if (!name.startsWith(PACKAGE_BRANCH_PREFIX)) continue
      await retireBranch(name, repoRoot)
      retired.push(name)
    }
  }
  process.stdout.write(`${JSON.stringify({ status: 'ok', retired })}\n`)
}

async function testCommand() {
  const branch = `${TEST_BRANCH_PREFIX}${Date.now().toString(36)}-${process.pid}`
  const jobId = await requestBranch(branch, repoRoot)
  let exitCode = 1
  try {
    const worktree = await waitBranchReady(branch, jobId, repoRoot)
    exitCode = await runInBranch(branch, ['npm', 'run', 'test'], worktree, ['ignore', 'inherit', 'inherit'])
  } finally {
    await retireBranch(branch, repoRoot)
  }
  process.exitCode = exitCode
}

async function main() {
  const sub = process.argv[2]
  try {
    switch (sub) {
      case 'package':
        await packageCommand()
        break
      case 'package-cleanup':
        await packageCleanupCommand()
        break
      case 'test':
        await testCommand()
        break
      default:
        throw new Error(`未知临时分支子命令: ${sub || '(空)'}`)
    }
  } catch (error) {
    process.stderr.write(`[cf-ephemeral] ${error.message}\n`)
    process.exitCode = 1
  }
}

await main()
