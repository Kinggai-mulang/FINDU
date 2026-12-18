use crate::{
    engine_daemon::{
        build_app_heartbeat, build_record_heartbeat, canonical_endpoint, extract_opt_stream_roles,
        safe_engine_token, EngineAppUpsert, EngineDaemon, EngineStreamUpsert,
    },
    live_log::{LineTail, LiveLog},
    options,
    results::{self, RealEpoch},
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

const LIVE_BUFFER_EPOCHS: usize = 3600;
/// Tail window read on initial attach to an already-large solution log (4 MiB comfortably holds >3600 Log=5 rows).
const LIVE_SOL_TAIL_BYTES: u64 = 4 * 1024 * 1024;
/// Maximum consecutive 1 MiB reads per poll tick when catching up to EOF.
const LIVE_CATCHUP_CHUNKS: usize = 8;

const KEYS: &[&str] = &[
    "GNSS_PMode",
    "GNSS_SatSYS",
    "GNSS_ExcludedPrn",
    "GNSS_RoveSampleTime",
    "GNSS_ARMode",
    "GNSS_ATXFile",
    "GNSS_ShareEPHPath",
    "GNSS_bUsePPPAntenna",
    "GNSS_bSSRCodeOSB",
    "GNSS_bRecordRTCM3",
    "GNSS_bOutputNMEA",
    "GNSS_bOutputLOG",
    "IPSClient_bStatusLog",
    "GNSS_BasePoss",
    "GNSS_BaseXYZ",
    "GNSS_BaseSampleTime",
    "GNSS_bOutputULog",
    "GNSS_ULogLevel",
    "GNSS_ULogFileFilter",
    "GNSS_RefPoss",
    "NTRIP_RequestMode",
    "PRODUCT_NTRIP_Type",
    "ROVE_NTRIP_Format",
    "BASE_NTRIP_Format",
    "GNSS_ObsQuality",
    "GNSS_Dynamics",
    "GNSS_Domain",
    "GNSS_Environment",
];
const ROLES: &[&str] = &["ROVE", "BASE", "PRODUCT", "BIAS", "ATMO", "EPH"];
const SUFFIXES: &[&str] = &["CasterHost", "Mountpoint", "Port", "UserID", "Password", "DataType"];

fn realtime_atx(
    values: &BTreeMap<String, String>,
    repo: &Path,
    builtin: bool,
) -> Result<Option<String>, String> {
    let Some(atx) = values.get("GNSS_ATXFile").filter(|s| {
        !s.is_empty()
            && matches!(values.get("GNSS_PMode").map(String::as_str), Some("2" | "3"))
            && values.get("GNSS_bUsePPPAntenna").is_none_or(|v| v.eq_ignore_ascii_case("ON") || v == "1")
    }) else {
        return Ok(None);
    };
    let path = options::absolute(repo, atx);
    if !path.is_file() {
        return if builtin { Ok(None) } else { Err("ANTEX 文件不存在".into()) };
    }
    Ok(Some(options::engine_path(&path)?))
}

fn allowed(key: &str) -> bool {
    KEYS.contains(&key) || ROLES.iter().any(|r| SUFFIXES.iter().any(|s| key == format!("{r}_NTRIP_{s}")))
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveDocument {
    pub source_path: String,
    pub name: String,
    pub values: BTreeMap<String, String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveRequest {
    pub source_path: String,
    pub values: BTreeMap<String, String>,
    pub output_dir: String,
    pub label: Option<String>,
    pub station: Option<String>,
}

#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RecordingFile {
    pub name: String,
    pub path: String,
    pub role: String,
    pub bytes: u64,
}

#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LiveSnapshot {
    pub session_key: String,
    pub label: String,
    pub station: String,
    pub source_path: String,
    pub buffered_epochs: usize,
    pub analysis_config: std::collections::HashMap<String, String>,
    pub state: String,
    pub config_name: String,
    pub product_type: String,
    pub log_path: Option<String>,
    pub parse_error: Option<String>,
    pub log_updated_at: Option<String>,
    pub epoch_interval_seconds: Option<f64>,
    pub id: String,
    pub started_at: String,
    pub output_dir: String,
    pub process_id: Option<u32>,
    pub engine_commit: String,
    pub heartbeat: Value,
    pub epochs: Vec<RealEpoch>,
    pub metrics: Value,
    pub history: Vec<Value>,
    pub product_history: Vec<Value>,
    pub logs: Vec<Value>,
    pub error: Option<String>,
    pub reference_xyz: Option<[f64; 3]>,
    pub received_epochs: u64,
    pub solution_mode: String,
    pub log_version: u8,
    pub engine_build_id: String,
    pub ntrip_log_path: Option<String>,
    pub product_log_path: Option<String>,
    pub status_error: Option<String>,
    pub recording_files: Vec<RecordingFile>,
    /// Bumped whenever a buffer is cleared inside one run, so clients discard their copies.
    #[serde(skip)]
    pub generation: u64,
    /// Items ever appended to each buffer in this generation; the oldest kept item is `end - len`.
    #[serde(skip)]
    pub ends: BufferEnds,
}

/// Total items appended per live buffer; these are sequence numbers, not lengths.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BufferEnds {
    pub epochs: u64,
    pub history: u64,
    pub products: u64,
    pub logs: u64,
}

/// What a client already holds for one session.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveCursor {
    pub run_id: String,
    pub generation: u64,
    pub ends: BufferEnds,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeltaRequest {
    pub session_id: String,
    pub cursor: Option<LiveCursor>,
    #[serde(default)]
    pub with_logs: bool,
}

/// Items with sequence numbers `from..end`; the client keeps its own items below `from`
/// and drops everything below `start`, which mirrors the server buffer exactly.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BufferSlice<T> {
    pub start: u64,
    pub from: u64,
    pub end: u64,
    pub items: Vec<T>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveDelta {
    /// History-free session state, identical to one overview row.
    pub summary: LiveSnapshot,
    pub generation: u64,
    pub epochs: BufferSlice<RealEpoch>,
    pub history: BufferSlice<Value>,
    pub product_history: BufferSlice<Value>,
    pub logs: BufferSlice<Value>,
}

/// The last held item is always resent, because product rows may be replaced in place.
fn slice<T: Clone>(items: &[T], end: u64, held: Option<u64>) -> BufferSlice<T> {
    let start = end - items.len() as u64;
    let from = match held {
        Some(h) if h > start && h <= end => h - 1,
        _ => start,
    };
    BufferSlice { start, from, end, items: items[(from - start) as usize..].to_vec() }
}

/// History-free copy of one session for overviews and delta headers.
fn summary_of(d: &LiveSnapshot) -> LiveSnapshot {
    LiveSnapshot {
        session_key: d.session_key.clone(),
        label: d.label.clone(),
        station: d.station.clone(),
        source_path: d.source_path.clone(),
        buffered_epochs: d.epochs.len(),
        analysis_config: d.analysis_config.clone(),
        state: d.state.clone(),
        config_name: d.config_name.clone(),
        product_type: d.product_type.clone(),
        log_path: d.log_path.clone(),
        parse_error: d.parse_error.clone(),
        log_updated_at: d.log_updated_at.clone(),
        epoch_interval_seconds: recent_epoch_interval(&d.history),
        id: d.id.clone(),
        started_at: d.started_at.clone(),
        output_dir: d.output_dir.clone(),
        process_id: d.process_id,
        engine_commit: d.engine_commit.clone(),
        heartbeat: d.heartbeat.clone(),
        metrics: d.metrics.clone(),
        error: d.error.clone(),
        reference_xyz: d.reference_xyz,
        received_epochs: d.received_epochs,
        solution_mode: d.solution_mode.clone(),
        log_version: d.log_version,
        engine_build_id: d.engine_build_id.clone(),
        ntrip_log_path: d.ntrip_log_path.clone(),
        product_log_path: d.product_log_path.clone(),
        status_error: d.status_error.clone(),
        recording_files: d.recording_files.clone(),
        ..Default::default()
    }
}

/// Median epoch spacing also travels in the history-free overview.
fn recent_epoch_interval(history: &[Value]) -> Option<f64> {
    let tail = &history[history.len().saturating_sub(21)..];
    let mut steps: Vec<f64> = tail
        .windows(2)
        .filter_map(|pair| {
            let a = chrono::DateTime::parse_from_rfc3339(pair[0]["time"].as_str()?).ok()?;
            let b = chrono::DateTime::parse_from_rfc3339(pair[1]["time"].as_str()?).ok()?;
            let seconds = (b - a).num_milliseconds() as f64 / 1000.;
            (seconds > 0.).then_some(seconds)
        })
        .collect();
    steps.sort_by(f64::total_cmp);
    (steps.len() >= 2).then(|| steps[(steps.len() - 1) / 2])
}

#[cfg(test)]
mod delta_tests {
    use super::*;
    #[test]
    fn builtin_antenna_ignores_legacy_path_but_older_engines_validate_it() {
        let dir = std::env::temp_dir().join(format!("antenna-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let values = BTreeMap::from([
            ("GNSS_PMode".into(), "2".into()),
            ("GNSS_bUsePPPAntenna".into(), "ON".into()),
            ("GNSS_ATXFile".into(), "old.atx".into()),
        ]);
        assert_eq!(realtime_atx(&values, &dir, true).unwrap(), None);
        assert!(realtime_atx(&values, &dir, false).is_err());
        fs::write(dir.join("old.atx"), "atx").unwrap();
        assert!(realtime_atx(&values, &dir, false).unwrap().is_some());
        assert!(realtime_atx(&values, &dir, true).unwrap().is_some());
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn cluster_meta_update_reprojects_buffered_enu_and_bumps_generation() {
        let rt = RealtimeRuntime::new(PathBuf::new(), PathBuf::new());
        {
            let mut d = rt.data.lock().unwrap();
            d.id = "cluster-run".into();
            d.session_key = "hub-inst-1".into();
            d.state = "running".into();
            d.epochs.push(RealEpoch {
                time: "2026-10-01T00:00:00Z".into(),
                e: 0.0,
                n: 0.0,
                u: 0.0,
                x: 6_378_138.0,
                y: 2.0,
                z: 3.0,
                satellites: 18,
                solution: "FIX".into(),
                raw_quality: 7,
                gps_week: 2438,
                tow: 1.0,
            });
            d.ends.epochs = 1;
            d.reference_xyz = Some([6_378_138.0, 2.0, 3.0]);
        }
        let before = rt.delta(None, false);
        assert_eq!(before.generation, 0);
        rt.update_cluster_meta(
            "STA1",
            "STA1 · 新标签",
            "PPP",
            "SSR",
            Path::new(""),
            Some([6_378_137.0, 0.0, 0.0]),
        );
        let after = rt.delta(Some(&cursor(&before, "cluster-run")), false);
        assert_eq!(after.summary.label, "STA1 · 新标签");
        assert_eq!(after.generation, 1);
        assert_eq!(after.epochs.items.len(), 1);
        assert_eq!(
            [after.epochs.items[0].e, after.epochs.items[0].n, after.epochs.items[0].u],
            [2.0, 3.0, 1.0]
        );
    }
    fn push(rt: &RealtimeRuntime, n: u64) {
        let mut d = rt.data.lock().unwrap();
        for _ in 0..n {
            let i = d.ends.history;
            d.history.push(json!({ "i": i }));
            d.ends.history += 1;
            if d.history.len() > 3600 {
                d.history.remove(0);
            }
        }
    }
    fn cursor(delta: &LiveDelta, run: &str) -> LiveCursor {
        LiveCursor {
            run_id: run.into(),
            generation: delta.generation,
            ends: BufferEnds {
                epochs: delta.epochs.end,
                history: delta.history.end,
                products: delta.product_history.end,
                logs: delta.logs.end,
            },
        }
    }
    #[test]
    fn renaming_preserves_the_run_and_incremental_cursor() {
        let rt = RealtimeRuntime::new(PathBuf::new(), PathBuf::new());
        {
            let mut d = rt.data.lock().unwrap();
            d.id = "run".into();
            d.session_key = "plan".into();
            d.state = "running".into();
            d.output_dir = "existing-output".into();
        }
        push(&rt, 3600);
        let full = rt.delta(None, false);
        let mut expected = serde_json::to_value(rt.snapshot()).unwrap();
        rt.rename("  CHC · 连续 AR  ").unwrap();
        expected["label"] = json!("CHC · 连续 AR");
        assert_eq!(serde_json::to_value(rt.snapshot()).unwrap(), expected);
        let next = rt.delta(Some(&cursor(&full, "run")), false);
        assert_eq!(next.summary.label, "CHC · 连续 AR");
        assert_eq!(next.generation, full.generation);
        assert_eq!(next.history.items.len(), 1);
        assert_eq!(next.history.from, 3599);
        assert!(!rt.stop.load(Ordering::Relaxed));
        for invalid in [" ".to_string(), "a\nb".into(), "a\rb".into(), "名".repeat(513)] {
            assert!(rt.rename(&invalid).is_err());
            assert_eq!(serde_json::to_value(rt.snapshot()).unwrap(), expected);
        }
        rt.data.lock().unwrap().state = "stopped".into();
        rt.rename("已停止方案").unwrap();
        assert_eq!(rt.summary().label, "已停止方案");
    }
    #[test]
    fn first_read_is_full_then_only_new_rows_plus_the_last_held_one() {
        let rt = RealtimeRuntime::new(PathBuf::new(), PathBuf::new());
        rt.data.lock().unwrap().id = "run".into();
        push(&rt, 10);
        let full = rt.delta(None, false);
        assert_eq!((full.history.start, full.history.from, full.history.end), (0, 0, 10));
        assert_eq!(full.history.items.len(), 10);
        assert!(full.summary.history.is_empty() && full.summary.epochs.is_empty());
        push(&rt, 3);
        let next = rt.delta(Some(&cursor(&full, "run")), false);
        assert_eq!((next.history.from, next.history.end), (9, 13));
        assert_eq!(next.history.items[0]["i"], 9);
        assert_eq!(next.history.items.len(), 4);
    }
    #[test]
    fn rollover_new_run_and_generation_change_resend_the_buffer() {
        let rt = RealtimeRuntime::new(PathBuf::new(), PathBuf::new());
        rt.data.lock().unwrap().id = "run".into();
        push(&rt, 3600);
        let held = cursor(&rt.delta(None, false), "run");
        push(&rt, 4000);
        let behind = rt.delta(Some(&held), false);
        assert_eq!((behind.history.start, behind.history.from, behind.history.end), (4000, 4000, 7600));
        assert_eq!(behind.history.items.len(), 3600);
        let other_run = rt.delta(Some(&cursor(&behind, "previous")), false);
        assert_eq!(other_run.history.items.len(), 3600);
        rt.data.lock().unwrap().generation += 1;
        let cleared = rt.delta(Some(&cursor(&behind, "run")), false);
        assert_eq!(cleared.history.from, cleared.history.start);
    }
    #[test]
    fn logs_travel_only_when_requested() {
        let rt = RealtimeRuntime::new(PathBuf::new(), PathBuf::new());
        rt.log("one".into());
        assert!(rt.delta(None, false).logs.items.is_empty());
        assert_eq!(rt.delta(None, true).logs.items.len(), 1);
    }
}

#[cfg(test)]
mod cadence_tests {
    use super::*;
    #[test]
    fn overview_and_detail_keep_cadence_without_copying_history() {
        let runtime = RealtimeRuntime::new(PathBuf::new(), PathBuf::new());
        runtime.data.lock().unwrap().history = vec![
            serde_json::json!({"time":"2026-10-21T23:59:55Z"}),
            serde_json::json!({"time":"2026-10-22T00:00:00Z"}),
            serde_json::json!({"time":"2026-10-22T00:00:05Z"}),
            serde_json::json!({"time":"2026-10-22T00:01:05Z"}),
        ];
        assert_eq!(runtime.snapshot().epoch_interval_seconds, Some(5.));
        let overview = runtime.summary();
        assert_eq!(overview.epoch_interval_seconds, Some(5.));
        assert!(overview.history.is_empty());
        assert_eq!(recent_epoch_interval(&[]), None);
        assert_eq!(
            recent_epoch_interval(&[
                serde_json::json!({"time":"2026-10-22T00:00:00Z"}),
                serde_json::json!({"time":"2026-10-22T00:10:00Z"})
            ]),
            None
        );
    }
}

#[derive(Clone)]
pub struct RealtimeRuntime {
    data: Arc<Mutex<LiveSnapshot>>,
    cluster_origin: Arc<Mutex<Option<[f64; 3]>>>,
    stop: Arc<AtomicBool>,
    engine_dir: PathBuf,
    root: PathBuf,
    daemon: Option<Arc<EngineDaemon>>,
    library: Option<Arc<crate::library::Library>>,
}

fn read_opt(path: &str) -> Result<String, String> {
    let p = Path::new(path);
    if !p.extension().is_some_and(|e| e.eq_ignore_ascii_case("opt")) {
        return Err("请选择 IPSClient .opt 配置".into());
    }
    if fs::metadata(p).map_err(|_| "实时配置文件不存在")?.len() > 1_048_576 {
        return Err("实时配置超过 1 MB".into());
    }
    fs::read_to_string(p).map_err(|e| e.to_string())
}

fn imported_values(text: &str) -> BTreeMap<String, String> {
    let mut values: BTreeMap<String, String> = BTreeMap::new();
    for line in text.trim_start_matches('\u{feff}').lines() {
        let line = line.trim();
        if line.starts_with('#') {
            continue;
        }
        let Some((k, v)) = line.split_once('=').or_else(|| line.split_once(':')) else {
            continue;
        };
        let Some((v, _)) = v.split_once(';') else {
            continue;
        };
        let k = k.trim();
        let v = v.trim();
        let canonical = KEYS
            .iter()
            .map(|s| s.to_string())
            .chain(ROLES.iter().flat_map(|r| SUFFIXES.iter().map(move |s| format!("{r}_NTRIP_{s}"))))
            .find(|key| key.eq_ignore_ascii_case(options::canonical(k)));
        if let Some(key) = canonical {
            values.insert(key, v.into());
        }
        for alias in ["SSR", "HAS", "B2B"] {
            for suffix in SUFFIXES {
                if k.eq_ignore_ascii_case(&format!("{alias}_NTRIP_{suffix}")) {
                    values.insert(format!("PRODUCT_NTRIP_{suffix}"), v.into());
                    values.insert("PRODUCT_NTRIP_Type".into(), alias.into());
                }
            }
        }
        for alias in ["ATMO_NTRIP_", "ATMO_", "ION_NTRIP_", "ION_", "IONO_NTRIP_", "IONO_"] {
            for suffix in SUFFIXES {
                if k.eq_ignore_ascii_case(&format!("{alias}{suffix}")) {
                    values.insert(format!("ATMO_NTRIP_{suffix}"), v.into());
                }
            }
        }
        if ["PRODUCT_NTRIP_Type", "PRODUCT_NTRIP_Format", "GNSS_ProductType", "GNSS_ProductFormat"]
            .iter()
            .any(|key| k.eq_ignore_ascii_case(key))
        {
            values.insert("PRODUCT_NTRIP_Type".into(), v.into());
        }
    }
    if let Some(kind) = values.get_mut("PRODUCT_NTRIP_Type") {
        *kind = match kind.to_ascii_uppercase().as_str() {
            "0" => "SSR".into(),
            "1" => "HAS".into(),
            "2" | "BDS_B2B" => "B2B".into(),
            other => other.into(),
        };
    }
    values
}

pub fn import(path: String) -> Result<LiveDocument, String> {
    let text = read_opt(&path)?;
    let values = imported_values(&text);
    Ok(LiveDocument {
        source_path: options::display_path(Path::new(&path)),
        name: Path::new(&path).file_name().unwrap().to_string_lossy().into(),
        values,
    })
}

pub(crate) fn parse_live_request_values(request: &LiveRequest) -> Result<BTreeMap<String, String>, String> {
    let text = read_opt(&request.source_path)?;
    let mut values = options::parse(&text);
    values.extend(imported_values(&text));
    for (k, v) in &request.values {
        if !allowed(k) || v.contains([';', '\r', '\n']) || v.len() > 1024 {
            return Err("实时配置字段或值无效".into());
        }
        values.insert(k.clone(), v.clone());
    }
    validate(&values)?;
    Ok(values)
}

impl RealtimeRuntime {
    pub fn new(engine_dir: PathBuf, root: PathBuf) -> Self {
        Self {
            data: Arc::new(Mutex::new(LiveSnapshot { state: "idle".into(), ..Default::default() })),
            cluster_origin: Arc::new(Mutex::new(None)),
            stop: Arc::new(AtomicBool::new(false)),
            engine_dir,
            root,
            daemon: None,
            library: None,
        }
    }

    pub fn with_daemon(mut self, daemon: Arc<EngineDaemon>) -> Self {
        self.daemon = Some(daemon);
        self
    }

    pub fn with_library(mut self, library: Option<Arc<crate::library::Library>>) -> Self {
        self.library = library;
        self
    }

    fn effective_daemon(&self) -> Arc<EngineDaemon> {
        self.daemon
            .clone()
            .unwrap_or_else(|| Arc::new(EngineDaemon::new(self.engine_dir.clone(), self.root.clone())))
    }

    pub fn snapshot(&self) -> LiveSnapshot {
        let mut s = self.data.lock().unwrap().clone();
        s.buffered_epochs = s.epochs.len();
        s.epoch_interval_seconds = recent_epoch_interval(&s.history);
        s
    }

    pub fn set_key(&self, key: &str) {
        let mut d = self.data.lock().unwrap();
        d.session_key = key.into();
        if d.label.is_empty() && !d.config_name.is_empty() {
            d.label = format!("{} · {}", d.config_name, &key[..key.len().min(6)]);
        }
    }

    pub fn rename(&self, label: &str) -> Result<(), String> {
        let trimmed = label.trim();
        if trimmed.is_empty() || label.chars().count() > 512 || label.contains(['\r', '\n']) {
            return Err("方案名称不能为空、不能换行，最多 512 个字符".into());
        }
        let app_id = {
            let mut d = self.data.lock().unwrap();
            d.label = trimmed.into();
            d.session_key.strip_prefix("hub-").unwrap_or(&d.session_key).to_string()
        };
        if let Some(daemon) = &self.daemon {
            if !app_id.is_empty() && daemon.is_running() {
                let _ = daemon.set_app_options(&app_id, &[("Label", trimmed)]);
            }
        }
        Ok(())
    }

    /// Overview never copies histories; four live sessions need only one full detail poll.
    pub fn summary(&self) -> LiveSnapshot {
        summary_of(&self.data.lock().unwrap())
    }

    /// Only the items the client lacks, so a 1 s poll costs the same after one hour as after one minute.
    pub fn delta(&self, cursor: Option<&LiveCursor>, with_logs: bool) -> LiveDelta {
        let d = self.data.lock().unwrap();
        let held = cursor.filter(|c| c.run_id == d.id && c.generation == d.generation).map(|c| c.ends);
        let logs = if with_logs {
            slice(&d.logs, d.ends.logs, held.map(|h| h.logs))
        } else {
            BufferSlice { start: d.ends.logs, from: d.ends.logs, end: d.ends.logs, items: vec![] }
        };
        LiveDelta {
            summary: summary_of(&d),
            generation: d.generation,
            epochs: slice(&d.epochs, d.ends.epochs, held.map(|h| h.epochs)),
            history: slice(&d.history, d.ends.history, held.map(|h| h.history)),
            product_history: slice(&d.product_history, d.ends.products, held.map(|h| h.products)),
            logs,
        }
    }

    /// Stop only the file-tailing watcher thread without stopping the underlying `GNSSApp` in `SolverPool`.
    pub fn stop_watcher_only(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }

    /// Stop this `GNSSApp` solver session while leaving all `StreamPool` connections untouched.
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        let (key, mode) = {
            let mut d = self.data.lock().unwrap();
            if matches!(d.state.as_str(), "starting" | "running" | "paused") {
                d.state = "stopping".into();
            }
            (d.session_key.clone(), d.solution_mode.clone())
        };
        if !key.is_empty() && !key.starts_with("hub-") && mode != "RECORD" {
            if let Some(daemon) = &self.daemon {
                let _ = daemon.stop_app(&key);
            }
        }
    }

    pub fn pause(&self) -> Result<(), String> {
        let (app_id, mode, state) = {
            let d = self.data.lock().unwrap();
            let id = d.session_key.strip_prefix("hub-").unwrap_or(&d.session_key).to_string();
            (id, d.solution_mode.clone(), d.state.clone())
        };
        if mode == "RECORD" {
            return Err("仅录制会话不支持滤波器暂停".into());
        }
        if state != "running" {
            return Err("当前解算会话未处于运行状态".into());
        }
        self.effective_daemon().pause_app(&app_id)?;
        self.data.lock().unwrap().state = "paused".into();
        self.log("已暂停 GNSSApp 解算，卡尔曼滤波器保留热态，底层数据流保持不断连。".into());
        Ok(())
    }

    pub fn resume(&self) -> Result<(), String> {
        let (app_id, state) = {
            let d = self.data.lock().unwrap();
            let id = d.session_key.strip_prefix("hub-").unwrap_or(&d.session_key).to_string();
            (id, d.state.clone())
        };
        if state != "paused" {
            return Err("当前解算会话未处于暂停状态".into());
        }
        self.effective_daemon().resume_app(&app_id)?;
        self.data.lock().unwrap().state = "running".into();
        self.log("已从流池最新观测历元恢复 GNSSApp 解算。".into());
        Ok(())
    }

    pub fn reset(&self) -> Result<(), String> {
        let (app_id, mode, state) = {
            let d = self.data.lock().unwrap();
            let id = d.session_key.strip_prefix("hub-").unwrap_or(&d.session_key).to_string();
            (id, d.solution_mode.clone(), d.state.clone())
        };
        if mode == "RECORD" {
            return Err("仅录制会话无滤波器可重置".into());
        }
        if !matches!(state.as_str(), "running" | "paused") {
            return Err("当前解算会话尚未运行".into());
        }
        self.effective_daemon().reset_app(&app_id)?;
        self.log("已重置当前 GNSSApp 卡尔曼滤波器，所有接入数据流保持不断连。".into());
        Ok(())
    }

    /// Hot-update station metadata and re-project buffered ENU epochs when referenceXyz changes.
    pub fn update_cluster_meta(
        &self,
        station: &str,
        label: &str,
        solution_mode: &str,
        product_type: &str,
        opt_path: &Path,
        reference: Option<[f64; 3]>,
    ) {
        let prev_configured = {
            let mut co = self.cluster_origin.lock().unwrap();
            let prev = *co;
            *co = reference;
            prev
        };
        let opt_cfg = fs::read_to_string(opt_path).ok().map(|t| results::config_summary(&t));
        let mut d = self.data.lock().unwrap();
        d.station = station.into();
        d.label = label.into();
        d.solution_mode = solution_mode.into();
        d.product_type = product_type.into();
        if let Some(cfg) = opt_cfg {
            d.analysis_config = cfg;
        }
        if prev_configured != reference {
            let next_origin = reference.or_else(|| d.epochs.first().map(|e| [e.x, e.y, e.z]));
            if d.reference_xyz != next_origin {
                if let Some(origin) = next_origin {
                    for ep in &mut d.epochs {
                        let [e, n, u] = results::enu([ep.x, ep.y, ep.z], origin);
                        ep.e = e;
                        ep.n = n;
                        ep.u = u;
                    }
                }
                d.reference_xyz = next_origin;
                d.generation += 1;
            }
        }
    }

    /// Attach a lightweight file-tailing + snapshot watcher to a running `SolverPool` instance directory.
    #[allow(clippy::too_many_arguments)]
    pub fn attach_cluster_dir(
        &self,
        session_key: &str,
        station: &str,
        label: &str,
        solution_mode: &str,
        product_type: &str,
        instance_dir: PathBuf,
        opt_path: PathBuf,
        process_id: Option<u32>,
        reference: Option<[f64; 3]>,
        initial_sol: Option<(PathBuf, u64)>,
        group_alive: Arc<AtomicBool>,
    ) -> Result<String, String> {
        let manifest: Value = serde_json::from_slice(
            &fs::read(self.engine_dir.join("manifest.json")).map_err(|e| e.to_string())?,
        )
        .unwrap_or_else(|_| json!({}));
        let opt_text = fs::read_to_string(&opt_path).unwrap_or_default();
        let run_id = format!("engine-{session_key}-{}", uuid::Uuid::new_v4());
        self.stop.store(false, Ordering::SeqCst);
        *self.cluster_origin.lock().unwrap() = reference;
        {
            let mut d = self.data.lock().unwrap();
            *d = LiveSnapshot {
                session_key: session_key.into(),
                label: label.into(),
                station: station.into(),
                source_path: options::display_path(&opt_path),
                analysis_config: results::config_summary(&opt_text),
                state: "running".into(),
                solution_mode: solution_mode.into(),
                log_version: 5,
                engine_build_id: manifest["build_id"].as_str().unwrap_or_default().into(),
                config_name: opt_path.file_name().unwrap_or_default().to_string_lossy().into(),
                product_type: product_type.into(),
                id: run_id.clone(),
                started_at: Utc::now().to_rfc3339(),
                output_dir: options::display_path(&instance_dir),
                process_id,
                engine_commit: manifest["commit"].as_str().unwrap_or_default().into(),
                reference_xyz: reference,
                ..Default::default()
            };
        }
        let inst_id = session_key.strip_prefix("hub-").unwrap_or(session_key).to_string();
        let rt = self.clone();
        thread::spawn(move || {
            rt.watch_engine_app(inst_id, instance_dir, initial_sol, Some(group_alive), false);
        });
        Ok(run_id)
    }

    fn watch_engine_app(
        &self,
        app_id: String,
        run_dir: PathBuf,
        mut initial_sol: Option<(PathBuf, u64)>,
        group_alive: Option<Arc<AtomicBool>>,
        archive_on_stop: bool,
    ) {
        let daemon = self.effective_daemon();
        self.log(
            if group_alive.is_some() {
                "已接入共享流解算池测站实例；诊断时序与天空图按焦点实时推送。"
            } else {
                "已注册至 IPSClient 实时解算池；流池与解算池解耦运行。"
            }
            .into(),
        );

        let ulog_file = run_dir.join("app.ulog");
        let mut ulog_tail = LineTail::default();
        if ulog_file.is_file() && group_alive.is_some() {
            ulog_tail.seek_tail(&ulog_file, 16384);
        }

        let mut solution_tail = LineTail::default();
        let mut applied_cfg_origin = *self.cluster_origin.lock().unwrap();
        let mut parser = LiveLog::default();
        parser.origin = applied_cfg_origin;
        let mut log_path: Option<PathBuf> = None;
        let mut last_scan = Instant::now() - Duration::from_secs(10);

        let terminal = loop {
            let external_stopped = group_alive.as_ref().is_some_and(|a| !a.load(Ordering::SeqCst));
            let stopping = self.stop.load(Ordering::SeqCst) || external_stopped;

            let latest_cfg_origin = *self.cluster_origin.lock().unwrap();
            if latest_cfg_origin != applied_cfg_origin {
                applied_cfg_origin = latest_cfg_origin;
                parser.origin = latest_cfg_origin.or_else(|| self.data.lock().unwrap().reference_xyz);
            }

            if last_scan.elapsed() >= Duration::from_secs(1) || log_path.is_none() {
                last_scan = Instant::now();
                let newest_sol = results::find_latest_solution_log(&run_dir);
                if newest_sol.is_some() && newest_sol != log_path {
                    let prev_origin = applied_cfg_origin.or_else(|| self.data.lock().unwrap().reference_xyz);
                    log_path = newest_sol;
                    solution_tail = LineTail::default();
                    parser = LiveLog::default();
                    parser.origin = prev_origin;
                    if let Some(p) = &log_path {
                        self.data.lock().unwrap().log_path = Some(options::display_path(p));
                        let min_offset = initial_sol
                            .take()
                            .filter(|(seed_path, _)| p == seed_path)
                            .map(|(_, offset)| offset)
                            .unwrap_or(0);
                        if let Ok(headers) = solution_tail.seed_tail(p, min_offset, LIVE_SOL_TAIL_BYTES) {
                            for h in headers {
                                let _ = parser.line(&h);
                            }
                        }
                    }
                }
            }

            let mut fatal_app_err: Option<String> = None;
            if let Some(snap) = daemon.snapshot_if_running(Duration::from_millis(450)) {
                let pid = daemon.process_id();
                if let Some(app) = snap.apps.iter().find(|a| a.id.eq_ignore_ascii_case(&app_id)) {
                    let hb = build_app_heartbeat(&snap, app);
                    self.product_metric(&hb);
                    let mut d = self.data.lock().unwrap();
                    d.process_id = pid;
                    d.heartbeat = hb;
                    if !stopping {
                        match app.state.as_str() {
                            "PAUSED" => d.state = "paused".into(),
                            "RUNNING" | "WAITING_STREAM" => d.state = "running".into(),
                            "FAULT" => {
                                fatal_app_err = Some(if app.last_error.is_empty() {
                                    "解算实例进入故障状态".into()
                                } else {
                                    app.last_error.clone()
                                });
                            }
                            _ => {}
                        }
                    }
                }
            } else if !stopping && archive_on_stop && !daemon.is_running() {
                fatal_app_err = Some("IPSClient --engine 守护进程已异常退出".into());
            }

            if let Some(path) = &log_path {
                if path.is_file() {
                    let mut batch_history = Vec::new();
                    let mut batch_epochs = Vec::new();
                    let mut parse_errors = Vec::new();
                    for _ in 0..LIVE_CATCHUP_CHUNKS {
                        let Ok((reset, lines)) = solution_tail.read(path) else {
                            break;
                        };
                        if reset {
                            let prev_origin =
                                applied_cfg_origin.or_else(|| self.data.lock().unwrap().reference_xyz);
                            parser = LiveLog::default();
                            parser.origin = prev_origin;
                        }
                        if lines.is_empty() {
                            break;
                        }
                        let chunk_had_many = lines.len() >= 1000;
                        for line in lines {
                            match parser.line(&line) {
                                Ok(Some((epoch, metrics))) => {
                                    batch_history.push(metrics);
                                    if let Some(e) = epoch {
                                        batch_epochs.push(e);
                                    }
                                }
                                Err(e) => {
                                    parse_errors.push(e);
                                }
                                _ => {}
                            }
                        }
                        if !chunk_had_many {
                            break;
                        }
                    }
                    if !batch_history.is_empty() {
                        let mut d = self.data.lock().unwrap();
                        d.log_version = parser.header.version.unwrap_or(5);
                        d.metrics = batch_history.last().cloned().unwrap_or(Value::Null);
                        d.parse_error = None;
                        d.log_updated_at = Some(Utc::now().to_rfc3339());
                        let hist_count = batch_history.len() as u64;
                        d.history.extend(batch_history);
                        d.ends.history += hist_count;
                        d.received_epochs += hist_count;
                        if d.history.len() > LIVE_BUFFER_EPOCHS {
                            let excess = d.history.len() - LIVE_BUFFER_EPOCHS;
                            d.history.drain(..excess);
                        }
                        if !batch_epochs.is_empty() {
                            let ep_count = batch_epochs.len() as u64;
                            d.epochs.extend(batch_epochs);
                            d.ends.epochs += ep_count;
                            if d.epochs.len() > LIVE_BUFFER_EPOCHS {
                                let excess = d.epochs.len() - LIVE_BUFFER_EPOCHS;
                                d.epochs.drain(..excess);
                            }
                        }
                        d.reference_xyz = parser.origin;
                    }
                    for e in parse_errors {
                        self.data.lock().unwrap().parse_error = Some(e.clone());
                        self.log(e);
                    }
                }
            }

            if ulog_file.is_file() {
                if let Ok((_, lines)) = ulog_tail.read(&ulog_file) {
                    for line in lines {
                        let trimmed = line.trim();
                        if !trimmed.is_empty() {
                            self.log(format!("[ULog] {}", trimmed.chars().take(2000).collect::<String>()));
                        }
                    }
                }
            }

            if let Some(err) = fatal_app_err {
                let mut snap_out = self.snapshot();
                snap_out.state = "failed".into();
                snap_out.error = Some(err);
                break snap_out;
            }

            if stopping {
                if archive_on_stop {
                    let _ = daemon.stop_app(&app_id);
                    // Drain any final flushed solution lines after stopping the GNSSApp.
                    if let Some(path) = &log_path {
                        if let Ok((_, lines)) = solution_tail.read(path) {
                            for line in lines {
                                if let Ok(Some((epoch, metrics))) = parser.line(&line) {
                                    let mut d = self.data.lock().unwrap();
                                    d.log_version = parser.header.version.unwrap_or(5);
                                    d.metrics = metrics.clone();
                                    d.history.push(metrics);
                                    d.ends.history += 1;
                                    d.received_epochs += 1;
                                    if d.history.len() > 3600 {
                                        d.history.remove(0);
                                    }
                                    if let Some(e) = epoch {
                                        d.epochs.push(e);
                                        d.ends.epochs += 1;
                                        if d.epochs.len() > 3600 {
                                            d.epochs.remove(0);
                                        }
                                    }
                                    d.reference_xyz = parser.origin;
                                }
                            }
                        }
                    }
                }
                let mut snap_out = self.snapshot();
                snap_out.state = "stopped".into();
                break snap_out;
            }

            thread::sleep(Duration::from_millis(500));
        };

        if archive_on_stop {
            let _ = fs::write(
                run_dir.join("session-summary.json"),
                serde_json::to_vec_pretty(&terminal).unwrap_or_default(),
            );
            if let Some(lib) = &self.library {
                if terminal.buffered_epochs > 0 {
                    if let Err(e) = lib.import(vec![options::display_path(&run_dir)]) {
                        self.log(format!("结果文件已保留，历史索引未写入：{e}"));
                    }
                }
            }
        }
        let mut d = self.data.lock().unwrap();
        d.state = terminal.state;
        if terminal.error.is_some() {
            d.error = terminal.error;
        }
    }

    fn log(&self, line: String) {
        let mut d = self.data.lock().unwrap();
        d.logs.push(json!({"time":Utc::now().to_rfc3339(),"line":line}));
        d.ends.logs += 1;
        if d.logs.len() > 500 {
            d.logs.remove(0);
        }
    }

    pub fn start(&self, request: LiveRequest) -> Result<String, String> {
        let prev_key = {
            let d = self.data.lock().unwrap();
            if matches!(d.state.as_str(), "starting" | "running" | "paused" | "stopping") {
                return Err("已有实时会话，请先停止".into());
            }
            d.session_key.clone()
        };
        let text = read_opt(&request.source_path)?;
        let values = parse_live_request_values(&request)?;
        let record_only = values.get("GNSS_PMode").is_some_and(|v| v == "0");
        if request.label.as_ref().is_some_and(|v| v.chars().count() > 512 || v.contains(['\r', '\n']))
            || request.station.as_ref().is_some_and(|v| v.chars().count() > 80 || v.contains(['\r', '\n']))
        {
            return Err("方案名须为 512 字以内、测站分组为 80 字以内的单行文字".into());
        }
        let reference = if record_only { None } else { reference(&values)? };
        let daemon = self.effective_daemon();
        let manifest = daemon.manifest()?;
        let builtin_antenna = manifest["capabilities"]["realtime_builtin_satellite_antenna"] == 1;

        let root = if request.output_dir.trim().is_empty() {
            self.root.clone()
        } else {
            let p = PathBuf::from(&request.output_dir);
            if !p.is_absolute() {
                return Err("会话目录须为绝对路径".into());
            }
            p
        };
        let id = uuid::Uuid::new_v4().to_string();
        let app_id = if prev_key.is_empty() { id.clone() } else { prev_key.clone() };
        let run = root.join(format!("live-{}-{id}", Utc::now().format("%Y%m%dT%H%M%S")));
        fs::create_dir_all(&run).map_err(|e| e.to_string())?;

        // Strip passwords and legacy process-only keys before writing live.opt on disk.
        let mut run_text = String::new();
        for line in text.lines() {
            let key =
                line.split_once('=').or_else(|| line.split_once(':')).map(|(k, _)| k.trim()).unwrap_or("");
            if key.starts_with("RTIE_")
                || key.starts_with("UPLOAD_")
                || key.starts_with("IPSCLIENT_")
                || key.to_ascii_lowercase().ends_with("password")
                || (builtin_antenna && key.eq_ignore_ascii_case("GNSS_ATXFile"))
            {
                continue;
            }
            run_text.push_str(line);
            run_text.push('\n');
        }
        run_text.push_str("\n# FINDYOU session overrides; credentials stay strictly in StreamPool memory.\n");
        for (k, v) in &request.values {
            if k.to_ascii_lowercase().ends_with("password") {
                continue;
            }
            if !builtin_antenna || !k.eq_ignore_ascii_case("GNSS_ATXFile") {
                run_text.push_str(&format!("{k} = {v};\n"));
            }
        }

        let config_path = Path::new(&request.source_path);
        let parent = config_path.parent().unwrap_or(Path::new("."));
        let repo = if parent.file_name().is_some_and(|n| n == "opt" || n == "Data") {
            parent.parent().unwrap_or(parent)
        } else {
            parent
        };
        if let Some(atx) = realtime_atx(&values, repo, builtin_antenna)? {
            run_text.push_str(&format!("GNSS_ATXFile = {atx};\n"));
        }
        run_text.push_str("GNSS_bOutputLOG = ON;\nRTIE_bSendSolDB = OFF;\nRTIE_bSiteInfoFromDB = OFF;\n");
        if record_only {
            run_text.push_str("GNSS_bRecordRTCM3 = ON;\nGNSS_bOutputLOG = OFF;\nGNSS_bOutputNMEA = OFF;\n");
        }
        let run_opt = run.join("live.opt");
        fs::write(&run_opt, &run_text).map_err(|e| e.to_string())?;
        fs::write(
            run.join("manifest.json"),
            serde_json::to_vec_pretty(&json!({
                "schemaVersion": 2,
                "id": id,
                "engineBuildId": manifest["build_id"],
                "protocols": manifest["protocols"],
                "sourceOptSha256": options::hash(config_path)?,
                "engineCommit": manifest["commit"],
                "clientSha256": manifest["client_sha256"],
                "productType": values.get("PRODUCT_NTRIP_Type"),
                "gatewayEnabled": false,
                "startedAt": Utc::now().to_rfc3339()
            }))
            .unwrap(),
        )
        .map_err(|e| e.to_string())?;

        // Ensure all referenced streams exist in StreamPool (preserving running state; new ones stay STOPPED).
        let want_record_raw = record_only
            || values.get("GNSS_bRecordRTCM3").is_some_and(|v| v.eq_ignore_ascii_case("ON") || v == "1");
        let extracted_roles = extract_opt_stream_roles(&values);
        let mut role_endpoints: Vec<(String, String)> = Vec::new();
        for (role, host, port, mount, user, pass, dt, fmt, req_mode) in &extracted_roles {
            let ep = canonical_endpoint(host, *port, mount);
            let _ = daemon.upsert_stream(&EngineStreamUpsert {
                id: String::new(),
                host: host.clone(),
                port: *port,
                mount: mount.clone(),
                account_id: None,
                user: (!user.is_empty()).then(|| user.clone()),
                pass: (!pass.is_empty()).then(|| pass.clone()),
                mask: if record_only { None } else { Some(dt.clone()) },
                format: Some(fmt.clone()),
                request_mode: req_mode.clone(),
                send_gga: None,
                lat: None,
                lon: None,
                record_raw: want_record_raw.then_some(true),
                autostart: false,
            })?;
            role_endpoints.push((role.clone(), ep));
        }

        let station = request.station.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| {
            values.get("ROVE_NTRIP_Mountpoint").cloned().unwrap_or_else(|| "未指定测站".into())
        });
        let config_name: String = config_path.file_name().unwrap_or_default().to_string_lossy().into();
        let label = request
            .label
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("{} · {}", config_name, &app_id[..app_id.len().min(6)]));

        if !record_only {
            let find_role_ep =
                |r: &str| role_endpoints.iter().find(|(role, _)| role == r).map(|(_, ep)| ep.clone());
            daemon.upsert_app(&EngineAppUpsert {
                id: app_id.clone(),
                station: station.clone(),
                label: label.clone(),
                opt_file: Some(run_opt),
                output_dir: run.clone(),
                rove: find_role_ep("ROVE"),
                base: find_role_ep("BASE"),
                product: find_role_ep("PRODUCT"),
                bias: find_role_ep("BIAS"),
                atmo: find_role_ep("ATMO"),
                storage_level: Some(1),
                focused: Some(true),
                autostart: true,
                overrides: Vec::new(),
            })?;
        }

        self.stop.store(false, Ordering::SeqCst);
        *self.cluster_origin.lock().unwrap() = reference;
        {
            let mut d = self.data.lock().unwrap();
            *d = LiveSnapshot {
                session_key: prev_key,
                label,
                station,
                source_path: options::display_path(config_path),
                analysis_config: results::config_summary(&run_text),
                state: "running".into(),
                solution_mode: if record_only {
                    "RECORD".into()
                } else if matches!(values.get("GNSS_PMode").map(String::as_str), Some("5" | "6")) {
                    "RTK".into()
                } else if values.get("GNSS_PMode").map(String::as_str) == Some("1") {
                    "SPP".into()
                } else {
                    "PPP".into()
                },
                log_version: 5,
                engine_build_id: manifest["build_id"].as_str().unwrap_or_default().into(),
                config_name,
                product_type: if record_only {
                    "RECORD".into()
                } else if matches!(values.get("GNSS_PMode").map(String::as_str), Some("5" | "6")) {
                    if values.get("GNSS_PMode").map(String::as_str) == Some("5") {
                        "RTD".into()
                    } else {
                        "RTK".into()
                    }
                } else if values.get("GNSS_PMode").map(String::as_str) == Some("1") {
                    "SPP".into()
                } else {
                    values.get("PRODUCT_NTRIP_Type").cloned().unwrap_or_else(|| "SSR".into())
                },
                id: id.clone(),
                started_at: Utc::now().to_rfc3339(),
                output_dir: options::display_path(&run),
                process_id: daemon.process_id(),
                engine_commit: manifest["commit"].as_str().unwrap_or("").into(),
                reference_xyz: reference,
                ..Default::default()
            };
        }

        let rt = self.clone();
        if record_only {
            thread::spawn(move || {
                rt.watch_record_session(run, role_endpoints);
            });
        } else {
            thread::spawn(move || {
                rt.watch_engine_app(app_id, run, None, None, true);
            });
        }
        Ok(id)
    }

    fn watch_record_session(&self, run_dir: PathBuf, role_endpoints: Vec<(String, String)>) {
        let daemon = self.effective_daemon();
        self.log("原始流录制会话已就绪（模式 0，不执行定位解算；关闭录制不会中断共享流）。".into());
        let raw_dir = daemon.raw_record_dir();
        loop {
            let stopping = self.stop.load(Ordering::SeqCst);
            if let Some(snap) = daemon.snapshot_if_running(Duration::from_millis(450)) {
                let hb = build_record_heartbeat(&snap, &role_endpoints);
                let files = collect_recording_files(&run_dir, &raw_dir, &role_endpoints);
                let mut d = self.data.lock().unwrap();
                d.process_id = daemon.process_id();
                d.heartbeat = hb;
                d.recording_files = files;
            }
            if stopping {
                let mut terminal = self.snapshot();
                terminal.state = "stopped".into();
                let _ = fs::write(
                    run_dir.join("session-summary.json"),
                    serde_json::to_vec_pretty(&terminal).unwrap_or_default(),
                );
                self.data.lock().unwrap().state = "stopped".into();
                break;
            }
            thread::sleep(Duration::from_millis(500));
        }
    }

    fn product_metric(&self, snapshot: &Value) {
        if let Some(metric) = results::product_metric(snapshot) {
            let mut d = self.data.lock().unwrap();
            // A replaced last row keeps its sequence number; deltas always resend the last held row.
            if d.product_history.last().is_some_and(|m| m["time"] == metric["time"]) {
                d.product_history.pop();
            } else {
                d.ends.products += 1;
            }
            d.product_history.push(metric);
            if d.product_history.len() > 3600 {
                d.product_history.remove(0);
            }
        }
    }
}

fn validate(v: &BTreeMap<String, String>) -> Result<(), String> {
    options::check_solver_options(v)?;
    let mode = v.get("GNSS_PMode").map(String::as_str).unwrap_or("");
    let record_only = mode == "0";
    let rtk = matches!(mode, "5" | "6");
    if mode == "4" {
        return Err("PPP-LEO 模式暂不支持".into());
    }
    if !record_only && !rtk && !matches!(mode, "1" | "2" | "3") {
        return Err("实时支持仅录制 / SPP / PPP / PPP-RTK / RTD / RTK".into());
    }
    let kind = v.get("PRODUCT_NTRIP_Type").map(String::as_str).unwrap_or("SSR");
    if !record_only && !rtk && mode != "1" && !matches!(kind, "SSR" | "HAS" | "B2B") {
        return Err("当前 PPP 引擎支持 SSR、HAS、B2B".into());
    }
    if !record_only && !rtk && mode != "1" && matches!(kind, "HAS" | "B2B") {
        for role in ["ROVE", "BIAS", "ATMO", "EPH"] {
            if role != "ROVE" && v.get(&format!("{role}_NTRIP_Mountpoint")).is_none_or(|s| s.is_empty()) {
                continue;
            }
            if v.get(&format!("{role}_NTRIP_DataType")).is_some_and(|s| {
                s.split('|').any(|p| ["ORB", "CLK", "CODE_OSB", "PHASE_OSB"].contains(&p.trim()))
            }) {
                return Err(format!("{kind} 不可混用 {role} 流的 SSR 改正；广播星历请选择 EPH"));
            }
        }
    }
    for role in ROLES {
        if !record_only
            && ((mode == "1" && !["ROVE", "EPH"].contains(role))
                || (rtk && !["ROVE", "BASE", "EPH"].contains(role))
                || (!rtk && mode != "1" && *role == "BASE"))
        {
            continue;
        }
        let mount = v.get(&format!("{role}_NTRIP_Mountpoint")).map(String::as_str).unwrap_or("");
        if record_only && mount.is_empty() {
            continue;
        }
        if ["BIAS", "ATMO", "EPH"].contains(role) && mount.is_empty() {
            continue;
        }
        let host = v.get(&format!("{role}_NTRIP_CasterHost")).filter(|s| !s.is_empty()).or_else(|| {
            if ["BIAS", "ATMO"].contains(role) {
                v.get("PRODUCT_NTRIP_CasterHost").filter(|s| !s.is_empty())
            } else if *role == "EPH" {
                v.get("PRODUCT_NTRIP_CasterHost")
                    .filter(|s| !s.is_empty())
                    .or_else(|| v.get("ROVE_NTRIP_CasterHost").filter(|s| !s.is_empty()))
            } else {
                None
            }
        });
        if host.is_none_or(|s| s.is_empty()) || mount.is_empty() {
            return Err(format!("请填写 {role} 地址和挂载点"));
        }
        if v.get(&format!("{role}_NTRIP_Port")).and_then(|s| s.parse::<u16>().ok()).is_none_or(|p| p == 0) {
            return Err(format!("{role} 端口须为 1–65535"));
        }
    }
    if record_only
        && ROLES.iter().all(|r| v.get(&format!("{r}_NTRIP_Mountpoint")).is_none_or(|s| s.is_empty()))
    {
        return Err("仅录制模式至少配置一路挂载点".into());
    }
    if let Some(sample) = v.get("GNSS_RoveSampleTime").filter(|_| !record_only) {
        if sample.parse::<f64>().ok().filter(|n| n.is_finite() && *n > 0. && *n <= 3600.).is_none() {
            return Err("采样间隔须大于 0 且不超过 3600 秒".into());
        }
    }
    Ok(())
}

fn recording_files(run: &Path) -> Vec<RecordingFile> {
    let mut files = Vec::new();
    let Ok(entries) = fs::read_dir(run) else {
        return files;
    };
    for entry in entries.flatten() {
        let directory = entry.path();
        if !directory.is_dir() || !entry.file_name().to_string_lossy().starts_with("SESSION_") {
            continue;
        }
        let Ok(children) = fs::read_dir(directory) else {
            continue;
        };
        for file in children.flatten() {
            let path = file.path();
            if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("rtcm3")) {
                continue;
            }
            let Ok(meta) = file.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let name = file.file_name().to_string_lossy().to_string();
            let prefix = name.split('_').next().unwrap_or("");
            let role = if prefix == "PROD" { "PRODUCT" } else { prefix }.to_string();
            if ROLES.contains(&role.as_str()) {
                files.push(RecordingFile {
                    name,
                    path: options::display_path(&path),
                    role,
                    bytes: meta.len(),
                });
            }
        }
    }
    files.sort_by(|a, b| a.name.cmp(&b.name));
    files
}

fn collect_recording_files(
    run: &Path,
    raw_dir: &Path,
    role_endpoints: &[(String, String)],
) -> Vec<RecordingFile> {
    let mut files = recording_files(run);
    if let Ok(entries) = fs::read_dir(raw_dir) {
        let prefixes: Vec<(String, String)> = role_endpoints
            .iter()
            .map(|(role, ep)| (role.clone(), format!("{}_", safe_engine_token(ep, "STREAM"))))
            .collect();
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("rtcm3")) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            for (role, pfx) in &prefixes {
                if name.starts_with(pfx) {
                    files.push(RecordingFile {
                        name: name.clone(),
                        path: options::display_path(&path),
                        role: role.clone(),
                        bytes: meta.len(),
                    });
                    break;
                }
            }
        }
    }
    files.sort_by(|a, b| a.name.cmp(&b.name));
    files
}

#[tauri::command]
pub fn create_live_document(
    values: BTreeMap<String, String>,
    paths: tauri::State<'_, crate::paths::RuntimePaths>,
) -> Result<LiveDocument, String> {
    validate(&values)?;
    if values.iter().any(|(k, v)| !allowed(k) || v.contains([';', '\r', '\n']) || v.len() > 1024) {
        return Err("实时配置字段或值无效".into());
    }
    let dir = Path::new(&paths.root).join("config/realtime-drafts");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("manual-{}.opt", uuid::Uuid::new_v4()));
    let text = values.iter().map(|(k, v)| format!("{k} = {v};\n")).collect::<String>();
    fs::write(&path, text).map_err(|e| e.to_string())?;
    Ok(LiveDocument {
        source_path: options::display_path(&path), name: "手动实时配置.opt".into(), values
    })
}

fn reference(values: &BTreeMap<String, String>) -> Result<Option<[f64; 3]>, String> {
    let Some(text) = values.get("GNSS_RefPoss").filter(|s| !s.trim().is_empty()) else {
        return Ok(None);
    };
    let v: Vec<f64> = text
        .split(|c: char| c == ',' || c.is_whitespace())
        .filter(|s| !s.is_empty())
        .map(str::parse)
        .collect::<Result<_, _>>()
        .map_err(|_| "参考坐标需要三个 ECEF 数值")?;
    if v == [0., 0., 0.] {
        return Ok(None);
    }
    if v.len() != 3 || v.iter().any(|n| !n.is_finite()) || v.iter().map(|n| n * n).sum::<f64>().sqrt() < 1e6 {
        return Err("参考坐标需要有效 ECEF XYZ，单位米".into());
    }
    Ok(Some([v[0], v[1], v[2]]))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn record_only_accepts_any_configured_role_and_requires_one_valid_endpoint() {
        let mut v=options::parse("GNSS_PMode=0;\nPRODUCT_NTRIP_CasterHost=127.0.0.1;\nPRODUCT_NTRIP_Port=2101;\nPRODUCT_NTRIP_Mountpoint=raw;\nPRODUCT_NTRIP_Type=HAS;\nGNSS_RoveSampleTime=0;");
        assert!(validate(&v).is_ok());
        v.insert("PRODUCT_NTRIP_Port".into(), "65536".into());
        assert!(validate(&v).is_err());
        v.insert("PRODUCT_NTRIP_Mountpoint".into(), "".into());
        assert!(validate(&v).is_err());
    }
    #[test]
    fn recording_files_stay_in_session_and_survive_overview() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../runtime/cache/test-recording")
            .join(uuid::Uuid::new_v4().to_string());
        let session = root.join("SESSION_test");
        fs::create_dir_all(&session).unwrap();
        fs::write(session.join("PROD_mount_epoch.rtcm3"), [1, 2, 3]).unwrap();
        fs::write(session.join("ROVE_mount_epoch.rtcm3"), [4, 5]).unwrap();
        fs::write(session.join("ROVE_not_raw.log"), "log").unwrap();
        fs::write(root.join("ROVE_outside.rtcm3"), "outside").unwrap();
        let files = recording_files(&root);
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].role, "PRODUCT");
        assert_eq!(files[0].bytes, 3);
        let runtime = RealtimeRuntime::new(PathBuf::new(), root);
        runtime.data.lock().unwrap().recording_files = files;
        assert_eq!(runtime.summary().recording_files.len(), 2);
    }
    #[test]
    fn realtime_aliases_keep_assignment_order_and_exclude_gateway() {
        let values=imported_values("HAS_NTRIP_CasterHost = first;\nPRODUCT_NTRIP_Type = SSR;\nRTIE_Gateway_Token = private;\nION_NTRIP_Mountpoint = ion;\nGNSS_ProductFormat = 2;");
        assert_eq!(values["PRODUCT_NTRIP_Type"], "B2B");
        assert_eq!(values["PRODUCT_NTRIP_CasterHost"], "first");
        assert_eq!(values["ATMO_NTRIP_Mountpoint"], "ion");
        assert!(!values.contains_key("RTIE_Gateway_Token"));
    }
    #[test]
    fn optional_mountpoint_and_supported_sources() {
        let mut v=options::parse("GNSS_PMode=2;\nROVE_NTRIP_CasterHost=127.0.0.1;\nROVE_NTRIP_Port=2101;\nROVE_NTRIP_Mountpoint=obs;\nPRODUCT_NTRIP_CasterHost=127.0.0.1;\nPRODUCT_NTRIP_Port=2101;\nPRODUCT_NTRIP_Mountpoint=prod;\nATMO_NTRIP_CasterHost=unused;");
        assert!(validate(&v).is_ok());
        v.insert("PRODUCT_NTRIP_Type".into(), "CLAS".into());
        assert!(validate(&v).is_err());
        v.insert("PRODUCT_NTRIP_Type".into(), "HAS".into());
        assert!(validate(&v).is_ok());
        v.insert("GNSS_RefPoss".into(), "6378137,0,0".into());
        assert_eq!(reference(&v).unwrap(), Some([6378137., 0., 0.]));
        v.insert("GNSS_RefPoss".into(), "1,2,3".into());
        assert!(reference(&v).is_err());
    }
    #[test]
    fn rtk_requires_its_own_base_and_does_not_require_ppp_products() {
        let mut v=options::parse("GNSS_PMode=6;\nROVE_NTRIP_CasterHost=127.0.0.1;\nROVE_NTRIP_Port=2101;\nROVE_NTRIP_Mountpoint=rover;\nPRODUCT_NTRIP_Type=unused;");
        assert!(validate(&v).unwrap_err().contains("BASE"));
        v.extend(options::parse(
            "BASE_NTRIP_CasterHost=127.0.0.1;\nBASE_NTRIP_Port=2102;\nBASE_NTRIP_Mountpoint=base;",
        ));
        for mode in ["5", "6"] {
            v.insert("GNSS_PMode".into(), mode.into());
            assert!(validate(&v).is_ok());
        }
        v.insert("BASE_NTRIP_Port".into(), "0".into());
        assert!(validate(&v).is_err());
    }
    #[test]
    fn eph_stream_slot_works_in_ppp_spp_and_rtk_with_host_inheritance() {
        let ppp = options::parse(
            "GNSS_PMode=2;\nROVE_NTRIP_CasterHost=127.0.0.1;\nROVE_NTRIP_Port=2101;\nROVE_NTRIP_Mountpoint=obs;\nPRODUCT_NTRIP_CasterHost=127.0.0.2;\nPRODUCT_NTRIP_Port=2101;\nPRODUCT_NTRIP_Mountpoint=ssr;\nEPH_NTRIP_Port=2101;\nEPH_NTRIP_Mountpoint=BCEP00BKG0;\nEPH_NTRIP_DataType=EPH;",
        );
        assert!(validate(&ppp).is_ok());
        let extracted = extract_opt_stream_roles(&ppp);
        let eph = extracted.iter().find(|r| r.0 == "EPH").expect("EPH role extracted");
        assert_eq!(eph.1, "127.0.0.2");
        assert_eq!(eph.3, "BCEP00BKG0");
        assert_eq!(eph.6, "EPH");

        let spp = options::parse(
            "GNSS_PMode=1;\nROVE_NTRIP_CasterHost=127.0.0.3;\nROVE_NTRIP_Port=2101;\nROVE_NTRIP_Mountpoint=obs;\nEPH_NTRIP_Port=2101;\nEPH_NTRIP_Mountpoint=BCEP00BKG0;",
        );
        assert!(validate(&spp).is_ok());
        let extracted_spp = extract_opt_stream_roles(&spp);
        assert_eq!(extracted_spp.len(), 2);
        assert_eq!(extracted_spp[1].0, "EPH");
        assert_eq!(extracted_spp[1].1, "127.0.0.3");
    }
}

impl RealtimeRuntime {
    pub fn satellites(&self, run_id: &str) -> Result<Value, String> {
        let (id, state, directory) = {
            let d = self.data.lock().unwrap();
            (d.id.clone(), d.state.clone(), d.output_dir.clone())
        };
        if id != run_id || directory.is_empty() {
            return Err("会话已改变".into());
        }
        if !matches!(state.as_str(), "running" | "paused") {
            return Ok(Value::Null);
        }
        let capability: Value = serde_json::from_slice(
            &fs::read(self.engine_dir.join("manifest.json")).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        if capability["capabilities"]["satellite_snapshot"] != SATELLITE_SNAPSHOT {
            return Err("此引擎不支持卫星快照".into());
        }
        let file = Path::new(&directory).join("satellites.json");
        let Ok(meta) = fs::metadata(&file) else {
            return Ok(Value::Null);
        };
        if meta.len() > 262144 {
            return Err("卫星快照超过大小限制".into());
        }
        use std::io::Read;
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        fs::File::open(file)
            .map_err(|e| e.to_string())?
            .take(262145)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() > 262144 {
            return Err("卫星快照超过大小限制".into());
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        validate_satellite_snapshot(&value)?;
        Ok(value)
    }
}

/// Engine capability for `IPSClient_SatelliteFile` (snapshot schemaVersion 2). Each run writes into its own
/// directory, so the snapshot carries no run id.
const SATELLITE_SNAPSHOT: u64 = 3;
fn validate_satellite_snapshot(value: &Value) -> Result<(), String> {
    if value["schemaVersion"] != 2
        || value["sequence"].as_u64().is_none_or(|n| n == 0)
        || value["week"].as_u64().is_none_or(|n| n > 9999)
        || value["publishedAt"].as_i64().is_none_or(|n| n <= 0 || n > Utc::now().timestamp() + 10)
        || value["tow"].as_f64().is_none_or(|v| !v.is_finite() || !(0.0..604800.0).contains(&v))
    {
        return Err("卫星快照版本、会话或历元无效".into());
    }
    let rows = value["satellites"].as_array().ok_or("卫星快照缺少列表")?;
    if rows.len() > 512 {
        return Err("卫星数量超限".into());
    }
    let mut seen = std::collections::HashSet::new();
    for row in rows {
        let prn = row["prn"].as_str().ok_or("无效 PRN")?;
        if prn.len() != 3
            || !matches!(prn.as_bytes()[0], b'G' | b'C' | b'E' | b'R' | b'J')
            || !prn.as_bytes()[1..].iter().all(u8::is_ascii_digit)
            || !seen.insert(prn)
        {
            return Err("无效或重复 PRN".into());
        }
        for (key, min, max) in [("azimuth", 0., 360.), ("elevation", 0., 90.)] {
            if !row[key].is_null() && row[key].as_f64().is_none_or(|v| !v.is_finite() || v < min || v > max) {
                return Err("无效卫星角度".into());
            }
        }
        let system = match prn.as_bytes()[0] {
            b'G' => "GPS",
            b'C' => "BDS",
            b'E' => "GAL",
            b'R' => "GLO",
            b'J' => "QZSS",
            _ => return Err("无效星座前缀".into()),
        };
        if row["system"] != system || (!row["used"].is_null() && !row["used"].is_boolean()) {
            return Err("无效星座或参与状态".into());
        }
        for key in ["fixed", "hasOC", "hasPhaseBias", "hasIono", "hasBase"] {
            if !row[key].is_null() && !row[key].is_boolean() {
                return Err("无效卫星诊断布尔标志".into());
            }
        }
        if !row["status"].is_null()
            && row["status"].as_str().is_none_or(|s| {
                ![
                    "fixed",
                    "float",
                    "code",
                    "spp",
                    "excluded",
                    "unhealthy",
                    "low_elev",
                    "no_base",
                    "no_product",
                    "no_ephemeris",
                    "no_antenna",
                    "low_snr",
                    "rejected",
                    "unused",
                ]
                .contains(&s)
            })
        {
            return Err("无效卫星诊断状态".into());
        }
        let signals = row["signals"].as_array().ok_or("无效卫星信号列表")?;
        if signals.len() > 16 {
            return Err("卫星信号数量超限".into());
        }
        let mut slots = std::collections::HashSet::new();
        for signal in signals {
            if signal["slot"].as_u64().is_none_or(|n| n > 15 || !slots.insert(n))
                || signal["band"].as_str().is_none_or(|s| {
                    s.is_empty() || s.len() > 12 || !s.bytes().all(|c| c.is_ascii_alphanumeric())
                })
                || signal["signal"]
                    .as_str()
                    .is_none_or(|s| s.len() != 2 || !s.bytes().all(|c| c.is_ascii_alphanumeric()))
                || (!signal["used"].is_null() && !signal["used"].is_boolean())
                || (!signal["cn0"].is_null()
                    && signal["cn0"].as_f64().is_none_or(|n| !n.is_finite() || !(0.0..=100.0).contains(&n)))
            {
                return Err("无效卫星频点或载噪比".into());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod satellite_tests {
    use super::*;
    #[test]
    fn rejects_partial_old_and_invalid_signal_snapshots() {
        let valid = json!({"schemaVersion":2,"sequence":1,"week":2440,"tow":100.,"publishedAt":Utc::now().timestamp(),"satellites":[{"prn":"G01","system":"GPS","azimuth":null,"elevation":null,"used":null,"signals":[{"slot":0,"band":"L1","signal":"1C","cn0":null,"used":null}]}]});
        assert!(validate_satellite_snapshot(&valid).is_ok());
        let mut v = valid.clone();
        v["schemaVersion"] = json!(1);
        assert!(validate_satellite_snapshot(&v).is_err());
        let mut v = valid.clone();
        v["satellites"][0]["signals"][0]["cn0"] = json!(999.);
        assert!(validate_satellite_snapshot(&v).is_err());
        let mut v = valid.clone();
        v["satellites"][0]["system"] = json!("BDS");
        assert!(validate_satellite_snapshot(&v).is_err());
        let mut v = valid.clone();
        v["satellites"].as_array_mut().unwrap().push(valid["satellites"][0].clone());
        assert!(validate_satellite_snapshot(&v).is_err());
        assert!(validate_satellite_snapshot(&json!({"schemaVersion":2})).is_err());
    }
    #[test]
    fn accepts_rtk_satellite_snapshot_with_has_base_and_no_base_status() {
        let rtk = json!({
            "schemaVersion": 2,
            "sequence": 12,
            "week": 2447,
            "tow": 32955.0,
            "publishedAt": Utc::now().timestamp(),
            "satellites": [
                {
                    "prn": "G05",
                    "system": "GPS",
                    "used": true,
                    "azimuth": 128.4,
                    "elevation": 52.1,
                    "fixed": true,
                    "hasOC": null,
                    "hasPhaseBias": null,
                    "hasIono": null,
                    "hasBase": true,
                    "status": "fixed",
                    "signals": [{"slot": 0, "band": "L1", "signal": "1C", "used": true, "cn0": 46.5}]
                },
                {
                    "prn": "C38",
                    "system": "BDS",
                    "used": false,
                    "azimuth": 210.0,
                    "elevation": 18.5,
                    "fixed": false,
                    "hasOC": null,
                    "hasPhaseBias": null,
                    "hasIono": null,
                    "hasBase": false,
                    "status": "no_base",
                    "signals": [{"slot": 0, "band": "B1I", "signal": "2I", "used": false, "cn0": 39.0}]
                }
            ]
        });
        assert!(validate_satellite_snapshot(&rtk).is_ok());
    }
}
