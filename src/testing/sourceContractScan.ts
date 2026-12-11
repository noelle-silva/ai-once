// 源码契约扫描：用 TypeScript AST 精确统计 src/ 非测试源码中的受治理调用与导入。
//
// 该模块是治理棘轮（governanceRatchet.contract.test.ts）的唯一事实来源：
// lint 规则负责逐文件门禁，本扫描负责全仓计数，防止豁免清单被悄悄扩大或路径失效后静默通过。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

export const CONTROL_TIMER_NAMES = [
  'setTimeout',
  'setInterval',
  'requestAnimationFrame',
  'requestIdleCallback',
] as const

export type ControlTimerName = (typeof CONTROL_TIMER_NAMES)[number]

export interface CallSite {
  /** 相对于仓库根的 POSIX 风格路径 */
  file: string
  line: number
}

export interface TimerCallSite extends CallSite {
  name: ControlTimerName
}

export interface TauriImportSite extends CallSite {
  kind: 'static' | 'dynamic' | 'reexport'
  specifier: string
}

export interface SourceContractScan {
  /** 扫描到的非测试源码文件数 */
  sourceFileCount: number
  useEffectCalls: CallSite[]
  timerCalls: TimerCallSite[]
  tauriImports: TauriImportSite[]
}

const TIMER_NAME_SET = new Set<string>(CONTROL_TIMER_NAMES)

const DEFAULT_SRC_ROOT = fileURLToPath(new URL('..', import.meta.url))

function collectSourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath))
      continue
    }
    if (!/\.(ts|tsx)$/.test(entry.name)) continue
    if (/\.test\.(ts|tsx)$/.test(entry.name)) continue
    if (entry.name.endsWith('.d.ts')) continue
    files.push(fullPath)
  }
  return files
}

function scriptKindOf(filePath: string): ts.ScriptKind {
  return filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
}

function calleeName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text
  return undefined
}

function stringLiteralOf(node: ts.Expression | undefined): string | undefined {
  return node && ts.isStringLiteral(node) ? node.text : undefined
}

function isTauriAppsSpecifier(specifier: string): boolean {
  return specifier.startsWith('@tauri-apps/')
}

export function scanSourceContracts(srcRoot = DEFAULT_SRC_ROOT): SourceContractScan {
  const resolvedRoot = path.resolve(srcRoot)
  const repoRoot = path.dirname(resolvedRoot)
  const useEffectCalls: CallSite[] = []
  const timerCalls: TimerCallSite[] = []
  const tauriImports: TauriImportSite[] = []
  const sourceFiles = collectSourceFiles(resolvedRoot).sort()

  const toRelative = (filePath: string) =>
    path.relative(repoRoot, filePath).replace(/\\/g, '/')

  for (const filePath of sourceFiles) {
    const file = toRelative(filePath)
    const sourceFile = ts.createSourceFile(
      filePath,
      fs.readFileSync(filePath, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      scriptKindOf(filePath),
    )
    const lineOf = (node: ts.Node) =>
      sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const name = calleeName(node.expression)
        if (name === 'useEffect') {
          useEffectCalls.push({ file, line: lineOf(node) })
        }
        if (name && TIMER_NAME_SET.has(name)) {
          timerCalls.push({
            file,
            line: lineOf(node),
            name: name as ControlTimerName,
          })
        }
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const specifier = stringLiteralOf(node.arguments[0])
          if (specifier && isTauriAppsSpecifier(specifier)) {
            tauriImports.push({
              file,
              line: lineOf(node),
              kind: 'dynamic',
              specifier,
            })
          }
        }
      }
      if (ts.isImportDeclaration(node)) {
        const specifier = stringLiteralOf(node.moduleSpecifier)
        if (specifier && isTauriAppsSpecifier(specifier)) {
          tauriImports.push({
            file,
            line: lineOf(node),
            kind: 'static',
            specifier,
          })
        }
      }
      if (ts.isExportDeclaration(node)) {
        const specifier = node.moduleSpecifier
          ? stringLiteralOf(node.moduleSpecifier)
          : undefined
        if (specifier && isTauriAppsSpecifier(specifier)) {
          tauriImports.push({
            file,
            line: lineOf(node),
            kind: 'reexport',
            specifier,
          })
        }
      }
      ts.forEachChild(node, visit)
    }

    visit(sourceFile)
  }

  return {
    sourceFileCount: sourceFiles.length,
    useEffectCalls,
    timerCalls,
    tauriImports,
  }
}
