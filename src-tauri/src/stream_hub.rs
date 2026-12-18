//! BNC-style multi-account NTRIP Stream Hub and 512-station `IPSClient --engine` coordinator.
//!
//! Invariants:
//! - Each enabled upstream `(host, port, mountpoint)` opens AT MOST ONE external TCP socket inside
//!   the single `IPSClient --engine` `StreamPool`, shared zero-network-copy across all `SolverPool` `GNSSApp`s.
//! - Stream ingestion (`StreamPool`) and positioning solvers (`SolverPool`) are strictly decoupled:
//!   stopping/pausing/resetting a solver never closes any stream, and starting a solver never implicitly
//!   starts a `STOPPED` stream without user confirmation.
//! - Passwords NEVER go to plaintext config files, `.opt` files, logs, or UI snapshots;
//!   on Windows they are optionally remembered locally via DPAPI (`stream-hub.secrets.bin`) bound to the current user.

use crate::{
    engine_daemon::{
        canonical_endpoint, classify_stream_health, extract_opt_stream_roles, parse_observed_types,
        split_canonical_endpoint, EngineAppMetrics, EngineAppUpsert, EngineDaemon, EngineStreamMetrics,
        EngineStreamUpsert, StoppedStreamPromptItem,
    },
    live_hub::LiveHub,
    native::capacity::LIMITS,
    ntrip::{self, Mountpoint},
    ntrip_transport, options,
    realtime::{LiveRequest, RealtimeRuntime},
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime},
};

const DEFAULT_RETENTION_DAYS: u32 = 3;
const CASTER_BURST_TOKENS: u32 = 2;
const CASTER_BURST_STEP_MS: u64 = 800;
const CASTER_PACED_STEP_MS: u64 = 4800;

#[derive(Clone, Debug)]
struct CasterPacer {
    next_slot: Instant,
    burst_tokens: u32,
    last_activity: Instant,
    quiet_until: Option<Instant>,
}

impl CasterPacer {
    fn new(now: Instant) -> Self {
        Self { next_slot: now, burst_tokens: CASTER_BURST_TOKENS, last_activity: now, quiet_until: None }
    }
}

fn default_user_backup_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from).map(|p| p.join("FINDU/config"))
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
            .map(|p| p.join("findu"))
    }
}

fn is_nonempty_hub_config(c: &PersistedHubConfig) -> bool {
    !c.accounts.is_empty() || !c.streams.is_empty() || c.groups.iter().any(|g| !g.instances.is_empty())
}

fn read_decrypted_secrets(path: &Path) -> HashMap<String, String> {
    fs::read(path)
        .ok()
        .and_then(|cipher| dpapi::unprotect(&cipher).ok())
        .and_then(|plain| serde_json::from_slice::<HashMap<String, String>>(&plain).ok())
        .unwrap_or_default()
}

fn account_has_credentials(acc: &StoredAccount, secrets: &HashMap<String, String>) -> bool {
    acc.user.is_empty() || secrets.get(&acc.id).is_some_and(|pw| !pw.is_empty())
}

mod dpapi {
    #[cfg(windows)]
    pub fn protect(plain: &[u8]) -> Result<Vec<u8>, String> {
        use std::ptr::{null, null_mut};
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Cryptography::{
            CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };
        let mut in_blob =
            CRYPT_INTEGER_BLOB { cbData: plain.len() as u32, pbData: plain.as_ptr() as *mut u8 };
        let mut out_blob = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
        let ok = unsafe {
            CryptProtectData(
                &mut in_blob,
                null(),
                null(),
                null_mut(),
                null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 {
            return Err("DPAPI 加密失败".into());
        }
        let bytes = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) }.to_vec();
        unsafe {
            LocalFree(out_blob.pbData as *mut core::ffi::c_void);
        }
        Ok(bytes)
    }

    #[cfg(not(windows))]
    pub fn protect(_plain: &[u8]) -> Result<Vec<u8>, String> {
        Err("unsupported".into())
    }

    #[cfg(windows)]
    pub fn unprotect(cipher: &[u8]) -> Result<Vec<u8>, String> {
        use std::ptr::{null, null_mut};
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Cryptography::{
            CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };
        let mut in_blob =
            CRYPT_INTEGER_BLOB { cbData: cipher.len() as u32, pbData: cipher.as_ptr() as *mut u8 };
        let mut out_blob = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
        let ok = unsafe {
            CryptUnprotectData(
                &mut in_blob,
                null_mut(),
                null(),
                null_mut(),
                null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 {
            return Err("DPAPI 解密失败".into());
        }
        let bytes = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) }.to_vec();
        unsafe {
            LocalFree(out_blob.pbData as *mut core::ffi::c_void);
        }
        Ok(bytes)
    }

    #[cfg(not(windows))]
    pub fn unprotect(_cipher: &[u8]) -> Result<Vec<u8>, String> {
        Err("unsupported".into())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NtripAccountInput {
    pub id: Option<String>,
    pub label: String,
    pub caster_host: String,
    pub caster_port: u16,
    #[serde(default)]
    pub pool_tag: Option<String>,
    pub user: String,
    #[serde(default)]
    pub password: Option<String>,
    pub max_streams: u32,
    pub enabled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredAccount {
    id: String,
    label: String,
    caster_host: String,
    caster_port: u16,
    pool_tag: String,
    user: String,
    max_streams: u32,
    enabled: bool,
}

#[derive(Clone, Debug, Default)]
struct AccountRuntime {
    bps: f64,
    bytes_total: u64,
    auth_failures: u32,
    last_error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NtripAccountView {
    pub id: String,
    pub label: String,
    pub caster_host: String,
    pub caster_port: u16,
    pub pool_tag: String,
    pub user: String,
    pub has_password: bool,
    pub max_streams: u32,
    pub enabled: bool,
    pub active_streams: u32,
    pub bps: f64,
    pub bytes_total: u64,
    pub auth_failures: u32,
    pub last_error: Option<String>,
}

fn default_stream_format() -> String {
    "AUTO".into()
}

fn normalize_stream_format(_raw: Option<&str>) -> String {
    "AUTO".into()
}

fn normalize_request_mode(raw: Option<&str>) -> Option<String> {
    match raw.map(str::trim).unwrap_or("").to_ascii_uppercase().as_str() {
        "V1" | "1" => Some("V1".into()),
        "V2" | "2" => Some("V2".into()),
        _ => None,
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubStreamInput {
    pub id: Option<String>,
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub roles: Vec<String>,
    pub caster_host: String,
    pub caster_port: u16,
    pub mountpoint: String,
    #[serde(default)]
    pub account_id: Option<String>,
    #[serde(default)]
    pub anonymous: Option<bool>,
    #[serde(default)]
    pub nmea: Option<bool>,
    #[serde(default)]
    pub details: Option<String>,
    /// Retained for IPC payload compatibility; connectivity probe auto-detects wire protocols.
    #[allow(dead_code)]
    #[serde(default)]
    pub format: Option<String>,
    pub data_type: String,
    #[serde(default)]
    pub product_type: Option<String>,
    #[serde(default)]
    pub request_mode: Option<String>,
    #[serde(default)]
    pub station_code: Option<String>,
    #[serde(default)]
    pub country: Option<String>,
    #[serde(default)]
    pub continent: Option<String>,
    #[serde(default)]
    pub latitude: Option<f64>,
    #[serde(default)]
    pub longitude: Option<f64>,
    #[serde(default)]
    pub record_raw: Option<bool>,
    pub enabled: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredStream {
    id: String,
    name: String,
    kind: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    roles: Vec<String>,
    caster_host: String,
    caster_port: u16,
    mountpoint: String,
    account_id: Option<String>,
    anonymous: bool,
    #[serde(default)]
    nmea: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    details: String,
    #[serde(default = "default_stream_format")]
    format: String,
    data_type: String,
    product_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    request_mode: Option<String>,
    station_code: String,
    country: String,
    continent: String,
    latitude: Option<f64>,
    longitude: Option<f64>,
    #[serde(default)]
    record_raw: bool,
    enabled: bool,
}

struct StreamRuntime {
    active: bool,
    state: String,
    active_account_id: Option<String>,
    bps: f64,
    bytes_total: u64,
    frames_total: u64,
    reconnects: u32,
    last_arrival_unix: i64,
    arp_xyz: Option<[f64; 3]>,
    antenna: String,
    recording: bool,
    observed_messages: BTreeSet<u32>,
    observed_ssr_subtypes: BTreeSet<u32>,
    last_error: Option<String>,
}

impl Default for StreamRuntime {
    fn default() -> Self {
        Self {
            active: false,
            state: "idle".into(),
            active_account_id: None,
            bps: 0.0,
            bytes_total: 0,
            frames_total: 0,
            reconnects: 0,
            last_arrival_unix: 0,
            arp_xyz: None,
            antenna: String::new(),
            recording: false,
            observed_messages: BTreeSet::new(),
            observed_ssr_subtypes: BTreeSet::new(),
            last_error: None,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubStreamView {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub roles: Vec<String>,
    pub caster_host: String,
    pub caster_port: u16,
    pub mountpoint: String,
    pub account_id: Option<String>,
    pub active_account_id: Option<String>,
    pub active_account_label: Option<String>,
    pub anonymous: bool,
    pub nmea: bool,
    pub format: String,
    pub data_type: String,
    pub product_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_mode: Option<String>,
    pub station_code: String,
    pub country: String,
    pub continent: String,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arp_xyz: Option<[f64; 3]>,
    pub antenna: String,
    pub record_raw: bool,
    pub enabled: bool,
    pub state: String,
    pub subscribers: usize,
    pub solver_ref_count: usize,
    pub bps: f64,
    pub bytes_total: u64,
    pub frames_total: u64,
    pub reconnects: u32,
    pub last_arrival_unix: i64,
    pub observed_messages: Vec<u32>,
    pub details: String,
    pub observed_ssr_subtypes: Vec<u32>,
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenHubPathResult {
    pub path: String,
    pub found_file: bool,
}

fn default_tier_str() -> String {
    "DEFAULT".into()
}

fn normalize_tier(raw: &str, allowed: &[&str]) -> &'static str {
    let up = raw.trim().to_ascii_uppercase();
    for a in allowed {
        if *a == up {
            return match *a {
                "SURVEY" => "SURVEY",
                "NAVIGATION" => "NAVIGATION",
                "HANDHELD" => "HANDHELD",
                "STATIC" => "STATIC",
                "SMOOTH" => "SMOOTH",
                "VEHICLE" => "VEHICLE",
                "AGILE" => "AGILE",
                "LAND" => "LAND",
                "AIR" => "AIR",
                "OPEN" => "OPEN",
                "OBSTRUCTED" => "OBSTRUCTED",
                _ => "DEFAULT",
            };
        }
    }
    "DEFAULT"
}

fn sanitize_dir_token(raw: &str, max_len: usize) -> String {
    let mut out = String::new();
    let mut last_sep = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') {
            out.push(ch);
            last_sep = false;
        } else if !last_sep && !out.is_empty() {
            out.push('_');
            last_sep = true;
        }
        if out.len() >= max_len {
            break;
        }
    }
    out.trim_matches('_').to_string()
}

fn instance_dir_tag(inst_id: &str) -> String {
    let stripped = inst_id.strip_prefix("inst-").unwrap_or(inst_id);
    if !stripped.is_empty() && stripped.len() <= 10 && stripped.chars().all(|c| c.is_ascii_alphanumeric()) {
        return stripped.to_string();
    }
    use sha2::{Digest, Sha256};
    let h = Sha256::digest(inst_id.as_bytes());
    format!("{:02x}{:02x}{:02x}{:02x}", h[0], h[1], h[2], h[3])
}

fn readable_instance_dir_name(station: &str, label: &str, inst_id: &str) -> String {
    let st = sanitize_dir_token(station, 24);
    let lb = sanitize_dir_token(label, 40);
    let tag = instance_dir_tag(inst_id);
    let mut parts = Vec::new();
    if !lb.is_empty() && !st.is_empty() && lb.to_ascii_lowercase().starts_with(&st.to_ascii_lowercase()) {
        parts.push(lb);
    } else {
        if !st.is_empty() {
            parts.push(st.clone());
        }
        if !lb.is_empty() && !lb.eq_ignore_ascii_case(&st) {
            parts.push(lb);
        }
    }
    parts.push(tag);
    parts.join("__")
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubBatchHistoryItem {
    pub group_id: String,
    pub instance_id: String,
    pub label: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubBatchHistoryResult {
    pub paths: Vec<String>,
    pub skipped: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSolverProfile {
    pub mode: String,
    #[serde(default)]
    pub ar_mode: Option<String>,
    pub motion: String,
    #[serde(default = "default_tier_str")]
    pub obs_quality: String,
    #[serde(default)]
    pub dynamics: String,
    #[serde(default = "default_tier_str")]
    pub domain: String,
    #[serde(default = "default_tier_str")]
    pub environment: String,
    pub systems: String,
    pub elev_mask_deg: f64,
    pub sample_interval_sec: f64,
    pub ssr_code_osb: bool,
    #[serde(default)]
    pub base_opt_path: Option<String>,
    #[serde(default)]
    pub atx_file_path: Option<String>,
}

impl HubSolverProfile {
    pub fn effective_dynamics(&self) -> &'static str {
        if !self.dynamics.trim().is_empty() {
            normalize_tier(&self.dynamics, options::DYNAMICS_VALUES)
        } else if self.motion.eq_ignore_ascii_case("static") {
            "STATIC"
        } else {
            "DEFAULT"
        }
    }

    pub fn effective_ar_mode(&self) -> &'static str {
        if let Some(ar) = self.ar_mode.as_deref() {
            match ar.trim() {
                "0" => return "0",
                "1" => return "1",
                "2" => return "2",
                "3" => return "3",
                _ => {}
            }
        }
        match self.mode.as_str() {
            "SPP" | "RTD" | "PPP" => "0",
            _ => "2",
        }
    }
}

impl Default for HubSolverProfile {
    fn default() -> Self {
        Self {
            mode: "PPP".into(),
            ar_mode: Some("2".into()),
            motion: "static".into(),
            obs_quality: "DEFAULT".into(),
            dynamics: "STATIC".into(),
            domain: "DEFAULT".into(),
            environment: "DEFAULT".into(),
            systems: "G,E,C,J".into(),
            elev_mask_deg: 10.0,
            sample_interval_sec: 1.0,
            ssr_code_osb: false,
            base_opt_path: None,
            atx_file_path: None,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubInstanceInput {
    pub id: Option<String>,
    pub station: String,
    pub label: String,
    pub obs_stream_id: String,
    #[serde(default)]
    pub base_obs_stream_id: Option<String>,
    #[serde(default)]
    pub product_stream_id: Option<String>,
    #[serde(default)]
    pub bias_stream_id: Option<String>,
    #[serde(default)]
    pub atmo_stream_id: Option<String>,
    #[serde(default)]
    pub profile_override: Option<HubSolverProfile>,
    #[serde(default)]
    pub reference_xyz: Option<[f64; 3]>,
    #[serde(default)]
    pub base_xyz: Option<[f64; 3]>,
    #[serde(default)]
    pub latitude: Option<f64>,
    #[serde(default)]
    pub longitude: Option<f64>,
    #[serde(default)]
    pub country: Option<String>,
    #[serde(default)]
    pub continent: Option<String>,
    #[serde(default)]
    pub storage_level_override: Option<u8>,
    pub enabled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredInstance {
    id: String,
    station: String,
    label: String,
    obs_stream_id: String,
    base_obs_stream_id: Option<String>,
    product_stream_id: Option<String>,
    bias_stream_id: Option<String>,
    atmo_stream_id: Option<String>,
    profile_override: Option<HubSolverProfile>,
    reference_xyz: Option<[f64; 3]>,
    #[serde(default)]
    base_xyz: Option<[f64; 3]>,
    latitude: Option<f64>,
    longitude: Option<f64>,
    country: String,
    continent: String,
    storage_level_override: Option<u8>,
    enabled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubGroupInput {
    pub id: Option<String>,
    pub name: String,
    pub color: String,
    #[serde(default)]
    pub default_product_stream_id: Option<String>,
    #[serde(default)]
    pub default_bias_stream_id: Option<String>,
    #[serde(default)]
    pub default_atmo_stream_id: Option<String>,
    #[serde(default)]
    pub default_eph_stream_id: Option<String>,
    #[serde(default)]
    pub default_base_obs_stream_id: Option<String>,
    pub default_profile: HubSolverProfile,
    pub storage_level: u8,
    pub retention_days: u32,
    pub worker_threads: u32,
    pub instances: Vec<HubInstanceInput>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredGroup {
    id: String,
    name: String,
    color: String,
    default_product_stream_id: Option<String>,
    default_bias_stream_id: Option<String>,
    default_atmo_stream_id: Option<String>,
    default_eph_stream_id: Option<String>,
    default_base_obs_stream_id: Option<String>,
    default_profile: HubSolverProfile,
    storage_level: u8,
    retention_days: u32,
    worker_threads: u32,
    instances: Vec<StoredInstance>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedHubConfig {
    #[serde(default = "default_retention")]
    retention_days: u32,
    #[serde(default = "default_sol_retention")]
    sol_retention_days: u32,
    #[serde(default)]
    accounts: Vec<StoredAccount>,
    #[serde(default)]
    streams: Vec<StoredStream>,
    #[serde(default)]
    groups: Vec<StoredGroup>,
}

fn default_retention() -> u32 {
    DEFAULT_RETENTION_DAYS
}

fn default_sol_retention() -> u32 {
    30
}

#[derive(Clone, Debug, Default)]
struct InstanceLiveSummary {
    active: bool,
    paused: bool,
    wait_reason: Option<String>,
    q: i32,
    ar_code: i32,
    week: i32,
    tow: f64,
    epochs: u64,
    x: Option<f64>,
    y: Option<f64>,
    z: Option<f64>,
    hdop: Option<f64>,
    vdop: Option<f64>,
    obs_sats: i32,
    used_sats: i32,
    fixed_sats: i32,
    iono_sats: i32,
    ratio: Option<f64>,
    atmo_age: Option<f64>,
    last_arrival_unix: i64,
    last_solved_unix: i64,
    error: Option<String>,
    log_path: Option<String>,
}

struct GroupRuntime {
    state: String,
    process_id: Option<u32>,
    error: Option<String>,
    alive: Arc<AtomicBool>,
    instance_summaries: HashMap<String, InstanceLiveSummary>,
    instance_dirs: HashMap<String, (PathBuf, PathBuf, Option<(PathBuf, u64)>)>,
}

impl Default for GroupRuntime {
    fn default() -> Self {
        Self {
            state: "stopped".into(),
            process_id: None,
            error: None,
            alive: Arc::new(AtomicBool::new(false)),
            instance_summaries: HashMap::new(),
            instance_dirs: HashMap::new(),
        }
    }
}

/// Clears dangling stream IDs and redundant per-station overrides that already match group defaults.
fn sanitize_group_stream_refs(group: &mut StoredGroup, valid_stream_ids: &HashSet<String>) -> bool {
    let mut changed = false;
    let clean = |field: &mut Option<String>, changed: &mut bool| {
        if let Some(id) = field.as_ref() {
            if id.trim().is_empty() || !valid_stream_ids.contains(id.as_str()) {
                *field = None;
                *changed = true;
            }
        }
    };
    clean(&mut group.default_product_stream_id, &mut changed);
    clean(&mut group.default_bias_stream_id, &mut changed);
    clean(&mut group.default_atmo_stream_id, &mut changed);
    clean(&mut group.default_eph_stream_id, &mut changed);
    clean(&mut group.default_base_obs_stream_id, &mut changed);

    for inst in &mut group.instances {
        clean(&mut inst.base_obs_stream_id, &mut changed);
        clean(&mut inst.product_stream_id, &mut changed);
        clean(&mut inst.bias_stream_id, &mut changed);
        clean(&mut inst.atmo_stream_id, &mut changed);

        if inst.product_stream_id.is_some() && inst.product_stream_id == group.default_product_stream_id {
            inst.product_stream_id = None;
            changed = true;
        }
        if inst.bias_stream_id.is_some() && inst.bias_stream_id == group.default_bias_stream_id {
            inst.bias_stream_id = None;
            changed = true;
        }
        if inst.atmo_stream_id.is_some() && inst.atmo_stream_id == group.default_atmo_stream_id {
            inst.atmo_stream_id = None;
            changed = true;
        }
        if inst.base_obs_stream_id.is_some() && inst.base_obs_stream_id == group.default_base_obs_stream_id {
            inst.base_obs_stream_id = None;
            changed = true;
        }
    }
    changed
}

fn atomic_write_text(path: &Path, text: &str) -> Result<(), String> {
    let tmp = path.with_extension(format!("tmp.{}", &uuid::Uuid::new_v4().to_string()[..8]));
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    if fs::rename(&tmp, path).is_err() {
        let res = fs::write(path, text).map_err(|e| e.to_string());
        let _ = fs::remove_file(&tmp);
        return res;
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubInstanceRuntimeView {
    pub id: String,
    pub group_id: String,
    pub group_name: String,
    pub group_color: String,
    pub live_session_key: String,
    pub station: String,
    pub label: String,
    pub obs_stream_id: String,
    pub base_obs_stream_id: Option<String>,
    pub product_stream_id: Option<String>,
    pub bias_stream_id: Option<String>,
    pub atmo_stream_id: Option<String>,
    pub effective_mode: String,
    pub storage_level: u8,
    pub storage_level_override: Option<u8>,
    pub enabled: bool,
    pub focused: bool,
    pub state: String,
    pub wait_reason: Option<String>,
    pub q: i32,
    pub solution: String,
    pub ar_code: i32,
    pub week: i32,
    pub tow: f64,
    pub epochs: u64,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub z: Option<f64>,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    pub country: String,
    pub continent: String,
    pub hdop: Option<f64>,
    pub vdop: Option<f64>,
    pub obs_sats: i32,
    pub used_sats: i32,
    pub fixed_sats: i32,
    pub iono_sats: i32,
    pub ratio: Option<f64>,
    pub atmo_age: Option<f64>,
    pub last_arrival_unix: i64,
    pub last_solved_unix: i64,
    pub log_path: Option<String>,
    pub profile_override: Option<HubSolverProfile>,
    pub reference_xyz: Option<[f64; 3]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_reference_xyz: Option<[f64; 3]>,
    pub reference_source: String,
    pub antenna: String,
    pub base_xyz: Option<[f64; 3]>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubGroupView {
    pub id: String,
    pub name: String,
    pub color: String,
    pub state: String,
    pub process_id: Option<u32>,
    pub error: Option<String>,
    pub default_product_stream_id: Option<String>,
    pub default_bias_stream_id: Option<String>,
    pub default_atmo_stream_id: Option<String>,
    pub default_eph_stream_id: Option<String>,
    pub default_base_obs_stream_id: Option<String>,
    pub default_profile: HubSolverProfile,
    pub storage_level: u8,
    pub retention_days: u32,
    pub worker_threads: u32,
    pub instances: Vec<HubInstanceRuntimeView>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamHubTotals {
    pub total_quota: u32,
    pub used_connections: u32,
    pub remaining_quota: u32,
    pub total_bps: f64,
    pub total_bytes: u64,
    pub online_streams: usize,
    pub total_streams: usize,
    pub total_instances: usize,
    pub running_instances: usize,
    pub fixed_instances: usize,
    pub float_instances: usize,
    pub warn_instances: usize,
    pub error_instances: usize,
    pub starting_instances: usize,
    pub none_instances: usize,
    pub spp_instances: usize,
    pub loopback_port: u16,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSystemTelemetry {
    pub app_cpu_percent: f32,
    pub app_mem_bytes: u64,
    pub engine_cpu_percent: f32,
    pub engine_mem_bytes: u64,
    pub ui_cpu_percent: f32,
    pub ui_mem_bytes: u64,
    pub cpu_percent: f32,
    pub mem_used_bytes: u64,
    pub mem_total_bytes: u64,
    pub mem_percent: f32,
    pub disk_free_bytes: u64,
    pub disk_total_bytes: u64,
    pub raw_storage_bytes: u64,
    pub raw_file_count: u64,
    pub sol_storage_bytes: u64,
    pub sol_file_count: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubStorageDaySummary {
    pub date: String,
    pub raw_bytes: u64,
    pub raw_files: u64,
    pub compressed_files: u64,
    pub sol_bytes: u64,
    pub sol_files: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubHistoryLogEntry {
    pub path: String,
    pub file_name: String,
    pub date: String,
    pub group_id: String,
    pub group_name: String,
    pub instance_id: String,
    pub station: String,
    pub label: String,
    pub mode: String,
    pub product_label: String,
    pub size_bytes: u64,
    pub modified_unix: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubStorageOverview {
    pub raw_dir: String,
    pub hub_dir: String,
    pub raw_retention_days: u32,
    pub sol_retention_days: u32,
    pub raw_bytes: u64,
    pub raw_files: u64,
    pub sol_bytes: u64,
    pub sol_files: u64,
    pub disk_free_bytes: u64,
    pub disk_total_bytes: u64,
    pub days: Vec<HubStorageDaySummary>,
    pub history_logs: Vec<HubHistoryLogEntry>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubStorageMaintenanceResult {
    pub moved_legacy_files: u64,
    pub compressed_files: u64,
    pub saved_bytes: u64,
    pub deleted_raw_files: u64,
    pub deleted_sol_files: u64,
    pub deleted_bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubBulkLaunchView {
    pub active: bool,
    pub job_id: u64,
    pub label: String,
    /// `"preparing" | "solvers" | "streams" | "done" | "cancelled" | "error"`
    pub phase: String,
    pub solvers_done: usize,
    pub solvers_total: usize,
    pub solvers_skipped: usize,
    pub streams_done: usize,
    pub streams_total: usize,
    pub streams_skipped: usize,
    pub elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubBulkLaunchRequest {
    #[serde(default)]
    pub label: String,
    /// `"all_groups" | "group" | "instances" | "streams_only"`
    pub mode: String,
    #[serde(default)]
    pub group_id: Option<String>,
    #[serde(default)]
    pub instance_ids: Vec<String>,
    #[serde(default)]
    pub stream_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubBulkLaunchStartResult {
    pub accepted: bool,
    pub already_running: bool,
    pub job_id: u64,
    pub message: String,
}

#[derive(Default)]
struct BulkLaunchState {
    active: bool,
    job_id: u64,
    label: String,
    phase: String,
    solvers_done: usize,
    solvers_total: usize,
    solvers_skipped: usize,
    streams_done: usize,
    streams_total: usize,
    streams_skipped: usize,
    started_at: Option<Instant>,
    finished_at: Option<Instant>,
    elapsed_ms: u64,
    message: Option<String>,
    error: Option<String>,
    dismissed: bool,
}

impl BulkLaunchState {
    fn to_view(&self) -> Option<HubBulkLaunchView> {
        if self.job_id == 0 || self.dismissed {
            return None;
        }
        if !self.active {
            // Keep completed/cancelled/error banner visible briefly so the UI can show summary feedback.
            if let Some(fin) = self.finished_at {
                if fin.elapsed() > Duration::from_secs(8) {
                    return None;
                }
            }
        }
        let elapsed_ms = if self.active {
            self.started_at.map(|s| s.elapsed().as_millis() as u64).unwrap_or(0)
        } else {
            self.elapsed_ms
        };
        Some(HubBulkLaunchView {
            active: self.active,
            job_id: self.job_id,
            label: self.label.clone(),
            phase: self.phase.clone(),
            solvers_done: self.solvers_done,
            solvers_total: self.solvers_total,
            solvers_skipped: self.solvers_skipped,
            streams_done: self.streams_done,
            streams_total: self.streams_total,
            streams_skipped: self.streams_skipped,
            elapsed_ms,
            message: self.message.clone(),
            error: self.error.clone(),
        })
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamHubSnapshot {
    pub updated_at: String,
    pub retention_days: u32,
    pub sol_retention_days: u32,
    pub cleaned_files_count: u64,
    pub cleaned_bytes_total: u64,
    pub focused_instance_ids: Vec<String>,
    pub totals: StreamHubTotals,
    pub system: HubSystemTelemetry,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bulk_launch: Option<HubBulkLaunchView>,
    pub accounts: Vec<NtripAccountView>,
    pub streams: Vec<HubStreamView>,
    pub groups: Vec<HubGroupView>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSourcetableResult {
    pub caster_host: String,
    pub caster_port: u16,
    pub used_account_label: Option<String>,
    pub mountpoints: Vec<Mountpoint>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchRemoveStreamsResult {
    pub removed_count: usize,
    pub unbound_instances: usize,
    pub blocked_running_groups: Vec<String>,
    pub referencing_idle_groups: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HubExportBundle {
    schema_version: u32,
    exported_at: String,
    config: PersistedHubConfig,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubImportSummary {
    pub accounts_imported: usize,
    pub streams_imported: usize,
    pub groups_imported: usize,
    pub instances_imported: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchUpsertHubStreamsResult {
    pub stream_ids: Vec<String>,
    pub added_count: usize,
    pub group_instances_added: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferHubInstancesResult {
    pub transferred_count: usize,
    pub skipped_duplicates: usize,
}

struct HubInner {
    config: PersistedHubConfig,
    /// In-memory-only account passwords keyed by `account.id`. Never persisted in plaintext.
    secrets: HashMap<String, String>,
    account_rt: HashMap<String, AccountRuntime>,
    stream_rt: HashMap<String, StreamRuntime>,
    group_rt: HashMap<String, GroupRuntime>,
    focused_ids: Vec<String>,
    browse_id: Option<String>,
    cleaned_files: u64,
    cleaned_bytes: u64,
}

enum HubFocus {
    Selection(Vec<String>),
    Browse(String),
    Refresh,
}

fn watched_instances(selected: &[String], browse: Option<&str>) -> Vec<String> {
    browse
        .into_iter()
        .chain(selected.iter().map(String::as_str).filter(|id| Some(*id) != browse))
        .map(str::to_owned)
        .collect()
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubStreamTestInput {
    pub caster_host: String,
    pub caster_port: u16,
    pub mountpoint: String,
    #[serde(default)]
    pub account_id: Option<String>,
    #[serde(default)]
    pub anonymous: bool,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub nmea: bool,
    pub latitude: Option<f64>,
    pub longitude: Option<f64>,
    /// Retained for IPC payload compatibility; connectivity probe auto-detects wire protocols.
    #[allow(dead_code)]
    #[serde(default)]
    pub format: Option<String>,
    #[serde(default)]
    pub product_type: Option<String>,
    #[serde(default)]
    pub request_mode: Option<String>,
}

#[derive(Default)]
struct SystemTelemetryCache {
    prev_cpu_idle: u64,
    prev_cpu_kernel: u64,
    prev_cpu_user: u64,
    last_cpu_percent: f32,
    prev_ui_cpu_100ns: u64,
    prev_engine_pid: Option<u32>,
    prev_engine_cpu_100ns: u64,
    last_ui_cpu_percent: f32,
    last_engine_cpu_percent: f32,
    last_cpu_at: Option<Instant>,
    last_disk_scan_at: Option<Instant>,
    raw_storage_bytes: u64,
    raw_file_count: u64,
    sol_storage_bytes: u64,
    sol_file_count: u64,
}

#[derive(Clone)]
pub struct StreamHub {
    inner: Arc<Mutex<HubInner>>,
    /// Pace handshakes and honor Retry-After per Caster host and port for sourcetable / probes.
    caster_pacers: Arc<Mutex<HashMap<String, CasterPacer>>>,
    telemetry: Arc<Mutex<SystemTelemetryCache>>,
    config_path: PathBuf,
    secrets_path: PathBuf,
    user_backup_dir: Option<PathBuf>,
    hub_root: PathBuf,
    engine_dir: PathBuf,
    daemon: Arc<EngineDaemon>,
    shutdown: Arc<AtomicBool>,
    bulk_launch: Arc<Mutex<BulkLaunchState>>,
    bulk_cancel: Arc<AtomicBool>,
}

/// Convert WGS84 ECEF (m) into `(latitude_deg, longitude_deg)`.
pub fn ecef_to_lat_lon_deg(x: f64, y: f64, z: f64) -> Option<(f64, f64)> {
    if !x.is_finite() || !y.is_finite() || !z.is_finite() {
        return None;
    }
    let r2 = x * x + y * y + z * z;
    if !(1e12..=1e16).contains(&r2) {
        return None;
    }
    const A: f64 = 6_378_137.0;
    const F: f64 = 1.0 / 298.257_223_563;
    const E2: f64 = F * (2.0 - F);
    let p = (x * x + y * y).sqrt();
    let lon = y.atan2(x).to_degrees();
    let mut lat = (z / (p * (1.0 - E2)).max(1e-9)).atan();
    for _ in 0..5 {
        let sin_lat = lat.sin();
        let n = A / (1.0 - E2 * sin_lat * sin_lat).sqrt();
        lat = (z + E2 * n * sin_lat).atan2(p);
    }
    let lat_deg = lat.to_degrees();
    if !(-90.0..=90.0).contains(&lat_deg) || !(-180.0..=180.0).contains(&lon) {
        return None;
    }
    Some((lat_deg, lon))
}

pub fn infer_continent(lat: f64, lon: f64) -> &'static str {
    if lat < -60.0 {
        "南极洲"
    } else if (-50.0..=12.0).contains(&lat) && (110.0..=180.0).contains(&lon)
        || (-50.0..=0.0).contains(&lat) && (-180.0..=-130.0).contains(&lon)
    {
        "大洋洲"
    } else if (35.0..=72.0).contains(&lat) && (-25.0..=42.0).contains(&lon) {
        "欧洲"
    } else if (-36.0..=37.0).contains(&lat) && (-20.0..=52.0).contains(&lon) {
        "非洲"
    } else if (5.0..=84.0).contains(&lat) && (26.0..=180.0).contains(&lon) {
        "亚洲"
    } else if (-58.0..=13.0).contains(&lat) && (-92.0..=-32.0).contains(&lon) {
        "南美洲"
    } else if (13.0..=84.0).contains(&lat) && (-170.0..=-50.0).contains(&lon) {
        "北美洲"
    } else {
        "全球海域"
    }
}

fn solution_label_from_q(q: i32) -> &'static str {
    match q {
        7 => "FIX",
        8 => "HOLD",
        4..=6 => "FLOAT",
        1..=3 => "SPP",
        _ => "NONE",
    }
}

/// Stateful streaming RTCM3 CRC24Q frame scanner for diagnostic connection probes.
struct RtcmStreamScanner {
    buf: Vec<u8>,
}

impl RtcmStreamScanner {
    fn new() -> Self {
        Self { buf: Vec::with_capacity(8192) }
    }

    fn feed(&mut self, chunk: &[u8]) -> u64 {
        self.buf.extend_from_slice(chunk);
        let mut count = 0u64;
        let mut at = 0usize;
        while at + 6 <= self.buf.len() {
            if self.buf[at] != 0xD3 {
                at += 1;
                continue;
            }
            let length = (((self.buf[at + 1] as usize) & 0x03) << 8) | (self.buf[at + 2] as usize);
            let total = length + 6;
            if at + total > self.buf.len() {
                break;
            }
            let frame = &self.buf[at..at + total];
            let crc = ((frame[total - 3] as u32) << 16)
                | ((frame[total - 2] as u32) << 8)
                | (frame[total - 1] as u32);
            if length >= 2 && ntrip::crc24q(&frame[..total - 3]) == crc {
                count += 1;
                at += total;
            } else {
                at += 1;
            }
        }
        if at > 0 {
            self.buf.drain(..at);
        }
        if self.buf.len() > 32768 {
            let drop_n = self.buf.len() - 4096;
            self.buf.drain(..drop_n);
        }
        count
    }
}

/// Delete raw `.rtcm3` files and rotated `.old` logs older than `retention_days` under `hub_root`,
/// preserving all daily `SOL_*.log` files.
pub fn run_retention_cleanup(hub_root: &Path, retention_days: u32) -> (u64, u64) {
    if retention_days == 0 || !hub_root.is_dir() {
        return (0, 0);
    }
    let max_age = Duration::from_secs(u64::from(retention_days) * 86_400);
    let now = SystemTime::now();
    let mut deleted_files = 0u64;
    let mut deleted_bytes = 0u64;

    fn visit(dir: &Path, now: SystemTime, max_age: Duration, files: &mut u64, bytes: &mut u64) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                visit(&p, now, max_age, files, bytes);
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            let is_raw =
                name.ends_with(".rtcm3") || name.ends_with(".rtcm3.gz") || name.ends_with(".ulog.old");
            if !is_raw {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let Ok(modified) = meta.modified() else {
                continue;
            };
            if now.duration_since(modified).is_ok_and(|age| age > max_age) {
                let len = meta.len();
                if fs::remove_file(&p).is_ok() {
                    *files += 1;
                    *bytes += len;
                }
            }
        }
    }

    visit(hub_root, now, max_age, &mut deleted_files, &mut deleted_bytes);
    (deleted_files, deleted_bytes)
}

fn normalize_sat_sys(raw: &str) -> String {
    let mut flags = Vec::new();
    let upper = raw.to_ascii_uppercase();
    if upper.contains("SYSGPS") || upper.split(|c: char| !c.is_ascii_alphanumeric()).any(|t| t == "G") {
        flags.push("SYSGPS");
    }
    if upper.contains("SYSGLO") || upper.split(|c: char| !c.is_ascii_alphanumeric()).any(|t| t == "R") {
        flags.push("SYSGLO");
    }
    if upper.contains("SYSGAL") || upper.split(|c: char| !c.is_ascii_alphanumeric()).any(|t| t == "E") {
        flags.push("SYSGAL");
    }
    if upper.contains("SYSBDS")
        || upper.contains("SYSBD2")
        || upper.contains("SYSBD3")
        || upper.split(|c: char| !c.is_ascii_alphanumeric()).any(|t| t == "C")
    {
        flags.push("SYSBDS");
    }
    if upper.contains("SYSQZS") || upper.split(|c: char| !c.is_ascii_alphanumeric()).any(|t| t == "J") {
        flags.push("SYSQZS");
    }
    if flags.is_empty() {
        "SYSGPS|SYSGLO|SYSGAL|SYSBDS|SYSQZS".into()
    } else {
        flags.join("|")
    }
}

const STREAM_ROLE_ORDER: [&str; 5] = ["OBS", "SSR", "BIAS", "ATMO", "EPH"];

fn is_valid_stream_role(role: &str) -> bool {
    STREAM_ROLE_ORDER.contains(&role)
}

/// Resolve canonical multi-role capability tags for a stream.
/// Explicit `roles` take full precedence; legacy configs without `roles` keep `primary_kind` plus
/// any explicit hybrid data-type markers (e.g. an `ATMO` stream whose `data_type` also carries `OSB`).
fn normalize_stream_roles(primary_kind: &str, explicit_roles: &[String], data_type: &str) -> Vec<String> {
    let mut set: HashSet<&'static str> = HashSet::new();
    for r in explicit_roles {
        let up = r.trim().to_ascii_uppercase();
        for &known in &STREAM_ROLE_ORDER {
            if up == known {
                set.insert(known);
            }
        }
    }
    if set.is_empty() {
        let pk = primary_kind.trim().to_ascii_uppercase();
        for &known in &STREAM_ROLE_ORDER {
            if pk == known {
                set.insert(known);
            }
        }
        if set.is_empty() {
            set.insert("OBS");
        }
        let dt = data_type.to_ascii_uppercase();
        if dt.contains("OBS") {
            set.insert("OBS");
        }
        if dt.contains("ORB") || dt.contains("CLK") {
            set.insert("SSR");
        }
        if (dt.contains("OSB") || dt.contains("BIAS")) && pk != "SSR" {
            set.insert("BIAS");
        }
        if dt.contains("TROP") || dt.contains("ION") {
            set.insert("ATMO");
        }
    }
    STREAM_ROLE_ORDER.iter().filter(|k| set.contains(**k)).map(|k| (*k).to_string()).collect()
}

fn tokens_for_stream_role(role: &str) -> &'static [&'static str] {
    match role {
        "OBS" => &["OBS", "EPH"],
        "SSR" | "PRODUCT" => &["ORB", "CLK", "CODE_OSB", "PHASE_OSB", "EPH"],
        "BIAS" => &["CODE_OSB", "PHASE_OSB"],
        "ATMO" => &["TROP", "ION"],
        "EPH" => &["EPH"],
        _ => &[],
    }
}

fn default_data_type_for_roles(roles: &[String]) -> String {
    let mut out: Vec<String> = Vec::new();
    for role in roles {
        for &tok in tokens_for_stream_role(role.as_str()) {
            if !out.iter().any(|existing| existing.eq_ignore_ascii_case(tok)) {
                out.push(tok.to_string());
            }
        }
    }
    if out.is_empty() {
        "OBS|EPH".into()
    } else {
        out.join("|")
    }
}

fn merge_data_type_with_roles(base: &str, roles: &[String]) -> String {
    let mut out: Vec<String> = Vec::new();
    for raw in base.split(|c: char| c == '|' || c == ',' || c.is_whitespace()) {
        let tok = raw.trim();
        if !tok.is_empty()
            && !tok.eq_ignore_ascii_case("OFF")
            && !out.iter().any(|existing| existing.eq_ignore_ascii_case(tok))
        {
            out.push(tok.to_string());
        }
    }
    for role in roles {
        for &tok in tokens_for_stream_role(role.as_str()) {
            if !out.iter().any(|existing| existing.eq_ignore_ascii_case(tok)) {
                out.push(tok.to_string());
            }
        }
    }
    if out.is_empty() {
        "OBS|EPH".into()
    } else {
        out.join("|")
    }
}

/// Wire format hint sent to `IPSClient --engine` on `stream.upsert`.
/// IPSPOS BetaV0.631+ defaults to full multi-protocol `AUTO` (`GNSS_PROTO_ALL`); omitting `format`
/// for non-HAS/B2b streams (and for any hybrid stream carrying `OBS`, such as UBX+HAS) avoids
/// narrowing `m_ProtoMask` or overwriting runtime-detected protocol state.
fn engine_format_for_stream(stm: &StoredStream) -> Option<&'static str> {
    let carries_obs = stm.kind.eq_ignore_ascii_case("OBS")
        || stm.roles.iter().any(|r| r.eq_ignore_ascii_case("OBS"))
        || stm.data_type.to_ascii_uppercase().contains("OBS");
    if carries_obs {
        return None;
    }
    if stm.product_type == "HAS" {
        Some("HAS")
    } else if stm.product_type == "B2B" {
        Some("B2B")
    } else {
        None
    }
}

fn infer_stream_kind_from_engine(format: &str, data_type: &str) -> (&'static str, &'static str) {
    let upper = data_type.to_ascii_uppercase();
    let prod = if format == "HAS" {
        "HAS"
    } else if format == "B2B" {
        "B2B"
    } else {
        "SSR"
    };
    if upper.contains("OBS") {
        ("OBS", prod)
    } else if format == "HAS" || format == "B2B" || upper.contains("ORB") || upper.contains("CLK") {
        ("SSR", prod)
    } else if upper.contains("TROP") || upper.contains("ION") {
        ("ATMO", prod)
    } else if upper.contains("OSB") {
        ("BIAS", prod)
    } else {
        ("EPH", prod)
    }
}

impl StreamHub {
    pub fn new(runtime_root: PathBuf, engine_dir: PathBuf) -> Self {
        Self::new_with_backup_dir(runtime_root, engine_dir, None)
    }

    pub fn new_with_user_sync(runtime_root: PathBuf, engine_dir: PathBuf, user_sync: bool) -> Self {
        let backup = if user_sync { default_user_backup_dir() } else { None };
        Self::new_with_backup_dir(runtime_root, engine_dir, backup)
    }

    pub fn new_with_backup_dir(
        runtime_root: PathBuf,
        engine_dir: PathBuf,
        user_backup_dir: Option<PathBuf>,
    ) -> Self {
        let daemon = Arc::new(EngineDaemon::new(engine_dir.clone(), runtime_root.join("realtime")));
        Self::new_with_daemon(runtime_root, engine_dir, user_backup_dir, daemon)
    }

    pub fn with_daemon(mut self, daemon: Arc<EngineDaemon>) -> Self {
        self.daemon = daemon;
        self
    }

    fn new_with_daemon(
        runtime_root: PathBuf,
        engine_dir: PathBuf,
        user_backup_dir: Option<PathBuf>,
        daemon: Arc<EngineDaemon>,
    ) -> Self {
        let config_path = runtime_root.join("config/stream-hub.json");
        let secrets_path = runtime_root.join("config/stream-hub.secrets.bin");
        let hub_root = runtime_root.join("realtime/hub");
        let _ = fs::create_dir_all(&hub_root);
        let mut config: PersistedHubConfig = fs::read(&config_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();

        let mut loaded_raw_secrets = read_decrypted_secrets(&secrets_path);
        let mut migrated = false;

        // Cross-version seamless config & DPAPI secret inheritance when local runtime config is empty.
        if user_backup_dir.is_some() && !is_nonempty_hub_config(&config) {
            let mut candidate_dirs: Vec<PathBuf> = Vec::new();
            if let Some(bdir) = &user_backup_dir {
                candidate_dirs.push(bdir.clone());
            }
            if let Some(deliverables_dir) = runtime_root.parent().and_then(Path::parent) {
                if let Ok(entries) = fs::read_dir(deliverables_dir) {
                    for entry in entries.flatten() {
                        let p = entry.path();
                        if p.is_dir()
                            && entry.file_name().to_string_lossy().starts_with("FINDU-")
                            && p.join("runtime") != runtime_root
                        {
                            candidate_dirs.push(p.join("runtime/config"));
                        }
                    }
                }
                if let Some(ws_root) = deliverables_dir.parent() {
                    candidate_dirs.push(ws_root.join("runtime/config"));
                }
            }

            let mut best: Option<(SystemTime, PersistedHubConfig, HashMap<String, String>)> = None;
            for cdir in candidate_dirs {
                let cpath = cdir.join("stream-hub.json");
                let Ok(meta) = fs::metadata(&cpath) else { continue };
                let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                let Ok(bytes) = fs::read(&cpath) else { continue };
                let Ok(parsed) = serde_json::from_slice::<PersistedHubConfig>(&bytes) else { continue };
                if !is_nonempty_hub_config(&parsed) {
                    continue;
                }
                let csec = read_decrypted_secrets(&cdir.join("stream-hub.secrets.bin"));
                if best.as_ref().is_none_or(|(prev_t, _, _)| mtime > *prev_t) {
                    best = Some((mtime, parsed, csec));
                }
            }

            if let Some((_, best_cfg, best_sec)) = best {
                config = best_cfg;
                loaded_raw_secrets = best_sec;
                migrated = true;
            }
        } else if let Some(bdir) = &user_backup_dir {
            let backup_sec = read_decrypted_secrets(&bdir.join("stream-hub.secrets.bin"));
            for (k, v) in backup_sec {
                if !v.is_empty() && !loaded_raw_secrets.contains_key(&k) {
                    loaded_raw_secrets.insert(k, v);
                    migrated = true;
                }
            }
        }

        if config.retention_days == 0 {
            config.retention_days = DEFAULT_RETENTION_DAYS;
        }
        if config.groups.is_empty() {
            config.groups.push(StoredGroup {
                id: "group-1".into(),
                name: "第 1 组 · 默认实时监测网".into(),
                color: "#58d8af".into(),
                default_product_stream_id: None,
                default_bias_stream_id: None,
                default_atmo_stream_id: None,
                default_eph_stream_id: None,
                default_base_obs_stream_id: None,
                default_profile: HubSolverProfile::default(),
                storage_level: 1,
                retention_days: DEFAULT_RETENTION_DAYS,
                worker_threads: 6,
                instances: Vec::new(),
            });
        }
        {
            let valid_stream_ids: HashSet<String> = config.streams.iter().map(|s| s.id.clone()).collect();
            for grp in &mut config.groups {
                if sanitize_group_stream_refs(grp, &valid_stream_ids) {
                    migrated = true;
                }
            }
        }

        // Streams always boot in STOPPED state until explicitly started or resumed by user.
        for st in &mut config.streams {
            st.enabled = false;
        }

        let mut secrets = HashMap::new();
        {
            let valid_ids: HashSet<&str> = config.accounts.iter().map(|a| a.id.as_str()).collect();
            for (k, v) in loaded_raw_secrets {
                if valid_ids.contains(k.as_str()) && !v.is_empty() {
                    secrets.insert(k, v);
                }
            }
        }

        let mut account_rt = HashMap::new();
        for acc in &config.accounts {
            account_rt.insert(acc.id.clone(), AccountRuntime::default());
        }
        let mut stream_rt = HashMap::new();
        for st in &config.streams {
            stream_rt.insert(st.id.clone(), StreamRuntime::default());
        }
        let mut group_rt = HashMap::new();
        for gr in &config.groups {
            group_rt.insert(gr.id.clone(), GroupRuntime::default());
        }

        let hub = Self {
            inner: Arc::new(Mutex::new(HubInner {
                config,
                secrets,
                account_rt,
                stream_rt,
                group_rt,
                focused_ids: Vec::new(),
                browse_id: None,
                cleaned_files: 0,
                cleaned_bytes: 0,
            })),
            caster_pacers: Arc::new(Mutex::new(HashMap::new())),
            telemetry: Arc::new(Mutex::new(SystemTelemetryCache::default())),
            config_path,
            secrets_path,
            user_backup_dir,
            hub_root,
            engine_dir,
            daemon,
            shutdown: Arc::new(AtomicBool::new(false)),
            bulk_launch: Arc::new(Mutex::new(BulkLaunchState::default())),
            bulk_cancel: Arc::new(AtomicBool::new(false)),
        };
        if migrated || hub.user_backup_dir.is_some() {
            let inner = hub.inner.lock().unwrap();
            if is_nonempty_hub_config(&inner.config) {
                hub.save_config_locked(&inner);
                if !inner.secrets.is_empty() {
                    hub.save_secrets_locked(&inner);
                }
            }
        }
        hub.start_background_daemons();
        hub
    }

    fn write_atomic_file(target: &Path, bytes: &[u8]) {
        if let Some(parent) = target.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let tmp = target.with_extension("tmp_write");
        if fs::write(&tmp, bytes).is_ok() {
            let _ = fs::rename(&tmp, target);
        }
    }

    fn save_config_locked(&self, inner: &HubInner) {
        if let Ok(bytes) = serde_json::to_vec_pretty(&inner.config) {
            Self::write_atomic_file(&self.config_path, &bytes);
            if let Some(bdir) = &self.user_backup_dir {
                Self::write_atomic_file(&bdir.join("stream-hub.json"), &bytes);
            }
        }
    }

    fn save_secrets_locked(&self, inner: &HubInner) {
        if inner.secrets.is_empty() {
            let _ = fs::remove_file(&self.secrets_path);
            if let Some(bdir) = &self.user_backup_dir {
                let _ = fs::remove_file(bdir.join("stream-hub.secrets.bin"));
            }
            return;
        }
        if let Ok(plain) = serde_json::to_vec(&inner.secrets) {
            if let Ok(cipher) = dpapi::protect(&plain) {
                Self::write_atomic_file(&self.secrets_path, &cipher);
                if let Some(bdir) = &self.user_backup_dir {
                    Self::write_atomic_file(&bdir.join("stream-hub.secrets.bin"), &cipher);
                }
            }
        }
    }

    fn start_background_daemons(&self) {
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let hub_for_poll = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut retention_tick = 0u32;
            loop {
                if hub_for_poll.shutdown.load(Ordering::Relaxed) {
                    break;
                }
                if retention_tick % 900 == 0 {
                    let days = hub_for_poll.inner.lock().unwrap().config.retention_days;
                    let root = hub_for_poll.hub_root.clone();
                    let raw_dir = hub_for_poll.daemon.raw_record_dir();
                    if let Ok((f1, b1)) = tauri::async_runtime::spawn_blocking(move || {
                        let (a, b) = run_retention_cleanup(&root, days);
                        let (c, d) = run_retention_cleanup(&raw_dir, days);
                        (a + c, b + d)
                    })
                    .await
                    {
                        if f1 > 0 {
                            let mut inner = hub_for_poll.inner.lock().unwrap();
                            inner.cleaned_files += f1;
                            inner.cleaned_bytes += b1;
                        }
                    }
                }
                retention_tick = retention_tick.wrapping_add(1);
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        });
    }

    fn sync_from_engine(&self) {
        let Some(esnap) = self.daemon.snapshot_if_running_nonblocking(Duration::from_millis(350)) else {
            return;
        };
        self.apply_engine_snapshot(esnap);
    }

    fn sync_from_engine_fresh(&self) {
        let Some(esnap) = self.daemon.snapshot_if_running(Duration::ZERO) else {
            return;
        };
        self.apply_engine_snapshot(esnap);
    }

    fn apply_engine_snapshot(&self, esnap: crate::engine_daemon::EngineSnapshot) {
        let pid = self.daemon.process_id();
        let mut inner = self.inner.lock().unwrap();
        let mut config_dirty = false;

        // Reset account dynamic throughput before summing live engine streams.
        for art in inner.account_rt.values_mut() {
            art.bps = 0.0;
        }

        // Mirror & update StreamPool state into StreamHub.
        for es in &esnap.streams {
            let pos = inner.config.streams.iter().position(|s| {
                s.id.eq_ignore_ascii_case(&es.id)
                    || canonical_endpoint(&s.caster_host, s.caster_port, &s.mountpoint)
                        .eq_ignore_ascii_case(&es.endpoint)
            });

            let stream_id = if let Some(idx) = pos {
                let stm = &mut inner.config.streams[idx];
                if stm.latitude.is_none() {
                    if let Some((lat, lon)) = ecef_to_lat_lon_deg(es.xyz[0], es.xyz[1], es.xyz[2]) {
                        stm.latitude = Some(lat);
                        stm.longitude = Some(lon);
                        if stm.continent.is_empty() {
                            stm.continent = infer_continent(lat, lon).into();
                        }
                    }
                }
                stm.id.clone()
            } else if let Some((host, port, mount)) = split_canonical_endpoint(&es.endpoint) {
                let id = if es.id.starts_with("stm-") {
                    es.id.clone()
                } else {
                    format!("stm-{}", &uuid::Uuid::new_v4().to_string()[..8])
                };
                let (kind, prod_type) = infer_stream_kind_from_engine(&es.format, &es.data_type);
                let dt = if es.data_type == "OFF" { "OBS|EPH".into() } else { es.data_type.clone() };
                let roles = normalize_stream_roles(kind, &[], &dt);
                let ll = ecef_to_lat_lon_deg(es.xyz[0], es.xyz[1], es.xyz[2]);
                inner.config.streams.push(StoredStream {
                    id: id.clone(),
                    name: mount.clone(),
                    kind: kind.into(),
                    roles,
                    caster_host: host,
                    caster_port: port,
                    mountpoint: mount.clone(),
                    account_id: (!es.account_id.is_empty()).then(|| es.account_id.clone()),
                    anonymous: !es.has_credentials,
                    nmea: es.send_gga,
                    details: String::new(),
                    format: "AUTO".into(),
                    data_type: dt,
                    product_type: prod_type.into(),
                    request_mode: None,
                    station_code: mount,
                    country: String::new(),
                    continent: ll.map(|(la, lo)| infer_continent(la, lo).to_string()).unwrap_or_default(),
                    latitude: ll.map(|p| p.0),
                    longitude: ll.map(|p| p.1),
                    record_raw: es.record_raw,
                    enabled: es.state != "STOPPED",
                });
                config_dirty = true;
                id
            } else {
                continue;
            };

            let hold_local_auth_err = es.state == "STOPPED"
                && inner
                    .stream_rt
                    .get(&stream_id)
                    .is_some_and(|rt| rt.active && rt.state == "error" && rt.last_error.is_some());

            if !hold_local_auth_err {
                let is_active = es.state != "STOPPED";
                let now_unix = Utc::now().timestamp();
                let (health_state, friendly_err) = classify_stream_health(
                    &es.state,
                    es.http_status,
                    es.last_arrival_unix,
                    &es.last_error,
                    now_unix,
                );
                if let Some(stm) = inner.config.streams.iter_mut().find(|s| s.id == stream_id) {
                    stm.enabled = is_active;
                }
                let (acc_id_opt, srt_err_clone) = {
                    let srt = inner.stream_rt.entry(stream_id).or_default();
                    srt.active = is_active;
                    srt.state = health_state.into();
                    if !es.account_id.is_empty() {
                        srt.active_account_id = Some(es.account_id.clone());
                    } else if !is_active {
                        srt.active_account_id = None;
                    }
                    srt.bps = es.bps;
                    srt.bytes_total = es.bytes;
                    srt.frames_total = es.frames;
                    srt.reconnects = es.reconnects;
                    srt.last_arrival_unix = es.last_arrival_unix;
                    if ecef_to_lat_lon_deg(es.xyz[0], es.xyz[1], es.xyz[2]).is_some() {
                        srt.arp_xyz = Some(es.xyz);
                    }
                    let ant_clean = es.antenna.trim();
                    if !ant_clean.is_empty() {
                        srt.antenna = ant_clean.to_string();
                    }
                    srt.recording = es.record_raw;
                    let (msgs, subs) = parse_observed_types(&es.observed_types);
                    srt.observed_messages = msgs.into_iter().collect();
                    srt.observed_ssr_subtypes = subs.into_iter().collect();
                    srt.last_error = friendly_err;
                    (srt.active_account_id.clone(), srt.last_error.clone())
                };

                if let Some(acc_id) = acc_id_opt {
                    let art = inner.account_rt.entry(acc_id).or_default();
                    art.bps += es.bps;
                    art.bytes_total = art.bytes_total.max(es.bytes);
                    if matches!(es.http_status, 401 | 403) {
                        art.auth_failures = art.auth_failures.max(1);
                        art.last_error = srt_err_clone;
                    }
                }
            }
        }

        // Mirror SolverPool state into GroupRuntime.
        let app_map: HashMap<String, _> = esnap.apps.iter().map(|a| (a.id.to_ascii_lowercase(), a)).collect();
        let stream_arrival: HashMap<String, i64> =
            esnap.streams.iter().map(|s| (s.endpoint.to_ascii_lowercase(), s.last_arrival_unix)).collect();

        let group_ids: Vec<String> = inner.config.groups.iter().map(|g| g.id.clone()).collect();
        for gid in group_ids {
            let inst_ids: Vec<String> = inner
                .config
                .groups
                .iter()
                .find(|g| g.id == gid)
                .map(|g| g.instances.iter().map(|i| i.id.clone()).collect())
                .unwrap_or_default();
            let grt = inner.group_rt.entry(gid).or_default();
            let mut any_running = false;
            for iid in inst_ids {
                if let Some(am) = app_map.get(&iid.to_ascii_lowercase()) {
                    let active = matches!(am.state.as_str(), "RUNNING" | "WAITING_STREAM" | "PAUSED");
                    if active {
                        any_running = true;
                    }
                    let has_xyz = am.xyz[0].abs() + am.xyz[1].abs() + am.xyz[2].abs() > 100.0;
                    let rove_arr =
                        stream_arrival.get(&am.rove_stream.to_ascii_lowercase()).copied().unwrap_or(0);
                    grt.instance_summaries.insert(
                        iid,
                        InstanceLiveSummary {
                            active,
                            paused: am.state == "PAUSED",
                            wait_reason: (!am.wait_reason.is_empty()).then(|| am.wait_reason.clone()),
                            q: am.sol_type,
                            ar_code: am.ar_code,
                            week: am.week,
                            tow: am.tow,
                            epochs: am.epochs_solved,
                            x: has_xyz.then_some(am.xyz[0]),
                            y: has_xyz.then_some(am.xyz[1]),
                            z: has_xyz.then_some(am.xyz[2]),
                            hdop: (am.hdop > 0.0).then_some(am.hdop),
                            vdop: (am.vdop > 0.0).then_some(am.vdop),
                            obs_sats: am.obs_sats,
                            used_sats: am.used_sats,
                            fixed_sats: am.fixed_sats,
                            iono_sats: am.iono_sats,
                            ratio: (am.ratio >= 0.0).then_some(am.ratio),
                            atmo_age: (am.atmo_age >= 0.0).then_some(am.atmo_age),
                            last_arrival_unix: rove_arr,
                            last_solved_unix: am.last_solved_unix,
                            error: (am.state == "FAULT" && !am.last_error.is_empty())
                                .then(|| am.last_error.clone()),
                            log_path: (!am.log_path.is_empty()).then(|| am.log_path.clone()),
                        },
                    );
                }
            }
            if any_running {
                grt.state = "running".into();
                grt.process_id = pid;
            } else if grt.state == "running" {
                grt.process_id = pid;
            }
        }

        if config_dirty {
            self.save_config_locked(&inner);
        }
    }

    fn caster_key(host: &str, port: u16) -> String {
        format!("{}:{port}", host.trim().to_ascii_lowercase())
    }

    fn reserve_caster_slot(&self, key: &str) -> Instant {
        let now = Instant::now();
        let mut map = self.caster_pacers.lock().unwrap();
        let pacer = map.entry(key.into()).or_insert_with(|| CasterPacer::new(now));
        if now.saturating_duration_since(pacer.last_activity) >= Duration::from_secs(25) {
            pacer.burst_tokens = CASTER_BURST_TOKENS;
        }
        pacer.last_activity = now;
        let slot = pacer.next_slot.max(now);
        let step = if pacer.burst_tokens > 0 {
            pacer.burst_tokens -= 1;
            CASTER_BURST_STEP_MS
        } else {
            CASTER_PACED_STEP_MS
        };
        pacer.next_slot = slot + Duration::from_millis(step);
        slot
    }

    fn caster_quiet_until(&self, key: &str) -> Option<Instant> {
        self.caster_pacers.lock().unwrap().get(key)?.quiet_until.filter(|until| *until > Instant::now())
    }

    fn defer_caster(&self, key: &str, delay: Duration) {
        let mut map = self.caster_pacers.lock().unwrap();
        let now = Instant::now();
        let pacer = map.entry(key.into()).or_insert_with(|| CasterPacer::new(now));
        let until = now + delay;
        pacer.quiet_until = Some(pacer.quiet_until.map_or(until, |previous| previous.max(until)));
    }

    async fn wait_for_caster(&self, key: &str) {
        loop {
            if let Some(until) = self.caster_quiet_until(key) {
                tokio::time::sleep_until(until.into()).await;
                continue;
            }
            let slot = self.reserve_caster_slot(key);
            tokio::time::sleep_until(slot.into()).await;
            if self.caster_quiet_until(key).is_none() {
                return;
            }
        }
    }

    fn account_matches_caster(acc: &StoredAccount, host: &str, port: u16) -> bool {
        acc.caster_host.eq_ignore_ascii_case(host) && (acc.caster_port == port || acc.caster_port == 0)
    }

    /// Allocate the least-loaded enabled account with valid credentials for `(host, port)`,
    /// respecting `max_streams` (including `caster_port == 0` wildcard accounts).
    fn select_account_locked(
        inner: &HubInner,
        host: &str,
        port: u16,
        preferred_id: Option<&str>,
        exclude_stream_id: &str,
    ) -> Option<(String, String, String)> {
        Self::select_account_skipping_locked(
            inner,
            host,
            port,
            preferred_id,
            exclude_stream_id,
            &HashSet::new(),
        )
    }

    fn select_account_skipping_locked(
        inner: &HubInner,
        host: &str,
        port: u16,
        preferred_id: Option<&str>,
        exclude_stream_id: &str,
        skip_ids: &HashSet<String>,
    ) -> Option<(String, String, String)> {
        let active_counts = |acc_id: &str| -> u32 {
            inner
                .stream_rt
                .iter()
                .filter(|(sid, srt)| {
                    *sid != exclude_stream_id
                        && srt.active
                        && srt.active_account_id.as_deref() == Some(acc_id)
                })
                .count() as u32
        };

        if let Some(pref) = preferred_id.filter(|s| !s.is_empty() && !skip_ids.contains(*s)) {
            if let Some(acc) = inner
                .config
                .accounts
                .iter()
                .find(|a| a.id == pref && a.enabled && Self::account_matches_caster(a, host, port))
            {
                let has_creds = account_has_credentials(acc, &inner.secrets);
                let used = active_counts(&acc.id);
                if has_creds && used < acc.max_streams {
                    let pw = inner.secrets.get(&acc.id).cloned().unwrap_or_default();
                    return Some((acc.id.clone(), acc.user.clone(), pw));
                }
            }
        }

        let mut best: Option<(&StoredAccount, u32)> = None;
        for acc in &inner.config.accounts {
            if !acc.enabled
                || skip_ids.contains(&acc.id)
                || !Self::account_matches_caster(acc, host, port)
                || acc.max_streams == 0
                || !account_has_credentials(acc, &inner.secrets)
            {
                continue;
            }
            let used = active_counts(&acc.id);
            if used >= acc.max_streams {
                continue;
            }
            match best {
                None => best = Some((acc, used)),
                Some((prev_acc, prev_used)) => {
                    let cur_ratio = f64::from(used) / f64::from(acc.max_streams);
                    let prev_ratio = f64::from(prev_used) / f64::from(prev_acc.max_streams);
                    let cur_rem = acc.max_streams - used;
                    let prev_rem = prev_acc.max_streams - prev_used;
                    if cur_ratio < prev_ratio - 1e-6
                        || ((cur_ratio - prev_ratio).abs() <= 1e-6 && cur_rem > prev_rem)
                    {
                        best = Some((acc, used));
                    }
                }
            }
        }

        best.map(|(acc, _)| {
            let pw = inner.secrets.get(&acc.id).cloned().unwrap_or_default();
            (acc.id.clone(), acc.user.clone(), pw)
        })
    }

    fn diagnose_no_account_locked(inner: &HubInner, host: &str, port: u16) -> (String, u64) {
        let matching: Vec<&StoredAccount> = inner
            .config
            .accounts
            .iter()
            .filter(|a| a.enabled && Self::account_matches_caster(a, host, port) && a.max_streams > 0)
            .collect();
        if matching.is_empty() {
            if inner.config.accounts.iter().any(|a| Self::account_matches_caster(a, host, port)) {
                return ("该 Caster 的账号均已禁用，请在「账号与容量池」启用后再试".into(), 20);
            }
            return ("未配置该服务器的可用 NTRIP 账号".into(), 20);
        }
        let ready: Vec<&&StoredAccount> =
            matching.iter().filter(|a| account_has_credentials(a, &inner.secrets)).collect();
        if ready.is_empty() {
            return ("该服务器账号尚未保存密码，请前往「账号与容量池」补填密码".into(), 20);
        }
        if ready.len() < matching.len() {
            ("已授权账号并发配额已满，另有账号尚未补填密码".into(), 15)
        } else {
            ("同源账号池连接配额已满".into(), 15)
        }
    }

    /// Compute the effective `DataType` mask sent to `IPSClient --engine` for a stream:
    /// union of its configured `data_type`, its capability `roles`, and every solver role
    /// (`OBS` / `PRODUCT` / `BIAS` / `ATMO` / `EPH`) currently referencing this stream.
    fn effective_stream_mask_locked(inner: &HubInner, cfg: &StoredStream) -> String {
        let mut roles = normalize_stream_roles(&cfg.kind, &cfg.roles, &cfg.data_type);
        let mut push_role = |r: &str| {
            if !roles.iter().any(|existing| existing == r) {
                roles.push(r.to_string());
            }
        };
        for g in &inner.config.groups {
            if g.default_product_stream_id.as_deref() == Some(cfg.id.as_str()) {
                push_role("SSR");
            }
            if g.default_bias_stream_id.as_deref() == Some(cfg.id.as_str()) {
                push_role("BIAS");
            }
            if g.default_atmo_stream_id.as_deref() == Some(cfg.id.as_str()) {
                push_role("ATMO");
            }
            if g.default_eph_stream_id.as_deref() == Some(cfg.id.as_str()) {
                push_role("EPH");
            }
            if g.default_base_obs_stream_id.as_deref() == Some(cfg.id.as_str()) {
                push_role("OBS");
            }
            for inst in &g.instances {
                if inst.obs_stream_id == cfg.id || inst.base_obs_stream_id.as_deref() == Some(cfg.id.as_str())
                {
                    push_role("OBS");
                }
                if inst.product_stream_id.as_deref() == Some(cfg.id.as_str()) {
                    push_role("SSR");
                }
                if inst.bias_stream_id.as_deref() == Some(cfg.id.as_str()) {
                    push_role("BIAS");
                }
                if inst.atmo_stream_id.as_deref() == Some(cfg.id.as_str()) {
                    push_role("ATMO");
                }
            }
        }
        merge_data_type_with_roles(&cfg.data_type, &roles)
    }

    /// O(Groups × Instances + Streams) precomputation of effective `DataType` masks for all streams,
    /// avoiding O(Streams × Groups × Instances) repeated scans during bulk stream/solver launches.
    fn compute_all_effective_stream_masks_locked(inner: &HubInner) -> HashMap<String, String> {
        fn add_role<'a>(
            extra_roles: &mut HashMap<&'a str, Vec<&'static str>>,
            sid: &'a str,
            role: &'static str,
        ) {
            let entry = extra_roles.entry(sid).or_default();
            if !entry.contains(&role) {
                entry.push(role);
            }
        }
        let mut extra_roles: HashMap<&str, Vec<&'static str>> = HashMap::new();
        for g in &inner.config.groups {
            if let Some(id) = g.default_product_stream_id.as_deref() {
                add_role(&mut extra_roles, id, "SSR");
            }
            if let Some(id) = g.default_bias_stream_id.as_deref() {
                add_role(&mut extra_roles, id, "BIAS");
            }
            if let Some(id) = g.default_atmo_stream_id.as_deref() {
                add_role(&mut extra_roles, id, "ATMO");
            }
            if let Some(id) = g.default_eph_stream_id.as_deref() {
                add_role(&mut extra_roles, id, "EPH");
            }
            if let Some(id) = g.default_base_obs_stream_id.as_deref() {
                add_role(&mut extra_roles, id, "OBS");
            }
            for inst in &g.instances {
                add_role(&mut extra_roles, inst.obs_stream_id.as_str(), "OBS");
                if let Some(id) = inst.base_obs_stream_id.as_deref() {
                    add_role(&mut extra_roles, id, "OBS");
                }
                if let Some(id) = inst.product_stream_id.as_deref() {
                    add_role(&mut extra_roles, id, "SSR");
                }
                if let Some(id) = inst.bias_stream_id.as_deref() {
                    add_role(&mut extra_roles, id, "BIAS");
                }
                if let Some(id) = inst.atmo_stream_id.as_deref() {
                    add_role(&mut extra_roles, id, "ATMO");
                }
            }
        }
        let mut out = HashMap::with_capacity(inner.config.streams.len());
        for cfg in &inner.config.streams {
            let mut roles = normalize_stream_roles(&cfg.kind, &cfg.roles, &cfg.data_type);
            if let Some(added) = extra_roles.get(cfg.id.as_str()) {
                for &r in added {
                    if !roles.iter().any(|existing| existing == r) {
                        roles.push(r.to_string());
                    }
                }
            }
            out.insert(cfg.id.clone(), merge_data_type_with_roles(&cfg.data_type, &roles));
        }
        out
    }

    /// Ensure a stream is registered in `EngineDaemon` (`StreamPool`) WITHOUT changing its active/stopped state.
    fn ensure_stream_registered_in_engine(
        &self,
        stream_id: &str,
        record_raw: bool,
    ) -> Result<String, String> {
        let (cfg, creds, mask) = {
            let inner = self.inner.lock().unwrap();
            let Some(cfg) = inner.config.streams.iter().find(|s| s.id == stream_id).cloned() else {
                return Err(format!("指定的数据流 ({stream_id}) 不存在"));
            };
            let mask = Self::effective_stream_mask_locked(&inner, &cfg);
            let creds = if cfg.anonymous {
                None
            } else {
                Self::select_account_locked(
                    &inner,
                    &cfg.caster_host,
                    cfg.caster_port,
                    cfg.account_id.as_deref(),
                    &cfg.id,
                )
            };
            (cfg, creds, mask)
        };
        let ep = canonical_endpoint(&cfg.caster_host, cfg.caster_port, &cfg.mountpoint);
        self.daemon.upsert_stream(&EngineStreamUpsert {
            id: cfg.id.clone(),
            host: cfg.caster_host.clone(),
            port: cfg.caster_port,
            mount: cfg.mountpoint.clone(),
            account_id: creds.as_ref().map(|(aid, _, _)| aid.clone()),
            user: creds.as_ref().map(|(_, u, _)| u.clone()),
            pass: creds.as_ref().map(|(_, _, p)| p.clone()),
            mask: Some(mask),
            format: engine_format_for_stream(&cfg).map(str::to_string),
            request_mode: cfg.request_mode.clone(),
            send_gga: Some(cfg.nmea),
            lat: cfg.latitude,
            lon: cfg.longitude,
            record_raw: Some(cfg.record_raw || record_raw),
            autostart: false,
        })?;
        Ok(ep)
    }

    pub fn ensure_stream_started(&self, stream_id: &str) -> Result<(), String> {
        let (cfg, creds, mask, no_acc_err) = {
            let mut inner = self.inner.lock().unwrap();
            let Some(pos) = inner.config.streams.iter().position(|s| s.id == stream_id) else {
                return Err("指定的数据流不存在".into());
            };
            if !inner.config.streams[pos].enabled {
                inner.config.streams[pos].enabled = true;
                self.save_config_locked(&inner);
            }
            let cfg = inner.config.streams[pos].clone();
            let mask = Self::effective_stream_mask_locked(&inner, &cfg);
            let (creds, no_acc_err) = if cfg.anonymous {
                (None, None)
            } else if let Some(c) = Self::select_account_locked(
                &inner,
                &cfg.caster_host,
                cfg.caster_port,
                cfg.account_id.as_deref(),
                &cfg.id,
            ) {
                (Some(c), None)
            } else {
                let (diag, _) = Self::diagnose_no_account_locked(&inner, &cfg.caster_host, cfg.caster_port);
                (None, Some(diag))
            };

            let srt = inner.stream_rt.entry(cfg.id.clone()).or_default();
            srt.active = true;
            if let Some(ref err) = no_acc_err {
                // Check if EngineDaemon already holds inline credentials for this endpoint (e.g. from an imported .opt).
                let ep = canonical_endpoint(&cfg.caster_host, cfg.caster_port, &cfg.mountpoint);
                let engine_has_creds =
                    self.daemon.snapshot_if_running(Duration::from_millis(500)).is_some_and(|s| {
                        s.streams.iter().any(|es| es.endpoint.eq_ignore_ascii_case(&ep) && es.has_credentials)
                    });
                if !engine_has_creds {
                    srt.state = "error".into();
                    srt.active_account_id = None;
                    srt.last_error = Some(err.clone());
                    return Ok(());
                }
            }
            srt.active_account_id = creds.as_ref().map(|(aid, _, _)| aid.clone());
            srt.state = "connecting".into();
            srt.last_error = None;
            (cfg, creds, mask, no_acc_err)
        };
        let _ = no_acc_err;

        if !self.engine_dir.join(crate::native::platform::CLIENT).is_file() {
            return Ok(());
        }

        let res = self.daemon.upsert_stream(&EngineStreamUpsert {
            id: cfg.id.clone(),
            host: cfg.caster_host.clone(),
            port: cfg.caster_port,
            mount: cfg.mountpoint.clone(),
            account_id: creds.as_ref().map(|(aid, _, _)| aid.clone()),
            user: creds.as_ref().map(|(_, u, _)| u.clone()),
            pass: creds.as_ref().map(|(_, _, p)| p.clone()),
            mask: Some(mask),
            format: engine_format_for_stream(&cfg).map(str::to_string),
            request_mode: cfg.request_mode.clone(),
            send_gga: Some(cfg.nmea),
            lat: cfg.latitude,
            lon: cfg.longitude,
            record_raw: Some(cfg.record_raw),
            autostart: true,
        });
        if let Err(e) = res {
            let mut inner = self.inner.lock().unwrap();
            if let Some(srt) = inner.stream_rt.get_mut(&cfg.id) {
                srt.state = "error".into();
                srt.last_error = Some(e.clone());
            }
            return Err(e);
        }
        Ok(())
    }

    pub fn stop_stream(&self, stream_id: &str) -> Result<(), String> {
        let ep_opt = {
            let mut inner = self.inner.lock().unwrap();
            let mut changed_enabled = false;
            let mut ep = None;
            if let Some(cfg) = inner.config.streams.iter_mut().find(|s| s.id == stream_id) {
                ep = Some(canonical_endpoint(&cfg.caster_host, cfg.caster_port, &cfg.mountpoint));
                if cfg.enabled && !self.shutdown.load(Ordering::Relaxed) {
                    cfg.enabled = false;
                    changed_enabled = true;
                }
            }
            if let Some(srt) = inner.stream_rt.get_mut(stream_id) {
                srt.active = false;
                srt.state = "idle".into();
                srt.active_account_id = None;
                srt.bps = 0.0;
                srt.last_error = None;
            }
            if changed_enabled {
                self.save_config_locked(&inner);
            }
            ep
        };
        if let Some(ep) = ep_opt {
            let _ = self.daemon.stop_stream(&ep);
        } else {
            let _ = self.daemon.stop_stream(stream_id);
        }
        Ok(())
    }

    pub fn toggle_stream_by_endpoint(&self, endpoint_or_id: &str, enabled: bool) -> Result<String, String> {
        self.sync_from_engine();
        let target_id = {
            let inner = self.inner.lock().unwrap();
            inner
                .config
                .streams
                .iter()
                .find(|s| {
                    s.id.eq_ignore_ascii_case(endpoint_or_id)
                        || canonical_endpoint(&s.caster_host, s.caster_port, &s.mountpoint)
                            .eq_ignore_ascii_case(endpoint_or_id)
                })
                .map(|s| s.id.clone())
        };
        if let Some(sid) = target_id {
            if enabled {
                self.ensure_stream_started(&sid)?;
            } else {
                self.stop_stream(&sid)?;
            }
            Ok(sid)
        } else {
            if enabled {
                self.daemon.start_stream(endpoint_or_id)?;
            } else {
                self.daemon.stop_stream(endpoint_or_id)?;
            }
            self.sync_from_engine();
            Ok(endpoint_or_id.to_string())
        }
    }

    /// Inspect which streams required by the given group(s) or instance(s) are currently `STOPPED`.
    pub fn check_hub_solver_streams(
        &self,
        group_ids: &[String],
        instance_ids: &[String],
    ) -> Vec<StoppedStreamPromptItem> {
        self.sync_from_engine();
        let inner = self.inner.lock().unwrap();
        let gset: HashSet<&str> = group_ids.iter().map(String::as_str).collect();
        let iset: HashSet<&str> = instance_ids.iter().map(String::as_str).collect();
        let stream_map: HashMap<&str, &StoredStream> =
            inner.config.streams.iter().map(|s| (s.id.as_str(), s)).collect();

        let mut needed: Vec<(String, &'static str)> = Vec::new();
        let mut seen = HashSet::<String>::new();
        let mut push_needed = |sid: &str, role: &'static str| {
            if !sid.is_empty() && seen.insert(sid.to_string()) {
                needed.push((sid.to_string(), role));
            }
        };

        for grp in &inner.config.groups {
            let whole_group = gset.contains(grp.id.as_str());
            let matching_insts: Vec<&StoredInstance> =
                grp.instances.iter().filter(|i| whole_group || iset.contains(i.id.as_str())).collect();
            if matching_insts.is_empty() {
                continue;
            }
            if let Some(eid) = grp.default_eph_stream_id.as_deref() {
                push_needed(eid, "EPH");
            }
            for inst in matching_insts {
                push_needed(&inst.obs_stream_id, "ROVE");
                let profile = inst.profile_override.as_ref().unwrap_or(&grp.default_profile);
                if matches!(profile.mode.as_str(), "RTK" | "RTD") {
                    if let Some(bid) =
                        inst.base_obs_stream_id.as_deref().or(grp.default_base_obs_stream_id.as_deref())
                    {
                        push_needed(bid, "BASE");
                    }
                } else if profile.mode != "SPP" {
                    if let Some(pid) =
                        inst.product_stream_id.as_deref().or(grp.default_product_stream_id.as_deref())
                    {
                        push_needed(pid, "PRODUCT");
                    }
                    if let Some(bid) =
                        inst.bias_stream_id.as_deref().or(grp.default_bias_stream_id.as_deref())
                    {
                        push_needed(bid, "BIAS");
                    }
                    if let Some(aid) =
                        inst.atmo_stream_id.as_deref().or(grp.default_atmo_stream_id.as_deref())
                    {
                        push_needed(aid, "ATMO");
                    }
                }
            }
        }

        let mut stopped = Vec::new();
        for (sid, role) in needed {
            let Some(stm) = stream_map.get(sid.as_str()) else { continue };
            let srt = inner.stream_rt.get(&sid);
            let is_running = stm.enabled
                && srt.is_some_and(|rt| rt.active && matches!(rt.state.as_str(), "streaming" | "connecting"));
            if !is_running {
                stopped.push(StoppedStreamPromptItem {
                    stream_id: stm.id.clone(),
                    endpoint: canonical_endpoint(&stm.caster_host, stm.caster_port, &stm.mountpoint),
                    role: role.into(),
                    caster_host: stm.caster_host.clone(),
                    caster_port: stm.caster_port,
                    mountpoint: stm.mountpoint.clone(),
                    state: srt.map(|r| r.state.clone()).unwrap_or_else(|| "idle".into()),
                });
            }
        }
        stopped
    }

    /// Register any new `.opt` streams in `STOPPED` state (with DPAPI account credentials) and return those currently `STOPPED`.
    pub fn check_live_request_streams(
        &self,
        request: &LiveRequest,
    ) -> Result<Vec<StoppedStreamPromptItem>, String> {
        self.sync_from_engine();
        let values = crate::realtime::parse_live_request_values(request)?;
        let record_only = values.get("GNSS_PMode").is_some_and(|v| v == "0");
        let roles = extract_opt_stream_roles(&values);

        let mut stopped = Vec::new();
        let mut seen = HashSet::new();

        for (role, host, port, mount, user, pass, dt, fmt, req_mode) in roles {
            let ep = canonical_endpoint(&host, port, &mount);
            if !seen.insert(ep.clone()) {
                continue;
            }
            let acc_id = if !user.is_empty() {
                let existing = {
                    let inner = self.inner.lock().unwrap();
                    inner
                        .config
                        .accounts
                        .iter()
                        .find(|a| {
                            a.caster_host.eq_ignore_ascii_case(&host)
                                && (a.caster_port == port || a.caster_port == 0)
                                && a.user == user
                        })
                        .map(|a| a.id.clone())
                };
                Some(self.upsert_account(NtripAccountInput {
                    id: existing,
                    label: format!("{user}@{host}"),
                    caster_host: host.clone(),
                    caster_port: port,
                    pool_tag: None,
                    user: user.clone(),
                    password: (!pass.is_empty()).then(|| pass.clone()),
                    max_streams: 16,
                    enabled: true,
                })?)
            } else {
                None
            };

            let existing_stm = {
                let inner = self.inner.lock().unwrap();
                inner
                    .config
                    .streams
                    .iter()
                    .find(|s| {
                        s.caster_host.eq_ignore_ascii_case(&host)
                            && s.caster_port == port
                            && s.mountpoint == mount
                    })
                    .map(|s| s.id.clone())
            };

            let stm_id = if let Some(sid) = existing_stm {
                sid
            } else {
                let (kind, prod_type) = infer_stream_kind_from_engine(&fmt, &dt);
                self.upsert_stream(HubStreamInput {
                    id: None,
                    name: mount.clone(),
                    kind: kind.into(),
                    caster_host: host.clone(),
                    caster_port: port,
                    mountpoint: mount.clone(),
                    account_id: acc_id.clone(),
                    anonymous: Some(acc_id.is_none()),
                    format: Some("AUTO".into()),
                    data_type: if dt == "OFF" { "OBS|EPH".into() } else { dt.clone() },
                    product_type: Some(prod_type.into()),
                    request_mode: req_mode,
                    station_code: (role == "ROVE").then(|| mount.clone()),
                    enabled: false,
                    ..Default::default()
                })?
            };

            if self.engine_dir.join(crate::native::platform::CLIENT).is_file() {
                let _ = self.ensure_stream_registered_in_engine(&stm_id, record_only);
            }

            let (is_running, state_str) = {
                let inner = self.inner.lock().unwrap();
                let stm = inner.config.streams.iter().find(|s| s.id == stm_id);
                let srt = inner.stream_rt.get(&stm_id);
                let active = stm.is_some_and(|s| s.enabled)
                    && srt
                        .is_some_and(|r| r.active && matches!(r.state.as_str(), "streaming" | "connecting"));
                (active, srt.map(|r| r.state.clone()).unwrap_or_else(|| "idle".into()))
            };

            if !is_running {
                stopped.push(StoppedStreamPromptItem {
                    stream_id: stm_id,
                    endpoint: ep,
                    role,
                    caster_host: host,
                    caster_port: port,
                    mountpoint: mount,
                    state: state_str,
                });
            }
        }

        Ok(stopped)
    }

    async fn open_ntrip(
        &self,
        host: &str,
        port: u16,
        mount: &str,
        auth: Option<(&str, &str)>,
        v2: &mut bool,
        key: &str,
    ) -> Result<ntrip_transport::Response, String> {
        let mut response = ntrip_transport::open(host, port, mount, auth, *v2).await;
        if *v2 && ntrip_transport::use_v1(&response) {
            self.wait_for_caster(key).await;
            response = ntrip_transport::open(host, port, mount, auth, false).await;
            if response.as_ref().is_ok_and(|response| response.status == 200) {
                *v2 = false;
            }
        }
        let response = response.map_err(|error| error.message)?;
        let retry_after = match response.status {
            429 => Some(response.retry_after.unwrap_or(30)),
            503 => response.retry_after,
            _ => None,
        };
        if let Some(delay) = retry_after {
            self.defer_caster(key, Duration::from_secs(delay.clamp(1, 600)));
        }
        Ok(response)
    }

    pub fn reveal_account_password(&self, account_id: &str) -> Result<String, String> {
        let inner = self.inner.lock().unwrap();
        if !inner.config.accounts.iter().any(|a| a.id == account_id) {
            return Err("NTRIP 账号不存在".into());
        }
        Ok(inner.secrets.get(account_id).cloned().unwrap_or_default())
    }

    pub fn upsert_account(&self, input: NtripAccountInput) -> Result<String, String> {
        let host = input.caster_host.trim().to_string();
        if host.is_empty() || host.chars().any(|c| c.is_control() || c.is_whitespace() || c == '/') {
            return Err("Caster 服务器地址无效".into());
        }
        if input.max_streams == 0 || input.max_streams > 2000 {
            return Err("账号并发上限须在 1–2000 之间".into());
        }
        let id = input
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("acc-{}", &uuid::Uuid::new_v4().to_string()[..8]));
        let pool_tag = input.pool_tag.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| {
            if input.caster_port == 0 {
                host.clone()
            } else {
                format!("{host}:{}", input.caster_port)
            }
        });
        let user = input.user.trim().to_string();
        let mut inner = self.inner.lock().unwrap();
        let secret_changed = if let Some(password) = input.password.filter(|value| !value.is_empty()) {
            inner.secrets.insert(id.clone(), password);
            true
        } else {
            false
        };
        let record = StoredAccount {
            id: id.clone(),
            label: if input.label.trim().is_empty() {
                format!("{user}@{host}")
            } else {
                input.label.trim().into()
            },
            caster_host: host,
            caster_port: input.caster_port,
            pool_tag,
            user,
            max_streams: input.max_streams,
            enabled: input.enabled,
        };
        let streams_to_restart: Vec<String> = if secret_changed && record.enabled {
            inner
                .config
                .streams
                .iter()
                .filter(|stream| {
                    stream.enabled
                        && Self::account_matches_caster(&record, &stream.caster_host, stream.caster_port)
                        && inner.stream_rt.get(&stream.id).is_some_and(|runtime| runtime.state == "error")
                })
                .map(|stream| stream.id.clone())
                .collect()
        } else {
            Vec::new()
        };
        if let Some(existing) = inner.config.accounts.iter_mut().find(|a| a.id == id) {
            *existing = record;
        } else {
            inner.config.accounts.push(record);
        }
        let health = inner.account_rt.entry(id.clone()).or_default();
        health.auth_failures = 0;
        health.last_error = None;
        self.save_config_locked(&inner);
        if secret_changed {
            self.save_secrets_locked(&inner);
        }
        drop(inner);
        for sid in streams_to_restart {
            let _ = self.stop_stream(&sid);
            let _ = self.ensure_stream_started(&sid);
        }
        Ok(id)
    }

    pub fn remove_account(&self, account_id: &str) -> Result<(), String> {
        let mut inner = self.inner.lock().unwrap();
        inner.config.accounts.retain(|a| a.id != account_id);
        let removed_secret = inner.secrets.remove(account_id).is_some();
        inner.account_rt.remove(account_id);
        for s in &mut inner.config.streams {
            if s.account_id.as_deref() == Some(account_id) {
                s.account_id = None;
            }
        }
        self.save_config_locked(&inner);
        if removed_secret {
            self.save_secrets_locked(&inner);
        }
        Ok(())
    }

    pub fn upsert_stream(&self, input: HubStreamInput) -> Result<String, String> {
        let host = input.caster_host.trim().to_string();
        let mount = input.mountpoint.trim().trim_start_matches('/').to_string();
        ntrip_transport::validate_endpoint(&host, input.caster_port, &mount)?;
        if mount.is_empty() {
            return Err("请填写完整的服务器地址、端口与挂载点".into());
        }
        if !is_valid_stream_role(input.kind.as_str()) {
            return Err("不支持的数据流类型".into());
        }
        let normalized_roles = normalize_stream_roles(&input.kind, &input.roles, &input.data_type);
        let primary_kind = if normalized_roles.iter().any(|r| r == &input.kind) {
            input.kind.clone()
        } else {
            normalized_roles.first().cloned().unwrap_or_else(|| input.kind.clone())
        };

        let mut inner = self.inner.lock().unwrap();
        // Deduplicate by `(caster_host, caster_port, mountpoint)` when creating new streams!
        if input.id.is_none() {
            let found_dup = inner.config.streams.iter_mut().find(|s| {
                s.caster_host.eq_ignore_ascii_case(&host)
                    && s.caster_port == input.caster_port
                    && s.mountpoint == mount
            });
            if let Some(dup) = found_dup {
                let id = dup.id.clone();
                let start_now = input.enabled && !dup.enabled;
                let mut changed = false;
                let mut merged_roles = normalize_stream_roles(&dup.kind, &dup.roles, &dup.data_type);
                for r in &normalized_roles {
                    if !merged_roles.iter().any(|existing| existing == r) {
                        merged_roles.push(r.clone());
                        changed = true;
                    }
                }
                let merged_roles = normalize_stream_roles(&dup.kind, &merged_roles, &dup.data_type);
                if dup.roles != merged_roles {
                    dup.roles = merged_roles.clone();
                    dup.data_type = merge_data_type_with_roles(&dup.data_type, &merged_roles);
                    changed = true;
                }
                if let Some(details) = input.details.filter(|details| !details.is_empty()) {
                    dup.details = details;
                    changed = true;
                }
                if dup.account_id.is_none() && input.account_id.as_ref().is_some_and(|a| !a.is_empty()) {
                    dup.account_id = input.account_id;
                    dup.anonymous = false;
                    changed = true;
                }
                if dup.request_mode.is_none() {
                    if let Some(rm) = normalize_request_mode(input.request_mode.as_deref()) {
                        dup.request_mode = Some(rm);
                        changed = true;
                    }
                }
                let was_enabled = dup.enabled;
                if changed {
                    self.save_config_locked(&inner);
                }
                drop(inner);
                if start_now || (changed && was_enabled) {
                    let _ = self.ensure_stream_started(&id);
                }
                return Ok(id);
            }
        }

        let id = input
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("stm-{}", &uuid::Uuid::new_v4().to_string()[..8]));
        let default_dt = default_data_type_for_roles(&normalized_roles);
        let lat = input.latitude.filter(|v| v.is_finite() && (-90.0..=90.0).contains(v));
        let lon = input.longitude.filter(|v| v.is_finite() && (-180.0..=180.0).contains(v));
        if input.nmea == Some(true) && (lat.is_none() || lon.is_none()) {
            return Err("挂载点要求 GGA，请填写接收位置的纬度和经度".into());
        }
        let continent = input
            .continent
            .filter(|s| !s.trim().is_empty())
            .or_else(|| lat.zip(lon).map(|(la, lo)| infer_continent(la, lo).to_string()))
            .unwrap_or_default();

        let prev_record_raw =
            inner.config.streams.iter().find(|s| s.id == id).map(|s| s.record_raw).unwrap_or(false);
        let resolved_dt = if input.data_type.trim().is_empty() {
            default_dt
        } else {
            merge_data_type_with_roles(input.data_type.trim(), &normalized_roles)
        };
        let record = StoredStream {
            id: id.clone(),
            name: if input.name.trim().is_empty() { mount.clone() } else { input.name.trim().to_string() },
            kind: primary_kind,
            roles: normalized_roles,
            caster_host: host,
            caster_port: input.caster_port,
            mountpoint: mount.clone(),
            account_id: input.account_id.filter(|s| !s.trim().is_empty()),
            anonymous: input.anonymous.unwrap_or(false),
            nmea: input.nmea.unwrap_or(false),
            details: input.details.unwrap_or_default(),
            format: normalize_stream_format(input.format.as_deref()),
            data_type: resolved_dt,
            product_type: input
                .product_type
                .filter(|s| matches!(s.as_str(), "SSR" | "HAS" | "B2B"))
                .unwrap_or_else(|| "SSR".into()),
            request_mode: normalize_request_mode(input.request_mode.as_deref()),
            station_code: input
                .station_code
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| mount.clone()),
            country: input.country.unwrap_or_default().trim().to_string(),
            continent,
            latitude: lat,
            longitude: lon,
            record_raw: input.record_raw.unwrap_or(prev_record_raw),
            enabled: input.enabled,
        };
        let was_enabled = record.enabled;
        let old_ep = inner
            .config
            .streams
            .iter()
            .find(|s| s.id == id)
            .map(|s| canonical_endpoint(&s.caster_host, s.caster_port, &s.mountpoint));
        let new_ep = canonical_endpoint(&record.caster_host, record.caster_port, &record.mountpoint);

        let endpoint_changed = if let Some(existing) = inner.config.streams.iter_mut().find(|s| s.id == id) {
            let changed = existing.caster_host != record.caster_host
                || existing.caster_port != record.caster_port
                || existing.mountpoint != record.mountpoint
                || existing.account_id != record.account_id
                || existing.anonymous != record.anonymous
                || existing.nmea != record.nmea
                || existing.format != record.format
                || existing.product_type != record.product_type
                || existing.request_mode != record.request_mode
                || (record.nmea
                    && (existing.latitude != record.latitude || existing.longitude != record.longitude));
            *existing = record;
            changed
        } else {
            inner.config.streams.push(record);
            false
        };
        let runtime = inner.stream_rt.entry(id.clone()).or_default();
        if endpoint_changed {
            *runtime = StreamRuntime::default();
        }
        self.save_config_locked(&inner);
        drop(inner);

        if endpoint_changed {
            if let Some(prev_ep) = old_ep.filter(|ep| *ep != new_ep) {
                let _ = self.daemon.stop_stream(&prev_ep);
            }
        }
        if was_enabled {
            let _ = self.ensure_stream_started(&id);
        } else {
            let _ = self.stop_stream(&id);
        }
        Ok(id)
    }

    pub fn remove_stream(&self, stream_id: &str) -> Result<(), String> {
        let ep = {
            let inner = self.inner.lock().unwrap();
            let in_use = inner.config.groups.iter().any(|g| {
                g.default_product_stream_id.as_deref() == Some(stream_id)
                    || g.default_bias_stream_id.as_deref() == Some(stream_id)
                    || g.default_atmo_stream_id.as_deref() == Some(stream_id)
                    || g.default_eph_stream_id.as_deref() == Some(stream_id)
                    || g.default_base_obs_stream_id.as_deref() == Some(stream_id)
                    || g.instances.iter().any(|inst| {
                        inst.obs_stream_id == stream_id
                            || inst.product_stream_id.as_deref() == Some(stream_id)
                            || inst.bias_stream_id.as_deref() == Some(stream_id)
                            || inst.atmo_stream_id.as_deref() == Some(stream_id)
                            || inst.base_obs_stream_id.as_deref() == Some(stream_id)
                    })
            });
            if in_use {
                return Err("该数据流仍被分组或测站实例引用，请先解除绑定".into());
            }
            inner
                .config
                .streams
                .iter()
                .find(|s| s.id == stream_id)
                .map(|s| canonical_endpoint(&s.caster_host, s.caster_port, &s.mountpoint))
        };
        let _ = self.stop_stream(stream_id);
        if let Some(ep) = ep {
            let _ = self.daemon.remove_stream(&ep);
        } else {
            let _ = self.daemon.remove_stream(stream_id);
        }
        let mut inner = self.inner.lock().unwrap();
        inner.config.streams.retain(|s| s.id != stream_id);
        inner.stream_rt.remove(stream_id);
        self.save_config_locked(&inner);
        Ok(())
    }

    pub fn batch_toggle_streams(&self, stream_ids: &[String], enabled: bool) -> Result<usize, String> {
        let (touched, _) = self.batch_toggle_streams_tracked(stream_ids, enabled, false)?;
        Ok(touched)
    }

    fn stream_mask_covers(existing_mask: &str, desired_mask: &str) -> bool {
        let cur_upper = existing_mask.to_ascii_uppercase();
        desired_mask
            .split('|')
            .filter(|tok| !tok.is_empty())
            .all(|tok| cur_upper.contains(&tok.to_ascii_uppercase()))
    }

    /// Pipelined + incremental batch toggle for streams.
    /// When `track_bulk` is true, updates `bulk_launch` progress and honors `bulk_cancel`.
    /// Returns `(touched_count, skipped_count)`.
    fn batch_toggle_streams_tracked(
        &self,
        stream_ids: &[String],
        enabled: bool,
        track_bulk: bool,
    ) -> Result<(usize, usize), String> {
        let id_set: HashSet<&str> = stream_ids.iter().map(|s| s.as_str()).collect();
        let mut touched: Vec<String> = Vec::new();
        {
            let mut inner = self.inner.lock().unwrap();
            let mut dirty = false;
            for st in &mut inner.config.streams {
                if id_set.contains(st.id.as_str()) {
                    if st.enabled != enabled {
                        st.enabled = enabled;
                        dirty = true;
                    }
                    touched.push(st.id.clone());
                }
            }
            if dirty {
                self.save_config_locked(&inner);
            }
        }
        if touched.is_empty() {
            return Ok((0, 0));
        }
        if track_bulk {
            let mut bl = self.bulk_launch.lock().unwrap();
            bl.phase = "streams".into();
            bl.streams_total = touched.len();
            bl.streams_done = 0;
            bl.streams_skipped = 0;
        }
        if !self.engine_dir.join(crate::native::platform::CLIENT).is_file() {
            if track_bulk {
                let mut bl = self.bulk_launch.lock().unwrap();
                bl.streams_done = touched.len();
            }
            return Ok((touched.len(), 0));
        }

        let existing_by_ep: HashMap<String, EngineStreamMetrics> = self
            .daemon
            .snapshot_if_running(Duration::from_millis(400))
            .map(|s| s.streams.into_iter().map(|st| (st.endpoint.to_ascii_lowercase(), st)).collect())
            .unwrap_or_default();

        if !enabled {
            let mut eps_to_stop = Vec::new();
            let mut skipped = 0usize;
            {
                let mut inner = self.inner.lock().unwrap();
                for sid in &touched {
                    let ep =
                        inner.config.streams.iter().find(|s| s.id == *sid).map(|cfg| {
                            canonical_endpoint(&cfg.caster_host, cfg.caster_port, &cfg.mountpoint)
                        });
                    if let Some(srt) = inner.stream_rt.get_mut(sid) {
                        srt.active = false;
                        srt.state = "idle".into();
                        srt.active_account_id = None;
                        srt.bps = 0.0;
                        srt.last_error = None;
                    }
                    if let Some(ep_str) = ep {
                        let already_stopped = existing_by_ep
                            .get(&ep_str.to_ascii_lowercase())
                            .is_none_or(|es| es.state == "STOPPED");
                        if already_stopped {
                            skipped += 1;
                        } else {
                            eps_to_stop.push(ep_str);
                        }
                    } else {
                        eps_to_stop.push(sid.clone());
                    }
                }
            }
            for chunk in eps_to_stop.chunks(32) {
                let _ = self.daemon.stop_streams_batch(chunk);
            }
            if track_bulk {
                let mut bl = self.bulk_launch.lock().unwrap();
                bl.streams_done = touched.len();
                bl.streams_skipped = skipped;
            }
            return Ok((touched.len(), skipped));
        }

        // Enabled == true: build all stream specs in one lock pass with O(G + S) mask computation.
        let mut to_upsert: Vec<(String, EngineStreamUpsert)> = Vec::new();
        let mut skipped = 0usize;
        {
            let mut inner = self.inner.lock().unwrap();
            let desired_masks = Self::compute_all_effective_stream_masks_locked(&inner);
            let cfg_map: HashMap<String, StoredStream> =
                inner.config.streams.iter().map(|s| (s.id.clone(), s.clone())).collect();
            for sid in &touched {
                let Some(cfg) = cfg_map.get(sid) else {
                    continue;
                };
                let ep = canonical_endpoint(&cfg.caster_host, cfg.caster_port, &cfg.mountpoint);
                let ep_lower = ep.to_ascii_lowercase();
                let mask = desired_masks.get(sid).cloned().unwrap_or_else(|| cfg.data_type.clone());
                let (creds, no_acc_err) = if cfg.anonymous {
                    (None, None)
                } else if let Some(c) = Self::select_account_locked(
                    &inner,
                    &cfg.caster_host,
                    cfg.caster_port,
                    cfg.account_id.as_deref(),
                    &cfg.id,
                ) {
                    (Some(c), None)
                } else {
                    let (diag, _) =
                        Self::diagnose_no_account_locked(&inner, &cfg.caster_host, cfg.caster_port);
                    (None, Some(diag))
                };

                let existing = existing_by_ep.get(&ep_lower);
                if let Some(ref err) = no_acc_err {
                    let engine_has_creds = existing.is_some_and(|es| es.has_credentials);
                    if !engine_has_creds {
                        let srt = inner.stream_rt.entry(cfg.id.clone()).or_default();
                        srt.active = true;
                        srt.state = "error".into();
                        srt.active_account_id = None;
                        srt.last_error = Some(err.clone());
                        skipped += 1;
                        continue;
                    }
                }

                // Skip redundant stream.upsert when the stream is already active in StreamPool
                // with covering mask, satisfied record_raw, and matching account.
                let already_active = existing.is_some_and(|es| {
                    let active_state = matches!(es.state.as_str(), "STREAMING" | "CONNECTING");
                    let mask_ok = Self::stream_mask_covers(&es.data_type, &mask);
                    let rec_ok = !cfg.record_raw || es.record_raw;
                    let acc_ok = match creds.as_ref() {
                        Some((aid, _, _)) => es.account_id.eq_ignore_ascii_case(aid),
                        None => true,
                    };
                    active_state && mask_ok && rec_ok && acc_ok
                });

                let srt = inner.stream_rt.entry(cfg.id.clone()).or_default();
                srt.active = true;
                srt.active_account_id = creds.as_ref().map(|(aid, _, _)| aid.clone());
                srt.last_error = None;
                if already_active {
                    skipped += 1;
                    continue;
                }
                srt.state = "connecting".into();

                to_upsert.push((
                    cfg.id.clone(),
                    EngineStreamUpsert {
                        id: cfg.id.clone(),
                        host: cfg.caster_host.clone(),
                        port: cfg.caster_port,
                        mount: cfg.mountpoint.clone(),
                        account_id: creds.as_ref().map(|(aid, _, _)| aid.clone()),
                        user: creds.as_ref().map(|(_, u, _)| u.clone()),
                        pass: creds.as_ref().map(|(_, _, p)| p.clone()),
                        mask: Some(mask),
                        format: engine_format_for_stream(cfg).map(str::to_string),
                        request_mode: cfg.request_mode.clone(),
                        send_gga: Some(cfg.nmea),
                        lat: cfg.latitude,
                        lon: cfg.longitude,
                        record_raw: Some(cfg.record_raw || existing.is_some_and(|es| es.record_raw)),
                        autostart: true,
                    },
                ));
            }
        }

        if track_bulk {
            let mut bl = self.bulk_launch.lock().unwrap();
            bl.streams_skipped = skipped;
            bl.streams_done = skipped;
        }

        for chunk in to_upsert.chunks(16) {
            if track_bulk && self.bulk_cancel.load(Ordering::Relaxed) {
                break;
            }
            let specs: Vec<EngineStreamUpsert> = chunk.iter().map(|(_, s)| s.clone()).collect();
            match self.daemon.upsert_streams_batch(&specs) {
                Ok(outcomes) => {
                    let mut errs: Vec<(String, String)> = Vec::new();
                    for ((sid, _), outcome) in chunk.iter().zip(outcomes.into_iter()) {
                        if let Err(e) = outcome {
                            errs.push((sid.clone(), e));
                        }
                    }
                    if !errs.is_empty() {
                        let mut inner = self.inner.lock().unwrap();
                        for (sid, e) in errs {
                            if let Some(srt) = inner.stream_rt.get_mut(&sid) {
                                srt.state = "error".into();
                                srt.last_error = Some(e);
                            }
                        }
                    }
                }
                Err(e) => {
                    let mut inner = self.inner.lock().unwrap();
                    for (sid, _) in chunk {
                        if let Some(srt) = inner.stream_rt.get_mut(sid) {
                            srt.state = "error".into();
                            srt.last_error = Some(e.clone());
                        }
                    }
                    return Err(e);
                }
            }
            if track_bulk {
                let mut bl = self.bulk_launch.lock().unwrap();
                bl.streams_done = (bl.streams_done + chunk.len()).min(bl.streams_total);
            }
        }
        Ok((touched.len(), skipped))
    }

    pub fn batch_retry_streams(&self, stream_ids: &[String]) -> Result<usize, String> {
        let id_set: HashSet<&str> = stream_ids.iter().map(|s| s.as_str()).collect();
        let mut touched: Vec<String> = Vec::new();
        {
            let mut inner = self.inner.lock().unwrap();
            for st in &mut inner.config.streams {
                if id_set.contains(st.id.as_str()) {
                    st.enabled = true;
                    touched.push(st.id.clone());
                }
            }
            if !touched.is_empty() {
                self.save_config_locked(&inner);
            }
        }
        for id in &touched {
            let _ = self.stop_stream(id);
            let _ = self.ensure_stream_started(id);
        }
        Ok(touched.len())
    }

    pub fn batch_remove_streams(
        &self,
        stream_ids: &[String],
        force_unbind: bool,
    ) -> Result<BatchRemoveStreamsResult, String> {
        let id_set: HashSet<&str> = stream_ids.iter().map(|s| s.as_str()).collect();
        if id_set.is_empty() {
            return Ok(BatchRemoveStreamsResult {
                removed_count: 0,
                unbound_instances: 0,
                blocked_running_groups: Vec::new(),
                referencing_idle_groups: Vec::new(),
            });
        }

        let (blocked_running_groups, referencing_idle_groups) = {
            let inner = self.inner.lock().unwrap();
            let mut blocked = Vec::new();
            let mut idle_refs = Vec::new();
            for g in &inner.config.groups {
                let refs = g.default_product_stream_id.as_deref().is_some_and(|s| id_set.contains(s))
                    || g.default_bias_stream_id.as_deref().is_some_and(|s| id_set.contains(s))
                    || g.default_atmo_stream_id.as_deref().is_some_and(|s| id_set.contains(s))
                    || g.default_eph_stream_id.as_deref().is_some_and(|s| id_set.contains(s))
                    || g.default_base_obs_stream_id.as_deref().is_some_and(|s| id_set.contains(s))
                    || g.instances.iter().any(|inst| {
                        id_set.contains(inst.obs_stream_id.as_str())
                            || inst.base_obs_stream_id.as_deref().is_some_and(|s| id_set.contains(s))
                            || inst.product_stream_id.as_deref().is_some_and(|s| id_set.contains(s))
                            || inst.bias_stream_id.as_deref().is_some_and(|s| id_set.contains(s))
                            || inst.atmo_stream_id.as_deref().is_some_and(|s| id_set.contains(s))
                    });
                if refs {
                    let is_running = inner
                        .group_rt
                        .get(&g.id)
                        .is_some_and(|grt| matches!(grt.state.as_str(), "starting" | "running"));
                    if is_running {
                        blocked.push(g.name.clone());
                    } else {
                        idle_refs.push(g.name.clone());
                    }
                }
            }
            (blocked, idle_refs)
        };

        if !blocked_running_groups.is_empty() {
            return Ok(BatchRemoveStreamsResult {
                removed_count: 0,
                unbound_instances: 0,
                blocked_running_groups,
                referencing_idle_groups,
            });
        }
        if !referencing_idle_groups.is_empty() && !force_unbind {
            return Ok(BatchRemoveStreamsResult {
                removed_count: 0,
                unbound_instances: 0,
                blocked_running_groups: Vec::new(),
                referencing_idle_groups,
            });
        }

        let endpoints_to_remove: Vec<String> = {
            let inner = self.inner.lock().unwrap();
            inner
                .config
                .streams
                .iter()
                .filter(|s| id_set.contains(s.id.as_str()))
                .map(|s| canonical_endpoint(&s.caster_host, s.caster_port, &s.mountpoint))
                .collect()
        };
        for id in &id_set {
            let _ = self.stop_stream(id);
        }
        for ep in endpoints_to_remove {
            let _ = self.daemon.remove_stream(&ep);
        }

        let mut inner = self.inner.lock().unwrap();
        let mut unbound_instances = 0usize;
        if !referencing_idle_groups.is_empty() {
            for g in &mut inner.config.groups {
                if g.default_product_stream_id.as_deref().is_some_and(|s| id_set.contains(s)) {
                    g.default_product_stream_id = None;
                }
                if g.default_bias_stream_id.as_deref().is_some_and(|s| id_set.contains(s)) {
                    g.default_bias_stream_id = None;
                }
                if g.default_atmo_stream_id.as_deref().is_some_and(|s| id_set.contains(s)) {
                    g.default_atmo_stream_id = None;
                }
                if g.default_eph_stream_id.as_deref().is_some_and(|s| id_set.contains(s)) {
                    g.default_eph_stream_id = None;
                }
                if g.default_base_obs_stream_id.as_deref().is_some_and(|s| id_set.contains(s)) {
                    g.default_base_obs_stream_id = None;
                }
                let before = g.instances.len();
                g.instances.retain(|inst| !id_set.contains(inst.obs_stream_id.as_str()));
                unbound_instances += before - g.instances.len();
                for inst in &mut g.instances {
                    if inst.base_obs_stream_id.as_deref().is_some_and(|s| id_set.contains(s)) {
                        inst.base_obs_stream_id = None;
                    }
                    if inst.product_stream_id.as_deref().is_some_and(|s| id_set.contains(s)) {
                        inst.product_stream_id = None;
                    }
                    if inst.bias_stream_id.as_deref().is_some_and(|s| id_set.contains(s)) {
                        inst.bias_stream_id = None;
                    }
                    if inst.atmo_stream_id.as_deref().is_some_and(|s| id_set.contains(s)) {
                        inst.atmo_stream_id = None;
                    }
                }
            }
        }

        let before_streams = inner.config.streams.len();
        inner.config.streams.retain(|s| !id_set.contains(s.id.as_str()));
        let removed_count = before_streams - inner.config.streams.len();
        for id in &id_set {
            inner.stream_rt.remove(*id);
        }
        self.save_config_locked(&inner);

        Ok(BatchRemoveStreamsResult {
            removed_count,
            unbound_instances,
            blocked_running_groups: Vec::new(),
            referencing_idle_groups,
        })
    }

    pub fn upsert_group(&self, input: HubGroupInput) -> Result<String, String> {
        self.upsert_group_inner(input, false)
    }

    fn upsert_group_inner(&self, input: HubGroupInput, allow_running: bool) -> Result<String, String> {
        if input.instances.len() > LIMITS.hub_group_instances {
            return Err(format!("单组最多配置 {} 个解算实例", LIMITS.hub_group_instances));
        }
        let id = input
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("group-{}", &uuid::Uuid::new_v4().to_string()[..6]));

        let mut inner = self.inner.lock().unwrap();
        let is_existing = inner.config.groups.iter().any(|g| g.id == id);
        if !is_existing && inner.config.groups.len() >= LIMITS.hub_groups {
            return Err(format!("最多创建 {} 个测站分组", LIMITS.hub_groups));
        }
        let other_instances: usize =
            inner.config.groups.iter().filter(|g| g.id != id).map(|g| g.instances.len()).sum();
        if other_instances + input.instances.len() > LIMITS.hub_total_instances {
            return Err(format!("总解算实例容量上限为 {} 路", LIMITS.hub_total_instances));
        }
        if !allow_running
            && inner.group_rt.get(&id).is_some_and(|grt| matches!(grt.state.as_str(), "starting" | "running"))
        {
            return Err("请先停止该分组运行，再保存分组编排变更".into());
        }

        let instances: Vec<StoredInstance> = input
            .instances
            .into_iter()
            .map(|inst| {
                let iid = inst
                    .id
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| format!("inst-{}", &uuid::Uuid::new_v4().to_string()[..8]));
                StoredInstance {
                    id: iid,
                    station: inst.station.trim().to_string(),
                    label: inst.label.trim().to_string(),
                    obs_stream_id: inst.obs_stream_id,
                    base_obs_stream_id: inst.base_obs_stream_id.filter(|s| !s.is_empty()),
                    product_stream_id: inst.product_stream_id.filter(|s| !s.is_empty()),
                    bias_stream_id: inst.bias_stream_id.filter(|s| !s.is_empty()),
                    atmo_stream_id: inst.atmo_stream_id.filter(|s| !s.is_empty()),
                    profile_override: inst.profile_override,
                    reference_xyz: inst.reference_xyz,
                    base_xyz: inst.base_xyz,
                    latitude: inst.latitude,
                    longitude: inst.longitude,
                    country: inst.country.unwrap_or_default(),
                    continent: inst.continent.unwrap_or_default(),
                    storage_level_override: inst.storage_level_override,
                    enabled: inst.enabled,
                }
            })
            .collect();

        let valid_stream_ids: HashSet<String> = inner.config.streams.iter().map(|s| s.id.clone()).collect();
        let retention = input.retention_days.clamp(1, 90);
        inner.config.retention_days = retention;
        let mut record = StoredGroup {
            id: id.clone(),
            name: if input.name.trim().is_empty() {
                "未命名测站组".into()
            } else {
                input.name.trim().to_string()
            },
            color: if input.color.trim().is_empty() { "#58d8af".into() } else { input.color },
            default_product_stream_id: input.default_product_stream_id.filter(|s| !s.is_empty()),
            default_bias_stream_id: input.default_bias_stream_id.filter(|s| !s.is_empty()),
            default_atmo_stream_id: input.default_atmo_stream_id.filter(|s| !s.is_empty()),
            default_eph_stream_id: input.default_eph_stream_id.filter(|s| !s.is_empty()),
            default_base_obs_stream_id: input.default_base_obs_stream_id.filter(|s| !s.is_empty()),
            default_profile: input.default_profile,
            storage_level: input.storage_level.min(2),
            retention_days: retention,
            worker_threads: input.worker_threads.clamp(1, 16),
            instances,
        };
        sanitize_group_stream_refs(&mut record, &valid_stream_ids);
        if let Some(existing) = inner.config.groups.iter_mut().find(|g| g.id == id) {
            *existing = record;
        } else {
            inner.config.groups.push(record);
        }
        inner.group_rt.entry(id.clone()).or_default();
        self.save_config_locked(&inner);
        Ok(id)
    }

    /// Save group edits and hot-reload solver instances in place when running (without touching streams).
    pub fn save_group_and_reload(&self, input: HubGroupInput, live_hub: &LiveHub) -> Result<String, String> {
        let target_id = input.id.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let (was_running, prev_inst_ids) = if let Some(ref gid) = target_id {
            let inner = self.inner.lock().unwrap();
            let wr = inner
                .group_rt
                .get(gid)
                .is_some_and(|grt| matches!(grt.state.as_str(), "starting" | "running"));
            let pids: HashSet<String> = inner
                .config
                .groups
                .iter()
                .find(|g| g.id == *gid)
                .map(|g| g.instances.iter().map(|i| i.id.clone()).collect())
                .unwrap_or_default();
            (wr, pids)
        } else {
            (false, HashSet::new())
        };
        let next_inst_ids: HashSet<String> = input.instances.iter().filter_map(|i| i.id.clone()).collect();
        let has_enabled = input.instances.iter().any(|i| i.enabled);
        let saved_id = self.upsert_group_inner(input, true)?;

        for removed_id in prev_inst_ids.difference(&next_inst_ids) {
            let _ = self.daemon.remove_app(removed_id);
        }

        if was_running {
            if !has_enabled {
                self.stop_group(&saved_id, live_hub)?;
            } else {
                self.sync_group_solvers_forced(&saved_id, live_hub, true)?;
            }
        }
        Ok(saved_id)
    }

    /// Add existing OBS streams into one or more target groups in one pass, hot-reloading any running target.
    pub fn add_streams_to_groups(
        &self,
        stream_ids: Vec<String>,
        target_group_ids: Vec<String>,
        live_hub: &LiveHub,
    ) -> Result<usize, String> {
        if stream_ids.is_empty() || target_group_ids.is_empty() {
            return Ok(0);
        }
        let target_set: Vec<String> = {
            let mut seen = HashSet::new();
            target_group_ids.into_iter().filter(|id| seen.insert(id.clone())).collect()
        };
        let running_targets: Vec<String> = {
            let inner = self.inner.lock().unwrap();
            target_set
                .iter()
                .filter(|gid| {
                    inner
                        .group_rt
                        .get(gid.as_str())
                        .is_some_and(|rt| matches!(rt.state.as_str(), "starting" | "running"))
                })
                .cloned()
                .collect()
        };

        let added = {
            let mut inner = self.inner.lock().unwrap();
            let smap: HashMap<String, StoredStream> =
                inner.config.streams.iter().map(|s| (s.id.clone(), s.clone())).collect();
            let mut total_instances: usize = inner.config.groups.iter().map(|g| g.instances.len()).sum();
            let mut count = 0usize;
            for gid in &target_set {
                let Some(grp) = inner.config.groups.iter_mut().find(|g| g.id == *gid) else {
                    continue;
                };
                for sid in &stream_ids {
                    if grp.instances.len() >= LIMITS.hub_group_instances
                        || total_instances >= LIMITS.hub_total_instances
                    {
                        break;
                    }
                    let Some(stm) = smap.get(sid) else {
                        continue;
                    };
                    if !normalize_stream_roles(&stm.kind, &stm.roles, &stm.data_type)
                        .iter()
                        .any(|r| r == "OBS")
                    {
                        continue;
                    }
                    if grp.instances.iter().any(|i| i.obs_stream_id == *sid && i.profile_override.is_none()) {
                        continue;
                    }
                    let station = if stm.station_code.is_empty() {
                        stm.mountpoint.clone()
                    } else {
                        stm.station_code.clone()
                    };
                    let mode = grp.default_profile.mode.clone();
                    grp.instances.push(StoredInstance {
                        id: format!("inst-{}", &uuid::Uuid::new_v4().to_string()[..8]),
                        station: station.clone(),
                        label: format!("{station} · {mode}"),
                        obs_stream_id: stm.id.clone(),
                        base_obs_stream_id: None,
                        product_stream_id: None,
                        bias_stream_id: None,
                        atmo_stream_id: None,
                        profile_override: None,
                        reference_xyz: None,
                        base_xyz: None,
                        latitude: stm.latitude,
                        longitude: stm.longitude,
                        country: stm.country.clone(),
                        continent: stm.continent.clone(),
                        storage_level_override: None,
                        enabled: true,
                    });
                    total_instances += 1;
                    count += 1;
                }
            }
            if count > 0 {
                self.save_config_locked(&inner);
            }
            count
        };

        if added > 0 {
            for gid in &running_targets {
                self.sync_group_solvers(gid, live_hub, true)?;
            }
        }
        Ok(added)
    }

    pub fn batch_upsert_streams(
        &self,
        streams: Vec<HubStreamInput>,
        target_group_ids: Vec<String>,
        live_hub: &LiveHub,
    ) -> Result<BatchUpsertHubStreamsResult, String> {
        let mut stream_ids = Vec::with_capacity(streams.len());
        let mut obs_ids = Vec::new();
        for item in streams {
            let is_obs =
                normalize_stream_roles(&item.kind, &item.roles, &item.data_type).iter().any(|r| r == "OBS");
            let sid = self.upsert_stream(item)?;
            if is_obs {
                obs_ids.push(sid.clone());
            }
            stream_ids.push(sid);
        }
        let added_count = stream_ids.len();
        let group_instances_added = if !target_group_ids.is_empty() && !obs_ids.is_empty() {
            self.add_streams_to_groups(obs_ids, target_group_ids, live_hub)?
        } else {
            0
        };
        Ok(BatchUpsertHubStreamsResult { stream_ids, added_count, group_instances_added })
    }

    pub fn transfer_instances(
        &self,
        source_group_id: &str,
        target_group_id: &str,
        instance_ids: Vec<String>,
        copy_only: bool,
        live_hub: &LiveHub,
    ) -> Result<TransferHubInstancesResult, String> {
        if source_group_id == target_group_id {
            return Err("源分组与目标分组不能相同".into());
        }
        if instance_ids.is_empty() {
            return Ok(TransferHubInstancesResult { transferred_count: 0, skipped_duplicates: 0 });
        }
        let id_set: HashSet<String> = instance_ids.into_iter().collect();

        let (src_running, dst_running) = {
            let inner = self.inner.lock().unwrap();
            let Some(src) = inner.config.groups.iter().find(|g| g.id == source_group_id) else {
                return Err("找不到源测站分组".into());
            };
            let Some(dst) = inner.config.groups.iter().find(|g| g.id == target_group_id) else {
                return Err("找不到目标测站分组".into());
            };
            let moving_count = src.instances.iter().filter(|i| id_set.contains(&i.id)).count();
            if dst.instances.len() + moving_count > LIMITS.hub_group_instances {
                return Err(format!("目标分组超过单组 {} 路实例上限", LIMITS.hub_group_instances));
            }
            if copy_only {
                let total: usize = inner.config.groups.iter().map(|g| g.instances.len()).sum();
                if total + moving_count > LIMITS.hub_total_instances {
                    return Err(format!("总解算实例容量上限为 {} 路", LIMITS.hub_total_instances));
                }
            }
            let sr = inner
                .group_rt
                .get(source_group_id)
                .is_some_and(|rt| matches!(rt.state.as_str(), "starting" | "running"));
            let dr = inner
                .group_rt
                .get(target_group_id)
                .is_some_and(|rt| matches!(rt.state.as_str(), "starting" | "running"));
            (sr, dr)
        };

        let mut transferred_count = 0usize;
        let mut skipped_duplicates = 0usize;
        let mut moved_ids = HashSet::new();
        {
            let mut inner = self.inner.lock().unwrap();
            let picked: Vec<StoredInstance> = inner
                .config
                .groups
                .iter()
                .find(|g| g.id == source_group_id)
                .map(|g| g.instances.iter().filter(|i| id_set.contains(&i.id)).cloned().collect())
                .unwrap_or_default();

            if let Some(dst) = inner.config.groups.iter_mut().find(|g| g.id == target_group_id) {
                for mut inst in picked {
                    let dup = dst.instances.iter().any(|d| {
                        d.obs_stream_id == inst.obs_stream_id
                            && d.profile_override.is_none()
                            && inst.profile_override.is_none()
                    });
                    if dup {
                        skipped_duplicates += 1;
                        continue;
                    }
                    moved_ids.insert(inst.id.clone());
                    if copy_only {
                        inst.id = format!("inst-{}", &uuid::Uuid::new_v4().to_string()[..8]);
                    }
                    dst.instances.push(inst);
                    transferred_count += 1;
                }
            }
            if !copy_only && !moved_ids.is_empty() {
                if let Some(src) = inner.config.groups.iter_mut().find(|g| g.id == source_group_id) {
                    src.instances.retain(|i| !moved_ids.contains(&i.id));
                }
            }
            self.save_config_locked(&inner);
        }

        if transferred_count > 0 {
            if src_running && !copy_only {
                let any_left = {
                    let inner = self.inner.lock().unwrap();
                    inner
                        .config
                        .groups
                        .iter()
                        .find(|g| g.id == source_group_id)
                        .is_some_and(|g| g.instances.iter().any(|i| i.enabled))
                };
                if any_left {
                    self.sync_group_solvers(source_group_id, live_hub, true)?;
                } else {
                    self.stop_group(source_group_id, live_hub)?;
                }
            }
            if dst_running {
                self.sync_group_solvers(target_group_id, live_hub, true)?;
            }
        }
        Ok(TransferHubInstancesResult { transferred_count, skipped_duplicates })
    }

    pub fn duplicate_group(
        &self,
        source_group_id: &str,
        new_name: String,
        color: String,
    ) -> Result<String, String> {
        let mut inner = self.inner.lock().unwrap();
        if inner.config.groups.len() >= LIMITS.hub_groups {
            return Err(format!("最多创建 {} 个测站分组", LIMITS.hub_groups));
        }
        let Some(src) = inner.config.groups.iter().find(|g| g.id == source_group_id).cloned() else {
            return Err("找不到源测站分组".into());
        };
        let total: usize = inner.config.groups.iter().map(|g| g.instances.len()).sum();
        if total + src.instances.len() > LIMITS.hub_total_instances {
            return Err(format!("总解算实例容量上限为 {} 路", LIMITS.hub_total_instances));
        }
        let new_id = format!("group-{}", &uuid::Uuid::new_v4().to_string()[..6]);
        let mut cloned = src;
        cloned.id = new_id.clone();
        cloned.name = if new_name.trim().is_empty() {
            format!("{} · 副本", cloned.name)
        } else {
            new_name.trim().to_string()
        };
        if !color.trim().is_empty() {
            cloned.color = color;
        }
        for inst in &mut cloned.instances {
            inst.id = format!("inst-{}", &uuid::Uuid::new_v4().to_string()[..8]);
        }
        inner.config.groups.push(cloned);
        inner.group_rt.entry(new_id.clone()).or_default();
        self.save_config_locked(&inner);
        Ok(new_id)
    }

    pub fn remove_group(&self, group_id: &str, live_hub: &LiveHub) -> Result<(), String> {
        self.stop_group(group_id, live_hub)?;
        let inst_ids: Vec<String> = {
            let mut inner = self.inner.lock().unwrap();
            if inner.config.groups.len() <= 1 {
                return Err("至少保留 1 个测站分组".into());
            }
            let ids = inner
                .config
                .groups
                .iter()
                .find(|g| g.id == group_id)
                .map(|g| g.instances.iter().map(|i| i.id.clone()).collect())
                .unwrap_or_default();
            inner.config.groups.retain(|g| g.id != group_id);
            inner.group_rt.remove(group_id);
            self.save_config_locked(&inner);
            ids
        };
        for id in inst_ids {
            let _ = self.daemon.remove_app(&id);
        }
        Ok(())
    }

    fn build_instance_opt_text(
        profile: &HubSolverProfile,
        product_type: &str,
        reference_xyz: Option<[f64; 3]>,
        base_xyz: Option<[f64; 3]>,
        builtin_antenna: bool,
    ) -> Result<String, String> {
        let mut base_lines = String::new();
        let mut base_dir = PathBuf::from(".");
        let mut inherited_atx: Option<String> = None;
        if let Some(path) = profile.base_opt_path.as_deref().filter(|s| !s.trim().is_empty()) {
            let p = Path::new(path);
            if let Some(parent) = p.parent() {
                base_dir = if parent.file_name().is_some_and(|n| n == "opt" || n == "Data") {
                    parent.parent().unwrap_or(parent).to_path_buf()
                } else {
                    parent.to_path_buf()
                };
            }
            let content = fs::read_to_string(path).map_err(|e| format!("无法读取模板 OPT ({path}): {e}"))?;
            let parsed_base = options::parse(&content);
            inherited_atx = parsed_base.get("GNSS_ATXFile").cloned().filter(|s| !s.is_empty());
            for line in content.lines() {
                let key = line
                    .split_once('=')
                    .or_else(|| line.split_once(':'))
                    .map(|(k, _)| k.trim())
                    .unwrap_or("");
                if key.starts_with("ROVE_NTRIP_")
                    || key.starts_with("BASE_NTRIP_")
                    || key.starts_with("PRODUCT_NTRIP_")
                    || key.starts_with("BIAS_NTRIP_")
                    || key.starts_with("ATMO_NTRIP_")
                    || key.starts_with("EPH_NTRIP_")
                    || key.starts_with("RTIE_")
                    || key.starts_with("UPLOAD_")
                    || key.starts_with("IPSCLIENT_")
                    || key.to_ascii_lowercase().ends_with("password")
                    || key.eq_ignore_ascii_case("GNSS_ATXFile")
                    || key.eq_ignore_ascii_case("GNSS_DCBFile")
                    || key.eq_ignore_ascii_case("GNSS_bUseDCB")
                    || key.eq_ignore_ascii_case("GNSS_bUsePPPRTKIono")
                    || key.eq_ignore_ascii_case("GNSS_bUsePPPRTKTrop")
                    || key.eq_ignore_ascii_case("GNSS_PMode")
                    || key.eq_ignore_ascii_case("GNSS_ARMode")
                    || key.eq_ignore_ascii_case("GNSS_ObsQuality")
                    || key.eq_ignore_ascii_case("GNSS_Dynamics")
                    || key.eq_ignore_ascii_case("GNSS_Domain")
                    || key.eq_ignore_ascii_case("GNSS_Environment")
                {
                    continue;
                }
                base_lines.push_str(line);
                base_lines.push('\n');
            }
        }

        let pmode = match profile.mode.as_str() {
            "SPP" => "1",
            "PPP-RTK" => "3",
            "RTD" => "5",
            "RTK" => "6",
            _ => "2",
        };
        let mut armode = match pmode {
            "1" | "5" => "0",
            _ => profile.effective_ar_mode(),
        };
        if matches!(pmode, "2" | "3") && matches!(product_type, "HAS" | "B2B") {
            armode = "0";
        }
        let obs_quality = normalize_tier(&profile.obs_quality, options::OBS_QUALITY_VALUES);
        let dynamics = profile.effective_dynamics();
        let domain = normalize_tier(&profile.domain, options::DOMAIN_VALUES);
        let environment = normalize_tier(&profile.environment, options::ENVIRONMENT_VALUES);

        let mut out = base_lines;
        out.push_str("\n# FINDU Stream Hub generated solver options (credentials omitted)\n");
        out.push_str(&format!("GNSS_PMode = {pmode};\n"));
        out.push_str(&format!("GNSS_ARMode = {armode};\n"));
        out.push_str(&format!("GNSS_ObsQuality = {obs_quality};\n"));
        out.push_str(&format!("GNSS_Dynamics = {dynamics};\n"));
        out.push_str(&format!("GNSS_Domain = {domain};\n"));
        out.push_str(&format!("GNSS_Environment = {environment};\n"));
        if profile.base_opt_path.is_none() {
            out.push_str(&format!("GNSS_SatSYS = {};\n", normalize_sat_sys(&profile.systems)));
            out.push_str(&format!("GNSS_ElevMask = {:.1};\n", profile.elev_mask_deg));
            out.push_str(&format!("GNSS_RoveSampleTime = {:.3};\n", profile.sample_interval_sec.max(0.05)));
            if matches!(pmode, "2" | "3") {
                out.push_str("GNSS_PPPRefSys = 0;\n");
            }
            out.push_str("GNSS_bUsePPPAntenna = ON;\n");
            out.push_str("GNSS_bUsePPPWindup = ON;\n");
            out.push_str("GNSS_bUsePPPSolidTide = ON;\n");
            out.push_str(&format!(
                "GNSS_bUsePPPOSB = {};\n",
                if matches!(pmode, "2" | "3") { "ON" } else { "OFF" }
            ));
            out.push_str(&format!(
                "GNSS_bSSRCodeOSB = {};\n",
                if profile.ssr_code_osb { "ON" } else { "OFF" }
            ));
        }
        out.push_str(&format!("PRODUCT_NTRIP_Type = {product_type};\n"));

        if matches!(pmode, "2" | "3") {
            let atx_cand = profile
                .atx_file_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or(inherited_atx);
            if let Some(raw_atx) = atx_cand {
                let resolved = options::absolute(&base_dir, &raw_atx);
                if resolved.is_file() {
                    if let Ok(ep) = options::engine_path(&resolved) {
                        out.push_str(&format!("GNSS_ATXFile = {ep};\n"));
                    }
                } else if !builtin_antenna {
                    return Err(format!("ANTEX 文件不存在：{raw_atx}"));
                }
            }
        }

        if let Some([x, y, z]) = reference_xyz {
            out.push_str(&format!("GNSS_RefPoss = {x:.4},{y:.4},{z:.4};\n"));
        }
        if let Some([bx, by, bz]) = base_xyz {
            out.push_str(&format!("GNSS_BaseXYZ = {bx:.4},{by:.4},{bz:.4};\n"));
        }
        out.push_str("RTIE_bSendSolDB = OFF;\nRTIE_bSiteInfoFromDB = OFF;\n");
        Ok(out)
    }

    #[allow(clippy::type_complexity)]
    fn prepare_group_instance_opts(
        &self,
        group_id: &str,
        preserve_active_offsets: bool,
    ) -> Result<
        (
            StoredGroup,
            HashMap<String, StoredStream>,
            Vec<String>,
            PathBuf,
            HashMap<String, (PathBuf, PathBuf, Option<(PathBuf, u64)>)>,
            HashSet<String>,
        ),
        String,
    > {
        let manifest: Value = serde_json::from_slice(
            &fs::read(self.engine_dir.join("manifest.json")).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        let builtin_antenna = manifest["capabilities"]["realtime_builtin_satellite_antenna"] == 1;

        let (group, stream_map, focused_snapshot, prev_dirs, prev_active_ids) = {
            let inner = self.inner.lock().unwrap();
            let Some(g) = inner.config.groups.iter().find(|g| g.id == group_id).cloned() else {
                return Err("找不到该测站分组".into());
            };
            let smap: HashMap<String, StoredStream> =
                inner.config.streams.iter().map(|s| (s.id.clone(), s.clone())).collect();
            let (pdirs, pactive) = if let Some(grt) = inner.group_rt.get(group_id) {
                let active_set: HashSet<String> =
                    grt.instance_summaries.iter().filter(|(_, s)| s.active).map(|(k, _)| k.clone()).collect();
                (grt.instance_dirs.clone(), active_set)
            } else {
                (HashMap::new(), HashSet::new())
            };
            (g, smap, inner.focused_ids.clone(), pdirs, pactive)
        };

        if let Some(eph_id) = &group.default_eph_stream_id {
            if !stream_map.contains_key(eph_id) {
                return Err(format!("分组引用的星历流 {eph_id} 不存在"));
            }
        }

        let group_dir = self.hub_root.join(&group.id);
        fs::create_dir_all(&group_dir).map_err(|e| e.to_string())?;

        let mut instance_dirs = HashMap::new();
        let mut changed_opts = HashSet::new();
        for inst in &group.instances {
            let profile = inst.profile_override.as_ref().unwrap_or(&group.default_profile);
            if !stream_map.contains_key(&inst.obs_stream_id) {
                if inst.enabled {
                    return Err(format!("测站 {} 引用的观测流不存在", inst.station));
                }
                continue;
            }
            let mut prod_type = "SSR";
            if matches!(profile.mode.as_str(), "RTK" | "RTD") {
                let Some(base_id) =
                    inst.base_obs_stream_id.as_ref().or(group.default_base_obs_stream_id.as_ref())
                else {
                    if inst.enabled {
                        return Err(format!("{} 实例 {} 需要配置基准站观测流", profile.mode, inst.label));
                    }
                    continue;
                };
                if !stream_map.contains_key(base_id) {
                    if inst.enabled {
                        return Err(format!("{} 实例 {} 引用的基准站流不存在", profile.mode, inst.label));
                    }
                    continue;
                }
            } else if profile.mode != "SPP" {
                let Some(prod_id) =
                    inst.product_stream_id.as_ref().or(group.default_product_stream_id.as_ref())
                else {
                    if inst.enabled {
                        return Err(format!("PPP 实例 {} 需要绑定 SSR/产品流", inst.label));
                    }
                    continue;
                };
                let Some(pstm) = stream_map.get(prod_id) else {
                    if inst.enabled {
                        return Err(format!("PPP 实例 {} 引用的产品流不存在", inst.label));
                    }
                    continue;
                };
                prod_type = pstm.product_type.as_str();
            }

            let insts_root = group_dir.join("instances");
            fs::create_dir_all(&insts_root).map_err(|e| e.to_string())?;
            let claimed: HashSet<PathBuf> = instance_dirs
                .values()
                .map(|(d, _, _): &(PathBuf, PathBuf, Option<(PathBuf, u64)>)| d.clone())
                .collect();
            let desired_dir =
                insts_root.join(readable_instance_dir_name(&inst.station, &inst.label, &inst.id));
            let inst_dir = if let Some((existing, _, _)) = prev_dirs.get(&inst.id) {
                if preserve_active_offsets && prev_active_ids.contains(&inst.id) && existing.is_dir() {
                    existing.clone()
                } else if existing != &desired_dir && existing.is_dir() && !desired_dir.exists() {
                    if fs::rename(existing, &desired_dir).is_ok() {
                        desired_dir.clone()
                    } else {
                        existing.clone()
                    }
                } else {
                    desired_dir.clone()
                }
            } else if desired_dir.is_dir() {
                desired_dir.clone()
            } else if let Some(found) = Self::find_existing_instance_dir(&insts_root, &inst.id, &claimed) {
                if found != desired_dir && !desired_dir.exists() && fs::rename(&found, &desired_dir).is_ok() {
                    desired_dir.clone()
                } else {
                    found
                }
            } else {
                desired_dir.clone()
            };
            fs::create_dir_all(&inst_dir).map_err(|e| e.to_string())?;
            let opt_file = inst_dir.join("instance.opt");

            let initial_sol = if preserve_active_offsets
                && prev_active_ids.contains(&inst.id)
                && prev_dirs.contains_key(&inst.id)
            {
                prev_dirs[&inst.id].2.clone()
            } else {
                crate::results::find_latest_solution_log(&inst_dir)
                    .and_then(|p| fs::metadata(&p).ok().map(|m| (p, m.len())))
            };

            let opt_text = Self::build_instance_opt_text(
                profile,
                prod_type,
                inst.reference_xyz,
                inst.base_xyz,
                builtin_antenna,
            )?;
            if fs::read_to_string(&opt_file).ok().as_deref() != Some(&opt_text) {
                atomic_write_text(&opt_file, &opt_text)?;
                changed_opts.insert(inst.id.clone());
            }
            instance_dirs.insert(inst.id.clone(), (inst_dir, opt_file, initial_sol));
        }

        Ok((group, stream_map, focused_snapshot, group_dir, instance_dirs, changed_opts))
    }

    fn normalize_opt_path_cmp(raw: &str) -> String {
        raw.trim().replace('\\', "/").trim_end_matches('/').to_ascii_lowercase()
    }

    fn app_already_matches(existing: &EngineAppMetrics, spec: &EngineAppUpsert, opt_changed: bool) -> bool {
        if opt_changed || !matches!(existing.state.as_str(), "RUNNING" | "WAITING_STREAM") {
            return false;
        }
        let eq_opt = |a: &str, b: Option<&str>| {
            let b_str = b.unwrap_or("").trim();
            a.trim().eq_ignore_ascii_case(b_str)
        };
        let out_dir_str = options::engine_path(&spec.output_dir).unwrap_or_default();
        Self::normalize_opt_path_cmp(&existing.output_dir) == Self::normalize_opt_path_cmp(&out_dir_str)
            && eq_opt(&existing.rove_stream, spec.rove.as_deref())
            && eq_opt(&existing.base_stream, spec.base.as_deref())
            && eq_opt(&existing.product_stream, spec.product.as_deref())
            && eq_opt(&existing.bias_stream, spec.bias.as_deref())
            && eq_opt(&existing.atmo_stream, spec.atmo.as_deref())
    }

    /// Reconcile a group's `GNSSApp` instances inside `SolverPool` without auto-starting or stopping any stream!
    fn sync_group_solvers(
        &self,
        group_id: &str,
        live_hub: &LiveHub,
        preserve_active_offsets: bool,
    ) -> Result<(), String> {
        self.sync_group_solvers_with_mode(group_id, live_hub, preserve_active_offsets, false, false)
    }

    fn sync_group_solvers_forced(
        &self,
        group_id: &str,
        live_hub: &LiveHub,
        preserve_active_offsets: bool,
    ) -> Result<(), String> {
        self.sync_group_solvers_with_mode(group_id, live_hub, preserve_active_offsets, true, false)
    }

    fn sync_group_solvers_with_mode(
        &self,
        group_id: &str,
        live_hub: &LiveHub,
        preserve_active_offsets: bool,
        force_upsert_active: bool,
        track_bulk: bool,
    ) -> Result<(), String> {
        let esnap = self.daemon.snapshot_if_running(Duration::from_millis(500));
        let existing_streams: HashMap<String, (String, bool)> = esnap
            .as_ref()
            .map(|s| {
                s.streams
                    .iter()
                    .map(|st| (st.endpoint.to_ascii_lowercase(), (st.data_type.clone(), st.record_raw)))
                    .collect()
            })
            .unwrap_or_default();
        let existing_apps: HashMap<String, EngineAppMetrics> =
            esnap.map(|s| s.apps.into_iter().map(|a| (a.id.clone(), a)).collect()).unwrap_or_default();
        let mut reg_cache: HashMap<String, (String, bool)> = HashMap::new();
        self.sync_group_solvers_cached(
            group_id,
            live_hub,
            preserve_active_offsets,
            force_upsert_active,
            track_bulk,
            &existing_streams,
            &existing_apps,
            &mut reg_cache,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn sync_group_solvers_cached(
        &self,
        group_id: &str,
        live_hub: &LiveHub,
        preserve_active_offsets: bool,
        force_upsert_active: bool,
        track_bulk: bool,
        existing_engine_streams: &HashMap<String, (String, bool)>,
        existing_engine_apps: &HashMap<String, EngineAppMetrics>,
        registered_cache: &mut HashMap<String, (String, bool)>,
        run_final_sync: bool,
    ) -> Result<(), String> {
        let (group, stream_map, focused_snapshot, _, instance_dirs, changed_opts) =
            self.prepare_group_instance_opts(group_id, preserve_active_offsets)?;

        if !group.instances.iter().any(|i| i.enabled) {
            return self.stop_group(group_id, live_hub);
        }

        // Phase 1: Deduplicate every stream referenced by enabled instances in this group and record
        // whether ANY referencing instance needs raw recording (`storage >= 2`), fixing the `rec_raw`
        // cache bypass that previously re-upserted shared SSR streams N times.
        let mut needed_streams: HashMap<String, bool> = HashMap::new();
        let mut mark_stream = |sid: &str, need_rec: bool| {
            let entry = needed_streams.entry(sid.to_string()).or_insert(false);
            if need_rec {
                *entry = true;
            }
        };
        if let Some(eph_id) = &group.default_eph_stream_id {
            mark_stream(eph_id, false);
        }
        for inst in group.instances.iter().filter(|i| i.enabled) {
            if !instance_dirs.contains_key(&inst.id) {
                continue;
            }
            let profile = inst.profile_override.as_ref().unwrap_or(&group.default_profile);
            let storage = inst.storage_level_override.unwrap_or(group.storage_level);
            let rec_raw = storage >= 2;
            mark_stream(&inst.obs_stream_id, rec_raw);
            if matches!(profile.mode.as_str(), "RTK" | "RTD") {
                if let Some(bid) =
                    inst.base_obs_stream_id.as_ref().or(group.default_base_obs_stream_id.as_ref())
                {
                    mark_stream(bid, rec_raw);
                }
            } else if profile.mode != "SPP" {
                if let Some(pid) =
                    inst.product_stream_id.as_ref().or(group.default_product_stream_id.as_ref())
                {
                    mark_stream(pid, rec_raw);
                }
                if let Some(bid) = inst
                    .bias_stream_id
                    .as_ref()
                    .or(group.default_bias_stream_id.as_ref())
                    .filter(|id| stream_map.contains_key(*id))
                {
                    mark_stream(bid, false);
                }
                if let Some(aid) = inst
                    .atmo_stream_id
                    .as_ref()
                    .or(group.default_atmo_stream_id.as_ref())
                    .filter(|id| stream_map.contains_key(*id))
                {
                    mark_stream(aid, false);
                }
            }
        }

        // Build stream registration batch (`autostart=false`) under one lock pass with O(G + S) masks.
        let mut stream_reg_specs: Vec<(String, String, bool, EngineStreamUpsert)> = Vec::new();
        {
            let inner = self.inner.lock().unwrap();
            let desired_masks = Self::compute_all_effective_stream_masks_locked(&inner);
            for (sid, need_rec_raw) in &needed_streams {
                if let Some((_, cached_rec)) = registered_cache.get(sid) {
                    if !*need_rec_raw || *cached_rec {
                        continue;
                    }
                }
                let Some(cfg) = stream_map.get(sid) else {
                    return Err(format!("指定的数据流 ({sid}) 不存在"));
                };
                let ep = canonical_endpoint(&cfg.caster_host, cfg.caster_port, &cfg.mountpoint);
                let desired_mask = desired_masks.get(sid).cloned().unwrap_or_else(|| cfg.data_type.clone());
                let effective_rec = cfg.record_raw || *need_rec_raw;
                if let Some((cur_mask, cur_rec)) = existing_engine_streams.get(&ep.to_ascii_lowercase()) {
                    if Self::stream_mask_covers(cur_mask, &desired_mask) && (!effective_rec || *cur_rec) {
                        registered_cache.insert(sid.clone(), (ep, *cur_rec));
                        continue;
                    }
                }
                let creds = if cfg.anonymous {
                    None
                } else {
                    Self::select_account_locked(
                        &inner,
                        &cfg.caster_host,
                        cfg.caster_port,
                        cfg.account_id.as_deref(),
                        &cfg.id,
                    )
                };
                stream_reg_specs.push((
                    sid.clone(),
                    ep,
                    effective_rec,
                    EngineStreamUpsert {
                        id: cfg.id.clone(),
                        host: cfg.caster_host.clone(),
                        port: cfg.caster_port,
                        mount: cfg.mountpoint.clone(),
                        account_id: creds.as_ref().map(|(aid, _, _)| aid.clone()),
                        user: creds.as_ref().map(|(_, u, _)| u.clone()),
                        pass: creds.as_ref().map(|(_, _, p)| p.clone()),
                        mask: Some(desired_mask),
                        format: engine_format_for_stream(cfg).map(str::to_string),
                        request_mode: cfg.request_mode.clone(),
                        send_gga: Some(cfg.nmea),
                        lat: cfg.latitude,
                        lon: cfg.longitude,
                        record_raw: Some(effective_rec),
                        autostart: false,
                    },
                ));
            }
        }

        for chunk in stream_reg_specs.chunks(16) {
            if track_bulk && self.bulk_cancel.load(Ordering::Relaxed) {
                return Ok(());
            }
            let specs: Vec<EngineStreamUpsert> = chunk.iter().map(|(_, _, _, s)| s.clone()).collect();
            let outcomes = self.daemon.upsert_streams_batch(&specs)?;
            for ((sid, ep, eff_rec, _), outcome) in chunk.iter().zip(outcomes.into_iter()) {
                outcome?;
                registered_cache.insert(sid.clone(), (ep.clone(), *eff_rec));
            }
        }

        // Helper to resolve already-registered endpoint for an instance.
        let ep_for = |sid: &str| -> Result<String, String> {
            if let Some((ep, _)) = registered_cache.get(sid) {
                return Ok(ep.clone());
            }
            let Some(cfg) = stream_map.get(sid) else {
                return Err(format!("指定的数据流 ({sid}) 不存在"));
            };
            Ok(canonical_endpoint(&cfg.caster_host, cfg.caster_port, &cfg.mountpoint))
        };

        // Phase 2: Stop disabled active apps in one pipelined batch, and collect only needed app upserts.
        let mut apps_to_stop: Vec<String> = Vec::new();
        let mut apps_to_upsert: Vec<EngineAppUpsert> = Vec::new();
        let mut skipped_apps = 0usize;

        for inst in &group.instances {
            if !inst.enabled {
                let is_active_in_engine = existing_engine_apps
                    .get(&inst.id)
                    .is_some_and(|a| !matches!(a.state.as_str(), "STOPPED" | "FAULT"));
                if is_active_in_engine || existing_engine_apps.is_empty() {
                    apps_to_stop.push(inst.id.clone());
                }
                continue;
            }
            let Some((inst_dir, opt_file, _)) = instance_dirs.get(&inst.id) else {
                continue;
            };
            let profile = inst.profile_override.as_ref().unwrap_or(&group.default_profile);
            let storage = inst.storage_level_override.unwrap_or(group.storage_level);

            let rove_ep = ep_for(&inst.obs_stream_id)?;
            let mut base_ep = None;
            let mut prod_ep = None;
            let mut bias_ep = None;
            let mut atmo_ep = None;

            if matches!(profile.mode.as_str(), "RTK" | "RTD") {
                if let Some(bid) =
                    inst.base_obs_stream_id.as_ref().or(group.default_base_obs_stream_id.as_ref())
                {
                    base_ep = Some(ep_for(bid)?);
                }
            } else if profile.mode != "SPP" {
                if let Some(pid) =
                    inst.product_stream_id.as_ref().or(group.default_product_stream_id.as_ref())
                {
                    prod_ep = Some(ep_for(pid)?);
                }
                if let Some(bid) = inst
                    .bias_stream_id
                    .as_ref()
                    .or(group.default_bias_stream_id.as_ref())
                    .filter(|id| stream_map.contains_key(*id))
                {
                    bias_ep = Some(ep_for(bid)?);
                }
                if let Some(aid) = inst
                    .atmo_stream_id
                    .as_ref()
                    .or(group.default_atmo_stream_id.as_ref())
                    .filter(|id| stream_map.contains_key(*id))
                {
                    atmo_ep = Some(ep_for(aid)?);
                }
            }

            let spec = EngineAppUpsert {
                id: inst.id.clone(),
                station: inst.station.clone(),
                label: inst.label.clone(),
                opt_file: Some(opt_file.clone()),
                output_dir: inst_dir.clone(),
                rove: Some(rove_ep),
                base: base_ep,
                product: prod_ep,
                bias: bias_ep,
                atmo: atmo_ep,
                storage_level: Some(storage),
                focused: Some(focused_snapshot.contains(&inst.id)),
                autostart: true,
                overrides: Vec::new(),
            };

            if !force_upsert_active
                && existing_engine_apps
                    .get(&inst.id)
                    .is_some_and(|ex| Self::app_already_matches(ex, &spec, changed_opts.contains(&inst.id)))
            {
                skipped_apps += 1;
                continue;
            }
            apps_to_upsert.push(spec);
        }

        if !apps_to_stop.is_empty() {
            let _ = self.daemon.stop_apps_batch(&apps_to_stop);
        }

        if track_bulk && skipped_apps > 0 {
            let mut bl = self.bulk_launch.lock().unwrap();
            bl.solvers_skipped += skipped_apps;
            bl.solvers_done = (bl.solvers_done + skipped_apps).min(bl.solvers_total);
        }

        for chunk in apps_to_upsert.chunks(12) {
            if track_bulk && self.bulk_cancel.load(Ordering::Relaxed) {
                break;
            }
            let outcomes = self.daemon.upsert_apps_batch(chunk)?;
            for outcome in outcomes {
                outcome?;
            }
            if track_bulk {
                let mut bl = self.bulk_launch.lock().unwrap();
                bl.solvers_done = (bl.solvers_done + chunk.len()).min(bl.solvers_total);
            }
        }

        let pid = self.daemon.process_id();
        {
            let mut inner = self.inner.lock().unwrap();
            let grt = inner.group_rt.entry(group_id.into()).or_default();
            grt.state = "running".into();
            grt.process_id = pid;
            grt.error = None;
            grt.alive.store(true, Ordering::SeqCst);
            grt.instance_dirs = instance_dirs;
        }
        if run_final_sync {
            self.sync_from_engine_fresh();
            let _ = self.focus_instances(HubFocus::Refresh, live_hub);
        }
        Ok(())
    }

    pub fn start_group(&self, group_id: &str, live_hub: &LiveHub) -> Result<(), String> {
        {
            let inner = self.inner.lock().unwrap();
            let Some(grp) = inner.config.groups.iter().find(|g| g.id == group_id) else {
                return Err("找不到该测站分组".into());
            };
            if grp.instances.is_empty() || !grp.instances.iter().any(|i| i.enabled) {
                return Err("分组内尚无启用的测站实例，请先启用测站".into());
            }
        }
        self.sync_group_solvers(group_id, live_hub, false)
    }

    /// Stop all `GNSSApp` solvers in `group_id` while leaving all `StreamPool` connections completely untouched!
    pub fn stop_group(&self, group_id: &str, live_hub: &LiveHub) -> Result<(), String> {
        let inst_ids: Vec<String> = {
            let mut inner = self.inner.lock().unwrap();
            if let Some(grt) = inner.group_rt.get_mut(group_id) {
                grt.state = "stopped".into();
                grt.process_id = None;
                grt.alive.store(false, Ordering::SeqCst);
                grt.instance_summaries.clear();
            }
            let mut ids = Vec::new();
            if let Some(grp) = inner.config.groups.iter_mut().find(|g| g.id == group_id) {
                for inst in &mut grp.instances {
                    ids.push(inst.id.clone());
                    if !self.shutdown.load(Ordering::Relaxed) {
                        inst.enabled = false;
                    }
                }
                if !self.shutdown.load(Ordering::Relaxed) {
                    self.save_config_locked(&inner);
                }
            }
            ids
        };
        if !inst_ids.is_empty() {
            let _ = self.daemon.stop_apps_batch(&inst_ids);
        }
        let _ = self.focus_instances(HubFocus::Refresh, live_hub);
        Ok(())
    }

    pub fn start_group_all(&self, group_id: &str, live_hub: &LiveHub) -> Result<(), String> {
        self.start_group_all_internal(group_id, live_hub, false)
    }

    fn start_group_all_internal(
        &self,
        group_id: &str,
        live_hub: &LiveHub,
        track_bulk: bool,
    ) -> Result<(), String> {
        let (was_running, total_insts) = {
            let mut inner = self.inner.lock().unwrap();
            let was_running = inner
                .group_rt
                .get(group_id)
                .is_some_and(|rt| matches!(rt.state.as_str(), "starting" | "running"));
            let Some(grp) = inner.config.groups.iter_mut().find(|g| g.id == group_id) else {
                return Err("找不到该测站分组".into());
            };
            if grp.instances.is_empty() {
                return Err("分组内尚无测站实例，请先添加测站".into());
            }
            let total = grp.instances.len();
            let mut dirty = false;
            for inst in &mut grp.instances {
                if !inst.enabled {
                    inst.enabled = true;
                    dirty = true;
                }
            }
            if dirty {
                self.save_config_locked(&inner);
            }
            (was_running, total)
        };
        if track_bulk {
            let mut bl = self.bulk_launch.lock().unwrap();
            bl.phase = "solvers".into();
            bl.solvers_total = total_insts;
            bl.solvers_done = 0;
            bl.solvers_skipped = 0;
        }
        self.sync_group_solvers_with_mode(group_id, live_hub, was_running, false, track_bulk)
    }

    pub fn start_all_groups(&self, live_hub: &LiveHub) -> Result<usize, String> {
        self.start_all_groups_internal(live_hub, false)
    }

    fn start_all_groups_internal(&self, live_hub: &LiveHub, track_bulk: bool) -> Result<usize, String> {
        // Mark all target groups/instances enabled and save config ONCE (avoiding N×760 KiB rewrites).
        let (targets, total_solvers): (Vec<(String, bool)>, usize) = {
            let mut inner = self.inner.lock().unwrap();
            let mut list = Vec::new();
            let mut dirty = false;
            let mut solver_count = 0usize;
            let running_gids: HashSet<String> = inner
                .group_rt
                .iter()
                .filter(|(_, rt)| matches!(rt.state.as_str(), "starting" | "running"))
                .map(|(gid, _)| gid.clone())
                .collect();
            for g in &mut inner.config.groups {
                if g.instances.is_empty() {
                    continue;
                }
                let was_running = running_gids.contains(&g.id);
                let has_disabled = g.instances.iter().any(|i| !i.enabled);
                if !was_running || has_disabled {
                    for inst in &mut g.instances {
                        if !inst.enabled {
                            inst.enabled = true;
                            dirty = true;
                        }
                    }
                    solver_count += g.instances.len();
                    list.push((g.id.clone(), was_running));
                }
            }
            for (gid, _) in &list {
                let grt = inner.group_rt.entry(gid.clone()).or_default();
                if grt.state != "running" {
                    grt.state = "starting".into();
                }
            }
            if dirty {
                self.save_config_locked(&inner);
            }
            (list, solver_count)
        };
        if targets.is_empty() {
            return Ok(0);
        }
        if track_bulk {
            let mut bl = self.bulk_launch.lock().unwrap();
            bl.phase = "solvers".into();
            bl.solvers_total = total_solvers;
            bl.solvers_done = 0;
            bl.solvers_skipped = 0;
        }

        let esnap = self.daemon.snapshot_if_running(Duration::from_millis(500));
        let existing_streams: HashMap<String, (String, bool)> = esnap
            .as_ref()
            .map(|s| {
                s.streams
                    .iter()
                    .map(|st| (st.endpoint.to_ascii_lowercase(), (st.data_type.clone(), st.record_raw)))
                    .collect()
            })
            .unwrap_or_default();
        let existing_apps: HashMap<String, EngineAppMetrics> =
            esnap.map(|s| s.apps.into_iter().map(|a| (a.id.clone(), a)).collect()).unwrap_or_default();
        let mut reg_cache: HashMap<String, (String, bool)> = HashMap::new();

        let mut started = 0usize;
        for (gid, was_running) in targets {
            if track_bulk && self.bulk_cancel.load(Ordering::Relaxed) {
                break;
            }
            self.sync_group_solvers_cached(
                &gid,
                live_hub,
                was_running,
                false,
                track_bulk,
                &existing_streams,
                &existing_apps,
                &mut reg_cache,
                false,
            )?;
            started += 1;
        }
        if !track_bulk {
            self.sync_from_engine_fresh();
            let _ = self.focus_instances(HubFocus::Refresh, live_hub);
        }
        Ok(started)
    }

    /// Non-blocking solvers-first bulk orchestrator for the UI:
    /// 1) Initializes & starts all target `GNSSApp` solvers BEFORE dialing stopped streams so
    ///    `AcquireAllWorkersBarrier` sees zero in-flight epochs (< 0.01 ms per station).
    /// 2) Pipelined-starts all required streams so every station begins solving concurrently.
    /// Returns immediately while updating `bulk_launch` progress in `StreamHubSnapshot`.
    pub fn launch_bulk(&self, req: HubBulkLaunchRequest, live_hub: LiveHub) -> HubBulkLaunchStartResult {
        let job_id = {
            let mut bl = self.bulk_launch.lock().unwrap();
            if bl.active {
                return HubBulkLaunchStartResult {
                    accepted: false,
                    already_running: true,
                    job_id: bl.job_id,
                    message: format!("后台正在执行「{}」，请稍候或先取消当前批次", bl.label),
                };
            }
            bl.job_id = bl.job_id.wrapping_add(1).max(1);
            bl.active = true;
            bl.dismissed = false;
            bl.label = if req.label.trim().is_empty() {
                "批量拉起".into()
            } else {
                req.label.trim().to_string()
            };
            bl.phase = "preparing".into();
            bl.solvers_done = 0;
            bl.solvers_total = 0;
            bl.solvers_skipped = 0;
            bl.streams_done = 0;
            bl.streams_total = req.stream_ids.len();
            bl.streams_skipped = 0;
            bl.started_at = Some(Instant::now());
            bl.finished_at = None;
            bl.elapsed_ms = 0;
            bl.message = None;
            bl.error = None;
            self.bulk_cancel.store(false, Ordering::SeqCst);
            bl.job_id
        };

        let hub = self.clone();
        let _ = std::thread::Builder::new().name("hub-bulk-launch".into()).spawn(move || {
            let res: Result<(), String> = (|| {
                match req.mode.as_str() {
                    "all_groups" => {
                        let _ = hub.start_all_groups_internal(&live_hub, true)?;
                    }
                    "group" => {
                        let gid = req.group_id.as_deref().ok_or("缺少目标分组 ID")?;
                        hub.start_group_all_internal(gid, &live_hub, true)?;
                    }
                    "instances" => {
                        let _ =
                            hub.batch_toggle_instances_internal(&req.instance_ids, true, &live_hub, true)?;
                    }
                    "streams_only" => {}
                    other => return Err(format!("不支持的批量拉起模式：{other}")),
                }

                if !hub.bulk_cancel.load(Ordering::Relaxed) && !req.stream_ids.is_empty() {
                    let _ = hub.batch_toggle_streams_tracked(&req.stream_ids, true, true)?;
                }
                Ok(())
            })();

            hub.sync_from_engine_fresh();
            let _ = hub.focus_instances(HubFocus::Refresh, &live_hub);

            let cancelled = hub.bulk_cancel.load(Ordering::Relaxed);
            let mut bl = hub.bulk_launch.lock().unwrap();
            if bl.job_id == job_id {
                let elapsed = bl.started_at.map(|s| s.elapsed().as_millis() as u64).unwrap_or(0);
                bl.active = false;
                bl.elapsed_ms = elapsed;
                bl.finished_at = Some(Instant::now());
                let secs = (elapsed as f64) / 1000.0;
                match res {
                    Ok(()) if cancelled => {
                        bl.phase = "cancelled".into();
                        bl.message = Some(format!(
                            "已取消：已处理测站 {}/{}、数据流 {}/{}（{:.1}s）",
                            bl.solvers_done, bl.solvers_total, bl.streams_done, bl.streams_total, secs
                        ));
                    }
                    Ok(()) => {
                        bl.phase = "done".into();
                        let mut parts = Vec::new();
                        if bl.solvers_total > 0 {
                            let fresh = bl.solvers_done.saturating_sub(bl.solvers_skipped);
                            if bl.solvers_skipped > 0 {
                                parts.push(format!("测站新起 {} / 跳过已在跑 {}", fresh, bl.solvers_skipped));
                            } else {
                                parts.push(format!("已起 {} 站", bl.solvers_done));
                            }
                        }
                        if bl.streams_total > 0 {
                            let fresh = bl.streams_done.saturating_sub(bl.streams_skipped);
                            if bl.streams_skipped > 0 {
                                parts.push(format!("数据流新开 {} / 跳过在线 {}", fresh, bl.streams_skipped));
                            } else {
                                parts.push(format!("已开 {} 路流", bl.streams_done));
                            }
                        }
                        let detail = if parts.is_empty() {
                            "所有目标已在运行中".to_string()
                        } else {
                            parts.join(" · ")
                        };
                        bl.message = Some(format!("{detail}（耗时 {secs:.1}s）"));
                    }
                    Err(err) => {
                        bl.phase = "error".into();
                        bl.error = Some(err);
                    }
                }
            }
        });

        HubBulkLaunchStartResult {
            accepted: true,
            already_running: false,
            job_id,
            message: "已受理批量拉起任务，正在后台高速下发".into(),
        }
    }

    pub fn cancel_bulk_launch(&self) -> bool {
        let active = self.bulk_launch.lock().unwrap().active;
        if active {
            self.bulk_cancel.store(true, Ordering::SeqCst);
        }
        active
    }

    pub fn dismiss_bulk_launch(&self) {
        let mut bl = self.bulk_launch.lock().unwrap();
        if !bl.active {
            bl.dismissed = true;
        }
    }

    pub fn batch_toggle_instances(
        &self,
        instance_ids: &[String],
        enabled: bool,
        live_hub: &LiveHub,
    ) -> Result<usize, String> {
        self.batch_toggle_instances_internal(instance_ids, enabled, live_hub, false)
    }

    fn batch_toggle_instances_internal(
        &self,
        instance_ids: &[String],
        enabled: bool,
        live_hub: &LiveHub,
        track_bulk: bool,
    ) -> Result<usize, String> {
        let target_set: HashSet<&str> = instance_ids.iter().map(String::as_str).collect();
        if target_set.is_empty() {
            return Ok(0);
        }
        let mut actions: Vec<(String, bool, bool, usize)> = Vec::new();
        let mut changed = 0usize;
        {
            let mut inner = self.inner.lock().unwrap();
            let running_group_ids: HashSet<String> = inner
                .group_rt
                .iter()
                .filter(|(_, rt)| matches!(rt.state.as_str(), "starting" | "running"))
                .map(|(gid, _)| gid.clone())
                .collect();
            for grp in &mut inner.config.groups {
                if !grp.instances.iter().any(|i| target_set.contains(i.id.as_str())) {
                    continue;
                }
                let was_running = running_group_ids.contains(&grp.id);
                if !was_running && enabled {
                    for inst in &mut grp.instances {
                        let next = target_set.contains(inst.id.as_str());
                        if next {
                            changed += 1;
                        }
                        inst.enabled = next;
                    }
                } else {
                    for inst in &mut grp.instances {
                        if target_set.contains(inst.id.as_str()) {
                            let currently_active = was_running && inst.enabled;
                            if currently_active != enabled || inst.enabled != enabled {
                                changed += 1;
                            }
                            inst.enabled = enabled;
                        }
                    }
                }
                let enabled_cnt = grp.instances.iter().filter(|i| i.enabled).count();
                actions.push((grp.id.clone(), was_running, enabled_cnt > 0, enabled_cnt));
            }
            if !actions.is_empty() {
                self.save_config_locked(&inner);
            }
        }
        if track_bulk {
            let total_enabled: usize = actions.iter().map(|(_, _, _, cnt)| *cnt).sum();
            let mut bl = self.bulk_launch.lock().unwrap();
            bl.phase = "solvers".into();
            bl.solvers_total = total_enabled;
            bl.solvers_done = 0;
            bl.solvers_skipped = 0;
        }
        let esnap = self.daemon.snapshot_if_running(Duration::from_millis(500));
        let existing_streams: HashMap<String, (String, bool)> = esnap
            .as_ref()
            .map(|s| {
                s.streams
                    .iter()
                    .map(|st| (st.endpoint.to_ascii_lowercase(), (st.data_type.clone(), st.record_raw)))
                    .collect()
            })
            .unwrap_or_default();
        let existing_apps: HashMap<String, EngineAppMetrics> =
            esnap.map(|s| s.apps.into_iter().map(|a| (a.id.clone(), a)).collect()).unwrap_or_default();
        let mut reg_cache: HashMap<String, (String, bool)> = HashMap::new();

        for (gid, was_running, any_left, _) in actions {
            if track_bulk && self.bulk_cancel.load(Ordering::Relaxed) {
                break;
            }
            if was_running {
                if any_left {
                    self.sync_group_solvers_cached(
                        &gid,
                        live_hub,
                        true,
                        false,
                        track_bulk,
                        &existing_streams,
                        &existing_apps,
                        &mut reg_cache,
                        false,
                    )?;
                } else {
                    self.stop_group(&gid, live_hub)?;
                }
            } else if enabled && any_left {
                self.sync_group_solvers_cached(
                    &gid,
                    live_hub,
                    false,
                    false,
                    track_bulk,
                    &existing_streams,
                    &existing_apps,
                    &mut reg_cache,
                    false,
                )?;
            }
        }
        if !track_bulk {
            self.sync_from_engine_fresh();
            let _ = self.focus_instances(HubFocus::Refresh, live_hub);
        }
        Ok(changed)
    }

    pub fn toggle_instance(
        &self,
        group_id: &str,
        instance_id: &str,
        enabled: bool,
        _isolate_if_starting: bool,
        live_hub: &LiveHub,
    ) -> Result<(), String> {
        let (was_running, any_enabled_left) = {
            let mut inner = self.inner.lock().unwrap();
            let was_running = inner
                .group_rt
                .get(group_id)
                .is_some_and(|rt| matches!(rt.state.as_str(), "starting" | "running"));
            let Some(grp) = inner.config.groups.iter_mut().find(|g| g.id == group_id) else {
                return Err("找不到目标测站分组".into());
            };
            if !grp.instances.iter().any(|i| i.id == instance_id) {
                return Err("找不到目标测站实例".into());
            }
            if !was_running && enabled {
                for inst in &mut grp.instances {
                    inst.enabled = inst.id == instance_id;
                }
            } else if let Some(inst) = grp.instances.iter_mut().find(|i| i.id == instance_id) {
                inst.enabled = enabled;
            }
            let any_left = grp.instances.iter().any(|i| i.enabled);
            self.save_config_locked(&inner);
            (was_running, any_left)
        };

        if was_running {
            if any_enabled_left {
                self.sync_group_solvers(group_id, live_hub, true)?;
            } else {
                self.stop_group(group_id, live_hub)?;
            }
        } else if enabled && any_enabled_left {
            self.sync_group_solvers(group_id, live_hub, false)?;
        }
        Ok(())
    }

    pub fn reset_instance(&self, group_id: &str, instance_id: &str) -> Result<(), String> {
        {
            let inner = self.inner.lock().unwrap();
            let is_running = inner.group_rt.get(group_id).is_some_and(|rt| rt.state == "running");
            if !is_running {
                return Err("该测站所属分组尚未运行".into());
            }
            let Some(grp) = inner.config.groups.iter().find(|g| g.id == group_id) else {
                return Err("找不到目标测站分组".into());
            };
            let Some(inst) = grp.instances.iter().find(|i| i.id == instance_id) else {
                return Err("找不到目标测站实例".into());
            };
            if !inst.enabled {
                return Err("该测站尚未启动".into());
            }
        }
        self.daemon.reset_app(instance_id)
    }

    fn diagnostic_credentials(
        &self,
        host: &str,
        port: u16,
        account_id: Option<&str>,
    ) -> Option<(String, String, String)> {
        let inner = self.inner.lock().unwrap();
        let account = inner.config.accounts.iter().find(|account| {
            account.enabled
                && account_id.is_none_or(|id| id == account.id)
                && Self::account_matches_caster(account, host, port)
                && account_has_credentials(account, &inner.secrets)
        })?;
        Some((
            account.label.clone(),
            account.user.clone(),
            inner.secrets.get(&account.id).cloned().unwrap_or_default(),
        ))
    }

    pub async fn test_stream_connection(&self, input: HubStreamTestInput) -> Result<String, String> {
        let host = input.caster_host.trim();
        let mount = input.mountpoint.trim().trim_start_matches('/');
        ntrip_transport::validate_endpoint(host, input.caster_port, mount)?;
        if mount.is_empty() {
            return Err("请填写挂载点".into());
        }
        let credentials = if input.anonymous {
            None
        } else if let Some(user) = input.user.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(("指定账号".into(), user.into(), input.password.unwrap_or_default()))
        } else {
            self.diagnostic_credentials(host, input.caster_port, input.account_id.as_deref())
        };
        if !input.anonymous && credentials.is_none() {
            return Err("未找到匹配此 Caster 的账号和密码".into());
        }
        let auth = credentials.as_ref().map(|(_, user, pass)| (user.as_str(), pass.as_str()));
        let position = if input.nmea {
            Some(
                input
                    .latitude
                    .filter(|lat| lat.abs() <= 90.0)
                    .zip(input.longitude.filter(|lon| lon.abs() <= 180.0))
                    .ok_or("测试要求 GGA 的挂载点前，请填写接收位置的纬度和经度")?,
            )
        } else {
            None
        };
        let key = Self::caster_key(host, input.caster_port);
        if self.caster_quiet_until(&key).is_some() {
            return Err("Caster 当前要求退避，请在冷却结束后测试".into());
        }
        let mut v2 = normalize_request_mode(input.request_mode.as_deref()).as_deref() != Some("V1");
        let mut response = tokio::time::timeout(Duration::from_secs(20), async {
            self.wait_for_caster(&key).await;
            self.open_ntrip(host, input.caster_port, mount, auth, &mut v2, &key).await
        })
        .await
        .map_err(|_| "错峰排队或握手等待超时，请稍后再测试".to_string())??;
        if response.status != 200 {
            return Err(ntrip_transport::status_message(response.status));
        }
        if response.source_table {
            return Err("Caster 返回了源表，请核对挂载点拼写或播发状态".into());
        }
        if let Some((lat, lon)) = position {
            response.write_gga(&ntrip_transport::gga(lat, lon)).await?;
        }
        let prod_type = input.product_type.as_deref().unwrap_or("SSR").to_ascii_uppercase();
        let label = credentials.as_ref().map_or("匿名", |(label, _, _)| label.as_str());
        let mut scanner = RtcmStreamScanner::new();
        let mut probe_buf: Vec<u8> = Vec::with_capacity(4096);
        let mut total_bytes: usize = 0;
        let mut buf = [0; 8192];
        let detect_sync_label = |data: &[u8]| -> Option<&'static str> {
            if data.windows(3).any(|w| w == [0xAA, 0x44, 0xB5] || w == [0xAA, 0x44, 0x12]) {
                Some("Unicore/Sino")
            } else if data.windows(2).any(|w| w == [0xB5, 0x62]) {
                Some("UBX")
            } else if data.windows(2).any(|w| w == b"$@") {
                Some("SBF")
            } else {
                None
            }
        };
        let outcome = tokio::time::timeout(Duration::from_secs(15), async {
            while let Some(bytes) = response.read(&mut buf).await? {
                if bytes.is_empty() {
                    continue;
                }
                total_bytes += bytes.len();
                if scanner.feed(&bytes) > 0 {
                    return Ok(format!("连接成功，已收到有效 RTCM3 帧（{label}）"));
                }
                if probe_buf.len() < 4096 {
                    let take = (4096 - probe_buf.len()).min(bytes.len());
                    probe_buf.extend_from_slice(&bytes[..take]);
                }
                if let Some(proto) = detect_sync_label(&probe_buf) {
                    return Ok(format!("连接成功，已收到 {total_bytes} 字节 {proto} 帧载荷（{label}）"));
                }
                if matches!(prod_type.as_str(), "HAS" | "B2B") {
                    return Ok(format!(
                        "连接成功，已收到 {total_bytes} 字节 {prod_type} 原始流载荷（{label}）"
                    ));
                }
                if total_bytes >= 512 {
                    return Ok(format!("连接成功，已收到 {total_bytes} 字节原始流载荷（{label}）"));
                }
            }
            if total_bytes > 0 {
                Ok(format!("连接成功，已收到 {total_bytes} 字节原始流载荷（{label}）"))
            } else {
                Err("握手成功后连接已关闭，未收到任何数据载荷".into())
            }
        })
        .await;
        match outcome {
            Ok(res) => res,
            Err(_) if total_bytes > 0 => {
                Ok(format!("连接成功，已收到 {total_bytes} 字节原始流载荷（{label}）"))
            }
            Err(_) => Err("握手成功，但 15 秒内未收到任何数据载荷。请检查挂载点播发状态或 GGA 要求".into()),
        }
    }

    /// Stop every running `GNSSApp` solver in one O(1) engine command while keeping all streams alive.
    pub fn stop_all_groups(&self, live_hub: &LiveHub) {
        {
            let mut inner = self.inner.lock().unwrap();
            for grt in inner.group_rt.values_mut() {
                grt.state = "stopped".into();
                grt.process_id = None;
                grt.alive.store(false, Ordering::SeqCst);
                grt.instance_summaries.clear();
            }
            let persist = !self.shutdown.load(Ordering::Relaxed);
            if persist {
                let mut dirty = false;
                for grp in &mut inner.config.groups {
                    for inst in &mut grp.instances {
                        if inst.enabled {
                            inst.enabled = false;
                            dirty = true;
                        }
                    }
                }
                if dirty {
                    self.save_config_locked(&inner);
                }
            }
        }
        let _ = self.daemon.command_if_running("app.stop ALL");
        let _ = self.focus_instances(HubFocus::Refresh, live_hub);
    }

    pub fn stop_all(&self, live_hub: &LiveHub) {
        self.stop_all_groups(live_hub);
        {
            let mut inner = self.inner.lock().unwrap();
            let persist = !self.shutdown.load(Ordering::Relaxed);
            for srt in inner.stream_rt.values_mut() {
                srt.active = false;
                srt.state = "idle".into();
                srt.bps = 0.0;
                srt.active_account_id = None;
                srt.last_error = None;
            }
            if persist {
                let mut dirty = false;
                for stm in &mut inner.config.streams {
                    if stm.enabled {
                        stm.enabled = false;
                        dirty = true;
                    }
                }
                if dirty {
                    self.save_config_locked(&inner);
                }
            }
        }
        let _ = self.daemon.command_if_running("stream.stop ALL");
        self.shutdown.store(false, Ordering::Relaxed);
    }

    pub fn shutdown_all(&self, live_hub: &LiveHub) {
        self.shutdown.store(true, Ordering::Relaxed);
        self.stop_all(live_hub);
        self.daemon.shutdown();
    }

    /// Persist a station's ENU reference ECEF XYZ (or clear it to auto) and hot-reproject live ENU in place.
    pub fn set_instance_reference_xyz(
        &self,
        group_id: &str,
        instance_id: &str,
        reference_xyz: Option<[f64; 3]>,
        live_hub: &LiveHub,
    ) -> Result<Option<[f64; 3]>, String> {
        if let Some([x, y, z]) = reference_xyz {
            if !x.is_finite() || !y.is_finite() || !z.is_finite() || (x * x + y * y + z * z).sqrt() < 1e6 {
                return Err("参考坐标 ECEF XYZ 无效（需为地固直角坐标，单位米）".into());
            }
        }
        let meta = {
            let mut inner = self.inner.lock().unwrap();
            let Some(grp) = inner.config.groups.iter_mut().find(|g| g.id == group_id) else {
                return Err("找不到目标测站分组".into());
            };
            let Some(inst) = grp.instances.iter_mut().find(|i| i.id == instance_id) else {
                return Err("找不到目标测站实例".into());
            };
            inst.reference_xyz = reference_xyz;
            let station = inst.station.clone();
            let label = inst.label.clone();
            let profile = inst.profile_override.as_ref().unwrap_or(&grp.default_profile);
            let sol_mode = match profile.mode.as_str() {
                "RTK" | "RTD" => "RTK",
                "SPP" => "SPP",
                _ => "PPP",
            }
            .to_string();
            let prod_id = inst.product_stream_id.clone().or_else(|| grp.default_product_stream_id.clone());
            let prod_type = if sol_mode == "PPP" {
                prod_id
                    .as_deref()
                    .and_then(|pid| inner.config.streams.iter().find(|s| s.id == pid))
                    .map(|s| s.product_type.clone())
                    .unwrap_or_else(|| "SSR".into())
            } else {
                sol_mode.clone()
            };
            let opt_file = inner
                .group_rt
                .get(group_id)
                .and_then(|grt| grt.instance_dirs.get(instance_id))
                .map(|(_, opt, _)| opt.clone())
                .unwrap_or_else(|| {
                    self.hub_root.join(group_id).join("instances").join(instance_id).join("instance.opt")
                });
            self.save_config_locked(&inner);
            (station, label, sol_mode, prod_type, opt_file)
        };

        let session_key = format!("hub-{instance_id}");
        if let Ok(rt) = live_hub.runtime(Some(&session_key)) {
            rt.update_cluster_meta(&meta.0, &meta.1, &meta.2, &meta.3, &meta.4, reference_xyz);
        }
        Ok(reference_xyz)
    }

    fn reveal_path_in_os(
        target_file: Option<&Path>,
        fallback_dir: &Path,
    ) -> Result<OpenHubPathResult, String> {
        let dir =
            std::fs::canonicalize(fallback_dir).map_err(|_| "目标目录尚未创建或已被移动".to_string())?;
        if !dir.is_dir() {
            return Err("目标路径不是目录".into());
        }
        if let Some(file) = target_file.filter(|f| f.is_file()) {
            if let Ok(canon) = std::fs::canonicalize(file) {
                let shown = options::display_path(&canon);
                if cfg!(windows) {
                    std::process::Command::new("explorer.exe")
                        .arg(format!("/select,{shown}"))
                        .spawn()
                        .map_err(|e| e.to_string())?;
                } else {
                    std::process::Command::new("xdg-open")
                        .arg(options::display_path(&dir))
                        .spawn()
                        .map_err(|e| e.to_string())?;
                }
                return Ok(OpenHubPathResult { path: shown, found_file: true });
            }
        }
        let shown = options::display_path(&dir);
        std::process::Command::new(if cfg!(windows) { "explorer.exe" } else { "xdg-open" })
            .arg(&shown)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(OpenHubPathResult { path: shown, found_file: false })
    }

    pub fn open_stream_folder(&self, stream_id: &str) -> Result<OpenHubPathResult, String> {
        let mount_lc = {
            let inner = self.inner.lock().unwrap();
            let Some(stm) = inner.config.streams.iter().find(|s| s.id == stream_id) else {
                return Err("找不到目标数据流".into());
            };
            stm.mountpoint.to_ascii_lowercase()
        };
        let raw_dir = self.daemon.raw_record_dir();
        let _ = fs::create_dir_all(&raw_dir);

        let mut latest: Option<(SystemTime, PathBuf)> = None;
        fn scan_raw(dir: &Path, needle: &str, best: &mut Option<(SystemTime, PathBuf)>) {
            let Ok(entries) = fs::read_dir(dir) else { return };
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    scan_raw(&p, needle, best);
                    continue;
                }
                let name_lc = entry.file_name().to_string_lossy().to_ascii_lowercase();
                if !needle.is_empty() && name_lc.contains(needle) {
                    let mtime = entry.metadata().and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
                    if best.as_ref().is_none_or(|(bt, _)| mtime > *bt) {
                        *best = Some((mtime, p));
                    }
                }
            }
        }
        scan_raw(&raw_dir, &mount_lc, &mut latest);
        Self::reveal_path_in_os(latest.as_ref().map(|(_, p)| p.as_path()), &raw_dir)
    }

    fn find_existing_instance_dir(
        insts_root: &Path,
        instance_id: &str,
        claimed: &HashSet<PathBuf>,
    ) -> Option<PathBuf> {
        let exact = insts_root.join(instance_id);
        if exact.is_dir() && !claimed.contains(&exact) {
            return Some(exact);
        }
        let tag = instance_dir_tag(instance_id);
        let suffix = format!("__{tag}");
        let entries = fs::read_dir(insts_root).ok()?;
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() && !claimed.contains(&p) {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.ends_with(&suffix) {
                    return Some(p);
                }
            }
        }
        None
    }

    fn resolve_instance_dir(&self, group_id: &str, instance_id: &str) -> Option<PathBuf> {
        {
            let inner = self.inner.lock().unwrap();
            if let Some(dir) = inner
                .group_rt
                .get(group_id)
                .and_then(|grt| grt.instance_dirs.get(instance_id))
                .map(|(d, _, _)| d.clone())
                .filter(|d| d.is_dir())
            {
                return Some(dir);
            }
            if let Some(inst) = inner
                .config
                .groups
                .iter()
                .find(|g| g.id == group_id)
                .and_then(|g| g.instances.iter().find(|i| i.id == instance_id))
            {
                let desired = self
                    .hub_root
                    .join(group_id)
                    .join("instances")
                    .join(readable_instance_dir_name(&inst.station, &inst.label, &inst.id));
                if desired.is_dir() {
                    return Some(desired);
                }
            }
        }
        Self::find_existing_instance_dir(
            &self.hub_root.join(group_id).join("instances"),
            instance_id,
            &HashSet::new(),
        )
    }

    pub fn open_instance_folder(
        &self,
        group_id: &str,
        instance_id: &str,
    ) -> Result<OpenHubPathResult, String> {
        let Some(inst_dir) = self.resolve_instance_dir(group_id, instance_id) else {
            return Err("该测站尚未生成解算输出目录，请先启动解算".into());
        };
        let target = crate::results::find_latest_solution_log(&inst_dir).or_else(|| {
            let opt = inst_dir.join("instance.opt");
            opt.is_file().then_some(opt)
        });
        Self::reveal_path_in_os(target.as_deref(), &inst_dir)
    }

    /// Attach watchers for the comparison selection and the currently browsed station.
    fn focus_instances(&self, focus: HubFocus, live_hub: &LiveHub) -> Result<Vec<String>, String> {
        struct AttachSpec {
            session_key: String,
            station: String,
            label: String,
            solution_mode: String,
            product_type: String,
            inst_dir: PathBuf,
            opt_file: PathBuf,
            pid: Option<u32>,
            reference_xyz: Option<[f64; 3]>,
            initial_sol: Option<(PathBuf, u64)>,
            alive: Arc<AtomicBool>,
        }

        let mut to_attach = Vec::new();
        let selected;
        let watched;
        {
            let mut inner = self.inner.lock().unwrap();
            let is_running_instance = |id: &str| {
                inner.config.groups.iter().any(|g| {
                    inner.group_rt.get(&g.id).is_some_and(|rt| rt.state == "running")
                        && g.instances.iter().any(|i| i.id == id && i.enabled)
                })
            };
            match focus {
                HubFocus::Selection(ids) => {
                    let mut seen = HashSet::new();
                    inner.focused_ids = ids
                        .into_iter()
                        .filter(|id| !id.trim().is_empty() && seen.insert(id.clone()))
                        .take(LIMITS.comparison_results)
                        .collect();
                    inner.browse_id = None;
                }
                HubFocus::Browse(id) => {
                    if !is_running_instance(&id) {
                        return Err("该测站尚未启动解算，暂无实时详情".into());
                    }
                    inner.browse_id = Some(id);
                }
                HubFocus::Refresh => {
                    if inner.browse_id.as_deref().is_some_and(|id| !is_running_instance(id)) {
                        inner.browse_id = None;
                    }
                }
            }
            selected = inner.focused_ids.clone();
            watched = watched_instances(&selected, inner.browse_id.as_deref());
            let stream_map: HashMap<String, StoredStream> =
                inner.config.streams.iter().map(|s| (s.id.clone(), s.clone())).collect();

            for grp in &inner.config.groups {
                let Some(grt) = inner.group_rt.get(&grp.id) else {
                    continue;
                };
                if grt.state != "running" {
                    continue;
                }
                for inst in &grp.instances {
                    if !inst.enabled || !watched.contains(&inst.id) {
                        continue;
                    }
                    let Some((inst_dir, opt_file, initial_sol)) = grt.instance_dirs.get(&inst.id) else {
                        continue;
                    };
                    let profile = inst.profile_override.as_ref().unwrap_or(&grp.default_profile);
                    let sol_mode = match profile.mode.as_str() {
                        "RTK" | "RTD" => "RTK",
                        "SPP" => "SPP",
                        _ => "PPP",
                    };
                    let prod_type = if sol_mode == "PPP" {
                        inst.product_stream_id
                            .as_ref()
                            .or(grp.default_product_stream_id.as_ref())
                            .and_then(|pid| stream_map.get(pid))
                            .map(|s| s.product_type.as_str())
                            .unwrap_or("SSR")
                    } else {
                        sol_mode
                    };
                    let obs_arp_xyz = inner.stream_rt.get(&inst.obs_stream_id).and_then(|s| s.arp_xyz);
                    to_attach.push(AttachSpec {
                        session_key: format!("hub-{}", inst.id),
                        station: inst.station.clone(),
                        label: inst.label.clone(),
                        solution_mode: sol_mode.into(),
                        product_type: prod_type.into(),
                        inst_dir: inst_dir.clone(),
                        opt_file: opt_file.clone(),
                        pid: grt.process_id,
                        reference_xyz: inst.reference_xyz.or(obs_arp_xyz),
                        initial_sol: initial_sol.clone(),
                        alive: grt.alive.clone(),
                    });
                }
            }
        }

        let hub_focus_set: HashSet<String> = watched.iter().cloned().collect();
        self.daemon.set_hub_focus(&hub_focus_set);

        to_attach.sort_by_key(|spec| {
            let inst_id = spec.session_key.strip_prefix("hub-").unwrap_or("");
            watched.iter().position(|id| id == inst_id).unwrap_or(usize::MAX)
        });

        let mut keep_keys = HashSet::new();
        for (idx, spec) in to_attach.into_iter().enumerate() {
            keep_keys.insert(spec.session_key.clone());
            if let Ok(existing_rt) = live_hub.runtime(Some(&spec.session_key)) {
                if matches!(existing_rt.summary().state.as_str(), "running" | "paused") {
                    existing_rt.update_cluster_meta(
                        &spec.station,
                        &spec.label,
                        &spec.solution_mode,
                        &spec.product_type,
                        &spec.opt_file,
                        spec.reference_xyz,
                    );
                    continue;
                }
            }
            let rt = RealtimeRuntime::new(live_hub.engine_dir(), live_hub.root_dir())
                .with_daemon(self.daemon.clone());
            if rt
                .attach_cluster_dir(
                    &spec.session_key,
                    &spec.station,
                    &spec.label,
                    &spec.solution_mode,
                    &spec.product_type,
                    spec.inst_dir,
                    spec.opt_file,
                    spec.pid,
                    spec.reference_xyz,
                    spec.initial_sol,
                    spec.alive,
                )
                .is_ok()
            {
                live_hub.upsert_cluster_watcher(spec.session_key, rt, idx == 0);
            }
        }
        live_hub.prune_cluster_watchers(&keep_keys);
        Ok(selected)
    }

    /// Fetch NTRIP sourcetable using a specified `account_id` or the caster's load-balanced account pool.
    pub async fn fetch_sourcetable(
        &self,
        caster_host: &str,
        caster_port: u16,
        account_id: Option<&str>,
    ) -> Result<HubSourcetableResult, String> {
        let host = caster_host.trim();
        ntrip_transport::validate_endpoint(host, caster_port, "")?;
        let credentials = self.diagnostic_credentials(host, caster_port, account_id);
        if account_id.is_some() && credentials.is_none() {
            return Err("所选账号缺少密码、已禁用或与此 Caster 不匹配".into());
        }
        let key = Self::caster_key(host, caster_port);
        if self.caster_quiet_until(&key).is_some() {
            return Err("Caster 当前要求退避，请在冷却结束后拉取源表".into());
        }
        let mut v2 = true;
        let (mountpoints, used_account) = tokio::time::timeout(Duration::from_secs(25), async {
            self.wait_for_caster(&key).await;
            let mut response = self.open_ntrip(host, caster_port, "", None, &mut v2, &key).await?;
            let mut used_account = false;
            if matches!(response.status, 401 | 403) {
                if let Some((_, user, pass)) = &credentials {
                    self.wait_for_caster(&key).await;
                    response =
                        self.open_ntrip(host, caster_port, "", Some((user, pass)), &mut v2, &key).await?;
                    used_account = true;
                }
            }
            if response.status != 200 {
                return Err(ntrip_transport::status_message(response.status));
            }
            let mut data = Vec::new();
            let mut buf = [0; 8192];
            while let Some(bytes) = response.read(&mut buf).await? {
                let start = data.len().saturating_sub(b"ENDSOURCETABLE".len());
                data.extend_from_slice(&bytes);
                if data[start..].windows(b"ENDSOURCETABLE".len()).any(|entry| entry == b"ENDSOURCETABLE") {
                    break;
                }
                if data.len() > 8 * 1024 * 1024 {
                    return Err("Caster 源表超过 8 MiB".into());
                }
            }
            let entries = ntrip::parse_table(&String::from_utf8_lossy(&data));
            if entries.is_empty() {
                return Err("Caster 源表未返回有效挂载点".into());
            }
            Ok((entries, used_account))
        })
        .await
        .map_err(|_| "等待 Caster 源表超时".to_string())??;
        Ok(HubSourcetableResult {
            caster_host: host.into(),
            caster_port,
            used_account_label: credentials.filter(|_| used_account).map(|(label, _, _)| label),
            mountpoints,
        })
    }

    /// Import a single-station `.opt` file into StreamHub accounts, STOPPED streams, and target group.
    pub fn import_legacy_opt(&self, opt_path: &str, target_group_id: Option<&str>) -> Result<String, String> {
        let doc = crate::realtime::import(opt_path.to_string())?;
        let v = &doc.values;

        let get = |k: &str| v.get(k).map(String::as_str).unwrap_or("").trim().to_string();
        let add_account_if_needed =
            |host: &str, port: u16, user: &str, pw: &str| -> Result<Option<String>, String> {
                if user.is_empty() && pw.is_empty() {
                    return Ok(None);
                }
                let existing = {
                    let inner = self.inner.lock().unwrap();
                    inner
                        .config
                        .accounts
                        .iter()
                        .find(|a| {
                            a.caster_host.eq_ignore_ascii_case(host)
                                && a.caster_port == port
                                && a.user == user
                        })
                        .map(|a| a.id.clone())
                };
                let id = self.upsert_account(NtripAccountInput {
                    id: existing,
                    label: format!("{user}@{host}"),
                    caster_host: host.to_string(),
                    caster_port: port,
                    pool_tag: None,
                    user: user.to_string(),
                    password: if pw.is_empty() { None } else { Some(pw.to_string()) },
                    max_streams: 16,
                    enabled: true,
                })?;
                Ok(Some(id))
            };

        let rove_host = get("ROVE_NTRIP_CasterHost");
        let rove_mount = get("ROVE_NTRIP_Mountpoint");
        let rove_port = get("ROVE_NTRIP_Port").parse::<u16>().unwrap_or(2101);
        if rove_host.is_empty() || rove_mount.is_empty() {
            return Err("该 OPT 文件未配置 ROVE_NTRIP_CasterHost / ROVE_NTRIP_Mountpoint".into());
        }
        let rove_acc = add_account_if_needed(
            &rove_host,
            rove_port,
            &get("ROVE_NTRIP_UserID"),
            &get("ROVE_NTRIP_Password"),
        )?;

        let parse_xyz = |txt: &str| -> Option<[f64; 3]> {
            let nums: Vec<f64> = txt
                .split(|c: char| c == ',' || c.is_whitespace())
                .filter(|s| !s.is_empty())
                .filter_map(|s| s.parse::<f64>().ok())
                .collect();
            if nums.len() == 3 && (nums[0] * nums[0] + nums[1] * nums[1] + nums[2] * nums[2]).sqrt() > 1e6 {
                Some([nums[0], nums[1], nums[2]])
            } else {
                None
            }
        };
        let ref_xyz = parse_xyz(&get("GNSS_RefPoss"));
        let base_xyz = parse_xyz(&get("GNSS_BaseXYZ")).or_else(|| parse_xyz(&get("GNSS_BasePoss")));
        let lat_lon = ref_xyz.and_then(|[x, y, z]| ecef_to_lat_lon_deg(x, y, z));

        let obs_id = self.upsert_stream(HubStreamInput {
            id: None,
            name: rove_mount.clone(),
            kind: "OBS".into(),
            roles: Vec::new(),
            caster_host: rove_host,
            caster_port: rove_port,
            mountpoint: rove_mount.clone(),
            account_id: rove_acc.clone(),
            anonymous: Some(rove_acc.is_none()),
            nmea: None,
            details: None,
            format: Some(get("ROVE_NTRIP_Format")).filter(|s| !s.is_empty()),
            data_type: {
                let dt = get("ROVE_NTRIP_DataType");
                if dt.is_empty() {
                    "OBS|EPH".into()
                } else {
                    dt
                }
            },
            product_type: None,
            request_mode: normalize_request_mode(Some(&get("ROVE_NTRIP_RequestMode")))
                .or_else(|| normalize_request_mode(Some(&get("NTRIP_RequestMode")))),
            station_code: Some(rove_mount.clone()),
            country: None,
            continent: None,
            latitude: lat_lon.map(|p| p.0),
            longitude: lat_lon.map(|p| p.1),
            record_raw: None,
            enabled: false,
        })?;

        let mut base_stream_id = None;
        let base_host = get("BASE_NTRIP_CasterHost");
        let base_mount = get("BASE_NTRIP_Mountpoint");
        if !base_host.is_empty() && !base_mount.is_empty() {
            let bport = get("BASE_NTRIP_Port").parse::<u16>().unwrap_or(2101);
            let bacc = add_account_if_needed(
                &base_host,
                bport,
                &get("BASE_NTRIP_UserID"),
                &get("BASE_NTRIP_Password"),
            )?;
            base_stream_id = Some(self.upsert_stream(HubStreamInput {
                id: None,
                name: base_mount.clone(),
                kind: "OBS".into(),
                caster_host: base_host,
                caster_port: bport,
                mountpoint: base_mount,
                account_id: bacc.clone(),
                anonymous: Some(bacc.is_none()),
                format: Some(get("BASE_NTRIP_Format")).filter(|s| !s.is_empty()),
                data_type: "OBS|EPH".into(),
                enabled: false,
                ..Default::default()
            })?);
        }

        let prod_host = get("PRODUCT_NTRIP_CasterHost");
        let prod_mount = get("PRODUCT_NTRIP_Mountpoint");
        let prod_port = get("PRODUCT_NTRIP_Port").parse::<u16>().unwrap_or(2101);
        let prod_type = {
            let pt = get("PRODUCT_NTRIP_Type");
            if matches!(pt.as_str(), "HAS" | "B2B") {
                pt
            } else {
                "SSR".into()
            }
        };
        let mut prod_stream_id = None;
        let mut prod_acc = None;
        if !prod_host.is_empty() && !prod_mount.is_empty() {
            prod_acc = add_account_if_needed(
                &prod_host,
                prod_port,
                &get("PRODUCT_NTRIP_UserID"),
                &get("PRODUCT_NTRIP_Password"),
            )?;
            prod_stream_id = Some(self.upsert_stream(HubStreamInput {
                id: None,
                name: prod_mount.clone(),
                kind: "SSR".into(),
                caster_host: prod_host.clone(),
                caster_port: prod_port,
                mountpoint: prod_mount,
                account_id: prod_acc.clone(),
                anonymous: Some(prod_acc.is_none()),
                format: if matches!(prod_type.as_str(), "HAS" | "B2B") { Some("RAW".into()) } else { None },
                data_type: {
                    let dt = get("PRODUCT_NTRIP_DataType");
                    if dt.is_empty() {
                        "ORB|CLK|CODE_OSB|PHASE_OSB|EPH".into()
                    } else {
                        dt
                    }
                },
                product_type: Some(prod_type),
                enabled: false,
                ..Default::default()
            })?);
        }

        let mut eph_stream_id = None;
        let mut bias_stream_id = None;
        let bias_mount = get("BIAS_NTRIP_Mountpoint");
        if !bias_mount.is_empty() {
            let bhost = {
                let h = get("BIAS_NTRIP_CasterHost");
                if h.is_empty() {
                    prod_host.clone()
                } else {
                    h
                }
            };
            let bport = get("BIAS_NTRIP_Port").parse::<u16>().unwrap_or(prod_port);
            let bacc =
                add_account_if_needed(&bhost, bport, &get("BIAS_NTRIP_UserID"), &get("BIAS_NTRIP_Password"))?
                    .or_else(|| prod_acc.clone());
            let raw_dt = get("BIAS_NTRIP_DataType");
            let is_eph_only = raw_dt.eq_ignore_ascii_case("EPH");
            let sid = self.upsert_stream(HubStreamInput {
                id: None,
                name: bias_mount.clone(),
                kind: if is_eph_only { "EPH".into() } else { "BIAS".into() },
                caster_host: bhost,
                caster_port: bport,
                mountpoint: bias_mount,
                account_id: bacc.clone(),
                anonymous: Some(bacc.is_none()),
                data_type: if raw_dt.is_empty() { "CODE_OSB|PHASE_OSB".into() } else { raw_dt },
                enabled: false,
                ..Default::default()
            })?;
            if is_eph_only {
                eph_stream_id = Some(sid);
            } else {
                bias_stream_id = Some(sid);
            }
        }

        let mut atmo_stream_id = None;
        let atmo_mount = get("ATMO_NTRIP_Mountpoint");
        if !atmo_mount.is_empty() {
            let ahost = {
                let h = get("ATMO_NTRIP_CasterHost");
                if h.is_empty() {
                    prod_host.clone()
                } else {
                    h
                }
            };
            let aport = get("ATMO_NTRIP_Port").parse::<u16>().unwrap_or(prod_port);
            let aacc =
                add_account_if_needed(&ahost, aport, &get("ATMO_NTRIP_UserID"), &get("ATMO_NTRIP_Password"))?
                    .or_else(|| prod_acc.clone());
            let raw_dt = get("ATMO_NTRIP_DataType");
            let is_eph_only = raw_dt.eq_ignore_ascii_case("EPH");
            let sid = self.upsert_stream(HubStreamInput {
                id: None,
                name: atmo_mount.clone(),
                kind: if is_eph_only { "EPH".into() } else { "ATMO".into() },
                caster_host: ahost,
                caster_port: aport,
                mountpoint: atmo_mount,
                account_id: aacc.clone(),
                anonymous: Some(aacc.is_none()),
                data_type: if raw_dt.is_empty() { "TROP|ION".into() } else { raw_dt },
                enabled: false,
                ..Default::default()
            })?;
            if is_eph_only {
                eph_stream_id = Some(sid);
            } else {
                atmo_stream_id = Some(sid);
            }
        }

        let eph_mount = get("EPH_NTRIP_Mountpoint");
        if !eph_mount.is_empty() {
            let ehost = {
                let h = get("EPH_NTRIP_CasterHost");
                if !h.is_empty() {
                    h
                } else if !prod_host.is_empty() {
                    prod_host.clone()
                } else {
                    get("ROVE_NTRIP_CasterHost")
                }
            };
            let eport = get("EPH_NTRIP_Port").parse::<u16>().unwrap_or(if !prod_host.is_empty() {
                prod_port
            } else {
                rove_port
            });
            let eacc =
                add_account_if_needed(&ehost, eport, &get("EPH_NTRIP_UserID"), &get("EPH_NTRIP_Password"))?
                    .or_else(|| if !prod_host.is_empty() { prod_acc.clone() } else { rove_acc.clone() });
            let raw_dt = get("EPH_NTRIP_DataType");
            let sid = self.upsert_stream(HubStreamInput {
                id: None,
                name: eph_mount.clone(),
                kind: "EPH".into(),
                caster_host: ehost,
                caster_port: eport,
                mountpoint: eph_mount,
                account_id: eacc.clone(),
                anonymous: Some(eacc.is_none()),
                data_type: if raw_dt.is_empty() { "EPH".into() } else { raw_dt },
                enabled: false,
                ..Default::default()
            })?;
            eph_stream_id = Some(sid);
        }

        let pmode = get("GNSS_PMode");
        let armode = get("GNSS_ARMode");
        let mode = match pmode.as_str() {
            "1" => "SPP",
            "3" => "PPP-RTK",
            "5" => "RTD",
            "6" => "RTK",
            _ => "PPP",
        };
        let dynamics_val = normalize_tier(&get("GNSS_Dynamics"), options::DYNAMICS_VALUES);
        let obs_quality_val = normalize_tier(&get("GNSS_ObsQuality"), options::OBS_QUALITY_VALUES);
        let domain_val = normalize_tier(&get("GNSS_Domain"), options::DOMAIN_VALUES);
        let environment_val = normalize_tier(&get("GNSS_Environment"), options::ENVIRONMENT_VALUES);
        let motion = if dynamics_val == "STATIC" { "static" } else { "kinematic" };
        let eff_ar = if matches!(pmode.as_str(), "1" | "5") {
            "0".to_string()
        } else if matches!(armode.as_str(), "0" | "1" | "2" | "3") {
            armode.clone()
        } else {
            "2".to_string()
        };

        let inst_id = format!("inst-{}", &uuid::Uuid::new_v4().to_string()[..8]);
        {
            let mut inner = self.inner.lock().unwrap();
            let grp = if let Some(gid) = target_group_id {
                inner.config.groups.iter_mut().find(|g| g.id == gid)
            } else {
                inner.config.groups.first_mut()
            }
            .ok_or("找不到目标测站分组")?;

            if grp.instances.len() >= LIMITS.hub_group_instances {
                return Err(format!("该分组已达 {} 站上限", LIMITS.hub_group_instances));
            }
            if grp.default_product_stream_id.is_none() {
                grp.default_product_stream_id = prod_stream_id.clone();
            }
            if grp.default_bias_stream_id.is_none() && bias_stream_id.is_some() {
                grp.default_bias_stream_id = bias_stream_id.clone();
            }
            if grp.default_eph_stream_id.is_none() && eph_stream_id.is_some() {
                grp.default_eph_stream_id = eph_stream_id;
            }
            let prod_override =
                if prod_stream_id == grp.default_product_stream_id { None } else { prod_stream_id };
            let bias_override =
                if bias_stream_id == grp.default_bias_stream_id { None } else { bias_stream_id };
            let atmo_override =
                if atmo_stream_id == grp.default_atmo_stream_id { None } else { atmo_stream_id };
            let base_override =
                if base_stream_id == grp.default_base_obs_stream_id { None } else { base_stream_id };
            grp.instances.push(StoredInstance {
                id: inst_id.clone(),
                station: rove_mount.clone(),
                label: format!("{} · {}", rove_mount, doc.name.trim_end_matches(".opt")),
                obs_stream_id: obs_id,
                base_obs_stream_id: base_override,
                product_stream_id: prod_override,
                bias_stream_id: bias_override,
                atmo_stream_id: atmo_override,
                profile_override: Some(HubSolverProfile {
                    mode: mode.into(),
                    ar_mode: Some(eff_ar),
                    motion: motion.into(),
                    obs_quality: obs_quality_val.into(),
                    dynamics: dynamics_val.into(),
                    domain: domain_val.into(),
                    environment: environment_val.into(),
                    systems: {
                        let s = get("GNSS_SatSYS");
                        if s.is_empty() {
                            "G,E,C,J".into()
                        } else {
                            s
                        }
                    },
                    elev_mask_deg: get("GNSS_ElevMask").parse().unwrap_or(10.0),
                    sample_interval_sec: get("GNSS_RoveSampleTime").parse().unwrap_or(1.0),
                    ssr_code_osb: matches!(
                        get("GNSS_bSSRCodeOSB").to_ascii_uppercase().as_str(),
                        "ON" | "1" | "TRUE"
                    ),
                    base_opt_path: Some(doc.source_path),
                    atx_file_path: Some(get("GNSS_ATXFile")).filter(|s| !s.is_empty()),
                }),
                reference_xyz: ref_xyz,
                base_xyz,
                latitude: lat_lon.map(|p| p.0),
                longitude: lat_lon.map(|p| p.1),
                country: String::new(),
                continent: lat_lon.map(|(la, lo)| infer_continent(la, lo).to_string()).unwrap_or_default(),
                storage_level_override: None,
                enabled: true,
            });
            self.save_config_locked(&inner);
        }
        Ok(inst_id)
    }

    pub fn export_config_json(&self) -> Result<String, String> {
        let inner = self.inner.lock().unwrap();
        let bundle = HubExportBundle {
            schema_version: 1,
            exported_at: Utc::now().to_rfc3339(),
            config: inner.config.clone(),
        };
        serde_json::to_string_pretty(&bundle).map_err(|e| e.to_string())
    }

    pub fn import_config_json(&self, json_text: &str, replace: bool) -> Result<HubImportSummary, String> {
        let incoming: PersistedHubConfig =
            if let Ok(bundle) = serde_json::from_str::<HubExportBundle>(json_text) {
                bundle.config
            } else {
                serde_json::from_str::<PersistedHubConfig>(json_text)
                    .map_err(|e| format!("无法解析流与站点配置文件：{e}"))?
            };
        let total_incoming_instances: usize = incoming.groups.iter().map(|g| g.instances.len()).sum();
        if total_incoming_instances > LIMITS.hub_total_instances {
            return Err(format!("导入配置的测站总数超过上限（{} 路）", LIMITS.hub_total_instances));
        }
        for g in &incoming.groups {
            if g.instances.len() > LIMITS.hub_group_instances {
                return Err(format!("导入分组「{}」超过单组 {} 路限制", g.name, LIMITS.hub_group_instances));
            }
        }

        if replace {
            let stream_ids_to_stop: Vec<String> = {
                let inner = self.inner.lock().unwrap();
                if inner.group_rt.values().any(|grt| matches!(grt.state.as_str(), "starting" | "running")) {
                    return Err("请先停止所有运行中的测站分组，再执行覆盖导入".into());
                }
                inner.config.streams.iter().map(|s| s.id.clone()).collect()
            };
            for sid in stream_ids_to_stop {
                let _ = self.stop_stream(&sid);
            }
        }

        let mut inner = self.inner.lock().unwrap();
        if replace {
            let mut preserved_secrets = HashMap::new();
            let old_by_key: HashMap<(String, u16, String), String> = inner
                .config
                .accounts
                .iter()
                .filter_map(|a| {
                    inner.secrets.get(&a.id).map(|pw| {
                        ((a.caster_host.to_ascii_lowercase(), a.caster_port, a.user.clone()), pw.clone())
                    })
                })
                .collect();
            for a in &incoming.accounts {
                if let Some(pw) =
                    old_by_key.get(&(a.caster_host.to_ascii_lowercase(), a.caster_port, a.user.clone()))
                {
                    preserved_secrets.insert(a.id.clone(), pw.clone());
                }
            }
            let summary = HubImportSummary {
                accounts_imported: incoming.accounts.len(),
                streams_imported: incoming.streams.len(),
                groups_imported: incoming.groups.len(),
                instances_imported: total_incoming_instances,
            };
            let mut next_config = incoming;
            if next_config.retention_days == 0 {
                next_config.retention_days = DEFAULT_RETENTION_DAYS;
            }
            for s in &mut next_config.streams {
                s.enabled = false;
            }
            let valid_stream_ids: HashSet<String> =
                next_config.streams.iter().map(|s| s.id.clone()).collect();
            for g in &mut next_config.groups {
                sanitize_group_stream_refs(g, &valid_stream_ids);
            }
            let mut next_acc_rt = HashMap::new();
            for a in &next_config.accounts {
                next_acc_rt.insert(a.id.clone(), AccountRuntime::default());
            }
            let mut next_stm_rt = HashMap::new();
            for s in &next_config.streams {
                next_stm_rt.insert(s.id.clone(), StreamRuntime::default());
            }
            let mut next_grp_rt = HashMap::new();
            for g in &next_config.groups {
                next_grp_rt.insert(g.id.clone(), GroupRuntime::default());
            }
            inner.config = next_config;
            inner.secrets = preserved_secrets;
            inner.account_rt = next_acc_rt;
            inner.stream_rt = next_stm_rt;
            inner.group_rt = next_grp_rt;
            self.save_config_locked(&inner);
            self.save_secrets_locked(&inner);
            return Ok(summary);
        }

        let mut acc_remap = HashMap::<String, String>::new();
        let mut accounts_imported = 0usize;
        for acc in incoming.accounts {
            if let Some(existing) = inner.config.accounts.iter().find(|a| {
                a.caster_host.eq_ignore_ascii_case(&acc.caster_host)
                    && a.caster_port == acc.caster_port
                    && a.user == acc.user
            }) {
                acc_remap.insert(acc.id.clone(), existing.id.clone());
                continue;
            }
            let new_id = if inner.config.accounts.iter().any(|a| a.id == acc.id) || acc.id.is_empty() {
                format!("acc-{}", &uuid::Uuid::new_v4().to_string()[..8])
            } else {
                acc.id.clone()
            };
            acc_remap.insert(acc.id.clone(), new_id.clone());
            let mut inserted = acc;
            inserted.id = new_id.clone();
            inner.config.accounts.push(inserted);
            inner.account_rt.entry(new_id).or_default();
            accounts_imported += 1;
        }

        let mut stm_remap = HashMap::<String, String>::new();
        let mut streams_imported = 0usize;
        for stm in incoming.streams {
            if let Some(existing) = inner.config.streams.iter().find(|s| {
                s.caster_host.eq_ignore_ascii_case(&stm.caster_host)
                    && s.caster_port == stm.caster_port
                    && s.mountpoint == stm.mountpoint
            }) {
                stm_remap.insert(stm.id.clone(), existing.id.clone());
                continue;
            }
            let new_id = if inner.config.streams.iter().any(|s| s.id == stm.id) || stm.id.is_empty() {
                format!("stm-{}", &uuid::Uuid::new_v4().to_string()[..8])
            } else {
                stm.id.clone()
            };
            stm_remap.insert(stm.id.clone(), new_id.clone());
            let mut inserted = stm;
            inserted.id = new_id.clone();
            inserted.enabled = false;
            inserted.account_id =
                inserted.account_id.and_then(|aid| acc_remap.get(&aid).cloned().or(Some(aid)));
            inner.config.streams.push(inserted);
            inner.stream_rt.entry(new_id).or_default();
            streams_imported += 1;
        }

        let remap_opt = |opt: Option<String>| opt.map(|sid| stm_remap.get(&sid).cloned().unwrap_or(sid));
        let mut groups_imported = 0usize;
        let mut instances_imported = 0usize;
        let mut current_total_inst: usize = inner.config.groups.iter().map(|g| g.instances.len()).sum();
        for mut grp in incoming.groups {
            if inner.config.groups.len() >= LIMITS.hub_groups {
                break;
            }
            if current_total_inst + grp.instances.len() > LIMITS.hub_total_instances {
                break;
            }
            let gid = if inner.config.groups.iter().any(|g| g.id == grp.id) || grp.id.is_empty() {
                format!("group-{}", &uuid::Uuid::new_v4().to_string()[..6])
            } else {
                grp.id.clone()
            };
            grp.id = gid.clone();
            grp.default_product_stream_id = remap_opt(grp.default_product_stream_id);
            grp.default_bias_stream_id = remap_opt(grp.default_bias_stream_id);
            grp.default_atmo_stream_id = remap_opt(grp.default_atmo_stream_id);
            grp.default_eph_stream_id = remap_opt(grp.default_eph_stream_id);
            grp.default_base_obs_stream_id = remap_opt(grp.default_base_obs_stream_id);
            for inst in &mut grp.instances {
                inst.id = format!("inst-{}", &uuid::Uuid::new_v4().to_string()[..8]);
                inst.obs_stream_id =
                    stm_remap.get(&inst.obs_stream_id).cloned().unwrap_or_else(|| inst.obs_stream_id.clone());
                inst.base_obs_stream_id = remap_opt(inst.base_obs_stream_id.take());
                inst.product_stream_id = remap_opt(inst.product_stream_id.take());
                inst.bias_stream_id = remap_opt(inst.bias_stream_id.take());
                inst.atmo_stream_id = remap_opt(inst.atmo_stream_id.take());
            }
            let valid_stream_ids: HashSet<String> =
                inner.config.streams.iter().map(|s| s.id.clone()).collect();
            sanitize_group_stream_refs(&mut grp, &valid_stream_ids);
            current_total_inst += grp.instances.len();
            instances_imported += grp.instances.len();
            inner.config.groups.push(grp);
            inner.group_rt.entry(gid).or_default();
            groups_imported += 1;
        }

        self.save_config_locked(&inner);
        Ok(HubImportSummary { accounts_imported, streams_imported, groups_imported, instances_imported })
    }

    pub fn snapshot(&self) -> StreamHubSnapshot {
        self.sync_from_engine();
        let control_port = self.daemon.control_port();
        let mut inner_guard = self.inner.lock().unwrap();
        let HubInner {
            config,
            secrets,
            account_rt,
            stream_rt,
            group_rt,
            focused_ids,
            browse_id,
            cleaned_files,
            cleaned_bytes,
        } = &mut *inner_guard;
        let now_unix = Utc::now().timestamp();
        let watched = watched_instances(focused_ids, browse_id.as_deref());

        let mut solver_refs: HashMap<String, usize> = HashMap::new();
        for g in &config.groups {
            let enabled_count = g.instances.iter().filter(|i| i.enabled).count();
            if enabled_count > 0 {
                if let Some(eid) = &g.default_eph_stream_id {
                    *solver_refs.entry(eid.clone()).or_default() += enabled_count;
                }
            }
            for inst in g.instances.iter().filter(|i| i.enabled) {
                *solver_refs.entry(inst.obs_stream_id.clone()).or_default() += 1;
                let profile = inst.profile_override.as_ref().unwrap_or(&g.default_profile);
                if matches!(profile.mode.as_str(), "RTK" | "RTD") {
                    if let Some(bid) =
                        inst.base_obs_stream_id.as_ref().or(g.default_base_obs_stream_id.as_ref())
                    {
                        *solver_refs.entry(bid.clone()).or_default() += 1;
                    }
                } else if profile.mode != "SPP" {
                    if let Some(pid) =
                        inst.product_stream_id.as_ref().or(g.default_product_stream_id.as_ref())
                    {
                        *solver_refs.entry(pid.clone()).or_default() += 1;
                    }
                    if let Some(bid) = inst.bias_stream_id.as_ref().or(g.default_bias_stream_id.as_ref()) {
                        *solver_refs.entry(bid.clone()).or_default() += 1;
                    }
                    if let Some(aid) = inst.atmo_stream_id.as_ref().or(g.default_atmo_stream_id.as_ref()) {
                        *solver_refs.entry(aid.clone()).or_default() += 1;
                    }
                }
            }
        }

        let mut active_per_account: HashMap<String, u32> = HashMap::new();
        for srt in stream_rt.values() {
            if srt.active {
                if let Some(aid) = &srt.active_account_id {
                    *active_per_account.entry(aid.clone()).or_default() += 1;
                }
            }
        }

        let acc_labels: HashMap<String, String> =
            config.accounts.iter().map(|a| (a.id.clone(), a.label.clone())).collect();

        let mut total_quota = 0u32;
        let mut used_connections = 0u32;
        let mut accounts = Vec::with_capacity(config.accounts.len());
        for acc in &config.accounts {
            let art = account_rt.entry(acc.id.clone()).or_default();
            let active = *active_per_account.get(&acc.id).unwrap_or(&0);
            if acc.enabled && account_has_credentials(acc, secrets) {
                total_quota += acc.max_streams;
                used_connections += active;
            } else if acc.enabled {
                used_connections += active;
            }
            accounts.push(NtripAccountView {
                id: acc.id.clone(),
                label: acc.label.clone(),
                caster_host: acc.caster_host.clone(),
                caster_port: acc.caster_port,
                pool_tag: acc.pool_tag.clone(),
                user: acc.user.clone(),
                has_password: secrets.get(&acc.id).is_some_and(|s| !s.is_empty()),
                max_streams: acc.max_streams,
                enabled: acc.enabled,
                active_streams: active,
                bps: art.bps,
                bytes_total: art.bytes_total,
                auth_failures: art.auth_failures,
                last_error: art.last_error.clone(),
            });
        }

        let mut total_bps = 0.0;
        let mut total_bytes = 0u64;
        let mut online_streams = 0usize;
        let mut stream_coords: HashMap<String, (Option<f64>, Option<f64>, String, String)> = HashMap::new();
        let mut stream_arp_meta: HashMap<String, (Option<[f64; 3]>, String)> = HashMap::new();
        let mut stream_states: HashMap<String, String> = HashMap::new();
        let mut streams = Vec::with_capacity(config.streams.len());

        for stm in &config.streams {
            let srt = stream_rt.entry(stm.id.clone()).or_default();
            total_bps += srt.bps;
            total_bytes += srt.bytes_total;
            if srt.state == "streaming" {
                online_streams += 1;
            }
            let refs = *solver_refs.get(&stm.id).unwrap_or(&0);
            stream_states.insert(stm.id.clone(), srt.state.clone());
            stream_coords.insert(
                stm.id.clone(),
                (stm.latitude, stm.longitude, stm.country.clone(), stm.continent.clone()),
            );
            stream_arp_meta.insert(stm.id.clone(), (srt.arp_xyz, srt.antenna.clone()));
            streams.push(HubStreamView {
                id: stm.id.clone(),
                name: stm.name.clone(),
                kind: stm.kind.clone(),
                roles: normalize_stream_roles(&stm.kind, &stm.roles, &stm.data_type),
                caster_host: stm.caster_host.clone(),
                caster_port: stm.caster_port,
                mountpoint: stm.mountpoint.clone(),
                account_id: stm.account_id.clone(),
                active_account_id: srt.active_account_id.clone(),
                active_account_label: srt
                    .active_account_id
                    .as_ref()
                    .and_then(|id| acc_labels.get(id).cloned()),
                anonymous: stm.anonymous,
                nmea: stm.nmea,
                format: stm.format.clone(),
                data_type: stm.data_type.clone(),
                product_type: stm.product_type.clone(),
                request_mode: stm.request_mode.clone(),
                station_code: stm.station_code.clone(),
                country: stm.country.clone(),
                continent: stm.continent.clone(),
                latitude: stm.latitude,
                longitude: stm.longitude,
                arp_xyz: srt.arp_xyz,
                antenna: srt.antenna.clone(),
                record_raw: stm.record_raw || srt.recording,
                enabled: srt.active || stm.enabled,
                state: srt.state.clone(),
                subscribers: refs,
                solver_ref_count: refs,
                bps: srt.bps,
                bytes_total: srt.bytes_total,
                frames_total: srt.frames_total,
                reconnects: srt.reconnects,
                last_arrival_unix: srt.last_arrival_unix,
                observed_messages: srt.observed_messages.iter().copied().collect(),
                details: stm.details.clone(),
                observed_ssr_subtypes: srt.observed_ssr_subtypes.iter().copied().collect(),
                last_error: srt.last_error.clone(),
            });
        }

        let mut total_instances = 0usize;
        let mut running_instances = 0usize;
        let mut fixed_instances = 0usize;
        let mut float_instances = 0usize;
        let mut warn_instances = 0usize;
        let mut error_instances = 0usize;
        let mut starting_instances = 0usize;
        let mut none_instances = 0usize;
        let mut spp_instances = 0usize;
        let mut groups = Vec::with_capacity(config.groups.len());

        for grp in &config.groups {
            let grt = group_rt.entry(grp.id.clone()).or_default();
            let grp_running = grt.state == "running";
            let mut inst_views = Vec::with_capacity(grp.instances.len());

            for inst in &grp.instances {
                total_instances += 1;
                let profile = inst.profile_override.as_ref().unwrap_or(&grp.default_profile);
                let storage = inst.storage_level_override.unwrap_or(grp.storage_level);
                let sum = grt.instance_summaries.get(&inst.id).cloned().unwrap_or_default();
                let sol = solution_label_from_q(sum.q).to_string();

                let obs_err = stream_states.get(&inst.obs_stream_id).is_some_and(|s| s == "error");
                let prod_err = profile.mode != "SPP"
                    && !matches!(profile.mode.as_str(), "RTK" | "RTD")
                    && inst
                        .product_stream_id
                        .as_ref()
                        .or(grp.default_product_stream_id.as_ref())
                        .and_then(|pid| stream_states.get(pid))
                        .is_some_and(|s| s == "error");
                let base_err = matches!(profile.mode.as_str(), "RTK" | "RTD")
                    && inst
                        .base_obs_stream_id
                        .as_ref()
                        .or(grp.default_base_obs_stream_id.as_ref())
                        .and_then(|bid| stream_states.get(bid))
                        .is_some_and(|s| s == "error");

                let obs_streaming = stream_states.get(&inst.obs_stream_id).is_some_and(|s| s == "streaming");
                let recently_solved = sum.epochs > 0 && now_unix - sum.last_solved_unix <= 15;
                let inst_state = if !inst.enabled || !grp_running {
                    "idle"
                } else if sum.error.is_some() {
                    "error"
                } else if recently_solved && !sum.paused {
                    // Actively producing epochs: never flash red during a brief shared-stream reconnect.
                    "running"
                } else if obs_err || prod_err || base_err {
                    "error"
                } else if sum.paused || !obs_streaming || sum.wait_reason.is_some() {
                    "starting"
                } else if sum.epochs > 0 {
                    "error"
                } else {
                    "starting"
                };

                if grp_running && inst.enabled {
                    running_instances += 1;
                    match inst_state {
                        "error" => error_instances += 1,
                        "starting" => {
                            starting_instances += 1;
                            warn_instances += 1;
                        }
                        "running" => match sol.as_str() {
                            "FIX" | "HOLD" => fixed_instances += 1,
                            "FLOAT" => float_instances += 1,
                            "SPP" => {
                                spp_instances += 1;
                                warn_instances += 1;
                            }
                            _ => {
                                none_instances += 1;
                                warn_instances += 1;
                            }
                        },
                        _ => warn_instances += 1,
                    }
                }

                let solved_ll =
                    sum.x.zip(sum.y).zip(sum.z).and_then(|((x, y), z)| ecef_to_lat_lon_deg(x, y, z));
                let ref_ll = inst.reference_xyz.and_then(|[x, y, z]| ecef_to_lat_lon_deg(x, y, z));
                let stm_meta = stream_coords.get(&inst.obs_stream_id);

                let lat = inst
                    .latitude
                    .or_else(|| solved_ll.map(|p| p.0))
                    .or_else(|| ref_ll.map(|p| p.0))
                    .or_else(|| stm_meta.and_then(|m| m.0));
                let lon = inst
                    .longitude
                    .or_else(|| solved_ll.map(|p| p.1))
                    .or_else(|| ref_ll.map(|p| p.1))
                    .or_else(|| stm_meta.and_then(|m| m.1));
                let country = if !inst.country.is_empty() {
                    inst.country.clone()
                } else {
                    stm_meta.map(|m| m.2.clone()).unwrap_or_default()
                };
                let continent = if !inst.continent.is_empty() {
                    inst.continent.clone()
                } else if let Some(c) = stm_meta.map(|m| m.3.as_str()).filter(|s| !s.is_empty()) {
                    c.to_string()
                } else if let Some((la, lo)) = lat.zip(lon) {
                    infer_continent(la, lo).to_string()
                } else {
                    String::new()
                };

                inst_views.push(HubInstanceRuntimeView {
                    id: inst.id.clone(),
                    group_id: grp.id.clone(),
                    group_name: grp.name.clone(),
                    group_color: grp.color.clone(),
                    live_session_key: format!("hub-{}", inst.id),
                    station: inst.station.clone(),
                    label: inst.label.clone(),
                    obs_stream_id: inst.obs_stream_id.clone(),
                    base_obs_stream_id: inst.base_obs_stream_id.clone(),
                    product_stream_id: inst.product_stream_id.clone(),
                    bias_stream_id: inst.bias_stream_id.clone(),
                    atmo_stream_id: inst.atmo_stream_id.clone(),
                    effective_mode: profile.mode.clone(),
                    storage_level: storage,
                    storage_level_override: inst.storage_level_override,
                    enabled: inst.enabled,
                    focused: watched.contains(&inst.id),
                    state: inst_state.into(),
                    wait_reason: sum.wait_reason,
                    q: sum.q,
                    solution: sol,
                    ar_code: sum.ar_code,
                    week: sum.week,
                    tow: sum.tow,
                    epochs: sum.epochs,
                    x: sum.x,
                    y: sum.y,
                    z: sum.z,
                    latitude: lat,
                    longitude: lon,
                    country,
                    continent,
                    hdop: sum.hdop,
                    vdop: sum.vdop,
                    obs_sats: sum.obs_sats,
                    used_sats: sum.used_sats,
                    fixed_sats: sum.fixed_sats,
                    iono_sats: sum.iono_sats,
                    ratio: sum.ratio,
                    atmo_age: sum.atmo_age,
                    last_arrival_unix: sum.last_arrival_unix,
                    last_solved_unix: sum.last_solved_unix,
                    log_path: sum.log_path,
                    profile_override: inst.profile_override.clone(),
                    reference_xyz: inst.reference_xyz,
                    effective_reference_xyz: inst
                        .reference_xyz
                        .or_else(|| stream_arp_meta.get(&inst.obs_stream_id).and_then(|m| m.0)),
                    reference_source: if inst.reference_xyz.is_some() {
                        "manual".into()
                    } else if stream_arp_meta.get(&inst.obs_stream_id).and_then(|m| m.0).is_some() {
                        "rtcm-arp".into()
                    } else {
                        "auto".into()
                    },
                    antenna: stream_arp_meta
                        .get(&inst.obs_stream_id)
                        .map(|m| m.1.clone())
                        .unwrap_or_default(),
                    base_xyz: inst.base_xyz,
                });
            }

            groups.push(HubGroupView {
                id: grp.id.clone(),
                name: grp.name.clone(),
                color: grp.color.clone(),
                state: grt.state.clone(),
                process_id: grt.process_id,
                error: grt.error.clone(),
                default_product_stream_id: grp.default_product_stream_id.clone(),
                default_bias_stream_id: grp.default_bias_stream_id.clone(),
                default_atmo_stream_id: grp.default_atmo_stream_id.clone(),
                default_eph_stream_id: grp.default_eph_stream_id.clone(),
                default_base_obs_stream_id: grp.default_base_obs_stream_id.clone(),
                default_profile: grp.default_profile.clone(),
                storage_level: grp.storage_level,
                retention_days: grp.retention_days,
                worker_threads: grp.worker_threads,
                instances: inst_views,
            });
        }

        let system = self.sample_system_telemetry();
        let bulk_launch = self.bulk_launch.lock().unwrap().to_view();
        StreamHubSnapshot {
            updated_at: Utc::now().to_rfc3339(),
            retention_days: config.retention_days,
            sol_retention_days: config.sol_retention_days,
            cleaned_files_count: *cleaned_files,
            cleaned_bytes_total: *cleaned_bytes,
            focused_instance_ids: focused_ids.clone(),
            totals: StreamHubTotals {
                total_quota,
                used_connections,
                remaining_quota: total_quota.saturating_sub(used_connections),
                total_bps,
                total_bytes,
                online_streams,
                total_streams: streams.len(),
                total_instances,
                running_instances,
                fixed_instances,
                float_instances,
                warn_instances,
                error_instances,
                starting_instances,
                none_instances,
                spp_instances,
                loopback_port: control_port,
            },
            system,
            bulk_launch,
            accounts,
            streams,
            groups,
        }
    }

    /// Hot-toggle raw recording on a single stream without disconnecting its NTRIP TCP link.
    pub fn toggle_stream_record(&self, stream_id: &str, record_raw: bool) -> Result<(), String> {
        let ep = {
            let mut inner = self.inner.lock().unwrap();
            let Some(stm) = inner.config.streams.iter_mut().find(|s| s.id == stream_id) else {
                return Err("找不到目标数据流".into());
            };
            stm.record_raw = record_raw;
            let ep = canonical_endpoint(&stm.caster_host, stm.caster_port, &stm.mountpoint);
            if let Some(srt) = inner.stream_rt.get_mut(stream_id) {
                srt.recording = record_raw;
            }
            self.save_config_locked(&inner);
            ep
        };
        let _ = self.daemon.set_stream_record(&ep, record_raw);
        Ok(())
    }

    /// Batch hot-toggle raw recording on multiple streams with one config save and zero TCP reconnects.
    pub fn batch_toggle_stream_record(
        &self,
        stream_ids: &[String],
        record_raw: bool,
    ) -> Result<usize, String> {
        let id_set: HashSet<&str> = stream_ids.iter().map(String::as_str).collect();
        let eps: Vec<String> = {
            let mut inner = self.inner.lock().unwrap();
            let mut eps = Vec::new();
            let mut dirty = false;
            for stm in &mut inner.config.streams {
                if id_set.contains(stm.id.as_str()) {
                    if stm.record_raw != record_raw {
                        stm.record_raw = record_raw;
                        dirty = true;
                    }
                    eps.push(canonical_endpoint(&stm.caster_host, stm.caster_port, &stm.mountpoint));
                }
            }
            for sid in stream_ids {
                if let Some(srt) = inner.stream_rt.get_mut(sid) {
                    srt.recording = record_raw;
                }
            }
            if dirty {
                self.save_config_locked(&inner);
            }
            eps
        };
        for ep in &eps {
            let _ = self.daemon.set_stream_record(ep, record_raw);
        }
        Ok(eps.len())
    }

    /// Upgrade watched hub sessions' ENU baseline to decoded RTCM 1005/1006 ARP when no manual reference is set.
    pub fn sync_live_rtcm_baselines(&self, live_hub: &LiveHub) {
        let updates: Vec<(String, String, String, String, String, PathBuf, [f64; 3])> = {
            let inner = self.inner.lock().unwrap();
            let watched = watched_instances(&inner.focused_ids, inner.browse_id.as_deref());
            if watched.is_empty() {
                return;
            }
            let stream_map: HashMap<&str, &StoredStream> =
                inner.config.streams.iter().map(|s| (s.id.as_str(), s)).collect();
            let mut list = Vec::new();
            for grp in &inner.config.groups {
                let Some(grt) = inner.group_rt.get(&grp.id) else {
                    continue;
                };
                if grt.state != "running" {
                    continue;
                }
                for inst in &grp.instances {
                    if !inst.enabled || inst.reference_xyz.is_some() || !watched.contains(&inst.id) {
                        continue;
                    }
                    let Some(arp) = inner.stream_rt.get(&inst.obs_stream_id).and_then(|s| s.arp_xyz) else {
                        continue;
                    };
                    let Some((_, opt_file, _)) = grt.instance_dirs.get(&inst.id) else {
                        continue;
                    };
                    let profile = inst.profile_override.as_ref().unwrap_or(&grp.default_profile);
                    let sol_mode = match profile.mode.as_str() {
                        "RTK" | "RTD" => "RTK",
                        "SPP" => "SPP",
                        _ => "PPP",
                    };
                    let prod_type = if sol_mode == "PPP" {
                        inst.product_stream_id
                            .as_deref()
                            .or(grp.default_product_stream_id.as_deref())
                            .and_then(|pid| stream_map.get(pid))
                            .map(|s| s.product_type.as_str())
                            .unwrap_or("SSR")
                    } else {
                        sol_mode
                    };
                    list.push((
                        format!("hub-{}", inst.id),
                        inst.station.clone(),
                        inst.label.clone(),
                        sol_mode.into(),
                        prod_type.into(),
                        opt_file.clone(),
                        arp,
                    ));
                }
            }
            list
        };
        for (key, station, label, sol_mode, prod_type, opt_file, arp) in updates {
            if let Ok(rt) = live_hub.runtime(Some(&key)) {
                let cur_ref = rt.summary().reference_xyz;
                let needs_update = match cur_ref {
                    None => true,
                    Some(c) => {
                        (c[0] - arp[0]).abs() > 1e-3
                            || (c[1] - arp[1]).abs() > 1e-3
                            || (c[2] - arp[2]).abs() > 1e-3
                    }
                };
                if needs_update {
                    rt.update_cluster_meta(&station, &label, &sol_mode, &prod_type, &opt_file, Some(arp));
                }
            }
        }
    }

    fn scan_dir_totals(dir: &Path) -> (u64, u64) {
        let mut bytes = 0u64;
        let mut files = 0u64;
        fn walk(p: &Path, bytes: &mut u64, files: &mut u64) {
            let Ok(entries) = fs::read_dir(p) else { return };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, bytes, files);
                } else if let Ok(meta) = entry.metadata() {
                    *bytes = bytes.saturating_add(meta.len());
                    *files += 1;
                }
            }
        }
        if dir.is_dir() {
            walk(dir, &mut bytes, &mut files);
        }
        (bytes, files)
    }

    fn sample_system_telemetry(&self) -> HubSystemTelemetry {
        let engine_pid = self.daemon.process_id();
        let mut cache = self.telemetry.lock().unwrap();
        let now = Instant::now();

        // Refresh disk directory scan at most every 30s so 1 Hz snapshots stay sub-millisecond.
        if cache.last_disk_scan_at.is_none_or(|t| now.duration_since(t) >= Duration::from_secs(30)) {
            let (raw_b, raw_f) = Self::scan_dir_totals(&self.daemon.raw_record_dir());
            let (sol_b, sol_f) = Self::scan_dir_totals(&self.hub_root);
            cache.raw_storage_bytes = raw_b;
            cache.raw_file_count = raw_f;
            cache.sol_storage_bytes = sol_b;
            cache.sol_file_count = sol_f;
            cache.last_disk_scan_at = Some(now);
        }

        let res = sample_os_resources(&self.hub_root, engine_pid, &mut cache, now);

        HubSystemTelemetry {
            app_cpu_percent: (res.ui_cpu_percent + res.engine_cpu_percent).clamp(0.0, 100.0),
            app_mem_bytes: res.ui_mem_bytes.saturating_add(res.engine_mem_bytes),
            engine_cpu_percent: res.engine_cpu_percent,
            engine_mem_bytes: res.engine_mem_bytes,
            ui_cpu_percent: res.ui_cpu_percent,
            ui_mem_bytes: res.ui_mem_bytes,
            cpu_percent: res.sys_cpu_percent,
            mem_used_bytes: res.sys_mem_used,
            mem_total_bytes: res.sys_mem_total,
            mem_percent: res.sys_mem_percent,
            disk_free_bytes: res.disk_free_bytes,
            disk_total_bytes: res.disk_total_bytes,
            raw_storage_bytes: cache.raw_storage_bytes,
            raw_file_count: cache.raw_file_count,
            sol_storage_bytes: cache.sol_storage_bytes,
            sol_file_count: cache.sol_file_count,
        }
    }

    pub fn storage_overview(&self) -> HubStorageOverview {
        let raw_dir = self.daemon.raw_record_dir();
        let _ = fs::create_dir_all(&raw_dir);
        let (raw_retention_days, sol_retention_days, inst_meta) = {
            let inner = self.inner.lock().unwrap();
            let stream_map: HashMap<&str, &StoredStream> =
                inner.config.streams.iter().map(|s| (s.id.as_str(), s)).collect();
            let stream_desc = |sid: Option<&str>| -> Option<String> {
                let s = stream_map.get(sid?)?;
                let primary = if !s.product_type.trim().is_empty() && s.product_type != "AUTO" {
                    format!("{} · {}", s.product_type.trim(), s.mountpoint)
                } else if !s.name.trim().is_empty() && s.name != s.mountpoint {
                    s.name.clone()
                } else {
                    s.mountpoint.clone()
                };
                Some(primary)
            };
            let mut meta: HashMap<(String, String), (String, String, String, String, String, String)> =
                HashMap::new();
            for grp in &inner.config.groups {
                for inst in &grp.instances {
                    let profile = inst.profile_override.as_ref().unwrap_or(&grp.default_profile);
                    let mode = if profile.mode == "PPP" && profile.effective_ar_mode() != "0" {
                        "PPP-AR".to_string()
                    } else {
                        profile.mode.clone()
                    };
                    let mut prod_parts: Vec<String> = Vec::new();
                    if let Some(p) = stream_desc(
                        inst.product_stream_id.as_deref().or(grp.default_product_stream_id.as_deref()),
                    ) {
                        prod_parts.push(p);
                    }
                    if let Some(b) =
                        stream_desc(inst.bias_stream_id.as_deref().or(grp.default_bias_stream_id.as_deref()))
                    {
                        if !prod_parts.iter().any(|x| x == &b) {
                            prod_parts.push(format!("OSB:{b}"));
                        }
                    }
                    if let Some(a) =
                        stream_desc(inst.atmo_stream_id.as_deref().or(grp.default_atmo_stream_id.as_deref()))
                    {
                        prod_parts.push(format!("ATMO:{a}"));
                    }
                    if profile.mode == "RTK" {
                        if let Some(base) = stream_desc(
                            inst.base_obs_stream_id.as_deref().or(grp.default_base_obs_stream_id.as_deref()),
                        ) {
                            prod_parts.push(format!("BASE:{base}"));
                        }
                    }
                    let product_label = prod_parts.join(" + ");
                    let info = (
                        inst.id.clone(),
                        grp.name.clone(),
                        inst.station.clone(),
                        inst.label.clone(),
                        mode,
                        product_label,
                    );
                    meta.insert((grp.id.clone(), inst.id.clone()), info.clone());
                    let tag = instance_dir_tag(&inst.id);
                    meta.insert((grp.id.clone(), tag), info);
                }
            }
            (inner.config.retention_days, inner.config.sol_retention_days, meta)
        };

        let mut day_map: BTreeMap<String, HubStorageDaySummary> = BTreeMap::new();
        let mut raw_bytes = 0u64;
        let mut raw_files = 0u64;
        let mut sol_bytes = 0u64;
        let mut sol_files = 0u64;
        let mut history_logs: Vec<HubHistoryLogEntry> = Vec::new();

        fn extract_date_token(text: &str) -> Option<String> {
            let bytes = text.as_bytes();
            // Match YYYY-MM-DD
            for i in 0..bytes.len().saturating_sub(9) {
                if bytes[i..i + 4].iter().all(u8::is_ascii_digit)
                    && bytes[i + 4] == b'-'
                    && bytes[i + 5..i + 7].iter().all(u8::is_ascii_digit)
                    && bytes[i + 7] == b'-'
                    && bytes[i + 8..i + 10].iter().all(u8::is_ascii_digit)
                {
                    return Some(text[i..i + 10].to_string());
                }
            }
            // Match YYYYMMDD (20xx)
            for i in 0..bytes.len().saturating_sub(7) {
                if bytes[i] == b'2' && bytes[i + 1] == b'0' && bytes[i..i + 8].iter().all(u8::is_ascii_digit)
                {
                    let m: u32 = text[i + 4..i + 6].parse().unwrap_or(0);
                    let d: u32 = text[i + 6..i + 8].parse().unwrap_or(0);
                    if (1..=12).contains(&m) && (1..=31).contains(&d) {
                        return Some(format!(
                            "{}-{}-{}",
                            &text[i..i + 4],
                            &text[i + 4..i + 6],
                            &text[i + 6..i + 8]
                        ));
                    }
                }
            }
            None
        }

        fn mtime_date(meta: &fs::Metadata) -> (String, i64) {
            let unix = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let date = chrono::DateTime::<Utc>::from_timestamp(unix, 0)
                .map(|dt| dt.format("%Y-%m-%d").to_string())
                .unwrap_or_else(|| "未知日期".into());
            (date, unix)
        }

        fn walk_raw(
            dir: &Path,
            day_map: &mut BTreeMap<String, HubStorageDaySummary>,
            raw_bytes: &mut u64,
            raw_files: &mut u64,
        ) {
            let Ok(entries) = fs::read_dir(dir) else { return };
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    walk_raw(&p, day_map, raw_bytes, raw_files);
                    continue;
                }
                let name_lc = entry.file_name().to_string_lossy().to_ascii_lowercase();
                let is_gz = name_lc.ends_with(".rtcm3.gz");
                let is_raw = name_lc.ends_with(".rtcm3") || is_gz;
                if !is_raw {
                    continue;
                }
                let Ok(meta) = entry.metadata() else { continue };
                let len = meta.len();
                let path_str = p.to_string_lossy();
                let date = extract_date_token(&path_str).unwrap_or_else(|| mtime_date(&meta).0);
                *raw_bytes = raw_bytes.saturating_add(len);
                *raw_files += 1;
                let row = day_map.entry(date.clone()).or_insert_with(|| HubStorageDaySummary {
                    date,
                    raw_bytes: 0,
                    raw_files: 0,
                    compressed_files: 0,
                    sol_bytes: 0,
                    sol_files: 0,
                });
                row.raw_bytes = row.raw_bytes.saturating_add(len);
                row.raw_files += 1;
                if is_gz {
                    row.compressed_files += 1;
                }
            }
        }
        walk_raw(&raw_dir, &mut day_map, &mut raw_bytes, &mut raw_files);

        if let Ok(group_dirs) = fs::read_dir(&self.hub_root) {
            for g_entry in group_dirs.flatten() {
                let g_path = g_entry.path();
                if !g_path.is_dir() {
                    continue;
                }
                let gid = g_entry.file_name().to_string_lossy().to_string();
                let insts_root = g_path.join("instances");
                let Ok(inst_dirs) = fs::read_dir(&insts_root) else { continue };
                for i_entry in inst_dirs.flatten() {
                    let i_path = i_entry.path();
                    if !i_path.is_dir() {
                        continue;
                    }
                    let dir_name = i_entry.file_name().to_string_lossy().to_string();
                    let short_key = dir_name.rsplit("__").next().unwrap_or(&dir_name).to_string();
                    let (iid, group_name, station, label, mode, product_label) = inst_meta
                        .get(&(gid.clone(), dir_name.clone()))
                        .or_else(|| inst_meta.get(&(gid.clone(), short_key)))
                        .cloned()
                        .unwrap_or_else(|| {
                            (
                                dir_name.clone(),
                                gid.clone(),
                                dir_name.clone(),
                                dir_name.clone(),
                                String::new(),
                                String::new(),
                            )
                        });
                    let Ok(files) = fs::read_dir(&i_path) else { continue };
                    for f_entry in files.flatten() {
                        let fp = f_entry.path();
                        if !fp.is_file() {
                            continue;
                        }
                        let fname = f_entry.file_name().to_string_lossy().to_string();
                        let fname_up = fname.to_ascii_uppercase();
                        if !fname_up.ends_with(".LOG") && !fname_up.ends_with(".NMEA") {
                            continue;
                        }
                        let Ok(meta) = f_entry.metadata() else { continue };
                        let len = meta.len();
                        let (fallback_date, modified_unix) = mtime_date(&meta);
                        let date = extract_date_token(&fname).unwrap_or(fallback_date);
                        sol_bytes = sol_bytes.saturating_add(len);
                        sol_files += 1;
                        let row = day_map.entry(date.clone()).or_insert_with(|| HubStorageDaySummary {
                            date: date.clone(),
                            raw_bytes: 0,
                            raw_files: 0,
                            compressed_files: 0,
                            sol_bytes: 0,
                            sol_files: 0,
                        });
                        row.sol_bytes = row.sol_bytes.saturating_add(len);
                        row.sol_files += 1;

                        if fname_up.starts_with("SOL") && fname_up.ends_with(".LOG") && len > 0 {
                            history_logs.push(HubHistoryLogEntry {
                                path: options::display_path(&fp),
                                file_name: fname,
                                date,
                                group_id: gid.clone(),
                                group_name: group_name.clone(),
                                instance_id: iid.clone(),
                                station: station.clone(),
                                label: label.clone(),
                                mode: mode.clone(),
                                product_label: product_label.clone(),
                                size_bytes: len,
                                modified_unix,
                            });
                        }
                    }
                }
            }
        }

        // Update cached disk scan immediately after full overview scan.
        {
            let mut cache = self.telemetry.lock().unwrap();
            cache.raw_storage_bytes = raw_bytes;
            cache.raw_file_count = raw_files;
            cache.sol_storage_bytes = sol_bytes;
            cache.sol_file_count = sol_files;
            cache.last_disk_scan_at = Some(Instant::now());
        }

        let mut days: Vec<HubStorageDaySummary> = day_map.into_values().collect();
        days.sort_by(|a, b| b.date.cmp(&a.date));
        history_logs.sort_by(|a, b| {
            b.date
                .cmp(&a.date)
                .then_with(|| a.station.cmp(&b.station))
                .then_with(|| a.label.cmp(&b.label))
                .then_with(|| a.product_label.cmp(&b.product_label))
                .then_with(|| a.instance_id.cmp(&b.instance_id))
        });
        let sys = self.sample_system_telemetry();

        HubStorageOverview {
            raw_dir: options::display_path(&raw_dir),
            hub_dir: options::display_path(&self.hub_root),
            raw_retention_days,
            sol_retention_days,
            raw_bytes,
            raw_files,
            sol_bytes,
            sol_files,
            disk_free_bytes: sys.disk_free_bytes,
            disk_total_bytes: sys.disk_total_bytes,
            days,
            history_logs,
        }
    }

    /// Organize legacy flat raw files into `YYYY-MM-DD/RAW/`, gzip-compress past-day `.rtcm3`, and clean expired files.
    pub fn maintain_storage(
        &self,
        compress_past_raw: bool,
        clean_expired: bool,
        raw_retention_days: Option<u32>,
        sol_retention_days: Option<u32>,
    ) -> Result<HubStorageMaintenanceResult, String> {
        let (eff_raw_days, eff_sol_days) = {
            let mut inner = self.inner.lock().unwrap();
            let mut dirty = false;
            if let Some(d) = raw_retention_days {
                if inner.config.retention_days != d {
                    inner.config.retention_days = d;
                    dirty = true;
                }
            }
            if let Some(d) = sol_retention_days {
                if inner.config.sol_retention_days != d {
                    inner.config.sol_retention_days = d;
                    dirty = true;
                }
            }
            if dirty {
                self.save_config_locked(&inner);
            }
            (inner.config.retention_days, inner.config.sol_retention_days)
        };

        let raw_dir = self.daemon.raw_record_dir();
        let _ = fs::create_dir_all(&raw_dir);
        let today_str = Utc::now().format("%Y-%m-%d").to_string();

        let mut res = HubStorageMaintenanceResult {
            moved_legacy_files: 0,
            compressed_files: 0,
            saved_bytes: 0,
            deleted_raw_files: 0,
            deleted_sol_files: 0,
            deleted_bytes: 0,
        };

        // 1. Migrate legacy flat `engine/raw/<name>_YYYYMMDD.rtcm3` into `engine/raw/YYYY-MM-DD/RAW/`.
        if let Ok(entries) = fs::read_dir(&raw_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if !p.is_file() {
                    continue;
                }
                let fname = entry.file_name().to_string_lossy().to_string();
                let fname_lc = fname.to_ascii_lowercase();
                if !fname_lc.ends_with(".rtcm3") && !fname_lc.ends_with(".rtcm3.gz") {
                    continue;
                }
                let date_dir = fname
                    .rsplit_once('_')
                    .and_then(|(_, tail)| {
                        let digits: String = tail.chars().take_while(char::is_ascii_digit).collect();
                        if digits.len() == 8 {
                            Some(format!("{}-{}-{}", &digits[0..4], &digits[4..6], &digits[6..8]))
                        } else {
                            None
                        }
                    })
                    .unwrap_or_else(|| today_str.clone());
                // Do not move today's potentially open file.
                if date_dir >= today_str {
                    continue;
                }
                let dest_dir = raw_dir.join(&date_dir).join("RAW");
                if fs::create_dir_all(&dest_dir).is_ok() {
                    let dest = dest_dir.join(&fname);
                    if !dest.exists() && fs::rename(&p, &dest).is_ok() {
                        res.moved_legacy_files += 1;
                    }
                }
            }
        }

        // 2. Gzip-compress completed past-day `.rtcm3` files in parallel (never touching today's active files).
        if compress_past_raw {
            use std::io::{BufReader, BufWriter, Read, Write};
            use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

            fn collect_past_raw(dir: &Path, today: &str, out: &mut Vec<(PathBuf, u64)>) {
                let Ok(entries) = fs::read_dir(dir) else { return };
                for entry in entries.flatten() {
                    let p = entry.path();
                    if p.is_dir() {
                        collect_past_raw(&p, today, out);
                        continue;
                    }
                    let fname_lc = entry.file_name().to_string_lossy().to_ascii_lowercase();
                    if !fname_lc.ends_with(".rtcm3") {
                        continue;
                    }
                    let path_str = p.to_string_lossy();
                    let file_date = path_str
                        .split(['\\', '/'])
                        .find(|seg| seg.len() == 10 && seg.as_bytes()[4] == b'-' && seg.as_bytes()[7] == b'-')
                        .map(str::to_string);
                    let Some(d) = file_date.as_deref() else {
                        continue;
                    };
                    if d == today {
                        continue;
                    }
                    let Ok(src_meta) = entry.metadata() else { continue };
                    // Protect any future-dated file that is still actively being written (mtime < 10 min).
                    if d > today
                        && src_meta
                            .modified()
                            .ok()
                            .and_then(|m| SystemTime::now().duration_since(m).ok())
                            .is_none_or(|age| age < Duration::from_secs(600))
                    {
                        continue;
                    }
                    out.push((p, src_meta.len()));
                }
            }

            let mut jobs: Vec<(PathBuf, u64)> = Vec::new();
            collect_past_raw(&raw_dir, &today_str, &mut jobs);
            // Largest files first (LPT scheduling) so no single huge file tails at the end on 1 thread.
            jobs.sort_by(|a, b| b.1.cmp(&a.1));

            if !jobs.is_empty() {
                // Cap workers at half the logical cores (2..=8) so live realtime solvers keep CPU headroom.
                let avail = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
                let workers = (avail / 2).clamp(2, 8).min(jobs.len());
                let next_idx = AtomicUsize::new(0);
                let compressed_files = AtomicU64::new(0);
                let saved_bytes = AtomicU64::new(0);

                std::thread::scope(|scope| {
                    for _ in 0..workers {
                        let jobs = &jobs;
                        let next_idx = &next_idx;
                        let compressed_files = &compressed_files;
                        let saved_bytes = &saved_bytes;
                        scope.spawn(move || {
                            let mut buf = vec![0u8; 256 * 1024];
                            loop {
                                let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                                let Some((p, orig_len)) = jobs.get(idx) else { break };
                                let gz_path = PathBuf::from(format!("{}.gz", p.display()));
                                let tmp_path = PathBuf::from(format!("{}.gz.tmp", p.display()));
                                let ok = (|| -> std::io::Result<u64> {
                                    let mut reader = BufReader::with_capacity(256 * 1024, fs::File::open(p)?);
                                    let writer =
                                        BufWriter::with_capacity(256 * 1024, fs::File::create(&tmp_path)?);
                                    let mut enc =
                                        flate2::write::GzEncoder::new(writer, flate2::Compression::fast());
                                    loop {
                                        let n = reader.read(&mut buf)?;
                                        if n == 0 {
                                            break;
                                        }
                                        enc.write_all(&buf[..n])?;
                                    }
                                    let mut writer = enc.finish()?;
                                    writer.flush()?;
                                    drop(writer);
                                    drop(reader);
                                    let gz_len = fs::metadata(&tmp_path)?.len();
                                    fs::rename(&tmp_path, &gz_path)?;
                                    fs::remove_file(p)?;
                                    Ok(gz_len)
                                })();
                                match ok {
                                    Ok(gz_len) => {
                                        compressed_files.fetch_add(1, Ordering::Relaxed);
                                        saved_bytes
                                            .fetch_add(orig_len.saturating_sub(gz_len), Ordering::Relaxed);
                                    }
                                    Err(_) => {
                                        let _ = fs::remove_file(&tmp_path);
                                    }
                                }
                            }
                        });
                    }
                });

                res.compressed_files += compressed_files.load(Ordering::Relaxed);
                res.saved_bytes = res.saved_bytes.saturating_add(saved_bytes.load(Ordering::Relaxed));
            }
        }

        // 3. Clean expired raw files & optional expired SOL logs.
        if clean_expired {
            let (rf, rb) = run_retention_cleanup(&raw_dir, eff_raw_days);
            let (hf, hb) = run_retention_cleanup(&self.hub_root, eff_raw_days);
            res.deleted_raw_files = rf + hf;
            res.deleted_bytes = res.deleted_bytes.saturating_add(rb + hb);

            if eff_sol_days > 0 {
                let max_age = Duration::from_secs(u64::from(eff_sol_days) * 86_400);
                let now = SystemTime::now();
                fn clean_sol(
                    dir: &Path,
                    now: SystemTime,
                    max_age: Duration,
                    out: &mut HubStorageMaintenanceResult,
                ) {
                    let Ok(entries) = fs::read_dir(dir) else { return };
                    for entry in entries.flatten() {
                        let p = entry.path();
                        if p.is_dir() {
                            clean_sol(&p, now, max_age, out);
                            continue;
                        }
                        let name_up = entry.file_name().to_string_lossy().to_ascii_uppercase();
                        if !(name_up.starts_with("SOL") && name_up.ends_with(".LOG"))
                            && !name_up.ends_with(".NMEA")
                        {
                            continue;
                        }
                        let Ok(meta) = entry.metadata() else { continue };
                        if meta
                            .modified()
                            .ok()
                            .and_then(|m| now.duration_since(m).ok())
                            .is_some_and(|age| age > max_age)
                        {
                            let len = meta.len();
                            if fs::remove_file(&p).is_ok() {
                                out.deleted_sol_files += 1;
                                out.deleted_bytes = out.deleted_bytes.saturating_add(len);
                            }
                        }
                    }
                }
                clean_sol(&self.hub_root, now, max_age, &mut res);
            }

            // Prune empty subdirectories under raw_dir.
            fn prune_empty(dir: &Path, root: &Path) {
                let Ok(entries) = fs::read_dir(dir) else { return };
                for entry in entries.flatten() {
                    let p = entry.path();
                    if p.is_dir() {
                        prune_empty(&p, root);
                    }
                }
                if dir != root {
                    let _ = fs::remove_dir(dir);
                }
            }
            prune_empty(&raw_dir, &raw_dir);
        }

        // Invalidate cached disk stats so next snapshot refreshes immediately.
        self.telemetry.lock().unwrap().last_disk_scan_at = None;
        if res.deleted_raw_files + res.deleted_sol_files > 0 {
            let mut inner = self.inner.lock().unwrap();
            inner.cleaned_files += res.deleted_raw_files + res.deleted_sol_files;
            inner.cleaned_bytes += res.deleted_bytes;
        }
        Ok(res)
    }

    /// Prepare selected historical `SOL_*.log` files for direct import into Analysis/Compare;
    /// optionally merges multiple chronological logs of one station into a single multi-day log.
    pub fn prepare_history_logs(
        &self,
        paths: Vec<String>,
        merge_into_one: bool,
        merged_name: Option<String>,
    ) -> Result<Vec<String>, String> {
        let mut valid: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).filter(|p| p.is_file()).collect();
        if valid.is_empty() {
            return Err("未找到有效的历史 SOL.log 文件".into());
        }
        if !merge_into_one || valid.len() == 1 {
            return Ok(valid.into_iter().map(|p| options::display_path(&p)).collect());
        }

        // Sort chronologically by first valid epoch GPS time (so rotated `*_prev_*.log` always precedes
        // the active day's file), falling back to filename then mtime.
        let mut keyed: Vec<(Option<f64>, String, PathBuf)> = valid
            .drain(..)
            .map(|p| {
                let first_gps = first_log_gps_time(&p);
                let name = p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                (first_gps, name, p)
            })
            .collect();
        keyed.sort_by(|a, b| match (a.0, b.0) {
            (Some(ta), Some(tb)) => ta.total_cmp(&tb).then_with(|| a.1.cmp(&b.1)),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => a.1.cmp(&b.1),
        });
        let valid: Vec<PathBuf> = keyed.into_iter().map(|(_, _, p)| p).collect();

        let cache_dir = self
            .config_path
            .parent()
            .and_then(Path::parent)
            .unwrap_or(&self.hub_root)
            .join("cache")
            .join("merged");
        fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;

        let safe_label: String = merged_name
            .unwrap_or_else(|| "MULTIDAY".into())
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
            .take(48)
            .collect();
        let stamp = Utc::now().format("%Y%m%dT%H%M%S");
        let out_path = cache_dir.join(format!("SOL_{}_{}d_{}.log", safe_label, valid.len(), stamp));
        let mut writer = std::io::BufWriter::new(fs::File::create(&out_path).map_err(|e| e.to_string())?);

        use std::io::{BufRead, Write};
        let mut wrote_header = false;
        let mut epoch_lines = 0usize;
        let mut last_gps: Option<f64> = None;
        for path in &valid {
            let file = fs::File::open(path).map_err(|e| format!("读取 {} 失败：{e}", path.display()))?;
            let reader = std::io::BufReader::new(file);
            let mut week_tow_idx: Option<(usize, usize)> = None;
            for line_res in reader.lines() {
                let line = match line_res {
                    Ok(l) => l,
                    Err(_) => continue,
                };
                let trimmed = line.trim_start();
                if trimmed.is_empty() {
                    continue;
                }
                let is_header = trimmed.starts_with('#') || trimmed.starts_with('%');
                if is_header {
                    if let Some(cols) = header_week_tow_indices(trimmed) {
                        week_tow_idx = Some(cols);
                    }
                    if !wrote_header {
                        writeln!(writer, "{line}").map_err(|e| e.to_string())?;
                    }
                } else {
                    if let Some((wi, ti)) = week_tow_idx {
                        let Some(gps) = line_gps_time(trimmed, wi, ti) else {
                            // Skip truncated trailing lines from an actively written live log.
                            continue;
                        };
                        if last_gps.is_some_and(|prev| gps <= prev) {
                            continue;
                        }
                        last_gps = Some(gps);
                    }
                    wrote_header = true;
                    writeln!(writer, "{line}").map_err(|e| e.to_string())?;
                    epoch_lines += 1;
                }
            }
        }
        writer.flush().map_err(|e| e.to_string())?;
        if epoch_lines == 0 {
            let _ = fs::remove_file(&out_path);
            return Err("所选历史日志中未包含有效解算历元".into());
        }
        Ok(vec![options::display_path(&out_path)])
    }

    /// Discover all solution logs in a realtime session/instance output directory and merge them chronologically.
    pub fn prepare_live_history_log(
        &self,
        output_dir: String,
        label: Option<String>,
    ) -> Result<Vec<String>, String> {
        let dir = PathBuf::from(output_dir.trim());
        if !dir.is_dir() {
            return Err("未找到该测站的解算输出目录".into());
        }
        let logs = crate::results::find_solution_logs(&dir);
        if logs.is_empty() {
            return Err("该测站尚未生成可分析的历史解算日志".into());
        }
        let paths: Vec<String> = logs.into_iter().map(|p| options::display_path(&p)).collect();
        self.prepare_history_logs(paths, true, label)
    }

    /// Batch-prepare merged history logs for multiple hub instances with optional UTC date window [since_date, until_date].
    pub fn prepare_batch_history_logs(
        &self,
        items: Vec<HubBatchHistoryItem>,
        since_date: Option<String>,
        until_date: Option<String>,
    ) -> Result<HubBatchHistoryResult, String> {
        if items.is_empty() {
            return Err("请先选择至少 1 个测站实例".into());
        }
        let since = since_date.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let until = until_date.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let mut out_paths = Vec::new();
        let mut skipped = Vec::new();

        fn log_date_token(path: &Path) -> Option<String> {
            let name = path.file_name()?.to_string_lossy();
            let bytes = name.as_bytes();
            for i in 0..bytes.len().saturating_sub(9) {
                if bytes[i..i + 4].iter().all(u8::is_ascii_digit)
                    && bytes[i + 4] == b'-'
                    && bytes[i + 5..i + 7].iter().all(u8::is_ascii_digit)
                    && bytes[i + 7] == b'-'
                    && bytes[i + 8..i + 10].iter().all(u8::is_ascii_digit)
                {
                    return Some(name[i..i + 10].to_string());
                }
            }
            for i in 0..bytes.len().saturating_sub(7) {
                if bytes[i] == b'2' && bytes[i + 1] == b'0' && bytes[i..i + 8].iter().all(u8::is_ascii_digit)
                {
                    let m: u32 = name[i + 4..i + 6].parse().unwrap_or(0);
                    let d: u32 = name[i + 6..i + 8].parse().unwrap_or(0);
                    if (1..=12).contains(&m) && (1..=31).contains(&d) {
                        return Some(format!(
                            "{}-{}-{}",
                            &name[i..i + 4],
                            &name[i + 4..i + 6],
                            &name[i + 6..i + 8]
                        ));
                    }
                }
            }
            fs::metadata(path)
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .and_then(|d| chrono::DateTime::<Utc>::from_timestamp(d.as_secs() as i64, 0))
                .map(|dt| dt.format("%Y-%m-%d").to_string())
        }

        for item in items {
            let display_name = item.label.clone().unwrap_or_else(|| item.instance_id.clone());
            let Some(dir) = self.resolve_instance_dir(&item.group_id, &item.instance_id) else {
                skipped.push(display_name);
                continue;
            };
            let mut logs = crate::results::find_solution_logs(&dir);
            if since.is_some() || until.is_some() {
                logs.retain(|p| {
                    let Some(d) = log_date_token(p) else {
                        return true;
                    };
                    if let Some(ref s) = since {
                        if d.as_str() < s.as_str() {
                            return false;
                        }
                    }
                    if let Some(ref u) = until {
                        if d.as_str() > u.as_str() {
                            return false;
                        }
                    }
                    true
                });
            }
            if logs.is_empty() {
                skipped.push(display_name);
                continue;
            }
            let raw_paths: Vec<String> = logs.into_iter().map(|p| options::display_path(&p)).collect();
            match self.prepare_history_logs(raw_paths, true, Some(display_name.clone())) {
                Ok(mut prepared) => out_paths.append(&mut prepared),
                Err(_) => skipped.push(display_name),
            }
        }
        if out_paths.is_empty() {
            return Err("所选测站在该时间范围内均未找到可分析的历史解算日志".into());
        }
        Ok(HubBatchHistoryResult { paths: out_paths, skipped })
    }

    pub fn open_storage_root(&self, kind: &str) -> Result<OpenHubPathResult, String> {
        let dir = if kind.eq_ignore_ascii_case("raw") {
            self.daemon.raw_record_dir()
        } else {
            self.hub_root.clone()
        };
        let _ = fs::create_dir_all(&dir);
        Self::reveal_path_in_os(None, &dir)
    }
}

fn header_week_tow_indices(line: &str) -> Option<(usize, usize)> {
    let body = line.trim_start_matches(['#', '%']).trim();
    let cols: Vec<&str> = body.split_whitespace().collect();
    let wi = cols.iter().position(|c| *c == "Week")?;
    let ti = cols.iter().position(|c| *c == "TOW")?;
    Some((wi, ti))
}

fn line_gps_time(line: &str, week_idx: usize, tow_idx: usize) -> Option<f64> {
    let need = week_idx.max(tow_idx) + 1;
    let mut week = None;
    let mut tow = None;
    for (i, tok) in line.split_whitespace().enumerate() {
        if i == week_idx {
            week = tok.parse::<f64>().ok().filter(|v| v.is_finite() && *v > 0.0);
        }
        if i == tow_idx {
            tow = tok.parse::<f64>().ok().filter(|v| v.is_finite() && (0.0..604800.0).contains(v));
        }
        if i + 1 >= need {
            break;
        }
    }
    Some(week? * 604800.0 + tow?)
}

fn first_log_gps_time(path: &Path) -> Option<f64> {
    use std::io::BufRead;
    let file = fs::File::open(path).ok()?;
    let reader = std::io::BufReader::new(file);
    let mut cols: Option<(usize, usize)> = None;
    for line in reader.lines().take(256).flatten() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with('#') || trimmed.starts_with('%') {
            if let Some(c) = header_week_tow_indices(trimmed) {
                cols = Some(c);
            }
            continue;
        }
        let (wi, ti) = cols?;
        if let Some(gps) = line_gps_time(trimmed, wi, ti) {
            return Some(gps);
        }
    }
    None
}

struct SampledOsResources {
    ui_cpu_percent: f32,
    ui_mem_bytes: u64,
    engine_cpu_percent: f32,
    engine_mem_bytes: u64,
    sys_cpu_percent: f32,
    sys_mem_used: u64,
    sys_mem_total: u64,
    sys_mem_percent: f32,
    disk_free_bytes: u64,
    disk_total_bytes: u64,
}

#[cfg(windows)]
fn sample_os_resources(
    disk_probe_path: &Path,
    engine_pid: Option<u32>,
    cache: &mut SystemTelemetryCache,
    now: Instant,
) -> SampledOsResources {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, HANDLE};
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetProcessTimes, GetSystemTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    fn ft_to_u64(ft: FILETIME) -> u64 {
        ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64)
    }

    fn proc_mem_and_cpu(handle: HANDLE) -> (u64, u64) {
        let mut mem = 0u64;
        let mut pmc = PROCESS_MEMORY_COUNTERS {
            cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            PageFaultCount: 0,
            PeakWorkingSetSize: 0,
            WorkingSetSize: 0,
            QuotaPeakPagedPoolUsage: 0,
            QuotaPagedPoolUsage: 0,
            QuotaPeakNonPagedPoolUsage: 0,
            QuotaNonPagedPoolUsage: 0,
            PagefileUsage: 0,
            PeakPagefileUsage: 0,
        };
        if unsafe { K32GetProcessMemoryInfo(handle, &mut pmc, pmc.cb) } != 0 {
            mem = pmc.WorkingSetSize as u64;
        }
        let mut c = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let mut e = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let mut k = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let mut u = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let cpu = if unsafe { GetProcessTimes(handle, &mut c, &mut e, &mut k, &mut u) } != 0 {
            ft_to_u64(k).saturating_add(ft_to_u64(u))
        } else {
            0
        };
        (mem, cpu)
    }

    let (ui_mem_bytes, ui_cpu_100ns) = proc_mem_and_cpu(unsafe { GetCurrentProcess() });
    let (engine_mem_bytes, engine_cpu_100ns) = if let Some(pid) = engine_pid {
        let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if !h.is_null() {
            let pair = proc_mem_and_cpu(h);
            unsafe { CloseHandle(h) };
            pair
        } else {
            (0, 0)
        }
    } else {
        (0, 0)
    };

    if cache.prev_engine_pid != engine_pid {
        cache.prev_engine_pid = engine_pid;
        cache.prev_engine_cpu_100ns = engine_cpu_100ns;
        cache.last_engine_cpu_percent = 0.0;
    }

    let elapsed_opt = cache.last_cpu_at.map(|t| now.duration_since(t));
    if elapsed_opt.is_none_or(|d| d >= Duration::from_millis(800)) {
        let cores = std::thread::available_parallelism().map(|n| n.get() as f64).unwrap_or(1.0).max(1.0);
        if let Some(elapsed) = elapsed_opt {
            let wall_100ns = (elapsed.as_secs_f64() * 1e7 * cores).max(1.0);
            if cache.prev_ui_cpu_100ns > 0 && ui_cpu_100ns >= cache.prev_ui_cpu_100ns {
                let dui = (ui_cpu_100ns - cache.prev_ui_cpu_100ns) as f64;
                cache.last_ui_cpu_percent = ((dui / wall_100ns) * 100.0).clamp(0.0, 100.0) as f32;
            }
            if engine_pid.is_some()
                && cache.prev_engine_cpu_100ns > 0
                && engine_cpu_100ns >= cache.prev_engine_cpu_100ns
            {
                let deng = (engine_cpu_100ns - cache.prev_engine_cpu_100ns) as f64;
                cache.last_engine_cpu_percent = ((deng / wall_100ns) * 100.0).clamp(0.0, 100.0) as f32;
            } else if engine_pid.is_none() {
                cache.last_engine_cpu_percent = 0.0;
            }
        }
        cache.prev_ui_cpu_100ns = ui_cpu_100ns;
        cache.prev_engine_cpu_100ns = engine_cpu_100ns;

        let mut idle = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let mut kernel = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let mut user = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } != 0 {
            let i = ft_to_u64(idle);
            let k = ft_to_u64(kernel);
            let u = ft_to_u64(user);
            if cache.prev_cpu_kernel > 0 || cache.prev_cpu_user > 0 {
                let di = i.saturating_sub(cache.prev_cpu_idle);
                let dk = k.saturating_sub(cache.prev_cpu_kernel);
                let du = u.saturating_sub(cache.prev_cpu_user);
                let total = dk.saturating_add(du);
                if total > 0 {
                    let busy = total.saturating_sub(di);
                    cache.last_cpu_percent = ((busy as f64 / total as f64) * 100.0).clamp(0.0, 100.0) as f32;
                }
            }
            cache.prev_cpu_idle = i;
            cache.prev_cpu_kernel = k;
            cache.prev_cpu_user = u;
        }
        cache.last_cpu_at = Some(now);
    }

    let mut mem_used = 0u64;
    let mut mem_total = 0u64;
    let mut mem_pct = 0.0f32;
    let mut mem_stat = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        dwMemoryLoad: 0,
        ullTotalPhys: 0,
        ullAvailPhys: 0,
        ullTotalPageFile: 0,
        ullAvailPageFile: 0,
        ullTotalVirtual: 0,
        ullAvailVirtual: 0,
        ullAvailExtendedVirtual: 0,
    };
    if unsafe { GlobalMemoryStatusEx(&mut mem_stat) } != 0 {
        mem_total = mem_stat.ullTotalPhys;
        mem_used = mem_stat.ullTotalPhys.saturating_sub(mem_stat.ullAvailPhys);
        mem_pct = if mem_total > 0 {
            ((mem_used as f64 / mem_total as f64) * 100.0).clamp(0.0, 100.0) as f32
        } else {
            mem_stat.dwMemoryLoad as f32
        };
    }

    let mut disk_free = 0u64;
    let mut disk_total = 0u64;
    let wide: Vec<u16> = disk_probe_path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let mut avail = 0u64;
    let mut total = 0u64;
    let mut free = 0u64;
    if unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut avail, &mut total, &mut free) } != 0 {
        disk_free = avail;
        disk_total = total;
    }

    SampledOsResources {
        ui_cpu_percent: cache.last_ui_cpu_percent,
        ui_mem_bytes,
        engine_cpu_percent: cache.last_engine_cpu_percent,
        engine_mem_bytes,
        sys_cpu_percent: cache.last_cpu_percent,
        sys_mem_used: mem_used,
        sys_mem_total: mem_total,
        sys_mem_percent: mem_pct,
        disk_free_bytes: disk_free,
        disk_total_bytes: disk_total,
    }
}

#[cfg(not(windows))]
fn sample_os_resources(
    _disk_probe_path: &Path,
    _engine_pid: Option<u32>,
    cache: &mut SystemTelemetryCache,
    _now: Instant,
) -> SampledOsResources {
    SampledOsResources {
        ui_cpu_percent: 0.0,
        ui_mem_bytes: 0,
        engine_cpu_percent: 0.0,
        engine_mem_bytes: 0,
        sys_cpu_percent: cache.last_cpu_percent,
        sys_mem_used: 0,
        sys_mem_total: 0,
        sys_mem_percent: 0.0,
        disk_free_bytes: 0,
        disk_total_bytes: 0,
    }
}

#[tauri::command]
pub async fn stream_hub_snapshot(
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> Result<StreamHubSnapshot, String> {
    let hub_clone = hub.inner().clone();
    let live_clone = live_hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let snap = hub_clone.snapshot();
        hub_clone.sync_live_rtcm_baselines(&live_clone);
        snap
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn toggle_hub_stream_record(
    stream_id: String,
    record_raw: bool,
    hub: tauri::State<'_, StreamHub>,
) -> Result<(), String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.toggle_stream_record(&stream_id, record_raw))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn batch_toggle_hub_stream_record(
    stream_ids: Vec<String>,
    record_raw: bool,
    hub: tauri::State<'_, StreamHub>,
) -> Result<usize, String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        hub_clone.batch_toggle_stream_record(&stream_ids, record_raw)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn hub_storage_overview(hub: tauri::State<'_, StreamHub>) -> Result<HubStorageOverview, String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.storage_overview())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn maintain_hub_storage(
    compress_past_raw: bool,
    clean_expired: bool,
    raw_retention_days: Option<u32>,
    sol_retention_days: Option<u32>,
    hub: tauri::State<'_, StreamHub>,
) -> Result<HubStorageMaintenanceResult, String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        hub_clone.maintain_storage(compress_past_raw, clean_expired, raw_retention_days, sol_retention_days)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn prepare_hub_history_logs(
    paths: Vec<String>,
    merge_into_one: bool,
    merged_name: Option<String>,
    hub: tauri::State<'_, StreamHub>,
) -> Result<Vec<String>, String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        hub_clone.prepare_history_logs(paths, merge_into_one, merged_name)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn prepare_live_history_log(
    output_dir: String,
    label: Option<String>,
    hub: tauri::State<'_, StreamHub>,
) -> Result<Vec<String>, String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.prepare_live_history_log(output_dir, label))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn prepare_hub_batch_history_logs(
    items: Vec<HubBatchHistoryItem>,
    since_date: Option<String>,
    until_date: Option<String>,
    hub: tauri::State<'_, StreamHub>,
) -> Result<HubBatchHistoryResult, String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        hub_clone.prepare_batch_history_logs(items, since_date, until_date)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_hub_storage_root(
    kind: String,
    hub: tauri::State<'_, StreamHub>,
) -> Result<OpenHubPathResult, String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.open_storage_root(&kind))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn upsert_hub_account(
    input: NtripAccountInput,
    hub: tauri::State<'_, StreamHub>,
) -> Result<String, String> {
    hub.upsert_account(input)
}

#[tauri::command]
pub fn reveal_hub_account_password(
    account_id: String,
    hub: tauri::State<'_, StreamHub>,
) -> Result<String, String> {
    hub.reveal_account_password(&account_id)
}

#[tauri::command]
pub fn remove_hub_account(account_id: String, hub: tauri::State<'_, StreamHub>) -> Result<(), String> {
    hub.remove_account(&account_id)
}

#[tauri::command]
pub fn upsert_hub_stream(input: HubStreamInput, hub: tauri::State<'_, StreamHub>) -> Result<String, String> {
    hub.upsert_stream(input)
}

#[tauri::command]
pub async fn batch_upsert_hub_streams(
    streams: Vec<HubStreamInput>,
    target_group_ids: Vec<String>,
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> Result<BatchUpsertHubStreamsResult, String> {
    let hub_clone = hub.inner().clone();
    let live_clone = live_hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        hub_clone.batch_upsert_streams(streams, target_group_ids, &live_clone)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn add_hub_streams_to_groups(
    stream_ids: Vec<String>,
    target_group_ids: Vec<String>,
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> Result<usize, String> {
    let hub_clone = hub.inner().clone();
    let live_clone = live_hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        hub_clone.add_streams_to_groups(stream_ids, target_group_ids, &live_clone)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn remove_hub_stream(stream_id: String, hub: tauri::State<'_, StreamHub>) -> Result<(), String> {
    hub.remove_stream(&stream_id)
}

#[tauri::command]
pub async fn toggle_hub_stream(
    stream_id: String,
    enabled: bool,
    hub: tauri::State<'_, StreamHub>,
) -> Result<(), String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        hub_clone.toggle_stream_by_endpoint(&stream_id, enabled).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn batch_toggle_hub_streams(
    stream_ids: Vec<String>,
    enabled: bool,
    hub: tauri::State<'_, StreamHub>,
) -> Result<usize, String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.batch_toggle_streams(&stream_ids, enabled))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn batch_retry_hub_streams(
    stream_ids: Vec<String>,
    hub: tauri::State<'_, StreamHub>,
) -> Result<usize, String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.batch_retry_streams(&stream_ids))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn batch_remove_hub_streams(
    stream_ids: Vec<String>,
    force_unbind: bool,
    hub: tauri::State<'_, StreamHub>,
) -> Result<BatchRemoveStreamsResult, String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.batch_remove_streams(&stream_ids, force_unbind))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn check_hub_solver_streams(
    group_ids: Vec<String>,
    instance_ids: Vec<String>,
    hub: tauri::State<'_, StreamHub>,
) -> Result<Vec<StoppedStreamPromptItem>, String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        hub_clone.check_hub_solver_streams(&group_ids, &instance_ids)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn check_live_request_streams(
    request: LiveRequest,
    hub: tauri::State<'_, StreamHub>,
) -> Result<Vec<StoppedStreamPromptItem>, String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.check_live_request_streams(&request))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn upsert_hub_group(
    input: HubGroupInput,
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> Result<String, String> {
    let hub_clone = hub.inner().clone();
    let live_clone = live_hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.save_group_and_reload(input, &live_clone))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn duplicate_hub_group(
    source_group_id: String,
    new_name: String,
    color: String,
    hub: tauri::State<'_, StreamHub>,
) -> Result<String, String> {
    hub.duplicate_group(&source_group_id, new_name, color)
}

#[tauri::command]
pub async fn transfer_hub_instances(
    source_group_id: String,
    target_group_id: String,
    instance_ids: Vec<String>,
    copy_only: bool,
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> Result<TransferHubInstancesResult, String> {
    let hub_clone = hub.inner().clone();
    let live_clone = live_hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        hub_clone.transfer_instances(&source_group_id, &target_group_id, instance_ids, copy_only, &live_clone)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn remove_hub_group(
    group_id: String,
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> Result<(), String> {
    let hub_clone = hub.inner().clone();
    let live_clone = live_hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.remove_group(&group_id, &live_clone))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn start_hub_group(
    group_id: String,
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> Result<(), String> {
    let hub_clone = hub.inner().clone();
    let live_clone = live_hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.start_group_all(&group_id, &live_clone))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn stop_hub_group(
    group_id: String,
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> Result<(), String> {
    let hub_clone = hub.inner().clone();
    let live_clone = live_hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.stop_group(&group_id, &live_clone))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn stop_all_hub(
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> Result<(), String> {
    let hub_clone = hub.inner().clone();
    let live_clone = live_hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.stop_all_groups(&live_clone))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_hub_instance_reference_xyz(
    group_id: String,
    instance_id: String,
    reference_xyz: Option<[f64; 3]>,
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> Result<Option<[f64; 3]>, String> {
    let hub_clone = hub.inner().clone();
    let live_clone = live_hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        hub_clone.set_instance_reference_xyz(&group_id, &instance_id, reference_xyz, &live_clone)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_hub_stream_folder(
    stream_id: String,
    hub: tauri::State<'_, StreamHub>,
) -> Result<OpenHubPathResult, String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.open_stream_folder(&stream_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_hub_instance_folder(
    group_id: String,
    instance_id: String,
    hub: tauri::State<'_, StreamHub>,
) -> Result<OpenHubPathResult, String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.open_instance_folder(&group_id, &instance_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn start_all_hub_groups(
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> Result<usize, String> {
    let hub_clone = hub.inner().clone();
    let live_clone = live_hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.start_all_groups(&live_clone))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn launch_hub_bulk(
    request: HubBulkLaunchRequest,
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> HubBulkLaunchStartResult {
    hub.launch_bulk(request, live_hub.inner().clone())
}

#[tauri::command]
pub fn cancel_hub_bulk_launch(hub: tauri::State<'_, StreamHub>) -> bool {
    hub.cancel_bulk_launch()
}

#[tauri::command]
pub fn dismiss_hub_bulk_launch(hub: tauri::State<'_, StreamHub>) {
    hub.dismiss_bulk_launch();
}

#[tauri::command]
pub async fn toggle_hub_instance(
    group_id: String,
    instance_id: String,
    enabled: bool,
    isolate_if_starting: bool,
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> Result<(), String> {
    let hub_clone = hub.inner().clone();
    let live_clone = live_hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        hub_clone.toggle_instance(&group_id, &instance_id, enabled, isolate_if_starting, &live_clone)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn batch_toggle_hub_instances(
    instance_ids: Vec<String>,
    enabled: bool,
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> Result<usize, String> {
    let hub_clone = hub.inner().clone();
    let live_clone = live_hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        hub_clone.batch_toggle_instances(&instance_ids, enabled, &live_clone)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn reset_hub_instance(
    group_id: String,
    instance_id: String,
    hub: tauri::State<'_, StreamHub>,
) -> Result<(), String> {
    let hub_clone = hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || hub_clone.reset_instance(&group_id, &instance_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn test_hub_stream_connection(
    input: HubStreamTestInput,
    hub: tauri::State<'_, StreamHub>,
) -> Result<String, String> {
    hub.test_stream_connection(input).await
}

#[tauri::command]
pub async fn focus_hub_instances(
    instance_ids: Vec<String>,
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> Result<Vec<String>, String> {
    let hub_clone = hub.inner().clone();
    let live_clone = live_hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        hub_clone.focus_instances(HubFocus::Selection(instance_ids), &live_clone)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn browse_hub_instance(
    instance_id: String,
    hub: tauri::State<'_, StreamHub>,
    live_hub: tauri::State<'_, LiveHub>,
) -> Result<(), String> {
    let hub_clone = hub.inner().clone();
    let live_clone = live_hub.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        hub_clone.focus_instances(HubFocus::Browse(instance_id), &live_clone).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn hub_sourcetable(
    caster_host: String,
    caster_port: u16,
    account_id: Option<String>,
    hub: tauri::State<'_, StreamHub>,
) -> Result<HubSourcetableResult, String> {
    hub.fetch_sourcetable(&caster_host, caster_port, account_id.as_deref()).await
}

#[tauri::command]
pub fn import_legacy_opt_to_hub(
    path: String,
    target_group_id: Option<String>,
    hub: tauri::State<'_, StreamHub>,
) -> Result<String, String> {
    hub.import_legacy_opt(&path, target_group_id.as_deref())
}

#[tauri::command]
pub fn export_hub_config(hub: tauri::State<'_, StreamHub>) -> Result<String, String> {
    hub.export_config_json()
}

#[tauri::command]
pub fn import_hub_config(
    json_text: String,
    replace: bool,
    hub: tauri::State<'_, StreamHub>,
) -> Result<HubImportSummary, String> {
    hub.import_config_json(&json_text, replace)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    #[test]
    fn off_list_browsing_keeps_all_comparison_watchers() {
        let selected: Vec<_> =
            (0..LIMITS.comparison_results).map(|index| format!("station-{index}")).collect();
        let watched = watched_instances(&selected, Some("another-station"));
        assert_eq!(watched.len(), selected.len() + 1);
        assert_eq!(watched[0], "another-station");
        assert_eq!(&watched[1..], &selected);
        assert_eq!(watched_instances(&selected, None), selected);
        let active = selected.last().unwrap();
        let watched = watched_instances(&selected, Some(active));
        assert_eq!(watched[0], *active);
        assert!(selected.iter().all(|id| watched.contains(id)));
    }

    async fn request(socket: &mut tokio::net::TcpStream) -> String {
        let mut bytes = Vec::new();
        while !bytes.ends_with(b"\r\n\r\n") {
            bytes.push(socket.read_u8().await.unwrap());
        }
        String::from_utf8(bytes).unwrap()
    }

    #[tokio::test]
    async fn hub_probe_falls_back_to_v1_and_waits_for_valid_rtcm() {
        let dir = std::env::temp_dir().join(format!("findu-probe-{}", uuid::Uuid::new_v4()));
        let hub = StreamHub::new(dir.clone(), dir);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let caster = tokio::spawn(async move {
            let (mut v2, _) = listener.accept().await.unwrap();
            assert!(request(&mut v2).await.starts_with("GET /TEST HTTP/1.1\r\n"));
            v2.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n").await.unwrap();
            let (mut v1, _) = listener.accept().await.unwrap();
            assert!(request(&mut v1).await.starts_with("GET /TEST HTTP/1.0\r\n"));
            v1.write_all(b"ICY 200 OK\r\n").await.unwrap();
            let mut frame = vec![0xd3, 0, 2, 0x3e, 0xd0];
            frame.extend_from_slice(&ntrip::crc24q(&frame).to_be_bytes()[1..]);
            v1.write_all(&frame).await.unwrap();
        });
        let result = hub
            .test_stream_connection(HubStreamTestInput {
                caster_host: "127.0.0.1".into(),
                caster_port: port,
                mountpoint: "TEST".into(),
                account_id: None,
                anonymous: true,
                user: None,
                password: None,
                nmea: false,
                latitude: None,
                longitude: None,
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(result.contains("有效 RTCM3 帧"));
        caster.await.unwrap();
    }

    #[tokio::test]
    #[ignore = "contacts real casters; FINDU_GO_CONFIG optionally selects a local GO credential store"]
    async fn public_caster_source_tables() {
        let dir = std::env::temp_dir().join(format!("findu-public-caster-{}", uuid::Uuid::new_v4()));
        let hub = StreamHub::new(dir.clone(), dir);
        let (go, igs) = tokio::join!(
            hub.fetch_sourcetable("ntrip.go.gnss.go.jp", 443, None),
            hub.fetch_sourcetable("products.igs-ip.net", 2101, None),
        );
        for (name, result) in [("GO TLS", &go), ("IGS", &igs)] {
            match result {
                Ok(table) => eprintln!("{name}: {} source-table entries", table.mountpoints.len()),
                Err(error) => eprintln!("{name}: {error}"),
            }
        }
        let go_stream = if let Some(dir) = std::env::var_os("FINDU_GO_CONFIG").map(PathBuf::from) {
            let config: PersistedHubConfig =
                serde_json::from_slice(&fs::read(dir.join("stream-hub.json")).unwrap()).unwrap();
            let secrets = read_decrypted_secrets(&dir.join("stream-hub.secrets.bin"));
            let host = "ntrip.go.gnss.go.jp";
            let account = config
                .accounts
                .iter()
                .find(|account| {
                    account.caster_host.eq_ignore_ascii_case(host)
                        && account_has_credentials(account, &secrets)
                })
                .expect("No readable GO!GNSS account in the supplied configuration");
            let stream = config
                .streams
                .iter()
                .filter(|stream| stream.caster_host.eq_ignore_ascii_case(host))
                .min_by_key(|stream| stream.enabled)
                .expect("No GO!GNSS mountpoint in the supplied configuration");
            let result = hub
                .test_stream_connection(HubStreamTestInput {
                    caster_host: host.into(),
                    caster_port: 443,
                    mountpoint: stream.mountpoint.clone(),
                    account_id: None,
                    anonymous: false,
                    user: Some(account.user.clone()),
                    password: secrets.get(&account.id).cloned(),
                    nmea: stream.nmea,
                    latitude: stream.latitude,
                    longitude: stream.longitude,
                    ..Default::default()
                })
                .await;
            match &result {
                Ok(_) => eprintln!("GO TLS authenticated stream: valid RTCM3 received"),
                Err(error) => eprintln!("GO TLS authenticated stream: {error}"),
            }
            Some(result)
        } else {
            None
        };
        assert!(go_stream.as_ref().map_or(go.is_ok(), Result::is_ok) && igs.is_ok());
    }

    #[test]
    fn ecef_to_wgs84_matches_wuhan_coordinates() {
        let (lat, lon) = ecef_to_lat_lon_deg(-2_267_749.0, 5_009_154.0, 3_221_290.0).unwrap();
        assert!((lat - 30.53).abs() < 0.05, "lat={lat}");
        assert!((lon - 114.36).abs() < 0.05, "lon={lon}");
        assert_eq!(infer_continent(lat, lon), "亚洲");
    }

    #[test]
    fn load_balancer_distributes_proportionally_and_fails_over_without_persisting_passwords() {
        let mut inner = HubInner {
            config: PersistedHubConfig {
                retention_days: 3,
                sol_retention_days: 30,
                accounts: vec![
                    StoredAccount {
                        id: "a1".into(),
                        label: "Main-30".into(),
                        caster_host: "ntrip.example.cn".into(),
                        caster_port: 2101,
                        pool_tag: "pool".into(),
                        user: "u1".into(),
                        max_streams: 3,
                        enabled: true,
                    },
                    StoredAccount {
                        id: "a2".into(),
                        label: "Backup-10".into(),
                        caster_host: "ntrip.example.cn".into(),
                        caster_port: 2101,
                        pool_tag: "pool".into(),
                        user: "u2".into(),
                        max_streams: 1,
                        enabled: true,
                    },
                ],
                streams: Vec::new(),
                groups: Vec::new(),
            },
            secrets: HashMap::from([
                ("a1".into(), "super-secret-1".into()),
                ("a2".into(), "super-secret-2".into()),
            ]),
            account_rt: HashMap::new(),
            stream_rt: HashMap::new(),
            group_rt: HashMap::new(),
            focused_ids: Vec::new(),
            browse_id: None,
            cleaned_files: 0,
            cleaned_bytes: 0,
        };

        let serialized = serde_json::to_string(&inner.config).unwrap();
        assert!(!serialized.contains("super-secret"));

        let (picked1, _, _) =
            StreamHub::select_account_locked(&inner, "ntrip.example.cn", 2101, None, "s1").unwrap();
        assert_eq!(picked1, "a1");
        inner.stream_rt.insert(
            "s1".into(),
            StreamRuntime { active: true, active_account_id: Some("a1".into()), ..Default::default() },
        );

        let (picked2, _, _) =
            StreamHub::select_account_locked(&inner, "ntrip.example.cn", 2101, None, "s2").unwrap();
        assert_eq!(picked2, "a2");

        let chosen = StreamHub::select_account_skipping_locked(
            &inner,
            "ntrip.example.cn",
            2101,
            Some("a2"),
            "s2",
            &HashSet::from(["a2".into()]),
        )
        .unwrap();
        assert_eq!(chosen.0, "a1");
    }

    #[test]
    fn retention_cleaner_removes_expired_rtcm3_and_preserves_daily_sol_logs() {
        let dir = std::env::temp_dir().join(format!("findu-retention-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let raw_file = dir.join("ROVE_TEST_20260101.rtcm3");
        let sol_file = dir.join("SOL_TEST_20260101_BetaV0.625.log");
        fs::write(&raw_file, b"raw-bytes").unwrap();
        fs::write(&sol_file, b"sol-bytes").unwrap();

        let old_time = SystemTime::now() - Duration::from_secs(5 * 86_400);
        let f_raw = fs::File::options().write(true).open(&raw_file).unwrap();
        f_raw.set_times(fs::FileTimes::new().set_modified(old_time)).unwrap();
        drop(f_raw);
        let f_sol = fs::File::options().write(true).open(&sol_file).unwrap();
        f_sol.set_times(fs::FileTimes::new().set_modified(old_time)).unwrap();
        drop(f_sol);

        let (deleted_count, deleted_bytes) = run_retention_cleanup(&dir, 3);
        assert_eq!(deleted_count, 1);
        assert_eq!(deleted_bytes, 9);
        assert!(!raw_file.exists());
        assert!(sol_file.exists(), "SOL_*.log must never be deleted by retention cleaner");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_remove_streams_blocks_running_and_cascade_unbinds_idle_groups() {
        let dir = std::env::temp_dir().join(format!("findu-batch-rm-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let hub = StreamHub::new(dir.clone(), dir.clone());
        {
            let mut inner = hub.inner.lock().unwrap();
            inner.config.streams = vec![
                StoredStream {
                    id: "s-obs-run".into(),
                    name: "OBS-RUN".into(),
                    kind: "OBS".into(),
                    roles: vec!["OBS".into()],
                    caster_host: "127.0.0.1".into(),
                    caster_port: 2101,
                    mountpoint: "OBS1".into(),
                    account_id: None,
                    anonymous: true,
                    nmea: false,
                    details: String::new(),
                    format: "RTCM3".into(),
                    data_type: "OBS".into(),
                    product_type: "SSR".into(),
                    request_mode: None,
                    station_code: "OBS1".into(),
                    country: "CHN".into(),
                    continent: "亚洲".into(),
                    latitude: Some(30.5),
                    longitude: Some(114.3),
                    record_raw: false,
                    enabled: false,
                },
                StoredStream {
                    id: "s-obs-idle".into(),
                    name: "OBS-IDLE".into(),
                    kind: "OBS".into(),
                    roles: vec!["OBS".into()],
                    caster_host: "127.0.0.1".into(),
                    caster_port: 2101,
                    mountpoint: "OBS2".into(),
                    account_id: None,
                    anonymous: true,
                    nmea: false,
                    details: String::new(),
                    format: "RTCM3".into(),
                    data_type: "OBS".into(),
                    product_type: "SSR".into(),
                    request_mode: None,
                    station_code: "OBS2".into(),
                    country: "CHN".into(),
                    continent: "亚洲".into(),
                    latitude: Some(31.0),
                    longitude: Some(121.0),
                    record_raw: false,
                    enabled: false,
                },
                StoredStream {
                    id: "s-ssr-idle".into(),
                    name: "SSR-IDLE".into(),
                    kind: "SSR".into(),
                    roles: vec!["SSR".into()],
                    caster_host: "127.0.0.1".into(),
                    caster_port: 2101,
                    mountpoint: "SSR1".into(),
                    account_id: None,
                    anonymous: true,
                    nmea: false,
                    details: String::new(),
                    format: "RTCM3".into(),
                    data_type: "ORB|CLK".into(),
                    product_type: "SSR".into(),
                    request_mode: None,
                    station_code: "SSR1".into(),
                    country: "CHN".into(),
                    continent: "全球产品".into(),
                    latitude: None,
                    longitude: None,
                    record_raw: false,
                    enabled: false,
                },
            ];
            inner.config.groups = vec![
                StoredGroup {
                    id: "g-run".into(),
                    name: "运行中分组".into(),
                    color: "#45d6b0".into(),
                    default_product_stream_id: None,
                    default_bias_stream_id: None,
                    default_atmo_stream_id: None,
                    default_eph_stream_id: None,
                    default_base_obs_stream_id: None,
                    default_profile: HubSolverProfile::default(),
                    storage_level: 1,
                    retention_days: 3,
                    worker_threads: 4,
                    instances: vec![StoredInstance {
                        id: "i-run".into(),
                        station: "OBS1".into(),
                        label: "OBS1".into(),
                        obs_stream_id: "s-obs-run".into(),
                        base_obs_stream_id: None,
                        product_stream_id: None,
                        bias_stream_id: None,
                        atmo_stream_id: None,
                        profile_override: None,
                        reference_xyz: None,
                        base_xyz: None,
                        latitude: None,
                        longitude: None,
                        country: "CHN".into(),
                        continent: "亚洲".into(),
                        storage_level_override: None,
                        enabled: true,
                    }],
                },
                StoredGroup {
                    id: "g-idle".into(),
                    name: "待机分组".into(),
                    color: "#659fff".into(),
                    default_product_stream_id: Some("s-ssr-idle".into()),
                    default_bias_stream_id: None,
                    default_atmo_stream_id: None,
                    default_eph_stream_id: None,
                    default_base_obs_stream_id: None,
                    default_profile: HubSolverProfile::default(),
                    storage_level: 1,
                    retention_days: 3,
                    worker_threads: 4,
                    instances: vec![StoredInstance {
                        id: "i-idle".into(),
                        station: "OBS2".into(),
                        label: "OBS2".into(),
                        obs_stream_id: "s-obs-idle".into(),
                        base_obs_stream_id: None,
                        product_stream_id: Some("s-ssr-idle".into()),
                        bias_stream_id: None,
                        atmo_stream_id: None,
                        profile_override: None,
                        reference_xyz: None,
                        base_xyz: None,
                        latitude: None,
                        longitude: None,
                        country: "CHN".into(),
                        continent: "亚洲".into(),
                        storage_level_override: None,
                        enabled: true,
                    }],
                },
            ];
            inner
                .group_rt
                .insert("g-run".into(), GroupRuntime { state: "running".into(), ..Default::default() });
            inner
                .group_rt
                .insert("g-idle".into(), GroupRuntime { state: "idle".into(), ..Default::default() });
        }

        let blocked = hub.batch_remove_streams(&["s-obs-run".into(), "s-obs-idle".into()], true).unwrap();
        assert_eq!(blocked.removed_count, 0);
        assert_eq!(blocked.blocked_running_groups, vec!["运行中分组"]);

        let warn = hub.batch_remove_streams(&["s-obs-idle".into(), "s-ssr-idle".into()], false).unwrap();
        assert_eq!(warn.removed_count, 0);
        assert!(warn.blocked_running_groups.is_empty());
        assert_eq!(warn.referencing_idle_groups, vec!["待机分组"]);

        let done = hub.batch_remove_streams(&["s-obs-idle".into(), "s-ssr-idle".into()], true).unwrap();
        assert_eq!(done.removed_count, 2);
        assert_eq!(done.unbound_instances, 1);
        assert!(done.blocked_running_groups.is_empty());
        {
            let inner = hub.inner.lock().unwrap();
            assert_eq!(inner.config.streams.len(), 1);
            let idle_grp = inner.config.groups.iter().find(|g| g.id == "g-idle").unwrap();
            assert!(idle_grp.default_product_stream_id.is_none());
            assert!(idle_grp.instances.is_empty());
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn dpapi_roundtrip_and_export_import_remap() {
        let dir = std::env::temp_dir().join(format!("findu-dpapi-exp-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let hub = StreamHub::new(dir.clone(), dir.clone());
        let acc_id = hub
            .upsert_account(NtripAccountInput {
                id: None,
                label: "TestPool".into(),
                caster_host: "caster.test.org".into(),
                caster_port: 2101,
                pool_tag: None,
                user: "tester".into(),
                password: Some("SecretPass!99".into()),
                max_streams: 20,
                enabled: true,
            })
            .unwrap();
        let stm_obs = hub
            .upsert_stream(HubStreamInput {
                id: None,
                name: "WUH2".into(),
                kind: "OBS".into(),
                roles: Vec::new(),
                caster_host: "caster.test.org".into(),
                caster_port: 2101,
                mountpoint: "WUH200CHN0".into(),
                account_id: Some(acc_id.clone()),
                anonymous: Some(false),
                nmea: None,
                details: None,
                format: None,
                data_type: "OBS".into(),
                product_type: None,
                request_mode: None,
                station_code: Some("WUH2".into()),
                country: Some("CHN".into()),
                continent: Some("亚洲".into()),
                latitude: Some(30.53),
                longitude: Some(114.36),
                record_raw: None,
                enabled: false,
            })
            .unwrap();
        hub.upsert_group(HubGroupInput {
            id: Some("group-1".into()),
            name: "测试组".into(),
            color: "#45d6b0".into(),
            default_product_stream_id: None,
            default_bias_stream_id: None,
            default_atmo_stream_id: None,
            default_eph_stream_id: None,
            default_base_obs_stream_id: None,
            default_profile: HubSolverProfile::default(),
            storage_level: 1,
            retention_days: 3,
            worker_threads: 4,
            instances: vec![HubInstanceInput {
                id: None,
                station: "WUH2".into(),
                label: "WUH2 SPP".into(),
                obs_stream_id: stm_obs.clone(),
                base_obs_stream_id: None,
                product_stream_id: None,
                bias_stream_id: None,
                atmo_stream_id: None,
                profile_override: Some(HubSolverProfile {
                    mode: "SPP".into(),
                    ..HubSolverProfile::default()
                }),
                reference_xyz: None,
                base_xyz: None,
                latitude: Some(30.53),
                longitude: Some(114.36),
                country: Some("CHN".into()),
                continent: Some("亚洲".into()),
                storage_level_override: None,
                enabled: true,
            }],
        })
        .unwrap();

        let exported = hub.export_config_json().unwrap();
        assert!(!exported.contains("SecretPass!99"));

        #[cfg(windows)]
        {
            let sec_bytes = fs::read(dir.join("config/stream-hub.secrets.bin")).unwrap();
            assert!(!sec_bytes.windows(13).any(|w| w == b"SecretPass!99"));
            drop(hub);
            let reopened = StreamHub::new(dir.clone(), dir.clone());
            let inner = reopened.inner.lock().unwrap();
            assert_eq!(inner.secrets.get(&acc_id).map(String::as_str), Some("SecretPass!99"));
        }

        let dir2 = std::env::temp_dir().join(format!("findu-imp-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir2).unwrap();
        let hub2 = StreamHub::new(dir2.clone(), dir2.clone());
        let summary = hub2.import_config_json(&exported, false).unwrap();
        assert_eq!(summary.accounts_imported, 1);
        assert_eq!(summary.streams_imported, 1);
        assert_eq!(summary.groups_imported, 1);
        assert_eq!(summary.instances_imported, 1);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&dir2);
    }

    #[test]
    fn select_account_skips_missing_password_and_excludes_from_ready_quota() {
        let dir = std::env::temp_dir().join(format!("findu-nopw-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let hub = StreamHub::new(dir.clone(), dir.clone());
        let acc_no_pw = hub
            .upsert_account(NtripAccountInput {
                id: None,
                label: "NoPw-30".into(),
                caster_host: "ntrip.example.cn".into(),
                caster_port: 2101,
                pool_tag: None,
                user: "wkliu_test".into(),
                password: None,
                max_streams: 30,
                enabled: true,
            })
            .unwrap();
        let acc_ready = hub
            .upsert_account(NtripAccountInput {
                id: None,
                label: "Ready-10".into(),
                caster_host: "ntrip.example.cn".into(),
                caster_port: 2101,
                pool_tag: None,
                user: "ready_test".into(),
                password: Some("pass123".into()),
                max_streams: 10,
                enabled: true,
            })
            .unwrap();

        let snap = hub.snapshot();
        assert_eq!(snap.totals.total_quota, 10);

        {
            let inner = hub.inner.lock().unwrap();
            let (picked, _, _) =
                StreamHub::select_account_locked(&inner, "ntrip.example.cn", 2101, Some(&acc_no_pw), "s1")
                    .unwrap();
            assert_eq!(picked, acc_ready);

            let (diag, wait) = StreamHub::diagnose_no_account_locked(&inner, "ntrip.example.cn", 2101);
            assert!(diag.contains("未补填密码"));
            assert_eq!(wait, 15);
        }

        hub.remove_account(&acc_ready).unwrap();
        {
            let inner = hub.inner.lock().unwrap();
            assert!(StreamHub::select_account_locked(&inner, "ntrip.example.cn", 2101, None, "s1").is_none());
            let (diag, _) = StreamHub::diagnose_no_account_locked(&inner, "ntrip.example.cn", 2101);
            assert!(diag.contains("尚未保存密码"));
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn caster_semaphore_and_cross_version_migration_work_cleanly() {
        let root = std::env::temp_dir().join(format!("findu-mig-{}", uuid::Uuid::new_v4()));
        let backup_dir = root.join("user-backup");
        let v1_dir = root.join("deliverables/FINDU-0.11.2-windows-x64/runtime");
        let v2_dir = root.join("deliverables/FINDU-0.11.4-windows-x64/runtime");
        fs::create_dir_all(&v1_dir).unwrap();
        fs::create_dir_all(&v2_dir).unwrap();

        let hub_v1 = StreamHub::new(v1_dir.clone(), v1_dir.clone());
        let key = StreamHub::caster_key("ntrip.example.cn", 2101);
        let s1 = hub_v1.reserve_caster_slot(&key);
        let s2 = hub_v1.reserve_caster_slot(&key);
        assert!(s2 > s1);
        hub_v1.defer_caster(&key, Duration::from_secs(30));
        assert!(hub_v1.caster_quiet_until(&key).is_some());
        assert!(hub_v1.caster_quiet_until(&StreamHub::caster_key("ntrip.example.cn", 2102)).is_none());

        let acc_id = hub_v1
            .upsert_account(NtripAccountInput {
                id: None,
                label: "Migrated-Acc".into(),
                caster_host: "ntrip.example.cn".into(),
                caster_port: 2101,
                pool_tag: None,
                user: "mig_user".into(),
                password: Some("MigPass#1".into()),
                max_streams: 15,
                enabled: true,
            })
            .unwrap();
        let mut skip = HashSet::new();
        skip.insert(acc_id.clone());
        {
            let inner = hub_v1.inner.lock().unwrap();
            assert!(StreamHub::select_account_skipping_locked(
                &inner,
                "ntrip.example.cn",
                2101,
                Some(&acc_id),
                "s1",
                &skip
            )
            .is_none());
        }
        drop(hub_v1);

        let hub_v2 = StreamHub::new_with_backup_dir(v2_dir.clone(), v2_dir.clone(), Some(backup_dir.clone()));
        let snap = hub_v2.snapshot();
        assert_eq!(snap.accounts.len(), 1);
        assert_eq!(snap.accounts[0].label, "Migrated-Acc");
        #[cfg(windows)]
        {
            assert!(snap.accounts[0].has_password);
            assert!(backup_dir.join("stream-hub.json").is_file());
            assert!(backup_dir.join("stream-hub.secrets.bin").is_file());
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn wildcard_port_account_matches_all_ports_and_stream_error_propagates_to_instance() {
        let dir = std::env::temp_dir().join(format!("findu-wild-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let hub = StreamHub::new(dir.clone(), dir.clone());
        let acc_id = hub
            .upsert_account(NtripAccountInput {
                id: None,
                label: "SelfHosted-Wildcard".into(),
                caster_host: "8.148.22.229".into(),
                caster_port: 0,
                pool_tag: None,
                user: "user01".into(),
                password: Some("pw123".into()),
                max_streams: 10,
                enabled: true,
            })
            .unwrap();
        let stm_id = hub
            .upsert_stream(HubStreamInput {
                id: None,
                name: "WHU_UBX".into(),
                kind: "OBS".into(),
                caster_host: "8.148.22.229".into(),
                caster_port: 1002,
                mountpoint: "WHU_UBX_X20".into(),
                account_id: None,
                anonymous: Some(false),
                data_type: "OBS|EPH".into(),
                station_code: Some("WHU_UBX".into()),
                latitude: Some(30.53),
                longitude: Some(114.36),
                enabled: false,
                ..Default::default()
            })
            .unwrap();
        hub.upsert_group(HubGroupInput {
            id: Some("group-1".into()),
            name: "自建".into(),
            color: "#659fff".into(),
            default_product_stream_id: None,
            default_bias_stream_id: None,
            default_atmo_stream_id: None,
            default_eph_stream_id: None,
            default_base_obs_stream_id: None,
            default_profile: HubSolverProfile { mode: "SPP".into(), ..HubSolverProfile::default() },
            storage_level: 1,
            retention_days: 3,
            worker_threads: 2,
            instances: vec![HubInstanceInput {
                id: None,
                station: "WHU_UBX".into(),
                label: "WHU_UBX SPP".into(),
                obs_stream_id: stm_id.clone(),
                latitude: Some(30.53),
                longitude: Some(114.36),
                enabled: true,
                ..Default::default()
            }],
        })
        .unwrap();

        {
            let mut inner = hub.inner.lock().unwrap();
            let (picked, _, _) =
                StreamHub::select_account_locked(&inner, "8.148.22.229", 8003, None, "x").unwrap();
            assert_eq!(picked, acc_id);
            inner.group_rt.get_mut("group-1").unwrap().state = "running".into();
            inner.stream_rt.get_mut(&stm_id).unwrap().state = "error".into();
        }
        let snap = hub.snapshot();
        assert_eq!(snap.groups[0].instances[0].state, "error");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn snapshot_preserves_inherited_overrides_and_counts_eph_bias_refs() {
        let dir = std::env::temp_dir().join(format!("findu-refs-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let hub = StreamHub::new(dir.clone(), dir.clone());
        let obs_id = hub
            .upsert_stream(HubStreamInput {
                name: "OBS1".into(),
                kind: "OBS".into(),
                caster_host: "127.0.0.1".into(),
                caster_port: 2101,
                mountpoint: "OBS1".into(),
                anonymous: Some(true),
                data_type: "OBS".into(),
                station_code: Some("OBS1".into()),
                enabled: false,
                ..Default::default()
            })
            .unwrap();
        let ssr_id = hub
            .upsert_stream(HubStreamInput {
                name: "SSR1".into(),
                kind: "SSR".into(),
                caster_host: "127.0.0.1".into(),
                caster_port: 2101,
                mountpoint: "SSR1".into(),
                anonymous: Some(true),
                data_type: "ORB|CLK".into(),
                product_type: Some("SSR".into()),
                enabled: false,
                ..Default::default()
            })
            .unwrap();
        let bias_id = hub
            .upsert_stream(HubStreamInput {
                name: "BIAS1".into(),
                kind: "BIAS".into(),
                caster_host: "127.0.0.1".into(),
                caster_port: 2101,
                mountpoint: "BIAS1".into(),
                anonymous: Some(true),
                data_type: "CODE_OSB".into(),
                enabled: false,
                ..Default::default()
            })
            .unwrap();
        let eph_id = hub
            .upsert_stream(HubStreamInput {
                name: "EPH1".into(),
                kind: "EPH".into(),
                caster_host: "127.0.0.1".into(),
                caster_port: 2101,
                mountpoint: "EPH1".into(),
                anonymous: Some(true),
                data_type: "EPH".into(),
                enabled: false,
                ..Default::default()
            })
            .unwrap();

        hub.upsert_group(HubGroupInput {
            id: Some("group-1".into()),
            name: "测试组".into(),
            color: "#45d6b0".into(),
            default_product_stream_id: Some(ssr_id.clone()),
            default_bias_stream_id: Some(bias_id.clone()),
            default_atmo_stream_id: None,
            default_eph_stream_id: Some(eph_id.clone()),
            default_base_obs_stream_id: None,
            default_profile: HubSolverProfile::default(),
            storage_level: 1,
            retention_days: 3,
            worker_threads: 4,
            instances: vec![
                HubInstanceInput {
                    station: "OBS1".into(),
                    label: "OBS1 PPP-AR".into(),
                    obs_stream_id: obs_id.clone(),
                    enabled: true,
                    ..Default::default()
                },
                HubInstanceInput {
                    station: "OBS1".into(),
                    label: "OBS1 SPP".into(),
                    obs_stream_id: obs_id.clone(),
                    profile_override: Some(HubSolverProfile {
                        mode: "SPP".into(),
                        ..HubSolverProfile::default()
                    }),
                    enabled: true,
                    ..Default::default()
                },
            ],
        })
        .unwrap();

        let snap = hub.snapshot();
        assert!(snap.groups[0].instances[0].product_stream_id.is_none());
        assert!(snap.groups[0].instances[0].bias_stream_id.is_none());
        let ref_count = |sid: &str| snap.streams.iter().find(|s| s.id == sid).unwrap().solver_ref_count;
        assert_eq!(ref_count(&obs_id), 2);
        assert_eq!(ref_count(&ssr_id), 1);
        assert_eq!(ref_count(&bias_id), 1);
        assert_eq!(ref_count(&eph_id), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_upsert_transfer_and_duplicate_group_work() {
        let dir = std::env::temp_dir().join(format!("findu-xfer-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let hub = StreamHub::new(dir.clone(), dir.clone());
        let live_hub = LiveHub::new(dir.clone(), dir.clone());
        let g2 = hub
            .upsert_group(HubGroupInput {
                id: None,
                name: "目标组".into(),
                color: "#659fff".into(),
                default_product_stream_id: None,
                default_bias_stream_id: None,
                default_atmo_stream_id: None,
                default_eph_stream_id: None,
                default_base_obs_stream_id: None,
                default_profile: HubSolverProfile::default(),
                storage_level: 1,
                retention_days: 3,
                worker_threads: 4,
                instances: Vec::new(),
            })
            .unwrap();

        let batch = hub
            .batch_upsert_streams(
                vec![HubStreamInput {
                    name: "WUH2".into(),
                    kind: "OBS".into(),
                    caster_host: "127.0.0.1".into(),
                    caster_port: 2101,
                    mountpoint: "WUH200CHN0".into(),
                    anonymous: Some(true),
                    data_type: "OBS".into(),
                    station_code: Some("WUH2".into()),
                    country: Some("CHN".into()),
                    continent: Some("亚洲".into()),
                    latitude: Some(30.53),
                    longitude: Some(114.36),
                    enabled: false,
                    ..Default::default()
                }],
                vec!["group-1".into(), g2],
                &live_hub,
            )
            .unwrap();
        assert_eq!(batch.added_count, 1);
        assert_eq!(batch.group_instances_added, 2);

        let snap = hub.snapshot();
        let inst_id = snap.groups[0].instances[0].id.clone();
        let cloned_gid = hub.duplicate_group("group-1", "复制组".into(), "#ecb65c".into()).unwrap();
        let snap2 = hub.snapshot();
        assert_eq!(snap2.groups.len(), 3);
        let cloned = snap2.groups.iter().find(|g| g.id == cloned_gid).unwrap();
        assert_eq!(cloned.instances.len(), 1);
        assert_ne!(cloned.instances[0].id, inst_id);

        let g3 = hub
            .upsert_group(HubGroupInput {
                id: None,
                name: "第三组".into(),
                color: "#b49af5".into(),
                default_product_stream_id: None,
                default_bias_stream_id: None,
                default_atmo_stream_id: None,
                default_eph_stream_id: None,
                default_base_obs_stream_id: None,
                default_profile: HubSolverProfile::default(),
                storage_level: 1,
                retention_days: 3,
                worker_threads: 4,
                instances: Vec::new(),
            })
            .unwrap();
        let xfer = hub.transfer_instances("group-1", &g3, vec![inst_id], false, &live_hub).unwrap();
        assert_eq!(xfer.transferred_count, 1);
        let snap3 = hub.snapshot();
        assert!(snap3.groups.iter().find(|g| g.id == "group-1").unwrap().instances.is_empty());
        assert_eq!(snap3.groups.iter().find(|g| g.id == g3).unwrap().instances.len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitize_group_stream_refs_clears_dangling_and_redundant_overrides() {
        let valid: HashSet<String> =
            ["stm-obs", "stm-ssr", "stm-bias"].into_iter().map(String::from).collect();
        let mut group = StoredGroup {
            id: "group-1".into(),
            name: "测试组".into(),
            color: "#58d8af".into(),
            default_product_stream_id: Some("stm-ssr".into()),
            default_bias_stream_id: None,
            default_atmo_stream_id: Some("stm-deleted".into()),
            default_eph_stream_id: None,
            default_base_obs_stream_id: None,
            default_profile: HubSolverProfile::default(),
            storage_level: 1,
            retention_days: 3,
            worker_threads: 4,
            instances: vec![StoredInstance {
                id: "inst-1".into(),
                station: "ABMF".into(),
                label: "ABMF".into(),
                obs_stream_id: "stm-obs".into(),
                base_obs_stream_id: Some("stm-71206".into()),
                product_stream_id: Some("stm-ssr".into()),
                bias_stream_id: Some("stm-bias".into()),
                atmo_stream_id: Some("stm-missing".into()),
                profile_override: None,
                reference_xyz: None,
                base_xyz: None,
                latitude: None,
                longitude: None,
                country: String::new(),
                continent: String::new(),
                storage_level_override: None,
                enabled: true,
            }],
        };
        assert!(sanitize_group_stream_refs(&mut group, &valid));
        assert_eq!(group.default_product_stream_id.as_deref(), Some("stm-ssr"));
        assert_eq!(group.default_atmo_stream_id, None);
        assert_eq!(group.instances[0].base_obs_stream_id, None);
        assert_eq!(group.instances[0].product_stream_id, None);
        assert_eq!(group.instances[0].bias_stream_id.as_deref(), Some("stm-bias"));
        assert_eq!(group.instances[0].atmo_stream_id, None);
        assert!(!sanitize_group_stream_refs(&mut group, &valid));
    }

    #[test]
    fn reveal_account_password_returns_saved_secret() {
        let dir = std::env::temp_dir().join(format!("hub-secret-test-{}", uuid::Uuid::new_v4()));
        let hub = StreamHub::new(dir.clone(), PathBuf::from("."));
        let acc_id = hub
            .upsert_account(NtripAccountInput {
                id: None,
                label: "Test".into(),
                caster_host: "127.0.0.1".into(),
                caster_port: 2101,
                pool_tag: None,
                user: "u1".into(),
                password: Some("s3cr3t!".into()),
                max_streams: 4,
                enabled: true,
            })
            .unwrap();
        assert_eq!(hub.reveal_account_password(&acc_id).unwrap(), "s3cr3t!");
        assert!(hub.reveal_account_password("acc-missing").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn engine_daemon_isolates_stream_pool_and_solver_pool_without_restarting_process() {
        let engine_dir = crate::native::platform::engine_resources(
            &PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("resources/engine"),
        );
        if !engine_dir.join(crate::native::platform::CLIENT).is_file() {
            return;
        }

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let caster_port = listener.local_addr().unwrap().port();
        let caster = tokio::spawn(async move {
            let mut frame = vec![0xd3, 0, 2, 0x3e, 0xd0];
            frame.extend_from_slice(&ntrip::crc24q(&frame).to_be_bytes()[1..]);
            while let Ok((mut sock, _)) = listener.accept().await {
                let frame_copy = frame.clone();
                tokio::spawn(async move {
                    let mut req_buf = Vec::new();
                    while !req_buf.ends_with(b"\r\n\r\n") {
                        let Ok(b) = sock.read_u8().await else {
                            return;
                        };
                        req_buf.push(b);
                    }
                    if sock.write_all(b"ICY 200 OK\r\n\r\n").await.is_err() {
                        return;
                    }
                    loop {
                        if sock.write_all(&frame_copy).await.is_err() {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(80)).await;
                    }
                });
            }
        });

        let dir = std::env::temp_dir().join(format!("findu-engine-iso-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let daemon = Arc::new(EngineDaemon::new(engine_dir.clone(), dir.join("realtime")));
        let hub = StreamHub::new(dir.clone(), engine_dir.clone()).with_daemon(daemon.clone());
        let live_hub = LiveHub::new(engine_dir, dir.join("realtime")).with_daemon(daemon.clone());

        let add_stm = |name: &str, kind: &str, data_type: &str, product_type: Option<&str>| {
            hub.upsert_stream(HubStreamInput {
                name: name.into(),
                kind: kind.into(),
                caster_host: "127.0.0.1".into(),
                caster_port,
                mountpoint: name.into(),
                anonymous: Some(true),
                nmea: Some(false),
                data_type: data_type.into(),
                product_type: product_type.map(String::from),
                station_code: Some(name.into()),
                enabled: false,
                ..Default::default()
            })
            .unwrap()
        };

        let obs_a = add_stm("OBS_A", "OBS", "OBS|EPH", None);
        let obs_b = add_stm("OBS_B", "OBS", "OBS|EPH", None);
        let ssr = add_stm("SSR_MAIN", "SSR", "ORB|CLK|CODE_OSB|PHASE_OSB", Some("SSR"));

        let gid = hub
            .upsert_group(HubGroupInput {
                id: Some("group-1".into()),
                name: "解耦验证组".into(),
                color: "#58d8af".into(),
                default_product_stream_id: Some(ssr.clone()),
                default_bias_stream_id: None,
                default_atmo_stream_id: None,
                default_eph_stream_id: None,
                default_base_obs_stream_id: None,
                default_profile: HubSolverProfile::default(),
                storage_level: 1,
                retention_days: 3,
                worker_threads: 2,
                instances: vec![
                    HubInstanceInput {
                        id: Some("inst-a".into()),
                        station: "ABMF".into(),
                        label: "ABMF".into(),
                        obs_stream_id: obs_a.clone(),
                        enabled: true,
                        ..Default::default()
                    },
                    HubInstanceInput {
                        id: Some("inst-b".into()),
                        station: "MAUI".into(),
                        label: "MAUI".into(),
                        obs_stream_id: obs_b.clone(),
                        enabled: false,
                        ..Default::default()
                    },
                ],
            })
            .unwrap();

        // 1. Prompt inspection reports STOPPED required streams before starting!
        let missing_before = hub.check_hub_solver_streams(&[gid.clone()], &[]);
        assert_eq!(missing_before.len(), 3);

        // 2. Starting solver group WITHOUT starting streams keeps all streams STOPPED (no overreach)!
        hub.start_group(&gid, &live_hub).unwrap();
        let snap1 = hub.snapshot();
        let pid1 = snap1.groups[0].process_id.expect("single engine daemon started");
        let is_stm_enabled =
            |snap: &StreamHubSnapshot, sid: &str| snap.streams.iter().find(|s| s.id == sid).unwrap().enabled;
        assert!(!is_stm_enabled(&snap1, &obs_a), "starting solver must NOT implicitly start STOPPED stream");
        assert!(!is_stm_enabled(&snap1, &ssr));
        assert!(
            snap1.groups[0].instances[0].wait_reason.as_deref().unwrap_or("").contains("STOPPED"),
            "wait_reason={:?}",
            snap1.groups[0].instances[0].wait_reason
        );

        // 3. Explicitly start obs_a and ssr; obs_b stays STOPPED.
        hub.batch_toggle_streams(&[obs_a.clone(), ssr.clone()], true).unwrap();
        let wait_until = Instant::now() + Duration::from_secs(5);
        loop {
            let s = hub.snapshot();
            let a_state = &s.streams.iter().find(|x| x.id == obs_a).unwrap().state;
            let p_state = &s.streams.iter().find(|x| x.id == ssr).unwrap().state;
            if a_state == "streaming" && p_state == "streaming" {
                break;
            }
            assert!(Instant::now() < wait_until, "streams did not reach streaming: {a_state} / {p_state}");
            tokio::time::sleep(Duration::from_millis(80)).await;
        }

        // 4. Enable inst-b while obs_b is STOPPED -> inst-b starts waiting, obs_b stays STOPPED, same PID!
        hub.toggle_instance(&gid, "inst-b", true, false, &live_hub).unwrap();
        let snap2 = hub.snapshot();
        assert_eq!(snap2.groups[0].process_id, Some(pid1));
        assert!(!is_stm_enabled(&snap2, &obs_b));

        // 5. Reset inst-a filter in-place -> same PID, streams stay STREAMING!
        hub.reset_instance(&gid, "inst-a").unwrap();
        assert_eq!(hub.snapshot().groups[0].process_id, Some(pid1));

        // 6. Stop inst-b and stop entire group -> solvers stop, ALL active streams (obs_a, ssr) STAY STREAMING!
        hub.toggle_instance(&gid, "inst-b", false, false, &live_hub).unwrap();
        hub.stop_group(&gid, &live_hub).unwrap();
        let snap3 = hub.snapshot();
        assert_eq!(snap3.groups[0].state, "stopped");
        assert!(is_stm_enabled(&snap3, &obs_a), "stopping solver group must NEVER close active streams");
        assert!(is_stm_enabled(&snap3, &ssr), "stopping solver group must NEVER close product stream");
        assert_eq!(daemon.process_id(), Some(pid1));

        // 7. Explicitly stop obs_a -> only obs_a stops while ssr keeps streaming!
        hub.stop_stream(&obs_a).unwrap();
        let snap4 = hub.snapshot();
        assert!(!is_stm_enabled(&snap4, &obs_a));
        assert!(is_stm_enabled(&snap4, &ssr));

        hub.shutdown_all(&live_hub);
        live_hub.stop_all();
        caster.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unicore_probe_and_atx_base_xyz_options_work() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let caster = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let _ = request(&mut sock).await;
            sock.write_all(b"ICY 200 OK\r\n\r\n").await.unwrap();
            sock.write_all(&[0xAA, 0x44, 0xB5, 0x00, 0x10, 0x01, 0x02, 0x03]).await.unwrap();
        });

        let dir = std::env::temp_dir().join(format!("findu-unicore-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let atx_file = dir.join("igs20.atx");
        fs::write(&atx_file, "ANTEXMOCK\n").unwrap();
        let engine_dir = crate::native::platform::engine_resources(
            &PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("resources/engine"),
        );
        let hub = StreamHub::new(dir.clone(), engine_dir);

        let res = hub
            .test_stream_connection(HubStreamTestInput {
                caster_host: "127.0.0.1".into(),
                caster_port: port,
                mountpoint: "UNI_RAW".into(),
                anonymous: true,
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(res.contains("Unicore/Sino 帧载荷"), "{res}");
        caster.await.unwrap();

        // Standard/legacy streams omit engine `format` (using engine AUTO default),
        // while HAS/B2b streams forward their product type.
        let legacy_obs =
            StoredStream { format: "RTCM3".into(), product_type: "SSR".into(), ..Default::default() };
        assert_eq!(engine_format_for_stream(&legacy_obs), None);
        let has_prod =
            StoredStream { format: "RAW".into(), product_type: "HAS".into(), ..Default::default() };
        assert_eq!(engine_format_for_stream(&has_prod), Some("HAS"));
        let b2b_prod =
            StoredStream { format: "UNICORE".into(), product_type: "B2B".into(), ..Default::default() };
        assert_eq!(engine_format_for_stream(&b2b_prod), Some("B2B"));

        let stm_uni = hub
            .upsert_stream(HubStreamInput {
                name: "UNI_OBS".into(),
                kind: "OBS".into(),
                caster_host: "127.0.0.1".into(),
                caster_port: port,
                mountpoint: "UNI_OBS".into(),
                anonymous: Some(true),
                data_type: "OBS|EPH".into(),
                ..Default::default()
            })
            .unwrap();
        let stm_base = hub
            .upsert_stream(HubStreamInput {
                name: "BASE_OBS".into(),
                kind: "OBS".into(),
                caster_host: "127.0.0.1".into(),
                caster_port: port,
                mountpoint: "BASE_OBS".into(),
                anonymous: Some(true),
                data_type: "OBS".into(),
                ..Default::default()
            })
            .unwrap();
        let gid = hub
            .upsert_group(HubGroupInput {
                id: Some("group-1".into()),
                name: "Unicore RTK".into(),
                color: "#58d8af".into(),
                default_product_stream_id: None,
                default_bias_stream_id: None,
                default_atmo_stream_id: None,
                default_eph_stream_id: None,
                default_base_obs_stream_id: Some(stm_base),
                default_profile: HubSolverProfile { mode: "RTK".into(), ..HubSolverProfile::default() },
                storage_level: 1,
                retention_days: 3,
                worker_threads: 2,
                instances: vec![HubInstanceInput {
                    id: Some("inst-u".into()),
                    station: "UNI1".into(),
                    label: "UNI1 RTK".into(),
                    obs_stream_id: stm_uni,
                    base_xyz: Some([-2_267_800.0, 5_009_320.0, 3_220_990.0]),
                    enabled: true,
                    ..Default::default()
                }],
            })
            .unwrap();

        let (_, _, _, _group_dir, instance_dirs, _) = hub.prepare_group_instance_opts(&gid, false).unwrap();
        let (inst_dir, opt_path, _) = &instance_dirs["inst-u"];
        assert!(
            inst_dir.file_name().unwrap().to_string_lossy().contains("UNI1"),
            "readable dir expected: {}",
            inst_dir.display()
        );
        let opt_text = fs::read_to_string(opt_path).unwrap();
        assert!(opt_text.contains("GNSS_BaseXYZ = -2267800.0000,5009320.0000,3220990.0000;"), "{opt_text}");
        assert!(opt_text.contains("GNSS_PMode = 6;"), "{opt_text}");
        assert!(opt_text.contains("GNSS_Dynamics = STATIC;"), "{opt_text}");

        // Long shared instance ID prefixes (e.g. inst-ppp-chc-lab-*) must produce collision-free dirs.
        let d1 = readable_instance_dir_name("LAB_ALLOY", "LAB_ALLOY · PPP-AR", "inst-ppp-chc-lab-alloy");
        let d2 =
            readable_instance_dir_name("LAB_UBX_X20", "LAB_UBX_X20 · PPP-AR", "inst-ppp-chc-lab-ubx-x20");
        let d3 = readable_instance_dir_name("LAB_HX10", "LAB_HX10 · PPP-AR", "inst-ppp-chc-lab-hx10");
        let tags: HashSet<&str> = [d1.as_str(), d2.as_str(), d3.as_str()]
            .into_iter()
            .map(|d| d.rsplit("__").next().unwrap())
            .collect();
        assert_eq!(tags.len(), 3, "tags collided: {d1}, {d2}, {d3}");

        let ppp_opt = StreamHub::build_instance_opt_text(
            &HubSolverProfile {
                mode: "PPP-AR".into(),
                atx_file_path: Some(atx_file.to_string_lossy().into_owned()),
                ..HubSolverProfile::default()
            },
            "SSR",
            None,
            None,
            true,
        )
        .unwrap();
        assert!(ppp_opt.contains("GNSS_ATXFile = "), "{ppp_opt}");

        let live_hub = LiveHub::new(PathBuf::new(), dir.join("realtime"));
        hub.shutdown_all(&live_hub);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    #[ignore = "contacts real casters in Data/TEST/RTIET and runs multi-solver live solving"]
    async fn real_rtiet_multi_stream_multi_solver_e2e_isolation_and_zero_plaintext_secrets() {
        let rtiet_dir = PathBuf::from(r"D:\05_Code\02_posrtk\IPSPOS\Data\TEST\RTIET");
        let alloy_chc = rtiet_dir.join("Alloy-CHC.opt");
        let rtk_opt = rtiet_dir.join("RTK.opt");
        assert!(alloy_chc.is_file() && rtk_opt.is_file(), "RTIET test OPTs not found");

        // Collect secret passwords in memory only so we can verify zero plaintext disk leakage at the end.
        let mut secrets_in_ram = Vec::new();
        for p in [&alloy_chc, &rtk_opt] {
            let doc = crate::realtime::import(p.to_string_lossy().into_owned()).unwrap();
            for (k, v) in &doc.values {
                if k.ends_with("_Password") && !v.trim().is_empty() && !secrets_in_ram.contains(v) {
                    secrets_in_ram.push(v.clone());
                }
            }
        }
        assert!(!secrets_in_ram.is_empty(), "expected non-empty NTRIP credentials in RTIET test files");

        let dir = std::env::temp_dir().join(format!("findu-rtiet-e2e-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let engine_dir = crate::native::platform::engine_resources(
            &PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("resources/engine"),
        );
        let daemon = Arc::new(EngineDaemon::new(engine_dir.clone(), dir.join("realtime")));
        let live_hub = LiveHub::new(engine_dir.clone(), dir.join("realtime")).with_daemon(daemon.clone());
        let hub = StreamHub::new(dir.join("hub"), engine_dir).with_daemon(daemon.clone());

        // 1. Import Alloy-CHC.opt into StreamHub -> registers accounts (DPAPI), STOPPED streams, and PPP-AR instance.
        let inst_ppp_id = hub.import_legacy_opt(&alloy_chc.to_string_lossy(), None).unwrap();
        let snap0 = hub.snapshot();
        assert!(snap0.streams.iter().all(|s| !s.enabled), "imported streams must start in STOPPED state");
        let gid = snap0.groups[0].id.clone();

        // Add a second same-station PPP float instance in the same group sharing the exact same ROVE + SSR streams!
        {
            let grp = &snap0.groups[0];
            let base_inst = &grp.instances[0];
            hub.upsert_group(HubGroupInput {
                id: Some(grp.id.clone()),
                name: grp.name.clone(),
                color: grp.color.clone(),
                default_product_stream_id: grp.default_product_stream_id.clone(),
                default_bias_stream_id: grp.default_bias_stream_id.clone(),
                default_atmo_stream_id: grp.default_atmo_stream_id.clone(),
                default_eph_stream_id: grp.default_eph_stream_id.clone(),
                default_base_obs_stream_id: grp.default_base_obs_stream_id.clone(),
                default_profile: grp.default_profile.clone(),
                storage_level: 1,
                retention_days: 3,
                worker_threads: 4,
                instances: vec![
                    HubInstanceInput {
                        id: Some(inst_ppp_id.clone()),
                        station: base_inst.station.clone(),
                        label: "RTCM3 · PPP-AR".into(),
                        obs_stream_id: base_inst.obs_stream_id.clone(),
                        enabled: true,
                        ..Default::default()
                    },
                    HubInstanceInput {
                        id: Some("inst-ppp-float".into()),
                        station: base_inst.station.clone(),
                        label: "RTCM3 · PPP-Float".into(),
                        obs_stream_id: base_inst.obs_stream_id.clone(),
                        profile_override: Some(HubSolverProfile {
                            mode: "PPP".into(),
                            ..grp.default_profile.clone()
                        }),
                        enabled: true,
                        ..Default::default()
                    },
                ],
            })
            .unwrap();
        }

        // Also prepare standalone RTK.opt LiveRequest (sharing 8.148.22.229:8003/RTCM3 as ROVE + WHU_UBX_X20 as BASE)!
        let rtk_doc = crate::realtime::import(rtk_opt.to_string_lossy().into_owned()).unwrap();
        let rtk_req = LiveRequest {
            source_path: rtk_doc.source_path,
            values: rtk_doc.values,
            output_dir: dir.join("realtime/standalone-rtk").to_string_lossy().into_owned(),
            label: Some("Standalone RTK".into()),
            station: Some("RTCM3".into()),
        };

        // 2. Preflight stream checks detect all STOPPED required streams before starting!
        let hub_missing = hub.check_hub_solver_streams(&[gid.clone()], &[]);
        assert_eq!(hub_missing.len(), 3, "expected 3 stopped streams (ROVE + SSR + EPH)");
        let rtk_missing = hub.check_live_request_streams(&rtk_req).unwrap();
        assert_eq!(rtk_missing.len(), 2, "RTK requires ROVE + BASE streams, both currently STOPPED");

        // 3. Start BOTH StreamHub group AND standalone RTK solver BEFORE starting any stream -> NO stream may auto-start!
        hub.start_group(&gid, &live_hub).unwrap();
        hub.focus_instances(
            HubFocus::Selection(vec![inst_ppp_id.clone(), "inst-ppp-float".into()]),
            &live_hub,
        )
        .unwrap();
        let rtk_session_key = live_hub.start(rtk_req, Some("plan-rtk".into())).unwrap();
        let pid0 = daemon.process_id().expect("single IPSClient --engine daemon running");

        let snap_waiting = hub.snapshot();
        assert!(
            snap_waiting.streams.iter().all(|s| !s.enabled),
            "starting solvers must NEVER implicitly start STOPPED streams"
        );
        assert!(
            snap_waiting.groups[0]
                .instances
                .iter()
                .all(|i| { i.wait_reason.as_deref().unwrap_or("").contains("STOPPED") }),
            "solvers must report waiting on STOPPED streams"
        );

        // 4. Explicitly start all registered streams -> single TCP socket per unique endpoint in StreamPool!
        let all_stream_ids: Vec<String> = snap_waiting.streams.iter().map(|s| s.id.clone()).collect();
        // 4 unique endpoints total: RTCM3 (shared by PPP-AR, PPP-Float, AND RTK!), WHU_UBX_X20, SSRC00CHC1, EPH2IGS.
        assert_eq!(all_stream_ids.len(), 4, "shared endpoints must deduplicate cleanly in StreamHub");
        let hub_for_start = hub.clone();
        let ids_for_start = all_stream_ids.clone();
        tokio::task::spawn_blocking(move || hub_for_start.batch_toggle_streams(&ids_for_start, true))
            .await
            .unwrap()
            .unwrap();

        // Wait up to 40s for all 3 solvers (2 Hub PPP + 1 standalone RTK) to solve real GNSS epochs with live SSR!
        let deadline = Instant::now() + Duration::from_secs(40);
        loop {
            let hsnap = hub.snapshot();
            let ppp_ar_epochs =
                hsnap.groups[0].instances.iter().find(|i| i.id == inst_ppp_id).map(|i| i.epochs).unwrap_or(0);
            let ppp_flt_epochs = hsnap.groups[0]
                .instances
                .iter()
                .find(|i| i.id == "inst-ppp-float")
                .map(|i| i.epochs)
                .unwrap_or(0);
            let ppp_sol = hsnap.groups[0]
                .instances
                .iter()
                .find(|i| i.id == inst_ppp_id)
                .map(|i| i.solution.clone())
                .unwrap_or_default();
            let ssr_frames = hsnap
                .streams
                .iter()
                .find(|s| s.mountpoint == "SSRC00CHC1")
                .map(|s| s.frames_total)
                .unwrap_or(0);
            let overview = live_hub.overview();
            let rtk_epochs = overview
                .iter()
                .find(|s| s.session_key == rtk_session_key)
                .map(|s| s.received_epochs)
                .unwrap_or(0);

            if ppp_ar_epochs >= 2 && ppp_flt_epochs >= 2 && rtk_epochs >= 2 && ssr_frames > 0 {
                // Allow watcher loop one 250ms tick to synthesize heartbeat from SSR frames.
                tokio::time::sleep(Duration::from_millis(450)).await;
                println!(
                    "All 3 concurrent solvers solved live epochs with SSR! PPP-AR={ppp_ar_epochs} ({ppp_sol}), PPP-Float={ppp_flt_epochs}, RTK={rtk_epochs}, SSR frames={ssr_frames}"
                );
                break;
            }
            if Instant::now() >= deadline {
                let esnap = daemon.snapshot(Duration::ZERO).unwrap_or_default();
                panic!(
                    "Timed out waiting for 3 solvers: PPP-AR={ppp_ar_epochs}, PPP-Float={ppp_flt_epochs}, RTK={rtk_epochs}; streams={:?}; apps={:?}",
                    esnap
                        .streams
                        .iter()
                        .map(|s| (&s.endpoint, &s.state, s.bytes, s.frames, &s.last_error))
                        .collect::<Vec<_>>(),
                    esnap
                        .apps
                        .iter()
                        .map(|a| (&a.id, &a.state, a.epochs_solved, &a.wait_reason, &a.last_error))
                        .collect::<Vec<_>>()
                );
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }

        // Verify incremental deltas & synthesized heartbeat on both Hub and standalone sessions!
        let deltas = live_hub
            .deltas(&[
                crate::realtime::DeltaRequest {
                    session_id: format!("hub-{inst_ppp_id}"),
                    cursor: None,
                    with_logs: true,
                },
                crate::realtime::DeltaRequest {
                    session_id: rtk_session_key.clone(),
                    cursor: None,
                    with_logs: true,
                },
            ])
            .unwrap();
        assert_eq!(deltas.len(), 2);
        assert!(!deltas[0].history.items.is_empty(), "Hub watcher must deliver Log=5 diagnostic rows");
        assert!(
            deltas[0].summary.heartbeat["products"].as_array().is_some_and(|p| !p.is_empty()),
            "PPP heartbeat must synthesize live SSR product metrics"
        );

        // 5. Pause -> Resume -> Reset -> Stop standalone RTK solver & stop PPP-Float solver:
        //    Engine PID must NOT change, shared streams must NOT reconnect, and PPP-AR must keep advancing!
        let before_esnap = daemon.snapshot(Duration::ZERO).unwrap();
        let rove_reconnects_before =
            before_esnap.streams.iter().find(|s| s.endpoint == "8.148.22.229:8003/RTCM3").unwrap().reconnects;
        let ar_epochs_before =
            before_esnap.apps.iter().find(|a| a.id.eq_ignore_ascii_case(&inst_ppp_id)).unwrap().epochs_solved;

        live_hub.pause(Some(&rtk_session_key)).unwrap();
        assert_eq!(
            live_hub.overview().iter().find(|s| s.session_key == rtk_session_key).unwrap().state,
            "paused"
        );
        live_hub.resume(Some(&rtk_session_key)).unwrap();
        assert_eq!(
            live_hub.overview().iter().find(|s| s.session_key == rtk_session_key).unwrap().state,
            "running"
        );
        live_hub.reset(Some(&rtk_session_key)).unwrap();
        live_hub.stop(Some(&rtk_session_key)).unwrap();
        hub.toggle_instance(&gid, "inst-ppp-float", false, false, &live_hub).unwrap();

        tokio::time::sleep(Duration::from_secs(3)).await;
        let after_esnap = daemon.snapshot(Duration::ZERO).unwrap();
        assert_eq!(daemon.process_id(), Some(pid0), "daemon process must never restart");
        let rove_after =
            after_esnap.streams.iter().find(|s| s.endpoint == "8.148.22.229:8003/RTCM3").unwrap();
        assert_eq!(
            rove_after.state, "STREAMING",
            "stopping RTK & PPP-Float must keep shared ROVE stream STREAMING"
        );
        assert_eq!(
            rove_after.reconnects, rove_reconnects_before,
            "shared stream must experience zero reconnects"
        );
        let ar_epochs_after =
            after_esnap.apps.iter().find(|a| a.id.eq_ignore_ascii_case(&inst_ppp_id)).unwrap().epochs_solved;
        assert!(
            ar_epochs_after > ar_epochs_before,
            "sibling PPP-AR solver must continue advancing ({ar_epochs_before} -> {ar_epochs_after})"
        );

        // 6. Explicitly stop WHU_UBX_X20 stream -> only that stream stops while RTCM3 + SSRC00WHU0 stay STREAMING!
        let whu_stm_id =
            hub.snapshot().streams.iter().find(|s| s.mountpoint == "WHU_UBX_X20").unwrap().id.clone();
        hub.stop_stream(&whu_stm_id).unwrap();
        let snap_after_single_stop = hub.snapshot();
        assert!(!snap_after_single_stop.streams.iter().find(|s| s.id == whu_stm_id).unwrap().enabled);
        assert!(
            snap_after_single_stop
                .streams
                .iter()
                .filter(|s| s.id != whu_stm_id)
                .all(|s| { s.enabled && (s.mountpoint != "RTCM3" || s.state == "streaming") }),
            "stopping one stream must never stop any other stream: {:?}",
            snap_after_single_stop
                .streams
                .iter()
                .map(|s| (&s.mountpoint, s.enabled, &s.state, &s.last_error))
                .collect::<Vec<_>>()
        );

        // 7. Audit every file written under `dir` to guarantee zero plaintext NTRIP password leakage!
        fn scan_dir_no_secrets(root: &Path, secrets: &[String], checked: &mut usize) {
            for entry in fs::read_dir(root).unwrap().flatten() {
                let p = entry.path();
                if p.is_dir() {
                    scan_dir_no_secrets(&p, secrets, checked);
                } else if p.file_name().and_then(|n| n.to_str()) != Some("stream-hub.secrets.bin") {
                    if let Ok(bytes) = fs::read(&p) {
                        let text = String::from_utf8_lossy(&bytes);
                        for secret in secrets {
                            assert!(
                                !text.contains(secret),
                                "Plaintext NTRIP password leaked into file: {}",
                                p.display()
                            );
                        }
                        *checked += 1;
                    }
                }
            }
        }
        let mut checked_files = 0usize;
        scan_dir_no_secrets(&dir, &secrets_in_ram, &mut checked_files);
        assert!(checked_files >= 8, "expected runtime files to be audited, checked {checked_files}");
        println!("Audited {checked_files} runtime files: zero plaintext credentials found.");

        hub.shutdown_all(&live_hub);
        live_hub.stop_all();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    #[ignore = "provisions local runtime config from RTIET account notes & engine_longrun.ini and runs live verification"]
    async fn provision_and_verify_engine_longrun_full_config() {
        let ws_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf();
        let ipspos_root = ws_root.parent().unwrap().join("IPSPOS");
        let acct_notes_path = ipspos_root.join("Data/TEST/RTIET/账号记录.txt");
        let longrun_ini_path = ipspos_root.join("build/engine_longrun/engine_longrun.ini");
        let atx_path = ipspos_root.join("Data/TEST/DATA/PRODUCT_CACHE/igs20-0cd58d0d9ee678d5.atx");
        assert!(acct_notes_path.is_file(), "Missing {}", acct_notes_path.display());
        assert!(longrun_ini_path.is_file(), "Missing {}", longrun_ini_path.display());

        // 1. Parse UserID -> Password map from `账号记录.txt` + `engine_longrun.ini` (zero secrets in code).
        let mut user_passwords: HashMap<String, String> = HashMap::new();
        let notes_bytes = fs::read(&acct_notes_path).unwrap();
        let mut pending_user: Option<String> = None;
        for raw_line in notes_bytes.split(|b| *b == b'\n') {
            let line_lossy = String::from_utf8_lossy(raw_line);
            let line = line_lossy.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = line.split_once('=') {
                let key = k.trim().to_ascii_lowercase();
                let val = v.split(';').next().unwrap_or(v).trim().to_string();
                if key.ends_with("userid") && !val.is_empty() {
                    pending_user = Some(val);
                } else if key.ends_with("password") && !val.is_empty() {
                    if let Some(u) = pending_user.take() {
                        user_passwords.insert(u, val);
                    }
                }
            } else if let Some((u, p)) = line.split_once(',') {
                let u = u.trim();
                let p = p.trim();
                if !u.is_empty() && !p.is_empty() && u.is_ascii() && p.is_ascii() {
                    user_passwords.insert(u.to_string(), p.to_string());
                }
            }
        }

        #[derive(Default, Clone)]
        struct IniSection {
            kind: String,
            name: String,
            comment: String,
            kv: HashMap<String, String>,
        }

        let ini_bytes = fs::read(&longrun_ini_path).unwrap();
        let ini_text = String::from_utf8_lossy(&ini_bytes);
        let mut sections: Vec<IniSection> = Vec::new();
        let mut cur: Option<IniSection> = None;
        let mut last_comment = String::new();
        for raw_line in ini_text.lines() {
            let line = raw_line.trim();
            if line.is_empty() {
                last_comment.clear();
                continue;
            }
            if let Some(c) = line.strip_prefix('#') {
                let c_trim = c.trim();
                if !c_trim.starts_with("===") {
                    last_comment = c_trim.to_string();
                }
                continue;
            }
            if line.starts_with('[') && line.ends_with(']') {
                if let Some(prev) = cur.take() {
                    sections.push(prev);
                }
                let inner = line[1..line.len() - 1].trim();
                let mut parts = inner.split_whitespace();
                let kind = parts.next().unwrap_or("").to_ascii_uppercase();
                let name = parts.next().unwrap_or("").to_string();
                cur = Some(IniSection {
                    kind,
                    name,
                    comment: std::mem::take(&mut last_comment),
                    kv: HashMap::new(),
                });
            } else if let Some(sec) = cur.as_mut() {
                if let Some((k, v)) = line.split_once('=') {
                    let key = k.trim().to_ascii_lowercase();
                    let val = v.split(';').next().unwrap_or(v).trim().to_string();
                    sec.kv.insert(key, val);
                }
            }
        }
        if let Some(prev) = cur.take() {
            sections.push(prev);
        }

        for sec in sections.iter().filter(|s| s.kind == "ACCOUNT" || s.kind == "STREAM") {
            if let (Some(u), Some(p)) = (sec.kv.get("userid"), sec.kv.get("password")) {
                if !u.is_empty() && !p.is_empty() {
                    user_passwords.insert(u.clone(), p.clone());
                }
            }
        }

        for required_user in [
            "Kinggai",
            "wkliu",
            "SGGLY",
            "IGS_SSR_SGG",
            "user01",
            "MulaKinggai",
            "KinggaiMula",
            "Mula_Kinggai",
        ] {
            assert!(
                user_passwords.get(required_user).is_some_and(|p| !p.is_empty()),
                "Missing password for account user '{required_user}'"
            );
        }

        // 2. Delete all old StreamHub records across workspace runtime, %LOCALAPPDATA%/FINDU, and deliverables.
        let runtime_root = ws_root.join("runtime");
        let _ = fs::remove_file(runtime_root.join("config/stream-hub.json"));
        let _ = fs::remove_file(runtime_root.join("config/stream-hub.secrets.bin"));
        let _ = fs::remove_dir_all(runtime_root.join("realtime"));
        if let Some(bdir) = default_user_backup_dir() {
            let _ = fs::remove_file(bdir.join("stream-hub.json"));
            let _ = fs::remove_file(bdir.join("stream-hub.secrets.bin"));
        }
        let deliverables_root = ws_root.join("deliverables");
        if let Ok(entries) = fs::read_dir(&deliverables_root) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() && entry.file_name().to_string_lossy().starts_with("FINDU-") {
                    let _ = fs::remove_file(p.join("runtime/config/stream-hub.json"));
                    let _ = fs::remove_file(p.join("runtime/config/stream-hub.secrets.bin"));
                    let _ = fs::remove_dir_all(p.join("runtime/realtime"));
                }
            }
        }

        // 3. Load IGS station metadata from `resources/product-tools/stations.json` + regional fallback table.
        let stations_json_bytes = fs::read(ws_root.join("resources/product-tools/stations.json")).unwrap();
        let stations_json: Value = serde_json::from_slice(&stations_json_bytes).unwrap();
        let mut station_geo: HashMap<String, (f64, f64, String, String)> = HashMap::new();
        if let Some(arr) = stations_json["stations"].as_array() {
            for s in arr {
                let lat = s["lat"].as_f64();
                let lon = s["lon"].as_f64();
                let country = s["country"].as_str().unwrap_or("").to_string();
                let continent = s["continentName"].as_str().unwrap_or("").to_string();
                if let (Some(la), Some(lo)) = (lat, lon) {
                    if let Some(id) = s["id"].as_str() {
                        station_geo
                            .insert(id.to_ascii_uppercase(), (la, lo, country.clone(), continent.clone()));
                    }
                    if let Some(code) = s["code"].as_str() {
                        station_geo.entry(code.to_ascii_uppercase()).or_insert((la, lo, country, continent));
                    }
                }
            }
        }
        let regional_fallbacks: [(&str, f64, f64, &str, &str); 13] = [
            ("RTCM3", 30.528, 114.357, "CHN", "亚洲"),
            ("WHU_UBX_X20", 30.529, 114.358, "CHN", "亚洲"),
            ("WHU_HX10", 30.527, 114.356, "CHN", "亚洲"),
            ("QTRP00NOR", -72.011, 2.535, "NOR", "南极洲"),
            ("PFRR00USA", 65.119, -147.432, "USA", "北美洲"),
            ("KUAH00USA", 21.512, -158.015, "USA", "大洋洲"),
            ("JAB200AUS", -12.659, 132.894, "AUS", "大洋洲"),
            ("TKSC00JPN", 30.375, 130.961, "JPN", "亚洲"),
            ("CHNN00JPN", 27.096, 142.195, "JPN", "亚洲"),
            ("4RMA00AUS", -26.583, 148.779, "AUS", "大洋洲"),
            ("WAIM00NZL", -44.656, 170.920, "NZL", "大洋洲"),
            ("HOKI00NZL", -42.713, 170.984, "NZL", "大洋洲"),
            ("3WKB00AUS", -36.252, 142.396, "AUS", "大洋洲"),
        ];
        let lookup_geo = |mount: &str| -> Option<(f64, f64, String, String)> {
            let up = mount.to_ascii_uppercase();
            if let Some(found) = station_geo.get(&up) {
                return Some(found.clone());
            }
            if up.len() >= 9 {
                if let Some(found) = station_geo.get(&up[..9]) {
                    return Some(found.clone());
                }
            }
            if up.len() >= 4 {
                if let Some(found) = station_geo.get(&up[..4]) {
                    return Some(found.clone());
                }
            }
            regional_fallbacks
                .iter()
                .find(|(m, ..)| m.eq_ignore_ascii_case(mount))
                .map(|(_, la, lo, c, cont)| (*la, *lo, (*c).into(), (*cont).into()))
        };

        // 4. Create fresh StreamHub (with user backup sync to %LOCALAPPDATA%/FINDU/config) & LiveHub.
        let engine_dir = ws_root.join("resources/engine");
        let daemon = Arc::new(EngineDaemon::new(engine_dir.clone(), runtime_root.join("realtime")));
        let library = Arc::new(crate::library::Library::new(&runtime_root));
        let live_hub = LiveHub::new(engine_dir.clone(), runtime_root.join("realtime"))
            .with_library(library)
            .with_daemon(daemon.clone());
        let hub =
            StreamHub::new_with_user_sync(runtime_root.clone(), engine_dir, true).with_daemon(daemon.clone());

        // 5. Upsert all 8 accounts into the persistent DPAPI-backed Account Pool.
        let account_specs = [
            (
                "acc-igs-kinggai",
                "武大 IGS · 个人账号 (Kinggai)",
                "ntrip.gnsslab.cn",
                2101u16,
                "武大 IGS 免费服务",
                "Kinggai",
                10u32,
            ),
            (
                "acc-igs-wkliu",
                "武大 IGS · 刘老师账号 (wkliu)",
                "ntrip.gnsslab.cn",
                2101,
                "武大 IGS 免费服务",
                "wkliu",
                10,
            ),
            (
                "acc-igs-sggly",
                "武大 IGS · 刘颖账号 (SGGLY)",
                "ntrip.gnsslab.cn",
                2101,
                "武大 IGS 免费服务",
                "SGGLY",
                10,
            ),
            (
                "acc-chc",
                "华测商业 SSR 服务 (IGS_SSR_SGG)",
                "139.9.162.148",
                2102,
                "华测商业 SSR",
                "IGS_SSR_SGG",
                10,
            ),
            (
                "acc-lab",
                "课题组自建流 · 全端口通配 (user01)",
                "8.148.22.229",
                0,
                "课题组自建测站流",
                "user01",
                20,
            ),
            (
                "acc-mirai-1",
                "MIRAI 全球流 #1 (MulaKinggai)",
                "ntrip.go.gnss.go.jp",
                2101,
                "MIRAI 全球实时网",
                "MulaKinggai",
                100,
            ),
            (
                "acc-mirai-2",
                "MIRAI 全球流 #2 (KinggaiMula)",
                "ntrip.go.gnss.go.jp",
                2101,
                "MIRAI 全球实时网",
                "KinggaiMula",
                100,
            ),
            (
                "acc-mirai-3",
                "MIRAI 全球流 #3 (Mula_Kinggai)",
                "ntrip.go.gnss.go.jp",
                2101,
                "MIRAI 全球实时网",
                "Mula_Kinggai",
                100,
            ),
        ];
        for (id, label, host, port, tag, user, max_s) in account_specs {
            hub.upsert_account(NtripAccountInput {
                id: Some(id.into()),
                label: label.into(),
                caster_host: host.into(),
                caster_port: port,
                pool_tag: Some(tag.into()),
                user: user.into(),
                password: Some(user_passwords[user].clone()),
                max_streams: max_s,
                enabled: true,
            })
            .unwrap();
        }

        // 6. Upsert all 265 streams from `engine_longrun.ini`.
        let parse_comment_geo = |comment: &str| -> Option<(f64, f64, String, String)> {
            let mut lat = None;
            let mut lon = None;
            let mut country = String::new();
            for tok in comment.split_whitespace() {
                if let Some(v) = tok.strip_prefix("lat=") {
                    lat = v.parse::<f64>().ok();
                } else if let Some(v) = tok.strip_prefix("lon=") {
                    lon = v.parse::<f64>().ok();
                } else if tok.starts_with('(') && tok.ends_with(')') && tok.len() == 5 {
                    country = tok[1..4].to_ascii_uppercase();
                }
            }
            let (la, lo) = lat.zip(lon)?;
            Some((la, lo, country, infer_continent(la, lo).to_string()))
        };

        let mut ini_stream_to_hub_id: HashMap<String, String> = HashMap::new();
        for sec in sections.iter().filter(|s| s.kind == "STREAM") {
            let ep = sec.kv.get("endpoint").expect("STREAM missing Endpoint");
            let (host, port, mount) = split_canonical_endpoint(ep).expect("valid endpoint");
            let dt = sec.kv.get("datatype").cloned().unwrap_or_else(|| "OBS|EPH".into());
            let raw_fmt = sec.kv.get("format").map(String::as_str).unwrap_or("RTCM3").to_ascii_uppercase();
            let req_mode = sec.kv.get("requestmode").cloned();
            let ini_acct = sec.kv.get("account").map(String::as_str).unwrap_or("");
            let ini_user = sec.kv.get("userid").map(String::as_str).unwrap_or("");

            // Bind explicit account for `igs_kinggai`, `chc`, and `lab` (`user01`);
            // use automatic 3-account pool balancing (`acc-mirai-1/2/3`, 300 capacity) for MIRAI!
            let account_id = if ini_acct == "igs_kinggai" || ini_user == "Kinggai" {
                Some("acc-igs-kinggai".to_string())
            } else if ini_acct == "chc" || ini_user == "IGS_SSR_SGG" {
                Some("acc-chc".to_string())
            } else if ini_acct == "lab" || ini_user == "user01" {
                Some("acc-lab".to_string())
            } else {
                None
            };
            let anon = account_id.is_none() && !host.eq_ignore_ascii_case("ntrip.go.gnss.go.jp");

            let dt_up = dt.to_ascii_uppercase();
            let kind = if dt_up.contains("OBS") {
                "OBS"
            } else if dt_up.contains("TROP") || dt_up.contains("ION") {
                "ATMO"
            } else if dt_up.contains("ORB") || dt_up.contains("CLK") {
                "SSR"
            } else if dt_up.contains("OSB") {
                "BIAS"
            } else {
                "EPH"
            };
            let (format, prod_type) = match raw_fmt.as_str() {
                "HAS" => ("AUTO", "HAS"),
                "B2B" => ("AUTO", "B2B"),
                _ => ("AUTO", "SSR"),
            };

            let station_code = if let Some(rest) = sec.name.strip_prefix("OBS_LAB_") {
                format!("LAB_{rest}")
            } else {
                mount.clone()
            };
            let geo = if kind == "OBS" {
                parse_comment_geo(&sec.comment).or_else(|| lookup_geo(&mount))
            } else {
                None
            };
            let hub_sid = format!("stm-{}", sec.name.to_ascii_lowercase().replace('_', "-"));

            let display_name = match sec.name.as_str() {
                "PROD_CHC_SSR" => "华测全球 SSR (SSRC00CHC1)".to_string(),
                "PROD_PLANET_ATMO" => "PLANET 多区域大气 PPP-RTK (4073)".to_string(),
                "PROD_IGS_WHU_SSR" => "武大实时轨钟 (SSRC00WHU0)".to_string(),
                "PROD_IGS_WHU_OSB" => "武大实时相位/码偏差 (OSBC00WHU1)".to_string(),
                "PROD_IGS_CNE_SSR" => "CNES 全球 SSR (SSRC00CNE1)".to_string(),
                "OBS_LAB_ALLOY" => "自建站 · 测绘学院楼顶 Alloy (RTCM3)".to_string(),
                "OBS_LAB_UBX_X20" => "自建站 · UBX-X20 (OBS + Galileo HAS)".to_string(),
                "OBS_LAB_HX10" => "自建站 · 和芯 HX10 (OBS + 北斗 B2b)".to_string(),
                _ => format!("{station_code} ({host})"),
            };
            let details = if !sec.comment.is_empty() {
                sec.comment.clone()
            } else {
                format!("engine_longrun [STREAM {}]", sec.name)
            };

            let saved_id = hub
                .upsert_stream(HubStreamInput {
                    id: Some(hub_sid),
                    name: display_name,
                    kind: kind.into(),
                    roles: Vec::new(),
                    caster_host: host,
                    caster_port: port,
                    mountpoint: mount,
                    account_id,
                    anonymous: Some(anon),
                    nmea: Some(false),
                    details: Some(details),
                    format: Some(format.into()),
                    data_type: dt,
                    product_type: Some(prod_type.into()),
                    request_mode: req_mode,
                    station_code: Some(station_code),
                    country: geo.as_ref().map(|g| g.2.clone()),
                    continent: geo.as_ref().map(|g| g.3.clone()),
                    latitude: geo.as_ref().map(|g| g.0),
                    longitude: geo.as_ref().map(|g| g.1),
                    record_raw: None,
                    enabled: false,
                })
                .unwrap();
            ini_stream_to_hub_id.insert(sec.name.clone(), saved_id);
        }
        assert_eq!(ini_stream_to_hub_id.len(), 265, "Expected all 265 streams from engine_longrun.ini");

        // 7. Organize all 303 `[APP ...]` sections into 16 clean Solver Groups matching `engine_longrun.ini`.
        let atx_str = atx_path.is_file().then(|| options::engine_path(&atx_path).unwrap());
        let build_profile = |mode: &str| HubSolverProfile {
            mode: mode.into(),
            ar_mode: Some(if mode == "PPP" { "0".into() } else { "2".into() }),
            motion: "kinematic".into(),
            obs_quality: "DEFAULT".into(),
            dynamics: "DEFAULT".into(),
            domain: "DEFAULT".into(),
            environment: "DEFAULT".into(),
            systems: "G,E,C,J".into(),
            elev_mask_deg: 10.0,
            sample_interval_sec: 1.0,
            ssr_code_osb: false,
            base_opt_path: None,
            atx_file_path: atx_str.clone(),
        };

        struct GroupDef {
            key_prefix: &'static str,
            id: &'static str,
            name: &'static str,
            color: &'static str,
            mode: &'static str,
            prod_key: Option<&'static str>,
            atmo_key: Option<&'static str>,
            instances: Vec<HubInstanceInput>,
        }

        let mut group_defs = vec![
            GroupDef {
                key_prefix: "01_LAB_PPP_CHC",
                id: "group-1",
                name: "G01 · 课题组自建站 PPP-AR (3)",
                color: "#45d6b0",
                mode: "PPP-AR",
                prod_key: Some("PROD_CHC_SSR"),
                atmo_key: None,
                instances: Vec::new(),
            },
            GroupDef {
                key_prefix: "02_IGS_PPP",
                id: "g02-igs-ppp",
                name: "G02 · 武大 IGS 全球基准网 (7)",
                color: "#659fff",
                mode: "PPP-AR",
                prod_key: Some("PROD_CHC_SSR"),
                atmo_key: None,
                instances: Vec::new(),
            },
            GroupDef {
                key_prefix: "03_MIRAI_PPP/EU_PPPRTK",
                id: "g03a-mirai-eu",
                name: "G03A · MIRAI 欧洲 PPP-RTK (9)",
                color: "#f2b95b",
                mode: "PPP-RTK",
                prod_key: Some("PROD_CHC_SSR"),
                atmo_key: Some("PROD_PLANET_ATMO"),
                instances: Vec::new(),
            },
            GroupDef {
                key_prefix: "03_MIRAI_PPP/POLAR",
                id: "g03b-mirai-polar",
                name: "G03B · MIRAI 南北极区网 (14)",
                color: "#9185ff",
                mode: "PPP-AR",
                prod_key: Some("PROD_CHC_SSR"),
                atmo_key: None,
                instances: Vec::new(),
            },
            GroupDef {
                key_prefix: "03_MIRAI_PPP/TROPICAL",
                id: "g03c-mirai-tropical",
                name: "G03C · MIRAI 低纬热带网 (24)",
                color: "#f07e6e",
                mode: "PPP-AR",
                prod_key: Some("PROD_CHC_SSR"),
                atmo_key: None,
                instances: Vec::new(),
            },
            GroupDef {
                key_prefix: "03_MIRAI_PPP/EASTASIA",
                id: "g03d-mirai-eastasia",
                name: "G03D · MIRAI 东亚监测网 (17)",
                color: "#58d8af",
                mode: "PPP-AR",
                prod_key: Some("PROD_CHC_SSR"),
                atmo_key: None,
                instances: Vec::new(),
            },
            GroupDef {
                key_prefix: "03_MIRAI_PPP/HIGHLAND",
                id: "g03e-mirai-highland",
                name: "G03E · MIRAI 高原监测网 (7)",
                color: "#e3a857",
                mode: "PPP-AR",
                prod_key: Some("PROD_CHC_SSR"),
                atmo_key: None,
                instances: Vec::new(),
            },
            GroupDef {
                key_prefix: "03_MIRAI_PPP/AMERICAS",
                id: "g03f-mirai-americas",
                name: "G03F · MIRAI 美洲监测网 (7)",
                color: "#6ec3f0",
                mode: "PPP-AR",
                prod_key: Some("PROD_CHC_SSR"),
                atmo_key: None,
                instances: Vec::new(),
            },
            GroupDef {
                key_prefix: "03_MIRAI_PPP/OCEANIA_TROP",
                id: "g03g-mirai-oceania-trop",
                name: "G03G · MIRAI 大洋洲低纬网 (32)",
                color: "#4dd0e1",
                mode: "PPP-AR",
                prod_key: Some("PROD_CHC_SSR"),
                atmo_key: None,
                instances: Vec::new(),
            },
            GroupDef {
                key_prefix: "03_MIRAI_PPP/OCEANIA_MID",
                id: "g03h-mirai-oceania-mid",
                name: "G03H · MIRAI 大洋洲中纬密集网 (140)",
                color: "#c988f5",
                mode: "PPP-AR",
                prod_key: Some("PROD_CHC_SSR"),
                atmo_key: None,
                instances: Vec::new(),
            },
            GroupDef {
                key_prefix: "04_MULTI_SSR/B2B_ASIAPAC",
                id: "g04a-b2b",
                name: "G04A · 北斗 B2b 亚太对比 (10)",
                color: "#ff9f5a",
                mode: "PPP",
                prod_key: Some("OBS_LAB_HX10"),
                atmo_key: None,
                instances: Vec::new(),
            },
            GroupDef {
                key_prefix: "04_MULTI_SSR/HAS_GLOBAL",
                id: "g04b-has",
                name: "G04B · Galileo HAS 全球对比 (10)",
                color: "#56ccf2",
                mode: "PPP",
                prod_key: Some("OBS_LAB_UBX_X20"),
                atmo_key: None,
                instances: Vec::new(),
            },
            GroupDef {
                key_prefix: "04_MULTI_SSR/IGS_WHU_CNE",
                id: "g04c-whu-cne",
                name: "G04C · WHU/CNES 产品互比 (4)",
                color: "#f48fb1",
                mode: "PPP-AR",
                prod_key: Some("PROD_IGS_WHU_SSR"),
                atmo_key: None,
                instances: Vec::new(),
            },
            GroupDef {
                key_prefix: "05_RTK/01_SHORT_0_10KM",
                id: "g05a-rtk-short",
                name: "G05A · 短基线 RTK 0–10km (9)",
                color: "#81c784",
                mode: "RTK",
                prod_key: None,
                atmo_key: None,
                instances: Vec::new(),
            },
            GroupDef {
                key_prefix: "05_RTK/02_MEDIUM_10_30KM",
                id: "g05b-rtk-medium",
                name: "G05B · 中基线 RTK 10–30km (6)",
                color: "#aed581",
                mode: "RTK",
                prod_key: None,
                atmo_key: None,
                instances: Vec::new(),
            },
            GroupDef {
                key_prefix: "05_RTK/03_MIDLONG_30_50KM",
                id: "g05c-rtk-midlong",
                name: "G05C · 中长基线 RTK 30–50km (4)",
                color: "#ffd54f",
                mode: "RTK",
                prod_key: None,
                atmo_key: None,
                instances: Vec::new(),
            },
        ];

        let stream_geo_map: HashMap<String, (Option<f64>, Option<f64>, String, String)> = {
            let snap0 = hub.snapshot();
            snap0
                .streams
                .into_iter()
                .map(|s| (s.id, (s.latitude, s.longitude, s.country, s.continent)))
                .collect()
        };

        let parse_xyz = |txt: &str| -> Option<[f64; 3]> {
            let nums: Vec<f64> = txt
                .split(|c: char| c == ',' || c.is_whitespace())
                .filter(|s| !s.is_empty())
                .filter_map(|s| s.parse::<f64>().ok())
                .collect();
            (nums.len() == 3).then(|| [nums[0], nums[1], nums[2]])
        };

        let mut total_apps = 0usize;
        for sec in sections.iter().filter(|s| s.kind == "APP") {
            let app_id = &sec.name;
            let station = sec.kv.get("station").cloned().unwrap_or_else(|| app_id.clone());
            let opt_tpl = sec.kv.get("optfile").map(String::as_str).unwrap_or("");
            let out_dir_norm = sec.kv.get("outputdir").map(|s| s.replace('\\', "/")).unwrap_or_default();
            let rove_key = sec.kv.get("rovestream").expect("APP missing RoveStream");
            let base_key = sec.kv.get("basestream").map(String::as_str);
            let prod_key = sec.kv.get("productstream").map(String::as_str);
            let bias_key = sec.kv.get("biasstream").map(String::as_str);
            let atmo_key = sec.kv.get("atmostream").map(String::as_str);
            let base_xyz = sec.kv.get("gnss_basexyz").and_then(|v| parse_xyz(v));

            let obs_sid = ini_stream_to_hub_id[rove_key].clone();
            let base_sid = base_key.map(|k| ini_stream_to_hub_id[k].clone());
            let prod_sid = prod_key.map(|k| ini_stream_to_hub_id[k].clone());
            let bias_sid = bias_key.map(|k| ini_stream_to_hub_id[k].clone());
            let atmo_sid = atmo_key.map(|k| ini_stream_to_hub_id[k].clone());

            let app_mode = if opt_tpl.contains("rtk_kinema") || base_sid.is_some() {
                "RTK"
            } else if opt_tpl.contains("ppprtk") || atmo_sid.is_some() {
                "PPP-RTK"
            } else if opt_tpl.contains("b2b") || opt_tpl.contains("has") {
                "PPP"
            } else {
                "PPP-AR"
            };

            let label = if let Some(raw_lbl) = sec.kv.get("label").filter(|s| !s.is_empty()) {
                raw_lbl.clone()
            } else if let Some(rest) = sec.comment.strip_prefix("Baseline =") {
                let km = rest.split('(').next().unwrap_or(rest).trim();
                format!("{app_id} · 基线 {km}")
            } else {
                format!("{station} · {app_mode}")
            };

            let gdef = group_defs
                .iter_mut()
                .find(|g| out_dir_norm.contains(g.key_prefix))
                .unwrap_or_else(|| panic!("Unmatched OutputDir '{out_dir_norm}' for APP {app_id}"));

            let default_prod_sid = gdef.prod_key.map(|k| ini_stream_to_hub_id[k].clone());
            let default_atmo_sid = gdef.atmo_key.map(|k| ini_stream_to_hub_id[k].clone());
            let geo = stream_geo_map.get(&obs_sid);

            gdef.instances.push(HubInstanceInput {
                id: Some(format!("inst-{}", app_id.to_ascii_lowercase().replace('_', "-"))),
                station,
                label,
                obs_stream_id: obs_sid,
                base_obs_stream_id: base_sid,
                product_stream_id: if prod_sid == default_prod_sid { None } else { prod_sid },
                bias_stream_id: bias_sid,
                atmo_stream_id: if atmo_sid == default_atmo_sid { None } else { atmo_sid },
                profile_override: (app_mode != gdef.mode).then(|| build_profile(app_mode)),
                reference_xyz: None,
                base_xyz,
                latitude: geo.and_then(|g| g.0),
                longitude: geo.and_then(|g| g.1),
                country: geo.map(|g| g.2.clone()),
                continent: geo.map(|g| g.3.clone()),
                storage_level_override: None,
                enabled: true,
            });
            total_apps += 1;
        }
        assert_eq!(total_apps, 303, "Expected all 303 solver instances from engine_longrun.ini");

        for gdef in group_defs {
            let default_prod = gdef.prod_key.map(|k| ini_stream_to_hub_id[k].clone());
            let default_atmo = gdef.atmo_key.map(|k| ini_stream_to_hub_id[k].clone());
            hub.upsert_group(HubGroupInput {
                id: Some(gdef.id.into()),
                name: gdef.name.into(),
                color: gdef.color.into(),
                default_product_stream_id: default_prod,
                default_bias_stream_id: None,
                default_atmo_stream_id: default_atmo,
                default_eph_stream_id: None,
                default_base_obs_stream_id: None,
                default_profile: build_profile(gdef.mode),
                storage_level: 1,
                retention_days: 3,
                worker_threads: 16,
                instances: gdef.instances,
            })
            .unwrap();
        }

        // 8. Live E2E test run: start all 265 streams + all 16 groups (303 solvers) via FINDU StreamHub!
        let all_stream_ids: Vec<String> = hub.snapshot().streams.iter().map(|s| s.id.clone()).collect();
        assert_eq!(all_stream_ids.len(), 265);
        hub.batch_toggle_streams(&all_stream_ids, true).unwrap();
        let started_groups = hub.start_all_groups(&live_hub).unwrap();
        assert_eq!(started_groups, 16);

        let focus_samples = vec![
            "inst-ppp-chc-lab-alloy".to_string(),
            "inst-ppprtk-igs-wtzr00deu0".to_string(),
            "inst-rtk-s-lab-ubx-lab-alloy".to_string(),
            "inst-ppp-b2b-lab-alloy".to_string().replace("ppp-b2b-lab-alloy", "ppp-whu-lab-alloy"),
        ];
        // Pick 6 valid instance IDs across diverse modes (PPP-AR, PPP-RTK, RTK, B2b, HAS, WHU).
        let snap_inst_ids: Vec<String> = hub
            .snapshot()
            .groups
            .iter()
            .filter_map(|g| g.instances.first().map(|i| i.id.clone()))
            .take(6)
            .collect();
        let _ = focus_samples;
        hub.focus_instances(HubFocus::Selection(snap_inst_ids.clone()), &live_hub).unwrap();

        let start = Instant::now();
        let mut max_online_streams = 0usize;
        let mut max_eph_sats = 0i32;
        let mut max_solved_apps = 0usize;
        let mut max_fixed_apps = 0usize;
        while start.elapsed() < Duration::from_secs(45) {
            tokio::time::sleep(Duration::from_secs(5)).await;
            let esnap = daemon.snapshot(Duration::ZERO).unwrap();
            let hsnap = hub.snapshot();
            max_online_streams = max_online_streams.max(hsnap.totals.online_streams);
            max_eph_sats = max_eph_sats.max(esnap.eph_bank_sats);
            let solved_apps = esnap.apps.iter().filter(|a| a.epochs_solved > 0).count();
            let fixed_apps =
                esnap.apps.iter().filter(|a| a.epochs_solved > 0 && matches!(a.sol_type, 7 | 8)).count();
            max_solved_apps = max_solved_apps.max(solved_apps);
            max_fixed_apps = max_fixed_apps.max(fixed_apps);

            println!(
                "[+{:2}s] pid={:?} streams={}/{} bps={:.0} eph_sats={} solved_apps={}/303 fixed={} float={}",
                start.elapsed().as_secs(),
                daemon.process_id(),
                hsnap.totals.online_streams,
                hsnap.totals.total_streams,
                hsnap.totals.total_bps,
                esnap.eph_bank_sats,
                solved_apps,
                hsnap.totals.fixed_instances,
                hsnap.totals.float_instances,
            );
            if solved_apps >= 100 && max_online_streams >= 150 && start.elapsed() >= Duration::from_secs(30) {
                break;
            }
        }

        let final_esnap = daemon.snapshot(Duration::ZERO).unwrap();
        let solved_summary: Vec<_> = final_esnap
            .apps
            .iter()
            .filter(|a| a.epochs_solved > 0)
            .step_by(20)
            .map(|a| (a.id.clone(), a.mode_name.clone(), a.epochs_solved, a.sol_type, a.used_sats))
            .collect();
        let rtk_solved: Vec<_> = final_esnap
            .apps
            .iter()
            .filter(|a| a.pmode >= 6 && a.epochs_solved > 0)
            .map(|a| (a.id.clone(), a.epochs_solved, a.sol_type, a.fixed_sats, a.ratio))
            .collect();
        let non_streaming_count = final_esnap.streams.iter().filter(|s| s.state != "STREAMING").count();
        println!("Sample solved apps: {solved_summary:?}");
        println!("RTK solved apps ({}): {rtk_solved:?}", rtk_solved.len());
        println!("Non-streaming endpoints count: {non_streaming_count}/265");

        assert!(
            max_online_streams >= 100,
            "Expected >=100 live NTRIP streams online, got {max_online_streams}"
        );
        assert!(max_eph_sats >= 25, "Expected GlobalEphBank >=25 sats, got {max_eph_sats}");
        assert!(
            max_solved_apps >= 50,
            "Expected >=50 multi-group apps solving epochs, got {max_solved_apps}"
        );

        // Verify focused LiveHub deltas work smoothly under 303-app load.
        let delta_reqs: Vec<_> = snap_inst_ids
            .iter()
            .map(|id| crate::realtime::DeltaRequest {
                session_id: format!("hub-{id}"),
                cursor: None,
                with_logs: false,
            })
            .collect();
        let deltas = live_hub.deltas(&delta_reqs).unwrap();
        let non_empty_deltas = deltas.iter().filter(|d| !d.history.items.is_empty()).count();
        println!("Focused LiveHub deltas with epochs: {non_empty_deltas}/{}", deltas.len());
        assert!(non_empty_deltas >= 1, "Expected focused LiveHub sessions to receive real epochs");

        // 9. Shut down daemon cleanly, then persist clean standby state:
        //    - All 8 accounts enabled with DPAPI secrets
        //    - All 265 streams `enabled = false` (idle until user clicks Start)
        //    - All 16 groups / 303 instances `enabled = true` (ready for 1-click launch!)
        hub.shutdown_all(&live_hub);
        live_hub.stop_all();
        {
            let mut inner = hub.inner.lock().unwrap();
            inner.focused_ids.clear();
            inner.browse_id = None;
            for stm in &mut inner.config.streams {
                stm.enabled = false;
            }
            for grp in &mut inner.config.groups {
                for inst in &mut grp.instances {
                    inst.enabled = true;
                }
            }
            hub.save_config_locked(&inner);
            hub.save_secrets_locked(&inner);
        }
        // Clean temporary verification run artifacts while preserving `runtime/config/stream-hub.*`.
        let _ = fs::remove_dir_all(runtime_root.join("realtime"));

        // 10. Audit `runtime/config` and `%LOCALAPPDATA%/FINDU/config` to guarantee zero plaintext secrets!
        let all_secrets: Vec<String> = user_passwords.values().cloned().collect();
        let mut check_paths = vec![runtime_root.join("config/stream-hub.json")];
        if let Some(bdir) = default_user_backup_dir() {
            check_paths.push(bdir.join("stream-hub.json"));
            assert!(bdir.join("stream-hub.secrets.bin").is_file(), "User backup DPAPI secrets must exist");
        }
        assert!(
            runtime_root.join("config/stream-hub.secrets.bin").is_file(),
            "Runtime DPAPI secrets must exist"
        );
        for p in check_paths {
            let txt = fs::read_to_string(&p).unwrap();
            for sec in &all_secrets {
                assert!(!txt.contains(sec), "Plaintext password leaked into {}", p.display());
            }
            let parsed: PersistedHubConfig = serde_json::from_str(&txt).unwrap();
            assert_eq!(parsed.accounts.len(), 8);
            assert_eq!(parsed.streams.len(), 265);
            assert_eq!(parsed.groups.len(), 16);
            assert_eq!(parsed.groups.iter().map(|g| g.instances.len()).sum::<usize>(), 303);
        }
        println!(
            "Provisioned & verified: 8 accounts (DPAPI), 265 streams, 16 groups / 303 instances (max_online={max_online_streams}, max_solved={max_solved_apps}, max_fixed={max_fixed_apps})."
        );
    }

    #[test]
    fn stream_hot_record_archive_gzip_and_multiday_sol_merge_work() {
        let dir = std::env::temp_dir().join(format!("findu-storage-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let hub = StreamHub::new(dir.clone(), dir.clone());

        let sid = hub
            .upsert_stream(HubStreamInput {
                name: "SSRC00CHC1".into(),
                kind: "SSR".into(),
                caster_host: "139.9.162.148".into(),
                caster_port: 9902,
                mountpoint: "SSRC00CHC1".into(),
                data_type: "ORB|CLK|CODE_OSB|PHASE_OSB".into(),
                enabled: false,
                ..Default::default()
            })
            .unwrap();
        hub.toggle_stream_record(&sid, true).unwrap();
        assert!(hub.snapshot().streams.iter().find(|s| s.id == sid).unwrap().record_raw);
        assert_eq!(hub.batch_toggle_stream_record(&[sid.clone()], false).unwrap(), 1);
        assert!(!hub.snapshot().streams.iter().find(|s| s.id == sid).unwrap().record_raw);

        // Seed past-day flat raw file + multiple past-day dated raw files + today's active raw file in `engine/raw`.
        let raw_dir = hub.daemon.raw_record_dir();
        let today = Utc::now().format("%Y-%m-%d").to_string();
        let today_compact = Utc::now().format("%Y%m%d").to_string();
        fs::create_dir_all(raw_dir.join(&today).join("OBS")).unwrap();
        fs::create_dir_all(raw_dir.join("2025-01-03").join("OBS")).unwrap();
        let legacy_past = raw_dir.join("139_9_162_148_9902_SSRC00CHC1_20250102.rtcm3");
        let active_today = raw_dir.join(&today).join("OBS").join(format!("WUH2_{today_compact}.rtcm3"));
        fs::write(&legacy_past, vec![0xD3u8; 8192]).unwrap();
        fs::write(&active_today, vec![0xD3u8; 1024]).unwrap();
        for idx in 0..5 {
            let p = raw_dir.join("2025-01-03").join("OBS").join(format!("STA{idx}_20250103.rtcm3"));
            fs::write(&p, vec![0xD3u8.wrapping_add(idx as u8); 4096]).unwrap();
        }

        let maint = hub.maintain_storage(true, false, Some(7), Some(30)).unwrap();
        assert_eq!(maint.moved_legacy_files, 1);
        assert_eq!(maint.compressed_files, 6);
        assert!(maint.saved_bytes > 20_000);
        assert!(raw_dir
            .join("2025-01-02")
            .join("RAW")
            .join("139_9_162_148_9902_SSRC00CHC1_20250102.rtcm3.gz")
            .is_file());
        for idx in 0..5 {
            assert!(raw_dir
                .join("2025-01-03")
                .join("OBS")
                .join(format!("STA{idx}_20250103.rtcm3.gz"))
                .is_file());
        }
        // Active today file must remain uncompressed.
        assert!(active_today.is_file());

        // Multi-day SOL.log chronological merge keeps single header and combines epochs.
        let inst_dir = hub.hub_root.join("g1").join("instances").join("i1");
        fs::create_dir_all(&inst_dir).unwrap();
        let day1 = inst_dir.join("SOL_20261130.log");
        let day2 = inst_dir.join("SOL_20261201.log");
        fs::write(&day1, "# Header1\n2026-11-30 23:59:59 1.0 2.0 3.0\n").unwrap();
        fs::write(&day2, "# Header2\n2026-12-01 00:00:00 1.1 2.1 3.1\n").unwrap();
        let merged = hub
            .prepare_history_logs(
                vec![day2.to_string_lossy().into(), day1.to_string_lossy().into()],
                true,
                Some("WUH2".into()),
            )
            .unwrap();
        assert_eq!(merged.len(), 1);
        let merged_txt = fs::read_to_string(&merged[0]).unwrap();
        let lines: Vec<&str> = merged_txt.lines().collect();
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0], "# Header1");
        assert!(lines[1].starts_with("2026-11-30"));
        assert!(lines[2].starts_with("2026-12-01"));

        // Rotated `_prev_` log must sort before the active same-day log and deduplicate overlapping epochs.
        let rot_dir = hub.hub_root.join("g1").join("instances").join("i2");
        fs::create_dir_all(&rot_dir).unwrap();
        let prev_log = rot_dir.join("SOL_20261203_prev_120000.log");
        let cur_log = rot_dir.join("SOL_20261203.log");
        let hdr = "# Program: IPSPOS Log=5\n#Week TOW UTC X Y Z Q\n# END OF HEADER\n";
        fs::write(
            &prev_log,
            format!(
                "{hdr}2438 100 20261203000140.00 6378137 0 0 7\n2438 101 20261203000141.00 6378137 0 0 7\n"
            ),
        )
        .unwrap();
        fs::write(
            &cur_log,
            format!(
                "{hdr}2438 101 20261203000141.00 6378137 0 0 7\n2438 102 20261203000142.00 6378137 0 0 7\n"
            ),
        )
        .unwrap();
        let live_merged =
            hub.prepare_live_history_log(rot_dir.to_string_lossy().into(), Some("ALIC".into())).unwrap();
        assert_eq!(live_merged.len(), 1);
        let live_txt = fs::read_to_string(&live_merged[0]).unwrap();
        let data_lines: Vec<&str> = live_txt.lines().filter(|l| !l.starts_with('#')).collect();
        assert_eq!(data_lines.len(), 3);
        assert!(data_lines[0].starts_with("2438 100 "));
        assert!(data_lines[1].starts_with("2438 101 "));
        assert!(data_lines[2].starts_with("2438 102 "));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn multi_role_streams_and_closed_global_solution_totals() {
        let dir = std::env::temp_dir().join(format!("findu-hub-roles-totals-{}", uuid::Uuid::new_v4()));
        let hub = StreamHub::new(dir.clone(), dir.join("no-engine"));

        // 1. PLANET stream tagged as BIAS + ATMO keeps both roles and union mask.
        let planet_id = hub
            .upsert_stream(HubStreamInput {
                name: "PLANET".into(),
                kind: "ATMO".into(),
                roles: vec!["BIAS".into(), "ATMO".into()],
                caster_host: "caster.example.com".into(),
                caster_port: 2101,
                mountpoint: "PLANET".into(),
                anonymous: Some(true),
                data_type: String::new(),
                enabled: false,
                ..Default::default()
            })
            .unwrap();

        // 2. UBX hybrid stream tagged as OBS + SSR stays on AUTO format (`None`).
        let ubx_id = hub
            .upsert_stream(HubStreamInput {
                name: "WHU_UBX".into(),
                kind: "OBS".into(),
                roles: vec!["OBS".into(), "SSR".into()],
                caster_host: "8.148.22.229".into(),
                caster_port: 1002,
                mountpoint: "WHU_UBX_X20".into(),
                anonymous: Some(true),
                product_type: Some("HAS".into()),
                data_type: String::new(),
                enabled: false,
                ..Default::default()
            })
            .unwrap();

        {
            let inner = hub.inner.lock().unwrap();
            let planet = inner.config.streams.iter().find(|s| s.id == planet_id).unwrap();
            assert_eq!(planet.roles, vec!["BIAS", "ATMO"]);
            assert!(planet.data_type.contains("CODE_OSB"));
            assert!(planet.data_type.contains("TROP"));
            let ubx = inner.config.streams.iter().find(|s| s.id == ubx_id).unwrap();
            assert_eq!(ubx.roles, vec!["OBS", "SSR"]);
            assert_eq!(engine_format_for_stream(ubx), None);
        }

        // 3. Global status totals strictly close: fixed + float + warn + error == running_instances,
        //    and a disconnected station carrying a stale FLOAT q is counted as error, never float.
        let now = Utc::now().timestamp();
        {
            let mut inner = hub.inner.lock().unwrap();
            inner.config.groups = vec![StoredGroup {
                id: "g-status".into(),
                name: "StatusGroup".into(),
                color: "#45d6b0".into(),
                default_product_stream_id: None,
                default_bias_stream_id: Some(planet_id.clone()),
                default_atmo_stream_id: Some(planet_id.clone()),
                default_eph_stream_id: None,
                default_base_obs_stream_id: None,
                default_profile: HubSolverProfile::default(),
                storage_level: 0,
                retention_days: 3,
                worker_threads: 1,
                instances: [
                    ("i-fix", 7, now, true, false),
                    ("i-code", 4, now, true, false),
                    ("i-float", 5, now, true, false),
                    ("i-none", 0, now, true, false),
                    ("i-spp", 1, now, true, false),
                    ("i-start", 0, 0, false, false),
                    ("i-drop", 5, now - 60, true, true),
                ]
                .into_iter()
                .map(|(id, _, _, _, _)| StoredInstance {
                    id: id.into(),
                    station: id.into(),
                    label: id.into(),
                    obs_stream_id: ubx_id.clone(),
                    base_obs_stream_id: None,
                    product_stream_id: None,
                    bias_stream_id: None,
                    atmo_stream_id: None,
                    profile_override: None,
                    reference_xyz: None,
                    base_xyz: None,
                    latitude: None,
                    longitude: None,
                    country: String::new(),
                    continent: String::new(),
                    storage_level_override: None,
                    enabled: true,
                })
                .collect(),
            }];
            let srt = inner.stream_rt.entry(ubx_id.clone()).or_default();
            srt.state = "streaming".into();
            let grt = inner.group_rt.entry("g-status".into()).or_default();
            grt.state = "running".into();
            for (id, q, last_solved, has_ep, err) in [
                ("i-fix", 7, now, true, false),
                ("i-code", 4, now, true, false),
                ("i-float", 5, now, true, false),
                ("i-none", 0, now, true, false),
                ("i-spp", 1, now, true, false),
                ("i-start", 0, 0, false, false),
                ("i-drop", 5, now - 60, true, true),
            ] {
                grt.instance_summaries.insert(
                    id.into(),
                    InstanceLiveSummary {
                        active: true,
                        q,
                        epochs: if has_ep { 10 } else { 0 },
                        last_solved_unix: last_solved,
                        error: err.then(|| "stream dropped".into()),
                        ..Default::default()
                    },
                );
            }
        }

        let snap = hub.snapshot();
        assert_eq!(snap.totals.running_instances, 7);
        assert_eq!(snap.totals.fixed_instances, 1);
        assert_eq!(snap.totals.float_instances, 2); // CODE (4) + FLOAT (5), NOT stale i-drop
        assert_eq!(snap.totals.warn_instances, 3); // NONE + SPP + starting
        assert_eq!(snap.totals.none_instances, 1);
        assert_eq!(snap.totals.spp_instances, 1);
        assert_eq!(snap.totals.starting_instances, 1);
        assert_eq!(snap.totals.error_instances, 1); // i-drop
        assert_eq!(
            snap.totals.fixed_instances
                + snap.totals.float_instances
                + snap.totals.warn_instances
                + snap.totals.error_instances,
            snap.totals.running_instances
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bulk_helpers_match_effective_masks_skip_unchanged_apps_and_guard_reentry() {
        let dir = std::env::temp_dir().join(format!("findu-bulk-test-{}", uuid::Uuid::new_v4()));
        let hub = StreamHub::new(dir.clone(), dir.join("missing_engine"));
        let live_hub = LiveHub::new(dir.join("missing_engine"), dir.join("rt"));

        let obs_id = hub
            .upsert_stream(HubStreamInput {
                id: None,
                name: "OBS1".into(),
                kind: "OBS".into(),
                roles: vec!["OBS".into()],
                caster_host: "127.0.0.1".into(),
                caster_port: 2101,
                mountpoint: "OBS1".into(),
                account_id: None,
                anonymous: Some(true),
                nmea: Some(false),
                details: None,
                format: Some("AUTO".into()),
                data_type: "OBS".into(),
                product_type: None,
                request_mode: None,
                station_code: Some("OBS1".into()),
                country: None,
                continent: None,
                latitude: None,
                longitude: None,
                record_raw: Some(false),
                enabled: false,
            })
            .unwrap();
        let prod_id = hub
            .upsert_stream(HubStreamInput {
                id: None,
                name: "SSR1".into(),
                kind: "SSR".into(),
                roles: vec!["SSR".into()],
                caster_host: "127.0.0.1".into(),
                caster_port: 2102,
                mountpoint: "SSR1".into(),
                account_id: None,
                anonymous: Some(true),
                nmea: Some(false),
                details: None,
                format: Some("AUTO".into()),
                data_type: "SSR".into(),
                product_type: Some("SSR".into()),
                request_mode: None,
                station_code: Some("SSR1".into()),
                country: None,
                continent: None,
                latitude: None,
                longitude: None,
                record_raw: Some(false),
                enabled: false,
            })
            .unwrap();

        let _gid = hub
            .upsert_group_inner(
                HubGroupInput {
                    id: Some("g-bulk".into()),
                    name: "BulkGroup".into(),
                    color: "#659fff".into(),
                    default_product_stream_id: Some(prod_id.clone()),
                    default_bias_stream_id: None,
                    default_atmo_stream_id: None,
                    default_eph_stream_id: Some(prod_id.clone()),
                    default_base_obs_stream_id: None,
                    default_profile: HubSolverProfile::default(),
                    storage_level: 2,
                    retention_days: 3,
                    worker_threads: 4,
                    instances: vec![HubInstanceInput {
                        id: Some("i-1".into()),
                        station: "OBS1".into(),
                        label: "OBS1".into(),
                        obs_stream_id: obs_id.clone(),
                        base_obs_stream_id: None,
                        product_stream_id: None,
                        bias_stream_id: None,
                        atmo_stream_id: None,
                        reference_xyz: None,
                        base_xyz: None,
                        profile_override: None,
                        storage_level_override: None,
                        enabled: true,
                        country: None,
                        continent: None,
                        latitude: None,
                        longitude: None,
                    }],
                },
                true,
            )
            .unwrap();

        // O(G + S) batch mask precomputation must exactly match single-stream mask calculation.
        {
            let inner = hub.inner.lock().unwrap();
            let all_masks = StreamHub::compute_all_effective_stream_masks_locked(&inner);
            for s in &inner.config.streams {
                assert_eq!(
                    all_masks.get(&s.id).map(String::as_str),
                    Some(StreamHub::effective_stream_mask_locked(&inner, s).as_str())
                );
            }
        }

        // Incremental app matcher skips unchanged RUNNING apps, and re-triggers on opt/endpoint change.
        let spec = EngineAppUpsert {
            id: "i-1".into(),
            station: "OBS1".into(),
            label: "OBS1".into(),
            opt_file: Some(dir.join("instance.opt")),
            output_dir: dir.join("out"),
            rove: Some("127.0.0.1:2101/OBS1".into()),
            base: None,
            product: Some("127.0.0.1:2102/SSR1".into()),
            bias: None,
            atmo: None,
            storage_level: Some(2),
            focused: Some(false),
            autostart: true,
            overrides: Vec::new(),
        };
        let mut ex = EngineAppMetrics {
            id: "i-1".into(),
            state: "RUNNING".into(),
            output_dir: options::engine_path(&dir.join("out")).unwrap(),
            rove_stream: "127.0.0.1:2101/OBS1".into(),
            product_stream: "127.0.0.1:2102/SSR1".into(),
            ..Default::default()
        };
        assert!(StreamHub::app_already_matches(&ex, &spec, false));
        assert!(!StreamHub::app_already_matches(&ex, &spec, true));
        ex.state = "STOPPED".into();
        assert!(!StreamHub::app_already_matches(&ex, &spec, false));

        // Re-entry guard blocks a second concurrent bulk launch while active.
        {
            let mut bl = hub.bulk_launch.lock().unwrap();
            bl.active = true;
            bl.job_id = 7;
            bl.label = "测试批次".into();
        }
        let blocked = hub.launch_bulk(
            HubBulkLaunchRequest {
                label: "重复点击".into(),
                mode: "streams_only".into(),
                group_id: None,
                instance_ids: vec![],
                stream_ids: vec![obs_id.clone()],
            },
            live_hub.clone(),
        );
        assert!(!blocked.accepted);
        assert!(blocked.already_running);
        assert_eq!(blocked.job_id, 7);

        // Once inactive, streams_only launch succeeds without engine binary and publishes completion banner.
        {
            let mut bl = hub.bulk_launch.lock().unwrap();
            bl.active = false;
        }
        let started = hub.launch_bulk(
            HubBulkLaunchRequest {
                label: "开启流".into(),
                mode: "streams_only".into(),
                group_id: None,
                instance_ids: vec![],
                stream_ids: vec![obs_id, prod_id],
            },
            live_hub,
        );
        assert!(started.accepted);
        for _ in 0..50 {
            if !hub.bulk_launch.lock().unwrap().active {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let view = hub.snapshot().bulk_launch.expect("bulk_launch banner visible after completion");
        assert!(!view.active);
        assert_eq!(view.phase, "done");
        assert_eq!(view.streams_done, 2);
        hub.dismiss_bulk_launch();
        assert!(hub.snapshot().bulk_launch.is_none());

        let _ = fs::remove_dir_all(&dir);
    }
}
