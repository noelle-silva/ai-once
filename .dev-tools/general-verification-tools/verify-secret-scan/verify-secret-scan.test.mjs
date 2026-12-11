import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  assertRepoRoot,
  buildScanArgs,
  parseArgs,
  resolveGitleaksBin,
} from './run.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-once-verify-secret-scan-'))
}

describe('parseArgs', () => {
  it('缺省模式为 all，root 与 gitleaks-bin 未指定', () => {
    assert.deepEqual(parseArgs([]), {
      root: undefined,
      gitleaksBin: undefined,
      mode: 'all',
      help: false,
    })
  })

  it('解析 --root、--gitleaks-bin 与 --mode', () => {
    const options = parseArgs([
      '--root',
      'some-root',
      '--gitleaks-bin',
      'some-bin',
      '--mode',
      'dir',
    ])
    assert.equal(options.root, 'some-root')
    assert.equal(options.gitleaksBin, 'some-bin')
    assert.equal(options.mode, 'dir')
  })

  it('支持 --flag=value 形式', () => {
    const options = parseArgs(['--mode=staged', '--root=repo'])
    assert.equal(options.mode, 'staged')
    assert.equal(options.root, 'repo')
  })

  it('解析 -h 与 --help', () => {
    assert.equal(parseArgs(['-h']).help, true)
    assert.equal(parseArgs(['--help']).help, true)
  })

  it('拒绝未知参数', () => {
    assert.throws(() => parseArgs(['--unknown']), /未知参数/)
  })

  it('拒绝缺少取值的参数', () => {
    assert.throws(() => parseArgs(['--root']), /缺少取值/)
    assert.throws(() => parseArgs(['--mode', '--dir']), /缺少取值/)
  })

  it('拒绝不支持的扫描模式', () => {
    assert.throws(() => parseArgs(['--mode', 'files']), /不支持的扫描模式/)
  })
})

describe('resolveGitleaksBin', () => {
  it('--gitleaks-bin 优先级最高且必须存在', () => {
    const tempDir = makeTempDir()
    try {
      const fakeBin = path.join(tempDir, 'gitleaks-fake.exe')
      fs.writeFileSync(fakeBin, '')
      assert.equal(
        resolveGitleaksBin({
          explicit: fakeBin,
          env: path.join(tempDir, 'should-not-be-used.exe'),
          pathEnv: tempDir,
        }),
        fakeBin,
      )
      assert.throws(
        () => resolveGitleaksBin({ explicit: path.join(tempDir, 'missing.exe') }),
        /--gitleaks-bin 指向的可执行文件不存在/,
      )
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('未指定 --gitleaks-bin 时使用 GITLEAKS_BIN', () => {
    const tempDir = makeTempDir()
    try {
      const fakeBin = path.join(tempDir, 'gitleaks-env.exe')
      fs.writeFileSync(fakeBin, '')
      assert.equal(
        resolveGitleaksBin({ env: fakeBin, pathEnv: '' }),
        fakeBin,
      )
      assert.throws(
        () => resolveGitleaksBin({ env: path.join(tempDir, 'missing.exe'), pathEnv: '' }),
        /GITLEAKS_BIN 指向的可执行文件不存在/,
      )
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('从 PATH 中查找 gitleaks（Windows 候选名）', () => {
    const tempDir = makeTempDir()
    try {
      const fakeBin = path.join(tempDir, 'gitleaks.exe')
      fs.writeFileSync(fakeBin, '')
      assert.equal(
        resolveGitleaksBin({
          env: '',
          pathEnv: tempDir,
          platform: 'win32',
          pathDelimiter: ';',
        }),
        fakeBin,
      )
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('三级来源均缺失时给出中文指引', () => {
    assert.throws(
      () =>
        resolveGitleaksBin({
          env: '',
          pathEnv: '',
          platform: 'linux',
          pathDelimiter: ':',
        }),
      /未找到 gitleaks.*GITLEAKS_BIN.*--gitleaks-bin/s,
    )
  })
})

describe('buildScanArgs', () => {
  const root = path.resolve('/repo')

  it('all 模式依次返回 dir、staged、git 三条命令', () => {
    const commands = buildScanArgs('all', root)
    assert.deepEqual(
      commands.map((command) => command.label),
      ['dir', 'staged', 'git'],
    )
  })

  it('每条命令都强制携带配置、--no-banner 与 --redact', () => {
    const commands = buildScanArgs('all', root)
    for (const command of commands) {
      assert.ok(command.args.includes('--no-banner'))
      assert.ok(command.args.includes('--redact'))
      assert.equal(
        command.args[command.args.indexOf('--config') + 1],
        path.join(root, '.gitleaks.toml'),
      )
    }
  })

  it('staged 与 git 模式携带对应扫描参数', () => {
    const [staged] = buildScanArgs('staged', root)
    assert.ok(staged.args.includes('--staged'))
    const [git] = buildScanArgs('git', root)
    assert.ok(git.args.includes('--log-opts=--all'))
    const [dir] = buildScanArgs('dir', root)
    assert.equal(dir.args[0], 'dir')
  })

  it('拒绝不支持的扫描模式', () => {
    assert.throws(() => buildScanArgs('files', root), /不支持的扫描模式/)
  })
})

describe('assertRepoRoot', () => {
  it('同时存在 fw-app.json 与 .gitleaks.toml 时通过', () => {
    const tempDir = makeTempDir()
    try {
      fs.writeFileSync(path.join(tempDir, 'fw-app.json'), '{}')
      fs.writeFileSync(path.join(tempDir, '.gitleaks.toml'), '')
      assert.equal(assertRepoRoot(tempDir), path.resolve(tempDir))
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('缺少标记文件时抛出中文错误', () => {
    const tempDir = makeTempDir()
    try {
      fs.writeFileSync(path.join(tempDir, 'fw-app.json'), '{}')
      assert.throws(() => assertRepoRoot(tempDir), /缺少 \.gitleaks\.toml/)
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })
})

describe('gitleaks 真实负向反证', () => {
  it('陷阱凭据触发非零退出且输出不含明文', () => {
    const gitleaksBin = resolveGitleaksBin()
    // 运行时分段拼接，避免在高置信度陷阱凭据在源码中以连续字面量出现。
    const trapSecret = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('')
    const tempDir = makeTempDir()
    try {
      fs.writeFileSync(
        path.join(tempDir, 'leak.txt'),
        `访问令牌：${trapSecret}\n`,
      )
      const [command] = buildScanArgs('dir', REPO_ROOT)
      // --verbose 让命中详情进入输出，从而同时验证 --redact 的脱敏效果。
      const result = spawnSync(gitleaksBin, [...command.args, '--verbose'], {
        cwd: tempDir,
        encoding: 'utf8',
      })
      assert.equal(result.error, undefined)
      assert.notEqual(result.status, 0)
      const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
      assert.ok(
        !output.includes(trapSecret),
        '扫描输出不得包含陷阱凭据明文',
      )
      assert.match(output, /REDACTED/)
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
