# FINDU 0.11.8 验证记录

| 检查 | 结果 |
| --- | --- |
| `pnpm verify` | 类型、ESLint（0 问题）、Prettier 格式检查与 163 项前端单测全部通过（26 个测试文件） |
| Rust 后端测试 (`cargo test --bin findyou`) | 151 项通过，0 失败，7 项按实网/长跑配置跳过 |
| 桌面包构建 (`pnpm desktop:package:native`) | Windows x64 便携包构建与打包通过 |

本版为纯界面改动（ENU 工具栏、测站抬头条、叠加图点线、地球单站弹窗按钮），未改动 Rust 与引擎。
