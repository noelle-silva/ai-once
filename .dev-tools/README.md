> 归属：[仓库总入口](../README.md)

# .dev-tools：开发工具与分支适配器

本目录存放仓库级长期开发工具与分支适配器配置，与产品源码分离。

## 现有内容

- `adapter.toml`（契约 4）：供 `eucli-cf` 在开分支时读取，按模板 `launch/launch.example.json` 渲染生成当前分支专用的 `launch/launch.local.json`（不进 Git）。配置项语义见 [launch/README.md](../launch/README.md)。
- `eucli-testdata/`：纯 Node ESM 零第三方依赖的测试数据生成器，产出全新空数据、多空间演示、历史压力、定向注入与旧版迁移样本；预设、主题与安全守则见 [eucli-testdata/README.md](eucli-testdata/README.md)。
- `general-verification-tools/`：长期验证原子（统一静态检查、静态密钥扫描、界面验收、静默实机与测试数据端到端验收）；原子清单、Rust 零污染保护策略与 `eucli-run` 自由叠层封装见 [general-verification-tools/README.md](general-verification-tools/README.md)。

<!-- edm-dep: .dev-tools/adapter.toml @ f28d0763198c -->
