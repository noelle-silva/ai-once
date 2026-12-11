> 归属：[长期验证原子](../README.md)

# verify-static-lint：统一静态检查原子

按固定顺序执行四类确定性静态检查，任一步失败立即非零退出：

1. TypeScript 类型检查：`pnpm run typecheck`（`tsc --noEmit -p tsconfig.json`）；
2. TypeScript / React 广义 Lint：`pnpm run lint`（`eslint .`）；
3. Go 本地侧车广义 Lint（`backend-go/`）：`golangci-lint config verify` + `golangci-lint run`；
4. Rust 桌面外壳广义 Lint（`src-tauri/`）：`cargo clippy --all-targets -- -D warnings`。

## 调用方式

```powershell
node .dev-tools/general-verification-tools/verify-static-lint/run.mjs            # 四项静态检查
node .dev-tools/general-verification-tools/verify-static-lint/run.mjs --rust-test # Rust 测试
```

## Rust 零污染保护

Rust 检查在 `try / finally` 中执行以下保护，确保检查结束后工作树保持原状：

- 启动前快照 `src-tauri/gen/schemas/*.json` 原始字节；结束时恢复被改写或被删除的文件，
  并删除本次新生成的 schema 文件；
- 仅当 `dist/index.html` 或 `src-tauri/binaries/ai-once-backend-<hostTriple>.exe` 缺失时，
  创建最小临时占位；结束时删除自建占位与空目录，绝不触碰既有真实构建产物；
- 默认 `src-tauri/target` 路径超过 100 字符且外部未设置 `CARGO_TARGET_DIR` 时，
  自动改用 `os.tmpdir()` 下的 `ai-once-cargo-target`，避免多仓并发抢占同一 Cargo 锁。

`--rust-test` 模式复用同一套零污染保护执行 `cargo test --manifest-path src-tauri/Cargo.toml`。
