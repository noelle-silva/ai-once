> 归属：[开发工具](../../README.md)

# verify-testdata：测试数据生成器端到端验收原子

通过真实 `eucli-inst` 隔离实例闭环验收 `.dev-tools/eucli-testdata/` 的产物。纯 Node ESM、零第三方依赖；侧车现场编译到系统临时目录，所有租约与临时目录在 `finally` 中可靠回收，源码工作区零污染。

## 用法

```powershell
node .dev-tools/general-verification-tools/verify-testdata/run.mjs
```

退出码：`0` 全部检查通过；`1` 任一检查失败。执行前要求工作树干净（`eucli-inst` 清单声明 `git_clean = true`），且已执行 `pnpm install`（开发桥接需要 Vite）。

## 场景 A：托管租约全链路验收

1. 现场编译最新 `backend-go` 侧车到 `os.tmpdir()`；
2. 通过 `eucli-inst lease acquire` 申请命名租约；
3. 向 `dirs.data` 灌入 `--preset showcase`，再以 `--append --topics custom-inject` 追加定向标记；
4. 通过 `eucli-inst up` 拉起真实轻量托管实例（真实 `ai-once-backend.exe` + Vite 开发桥接）；
5. 读取 `/__ai_once_dev_endpoint`，经真实 WebSocket RPC 核验：
   - `aiOnce.health`：`ok`、`dataVersion` 与 `dataDir`；
   - `aiOnce.data.get`：返回值与生成器落盘的 `data.json` 完全一致；
   - `aiOnce.history.list`：返回值与生成器落盘的 `history.json` 完全一致；
   - `aiOnce.history.entry`：逐条回读全部历史记录，图片 `dataUrl` 解码后与磁盘字节一致且 PNG 文件头合法；
6. 校验 `history-images/` 下全部 PNG 附件文件头；
7. 断言 `eucli-inst down` 的 `protectReport.clean === true`，释放租约后 `eucli-inst ls --json` 不再包含该租约。

## 场景 B：冻结异常反证、旧版迁移与安全回收

1. 生成 `--topics corrupt-and-legacy` 冻结样本；
2. `corrupt-data` 副本：真实侧车启动期显式失败，`stderr` 指向 JSON 解析失败，且损坏的 `data.json` 字节未被静默覆盖；
3. `corrupt-history` 副本：真实侧车启动期显式失败，截断的 `history.json` 字节未被静默覆盖；
4. `legacy-settings` 副本：真实侧车 `migrateOrDefault()` 迁移成功，产出 `data.json`、`_migrations.json`、`_meta.json` 与 `history.json`，供应商、模型、系统提示词与迁移来源可核验；原冻结目录保持仅含 `settings.json`；
5. `eucli-testdata clean --json` 安全回收生成目录，并反证普通目录被拒绝且文件完好。

## 单元测试

```powershell
node --test ".dev-tools/general-verification-tools/verify-testdata/**/*.test.mjs"
```

覆盖 `run.mjs` 导出的输出解析与载荷断言纯函数：健康载荷、数据文档严格回读、历史文档严格回读、历史条目水合图片、PNG 文件头与历史图片目录校验。
