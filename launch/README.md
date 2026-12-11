> 归属：[仓库总入口](../README.md)

# launch：启动配置

让同一个 App 在一台机器上同时跑多份、互不干扰。

## 文件

- `launch.example.json`：示例，进 git。花括号里的是占位，开分支时由 eucli-cf 替换成这个分支的值。
- `launch.local.json`：真正生效的那份，不进 git。开分支时自动生成；手工使用时把示例复制过来，把占位换成实际的值。
- `eucli-inst.toml`：轻量快检档的 `eucli-inst` 隔离托管清单（Go 侧车 + Vite 开发服务器）。
- `eucli-inst-desktop.toml`：完整静默实机档的 `eucli-inst` 隔离托管清单（隔离桌面副本 + WebView2 CDP）。

## 隔离托管清单

两份清单都由 `eucli-inst` 在临时租约内渲染并托管，端口、目录与实例名通过模板变量注入，
所有运行数据只落在租约目录，不写入源码仓。

| 清单 | 命名端口 | 隔离子目录 | 模板变量 |
| --- | --- | --- | --- |
| `eucli-inst.toml` | `web` | `data`、`temp`、`logs`、`evidence` | `backend_exe`：最新 `ai-once-backend.exe` 路径 |
| `eucli-inst-desktop.toml` | `cdp` | `data`、`temp`、`logs`、`user_data`、`evidence` | `app_dir`：包含 `ai-once.exe` 的装配目录 |

模板变量由命令行注入，例如：

```powershell
eucli-inst run --manifest launch/eucli-inst.toml --var backend_exe=<path> -- node <script> --inner
eucli-inst run --manifest launch/eucli-inst-desktop.toml --var app_dir=<path> -- node <script> --inner
```

两份清单均声明 `[protect] paths = ["data"]` 与 `git_clean = true`，执行托管验收前需先把工作树
改动提交干净。离线校验：

```powershell
eucli-inst validate --manifest launch/eucli-inst.toml
eucli-inst validate --manifest launch/eucli-inst-desktop.toml
```

对应的自动化验收原子见
[verify-ui-light](../.dev-tools/general-verification-tools/verify-ui-light/README.md) 与
[verify-desktop-silent](../.dev-tools/general-verification-tools/verify-desktop-silent/README.md)。

## 配置项

| 项 | 作用 | 不写时 |
|---|---|---|
| `instance` | 实例名，追加到程序标识后，单实例锁按它区分 | 用默认标识 |
| `dataDir` | 实例根目录（绝对路径），其下放 `data`（应用数据）与 `webview2`（内嵌浏览器内核数据） | 程序本体旁边 |
| `devServerPort` | 开发时前端开发服务器的端口 | 1436 |

三项都可省略；整个文件不存在时，App 按默认方式启动。

## 生效路径

- `pnpm run build:resources`（开发启动与开发构建都会执行）把 `launch.local.json` 复制到开发程序本体旁边；本地没有这份文件时，同时清掉本体旁边残留的旧副本。
- App 启动时只读本体旁边的这一份，与从哪里启动无关。
- `pnpm run dev`（vite 配置）与 `pnpm run tauri:dev` 都按 `devServerPort` 对齐前端开发服务器端口。
- 正式发版包从不包含这份文件。

<!-- edm-dep: launch/launch.example.json @ f28d0763198c -->
