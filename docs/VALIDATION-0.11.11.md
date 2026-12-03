# FINDU 0.11.11 验证记录

| 检查 | 结果 |
| --- | --- |
| `pnpm verify` | 类型、ESLint（0 问题）、Prettier 格式检查与 163 项前端单测全部通过（26 个测试文件） |
| Rust 后端测试 (`cargo test --bin findyou`) | 152 项通过，0 失败，7 项按实网/长跑配置跳过 |
| 无 WebGL 2D 地球兜底实测 | 无头浏览器强制禁用 WebGL 下验证 2D 正射地球（陆地、海岸线、经纬网、晨昏线、测站聚合）渲染正常 |
| 双平台桌面包 | Windows x64 `.zip` 与 Linux x64 `.tar.gz` 均通过 `package-check.mjs` 校验 |

本版仅改动 `DayNightGlobe.tsx` 及版本元数据，未影响其他业务模块与引擎。
