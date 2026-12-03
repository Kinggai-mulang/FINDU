# FINDU 0.11.9 验证记录

| 检查 | 结果 |
| --- | --- |
| `pnpm verify` | 类型、ESLint（0 问题）、Prettier 格式检查与 163 项前端单测全部通过（26 个测试文件） |
| Rust 后端测试 (`cargo test --bin findyou`) | 152 项通过，0 失败，7 项按实网/长跑配置跳过 |
| 引擎包测试 (`tests/engine-bundle.py`) | 5 项通过，Windows / Linux 同源引擎配对校验通过（`BetaV0.628`） |
| 双平台桌面包 (`pnpm desktop:package`) | Windows x64 `.zip` 与 Linux x64 `.tar.gz` 均通过 `package-check.mjs` 校验 |

本版涵盖流级 4073 电离层/对流层统计、8 槽因果大气历史缓存、解算侧 `IonSup` 上报及「关闭全部测站」同步停流弹窗。
