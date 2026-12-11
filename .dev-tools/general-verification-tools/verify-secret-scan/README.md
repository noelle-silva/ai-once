> 归属：[长期验证原子](../README.md)

# verify-secret-scan：静态密钥扫描原子

以仓根 `.gitleaks.toml`（继承 gitleaks 默认规则集，仅排除非源码目录与编译二进制）驱动
`gitleaks` 扫描工作区、暂存区与全部提交历史。测试目录与 `*_test.*` 不参与排除。

## 调用方式

```powershell
node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs
```

参数：

| 参数 | 说明 |
| --- | --- |
| `--root <dir>` | 仓库根目录；缺省从脚本上溯 3 级，并校验同时存在 `fw-app.json` 与 `.gitleaks.toml` |
| `--gitleaks-bin <path>` | 指定 gitleaks 可执行文件，优先级最高 |
| `--mode <all\|dir\|staged\|git>` | 扫描模式，默认 `all` |
| `-h` / `--help` | 显示帮助 |

`gitleaks` 定位优先级：`--gitleaks-bin` > `GITLEAKS_BIN` 环境变量 > `PATH`。
三者均缺失时脚本会给出中文指引并非零退出。

## 扫描模式

- `dir`：`gitleaks dir`，扫描工作区文件；
- `staged`：`gitleaks git --staged`，扫描暂存区改动；
- `git`：`gitleaks git --log-opts=--all`，扫描全部提交历史；
- `all`：依次执行以上三项，任一步失败立即非零退出。

每条命令强制携带 `--config <root>/.gitleaks.toml`、`--no-banner`、`--redact`。

## 单元测试

```powershell
node --test ".dev-tools/general-verification-tools/verify-secret-scan/**/*.test.mjs"
```

除参数解析、可执行文件定位、命令构造与仓根校验外，测试会用真实 `gitleaks` 对
`os.tmpdir()` 中的合成陷阱凭据执行 `dir --redact` 扫描，断言非零退出且输出不含凭据明文。
