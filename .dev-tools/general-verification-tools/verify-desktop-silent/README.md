> 归属：[长期验证原子](../README.md)

# verify-desktop-silent：完整静默实机档桌面验收

在 `eucli-inst` 临时租约内组装独立桌面副本，以 `--fw-launched --fw-action hide` 静默启动真实
Tauri 客户端与 WebView2 远程调试端口，完成 Win32 隐藏窗口、真机 CDP、运行时与隔离断言。
纯 Node ESM、零第三方依赖。

## 调用方式

```powershell
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs --build-if-missing
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs --app-dir <dir>
```

- 未传 `--app-dir` 时按顺序探测 `dist-app/v5-windows/package` 与
  `dist-app/v5-windows-dev/package`；两者都不存在且传入 `--build-if-missing` 时执行
  `pnpm run build:app:dev`；
- 外层通过 `eucli-inst run --manifest launch/eucli-inst-desktop.toml` 托管运行，内层以
  `--inner` 在租约证据目录内执行；
- `--inner` 为内部模式，由外层自动调用，无需手工执行。

## 前提应用包

应用目录需包含 `ai-once.exe`、`ai-once-backend.exe` 与 `assets/`。启动前会把整个目录复制到
租约 `temp/app`，写入隔离 `launch.local.json` 后再拉起，源应用目录不会被改写。

## 验收项

1. `http://127.0.0.1:<cdpPort>/json/version` 与 `/json/list` 出现应用页面目标
   （`http://tauri.localhost` 或 `http://127.0.0.1`）；
2. Win32 静默隐藏窗口：通过 `user32.dll` 的 `EnumWindows` / `IsWindowVisible` /
   `GetClassName` 核验可见应用窗口数为 0（排除 `Tao Thread Event Target`、`IME`、
   `MSCTFIME UI` 基础设施窗口），`Tauri Window` 不可见，`MainWindowHandle` 为 0 或仅指向
   基础设施窗口；
3. 真机运行时：`__TAURI_INTERNALS__` 为对象，主界面 `新建空间` 可用且无启动失败横幅；
4. 隔离：`msedgewebview2.exe` 的 `--user-data-dir` 指向本次租约 `EUCLI_INST_DATA_DIR`；
5. 控制台错误与页面未捕获异常均为 0；尝试留存 `desktop-silent.png`（隐藏态受平台限制时
   记录原因，不掩盖其他检查），并写出 `verify-desktop-silent.report.json`。

CDP 接入优先 `playwright-cli attach --cdp`，失败时自动回退 `chrome-devtools`；`finally`
必执行 `detach` 或 `stop`。

## 外层硬核验

- `eucli-inst` 退出码为 0、输出包含 `protect: clean` 与内层报告标记；
- Windows `Win32_Process` 查询确认路径位于 `<leaseTempDir>\app\` 或命令行包含
  `<leaseDataDir>` 的残留进程数为 0；
- TCP 探针确认 `127.0.0.1:<cdpPort>` 已关闭不可建连。
