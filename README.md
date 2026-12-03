<div align="center">

<img src="resources/mark.png" width="96" alt="FINDU" />

# FINDU（寻度）

**于毫厘之间，寻定位之度 · 让每次定位，有据可循**

**面向 PPP · PPP-AR · PPP-RTK · RTK 的新一代 Windows / Linux 跨平台 GNSS 精密定位工作台**

[![Release](https://img.shields.io/github/v/release/Kinggai-mulang/FINDU?color=4ea1ff&label=Latest%20Release)](https://github.com/Kinggai-mulang/FINDU/releases/latest)
![Platform](https://img.shields.io/badge/Platform-Windows%20x64%20%7C%20Linux%20x64-38d9a9)
![Engine](https://img.shields.io/badge/Engine-IPSPOS%20BetaV0.628-f6a64d)
![Stack](https://img.shields.io/badge/Stack-Tauri%202%20%C2%B7%20React%2019%20%C2%B7%20Rust-8496b2)

[立即下载 (Windows / Linux)](https://github.com/Kinggai-mulang/FINDU/releases/latest) · [界面预览](#界面预览) · [六大工作区](#六大工作区详解) · [双平台构建](#从源码构建双平台版本)

</div>

<p align="center">
  <img src="docs/assets/01-globe-overview.png" alt="FINDU 3D 昼夜地球与全球集群实时态势总览" width="100%" />
</p>

**FINDU（寻度）** 是一款桌面级全功能 GNSS 精密定位与评估工作台——取意“众里寻他千百度”与“于毫厘之间，寻定位之度”，将 **多源实时流接入、3D 全球态势监控、多站集群解算、自动精密产品配齐、批量后处理、产品核查与百万历元可视化深度诊断** 融为一体。

- **全频多系统解算**：全面支持 **GPS · BDS (BD2/BD3) · Galileo · GLONASS · QZSS**，覆盖 **SPP、PPP、PPP-AR、PPP-RTK、RTK** 全模式。
- **多源高精度增强服务**：原生适配 **IGS / WHU / 商业 RTCM3 SSR**、**Galileo HAS**、**北斗三号 PPP-B2b**、**QZSS CLAS** 与 **区域大气格网（RTCM 4073）**。
- **开箱即用、零环境依赖**：内嵌独立高性能 **IPSPOS / IPSClient** 引擎与精简 Python 产品工具运行时，**无需另装 Python、MATLAB 或 Docker**。

> 当前版本 **v0.12.0**（Windows x64 / Linux x64 同步发布），内置同源引擎 **IPSPOS BetaV0.628**（含内置卫星/接收机天线表与多站因果大气历史缓存）。本仓库不包含 IPSPOS 解算算法源码，仅包含 FINDU 应用本体与引擎二进制及哈希清单（见 [引擎说明](docs/ENGINE-UPDATE.md)）。

---

## 界面预览

### 1. 3D 昼夜地球与区域态势聚焦

首页内置 WebGL **3D 实时晨昏线地球**，实时映射太阳直射点、昼夜分界与全球测站解算状态（固定解 / 浮点解 / 建连中 / 异常一目了然）。左侧实时展示账号并发配额、下行带宽、全网固定率以及 **程序自身内存 / CPU / 磁盘占用**；底部提供一键区域快切（全球 / 东亚 / 欧洲 / 大洋洲 / 美洲 / 极区）；悬停单站或共址聚合点可直接 **启停、改配置、进入实时监控**。

<p align="center">
  <img src="docs/assets/02-globe-europe.png" alt="FINDU 3D 地球欧洲 PPP-RTK 区域视图" width="100%" />
</p>

### 2. 1 Hz 实时监控与极简 ENU 交互

实时监控采用 1 Hz 增量流传输，支持 **竖排「三」字形 `E / N / U` 独立分图开关**（全亮为三分图，熄灭任意方向即可组合为双分图或单分图，全暗自动切入三色点线叠加图，支持 `Alt+1/2/3/0` 快捷键）、居中 **测站抬头条 HUD**（一眼同屏掌握测站、分组、解态、STD、卫星数、Ratio 与上一站/下一站快切 `Alt+←/→`），以及基于 RTCM 1005/1006 自动捕获与手动锁定的持久化 ENU 原点。

<p align="center">
  <img src="docs/assets/05-realtime-enu-monitor.png" alt="FINDU 实时监控与 ENU 位置变化曲线" width="100%" />
</p>

### 3. 主从分组编排与同站多方案实时对比

BNC 风格 **收算分离架构**：同一观测流、SSR 轨钟流、星历流或大气流外部仅建立 **1 条 TCP 连接**，本地高速扇出给任意数量的解算实例。右侧支持按站名/区域检索、单站就地配置热重载、一键 **复制对比方案**（同站不同算法或不同产品流并行解算对比），以及「全部开启 / 全部关闭」同步启停数据流弹窗。

<p align="center">
  <img src="docs/assets/04-group-orchestrator.png" alt="FINDU 测站分组编排与多方案对比" width="100%" />
</p>

### 4. 深空导览页

首次启动即可清晰掌握全频多系统能力、增强服务矩阵与六大功能工作区入口，支持一键直达任意模块或设为下次跳过。

<p align="center">
  <img src="docs/assets/00-intro-guide.png" alt="FINDU 深空工作台导览页" width="100%" />
</p>

---

## 核心特性一览

| 维度 | 能力亮点 |
|---|---|
| **实时流集群中枢** | 收算分离单次收流扇出；支持多账号池同源负载均衡与故障切换；Windows DPAPI 本机加密存储凭据，绝不明文落盘或写入日志 |
| **3D 昼夜地球** | WebGL 实时晨昏线与星空氛围；支持数百测站流畅渲染、区域一键飞跃、共址聚合展开与单站快捷启停/调参/监控 |
| **多天长跑与录制** | 支持流级不停流热录制（`YYYY-MM-DD/<OBS\|SSR\|ATMO\|EPH>/` 分日分类归档）、三级存储策略、gzip 压缩清理与多天 `SOL_*.log` 一键合并直达后处理分析 |
| **1 Hz 实时与对比** | 增量 Delta 同步（运行再久每秒开销恒定）；3600 历元全细节不抽稀；同页最多 6 路实时方案并排对比 |
| **百万历元级分析** | 二进制列式传输 + 时间片解码，两份 47 小时 1 Hz 日志（约 34 万历元）数秒载入不卡顿；绘图智能保极值抽稀，统计与导出永远全历元 |
| **轨道 / 钟差 / 偏差核查** | 一站式对比 SP3 轨道、RINEX 钟差与 Bias-SINEX 码相偏差；支持实时 SSR / HAS / B2b 流直接转 SP3 / CLK / BIA 评估 |

---

## 六大工作区详解

### 1. 流与站点（Stream Hub）
- **账号与容量池**：按 Caster 维护多账号并发上限与自动均衡；密码经本机 DPAPI 加密，导出方案与发布打包自动剥离所有凭据。
- **数据流接入池**：支持 NTRIP v1/v2 源表拉取、按星座/地区/格式筛选及 8 秒实测报文探针，也支持无源表多端口自建站批量接入。
- **测站分组编排**：主从布局集中管理多组数百测站；运行中支持单站无损热改配置与滤波重置，不影响同组其余测站连续解算。
- **归档与系统遥测**：首页实时展示 `FINDU + IPSClient` 本进程内存（MB/GB）、CPU 负载与原始流/解算日志磁盘占用，一键打开多天数据归档抽屉。

### 2. 实时监控（Monitor）
- **集群测站 + 独立 OPT 双模式**：既可无缝监控 Stream Hub 中的任意集群测站（支持同组 `Alt+←/→` 秒切并同步翻页），也支持拖入独立 `.opt` 开展实时解算、文件回放或仅录制原始流。
- **专业可视化诊断**：实时 ENU 定位与轨迹、流级产品健康度（轨/钟/码相 OSB/4073 区域电离层与对流层）、Ratio 与模糊度固定、大气耦合、卫星天空图与分频点载噪比。
- **多路实时对比**：勾选或一键拉起同站多方案，最多 6 路实时 ENU、解状态条与统计指标同屏对比。

### 3. 后处理（Processing）
- **最多 32 路并行**：独立进程队列调度，实时日志与进度可追踪，历史结果随时重载。
- **内置天线与批量真值**：引擎内置卫星与接收机天线表，支持多 OPT 核心参数一键同步及 SINEX / IGS 坐标真值自动匹配汇总。

### 4. 数据与下载（Data & Products）
- **内容驱动识别**：拖入 RINEX、RTCM3、Unicore 二进制或混合流即可自动解析观测时段、星座与信号，不靠文件名猜测。
- **自动产品配齐**：按实际观测时段检索本地缓存并补齐精密轨道、钟差、广播星历、OSB 与天线文件，独立队列处理 DCB，一键生成可直接解算的 OPT。

### 5. 分析对比（Analysis）
- 直接拖入 `Log=4` / `Log=5` 结果日志或会话目录，支持单结果深挖与最多 6 份方案叠加对比。
- 涵盖 **结果总览、ENU 位置、连续性、独立测速、后验残差、产品覆盖**，以及 PPP / RTK 专属诊断页（观测与质控、模糊度与固定、大气与状态耦合、RTK 共视与基站同步）。

### 6. 产品对比（Products）
- **轨道与钟差**：支持 1–8 份产品相对参考产品的径向/切向/法向/3D 误差、钟差 STD、SISRE 与覆盖率统计，自动识别异常星、钟差阶跃与参考点径向常量差异，支持按系统与 GEO / IGSO / MEO 筛选。
- **码 / 相位偏差（OSB）**：支持 Bias-SINEX 对比与实时 SSR / HAS / B2b 转 BIA 评估；自动识别码相偏差符号约定，提供宽巷/窄巷直方图、分信号 RMS、单星时序热力图与带钟差联合比较。

---

## 下载与运行

1. 打开 **[最新发布页 (v0.12.0)](https://github.com/Kinggai-mulang/FINDU/releases/latest)**，下载对应系统的便携压缩包：
   - Windows x64：`FINDU-0.12.0-windows-x64.zip`
   - Linux x64：`FINDU-0.12.0-linux-x64.tar.gz`
2. 完整解压到可写目录（请保留 `engine`、`product-tools`、`product-runtime` 等同级目录，不要单独拷走可执行文件）：
   - **Windows**：双击 `FINDU.exe`（需要系统已装 Microsoft Edge WebView2 Runtime 与 VC++ 2015–2022 x64 运行库）。
   - **Linux**（x86_64，glibc 2.35+，Ubuntu 22.04 及兼容环境）：

```bash
sudo apt-get update
sudo apt-get install -y libwebkit2gtk-4.1-0 libgtk-3-0 libayatana-appindicator3-1 librsvg2-2 xdg-utils curl gzip
tar -xzf FINDU-0.12.0-linux-x64.tar.gz
cd FINDU-0.12.0-linux-x64 && ./FINDU
```

> 建议在 Linux 原生文件系统中解压 Linux 包以保留执行权限与符号链接；无图形界面的 Linux 服务器也可直接调用包内 `engine/IPSPOS` 与 `engine/IPSClient`。

---

## 从源码构建双平台版本

Windows 维护机需安装 VS C++、Rust、Node 24 / pnpm 11.25；如需同步生成 Linux 包，额外准备 WSL2 Ubuntu 22.04+（默认发行版名 `FINDU-Build`，可通过 `$env:FINDU_LINUX_DISTRO` 指定）：

```bash
# 在 WSL2 Ubuntu 内安装原生依赖
sudo apt-get install -y build-essential pkg-config curl wget ca-certificates libwebkit2gtk-4.1-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf xdg-utils rsync python3
```

```powershell
pnpm install --frozen-lockfile
pnpm verify
cargo test --manifest-path src-tauri/Cargo.toml --bin findyou

# 同时生成 Windows x64 .zip 与 Linux x64 .tar.gz（输出至 deliverables/）
pnpm desktop:package

# 仅构建当前系统便携包
pnpm desktop:package:native
```

- 引擎更换与双平台清单校验规则见 [docs/ENGINE-UPDATE.md](docs/ENGINE-UPDATE.md)。
- 最新回归验证记录见 [docs/VALIDATION-0.12.0.md](docs/VALIDATION-0.12.0.md)。

---

## 仓库范围与安全说明

- **仓库范围**：包含 FINDU 前端、Rust/Tauri 桌面层、协议适配、测试套件与产品工具脚本；**不包含 IPSPOS 算法源码**，`resources/engine/` 仅存放双平台二进制与可核验清单。
- **数据与隐私隔离**：运行期目录 `runtime/` 与发布目录 `deliverables/` 均不纳入 Git；发布压缩包采用严格白名单打包，绝不包含本地账号池、凭据文件、历史配置或观测数据。
- **许可证**：仓库未指定 FINDU 自有代码的开源许可证，公开可读不代表授予额外许可；第三方组件沿用各自许可证，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
