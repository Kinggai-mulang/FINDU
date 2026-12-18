//! Built-in FINDU v1.0.6 documentation exposed through MCP Resources and `findu_help`.

use serde_json::{json, Value};

pub struct GuideDoc {
    pub uri: &'static str,
    pub topic: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub content: &'static str,
}

pub const GUIDE_DOCS: &[GuideDoc] = &[
    GuideDoc {
        uri: "findu://guide/overview",
        topic: "overview",
        name: "FINDU 功能全景与核心架构",
        description: "FINDU GNSS 桌面工作台七大模块、IPSPOS 引擎解算模式、支持卫星系统与增强服务总览",
        content: r#"# FINDU GNSS 工作台功能全景（v1.0.6）

FINDU 是面向科研评估与工程化监测的新一代 GNSS 桌面工作台（Tauri + Rust + React），底层驱动高精度 IPSPOS / IPSClient 引擎，采用 Log=4 与 StatusLog=1 协议读取诊断与解算数据。

## 一、核心解算能力
- **定位模式**：SPP（标准单点定位）、PPP / PPP-AR（精密单点定位与模糊度固定）、PPP-RTK（区域大气增强快固）、RTK（实时动态相对定位）
- **卫星系统**：GPS (G)、BDS 北斗 BD2/BD3 (C)、Galileo (E)、GLONASS (R)、QZSS (J) 全频多系统联合平差
- **高精度增强服务**：IGS / WHU 实时 SSR、Galileo HAS、BDS-3 PPP-B2b、QZSS CLAS 及区域电离层/对流层大气增强

## 二、七大工作区模块
1. **流与站点（Stream Hub）**：BNC 风格收算分离实时中枢。支持多 NTRIP 账号同源负载均衡、单流多解算零拷贝扇出、多分组千站并发解算、原始流录制与 3D 实时昼夜地球。
2. **实时监控（Monitor）**：1 Hz ENU 定位曲线、实时天空图与卫星质控、模糊度 Ratio/固定率与残差诊断、同站多算法实时对比。
3. **后处理（Processing）**：大批量多站并发解算队列（最多 32 任务）、多 OPT 核心开关一键同步、SINEX/IGS 真值匹配与全网精度汇总。
4. **实验台（Surgical Lab）**：快照断点与原子干预微创调试台（持续演进中）。
5. **数据与下载（Data & Products）**：按观测文件自动配齐精密产品并生成 OPT；支持多天批量精密产品（SP3/CLK/BIA/NAV/ERP）与多天多站 IGS 观测（30s/01s）多源镜像竞速全速下载。
6. **分析对比（Analysis）**：百万历元秒级二进制载入、ENU 收敛与 RMS 精度评估、周跳与滤波重置事件标注、对比报告导出。
7. **产品对比（Products）**：SP3/CLK 精密轨钟 RAC 精度评估、OSB 码/相偏差一致性分析，以及 SSR/HAS/B2B 产品格式转换。

## 三、MCP 能力速览
通过本机 MCP 服务，大模型可直接协助完成：
- **流与站点批量配置**：探查 Caster 源表、管理 NTRIP 账号（密码走 DPAPI 加密且永不明文回传）、一键创建/更新多测站解算分组；
- **多天多类全速下载**：检索全球 IGS 测站、探测镜像速度、支持公历日期/年积日(DOY)/GPS周自动换算，一次组合下发多天观测+精密产品+广播星历并行下载；
- **动态轨迹参考真值评估**：直接调用 `reference_truth_preview` 与 `reference_truth_evaluate`（支持 `HW_TRJ` / `RTKLIB .pos` / `NMEA-0183` / `IPSPOS .log` / 自定义 CSV，自动识别采样率差异、门控三次 Hermite 插值与 ±18s 闰秒探测），一键输出 ENU 精度指标与 Top-N 最大误差异常历元；
- **功能问答与工作流指导**：随时检索模块用法、OPT 策略和 Log=4/5 诊断含义。
"#,
    },
    GuideDoc {
        uri: "findu://guide/reference-truth",
        topic: "reference-truth",
        name: "动态轨迹参考真值（HW_TRJ / POS / NMEA / Log / 自定义）与 MCP 评估",
        description: "车载/机载动态 GNSS 精度评估格式、异频对齐、门控 Hermite 插值与 MCP 工具调用说明",
        content: r#"# 动态轨迹参考真值评估指南

## 一、支持格式（忽略姿态角，仅解析位置/速度/质量/方差）
1. **HW_TRJ（`.ref`）**：Inertial Explorer 组合导航导出格式，读取 `Week/GPSTime`、`X/Y/Z-ECEF`、`VX/VY/VZ-ECEF`、`Q/AmbStatus`、`Cx11..33`，自动跳过末尾 `Errors/warnings` 告警行。
2. **RTKLIB `.pos`**：支持 `YYYY/MM/DD HH:MM:SS.SSS` 与 `Week SOW`，自动识别 BLH 与 ECEF、`Q=1` 固定解与 `sdn/sde/sdu`。
3. **NMEA-0183（`$..GGA`）**：自动叠加海拔高与大地水准面异常换算为椭球高，并按 `$..RMC/$..ZDA` 或兜底 UTC 日期完成 UTC→GPST 闰秒换算。
4. **IPSPOS / FINDU `SOL_*.log`**：直接以高精度参考解日志作为动态轨迹真值。
5. **自定义文本 / CSV**：通过 `customMapping` 指定分隔符、跳过行数、时间制、坐标列与可选速度/质量列。

## 二、采样率不匹配与门控策略
- 默认 `align.mode = "exact"`（容差默认 `0.01s`）：仅在精确容差内匹配真实真值历元，零插值失真，未匹配历元绝不补零污染 RMS。
- 可选 `align.mode = "interpolate"`：仅在 `dt <= maxGapSec`（默认 `1.0s`）且两端满足 `fixedOnly` / `maxSigma3dM` 时执行 **ECEF 三次 Hermite 插值**（含速度）或线性插值。
- 覆盖率过低时自动探测 ±18s 闰秒偏移并返回 `suspectedLeapSecOffset`。

## 三、通过 MCP 自动评估
1. 调用 `post_list_tasks` 获取最近完成的后处理 `SOL.log` 路径（或直接传入本地路径）。
2. 调用 `reference_truth_preview` 检查真值文件格式、采样率与质量分布。
3. 调用 `reference_truth_evaluate` 一次性输出 ENU / 水平 / 3D 的 RMS、P95、Max、覆盖率及 Top-N 最大误差异常历元。
"#,
    },
    GuideDoc {
        uri: "findu://guide/stream-hub",
        topic: "stream-hub",
        name: "流与站点（Stream Hub）配置与并发机制",
        description: "NTRIP 账号管理、收算分离单流扇出、测站流角色与分组批量配置指南",
        content: r#"# 流与站点（Stream Hub）详解

## 一、核心设计原则
1. **收算分离、单流扇出**：每个启用的上游 `(casterHost, casterPort, mountpoint)` 仅在 `IPSClient --engine` 内部建立 **1 条**外部 TCP 连接，多个分组或多个解算实例共享同一份原始流数据，零重复流量。
2. **多账号负载均衡**：同一个 Caster 域名+端口下可配置多个账号（`maxStreams` 限制每账号最大并发流数，可用 `poolTag` 隔离账号池），系统自动按配额分配并限速退避。
3. **凭据安全**：密码在 Windows 下使用 DPAPI 加密保存在 `stream-hub.secrets.bin`，绝不写入 `.opt`、明文配置、日志或 MCP 返回值。

## 二、流角色（Stream Roles / Kind）
- `OBS`：测站观测流（RTCM3 观测值，每个测站一个挂载点；若作为 RTK 基准站则用于 `baseObsStreamId`）
- `EPH`：广播星历流（如 `RTCM3EPH01` / `BCEP00BKG0`），配置在分组的 `defaultEphStreamId`
- `SSR`：实时精密轨道/钟差/SSR 改正数流（如 WHU `SSRA00WHU0`、IGS、HAS、B2B、CLAS），配置在分组的 `defaultProductStreamId`
- `BIAS`：独立的实时码/相偏差（OSB）改正流，配置在 `defaultBiasStreamId`
- `ATMO`：区域电离层/对流层大气增强流，配置在 `defaultAtmoStreamId`

## 三、通过 MCP 批量配置测站分组的标准步骤
1. 调用 `hub_list_state` 查看已有账号、流和分组。
2. 如需新增或更新 NTRIP 账号，调用 `hub_upsert_account`（密码直接加密入库，不会回显）。
3. 如不确定挂载点名称，调用 `hub_probe_sourcetable`，使用 `kind`（`OBS`/`EPH`/`SSR`）、`query`、`country`、`system` 过滤结果。
4. 调用 `hub_batch_configure_group` 一次性完成：
   - 自动复用或新建全部测站 `OBS` 流、广播星历 `EPH` 流、SSR 产品 `PRODUCT` 流（及可选 `BIAS`/`ATMO`/`BASE` 流）；
   - 创建或更新目标分组并设置解算预设（如 `PPP-AR` / `PPP` / `RTK` / `SPP`、`systems`、`elevMaskDeg`、`motion`）；
   - 将全部测站挂入分组并自动补齐经纬度/国家/参考坐标（如匹配全球测站库）；
   - 可先传 `dryRun: true` 核对变更清单，再正式执行；若需立即启动解算需开启「解算启停控制」权限并传 `autoStart: true`（或单独调 `hub_control_group`）。
"#,
    },
    GuideDoc {
        uri: "findu://guide/downloads",
        topic: "downloads",
        name: "数据与下载（Data & Products）全速下载指南",
        description: "多天多站观测、精密轨钟偏差、广播星历全速并行下载、DOY/GPS周换算与 OPT 生成说明",
        content: r#"# 数据与下载（Data & Products）详解

## 一、三种下载任务类型
1. **单观测自动配齐（`prepare`）**：给定本地单个 RINEX 观测文件，自动识别日期与测站，配齐指定分析中心的轨道/钟差/偏差/广播星历/ERP/ATX 并生成可直接解算的 `.opt`。
2. **多天批量产品（`batch_products`）**：按日期区间（最多 120 天）批量下载精密产品与星历。
   - 分析中心（`centers`）：`WHU`、`COD`、`GFZ`、`IGS`（最多 4 个）
   - 产品等级（`grade`）：`final`（最终）、`rapid`（快速）、`ultra`（超快速）、`rts`（实时归档，仅 WHU）、`best`（自动择优）
   - 产品类型（`productTypes`）：`sp3`（精密轨道）、`clk`（精密钟差）、`bia`（OSB 码/相偏差）、`nav`（广播星历）、`erp`（地球自转参数）
3. **多天批量观测（`batch_observations`）**：按日期区间（最多 120 天）批量下载 1~200 个全球 IGS 测站 RINEX 观测数据。
   - 采样率（`obsRate`）：`30s`（常规天文件）或 `01s`（高频）
   - 联动配齐（`preparePost: true`）：下载观测的同时自动配齐精密产品并批量生成 `.opt`（支持 `WHU`/`COD`/`GFZ`、`ar`/`float`、`static`/`kinematic`）。

## 二、通过 MCP“火力全开”并行下载
调用 `products_download_plan` 即可在**一次调用**中组合下发：
- **灵活时间输入**（任选其一，由 Rust 端精确换算，杜绝闰年与周内天偏差）：
  - 公历日期：`startDate` / `endDate`（`YYYY-MM-DD`，GPST）
  - 年积日：`year` + `doyStart` + `doyEnd`（例如 `year: 2025, doyStart: 100, doyEnd: 107`）
  - GPS 周：`gpsWeek` + 可选 `dowStart` / `dowEnd`（0=周日 .. 6=周六，不传则默认整周 0..6）
- **观测 + 产品同时下发**：当同时传入 `stations` 与 `productTypes` 时，FINDU 会将 `batch_observations` 和 `batch_products` 两个任务并行投入双槽位下载队列，每个任务默认拉满 `workers: 8` 并发线程并开启 `switchSource: true` 多源镜像自动竞速与容错切换！
- 下载前可调用 `products_search_stations` 按国家/大洲/系统（如中国周边支持 BDS 的测站）快速挑站，或调 `products_probe_mirrors` 探测各镜像连通性。
- 下载中可随时调 `products_list_jobs` 查询进度与输出目录，完成后如需补生成 OPT 可调用 `products_build_batch_opts`。
"#,
    },
    GuideDoc {
        uri: "findu://guide/options-and-logs",
        topic: "options",
        name: "解算参数、OPT 策略与 Log=4 诊断字段",
        description: "IPSPOS 解算配置项、动态/观测质量等级、产品等级与 Log=4 质量状态码参考",
        content: r#"# 解算参数、OPT 策略与诊断字段参考

## 一、核心解算配置（Stream Hub Profile / OPT）
- **定位模式（`mode`）**：
  - `SPP`：标准单点定位（伪距）
  - `RTK`：相对动态/静态定位（需基准站观测流 `baseObsStreamId`）
  - `PPP`：精密单点定位；配合 `arMode` 控制模糊度固定：
    - `arMode = "0"`：PPP-Float（浮点解）
    - `arMode = "1"`：连续固定
    - `arMode = "2"`：固定并保持（推荐，即 PPP-AR 默认策略）
    - `arMode = "3"`：瞬时固定
- **动态模型（`motion` / `dynamics`）**：`static`（静态测站）或 `kinematic`（动态载体）；精细分级支持 `STATIC` / `SMOOTH` / `DEFAULT` / `VEHICLE` / `AGILE`。
- **卫星系统（`systems`）**：逗号分隔的系统代码，如 `G,E,C,J` 或 `G,R,E,C,J`（G=GPS, R=GLONASS, E=Galileo, C=BDS, J=QZSS）。
- **高度截止角（`elevMaskDeg`）**：常用 `7`~`15` 度（默认 `10` 度）。
- **采样间隔（`sampleIntervalSec`）**：实时常为 `1.0` 秒，事后常规为 `30.0` 秒或 `1.0` 秒。
- **SSR 码偏差开关（`ssrCodeOsb`）**：是否启用 SSR 码偏差（OSB）改正。

## 二、分析对比与 Log=4 诊断
- FINDU 仅依赖引擎标准 `Log=4` 与 `StatusLog=1` 输出。
- 常见解状态（`solution`）：`NONE`、`SPP`、`CODE`、`FLOAT`、`FLOFIX`、`FIX`、`HOLD`、`REFERENCE`。
- 时间体系：界面与协议统一采用 UTC（下载日期按 GPST 日历日），ENU 坐标偏差单位为米（m）。
- 大体量后处理结果（如 47 小时 1 Hz）采用二进制列存传输与自动抽稀绘制，统计指标（RMS、收敛时间、固定率、周跳/重置）始终基于全量历元计算。
"#,
    },
    GuideDoc {
        uri: "findu://guide/workflows",
        topic: "workflows",
        name: "常见高频 GNSS 工作流手册",
        description: "典型科研与监测场景的端到端操作指南（多天批量下载、实时多站建组、结果分析、产品对比）",
        content: r#"# FINDU 常见高频工作流手册

## 工作流 1：快速批量配置实时多站 PPP-AR 监测分组
1. 准备好 NTRIP Caster 地址、端口和账号密码。
2. 调 `hub_upsert_account` 录入账号（若已存在则跳过）。
3. 调 `hub_probe_sourcetable` 检索该 Caster 下的广播星历流（`kind: "EPH"`）、SSR 产品流（`kind: "SSR"`）和目标测站观测流（`kind: "OBS"`）。
4. 调 `hub_batch_configure_group` 一次性建流、建组并绑定 `ephMountpoint`、`productMountpoint` 和测站清单。
5. 用户在 FINDU「流与站点」页面确认 3D 地球与分组列表无误后，一键启动分组，再切到「实时监控」查看 1 Hz ENU 曲线、天空图与残差诊断。

## 工作流 2：多天多站科研数据全速准备（观测 + 精密产品 + 星历）
1. 调 `products_search_stations` 挑选测站（例如 `country: "CHN"` 或 `continent: "AS"`，筛出支持 `C`/`E`/`G` 的站）。
2. 调 `products_download_plan`：指定日期范围（支持 `year + doyStart/doyEnd` 或 `startDate/endDate` 或 `gpsWeek`）、测站列表、`obsRate`、分析中心（如 `["WHU", "COD"]`）、`productTypes: ["sp3", "clk", "bia", "nav", "erp"]`、`preparePost: true`。
3. 调 `products_list_jobs` 跟踪下载进度；完成后打开「后处理」页面，一键同步 OPT 开关并批量提交解算，最后在「分析对比」载入结果导出精度评估报告。

## 工作流 3：精密产品质检与 SSR 格式转换
- 在「产品对比」页面中：
  - 拖入两组 SP3/CLK 文件即可评估轨道 RAC（径向/切向/法向）与钟差 RMS/STD；
  - 拖入两组 Bias-SINEX（`.BIA` / `.BSX`）文件可进行码/相 OSB 偏差一致性分析；
  - 支持将 SSR/HAS/B2B 实时改正流记录转换为标准 SP3 / CLK / Bias-SINEX 文件以便事后评估。
"#,
    },
];

pub fn list_resources() -> Value {
    let list: Vec<Value> = GUIDE_DOCS
        .iter()
        .map(|doc| {
            json!({
                "uri": doc.uri,
                "name": doc.name,
                "description": doc.description,
                "mimeType": "text/markdown"
            })
        })
        .collect();
    json!({ "resources": list })
}

pub fn read_resource(uri: &str) -> Result<Value, String> {
    let doc = GUIDE_DOCS.iter().find(|d| d.uri == uri).ok_or_else(|| format!("未找到文档资源：{uri}"))?;
    Ok(json!({
        "contents": [{
            "uri": doc.uri,
            "mimeType": "text/markdown",
            "text": doc.content
        }]
    }))
}

pub fn help_for_topic(topic: Option<&str>, query: Option<&str>) -> String {
    let normalized = topic.map(|s| s.trim().to_ascii_lowercase()).unwrap_or_default();
    let matched_docs: Vec<&GuideDoc> = match normalized.as_str() {
        "" | "all" => GUIDE_DOCS.iter().collect(),
        "overview" | "intro" | "summary" => GUIDE_DOCS.iter().filter(|d| d.topic == "overview").collect(),
        "hub" | "stream" | "stream-hub" | "stream_hub" | "ntrip" | "monitor" => {
            GUIDE_DOCS.iter().filter(|d| d.topic == "stream-hub" || d.topic == "overview").collect()
        }
        "download" | "downloads" | "product" | "products" | "data" => {
            GUIDE_DOCS.iter().filter(|d| d.topic == "downloads").collect()
        }
        "option" | "options" | "opt" | "log" | "log4" | "analysis" | "post" | "compare" => {
            GUIDE_DOCS.iter().filter(|d| d.topic == "options" || d.topic == "overview").collect()
        }
        "workflow" | "workflows" | "recipe" | "guide" => {
            GUIDE_DOCS.iter().filter(|d| d.topic == "workflows").collect()
        }
        _ => GUIDE_DOCS.iter().collect(),
    };

    let mut out = String::new();
    if let Some(q) = query.map(str::trim).filter(|q| !q.is_empty()) {
        let ql = q.to_ascii_lowercase();
        let mut hits = Vec::new();
        for doc in &matched_docs {
            let matching_sections: Vec<&str> = doc
                .content
                .split("\n## ")
                .enumerate()
                .filter_map(|(idx, section)| {
                    if section.to_ascii_lowercase().contains(&ql) {
                        Some(if idx == 0 { section } else { section })
                    } else {
                        None
                    }
                })
                .collect();
            if !matching_sections.is_empty() {
                hits.push(format!(
                    "### 【{}】({})\n{}",
                    doc.name,
                    doc.uri,
                    matching_sections.join("\n\n## ")
                ));
            }
        }
        if !hits.is_empty() {
            out.push_str(&format!("关键词「{q}」匹配结果：\n\n"));
            out.push_str(&hits.join("\n\n---\n\n"));
            return out;
        }
        out.push_str(&format!("未在精细段落中直接命中「{q}」，以下返回相关主题文档：\n\n"));
    }

    for (idx, doc) in matched_docs.iter().enumerate() {
        if idx > 0 {
            out.push_str("\n\n---\n\n");
        }
        out.push_str(doc.content.trim());
    }
    out
}
