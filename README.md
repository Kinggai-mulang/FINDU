<div align="center">

<img src="resources/mark.png" width="84" alt="FINDU" />

# FINDU（寻度）

**于毫厘之间，寻定位之度 · 让每次定位，有据可循**

**面向 PPP · PPP-AR · PPP-RTK · RTK 的新一代跨平台、支持实时精密定位的算法调试器**

[![Release](https://img.shields.io/github/v/release/Kinggai-mulang/FINDU?color=4ea1ff&label=Release)](https://github.com/Kinggai-mulang/FINDU/releases/latest)
![Platform](https://img.shields.io/badge/Platform-Windows%20x64%20%7C%20Linux%20x64-38d9a9)
![Engine](https://img.shields.io/badge/Engine-IPSPOS%20BetaV0.636-f6a64d)
![Stack](https://img.shields.io/badge/Stack-Tauri%202%20%C2%B7%20React%2019%20%C2%B7%20Rust-8496b2)

[下载发布包](#下载与运行) · [历元级实验台](#历元级诊断与干预实验台gnss-debugger) · [实时多路与监控](#实时多路汇聚与-1-hz-监控) · [后处理与动态真值](#后处理动态真值与分析对比) · [产品核查与下载](#数据下载与产品核查) · [从源码构建](#从源码构建)

</div>

**FINDU**：将**实时多路收流与集群运维、产品自动配齐与批下载、多任务后处理与动态真值评估、产品源头核查、以及历元级滤波调试实验台** 放进同一个桌面工作台里，用软件工程里 **IDE** 的思路做 GNSS 定位工具。

- **定位模式与系统**：支持 **GPS / BDS / Galileo / QZSS** 多频联合解算，覆盖 **SPP、PPP、PPP-AR、PPP-RTK、RTK**。
- **增强服务支持**：适配 **IGS/RTCM3 SSR**、**Galileo HAS**、**BDS-3 PPP-B2b**、**QZSS CLAS** 与 **区域大气（RTCM 4073）**。
- **开箱即用**：基于 Tauri 2 + React 19 + Rust 构建，内置独立 **IPSPOS / IPSClient** 引擎（当前 **BetaV0.636**）及精简 Python 产品运行时，解压即用，不要求本机安装 Python、MATLAB 或 Docker。

<p align="center">
  <img src="docs/assets/01-globe-overview.png" alt="FINDU 全球多站实时态势与 3D 昼夜地球" width="100%" />
</p>

> 当前版本 **v1.0.8**（Windows x64 / Linux x64 同步发布），内置双平台同源引擎 **IPSPOS BetaV0.636**。本仓库包含 FINDU 前后端源码与双平台引擎二进制及校验清单，**不包含 IPSPOS 算法源码**。

---

## 历元级诊断与干预实验台（GNSS Debugger）

实验台把引擎内部的探针数据、滤波状态快照与运行时控制钩子做成了一套交互式调试流——**不改一行引擎源码、不重新编译**，即可对任意异常历元做因果定位与反事实实验：

<p align="center">
  <img src="docs/assets/06-laborator.png" alt="FINDU 历元级诊断与干预实验台：分支对比、快照锚点、规则轨与卫星残差矩阵" width="100%" />
</p>

1. **历元内部透视（探针视图）**
   - 宏观误差曲线与**卫星/频点异常矩阵**（支持按异常度排序，框选与拖动游标时行序锁定不跳动）、**天空图**、**单星微剖面**联动，直接锁定头号异常源。
   - 拆解单个历元的完整计算链路：观测准入、仰角/SNR、码与相位验前/验后残差、周跳、降权与质控剔除标记、参考星、浮点状态、区域大气 STEC/ZWD 约束，以及模糊度固定 **AR 门控管线**（`PDOP → LAMBDA/Ratio → PosDif → 确认`）的具体失败环节。
2. **快照断点（Snapshot Anchor）**
   - 在异常窗口之前的任意历元打下滤波状态快照，后续所有分支验证直接从断点起跑，不必每次重算整段观测。
3. **5 大类 14 种原子干预（时间窗规则轨）**
   - 直接在卫星矩阵和时间轴上框选卫星、频点与历元窗口，组合下发区间规则或单发脉冲：
     - **观测准入与 AR 控制**：屏蔽码/相/卫星（`mask_obs`）、仅踢出 AR 保留浮点（`ar_excl`）、否决固定退回浮点（`ar_veto`）。
     - **连续性脉冲**：单星/单频断弧重置模糊度（`reset_amb`）、清除误报周跳保弧（`clear_slip`）、重置斜电离层（`reset_ion`）、重置湿延迟（`reset_zwd`）。
     - **随机模型调节**：伪距方差调权（`r_code`）、位置/湿延迟/电离层过程噪声调权（`q_scale`）、协方差保相关退化（`p_fade`）。
     - **参考星策略**：禁止指定卫星、频点或系统担任参考星（`forbid_base`）。
     - **区域大气约束（PPP-RTK）**：屏蔽外部 STEC/对流层约束（`mask_atmo`）、外部电离层/对流层虚拟观测调权（`r_ion` / `r_trop`）。
4. **多分支对照、参数扫参与实验复现**
   - 同一断点下派生多条干预分支或做批量扫参，叠图对比基线与分支的定位误差（可接入动态参考真值）、固定率增益、Ratio 与模糊度变化、引擎侧规则实际命中回执，并一键生成可复现的实验报告。

---

## 实时多路汇聚与 1 Hz 监控

### 流与站点（Stream Hub）
- **收算分离、单流扇出**：同一条观测流、SSR 轨钟流、星历流或大气流外部仅建 **1 条** TCP 连接，本地扇出给多个解算实例；支持多账号池同源负载均衡，凭据经 Windows DPAPI 加密存储，不写明文配置或日志。
- **分组编排与无损运维**：支持 NTRIP v1/v2 源表筛选、8 秒实测报文探针与无源表自建站接入；批量启动先初始化测站再并发拉流，运行中支持单站热改配置与滤波重置，不影响同组其余测站。
- **多天热录制与并行归档**：按 UTC 日期与类别（`OBS / SSR / ATMO / EPH`）分日录制，支持多线程并行 gzip 历史压缩及多天 `SOL_*.log` 一键合并送入后处理分析。

<p align="center">
  <img src="docs/assets/04-group-orchestrator.png" alt="FINDU 测站分组编排与多方案对比" width="100%" />
</p>

### 实时监控（Monitor）
- 支持无缝监控 Stream Hub 集群测站，也支持拖入独立 `.opt` 启动单站实时解算、文件回放或纯流录制。
- 1 Hz 增量 Delta 同步（3600 历元全细节不抽稀），支持 `E / N / U` 独立分图与叠加切换（`Alt+1/2/3/0`）、同组测站快切（`Alt+←/→`）、解状态独立筛选、以及最多 **6 路实时方案**同屏对比。
- 提供实时天空图、分星座频点统计、按解算与固定状态着色的逐星载噪比（CN0）与流级产品延迟/覆盖检查。

<p align="center">
  <img src="docs/assets/05-realtime-enu-monitor.png" alt="FINDU 实时监控 ENU 位置变化曲线" width="100%" />
</p>

<p align="center">
  <img src="docs/assets/08-RealTime-SNR-Skypolt.png" alt="FINDU 实时卫星天空图与按解算状态着色的载噪比" width="100%" />
</p>

---

## 后处理、动态真值与分析对比

### 后处理（Processing）
- 最多 **32 路并行**解算队列，提供观测质量 / 动力学 / 域 / 环境四维场景档位与多 OPT 核心开关一键同步。
- **静态与动态参考真值**：
  - 静态：支持 `GNSS_RefPoss`（支持经纬高 BLH 一键换算 ECEF XYZ）、SINEX（`.snx`）与内置 IGS 站表自动匹配。
  - 动态：支持直接拖入组合导航 **`HW_TRJ`（`.ref`）**、**RTKLIB `.pos`**、**NMEA GGA**、**IPSPOS Log** 及自定义列格式，支持异频门控三次 Hermite 插值与 ±18 s 闰秒探测。
- **批量精度汇总**：自动按已绑定的动态真值或静态参考逐历元计算 E/N/U/水平/三维 RMS、固定率、首固时间（TTFF）与覆盖率，支持 CSV 导出与勾选直达分析对比。

### 分析对比（Analysis）
- 拖入 `Log=5` 日志或结果目录即可载入，支持单结果深挖与最多 **6 份方案**叠图及同历元基线向量差对比。
- 采用二进制列式传输与时间片解码，47 小时 1 Hz 日志（十余万历元）数秒载入不卡顿；绘图支持自动保极值抽稀与全历元切换，统计、事件和导出始终使用全部历元。
- ENU 曲线支持按解状态纯净筛选（隐藏浮点/码解后不残留过渡跳刺）；动态真值模式下，时序图展示厘米级动态真值误差，切至「EN 轨迹」自动由原始 ECEF 坐标还原真实平面行车轨迹。

---

## 数据下载与产品核查

### 数据与下载（Data & Products）
- **观测识别与自动配齐**：拖入 RINEX / RTCM3 / 接收机二进制流，按内容识别时段、测站、星座与频点，自动配齐精密轨道、钟差、OSB、广播星历与天线并生成 `.opt`。
- **大跨度批量下载**：支持按日期区间下载 SP3 / CLK / OSB / BRDC / ERP（单次最长 366 天）及批量 IGS 观测文件；内置多源镜像探测、FTP/FTPS 持久连接复用与两阶段断点补漏，明确区分「成功 / 源端无数据 / 源端无效 / 网络波动」。

### 产品对比（Products）
- **轨道与钟差**：支持 1–8 份产品相对参考产品的径向 / 切向 / 法向 / 3D RMS、钟差 STD、SISRE、覆盖率与钟差阶跃评估；支持按系统与北斗 `GEO / IGSO / MEO` 筛选、单星 ANTEX PCO 径向常量识别、异常星一键剔除与论文级白底 PNG 导出。

<p align="center">
  <img src="docs/assets/07-productCompare-OC.png" alt="FINDU 多产品轨道钟差 SISRE 分星对比" width="100%" />
</p>

- **码 / 相位偏差（OSB）与实时流转换**：支持 Bias-SINEX 对比及实时 SSR / HAS / B2b 流转 SP3 / CLK / BIA 评估；覆盖 GPS / Galileo / BDS 多频段宽巷（WL）小数周直方图、联合钟差与轨道补偿的物理窄巷（NL）、码偏差（OSB）与码间差（DCB）。

<p align="center">
  <img src="docs/assets/07-productCompare-WL.png" alt="FINDU 多频段宽巷小数周残差分布直方图" width="100%" />
</p>

---

## 本地 MCP 接口

FINDU 可选开启本机回环（`127.0.0.1`）MCP 服务（默认关闭，不监听外部网络），供外部脚本或 AI 工具调用：
- 批量查询/编排 Stream Hub 测站分组与源表探针；
- 按公历日期 / DOY / GPS 周组合下发多天观测与精密产品下载；
- 预览与评估动态参考真值并输出 ENU RMS 与 Top-N 异常历元。

---

## 下载与运行

前往 **[Releases 页面](https://github.com/Kinggai-mulang/FINDU/releases/latest)** 下载对应平台的便携压缩包：

- **Windows x64**：`FINDU-1.0.8-windows-x64.zip`
- **Linux x64**：`FINDU-1.0.8-linux-x64.tar.gz`

完整解压到可写目录（保持 `engine`、`product-tools`、`product-runtime` 与主程序同级）：

- **Windows**：双击 `FINDU.exe`（需系统已安装 Microsoft Edge WebView2 Runtime 与 VC++ 2015–2022 x64 运行库）。
- **Linux**（x86_64，glibc 2.35+，Ubuntu 22.04 及兼容环境）：

```bash
sudo apt-get update
sudo apt-get install -y libwebkit2gtk-4.1-0 libgtk-3-0 libayatana-appindicator3-1 librsvg2-2 xdg-utils curl gzip
tar -xzf FINDU-1.0.8-linux-x64.tar.gz
cd FINDU-1.0.8-linux-x64 && ./FINDU
```

> Linux 下请在原生文件系统解压以保留执行权限与软链接；无桌面环境也可直接调用包内 `engine/IPSPOS` 与 `engine/IPSClient`。

---

## 从源码构建

需要 Node 24（pnpm 11.25+）、Rust 与对应平台 C++ / WebView 工具链（Windows 为 MSVC，Linux 为 WebKitGTK 4.1 开发包）。

```bash
# Linux 依赖（Ubuntu 22.04+）
sudo apt-get install -y build-essential pkg-config curl wget ca-certificates \
  libwebkit2gtk-4.1-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf xdg-utils python3
```

```powershell
pnpm install --frozen-lockfile
pnpm verify
cargo test --manifest-path src-tauri/Cargo.toml --bin findyou

# 构建当前平台便携包（输出至 deliverables/）
pnpm desktop:package:native

# Windows + WSL2 同步构建双平台便携包
pnpm desktop:package
```

完整回归验证记录见 [docs/VALIDATION-1.0.8.md](docs/VALIDATION-1.0.8.md)。

---

## 说明、致谢与许可

- **仓库范围**：包含 FINDU 前端、Rust/Tauri 桌面层、产品工具脚本、测试套件以及双平台引擎二进制（`resources/engine/`）；不包含 IPSPOS 解算算法源码。
- **数据与凭据隔离**：`runtime/` 与 `deliverables/` 均不入库；发布包按严格白名单打包，不含本地账号、凭据、历史配置或观测数据。
- **开发**：本项目由维护者主导 GNSS 业务需求、算法演进与实测验真，前端界面、桌面工程及部分工具链在 **OpenAI Codex / ChatGPT** 与 **Google Antigravity / Gemini** 协助下迭代完成。
- **致谢**：本项目在架构思路、交互工作流与格式兼容上受益于 **RTKLIB、BNC、PRIDE PPP-AR、FAST** 等优秀 GNSS 开源项目，同时感谢 IGS、WHU 等机构提供的公开产品与镜像服务。
- **许可**：本仓库未对 FINDU 自有代码授予额外开源许可；第三方组件遵循各自许可证，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- **注意**：首次打开由于页面初始化渲染，部分机型可能需要等待数秒。
