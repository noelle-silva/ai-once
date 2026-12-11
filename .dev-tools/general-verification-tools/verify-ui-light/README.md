> 归属：[长期验证原子](../README.md)

# verify-ui-light：轻量快检档界面自动化验收

在 `eucli-inst` 临时租约内拉起最新 Go 侧车与 Vite 开发服务器，用无头 `playwright-cli`
驱动真实页面完成核心交互与持久化回环。纯 Node ESM、零第三方依赖。

## 调用方式

```powershell
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs --backend-exe <path>
```

- 未传 `--backend-exe` 时，外层在 `os.tmpdir()` 现场执行
  `go -C backend-go build` 编译最新 `ai-once-backend.exe`，并在 `finally` 清理临时目录；
- 外层通过 `eucli-inst run --manifest launch/eucli-inst.toml` 托管运行，内层以 `--inner`
  在 `EUCLI_INST_EVIDENCE_DIR` 内执行；
- `--inner` 为内部模式，由外层自动调用，无需手工执行。

## 验收项

1. `GET /__ai_once_dev_endpoint` 返回 200、`Cache-Control: no-store`，`url` 为本机
   `ws://127.0.0.1:`，`token` 非空，`dataDir` 与 `EUCLI_INST_DATA_DIR` 同址；
2. 无头浏览器以视口 `1280×800` 打开真实页面，主界面就绪（`新建空间` 可用，未停留在
   启动失败报错态）；
3. 点击 `新建空间`、填写 `烟测空间-01` 并提交，断言空间名称渲染在空间列表；
4. 刷新页面后空间仍存在，证明 `ai-once-backend.exe` 已把数据持久化到租约数据目录；
5. 控制台错误与页面未捕获异常均为 0，截图 `ui-light-verified.png` 大于 1KB，并写出
   `verify-ui-light.report.json`。

所有等待都基于带上限的条件轮询，不使用盲目等待；失败时输出最后一次观测状态。

## 隔离与回收

- 外层结束校验 `eucli-inst` 退出码、`protect: clean`、`eucli-inst ls --json` 中本次租约
  已回收，以及证据目录内的截图与报告；
- 内层 `finally` 必执行 `playwright-cli -s=<session> close` 回收无头浏览器；
- 侧车编译产物落在 `os.tmpdir()` 并在 `finally` 删除，源码仓不产生构建残留。
