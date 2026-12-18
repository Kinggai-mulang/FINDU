# FINDU（寻度）1.0.8 验证记录

| 检查 | 结果 |
| --- | --- |
| 内置引擎与清单校验 | Windows x64 与 Linux x64 双平台同源引擎均更新至 `IPSPOS BetaV0.636`（提交 `23e605a206e33047d2614d75d7e655ab7b56788f` + `CRTKPoint.c` 补全 `<limits.h>`，`buildId: 23e605a206e3-source-47d346f11a21d2eb`，`Log=5 / StatusLog=1`，7 项能力完整），双端哈希与平台头校验通过 |
| `pnpm verify` | TypeScript 类型检查（0 错误）、ESLint（0 问题）、Prettier 格式检查与 Vitest 前端单测（29 文件 / 192 用例）全部通过 |
| `cargo test --bin findyou` | Rust 全部单测（187 用例，含基于 `BetaV0.636` 实跑的 `IPSClient.exe` StreamPool/SolverPool 隔离测试、`IPSPOS.exe` 实验台锚点/分支/扫参/SSR 回放测试及 `HW_TRJ` 自动杆臂归算测试）零失败通过 |
| `engine-check` 实跑 `BetaV0.636` 校验 | 并行实跑 `T01_PPPAR_FIN-WUM_STA.opt`（PPP-AR，`2880` 历元，`10.28 s`，`exitCode=0`）与 `T08_PPPRTK-IT_CLAS_KIN.opt`（PPP-RTK CLAS，`471` 历元，`2.07 s`，`exitCode=0`），`Log=4/5` 解析全通 |
| 双平台便携包构建与校验 | 通过 `pnpm desktop:package` 同步构建 `deliverables/FINDU-1.0.8-windows-x64.zip` 与 `deliverables/FINDU-1.0.8-linux-x64.tar.gz`，双端均通过 `package-check.mjs`、内置引擎 SHA-256/头校验、内置 Python 导入与归档完整性校验 |

本版完成 `IPSPOS BetaV0.636` 引擎升级适配，保持 `Log=4/5`、`StatusLog=1`、多路汇聚控制与实验台协议零破坏兼容。
