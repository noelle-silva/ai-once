// 源码治理棘轮：全仓计数只允许下降，不允许因清单扩大或路径失效而静默回升。
import { describe, expect, it } from 'vitest'
import { scanSourceContracts } from '../../testing/sourceContractScan'

// 当前精确基线（2026-12-11 TypeScript AST 扫描）：
//   useEffect 3 处：src/ui/App.tsx、src/ui/components/TemplatesDialog.tsx、
//   src/ui/hooks/useAiOnceController.ts；
//   原生定时器 4 处：均在 src/backendClient.ts。
const USE_EFFECT_CALL_BASELINE = 3
const TIMER_CALL_BASELINE = 4

// 唯一允许接触 @tauri-apps/* 的受控适配层。
const CONTROLLED_TAURI_FILES = new Set([
  'src/ui/hooks/useAiOnceController.ts',
  'src/backendClient.ts',
  'src/main.tsx',
])

describe('源码治理棘轮', () => {
  const scan = scanSourceContracts()

  it('扫描到的生产源码文件数大于 0（防止路径失效静默通过）', () => {
    expect(scan.sourceFileCount).toBeGreaterThan(0)
  })

  it(`全仓 useEffect 调用总数不超过基线 ${USE_EFFECT_CALL_BASELINE}`, () => {
    expect(scan.useEffectCalls.length).toBeLessThanOrEqual(
      USE_EFFECT_CALL_BASELINE,
    )
  })

  it(`全仓原生定时器调用总数不超过基线 ${TIMER_CALL_BASELINE}`, () => {
    expect(scan.timerCalls.length).toBeLessThanOrEqual(TIMER_CALL_BASELINE)
  })

  it('受控适配层之外不存在 @tauri-apps/* 静态/动态导入与再导出', () => {
    const outside = scan.tauriImports.filter(
      (site) => !CONTROLLED_TAURI_FILES.has(site.file),
    )
    expect(outside).toEqual([])
  })
})
