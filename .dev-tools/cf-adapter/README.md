# cf-adapter（ai-once 契约 3 适配器）

基于 v5 Tauri 桌面应用统一契约 3 模板：提供依赖缓存隔离、正式产物构建与清理、隐藏式隔离实例启停与全量回归测试。

## 子命令

- `deps` / `build` / `start` / `health` / `stop` / `seed` / `test`：契约 3 的 7 条命令，stdout 输出 `{"status":"ok"}` 或 `{"status":"ok","data":...}` 回执。
- `package`：正式 Release 打包。由 `eucli-cf exec` 注入环境变量后调用，在**当前分支运行区**内完成 `npm run build:ui` 与 `cargo build --release`，装配 release 包、校验 Windows exe 元数据并在 `$EUCLI_CF_BUILD_DIR/release-out/` 生成原始 ZIP。
  - 与 `verify` 的快速档位（`fastVerify`）彻底隔离：使用独立的 `release-cargo-target` / `release-stage` / `release-out`，不设置任何 `CARGO_PROFILE_RELEASE_*` 降级变量，仅复用共享下载与编译缓存（`CARGO_HOME`、`npm_config_cache`、`GOMODCACHE`、`GOCACHE`、空间级 `sccache`、`rust-lld`）。
  - stdout 契约面向 `eucli-run`，**不包** `{ status: 'ok', data: ... }`，成功时只输出一行紧凑 JSON：
    `{"appId":"ai-once","version":"<x.y.z>","zipName":"<zip>","zipPath":"<绝对路径>","sha256":"<hex>","sizeBytes":123,"stageDir":"<绝对路径>"}`
  - 所有构建日志走 stderr；失败时写可读错误到 stderr 并以退出码 1 结束。

## run-ephemeral.mjs（临时分支隔离调度）

`eucli-run.json` 的 `package` / `package-cleanup` / `test` 动作入口，仅依赖 Node 内置模块，不写任何磁盘文件：

- `node .dev-tools/cf-adapter/run-ephemeral.mjs package`：调用 `eucli-cf branch new 000-ephemeral/pkg-<ts>-<pid>` 开出临时分支，在临时分支内执行 `eucli-cf exec --branch <branch> -- node .dev-tools/cf-adapter/index.mjs package`，成功时**保留**临时分支并输出带 `branch` 字段的单行 JSON（`zipPath` 留在该临时分支自己的运行区内）；失败时立即退役临时分支并返回退出码 1。
- `node .dev-tools/cf-adapter/run-ephemeral.mjs package-cleanup [branch]`：发布收尾。传入 `branch` 时校验其以 `000-ephemeral/pkg-` 开头后退役；不传时扫描 `eucli-cf status` 中所有 `000-ephemeral/pkg-` 前缀分支逐一退役。输出 `{"status":"ok","retired":[...]}`。
- `node .dev-tools/cf-adapter/run-ephemeral.mjs test`：在 `000-ephemeral/test-<ts>-<pid>` 临时分支内执行 `npm run test`，无论成败在 `finally` 中退役该分支，并按测试退出码退出。

典型发布生命周期：`eucli-run run ai-once package` → 发布工具封装并上传 `zipPath` → `eucli-run run ai-once package-cleanup -- <branch>` 销毁临时分支、工作树与运行区。
