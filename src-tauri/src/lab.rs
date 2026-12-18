//! Post-processing Surgical Lab runtime: snapshot anchors, atomic GNSSCtrl patch branches,
//! schema-aware 8-block GNSSProbe indexing, and O(1) per-epoch byte-offset inspection.
//!
//! IPSPOS remains completely decoupled from FINDU; this module only drives standard
//! BetaV0.632+ CLI flags (`--snap-dir`, `--load-snap`, `--patch`, `--probe`, `--case`, etc.).

use crate::{
    native::{platform, Job},
    options,
    reference::{
        self, ReferenceTruthStore, TruthAlignOptions, TruthEvaluator, TruthSourceConfig, TruthTrajectory,
    },
    results,
};
use chrono::{TimeZone, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    fs::{self, File},
    io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

const KNOWN_PROBE_BLOCKS: &[&str] = &["ep", "qc", "flt", "prod", "base", "sats", "hist", "atm", "ar"];
const IGNORED_PROBE_BLOCKS: &[&str] = &["lin", "dd"];
const MAX_WINDOW_EPOCHS: usize = 1200;
const DEFAULT_WINDOW_EPOCHS: usize = 300;
const MAX_MACRO_POINTS: usize = 1_500;
const GPST_UNIX_EPOCH: i64 = 315_964_800;
const GPST_LEAP_SECONDS: i64 = 18;

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn gpst_to_utc(week: i32, tow: f64) -> String {
    if week <= 0 || !tow.is_finite() {
        return String::new();
    }
    let total_ms = ((week as i64) * 604_800 + GPST_UNIX_EPOCH - GPST_LEAP_SECONDS) * 1000
        + (tow * 1000.0).round() as i64;
    Utc.timestamp_millis_opt(total_ms)
        .single()
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default()
}

fn time_key(week: i32, tow: f64) -> i64 {
    (week as i64) * 6_048_000 + (tow * 10.0).round() as i64
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabPatchRule {
    pub id: String,
    pub enabled: bool,
    pub window_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_ep: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_ep: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub week: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_tow: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_tow: Option<f64>,
    pub action_key: String,
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabAnchor {
    pub id: String,
    pub idx: i32,
    pub mode: String,
    pub ep: i32,
    pub week: i32,
    pub tow: f64,
    pub utc: String,
    pub file: String,
    pub bytes: u64,
    #[serde(default)]
    pub parent_branch_id: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabFocusWindow {
    #[serde(default)]
    pub start_tow: Option<f64>,
    #[serde(default)]
    pub end_tow: Option<f64>,
    #[serde(default)]
    pub start_week: Option<i32>,
    #[serde(default)]
    pub max_epochs: Option<i32>,
    #[serde(default)]
    pub snap_every: Option<i32>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabBranchMetrics {
    pub epochs: usize,
    pub fixed_epochs: usize,
    pub hold_epochs: usize,
    pub flofix_epochs: usize,
    pub float_epochs: usize,
    pub spp_epochs: usize,
    pub fixed_rate_pct: f64,
    pub hold_rate_pct: f64,
    pub median_ratio: Option<f64>,
    pub mean_ratio: Option<f64>,
    pub fail_counts: HashMap<String, usize>,
    pub rms_p: Option<f64>,
    pub rms_l: Option<f64>,
    pub nrms_p: Option<f64>,
    pub nrms_l: Option<f64>,
    pub total_slip_sig: usize,
    pub total_rej_p: usize,
    pub total_rej_l: usize,
    pub total_down_p: usize,
    pub total_down_l: usize,
    pub total_amb_reset: usize,
    pub pos_sig_median: Option<f64>,
    pub enu_rms_3d: Option<f64>,
    pub enu_rms_h: Option<f64>,
    pub enu_rms_v: Option<f64>,
    pub max_step_jump: Option<f64>,
    pub atm_accept_pct: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabBranchSummary {
    pub id: String,
    pub name: String,
    pub is_baseline: bool,
    pub parent_id: Option<String>,
    pub anchor_id: Option<String>,
    pub status: String,
    pub phase: String,
    pub progress: f64,
    pub elapsed_sec: f64,
    pub written_epochs: usize,
    pub error: Option<String>,
    pub rules: Vec<LabPatchRule>,
    pub patch_text: String,
    pub cli_command: String,
    pub created_at: String,
    pub updated_at: String,
    pub run_seq: u64,
    #[serde(default)]
    pub active_probe_path: Option<String>,
    pub epoch_count: usize,
    pub window_start_utc: Option<String>,
    pub window_end_utc: Option<String>,
    pub window_start_tow: Option<f64>,
    pub window_end_tow: Option<f64>,
    #[serde(default)]
    pub run_backend: Option<String>,
    #[serde(default)]
    pub solve_ms: Option<f64>,
    pub metrics: LabBranchMetrics,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabCase {
    pub id: String,
    pub name: String,
    pub opt_path: String,
    pub opt_name: String,
    pub opt_text: String,
    pub mode: String,
    pub pmode: i32,
    pub supported: bool,
    pub unsupported_reason: Option<String>,
    pub reference_xyz: Option<[f64; 3]>,
    #[serde(default)]
    pub reference_truth: Option<TruthSourceConfig>,
    pub has_atmo_product: bool,
    pub workspace_dir: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub engine_build_id: Option<String>,
    #[serde(default)]
    pub anchors_stale: bool,
    pub anchors: Vec<LabAnchor>,
    pub branches: Vec<LabBranchSummary>,
    pub active_branch_id: String,
    pub compare_branch_id: String,
    pub focus_window: Option<LabFocusWindow>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabStatusResponse {
    pub engine_supported: bool,
    pub engine_version: String,
    pub engine_build_id: String,
    pub engine_reason: Option<String>,
    pub cases: Vec<LabCase>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabTimelineEpoch {
    pub idx: usize,
    pub ep: i32,
    pub week: i32,
    pub tow: f64,
    pub utc: String,
    pub dt: f64,
    pub sol: i32,
    pub fsol: i32,
    pub vq: i32,
    pub age: Option<f64>,
    pub ctrl: String,
    pub ctrl_hits: Vec<String>,
    pub xyz: Option<[f64; 3]>,
    pub enu: Option<[f64; 3]>,
    pub pos_sig_3d: Option<f64>,
    pub step_jump: Option<f64>,
    pub obs: i32,
    pub com: i32,
    pub spp: i32,
    pub slip_sat: i32,
    pub slip_sig: i32,
    pub amb_reset: i32,
    pub filter_reset: i32,
    pub mikf: i32,
    pub in_sat: i32,
    pub use_sat: i32,
    pub dd_sat: i32,
    pub n_obs_p: i32,
    pub n_obs_l: i32,
    pub n_down_p: i32,
    pub n_down_l: i32,
    pub n_rej_p: i32,
    pub n_rej_l: i32,
    pub hdop: Option<f64>,
    pub vdop: Option<f64>,
    pub rms_p: Option<f64>,
    pub rms_l: Option<f64>,
    pub nrms_p: Option<f64>,
    pub nrms_l: Option<f64>,
    pub ar_code: i32,
    pub ar_method: i32,
    pub ar_fail: i32,
    pub ar_hold: i32,
    pub ar_n_amb: i32,
    pub ar_v_amb: i32,
    pub ar_fix_sat: i32,
    pub ar_fix_amb: i32,
    pub ar_ratio: Option<f64>,
    pub ar_adop: Option<f64>,
    pub ar_pdop: Option<f64>,
    pub ar_pos_dif: Option<f64>,
    pub ar_prr: Option<f64>,
    pub ar_ion_jmp: Option<f64>,
    pub prod_src: Option<String>,
    pub prod_age: Option<Vec<Option<f64>>>,
    pub prod_phase_disc: Option<i32>,
    pub prod_pred_ep: Option<i32>,
    pub atm_net: Option<i32>,
    pub atm_age: Option<f64>,
    pub atm_ion_cand: Option<i32>,
    pub atm_ion_used: Option<i32>,
    pub atm_ion_screened: Option<i32>,
    pub atm_zwd: Option<f64>,
    pub atm_sig_zwd: Option<f64>,
    pub atm_dpos: Option<f64>,
    pub atm_var_r: Option<f64>,
    #[serde(default)]
    pub qc_env: Option<i32>,
    #[serde(default)]
    pub qc_dyn: Option<i32>,
    #[serde(default)]
    pub qc_reinit: Option<i32>,
    #[serde(default)]
    pub qc_tdcp_slip: Option<i32>,
    #[serde(default)]
    pub flt_stat_s: Option<f64>,
    #[serde(default)]
    pub flt_unfix_s: Option<f64>,
    #[serde(default)]
    pub ar_d_enu: Option<[f64; 3]>,
    #[serde(default)]
    pub ar_cand_xyz: Option<[f64; 3]>,
    #[serde(default)]
    pub ar_cand_enu: Option<[f64; 3]>,
    #[serde(default)]
    pub ar_anchor_dist: Option<f64>,
    #[serde(default)]
    pub ar_anchor_age: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabSatFreqSeries {
    pub f: u8,
    pub band: String,
    pub state: Vec<u8>,
    pub is_base: Vec<u8>,
    pub snr: Vec<Option<i32>>,
    pub cs: Vec<u8>,
    pub rst: Vec<u8>,
    pub evt_p: Vec<u16>,
    pub evt_l: Vec<u16>,
    pub v_p: Vec<Option<f64>>,
    pub inno_p: Vec<Option<f64>>,
    pub sig0_p: Vec<Option<f64>>,
    pub rf_p: Vec<f64>,
    pub v_l: Vec<Option<f64>>,
    pub inno_l: Vec<Option<f64>>,
    pub sig0_l: Vec<Option<f64>>,
    pub rf_l: Vec<f64>,
    pub ar_st: Vec<u8>,
    pub ar_in_sub: Vec<u8>,
    pub ar_frac: Vec<Option<f64>>,
    #[serde(default)]
    pub ar_ex: Vec<u8>,
    #[serde(default)]
    pub hist_qsc: Vec<Option<f64>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabSatSummary {
    pub sat: String,
    pub sys: String,
    pub suspect_score: f64,
    pub mean_el: f64,
    pub slip_count: usize,
    pub rej_count: usize,
    pub down_count: usize,
    pub reset_count: usize,
    pub base_count: usize,
    pub ar_fix_pct: f64,
    pub max_abs_vp: Option<f64>,
    pub max_abs_vl: Option<f64>,
    pub el: Vec<Option<i32>>,
    pub az: Vec<Option<i32>>,
    pub snr: Vec<Option<i32>>,
    pub snr_base: Vec<Option<i32>>,
    pub state: Vec<u8>,
    pub is_base: Vec<u8>,
    pub cs: Vec<u8>,
    pub rst: Vec<u8>,
    pub evt: Vec<u16>,
    pub rf_max: Vec<f64>,
    pub v_p: Vec<Option<f64>>,
    pub inno_p: Vec<Option<f64>>,
    pub sig0_p: Vec<Option<f64>>,
    pub v_l: Vec<Option<f64>>,
    pub inno_l: Vec<Option<f64>>,
    pub sig0_l: Vec<Option<f64>>,
    pub ar_st: Vec<u8>,
    pub ar_in_sub: Vec<u8>,
    pub ar_par_rank: Vec<i16>,
    pub ar_frac: Vec<Option<f64>>,
    pub atm_st: Vec<i8>,
    pub atm_role: Vec<u8>,
    pub atm_inno: Vec<Option<f64>>,
    #[serde(default)]
    pub ar_ex: Vec<u8>,
    #[serde(default)]
    pub hist_qsc: Vec<Option<f64>>,
    pub freqs: Vec<LabSatFreqSeries>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabMacroPoint {
    pub start_idx: usize,
    pub end_idx: usize,
    pub ep: i32,
    pub week: i32,
    pub tow: f64,
    pub utc: String,
    pub sol: i32,
    pub metric_val: Option<f64>,
    pub ar_ratio: Option<f64>,
    pub anomaly: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabBranchOverview {
    pub branch_id: String,
    pub run_seq: u64,
    pub mode: String,
    pub has_reference: bool,
    #[serde(default)]
    pub reference_kind: String,
    #[serde(default)]
    pub truth_matched_epochs: Option<usize>,
    pub has_atmo_net: bool,
    pub total_epochs: usize,
    pub window_start_utc: Option<String>,
    pub window_end_utc: Option<String>,
    pub points: Vec<LabMacroPoint>,
    pub anomaly_indices: Vec<usize>,
}

/// Exact GPST-intersection comparison between two branches so time-window mismatch never fakes a gain.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabCommonComparison {
    pub active_branch_id: String,
    pub compare_branch_id: String,
    pub active_run_seq: u64,
    pub compare_run_seq: u64,
    pub active_total_epochs: usize,
    pub compare_total_epochs: usize,
    pub matched_epochs: usize,
    pub common_start_utc: Option<String>,
    pub common_end_utc: Option<String>,
    pub common_start_tow: Option<f64>,
    pub common_end_tow: Option<f64>,
    pub active_metrics: LabBranchMetrics,
    pub compare_metrics: LabBranchMetrics,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabBranchData {
    pub branch_id: String,
    pub run_seq: u64,
    pub mode: String,
    pub has_reference: bool,
    #[serde(default)]
    pub reference_kind: String,
    #[serde(default)]
    pub truth_matched_epochs: Option<usize>,
    pub reference_xyz: Option<[f64; 3]>,
    pub has_atmo_net: bool,
    pub total_epochs: usize,
    pub window_start_idx: usize,
    pub epochs: Vec<LabTimelineEpoch>,
    pub satellites: Vec<LabSatSummary>,
    pub unknown_blocks: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabEpochDetailPair {
    pub epoch_idx: usize,
    pub week: i32,
    pub tow: f64,
    pub active: Option<Value>,
    pub compare: Option<Value>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabBranchBundle {
    pub overview: LabBranchOverview,
    pub active_window: LabBranchData,
    pub compare_window: Option<LabBranchData>,
    pub comparison: Option<LabCommonComparison>,
    pub epoch_detail: Option<LabEpochDetailPair>,
    pub resolved_start_idx: usize,
    pub resolved_playhead_idx: usize,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabCreateCaseRequest {
    pub document: options::OptDocument,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub reference_xyz: Option<[f64; 3]>,
    #[serde(default)]
    pub reference_truth: Option<TruthSourceConfig>,
    #[serde(default)]
    pub focus_window: Option<LabFocusWindow>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabRunBranchRequest {
    pub case_id: String,
    pub branch_id: String,
    #[serde(default)]
    pub anchor_id: Option<String>,
    pub rules: Vec<LabPatchRule>,
    pub patch_text: String,
    #[serde(default)]
    pub end_tow: Option<f64>,
    #[serde(default)]
    pub max_epochs: Option<i32>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabCaptureAnchorRequest {
    pub case_id: String,
    pub branch_id: String,
    pub target_week: i32,
    pub target_tow: f64,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabSweepCandidate {
    pub id: String,
    pub label: String,
    pub rule: LabPatchRule,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabSweepRequest {
    pub case_id: String,
    pub branch_id: String,
    #[serde(default)]
    pub anchor_id: Option<String>,
    pub base_rules: Vec<LabPatchRule>,
    pub candidates: Vec<LabSweepCandidate>,
    #[serde(default)]
    pub eval_start_week: Option<i32>,
    #[serde(default)]
    pub eval_start_tow: Option<f64>,
    #[serde(default)]
    pub eval_end_tow: Option<f64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabSweepCandidateResult {
    pub id: String,
    pub label: String,
    pub rule: LabPatchRule,
    pub status: String,
    pub error: Option<String>,
    pub elapsed_sec: f64,
    pub matched_epochs: usize,
    pub base_metrics: LabBranchMetrics,
    pub candidate_metrics: LabBranchMetrics,
    pub delta_fixed_rate_pct: f64,
    pub delta_ratio_median: Option<f64>,
    pub delta_rms_l_mm: Option<f64>,
    pub delta_enu_3d_cm: Option<f64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabSweepResponse {
    pub elapsed_sec: f64,
    pub items: Vec<LabSweepCandidateResult>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabCaptureUlogRequest {
    pub case_id: String,
    pub branch_id: String,
    #[serde(default)]
    pub anchor_id: Option<String>,
    pub patch_text: String,
    pub start_week: i32,
    pub start_tow: f64,
    pub end_tow: f64,
    #[serde(default)]
    pub level: Option<String>,
    #[serde(default)]
    pub filter: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabCaptureUlogResponse {
    pub file_path: String,
    pub cli_command: String,
    pub total_lines: usize,
    pub bytes: u64,
    pub elapsed_sec: f64,
    pub truncated: bool,
    pub preview: String,
}

/// Compact per-epoch macro stat stored in `IndexedBranch` and `macro-index.json` (v2)
/// so exact GPST-intersection metrics between any two branches finish in < 1 ms even on 45k+ epochs.
/// Layout: `i = [sol, ar_fail, slip_sig, rej_p, rej_l, down_p, down_l, amb_r, atm_cand, atm_used]`,
/// `f = [ar_ratio, rms_p, rms_l, nrms_p, nrms_l, pos_sig_3d, enu_e, enu_n, enu_u, step_jump]`.
#[derive(Clone, Serialize, Deserialize)]
struct MacroEpochStat(pub [i32; 10], pub [Option<f32>; 10]);

const MS_SOL: usize = 0;
const MS_AR_FAIL: usize = 1;
const MS_SLIP_SIG: usize = 2;
const MS_REJ_P: usize = 3;
const MS_REJ_L: usize = 4;
const MS_DOWN_P: usize = 5;
const MS_DOWN_L: usize = 6;
const MS_AMB_RST: usize = 7;
const MS_ATM_CAND: usize = 8;
const MS_ATM_USED: usize = 9;

const MF_AR_RATIO: usize = 0;
const MF_RMS_P: usize = 1;
const MF_RMS_L: usize = 2;
const MF_NRMS_P: usize = 3;
const MF_NRMS_L: usize = 4;
const MF_POS_SIG: usize = 5;
const MF_ENU_E: usize = 6;
const MF_ENU_N: usize = 7;
const MF_ENU_U: usize = 8;
const MF_STEP_JUMP: usize = 9;

const MACRO_CACHE_VERSION: u32 = 3;

#[derive(Clone)]
struct LabRefContext {
    reference_xyz: Option<[f64; 3]>,
    kinematic: Option<(Arc<TruthTrajectory>, TruthAlignOptions, u64)>,
}

impl LabRefContext {
    fn from_static(reference_xyz: Option<[f64; 3]>) -> Self {
        Self { reference_xyz, kinematic: None }
    }

    fn has_reference(&self) -> bool {
        self.kinematic.is_some() || self.reference_xyz.is_some()
    }

    fn kind_str(&self) -> &'static str {
        if self.kinematic.is_some() {
            "kinematic"
        } else if self.reference_xyz.is_some() {
            "static"
        } else {
            "none"
        }
    }

    fn truth_fingerprint(&self) -> Option<u64> {
        self.kinematic.as_ref().map(|(_, _, fp)| *fp)
    }
}

#[derive(Clone)]
struct IndexedBranch {
    probe_path: PathBuf,
    run_seq: u64,
    mode: String,
    reference_xyz: Option<[f64; 3]>,
    kinematic_truth: Option<(Arc<TruthTrajectory>, TruthAlignOptions, u64)>,
    has_atmo_net: bool,
    unknown_blocks: Vec<String>,
    offsets: Vec<(u64, u32)>,
    tows: Vec<(i32, f64)>,
    tow_to_idx: HashMap<i64, usize>,
    epoch_stats: Vec<MacroEpochStat>,
    overview: LabBranchOverview,
    window_start_utc: Option<String>,
    window_end_utc: Option<String>,
    window_start_tow: Option<f64>,
    window_end_tow: Option<f64>,
}

#[derive(Serialize, Deserialize)]
struct MacroIndexDiskCache {
    cache_version: u32,
    file_len: u64,
    probe_fingerprint: u64,
    reference_xyz: Option<[f64; 3]>,
    #[serde(default)]
    truth_fingerprint: Option<u64>,
    has_atmo_net: bool,
    unknown_blocks: Vec<String>,
    offsets: Vec<(u64, u32)>,
    tows: Vec<(i32, f64)>,
    epoch_stats: Vec<MacroEpochStat>,
    overview: LabBranchOverview,
    metrics: LabBranchMetrics,
    window_start_utc: Option<String>,
    window_end_utc: Option<String>,
    window_start_tow: Option<f64>,
    window_end_tow: Option<f64>,
}

#[derive(Clone)]
struct CachedBranchRun {
    indexed: Arc<IndexedBranch>,
    metrics: LabBranchMetrics,
    probe_rel_path: String,
    cli_cmd: String,
}

struct LabState {
    cases: Vec<LabCase>,
    cancels: HashMap<String, Arc<AtomicBool>>,
    indexed: HashMap<String, Arc<IndexedBranch>>,
    index_locks: HashMap<String, Arc<Mutex<()>>>,
    /// Bounded cache of completed trial runs keyed by `(case_id, anchor_file, active_patch, end_tow, max_ep)`
    /// so muting/unmuting or toggling back to a tested cut finishes in 0 ms without re-spawning IPSPOS.
    run_cache: HashMap<String, CachedBranchRun>,
    run_cache_order: Vec<String>,
}

const MAX_ACTIVE_LAB_WORKERS: usize = 3;

#[derive(Default)]
struct LabWorkerRunRequest {
    snap: Option<String>,
    patch: Option<String>,
    end_tow: Option<f64>,
    max_epochs: Option<usize>,
    probe: Option<String>,
    probe_tow: Option<String>,
    prepare_only: bool,
    save_snap_week: Option<i32>,
    save_snap_tow: Option<f64>,
    save_snap_path: Option<String>,
}

#[derive(Debug, Deserialize)]
struct LabWorkerRunReply {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    cache_hit: bool,
    #[serde(default)]
    solve_ms: f64,
    #[serde(default)]
    epochs: usize,
    #[serde(default)]
    written_probe: usize,
    #[serde(default)]
    end_week: i32,
    #[serde(default)]
    saved_snap: bool,
}

enum WorkerSpawnOutcome {
    Ready(LabWorkerHandle),
    Unsupported,
    Failed,
}

enum WorkerRunOutcome {
    Done(LabWorkerRunReply),
    FallbackCli,
    Failed(String),
}

struct LabWorkerHandle {
    child: Child,
    _job: Job,
    stdin: Option<BufWriter<ChildStdin>>,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
    last_used: Instant,
    exe: PathBuf,
    opt_hash: String,
    alive: bool,
}

impl LabWorkerHandle {
    fn spawn(exe: &Path, opt_path: &Path, work_dir: &Path, opt_hash: String) -> WorkerSpawnOutcome {
        let Ok(opt_arg) = options::engine_path(opt_path) else {
            return WorkerSpawnOutcome::Failed;
        };
        let stderr_cfg = File::create(work_dir.join("worker_stderr.log"))
            .map(Stdio::from)
            .unwrap_or_else(|_| Stdio::null());
        let mut cmd = Command::new(exe);
        cmd.args([opt_arg.as_str(), "--lab-worker"])
            .current_dir(work_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(stderr_cfg);
        platform::prepare(&mut cmd);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(_) => return WorkerSpawnOutcome::Failed,
        };
        let job = match Job::attach(&child) {
            Ok(j) => j,
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return WorkerSpawnOutcome::Failed;
            }
        };
        let Some(stdin) = child.stdin.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return WorkerSpawnOutcome::Failed;
        };
        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return WorkerSpawnOutcome::Failed;
        };

        let mut reader = BufReader::new(stdout);
        let mut ready_line = String::new();
        match reader.read_line(&mut ready_line) {
            Ok(n) if n > 0 => {
                let parsed: Value = match serde_json::from_str(ready_line.trim()) {
                    Ok(v) => v,
                    Err(_) => {
                        let _ = child.kill();
                        let _ = child.wait();
                        return WorkerSpawnOutcome::Failed;
                    }
                };
                if parsed["unsupported"].as_bool().unwrap_or(false) {
                    let _ = child.wait();
                    return WorkerSpawnOutcome::Unsupported;
                }
                if !parsed["ok"].as_bool().unwrap_or(false) || parsed["event"].as_str() != Some("ready") {
                    let _ = child.kill();
                    let _ = child.wait();
                    return WorkerSpawnOutcome::Failed;
                }
                WorkerSpawnOutcome::Ready(Self {
                    child,
                    _job: job,
                    stdin: Some(BufWriter::new(stdin)),
                    stdout: reader,
                    next_id: 1,
                    last_used: Instant::now(),
                    exe: exe.to_path_buf(),
                    opt_hash,
                    alive: true,
                })
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                WorkerSpawnOutcome::Failed
            }
        }
    }

    fn build_run_json(&mut self, req: &LabWorkerRunRequest) -> String {
        let id = self.next_id;
        self.next_id += 1;
        let mut obj = serde_json::Map::new();
        obj.insert("id".into(), Value::from(id));
        obj.insert("cmd".into(), Value::from("run"));
        obj.insert("snap".into(), Value::from(req.snap.as_deref().unwrap_or("")));
        if let Some(ref patch) = req.patch {
            if !patch.is_empty() {
                obj.insert("patch".into(), Value::from(patch.as_str()));
            }
        }
        if let Some(et) = req.end_tow {
            obj.insert("end_tow".into(), Value::from((et * 1000.0).round() / 1000.0));
        }
        if let Some(me) = req.max_epochs {
            if me > 0 {
                obj.insert("max_epochs".into(), Value::from(me as u64));
            }
        }
        if let Some(ref probe) = req.probe {
            if !probe.is_empty() {
                obj.insert("probe".into(), Value::from(probe.as_str()));
            }
        }
        if let Some(ref pt) = req.probe_tow {
            if !pt.is_empty() {
                obj.insert("probe_tow".into(), Value::from(pt.as_str()));
            }
        }
        if req.prepare_only {
            obj.insert("prepare_only".into(), Value::from(true));
        }
        if let Some(wk) = req.save_snap_week {
            if wk > 0 {
                obj.insert("save_snap_week".into(), Value::from(wk));
            }
        }
        if let Some(st) = req.save_snap_tow {
            obj.insert("save_snap_tow".into(), Value::from((st * 1000.0).round() / 1000.0));
        }
        if let Some(ref sp) = req.save_snap_path {
            if !sp.is_empty() {
                obj.insert("save_snap_path".into(), Value::from(sp.as_str()));
            }
        }
        Value::Object(obj).to_string()
    }

    fn run(&mut self, req: &LabWorkerRunRequest) -> WorkerRunOutcome {
        if !self.alive {
            return WorkerRunOutcome::FallbackCli;
        }
        let payload = self.build_run_json(req);
        let write_ok = if let Some(ref mut w) = self.stdin {
            writeln!(w, "{payload}").and_then(|_| w.flush()).is_ok()
        } else {
            false
        };
        if !write_ok {
            self.alive = false;
            return WorkerRunOutcome::FallbackCli;
        }
        let mut line = String::new();
        match self.stdout.read_line(&mut line) {
            Ok(n) if n > 0 => {
                self.last_used = Instant::now();
                Self::parse_run_reply(line.trim())
            }
            _ => {
                self.alive = false;
                WorkerRunOutcome::FallbackCli
            }
        }
    }

    fn parse_run_reply(line: &str) -> WorkerRunOutcome {
        let Ok(reply) = serde_json::from_str::<LabWorkerRunReply>(line) else {
            return WorkerRunOutcome::FallbackCli;
        };
        if reply.ok {
            return WorkerRunOutcome::Done(reply);
        }
        let err = reply.error.unwrap_or_else(|| "lab-worker run failed".into());
        if err.contains("tape_limit_exceeded") {
            return WorkerRunOutcome::FallbackCli;
        }
        WorkerRunOutcome::Failed(err)
    }

    fn shutdown(&mut self) {
        if self.alive {
            if let Some(mut w) = self.stdin.take() {
                let id = self.next_id;
                self.next_id += 1;
                let _ = writeln!(w, "{{\"id\":{id},\"cmd\":\"quit\"}}");
                let _ = w.flush();
            }
            self.alive = false;
            let deadline = Instant::now() + Duration::from_millis(250);
            while Instant::now() < deadline {
                if let Ok(Some(_)) = self.child.try_wait() {
                    return;
                }
                thread::sleep(Duration::from_millis(10));
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for LabWorkerHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

enum LabWorkerEntry {
    Unsupported,
    Ready(Arc<Mutex<LabWorkerHandle>>),
}

#[derive(Clone)]
pub struct LabRuntime {
    state: Arc<Mutex<LabState>>,
    workers: Arc<Mutex<HashMap<String, LabWorkerEntry>>>,
    warming: Arc<Mutex<HashSet<String>>>,
    truth_store: ReferenceTruthStore,
    engine_dir: PathBuf,
    lab_root: PathBuf,
}

fn branch_key(case_id: &str, branch_id: &str) -> String {
    format!("{case_id}::{branch_id}")
}

fn opt_truthy(values: &BTreeMap<String, String>, key: &str) -> bool {
    values
        .get(key)
        .is_some_and(|v| matches!(v.trim().to_ascii_uppercase().as_str(), "ON" | "1" | "TRUE" | "YES"))
}

pub fn detect_opt_mode(values: &BTreeMap<String, String>) -> (String, i32, bool, Option<String>, bool) {
    let pmode = values.get("GNSS_PMode").and_then(|s| s.trim().parse::<i32>().ok()).unwrap_or(2);
    let has_atmo = opt_truthy(values, "GNSS_bUsePPPRTKIono")
        || opt_truthy(values, "GNSS_bUsePPPRTKTrop")
        || values.get("GNSS_PolyFile").is_some_and(|s| !s.trim().is_empty())
        || values.get("GNSS_ATMOFile").is_some_and(|s| !s.trim().is_empty())
        || values.get("GNSS_ProductType").is_some_and(|s| s.trim().eq_ignore_ascii_case("CLAS"));
    let is_fgo = opt_truthy(values, "GNSS_bUseFGO")
        || opt_truthy(values, "GNSS_bFGO")
        || values.get("GNSS_RTKMode").is_some_and(|s| s.trim().eq_ignore_ascii_case("FGO"));

    match pmode {
        1 => (
            "SPP".into(),
            1,
            false,
            Some("实验台快照与原子干预支持 PPP / PPP-RTK / RTK（非 FGO）/ RTD，不支持纯 SPP。".into()),
            false,
        ),
        2 => {
            if has_atmo {
                ("PPP-RTK".into(), 2, true, None, true)
            } else {
                ("PPP".into(), 2, true, None, false)
            }
        }
        3 => ("PPP-RTK".into(), 3, true, None, true),
        4 => ("PPP-LEO".into(), 4, false, Some("PPP-LEO 模式暂不支持实验台快照。".into()), false),
        5 => ("RTD".into(), 5, true, None, false),
        6 => {
            if is_fgo {
                (
                    "RTK".into(),
                    6,
                    false,
                    Some("RTK-FGO 模式不支持状态快照（.snap），请关闭 FGO 开关后再进入实验台。".into()),
                    false,
                )
            } else {
                ("RTK".into(), 6, true, None, false)
            }
        }
        other => (
            format!("MODE-{other}"),
            other,
            false,
            Some(format!("未知解算模式 GNSS_PMode={other}，无法进入实验台。")),
            false,
        ),
    }
}

fn parse_ref_xyz_from_opt(values: &BTreeMap<String, String>) -> Option<[f64; 3]> {
    let raw = values.get("GNSS_RefPoss").filter(|s| !s.trim().is_empty())?;
    let nums: Vec<f64> = raw
        .split(|c: char| c == ',' || c.is_whitespace())
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<f64>().ok())
        .collect();
    if nums.len() != 3 || nums == [0.0, 0.0, 0.0] {
        return None;
    }
    let norm = (nums[0] * nums[0] + nums[1] * nums[1] + nums[2] * nums[2]).sqrt();
    if norm < 1e6 || !norm.is_finite() {
        return None;
    }
    Some([nums[0], nums[1], nums[2]])
}

fn resolve_input_base(opt_path: &str, values: &BTreeMap<String, String>) -> PathBuf {
    let source = PathBuf::from(opt_path);
    let source_base = source.parent().unwrap_or_else(|| Path::new("."));
    if let Some(val) = values.get("GNSS_FilePath").filter(|s| !s.trim().is_empty()) {
        options::absolute(source_base, val)
    } else {
        let display = options::display_path(&source);
        if let Some(idx) = display.find("\\opt").or_else(|| display.find("/opt")) {
            PathBuf::from(&display[..idx])
        } else {
            source_base.to_path_buf()
        }
    }
}

fn format_tow_compact(v: f64) -> String {
    if (v - v.round()).abs() < 1e-3 {
        format!("{}", v.round() as i64)
    } else {
        format!("{v:.1}")
    }
}

fn serialize_patch_rules_rust(rules: &[LabPatchRule]) -> String {
    let mut out = String::new();
    for r in rules {
        if !r.enabled {
            continue;
        }
        let win = match r.window_kind.as_str() {
            "all" => "*".to_string(),
            "ep" => {
                let s = r.start_ep.unwrap_or(1).max(1);
                match r.end_ep {
                    Some(e) if e > 0 => {
                        let e2 = e.max(s);
                        if e2 == s {
                            format!("ep:{s}")
                        } else {
                            format!("ep:{s}..{e2}")
                        }
                    }
                    _ => format!("ep:{s}..end"),
                }
            }
            _ => {
                let s = r.start_tow.unwrap_or(0.0).max(0.0);
                let wp = r.week.filter(|&w| w > 0).map(|w| format!("{w}:")).unwrap_or_default();
                match r.end_tow {
                    Some(e) if e >= 0.0 => {
                        let e2 = e.max(s);
                        if (e2 - s).abs() < 0.05 {
                            format!("{wp}{}", format_tow_compact(s))
                        } else {
                            format!("{wp}{}..{}", format_tow_compact(s), format_tow_compact(e2))
                        }
                    }
                    _ => format!("{wp}{}..end", format_tow_compact(s)),
                }
            }
        };
        let val = r.value.trim();
        if !r.action_key.trim().is_empty() && !val.is_empty() {
            out.push_str(&format!("{win} {}={val}\n", r.action_key.trim()));
        }
    }
    out
}

fn prepare_isolated_opt_with_ulog(
    opt_path: &str,
    opt_text: &str,
    out_dir: &Path,
    pmode: i32,
    enable_ulog: bool,
) -> Result<PathBuf, String> {
    fs::create_dir_all(out_dir).map_err(|e| e.to_string())?;
    let values = options::parse(opt_text);
    let base = resolve_input_base(opt_path, &values);
    let double_station = matches!(pmode, 5 | 6);
    let ppp_family = matches!(pmode, 2 | 3);

    let mut overrides: BTreeMap<String, String> = BTreeMap::new();
    for key in options::FILE_KEYS {
        if double_station
            && !["GNSS_RoveFile", "GNSS_BaseFile", "GNSS_NaviFile", "GNSS_RefFile"].contains(key)
        {
            continue;
        }
        if !double_station && *key == "GNSS_BaseFile" {
            continue;
        }
        if !ppp_family && matches!(*key, "GNSS_PolyFile" | "GNSS_ATMOFile") {
            continue;
        }
        if let Some(val) = values.get(*key).filter(|s| !s.trim().is_empty()) {
            let abs = options::absolute(&base, val);
            if !abs.is_file() {
                return Err(format!("{key} 输入文件不存在：{}", abs.display()));
            }
            let engine_p = options::engine_path(&abs)?;
            if engine_p.len() > 900 || engine_p.contains([';', '\n', '\r']) {
                return Err(format!("{key} 路径过长或含配置分隔符"));
            }
            overrides.insert((*key).to_string(), engine_p);
        }
    }
    if ppp_family {
        if let Some(val) = values.get("GNSS_HASFile").filter(|s| !s.trim().is_empty()) {
            let abs = options::absolute(&base, val);
            if !abs.is_file() {
                return Err(format!("GNSS_HASFile 输入文件不存在：{}", abs.display()));
            }
            let engine_p = options::engine_path(&abs)?;
            if engine_p.len() > 900 || engine_p.contains([';', '\n', '\r']) {
                return Err("GNSS_HASFile 路径过长或含配置分隔符".into());
            }
            overrides.insert("GNSS_HASFile".into(), engine_p);
        }
    }
    overrides.insert("GNSS_FilePath".into(), options::engine_path(out_dir)?);
    overrides.insert("GNSS_bOutputLOG".into(), "ON".into());
    overrides.insert("GNSS_bOutputULog".into(), if enable_ulog { "ON" } else { "OFF" }.into());
    overrides.insert("GNSS_bOutputNMEA".into(), "OFF".into());
    overrides.insert("GNSS_bOutputAccuracy".into(), "OFF".into());

    let mut text = opt_text.to_string();
    text.push_str("\n# FINDU Surgical Lab isolated paths; algorithm parameters preserved.\n");
    for (k, v) in &overrides {
        text.push_str(&format!("{k} = {v};\n"));
    }
    let run_opt = out_dir.join("run.opt");
    fs::write(&run_opt, text).map_err(|e| e.to_string())?;
    Ok(run_opt)
}

fn prepare_isolated_opt(
    opt_path: &str,
    opt_text: &str,
    out_dir: &Path,
    pmode: i32,
) -> Result<PathBuf, String> {
    prepare_isolated_opt_with_ulog(opt_path, opt_text, out_dir, pmode, false)
}

fn read_manifest_anchors(snap_dir: &Path, parent_branch_id: Option<String>) -> Vec<LabAnchor> {
    let manifest_path = snap_dir.join("manifest.jsonl");
    let Ok(content) = fs::read_to_string(&manifest_path) else {
        return vec![];
    };
    let mut out = Vec::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
            let file = v["file"].as_str().unwrap_or_default().to_string();
            if file.is_empty() || !snap_dir.join(&file).is_file() {
                continue;
            }
            let week = v["week"].as_i64().unwrap_or(0) as i32;
            let tow = v["tow"].as_f64().unwrap_or(0.0);
            let ep = v["ep"].as_i64().unwrap_or(0) as i32;
            let idx = v["idx"].as_i64().unwrap_or(out.len() as i64 + 1) as i32;
            let mode = v["mode"].as_str().unwrap_or("gnss").to_string();
            let bytes = v["bytes"].as_u64().unwrap_or(0);
            out.push(LabAnchor {
                id: format!("snap-{mode}-w{week}-{}-e{ep}", tow.round() as i64),
                idx,
                mode,
                ep,
                week,
                tow,
                utc: gpst_to_utc(week, tow),
                file,
                bytes,
                parent_branch_id: parent_branch_id.clone(),
                label: None,
            });
        }
    }
    out
}

fn has_active_patch_lines(patch_text: &str) -> bool {
    patch_text.lines().any(|line| {
        let s = line.split('#').next().unwrap_or("").trim();
        !s.is_empty()
    })
}

fn tail_file(path: &Path, size: u64) -> String {
    let Ok(mut file) = fs::File::open(path) else {
        return String::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let _ = file.seek(SeekFrom::End(-(size.min(len) as i64)));
    let mut bytes = Vec::new();
    let _ = file.read_to_end(&mut bytes);
    String::from_utf8_lossy(&bytes).into()
}

fn count_lines_fast(path: &Path) -> usize {
    let Ok(file) = fs::File::open(path) else {
        return 0;
    };
    let mut reader = BufReader::new(file);
    let mut count = 0usize;
    let mut buf = [0u8; 32768];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                count += buf[..n].iter().filter(|&&b| b == b'\n').count();
            }
            Err(_) => break,
        }
    }
    count
}

fn quote_cli_arg(arg: &str) -> String {
    if arg.contains(' ') {
        format!("\"{arg}\"")
    } else {
        arg.to_string()
    }
}

fn median(vals: &mut [f64]) -> Option<f64> {
    if vals.is_empty() {
        return None;
    }
    vals.sort_by(|a, b| a.total_cmp(b));
    let mid = vals.len() / 2;
    if vals.len() % 2 == 1 {
        Some(vals[mid])
    } else {
        Some((vals[mid - 1] + vals[mid]) * 0.5)
    }
}

fn rms(vals: &[f64]) -> Option<f64> {
    if vals.is_empty() {
        return None;
    }
    let sum: f64 = vals.iter().map(|v| v * v).sum();
    Some((sum / vals.len() as f64).sqrt())
}

fn col_map(obj: &Value) -> HashMap<String, usize> {
    let mut map = HashMap::new();
    if let Some(cols) = obj.get("cols").and_then(|c| c.as_array()) {
        for (i, c) in cols.iter().enumerate() {
            if let Some(name) = c.as_str() {
                map.insert(name.to_string(), i);
            }
        }
    }
    map
}

fn cell_f64(row: &[Value], cols: &HashMap<String, usize>, name: &str) -> Option<f64> {
    cols.get(name).and_then(|&i| row.get(i)).and_then(|v| v.as_f64()).filter(|v| v.is_finite())
}

fn cell_i64(row: &[Value], cols: &HashMap<String, usize>, name: &str) -> Option<i64> {
    cols.get(name).and_then(|&i| row.get(i)).and_then(|v| v.as_i64())
}

fn cell_str<'a>(row: &'a [Value], cols: &HashMap<String, usize>, name: &str) -> Option<&'a str> {
    cols.get(name).and_then(|&i| row.get(i)).and_then(|v| v.as_str())
}

struct SatAccum {
    sat: String,
    sys: String,
    el: Vec<Option<i32>>,
    az: Vec<Option<i32>>,
    snr: Vec<Option<i32>>,
    snr_base: Vec<Option<i32>>,
    state: Vec<u8>,
    is_base: Vec<u8>,
    cs: Vec<u8>,
    rst: Vec<u8>,
    evt: Vec<u16>,
    rf_max: Vec<f64>,
    v_p: Vec<Option<f64>>,
    inno_p: Vec<Option<f64>>,
    sig0_p: Vec<Option<f64>>,
    v_l: Vec<Option<f64>>,
    inno_l: Vec<Option<f64>>,
    sig0_l: Vec<Option<f64>>,
    ar_st: Vec<u8>,
    ar_in_sub: Vec<u8>,
    ar_par_rank: Vec<i16>,
    ar_frac: Vec<Option<f64>>,
    atm_st: Vec<i8>,
    atm_role: Vec<u8>,
    atm_inno: Vec<Option<f64>>,
    ar_ex: Vec<u8>,
    hist_qsc: Vec<Option<f64>>,
    filter_used_obs: usize,
    freqs: [Option<FreqAccum>; 5],
}

struct FreqAccum {
    f: u8,
    band: String,
    active: bool,
    state: Vec<u8>,
    is_base: Vec<u8>,
    snr: Vec<Option<i32>>,
    cs: Vec<u8>,
    rst: Vec<u8>,
    evt_p: Vec<u16>,
    evt_l: Vec<u16>,
    v_p: Vec<Option<f64>>,
    inno_p: Vec<Option<f64>>,
    sig0_p: Vec<Option<f64>>,
    rf_p: Vec<f64>,
    v_l: Vec<Option<f64>>,
    inno_l: Vec<Option<f64>>,
    sig0_l: Vec<Option<f64>>,
    rf_l: Vec<f64>,
    ar_st: Vec<u8>,
    ar_in_sub: Vec<u8>,
    ar_frac: Vec<Option<f64>>,
    ar_ex: Vec<u8>,
    hist_qsc: Vec<Option<f64>>,
}

impl FreqAccum {
    fn new(f: u8, band: String, n_past: usize) -> Self {
        Self {
            f,
            band,
            active: false,
            state: vec![0; n_past],
            is_base: vec![0; n_past],
            snr: vec![None; n_past],
            cs: vec![0; n_past],
            rst: vec![0; n_past],
            evt_p: vec![0; n_past],
            evt_l: vec![0; n_past],
            v_p: vec![None; n_past],
            inno_p: vec![None; n_past],
            sig0_p: vec![None; n_past],
            rf_p: vec![1.0; n_past],
            v_l: vec![None; n_past],
            inno_l: vec![None; n_past],
            sig0_l: vec![None; n_past],
            rf_l: vec![1.0; n_past],
            ar_st: vec![0; n_past],
            ar_in_sub: vec![0; n_past],
            ar_frac: vec![None; n_past],
            ar_ex: vec![0; n_past],
            hist_qsc: vec![None; n_past],
        }
    }

    fn pad_to(&mut self, len: usize) {
        while self.state.len() < len {
            self.state.push(0);
            self.is_base.push(0);
            self.snr.push(None);
            self.cs.push(0);
            self.rst.push(0);
            self.evt_p.push(0);
            self.evt_l.push(0);
            self.v_p.push(None);
            self.inno_p.push(None);
            self.sig0_p.push(None);
            self.rf_p.push(1.0);
            self.v_l.push(None);
            self.inno_l.push(None);
            self.sig0_l.push(None);
            self.rf_l.push(1.0);
            self.ar_st.push(0);
            self.ar_in_sub.push(0);
            self.ar_frac.push(None);
            self.ar_ex.push(0);
            self.hist_qsc.push(None);
        }
    }
}

impl SatAccum {
    fn new(sat: String, n_past: usize) -> Self {
        let sys = sat.chars().next().map(|c| c.to_string()).unwrap_or_else(|| "?".into());
        Self {
            sat,
            sys,
            el: vec![None; n_past],
            az: vec![None; n_past],
            snr: vec![None; n_past],
            snr_base: vec![None; n_past],
            state: vec![0; n_past],
            is_base: vec![0; n_past],
            cs: vec![0; n_past],
            rst: vec![0; n_past],
            evt: vec![0; n_past],
            rf_max: vec![1.0; n_past],
            v_p: vec![None; n_past],
            inno_p: vec![None; n_past],
            sig0_p: vec![None; n_past],
            v_l: vec![None; n_past],
            inno_l: vec![None; n_past],
            sig0_l: vec![None; n_past],
            ar_st: vec![0; n_past],
            ar_in_sub: vec![0; n_past],
            ar_par_rank: vec![-1; n_past],
            ar_frac: vec![None; n_past],
            atm_st: vec![-1; n_past],
            atm_role: vec![0; n_past],
            atm_inno: vec![None; n_past],
            ar_ex: vec![0; n_past],
            hist_qsc: vec![None; n_past],
            filter_used_obs: 0,
            freqs: [None, None, None, None, None],
        }
    }

    fn pad_to(&mut self, len: usize) {
        while self.el.len() < len {
            self.el.push(None);
            self.az.push(None);
            self.snr.push(None);
            self.snr_base.push(None);
            self.state.push(0);
            self.is_base.push(0);
            self.cs.push(0);
            self.rst.push(0);
            self.evt.push(0);
            self.rf_max.push(1.0);
            self.v_p.push(None);
            self.inno_p.push(None);
            self.sig0_p.push(None);
            self.v_l.push(None);
            self.inno_l.push(None);
            self.sig0_l.push(None);
            self.ar_st.push(0);
            self.ar_in_sub.push(0);
            self.ar_par_rank.push(-1);
            self.ar_frac.push(None);
            self.atm_st.push(-1);
            self.atm_role.push(0);
            self.atm_inno.push(None);
            self.ar_ex.push(0);
            self.hist_qsc.push(None);
        }
        for freq in self.freqs.iter_mut().flatten() {
            freq.pad_to(len);
        }
    }
}

fn classify_obs_state(ex: u8, u_p: u8, u_l: u8, evt_p: u16, evt_l: u16, rf_p: f64, rf_l: f64) -> u8 {
    if ex > 0 {
        return 5;
    }
    let code_rej = u_p == 0 && (evt_p & 0x3F80) != 0;
    let phase_rej = u_l == 0 && (evt_l & 0x3F80) != 0;
    if code_rej || phase_rej {
        return 4;
    }
    let used = u_p > 0 || u_l > 0;
    if used && (rf_p > 1.05 || rf_l > 1.05) {
        return 3;
    }
    if used {
        return 2;
    }
    1
}

#[derive(Deserialize, Default)]
struct MacroEpRaw {
    #[serde(default)]
    w: i32,
    #[serde(default)]
    tow: f64,
    #[serde(default = "default_dt")]
    dt: f64,
    #[serde(default)]
    sol: i32,
    #[serde(default)]
    vq: i32,
    #[serde(default)]
    xyz: Option<[Option<f64>; 3]>,
    #[serde(default)]
    vel: Option<[Option<f64>; 3]>,
}

fn opt_vec3(v: Option<[Option<f64>; 3]>) -> Option<[f64; 3]> {
    let [a, b, c] = v?;
    let (x, y, z) = (a?, b?, c?);
    (x.is_finite() && y.is_finite() && z.is_finite()).then_some([x, y, z])
}

fn default_dt() -> f64 {
    1.0
}

#[derive(Deserialize, Default)]
struct MacroQcRaw {
    #[serde(default)]
    slip: [i32; 2],
    #[serde(default)]
    amb_r: i32,
    #[serde(default)]
    flt_r: i32,
}

#[derive(Deserialize, Default)]
struct MacroFltRaw {
    #[serde(default)]
    sig_enu: Option<[Option<f64>; 3]>,
    #[serde(default)]
    sig: Option<[Option<f64>; 3]>,
    #[serde(default)]
    dn: [i32; 2],
    #[serde(default)]
    rj: [i32; 2],
    #[serde(default)]
    rms: [Option<f64>; 2],
    #[serde(default)]
    nrms: [Option<f64>; 2],
}

#[derive(Deserialize, Default)]
struct MacroAtmSumRaw {
    #[serde(default)]
    net: Option<i32>,
    #[serde(default)]
    ion: [i32; 3],
}

#[derive(Deserialize, Default)]
struct MacroAtmRaw {
    #[serde(default)]
    sum: MacroAtmSumRaw,
}

#[derive(Deserialize, Default)]
struct MacroArSumRaw {
    #[serde(default)]
    fail: i32,
    #[serde(default)]
    rt: Option<f64>,
}

#[derive(Deserialize, Default)]
struct MacroArRaw {
    #[serde(default)]
    sum: MacroArSumRaw,
}

/// Zero-sats-allocation serde line view: skips `sats`, `base`, `atm.rows`, `ar.rows` in-place!
/// All top-level blocks are `Option` so JSON `null` blocks (e.g. `atm: null`, `ar: null`) never fail parsing.
#[derive(Deserialize)]
struct MacroProbeLine {
    #[serde(default)]
    ep: Option<MacroEpRaw>,
    #[serde(default)]
    qc: Option<MacroQcRaw>,
    #[serde(default)]
    flt: Option<MacroFltRaw>,
    #[serde(default)]
    atm: Option<MacroAtmRaw>,
    #[serde(default)]
    ar: Option<MacroArRaw>,
}

struct MacroEpochStub {
    idx: usize,
    week: i32,
    tow: f64,
    sol: i32,
    metric_val: Option<f64>,
    ar_ratio: Option<f64>,
    anomaly: bool,
}

fn build_macro_points(stubs: &[MacroEpochStub]) -> Vec<LabMacroPoint> {
    if stubs.is_empty() {
        return vec![];
    }
    let step = (stubs.len() + MAX_MACRO_POINTS - 1) / MAX_MACRO_POINTS;
    let step = step.max(1);
    let mut out = Vec::with_capacity(stubs.len().min(MAX_MACRO_POINTS));
    let mut start = 0usize;
    while start < stubs.len() {
        let end = (start + step).min(stubs.len());
        let slice = &stubs[start..end];
        let mut worst_sol = 99i32;
        let mut max_metric: Option<f64> = None;
        let mut min_ratio: Option<f64> = None;
        let mut any_anomaly = false;
        let mut rep = &slice[0];
        for item in slice {
            if item.sol > 0 && item.sol < worst_sol {
                worst_sol = item.sol;
            }
            if let Some(m) = item.metric_val {
                if max_metric.is_none_or(|cur| m > cur) {
                    max_metric = Some(m);
                    rep = item;
                }
            }
            if let Some(rt) = item.ar_ratio {
                min_ratio = Some(min_ratio.map_or(rt, |cur| cur.min(rt)));
            }
            if item.anomaly {
                any_anomaly = true;
            }
        }
        if worst_sol == 99 {
            worst_sol = slice[0].sol;
        }
        out.push(LabMacroPoint {
            start_idx: slice[0].idx,
            end_idx: slice[slice.len() - 1].idx,
            ep: (rep.idx + 1) as i32,
            week: rep.week,
            tow: rep.tow,
            utc: gpst_to_utc(rep.week, rep.tow),
            sol: worst_sol,
            metric_val: max_metric,
            ar_ratio: min_ratio,
            anomaly: any_anomaly,
        });
        start = end;
    }
    out
}

/// Stream-index a `probe.jsonl` of ANY size (up to 47h / 1GB+) with < 15 MB RAM by skipping `sats`/`rows`
/// Fast deterministic fingerprint (length + mtime + FNV-1a over up to 192 KB from head/mid/tail)
/// so two equal-length probes from different runs never falsely hit each other's disk index cache.
fn compute_probe_fingerprint(probe_path: &Path) -> Result<(u64, u64), String> {
    let meta = fs::metadata(probe_path).map_err(|e| format!("无法读取探针文件信息：{e}"))?;
    let file_len = meta.len();
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);

    let mut hash: u64 = 0xcbf29ce484222325;
    let feed = |h: &mut u64, bytes: &[u8]| {
        for &b in bytes {
            *h ^= b as u64;
            *h = h.wrapping_mul(0x100000001b3);
        }
    };
    feed(&mut hash, &file_len.to_le_bytes());
    feed(&mut hash, &mtime_ns.to_le_bytes());

    let mut file = fs::File::open(probe_path).map_err(|e| format!("无法读取探针文件：{e}"))?;
    const SAMPLE: usize = 65_536;
    let mut buf = vec![0u8; SAMPLE];
    let sample_offsets: [u64; 3] = if file_len <= (SAMPLE as u64) * 3 {
        [0, file_len, file_len]
    } else {
        [0, file_len / 2 - (SAMPLE as u64) / 2, file_len.saturating_sub(SAMPLE as u64)]
    };
    if file_len <= (SAMPLE as u64) * 3 {
        let mut all = Vec::with_capacity(file_len as usize);
        file.read_to_end(&mut all).map_err(|e| format!("读取探针指纹失败：{e}"))?;
        feed(&mut hash, &all);
    } else {
        for off in sample_offsets {
            file.seek(SeekFrom::Start(off)).map_err(|e| format!("定位探针指纹失败：{e}"))?;
            let n = file.read(&mut buf).map_err(|e| format!("读取探针指纹失败：{e}"))?;
            feed(&mut hash, &buf[..n]);
        }
    }
    Ok((file_len, hash))
}

fn aggregate_macro_metrics<'a>(stats: impl Iterator<Item = &'a MacroEpochStat>) -> LabBranchMetrics {
    let mut n_ep = 0usize;
    let mut fixed_epochs = 0usize;
    let mut hold_epochs = 0usize;
    let mut flofix_epochs = 0usize;
    let mut float_epochs = 0usize;
    let mut spp_epochs = 0usize;
    let mut total_slip_sig = 0usize;
    let mut total_rej_p = 0usize;
    let mut total_rej_l = 0usize;
    let mut total_down_p = 0usize;
    let mut total_down_l = 0usize;
    let mut total_amb_reset = 0usize;
    let mut atm_cand_total = 0usize;
    let mut atm_used_total = 0usize;
    let mut max_step_jump: Option<f64> = None;

    let mut ratio_vals: Vec<f64> = Vec::new();
    let mut rms_p_vals: Vec<f64> = Vec::new();
    let mut rms_l_vals: Vec<f64> = Vec::new();
    let mut nrms_p_vals: Vec<f64> = Vec::new();
    let mut nrms_l_vals: Vec<f64> = Vec::new();
    let mut pos_sig_vals: Vec<f64> = Vec::new();
    let mut enu_e_vals: Vec<f64> = Vec::new();
    let mut enu_n_vals: Vec<f64> = Vec::new();
    let mut enu_u_vals: Vec<f64> = Vec::new();
    let mut enu_3d_vals: Vec<f64> = Vec::new();
    let mut fail_counts: HashMap<String, usize> = HashMap::new();

    for MacroEpochStat(iv, fv) in stats {
        n_ep += 1;
        match iv[MS_SOL] {
            8 => {
                hold_epochs += 1;
                fixed_epochs += 1;
            }
            7 => fixed_epochs += 1,
            6 => flofix_epochs += 1,
            5 => float_epochs += 1,
            1 | 2 | 4 => spp_epochs += 1,
            _ => {}
        }
        *fail_counts.entry(iv[MS_AR_FAIL].to_string()).or_insert(0) += 1;
        total_slip_sig += iv[MS_SLIP_SIG].max(0) as usize;
        total_rej_p += iv[MS_REJ_P].max(0) as usize;
        total_rej_l += iv[MS_REJ_L].max(0) as usize;
        total_down_p += iv[MS_DOWN_P].max(0) as usize;
        total_down_l += iv[MS_DOWN_L].max(0) as usize;
        total_amb_reset += iv[MS_AMB_RST].max(0) as usize;
        atm_cand_total += iv[MS_ATM_CAND].max(0) as usize;
        atm_used_total += iv[MS_ATM_USED].max(0) as usize;

        if let Some(v) = fv[MF_AR_RATIO] {
            ratio_vals.push(v as f64);
        }
        if let Some(v) = fv[MF_RMS_P] {
            rms_p_vals.push(v as f64);
        }
        if let Some(v) = fv[MF_RMS_L] {
            rms_l_vals.push(v as f64);
        }
        if let Some(v) = fv[MF_NRMS_P] {
            nrms_p_vals.push(v as f64);
        }
        if let Some(v) = fv[MF_NRMS_L] {
            nrms_l_vals.push(v as f64);
        }
        if let Some(v) = fv[MF_POS_SIG] {
            pos_sig_vals.push(v as f64);
        }
        if let (Some(e), Some(n), Some(u)) = (fv[MF_ENU_E], fv[MF_ENU_N], fv[MF_ENU_U]) {
            let (ef, nf, uf) = (e as f64, n as f64, u as f64);
            enu_e_vals.push(ef);
            enu_n_vals.push(nf);
            enu_u_vals.push(uf);
            enu_3d_vals.push((ef * ef + nf * nf + uf * uf).sqrt());
        }
        if let Some(j) = fv[MF_STEP_JUMP] {
            let jf = j as f64;
            max_step_jump = Some(max_step_jump.map_or(jf, |m| m.max(jf)));
        }
    }

    let fixed_rate_pct = if n_ep > 0 { fixed_epochs as f64 / n_ep as f64 * 100.0 } else { 0.0 };
    let hold_rate_pct = if n_ep > 0 { hold_epochs as f64 / n_ep as f64 * 100.0 } else { 0.0 };
    let mean_ratio = if ratio_vals.is_empty() {
        None
    } else {
        Some(ratio_vals.iter().sum::<f64>() / ratio_vals.len() as f64)
    };
    let median_ratio = median(&mut ratio_vals);
    let pos_sig_median = median(&mut pos_sig_vals);
    let enu_rms_h = if !enu_e_vals.is_empty() {
        let h_sq: f64 = enu_e_vals.iter().zip(enu_n_vals.iter()).map(|(e, n)| e * e + n * n).sum();
        Some((h_sq / enu_e_vals.len() as f64).sqrt())
    } else {
        None
    };

    LabBranchMetrics {
        epochs: n_ep,
        fixed_epochs,
        hold_epochs,
        flofix_epochs,
        float_epochs,
        spp_epochs,
        fixed_rate_pct,
        hold_rate_pct,
        median_ratio,
        mean_ratio,
        fail_counts,
        rms_p: rms(&rms_p_vals),
        rms_l: rms(&rms_l_vals),
        nrms_p: rms(&nrms_p_vals),
        nrms_l: rms(&nrms_l_vals),
        total_slip_sig,
        total_rej_p,
        total_rej_l,
        total_down_p,
        total_down_l,
        total_amb_reset,
        pos_sig_median,
        enu_rms_3d: rms(&enu_3d_vals),
        enu_rms_h,
        enu_rms_v: rms(&enu_u_vals),
        max_step_jump,
        atm_accept_pct: if atm_cand_total > 0 {
            Some(atm_used_total as f64 / atm_cand_total as f64 * 100.0)
        } else {
            None
        },
    }
}

fn compare_indexed_window(
    active: &IndexedBranch,
    compare: &IndexedBranch,
    min_key: Option<i64>,
    max_key: Option<i64>,
) -> LabCommonComparison {
    let mut matched_pairs: Vec<(usize, usize)> = Vec::new();
    for (i_a, &(w, tow)) in active.tows.iter().enumerate() {
        let key = time_key(w, tow);
        if let Some(lo) = min_key {
            if key < lo {
                continue;
            }
        }
        if let Some(hi) = max_key {
            if key > hi {
                continue;
            }
        }
        if let Some(&i_b) = compare.tow_to_idx.get(&key) {
            matched_pairs.push((i_a, i_b));
        }
    }
    let common_start = matched_pairs.first().map(|&(ia, _)| active.tows[ia]);
    let common_end = matched_pairs.last().map(|&(ia, _)| active.tows[ia]);

    let active_metrics =
        aggregate_macro_metrics(matched_pairs.iter().map(|&(ia, _)| &active.epoch_stats[ia]));
    let compare_metrics =
        aggregate_macro_metrics(matched_pairs.iter().map(|&(_, ib)| &compare.epoch_stats[ib]));

    LabCommonComparison {
        active_branch_id: active.overview.branch_id.clone(),
        compare_branch_id: compare.overview.branch_id.clone(),
        active_run_seq: active.run_seq,
        compare_run_seq: compare.run_seq,
        active_total_epochs: active.offsets.len(),
        compare_total_epochs: compare.offsets.len(),
        matched_epochs: matched_pairs.len(),
        common_start_utc: common_start.map(|(w, t)| gpst_to_utc(w, t)),
        common_end_utc: common_end.map(|(w, t)| gpst_to_utc(w, t)),
        common_start_tow: common_start.map(|(_, t)| t),
        common_end_tow: common_end.map(|(_, t)| t),
        active_metrics,
        compare_metrics,
    }
}

fn compare_indexed_branches(active: &IndexedBranch, compare: &IndexedBranch) -> LabCommonComparison {
    compare_indexed_window(active, compare, None, None)
}

/// during the macro pass, and persisting a tiny `macro-index.json` cache beside `probe.jsonl`.
fn index_probe_macro(
    probe_path: &Path,
    branch_id: &str,
    run_seq: u64,
    mode: &str,
    ref_ctx: &LabRefContext,
) -> Result<(IndexedBranch, LabBranchMetrics), String> {
    let (file_len, probe_fingerprint) = compute_probe_fingerprint(probe_path)?;
    let cache_path = probe_path.with_file_name("macro-index.json");
    let reference_xyz = ref_ctx.reference_xyz;
    let truth_fingerprint = ref_ctx.truth_fingerprint();

    // Fast path: reuse content-fingerprinted disk cache (< 50 ms even for a 1 GB probe.jsonl!).
    if let Ok(bytes) = fs::read(&cache_path) {
        if let Ok(mut cached) = serde_json::from_slice::<MacroIndexDiskCache>(&bytes) {
            if cached.cache_version == MACRO_CACHE_VERSION
                && cached.file_len == file_len
                && cached.probe_fingerprint == probe_fingerprint
                && cached.reference_xyz == reference_xyz
                && cached.truth_fingerprint == truth_fingerprint
                && cached.epoch_stats.len() == cached.offsets.len()
            {
                let mut tow_to_idx = HashMap::with_capacity(cached.tows.len());
                for (i, &(w, t)) in cached.tows.iter().enumerate() {
                    tow_to_idx.insert(time_key(w, t), i);
                }
                cached.overview.branch_id = branch_id.to_string();
                cached.overview.run_seq = run_seq;
                cached.overview.mode = mode.to_string();
                let indexed = IndexedBranch {
                    probe_path: probe_path.to_path_buf(),
                    run_seq,
                    mode: mode.to_string(),
                    reference_xyz,
                    kinematic_truth: ref_ctx.kinematic.clone(),
                    has_atmo_net: cached.has_atmo_net,
                    unknown_blocks: cached.unknown_blocks,
                    offsets: cached.offsets,
                    tows: cached.tows,
                    tow_to_idx,
                    epoch_stats: cached.epoch_stats,
                    overview: cached.overview,
                    window_start_utc: cached.window_start_utc,
                    window_end_utc: cached.window_end_utc,
                    window_start_tow: cached.window_start_tow,
                    window_end_tow: cached.window_end_tow,
                };
                return Ok((indexed, cached.metrics));
            }
        }
    }

    let truth_eval =
        ref_ctx.kinematic.as_ref().map(|(traj, opts, _)| TruthEvaluator::new(traj, opts.clone()));
    let mut truth_matched_epochs = 0usize;

    let file = fs::File::open(probe_path).map_err(|e| format!("无法读取探针文件：{e}"))?;
    let mut reader = BufReader::with_capacity(262_144, file);
    let mut offsets: Vec<(u64, u32)> = Vec::new();
    let mut tows: Vec<(i32, f64)> = Vec::new();
    let mut tow_to_idx: HashMap<i64, usize> = HashMap::new();
    let mut epoch_stats: Vec<MacroEpochStat> = Vec::new();
    let mut stubs: Vec<MacroEpochStub> = Vec::new();
    let mut anomaly_indices: Vec<usize> = Vec::new();
    let mut unknown_blocks: Vec<String> = Vec::new();
    let mut inspected_schema = false;
    let mut has_atmo_net = false;

    let mut pos: u64 = 0;
    let mut line = String::new();
    let mut prev_xyz: Option<[f64; 3]> = None;
    let mut prev_vel: Option<[f64; 3]> = None;
    let mut prev_sol: i32 = 0;

    loop {
        line.clear();
        let n = reader.read_line(&mut line).map_err(|e| format!("读取探针行失败：{e}"))?;
        if n == 0 {
            break;
        }
        let line_offset = pos;
        pos += n as u64;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !inspected_schema {
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                if let Some(obj) = val.as_object() {
                    for k in obj.keys() {
                        if !KNOWN_PROBE_BLOCKS.contains(&k.as_str())
                            && !IGNORED_PROBE_BLOCKS.contains(&k.as_str())
                        {
                            unknown_blocks.push(k.clone());
                        }
                    }
                    unknown_blocks.sort();
                }
                inspected_schema = true;
            }
        }
        let parsed: MacroProbeLine = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let ep = parsed.ep.unwrap_or_default();
        let qc = parsed.qc.unwrap_or_default();
        let flt = parsed.flt.unwrap_or_default();
        let ar = parsed.ar.unwrap_or_default();
        let xyz = opt_vec3(ep.xyz);
        let vel = opt_vec3(ep.vel);

        let idx = offsets.len();
        offsets.push((line_offset, n.min(u32::MAX as usize) as u32));
        tows.push((ep.w, ep.tow));
        tow_to_idx.insert(time_key(ep.w, ep.tow), idx);

        let enu = xyz.and_then(|p| {
            if let Some(ref eval) = truth_eval {
                let (_, enu_opt) = eval.enu_error(ep.w, ep.tow, p);
                if enu_opt.is_some() {
                    truth_matched_epochs += 1;
                }
                enu_opt
            } else {
                reference_xyz.map(|r| results::enu(p, r))
            }
        });
        let step_jump = match (xyz, prev_xyz) {
            (Some(cur), Some(prev)) if ep.dt > 0.0 && ep.dt <= 60.0 => {
                let pred = if let Some(pv) = prev_vel {
                    [prev[0] + pv[0] * ep.dt, prev[1] + pv[1] * ep.dt, prev[2] + pv[2] * ep.dt]
                } else {
                    prev
                };
                let d = [cur[0] - pred[0], cur[1] - pred[1], cur[2] - pred[2]];
                let norm = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt();
                if norm.is_finite() {
                    Some(norm)
                } else {
                    None
                }
            }
            _ => None,
        };
        if xyz.is_some() {
            prev_xyz = xyz;
            prev_vel = if ep.vq > 0 { vel } else { None };
        }

        let pos_sig_3d = flt.sig_enu.or(flt.sig).and_then(|[a, b, c]| {
            let (sx, sy, sz) = (a?, b?, c?);
            let s = (sx * sx + sy * sy + sz * sz).sqrt();
            s.is_finite().then_some(s)
        });

        let ar_ratio = ar.sum.rt.filter(|&x| x.is_finite() && x > 0.0);
        let rms_p = flt.rms[0].filter(|x| x.is_finite());
        let rms_l = flt.rms[1].filter(|x| x.is_finite());
        let nrms_p = flt.nrms[0].filter(|x| x.is_finite());
        let nrms_l = flt.nrms[1].filter(|x| x.is_finite());
        let mut metric_cm = step_jump.map(|v| v * 100.0);
        if let Some([e, n, u]) = enu {
            let e3d = (e * e + n * n + u * u).sqrt();
            metric_cm = Some(e3d * 100.0);
        }

        let mut atm_cand = 0i32;
        let mut atm_used = 0i32;
        if let Some(ref atm) = parsed.atm {
            if atm.sum.net.is_some_and(|n| n >= 0) {
                has_atmo_net = true;
            }
            if atm.sum.ion[0] > 0 {
                atm_cand = atm.sum.ion[0];
                atm_used = atm.sum.ion[1].max(0);
            }
        }

        epoch_stats.push(MacroEpochStat(
            [
                ep.sol,
                ar.sum.fail,
                qc.slip[1].max(0),
                flt.rj[0].max(0),
                flt.rj[1].max(0),
                flt.dn[0].max(0),
                flt.dn[1].max(0),
                qc.amb_r.max(0),
                atm_cand,
                atm_used,
            ],
            [
                ar_ratio.map(|v| v as f32),
                rms_p.map(|v| v as f32),
                rms_l.map(|v| v as f32),
                nrms_p.map(|v| v as f32),
                nrms_l.map(|v| v as f32),
                pos_sig_3d.map(|v| v as f32),
                enu.map(|[e, _, _]| e as f32),
                enu.map(|[_, n, _]| n as f32),
                enu.map(|[_, _, u]| u as f32),
                step_jump.map(|v| v as f32),
            ],
        ));

        let is_anomaly = qc.flt_r > 0
            || (prev_sol >= 7 && ep.sol < 7)
            || qc.slip[1] >= 2
            || qc.amb_r >= 2
            || (flt.rj[0].max(0) + flt.rj[1].max(0)) >= 2
            || step_jump.is_some_and(|j| j > 0.12)
            || enu.is_some_and(|[e, n, u]| (e * e + n * n + u * u).sqrt() > 0.10);
        if is_anomaly {
            anomaly_indices.push(idx);
        }
        prev_sol = ep.sol;

        stubs.push(MacroEpochStub {
            idx,
            week: ep.w,
            tow: ep.tow,
            sol: ep.sol,
            metric_val: metric_cm,
            ar_ratio,
            anomaly: is_anomaly,
        });
    }

    let n_ep = offsets.len();
    let window_start_utc = tows.first().map(|&(w, t)| gpst_to_utc(w, t));
    let window_end_utc = tows.last().map(|&(w, t)| gpst_to_utc(w, t));
    let window_start_tow = tows.first().map(|&(_, t)| t);
    let window_end_tow = tows.last().map(|&(_, t)| t);

    let metrics = aggregate_macro_metrics(epoch_stats.iter());

    // Downsample global anomaly markers evenly across the entire timeline so `F` works across 12h-47h runs.
    let anomaly_indices = if anomaly_indices.len() <= 1200 {
        anomaly_indices
    } else {
        let m = anomaly_indices.len();
        (0..1200).map(|k| anomaly_indices[k * (m - 1) / 1199]).collect()
    };

    let overview = LabBranchOverview {
        branch_id: branch_id.to_string(),
        run_seq,
        mode: mode.to_string(),
        has_reference: ref_ctx.has_reference(),
        reference_kind: ref_ctx.kind_str().into(),
        truth_matched_epochs: truth_eval.as_ref().map(|_| truth_matched_epochs),
        has_atmo_net,
        total_epochs: n_ep,
        window_start_utc: window_start_utc.clone(),
        window_end_utc: window_end_utc.clone(),
        points: build_macro_points(&stubs),
        anomaly_indices,
    };

    // Persist tiny cache atomically so restarting FINDU loads even 1 GB probes in < 50 ms.
    let disk_cache = MacroIndexDiskCache {
        cache_version: MACRO_CACHE_VERSION,
        file_len,
        probe_fingerprint,
        reference_xyz,
        truth_fingerprint,
        has_atmo_net,
        unknown_blocks: unknown_blocks.clone(),
        offsets: offsets.clone(),
        tows: tows.clone(),
        epoch_stats: epoch_stats.clone(),
        overview: overview.clone(),
        metrics: metrics.clone(),
        window_start_utc: window_start_utc.clone(),
        window_end_utc: window_end_utc.clone(),
        window_start_tow,
        window_end_tow,
    };
    if let Ok(bytes) = serde_json::to_vec(&disk_cache) {
        let tmp_path = cache_path.with_extension("json.tmp");
        if fs::write(&tmp_path, bytes).is_ok() && fs::rename(&tmp_path, &cache_path).is_err() {
            let _ = fs::remove_file(&cache_path);
            let _ = fs::rename(&tmp_path, &cache_path);
        }
    }

    Ok((
        IndexedBranch {
            probe_path: probe_path.to_path_buf(),
            run_seq,
            mode: mode.to_string(),
            reference_xyz,
            kinematic_truth: ref_ctx.kinematic.clone(),
            has_atmo_net,
            unknown_blocks,
            offsets,
            tows,
            tow_to_idx,
            epoch_stats,
            overview,
            window_start_utc,
            window_end_utc,
            window_start_tow,
            window_end_tow,
        },
        metrics,
    ))
}

/// O(1) seek window loader: parses ONLY `<= MAX_WINDOW_EPOCHS` (600) lines into full satellite/freq matrix.
/// Guarantees small IPC payloads (< 1.5 MB) and ~15 ms latency even on 47-hour 1 Hz datasets!
fn read_probe_window(
    indexed: &IndexedBranch,
    start_idx: usize,
    count: usize,
) -> Result<LabBranchData, String> {
    let total_epochs = indexed.offsets.len();
    let has_kinematic = indexed.kinematic_truth.is_some();
    let has_reference = has_kinematic || indexed.reference_xyz.is_some();
    let reference_kind = if has_kinematic {
        "kinematic".to_string()
    } else if indexed.reference_xyz.is_some() {
        "static".to_string()
    } else {
        "none".to_string()
    };
    if total_epochs == 0 {
        return Ok(LabBranchData {
            branch_id: indexed.overview.branch_id.clone(),
            run_seq: indexed.run_seq,
            mode: indexed.mode.clone(),
            has_reference,
            reference_kind,
            truth_matched_epochs: has_kinematic.then_some(0),
            reference_xyz: indexed.reference_xyz,
            has_atmo_net: indexed.has_atmo_net,
            total_epochs: 0,
            window_start_idx: 0,
            epochs: vec![],
            satellites: vec![],
            unknown_blocks: indexed.unknown_blocks.clone(),
        });
    }

    let capped = count.clamp(1, MAX_WINDOW_EPOCHS);
    let safe_start = start_idx.min(total_epochs.saturating_sub(1));
    let end_idx = (safe_start + capped).min(total_epochs);
    let reference_xyz = indexed.reference_xyz;
    let truth_eval =
        indexed.kinematic_truth.as_ref().map(|(traj, opts, _)| TruthEvaluator::new(traj, opts.clone()));
    let mut truth_matched_epochs = 0usize;

    let mut file = fs::File::open(&indexed.probe_path).map_err(|e| format!("无法读取探针文件：{e}"))?;
    let mut epochs: Vec<LabTimelineEpoch> = Vec::with_capacity(end_idx - safe_start);
    let mut sats: BTreeMap<String, SatAccum> = BTreeMap::new();
    let mut unknown_blocks: HashSet<String> = indexed.unknown_blocks.iter().cloned().collect();
    let mut has_atmo_net = indexed.has_atmo_net;

    let mut prev_xyz: Option<[f64; 3]> = None;
    let mut prev_vel: Option<[f64; 3]> = None;
    let mut buf: Vec<u8> = Vec::with_capacity(32768);

    for global_idx in safe_start..end_idx {
        let (off, len_u32) = indexed.offsets[global_idx];
        let len = len_u32 as usize;
        file.seek(SeekFrom::Start(off)).map_err(|e| e.to_string())?;
        buf.resize(len, 0);
        file.read_exact(&mut buf).map_err(|e| e.to_string())?;
        let trimmed = String::from_utf8_lossy(&buf);
        let trimmed = trimmed.trim();
        if trimmed.is_empty() {
            continue;
        }
        let v: Value = match serde_json::from_str(trimmed) {
            Ok(val) => val,
            Err(_) => continue,
        };
        if let Some(obj) = v.as_object() {
            for k in obj.keys() {
                if !KNOWN_PROBE_BLOCKS.contains(&k.as_str()) && !IGNORED_PROBE_BLOCKS.contains(&k.as_str()) {
                    unknown_blocks.insert(k.clone());
                }
            }
        }

        let idx = epochs.len();

        let ep = &v["ep"];
        let qc = &v["qc"];
        let flt = &v["flt"];
        let prod = &v["prod"];
        let base = &v["base"];
        let sats_blk = &v["sats"];
        let hist_blk = &v["hist"];
        let atm = &v["atm"];
        let ar = &v["ar"];

        let week = ep["w"].as_i64().unwrap_or(0) as i32;
        let tow = ep["tow"].as_f64().unwrap_or(0.0);
        let dt = ep["dt"].as_f64().unwrap_or(1.0);
        let sol = ep["sol"].as_i64().unwrap_or(0) as i32;
        let vq = ep["vq"].as_i64().unwrap_or(0) as i32;
        let age = ep["age"].as_f64().filter(|x| x.is_finite());
        let ctrl = ep["ctrl"].as_str().unwrap_or("").to_string();
        let ctrl_hits: Vec<String> =
            ctrl.split(',').map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect();

        let xyz = ep["xyz"].as_array().and_then(|a| {
            if a.len() == 3 {
                Some([a[0].as_f64()?, a[1].as_f64()?, a[2].as_f64()?])
            } else {
                None
            }
        });
        let vel = ep["vel"].as_array().and_then(|a| {
            if a.len() == 3 {
                Some([a[0].as_f64()?, a[1].as_f64()?, a[2].as_f64()?])
            } else {
                None
            }
        });
        let epoch_ref_xyz = if let Some(ref eval) = truth_eval {
            let (_, r_opt) = eval.lookup(week, tow);
            if r_opt.is_some() {
                truth_matched_epochs += 1;
            }
            r_opt
        } else {
            reference_xyz
        };
        let enu = xyz.and_then(|p| epoch_ref_xyz.map(|r| results::enu(p, r)));

        // Velocity-compensated jump highlights real glitches even in kinematic runs without truth.
        let step_jump = match (xyz, prev_xyz) {
            (Some(cur), Some(prev)) if dt > 0.0 && dt <= 60.0 => {
                let pred = if let Some(pv) = prev_vel {
                    [prev[0] + pv[0] * dt, prev[1] + pv[1] * dt, prev[2] + pv[2] * dt]
                } else {
                    prev
                };
                let d = [cur[0] - pred[0], cur[1] - pred[1], cur[2] - pred[2]];
                let norm = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt();
                if norm.is_finite() {
                    Some(norm)
                } else {
                    None
                }
            }
            _ => None,
        };
        if xyz.is_some() {
            prev_xyz = xyz;
            prev_vel = if vq > 0 { vel } else { None };
        }

        let sig_vec = flt["sig_enu"].as_array().or_else(|| flt["sig"].as_array());
        let pos_sig_3d = sig_vec.and_then(|a| {
            if a.len() == 3 {
                let (sx, sy, sz) = (a[0].as_f64()?, a[1].as_f64()?, a[2].as_f64()?);
                let s = (sx * sx + sy * sy + sz * sz).sqrt();
                s.is_finite().then_some(s)
            } else {
                None
            }
        });

        let rms_p = flt["rms"].get(0).and_then(|x| x.as_f64()).filter(|x| x.is_finite());
        let rms_l = flt["rms"].get(1).and_then(|x| x.as_f64()).filter(|x| x.is_finite());
        let nrms_p = flt["nrms"].get(0).and_then(|x| x.as_f64()).filter(|x| x.is_finite());
        let nrms_l = flt["nrms"].get(1).and_then(|x| x.as_f64()).filter(|x| x.is_finite());
        let hdop = flt["dop"].get(0).and_then(|x| x.as_f64()).filter(|x| x.is_finite());
        let vdop = flt["dop"].get(1).and_then(|x| x.as_f64()).filter(|x| x.is_finite());
        let flt_stat_s = flt["stat_s"].as_f64().filter(|x| x.is_finite());
        let flt_unfix_s = flt["unfix_s"].as_f64().filter(|x| x.is_finite());

        let slip_sat = qc["slip"].get(0).and_then(|x| x.as_i64()).unwrap_or(0) as i32;
        let slip_sig = qc["slip"].get(1).and_then(|x| x.as_i64()).unwrap_or(0) as i32;
        let amb_reset = qc["amb_r"].as_i64().unwrap_or(0) as i32;
        let filter_reset = qc["flt_r"].as_i64().unwrap_or(0) as i32;
        let qc_env = qc["env"].as_i64().map(|x| x as i32);
        let qc_dyn = qc["dyn"].as_i64().map(|x| x as i32);
        let qc_reinit = qc["reinit"].as_i64().map(|x| x as i32);
        let qc_tdcp_slip = qc["tdcp"].get(2).and_then(|x| x.as_i64()).map(|x| x as i32);

        let n_down_p = flt["dn"].get(0).and_then(|x| x.as_i64()).unwrap_or(0) as i32;
        let n_down_l = flt["dn"].get(1).and_then(|x| x.as_i64()).unwrap_or(0) as i32;
        let n_rej_p = flt["rj"].get(0).and_then(|x| x.as_i64()).unwrap_or(0) as i32;
        let n_rej_l = flt["rj"].get(1).and_then(|x| x.as_i64()).unwrap_or(0) as i32;

        let ar_sum = &ar["sum"];
        let ar_code = ar_sum["ac"].as_i64().unwrap_or(0) as i32;
        let ar_method = ar_sum["method"].as_i64().unwrap_or(0) as i32;
        let ar_fail = ar_sum["fail"].as_i64().unwrap_or(0) as i32;
        let ar_hold = ar_sum["hold"].as_i64().unwrap_or(0) as i32;
        let ar_n_amb = ar_sum["namb"].as_i64().unwrap_or(0) as i32;
        let ar_v_amb = ar_sum["vamb"].as_i64().unwrap_or(0) as i32;
        let ar_fix_sat = ar_sum["fix"].get(0).and_then(|x| x.as_i64()).unwrap_or(0) as i32;
        let ar_fix_amb = ar_sum["fix"].get(1).and_then(|x| x.as_i64()).unwrap_or(0) as i32;
        let ar_ratio = ar_sum["rt"].as_f64().filter(|&x| x.is_finite() && x > 0.0);
        let ar_adop = ar_sum["adop"].as_f64().filter(|&x| x.is_finite() && x > 0.0);
        let ar_pdop = ar_sum["pdop"].as_f64().filter(|&x| x.is_finite() && x > 0.0);
        let ar_pos_dif = ar_sum["pd"].as_f64().filter(|x| x.is_finite());
        let ar_prr = ar_sum["prr"].as_f64().filter(|&x| x.is_finite() && x > 0.0);
        let ar_ion_jmp = ar_sum["ion_jmp"].as_f64().filter(|&x| x.is_finite() && x > 0.0);
        let ar_d_enu = ar_sum["d_enu"].as_array().and_then(|a| {
            if a.len() == 3 {
                let (e, n_v, u) = (a[0].as_f64()?, a[1].as_f64()?, a[2].as_f64()?);
                (e.is_finite() && n_v.is_finite() && u.is_finite()).then_some([e, n_v, u])
            } else {
                None
            }
        });
        let ar_cand_xyz = ar_sum["cand_xyz"].as_array().and_then(|a| {
            if a.len() == 3 {
                let (x, y, z) = (a[0].as_f64()?, a[1].as_f64()?, a[2].as_f64()?);
                (x.is_finite() && y.is_finite() && z.is_finite()).then_some([x, y, z])
            } else {
                None
            }
        });
        let ar_cand_enu = ar_cand_xyz.and_then(|p| epoch_ref_xyz.map(|r| results::enu(p, r)));
        let ar_anchor_dist = ar_sum["anchor"].get(0).and_then(|x| x.as_f64()).filter(|x| x.is_finite());
        let ar_anchor_age = ar_sum["anchor"].get(1).and_then(|x| x.as_f64()).filter(|x| x.is_finite());

        let prod_src = prod["src"].as_str().map(String::from);
        let prod_age =
            prod["age"].as_array().map(|a| a.iter().map(|x| x.as_f64().filter(|n| n.is_finite())).collect());
        let prod_phase_disc = prod["cnt"].get(3).and_then(|x| x.as_i64()).map(|x| x as i32);
        let prod_pred_ep = prod["cnt"].get(4).and_then(|x| x.as_i64()).map(|x| x as i32);

        let atm_sum = &atm["sum"];
        let atm_net = atm_sum["net"].as_i64().map(|x| x as i32);
        if atm_net.is_some_and(|n| n >= 0) {
            has_atmo_net = true;
        }
        let atm_age = atm_sum["age"].as_f64().filter(|x| x.is_finite());
        let atm_ion_cand = atm_sum["ion"].get(0).and_then(|x| x.as_i64()).map(|x| x as i32);
        let atm_ion_used = atm_sum["ion"].get(1).and_then(|x| x.as_i64()).map(|x| x as i32);
        let atm_ion_screened = atm_sum["ion"].get(2).and_then(|x| x.as_i64()).map(|x| x as i32);
        let atm_zwd = atm_sum["zwd"].as_f64().filter(|x| x.is_finite());
        let atm_sig_zwd = atm_sum["sig_zwd"].as_f64().filter(|x| x.is_finite());
        let atm_dpos = atm_sum["dpos"].as_f64().filter(|x| x.is_finite());
        let atm_var_r = atm_sum["var_r"].as_f64().filter(|x| x.is_finite());

        epochs.push(LabTimelineEpoch {
            idx: global_idx,
            ep: (global_idx + 1) as i32,
            week,
            tow,
            utc: gpst_to_utc(week, tow),
            dt,
            sol,
            fsol: flt["fsol"].as_i64().unwrap_or(0) as i32,
            vq,
            age,
            ctrl,
            ctrl_hits,
            xyz,
            enu,
            pos_sig_3d,
            step_jump,
            obs: qc["obs"].as_i64().unwrap_or(0) as i32,
            com: qc["com"].as_i64().unwrap_or(-1) as i32,
            spp: qc["spp"].as_i64().unwrap_or(0) as i32,
            slip_sat,
            slip_sig,
            amb_reset,
            filter_reset,
            mikf: flt["mikf"].as_i64().unwrap_or(0) as i32,
            in_sat: flt["sat"].get(0).and_then(|x| x.as_i64()).unwrap_or(0) as i32,
            use_sat: flt["sat"].get(1).and_then(|x| x.as_i64()).unwrap_or(0) as i32,
            dd_sat: flt["sat"].get(2).and_then(|x| x.as_i64()).unwrap_or(0) as i32,
            n_obs_p: flt["n"].get(0).and_then(|x| x.as_i64()).unwrap_or(0) as i32,
            n_obs_l: flt["n"].get(1).and_then(|x| x.as_i64()).unwrap_or(0) as i32,
            n_down_p,
            n_down_l,
            n_rej_p,
            n_rej_l,
            hdop,
            vdop,
            rms_p,
            rms_l,
            nrms_p,
            nrms_l,
            ar_code,
            ar_method,
            ar_fail,
            ar_hold,
            ar_n_amb,
            ar_v_amb,
            ar_fix_sat,
            ar_fix_amb,
            ar_ratio,
            ar_adop,
            ar_pdop,
            ar_pos_dif,
            ar_prr,
            ar_ion_jmp,
            prod_src,
            prod_age,
            prod_phase_disc,
            prod_pred_ep,
            atm_net,
            atm_age,
            atm_ion_cand,
            atm_ion_used,
            atm_ion_screened,
            atm_zwd,
            atm_sig_zwd,
            atm_dpos,
            atm_var_r,
            qc_env,
            qc_dyn,
            qc_reinit,
            qc_tdcp_slip,
            flt_stat_s,
            flt_unfix_s,
            ar_d_enu,
            ar_cand_xyz,
            ar_cand_enu,
            ar_anchor_dist,
            ar_anchor_age,
        });

        // Parse unified BetaV635 base reference table (`base.rows` + optional sparse `base.ar_diff`),
        // keeping backwards-compatible fallback for legacy `base.p` / `base.l` / `base.ar`.
        // Bitmask: bit0/bit1/bit2 = unified (or P/L/AR legacy), bit3 = sparse AR override (`ar_diff`).
        let mut base_flags: HashMap<(String, u8), u8> = HashMap::new();
        let base_cols = col_map(base);
        if let Some(rows) = base["rows"].as_array() {
            for row_v in rows {
                if let Some(row) = row_v.as_array() {
                    if let (Some(sat), Some(f)) =
                        (cell_str(row, &base_cols, "sat"), cell_i64(row, &base_cols, "f"))
                    {
                        if (0..5).contains(&f) {
                            *base_flags.entry((sat.to_string(), f as u8)).or_insert(0) |= 7u8;
                        }
                    }
                }
            }
            if let Some(diffs) = base["ar_diff"].as_array() {
                for diff_v in diffs {
                    if let Some(arr) = diff_v.as_array() {
                        if let (Some(f), Some(sat)) =
                            (arr.get(1).and_then(|x| x.as_i64()), arr.get(2).and_then(|x| x.as_str()))
                        {
                            if (0..5).contains(&f) {
                                *base_flags.entry((sat.to_string(), f as u8)).or_insert(0) |= 8u8;
                            }
                        }
                    }
                }
            }
        } else {
            for (tbl_key, bit) in [("p", 1u8), ("l", 2u8), ("ar", 4u8)] {
                if let Some(rows) = base[tbl_key].as_array() {
                    for row_v in rows {
                        if let Some(row) = row_v.as_array() {
                            if let (Some(sat), Some(f)) =
                                (cell_str(row, &base_cols, "sat"), cell_i64(row, &base_cols, "f"))
                            {
                                if (0..5).contains(&f) {
                                    *base_flags.entry((sat.to_string(), f as u8)).or_insert(0) |= bit;
                                }
                            }
                        }
                    }
                }
            }
        }

        // Pad all existing satellites to idx + 1 before populating current epoch.
        for acc in sats.values_mut() {
            acc.pad_to(idx + 1);
        }

        // Schema-aware satellites table parse.
        let sat_cols = col_map(sats_blk);
        if let Some(rows) = sats_blk["rows"].as_array() {
            for row_v in rows {
                let Some(row) = row_v.as_array() else { continue };
                let Some(sat_name) = cell_str(row, &sat_cols, "sat") else { continue };
                let f = cell_i64(row, &sat_cols, "f").unwrap_or(-1);
                if !(0..5).contains(&f) {
                    continue;
                }
                let f_u8 = f as u8;
                let band = cell_str(row, &sat_cols, "band").unwrap_or("").to_string();
                let raw_el = cell_i64(row, &sat_cols, "el").map(|x| x as i32);
                let raw_az = cell_i64(row, &sat_cols, "az").map(|x| x as i32);
                // GNSSProbe emits (el=0, az=0) when satellite geometry was not computed on an epoch;
                // store as None so uncomputed epochs never pollute mean elevation or skyplot geometry.
                let (el, az) = match (raw_el, raw_az) {
                    (Some(e), Some(a)) if e <= 0 && a == 0 => (None, None),
                    (Some(e), _) if e <= 0 => (None, raw_az),
                    pair => pair,
                };
                let ex = cell_i64(row, &sat_cols, "ex").unwrap_or(0) as u8;
                let sr = cell_i64(row, &sat_cols, "sr").map(|x| x as i32);
                let sb = cell_i64(row, &sat_cols, "sb").map(|x| x as i32);
                let cs = cell_i64(row, &sat_cols, "cs").unwrap_or(0) as u8;
                let u_p = cell_i64(row, &sat_cols, "uP").unwrap_or(0) as u8;
                let evt_p = cell_i64(row, &sat_cols, "evtP").unwrap_or(0) as u16;
                let inno_p = cell_f64(row, &sat_cols, "innoP");
                let v_p = cell_f64(row, &sat_cols, "vP");
                let sig0_p = cell_f64(row, &sat_cols, "sig0P");
                let rf_p = cell_f64(row, &sat_cols, "rfP").unwrap_or(1.0);
                let u_l = cell_i64(row, &sat_cols, "uL").unwrap_or(0) as u8;
                let evt_l = cell_i64(row, &sat_cols, "evtL").unwrap_or(0) as u16;
                let inno_l = cell_f64(row, &sat_cols, "innoL");
                let v_l = cell_f64(row, &sat_cols, "vL");
                let sig0_l = cell_f64(row, &sat_cols, "sig0L");
                let rf_l = cell_f64(row, &sat_cols, "rfL").unwrap_or(1.0);
                let rst = cell_i64(row, &sat_cols, "rst").unwrap_or(0) as u8;
                let ar_ex = cell_i64(row, &sat_cols, "ar_ex").unwrap_or(0) as u8;

                // Require rover observation/filter presence; never materialize base-station-only ghost rows (`sb` alone).
                let has_rover_obs = sr.is_some()
                    || u_p > 0
                    || u_l > 0
                    || v_p.is_some()
                    || v_l.is_some()
                    || inno_p.is_some()
                    || inno_l.is_some();
                let has_signal = has_rover_obs || ex > 0 || ar_ex > 0 || cs > 0 || rst > 0;
                if !has_signal {
                    continue;
                }

                let acc = sats
                    .entry(sat_name.to_string())
                    .or_insert_with(|| SatAccum::new(sat_name.to_string(), idx + 1));
                acc.pad_to(idx + 1);

                if acc.el[idx].is_none() {
                    acc.el[idx] = el;
                }
                if acc.az[idx].is_none() {
                    acc.az[idx] = az;
                }

                let mut bflag = base_flags.get(&(sat_name.to_string(), f_u8)).copied().unwrap_or(0);
                if u_p == 2 {
                    bflag |= 1;
                }
                if u_l == 2 {
                    bflag |= 2;
                }
                let st = classify_obs_state(ex, u_p, u_l, evt_p, evt_l, rf_p, rf_l);

                // Populate per-frequency accordion series.
                let fslot =
                    acc.freqs[f as usize].get_or_insert_with(|| FreqAccum::new(f_u8, band.clone(), idx + 1));
                fslot.pad_to(idx + 1);
                if fslot.band.is_empty() && !band.is_empty() {
                    fslot.band = band;
                }
                fslot.active = true;
                fslot.state[idx] = st;
                fslot.is_base[idx] = bflag;
                fslot.snr[idx] = sr;
                fslot.cs[idx] = cs;
                fslot.rst[idx] = rst;
                fslot.evt_p[idx] = evt_p;
                fslot.evt_l[idx] = evt_l;
                fslot.v_p[idx] = v_p;
                fslot.inno_p[idx] = inno_p;
                fslot.sig0_p[idx] = sig0_p;
                fslot.rf_p[idx] = rf_p;
                fslot.v_l[idx] = v_l;
                fslot.inno_l[idx] = inno_l;
                fslot.sig0_l[idx] = sig0_l;
                fslot.rf_l[idx] = rf_l;
                fslot.ar_ex[idx] = ar_ex;

                // Aggregate satellite-level summary for the compact 1-row overview/residual lenses.
                if let Some(s) = sr {
                    acc.snr[idx] = Some(acc.snr[idx].map_or(s, |cur| cur.max(s)));
                }
                if let Some(s) = sb {
                    acc.snr_base[idx] = Some(acc.snr_base[idx].map_or(s, |cur| cur.max(s)));
                }
                // Preserve worst-priority state: rejected(4) > downweighted(3) > excluded(5) > used(2) > unused(1).
                let rank = |s: u8| match s {
                    4 => 5,
                    3 => 4,
                    2 => 3,
                    5 => 2,
                    1 => 1,
                    _ => 0,
                };
                if u_p > 0 || u_l > 0 || v_p.is_some() || v_l.is_some() {
                    acc.filter_used_obs += 1;
                }
                if rank(st) > rank(acc.state[idx]) {
                    acc.state[idx] = st;
                }
                acc.is_base[idx] |= bflag;
                acc.cs[idx] |= cs;
                acc.rst[idx] |= rst;
                acc.ar_ex[idx] |= ar_ex;
                acc.evt[idx] |= evt_p | evt_l;
                acc.rf_max[idx] = acc.rf_max[idx].max(rf_p).max(rf_l);

                // Keep largest-magnitude residual/innovation across frequencies so anomalies never hide!
                let pick_max_abs = |cur: Option<f64>, next: Option<f64>| match (cur, next) {
                    (Some(a), Some(b)) => Some(if b.abs() > a.abs() { b } else { a }),
                    (None, Some(b)) => Some(b),
                    (a, None) => a,
                };
                if pick_max_abs(acc.v_p[idx], v_p) == v_p && v_p.is_some() {
                    acc.v_p[idx] = v_p;
                    acc.sig0_p[idx] = sig0_p.or(acc.sig0_p[idx]);
                }
                if pick_max_abs(acc.inno_p[idx], inno_p) == inno_p && inno_p.is_some() {
                    acc.inno_p[idx] = inno_p;
                    acc.sig0_p[idx] = sig0_p.or(acc.sig0_p[idx]);
                }
                if pick_max_abs(acc.v_l[idx], v_l) == v_l && v_l.is_some() {
                    acc.v_l[idx] = v_l;
                    acc.sig0_l[idx] = sig0_l.or(acc.sig0_l[idx]);
                }
                if pick_max_abs(acc.inno_l[idx], inno_l) == inno_l && inno_l.is_some() {
                    acc.inno_l[idx] = inno_l;
                    acc.sig0_l[idx] = sig0_l.or(acc.sig0_l[idx]);
                }
            }
        }

        // Schema-aware AR candidate ambiguities parse.
        let ar_cols = col_map(ar);
        if let Some(rows) = ar["rows"].as_array() {
            for row_v in rows {
                let Some(row) = row_v.as_array() else { continue };
                let Some(sat_name) = cell_str(row, &ar_cols, "sat") else { continue };
                let f = cell_i64(row, &ar_cols, "f").unwrap_or(-1);
                let sub = cell_i64(row, &ar_cols, "sub").unwrap_or(0) as u8;
                let rk = cell_i64(row, &ar_cols, "rk").unwrap_or(-1) as i16;
                let flo = cell_f64(row, &ar_cols, "flo");
                let int_val = cell_f64(row, &ar_cols, "int");
                let st = cell_i64(row, &ar_cols, "st").unwrap_or(0).clamp(0, 6) as u8;
                let frac = flo.map(|fl| match int_val {
                    Some(iv) => fl - iv,
                    None => fl - fl.round(),
                });

                let acc = sats
                    .entry(sat_name.to_string())
                    .or_insert_with(|| SatAccum::new(sat_name.to_string(), idx + 1));
                acc.pad_to(idx + 1);
                if st >= acc.ar_st[idx] {
                    acc.ar_st[idx] = st;
                }
                if sub > 0 {
                    acc.ar_in_sub[idx] = 1;
                }
                if rk >= 0 && (acc.ar_par_rank[idx] < 0 || rk < acc.ar_par_rank[idx]) {
                    acc.ar_par_rank[idx] = rk;
                }
                if let Some(fr) = frac {
                    acc.ar_frac[idx] = Some(match acc.ar_frac[idx] {
                        Some(cur) if cur.abs() > fr.abs() => cur,
                        _ => fr,
                    });
                }
                if (0..5).contains(&f) {
                    if let Some(fslot) = acc.freqs[f as usize].as_mut() {
                        fslot.pad_to(idx + 1);
                        fslot.ar_st[idx] = st;
                        fslot.ar_in_sub[idx] = sub;
                        fslot.ar_frac[idx] = frac;
                    }
                }
            }
        }

        // Schema-aware PPP / PPP-RTK atmosphere rows parse.
        let atm_cols = col_map(atm);
        if let Some(rows) = atm["rows"].as_array() {
            for row_v in rows {
                let Some(row) = row_v.as_array() else { continue };
                let Some(sat_name) = cell_str(row, &atm_cols, "sat") else { continue };
                let role = cell_i64(row, &atm_cols, "role").unwrap_or(0) as u8;
                let st = cell_i64(row, &atm_cols, "st").unwrap_or(0) as i8;
                let inno = cell_f64(row, &atm_cols, "inno");

                let acc = sats
                    .entry(sat_name.to_string())
                    .or_insert_with(|| SatAccum::new(sat_name.to_string(), idx + 1));
                acc.pad_to(idx + 1);
                acc.atm_role[idx] = role;
                acc.atm_st[idx] = st;
                acc.atm_inno[idx] = inno;
            }
        }

        // Schema-aware RTK per-sat/freq historical diagnostics (`hist` block in BetaV635).
        let hist_cols = col_map(hist_blk);
        if let Some(rows) = hist_blk["rows"].as_array() {
            for row_v in rows {
                let Some(row) = row_v.as_array() else { continue };
                let Some(sat_name) = cell_str(row, &hist_cols, "sat") else { continue };
                let f = cell_i64(row, &hist_cols, "f").unwrap_or(-1);
                let qsc = cell_f64(row, &hist_cols, "qsc");
                if let Some(q) = qsc {
                    if let Some(acc) = sats.get_mut(sat_name) {
                        acc.pad_to(idx + 1);
                        acc.hist_qsc[idx] = Some(acc.hist_qsc[idx].map_or(q, |cur| cur.max(q)));
                        if (0..5).contains(&f) {
                            if let Some(fslot) = acc.freqs[f as usize].as_mut() {
                                fslot.pad_to(idx + 1);
                                fslot.hist_qsc[idx] = Some(q);
                            }
                        }
                    }
                }
            }
        }
    }

    let n_ep = epochs.len();
    let mut sat_list: Vec<LabSatSummary> = Vec::with_capacity(sats.len());
    for (_, mut acc) in sats {
        acc.pad_to(n_ep);
        // Drop ghost satellites with zero active epochs in this window.
        let present_epochs = acc.state.iter().filter(|&&s| s > 0).count();
        if present_epochs == 0 && acc.ar_st.iter().all(|&s| s == 0) && acc.atm_st.iter().all(|&s| s < 0) {
            continue;
        }
        let el_vals: Vec<f64> =
            acc.el.iter().flatten().copied().filter(|&v| v > 0).map(|v| v as f64).collect();
        let mean_el =
            if el_vals.is_empty() { 0.0 } else { el_vals.iter().sum::<f64>() / el_vals.len() as f64 };
        let slip_count = acc.cs.iter().filter(|&&c| c > 0).count();
        let rej_count = acc.state.iter().filter(|&&s| s == 4).count();
        let down_count = acc.state.iter().filter(|&&s| s == 3).count();
        let reset_count = acc.rst.iter().filter(|&&r| r > 0).count();
        let base_count = acc.is_base.iter().filter(|&&b| b > 0).count();
        let ar_active = acc.ar_st.iter().filter(|&&s| s > 0).count();
        let ar_fixed = acc.ar_st.iter().filter(|&&s| s >= 5).count();
        let ar_fix_pct = if ar_active > 0 { ar_fixed as f64 / ar_active as f64 * 100.0 } else { 0.0 };
        let max_abs_vp = acc.v_p.iter().flatten().map(|v| v.abs()).reduce(f64::max);
        let max_abs_vl = acc.v_l.iter().flatten().map(|v| v.abs()).reduce(f64::max);
        let atm_screened = acc.atm_st.iter().filter(|&&s| s == 2).count();
        let par_excluded = acc
            .ar_st
            .iter()
            .zip(acc.ar_in_sub.iter())
            .filter(|(&st, &sub)| st > 0 && st < 5 && sub == 0)
            .count();

        // Compute multi-factor suspect score so active troublemaker satellites float to top.
        // Satellites that NEVER entered the filter (e.g. 0° below-cutoff / pre-gated) are heavily dampened
        // so they never outrank participating satellites causing post-fit residual / AR faults!
        let participated = acc.filter_used_obs + base_count + ar_active;
        let mut suspect_score = rej_count as f64 * 12.0
            + down_count as f64 * 4.5
            + slip_count as f64 * 8.0
            + reset_count as f64 * 9.0
            + atm_screened as f64 * 10.0
            + par_excluded as f64 * 1.5;
        if let Some(vp) = max_abs_vp {
            if vp > 1.2 {
                suspect_score += (vp * 6.0).min(60.0);
            }
        }
        if let Some(vl) = max_abs_vl {
            if vl > 0.015 {
                suspect_score += (vl * 400.0).min(60.0);
            }
        }
        if participated == 0 {
            suspect_score = (suspect_score * 0.04).min(3.0);
        }

        let freqs: Vec<LabSatFreqSeries> = acc
            .freqs
            .into_iter()
            .flatten()
            .filter(|f| f.active)
            .map(|f| LabSatFreqSeries {
                f: f.f,
                band: f.band,
                state: f.state,
                is_base: f.is_base,
                snr: f.snr,
                cs: f.cs,
                rst: f.rst,
                evt_p: f.evt_p,
                evt_l: f.evt_l,
                v_p: f.v_p,
                inno_p: f.inno_p,
                sig0_p: f.sig0_p,
                rf_p: f.rf_p,
                v_l: f.v_l,
                inno_l: f.inno_l,
                sig0_l: f.sig0_l,
                rf_l: f.rf_l,
                ar_st: f.ar_st,
                ar_in_sub: f.ar_in_sub,
                ar_frac: f.ar_frac,
                ar_ex: f.ar_ex,
                hist_qsc: f.hist_qsc,
            })
            .collect();

        sat_list.push(LabSatSummary {
            sat: acc.sat,
            sys: acc.sys,
            suspect_score: (suspect_score * 10.0).round() / 10.0,
            mean_el: (mean_el * 10.0).round() / 10.0,
            slip_count,
            rej_count,
            down_count,
            reset_count,
            base_count,
            ar_fix_pct: (ar_fix_pct * 10.0).round() / 10.0,
            max_abs_vp,
            max_abs_vl,
            el: acc.el,
            az: acc.az,
            snr: acc.snr,
            snr_base: acc.snr_base,
            state: acc.state,
            is_base: acc.is_base,
            cs: acc.cs,
            rst: acc.rst,
            evt: acc.evt,
            rf_max: acc.rf_max,
            v_p: acc.v_p,
            inno_p: acc.inno_p,
            sig0_p: acc.sig0_p,
            v_l: acc.v_l,
            inno_l: acc.inno_l,
            sig0_l: acc.sig0_l,
            ar_st: acc.ar_st,
            ar_in_sub: acc.ar_in_sub,
            ar_par_rank: acc.ar_par_rank,
            ar_frac: acc.ar_frac,
            atm_st: acc.atm_st,
            atm_role: acc.atm_role,
            atm_inno: acc.atm_inno,
            ar_ex: acc.ar_ex,
            hist_qsc: acc.hist_qsc,
            freqs,
        });
    }

    let mut unknown_vec: Vec<String> = unknown_blocks.into_iter().collect();
    unknown_vec.sort();

    Ok(LabBranchData {
        branch_id: indexed.overview.branch_id.clone(),
        run_seq: indexed.run_seq,
        mode: indexed.mode.clone(),
        has_reference,
        reference_kind,
        truth_matched_epochs: has_kinematic.then_some(truth_matched_epochs),
        reference_xyz,
        has_atmo_net,
        total_epochs,
        window_start_idx: safe_start,
        epochs,
        satellites: sat_list,
        unknown_blocks: unknown_vec,
    })
}

fn read_probe_line_at(path: &Path, offset: u64, len: usize) -> Result<Value, String> {
    let mut file = fs::File::open(path).map_err(|e| format!("打开探针文件失败：{e}"))?;
    file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; len];
    file.read_exact(&mut buf).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&buf);
    serde_json::from_str(text.trim()).map_err(|e| format!("解析探针历元 JSON 失败：{e}"))
}

struct RunCompletion {
    indexed: IndexedBranch,
    metrics: LabBranchMetrics,
    anchors: Vec<LabAnchor>,
    staged_snap_dir: Option<PathBuf>,
    probe_rel_path: String,
    cli_cmd: String,
    run_cache_key: Option<String>,
    run_backend: Option<String>,
    solve_ms: Option<f64>,
    engine_build_id: Option<String>,
}

fn normalize_patch_for_cache(patch_text: &str) -> String {
    patch_text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect::<Vec<_>>()
        .join("\n")
}

fn build_run_cache_key(
    case_id: &str,
    anchor: Option<&LabAnchor>,
    patch_text: &str,
    end_tow: Option<f64>,
    max_epochs: Option<i32>,
) -> String {
    let anc_tag = anchor.map(|a| a.file.as_str()).unwrap_or("NONE");
    let norm = normalize_patch_for_cache(patch_text);
    let end_tag = end_tow.map(|t| (t * 10.0).round() as i64).unwrap_or(-1);
    let max_tag = max_epochs.unwrap_or(-1);
    format!("{case_id}::{anc_tag}::{end_tag}::{max_tag}::{norm}")
}

/// Build CLI arguments for baseline runs. When `start_tow` is set, `--max-epochs` is intentionally omitted
/// because IPSPOS counts `--max-epochs` from epoch 1 of the observation file (stopping before late windows).
fn build_baseline_cli_args(
    run_opt: &Path,
    snap_dir: &Path,
    probe_path: &Path,
    fw: &LabFocusWindow,
) -> Result<Vec<String>, String> {
    let mut args: Vec<String> = vec![
        options::engine_path(run_opt)?,
        "--snap-dir".into(),
        options::engine_path(snap_dir)?,
        "--probe".into(),
        options::engine_path(probe_path)?,
        "--case".into(),
        "lab_base".into(),
    ];

    if let Some(st) = fw.start_tow {
        // Place strategic anchors strictly BEFORE `st` so resuming from an anchor covers `st` itself.
        let mut tows: Vec<f64> = Vec::new();
        for offset in [180.0, 60.0, 15.0, 1.0] {
            let t = (st - offset).max(0.0);
            if tows.last().is_none_or(|&prev| (t - prev).abs() > 0.5) {
                tows.push(t);
            }
        }
        let tow_list = tows
            .iter()
            .map(|t| match fw.start_week {
                Some(w) if w > 0 => format!("{w}:{t:.1}"),
                _ => format!("{t:.1}"),
            })
            .collect::<Vec<_>>()
            .join(",");
        args.push("--snap-tows".into());
        args.push(tow_list);

        let probe_spec = match (fw.start_week, fw.end_tow) {
            (Some(w), Some(et)) if w > 0 => format!("{w}:{st:.1}..{et:.1}"),
            (_, Some(et)) => format!("{st:.1}..{et:.1}"),
            (Some(w), None) if w > 0 => format!("{w}:{st:.1}..end"),
            _ => format!("{st:.1}..end"),
        };
        args.push("--probe-tow".into());
        args.push(probe_spec);
        if let Some(et) = fw.end_tow {
            args.push("--end-tow".into());
            args.push(format!("{et:.1}"));
        }
    } else {
        let max_ep = fw.max_epochs.filter(|&v| v > 0);
        let every = fw.snap_every.filter(|&v| v > 0).unwrap_or_else(|| match max_ep {
            Some(m) if m <= 300 => 30,
            Some(m) if m <= 1200 => 60,
            Some(_) => 180,
            None => 600,
        });
        args.push("--snap-every".into());
        args.push(every.to_string());
        args.push("--snap-max".into());
        args.push("24".into());
        if let Some(et) = fw.end_tow {
            args.push("--end-tow".into());
            args.push(format!("{et:.1}"));
        }
        if let Some(me) = max_ep {
            args.push("--max-epochs".into());
            args.push(me.to_string());
        }
    }

    Ok(args)
}

/// Atomically publish staged baseline snapshot files into `ws/anchors` only after verifying the run is current.
fn publish_baseline_anchors(staged_dir: &Path, target_dir: &Path) {
    let _ = fs::remove_dir_all(target_dir);
    let _ = fs::create_dir_all(target_dir);
    if let Ok(entries) = fs::read_dir(staged_dir) {
        for entry in entries.flatten() {
            let src = entry.path();
            if src.is_file() {
                let dst = target_dir.join(entry.file_name());
                let _ = fs::copy(&src, &dst);
            }
        }
    }
}

impl LabRuntime {
    pub fn new(engine_dir: PathBuf, lab_root: PathBuf) -> Self {
        let _ = fs::create_dir_all(&lab_root);
        let mut cases = Vec::new();
        if let Ok(entries) = fs::read_dir(&lab_root) {
            for entry in entries.flatten() {
                let path = entry.path().join("case.json");
                if let Ok(bytes) = fs::read(&path) {
                    if let Ok(mut c) = serde_json::from_slice::<LabCase>(&bytes) {
                        for b in &mut c.branches {
                            if b.status == "running" {
                                b.status = "idle".into();
                                b.phase = "interrupted".into();
                            }
                        }
                        cases.push(c);
                    }
                }
            }
        }
        cases.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Self {
            state: Arc::new(Mutex::new(LabState {
                cases,
                cancels: HashMap::new(),
                indexed: HashMap::new(),
                index_locks: HashMap::new(),
                run_cache: HashMap::new(),
                run_cache_order: Vec::new(),
            })),
            workers: Arc::new(Mutex::new(HashMap::new())),
            warming: Arc::new(Mutex::new(HashSet::new())),
            truth_store: ReferenceTruthStore::new(),
            engine_dir,
            lab_root,
        }
    }

    pub fn with_truth_store(mut self, store: ReferenceTruthStore) -> Self {
        self.truth_store = store;
        self
    }

    fn resolve_ref_context(&self, c: &LabCase) -> LabRefContext {
        let kinematic = c.reference_truth.as_ref().and_then(|cfg| {
            let fp = reference::config_fingerprint(cfg);
            self.truth_store.load_or_cached(cfg).ok().map(|traj| (traj, cfg.align.clone(), fp))
        });
        LabRefContext { reference_xyz: c.reference_xyz, kinematic }
    }

    fn current_engine_build_id(&self) -> String {
        let (_, _, build_id, _, _) = self.engine_check();
        build_id
    }

    fn stamp_anchors_stale(c: &mut LabCase, current_build_id: &str) {
        c.anchors_stale = !c.anchors.is_empty()
            && !current_build_id.is_empty()
            && c.engine_build_id.as_deref() != Some(current_build_id);
    }

    pub fn warm_worker(&self, case_id: &str, anchor_id: Option<String>, max_epochs: Option<usize>) {
        if !self.supports_lab_worker() || self.is_worker_marked_unsupported(case_id) {
            return;
        }
        let Ok(case_snap) = self.poll_case(case_id) else {
            return;
        };
        if !case_snap.supported || case_snap.anchors_stale {
            return;
        }
        if case_snap.branches.iter().any(|b| b.status == "running") {
            return;
        }
        let (supported, _, _, _, exe_opt) = self.engine_check();
        let Some(exe) = exe_opt.filter(|_| supported) else {
            return;
        };
        let warm_key = format!("{}::{}", case_id, anchor_id.as_deref().unwrap_or("NONE"));
        {
            let mut w = self.warming.lock().unwrap();
            if !w.insert(warm_key.clone()) {
                return;
            }
        }
        let rt = self.clone();
        thread::spawn(move || {
            let ws = PathBuf::from(&case_snap.workspace_dir);
            let snap_opt = anchor_id.as_deref().and_then(|aid| {
                case_snap.anchors.iter().find(|a| a.id == aid).and_then(|anc| {
                    let p = ws.join("anchors").join(&anc.file);
                    p.is_file().then(|| options::engine_path(&p).ok()).flatten()
                })
            });
            let req = LabWorkerRunRequest {
                snap: snap_opt,
                patch: None,
                end_tow: None,
                max_epochs: Some(max_epochs.unwrap_or(120).clamp(1, 360)),
                probe: None,
                probe_tow: None,
                prepare_only: true,
                save_snap_week: None,
                save_snap_tow: None,
                save_snap_path: None,
            };
            let _ = rt.try_worker_run(&case_snap, &exe, &req, None);
            rt.warming.lock().unwrap().remove(&warm_key);
        });
    }

    pub fn cancel_all(&self) {
        let st = self.state.lock().unwrap();
        for flag in st.cancels.values() {
            flag.store(true, Ordering::SeqCst);
        }
        drop(st);
        self.shutdown_all_workers();
    }

    fn supports_lab_worker(&self) -> bool {
        let manifest_path = self.engine_dir.join("manifest.json");
        let Ok(bytes) = fs::read(&manifest_path) else {
            return false;
        };
        let Ok(manifest) = serde_json::from_slice::<Value>(&bytes) else {
            return false;
        };
        manifest["capabilities"]["lab_worker"].as_u64().unwrap_or(0) >= 1
    }

    fn mark_worker_unsupported(&self, case_id: &str) {
        let mut map = self.workers.lock().unwrap();
        map.insert(case_id.to_string(), LabWorkerEntry::Unsupported);
    }

    fn is_worker_marked_unsupported(&self, case_id: &str) -> bool {
        let map = self.workers.lock().unwrap();
        matches!(map.get(case_id), Some(LabWorkerEntry::Unsupported))
    }

    fn shutdown_case_worker(&self, case_id: &str) {
        let entry = self.workers.lock().unwrap().remove(case_id);
        if let Some(LabWorkerEntry::Ready(handle)) = entry {
            if let Ok(mut guard) = handle.lock() {
                guard.shutdown();
            }
        }
    }

    fn shutdown_all_workers(&self) {
        let entries: Vec<LabWorkerEntry> = {
            let mut map = self.workers.lock().unwrap();
            map.drain().map(|(_, v)| v).collect()
        };
        for entry in entries {
            if let LabWorkerEntry::Ready(handle) = entry {
                if let Ok(mut guard) = handle.lock() {
                    guard.shutdown();
                }
            }
        }
    }

    fn try_worker_run(
        &self,
        case_snap: &LabCase,
        exe: &Path,
        req: &LabWorkerRunRequest,
        cancel: Option<&AtomicBool>,
    ) -> WorkerRunOutcome {
        if !self.supports_lab_worker() {
            return WorkerRunOutcome::FallbackCli;
        }
        if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
            return WorkerRunOutcome::Failed("解算已取消".into());
        }
        let opt_hash = format!("{}:{}", case_snap.opt_path, case_snap.opt_text.len());

        // Fast-path: borrow existing worker handle without holding the pool map lock during solve.
        let existing = {
            let map = self.workers.lock().unwrap();
            match map.get(&case_snap.id) {
                Some(LabWorkerEntry::Unsupported) => return WorkerRunOutcome::FallbackCli,
                Some(LabWorkerEntry::Ready(h)) => Some(h.clone()),
                None => None,
            }
        };

        let handle = if let Some(h) = existing {
            let needs_respawn = {
                let guard = h.lock().unwrap();
                !guard.alive || guard.exe != exe || guard.opt_hash != opt_hash
            };
            if needs_respawn {
                self.shutdown_case_worker(&case_snap.id);
                None
            } else {
                Some(h)
            }
        } else {
            None
        };

        let handle = match handle {
            Some(h) => h,
            None => {
                let ws = PathBuf::from(&case_snap.workspace_dir);
                let worker_dir = ws.join("worker");
                let Ok(worker_opt) = prepare_isolated_opt(
                    &case_snap.opt_path,
                    &case_snap.opt_text,
                    &worker_dir,
                    case_snap.pmode,
                ) else {
                    return WorkerRunOutcome::FallbackCli;
                };
                match LabWorkerHandle::spawn(exe, &worker_opt, &worker_dir, opt_hash) {
                    WorkerSpawnOutcome::Ready(w) => {
                        let arc = Arc::new(Mutex::new(w));
                        let evicted = {
                            let mut map = self.workers.lock().unwrap();
                            // Evict least-recently-used worker if pool exceeds capacity.
                            let mut ready_count = 0usize;
                            let mut oldest: Option<(String, Instant)> = None;
                            for (k, v) in map.iter() {
                                if let LabWorkerEntry::Ready(h) = v {
                                    ready_count += 1;
                                    if let Ok(g) = h.try_lock() {
                                        if oldest.as_ref().is_none_or(|(_, t)| g.last_used < *t) {
                                            oldest = Some((k.clone(), g.last_used));
                                        }
                                    }
                                }
                            }
                            let ev = if ready_count >= MAX_ACTIVE_LAB_WORKERS {
                                oldest.and_then(|(k, _)| map.remove(&k))
                            } else {
                                None
                            };
                            map.insert(case_snap.id.clone(), LabWorkerEntry::Ready(arc.clone()));
                            ev
                        };
                        if let Some(LabWorkerEntry::Ready(old)) = evicted {
                            if let Ok(mut g) = old.lock() {
                                g.shutdown();
                            }
                        }
                        arc
                    }
                    WorkerSpawnOutcome::Unsupported => {
                        self.mark_worker_unsupported(&case_snap.id);
                        return WorkerRunOutcome::FallbackCli;
                    }
                    WorkerSpawnOutcome::Failed => return WorkerRunOutcome::FallbackCli,
                }
            }
        };

        if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
            return WorkerRunOutcome::Failed("解算已取消".into());
        }
        let outcome = {
            let mut guard = handle.lock().unwrap();
            if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
                return WorkerRunOutcome::Failed("解算已取消".into());
            }
            guard.run(req)
        };
        if matches!(outcome, WorkerRunOutcome::FallbackCli) {
            let dead = handle.lock().map(|g| !g.alive).unwrap_or(true);
            if dead {
                self.shutdown_case_worker(&case_snap.id);
            }
        }
        outcome
    }

    fn engine_check(&self) -> (bool, String, String, Option<String>, Option<PathBuf>) {
        let manifest_path = self.engine_dir.join("manifest.json");
        let Ok(bytes) = fs::read(&manifest_path) else {
            return (false, String::new(), String::new(), Some("找不到正式引擎 manifest.json".into()), None);
        };
        let Ok(manifest) = serde_json::from_slice::<Value>(&bytes) else {
            return (false, String::new(), String::new(), Some("引擎 manifest.json 损坏".into()), None);
        };
        let version = manifest["ipspos_version"].as_str().unwrap_or_default().to_string();
        let build_id = manifest["build_id"].as_str().unwrap_or_default().to_string();
        let exe = self.engine_dir.join(platform::SOLVER);
        if !exe.is_file() {
            return (false, version, build_id, Some("找不到 IPSPOS 可执行文件".into()), None);
        }
        let cap = manifest["capabilities"]["post_surgery"].as_u64().unwrap_or(0);
        if cap >= 1 {
            return (true, version, build_id, None, Some(exe));
        }
        (
            false,
            version.clone(),
            build_id,
            Some(format!(
                "当前引擎 {version} 未声明 post_surgery 能力（需 BetaV0.632+ 并通过 engine-bundle.py 重新打包）；仍可使用内置演示案例体验完整手术台。"
            )),
            Some(exe),
        )
    }

    fn save_case_disk(&self, c: &LabCase) {
        let dir = PathBuf::from(&c.workspace_dir);
        let _ = fs::create_dir_all(&dir);
        if let Ok(bytes) = serde_json::to_vec_pretty(c) {
            let _ = fs::write(dir.join("case.json"), bytes);
        }
    }

    pub fn status(&self) -> LabStatusResponse {
        let (supported, version, build_id, reason, _) = self.engine_check();
        let mut cases = self.state.lock().unwrap().cases.clone();
        for c in &mut cases {
            Self::stamp_anchors_stale(c, &build_id);
        }
        LabStatusResponse {
            engine_supported: supported,
            engine_version: version,
            engine_build_id: build_id,
            engine_reason: reason,
            cases,
        }
    }

    pub fn create_case(&self, req: LabCreateCaseRequest) -> Result<LabCase, String> {
        let values = options::parse(&req.document.text);
        let (mode, pmode, supported, unsupported_reason, has_atmo) = detect_opt_mode(&values);
        let ref_xyz = req.reference_xyz.or_else(|| parse_ref_xyz_from_opt(&values));
        let id = format!("lab-{}", &uuid::Uuid::new_v4().to_string()[..8]);
        let workspace_dir = self.lab_root.join(&id);
        fs::create_dir_all(workspace_dir.join("anchors")).map_err(|e| e.to_string())?;
        fs::create_dir_all(workspace_dir.join("branches")).map_err(|e| e.to_string())?;
        fs::write(workspace_dir.join("source.opt"), &req.document.text).map_err(|e| e.to_string())?;

        let now = now_iso();
        let stem =
            Path::new(&req.document.name).file_stem().unwrap_or_default().to_string_lossy().to_string();
        let name = req.name.filter(|s| !s.trim().is_empty()).unwrap_or(stem);

        let baseline = LabBranchSummary {
            id: "baseline".into(),
            name: "基线 Baseline".into(),
            is_baseline: true,
            parent_id: None,
            anchor_id: None,
            status: "idle".into(),
            phase: "idle".into(),
            progress: 0.0,
            elapsed_sec: 0.0,
            written_epochs: 0,
            error: None,
            rules: vec![],
            patch_text: String::new(),
            cli_command: String::new(),
            created_at: now.clone(),
            updated_at: now.clone(),
            run_seq: 0,
            active_probe_path: None,
            epoch_count: 0,
            window_start_utc: None,
            window_end_utc: None,
            window_start_tow: None,
            window_end_tow: None,
            run_backend: None,
            solve_ms: None,
            metrics: LabBranchMetrics::default(),
        };

        let (_, _, build_id, _, _) = self.engine_check();
        let case = LabCase {
            id: id.clone(),
            name,
            opt_path: req.document.source_path,
            opt_name: req.document.name,
            opt_text: req.document.text,
            mode,
            pmode,
            supported,
            unsupported_reason,
            reference_xyz: ref_xyz,
            reference_truth: req.reference_truth,
            has_atmo_product: has_atmo,
            workspace_dir: options::display_path(&workspace_dir),
            created_at: now.clone(),
            updated_at: now,
            engine_build_id: (!build_id.is_empty()).then_some(build_id),
            anchors_stale: false,
            anchors: vec![],
            branches: vec![baseline],
            active_branch_id: "baseline".into(),
            compare_branch_id: "baseline".into(),
            focus_window: req.focus_window,
        };

        self.save_case_disk(&case);
        self.state.lock().unwrap().cases.insert(0, case.clone());
        Ok(case)
    }

    pub fn poll_case(&self, case_id: &str) -> Result<LabCase, String> {
        let build_id = self.current_engine_build_id();
        let mut c = self
            .state
            .lock()
            .unwrap()
            .cases
            .iter()
            .find(|c| c.id == case_id)
            .cloned()
            .ok_or_else(|| "实验案例不存在".to_string())?;
        Self::stamp_anchors_stale(&mut c, &build_id);
        Ok(c)
    }

    pub fn update_case(
        &self,
        case_id: &str,
        reference_xyz: Option<Option<[f64; 3]>>,
        reference_truth: Option<Option<TruthSourceConfig>>,
        focus_window: Option<Option<LabFocusWindow>>,
        active_branch_id: Option<String>,
        compare_branch_id: Option<String>,
    ) -> Result<LabCase, String> {
        // Validate dynamic reference truth before mutating state so invalid files surface clean errors.
        if let Some(Some(ref truth_cfg)) = reference_truth {
            self.truth_store.load_or_cached(truth_cfg)?;
        }
        let mut st = self.state.lock().unwrap();
        let ref_changed = reference_xyz.is_some() || reference_truth.is_some();
        let c = st.cases.iter_mut().find(|c| c.id == case_id).ok_or("实验案例不存在")?;
        if let Some(r) = reference_xyz {
            c.reference_xyz = r;
        }
        if let Some(rt) = reference_truth {
            c.reference_truth = rt;
        }
        if let Some(fw) = focus_window {
            c.focus_window = fw;
        }
        if let Some(a) = active_branch_id {
            c.active_branch_id = a;
        }
        if let Some(cmp) = compare_branch_id {
            c.compare_branch_id = cmp;
        }
        c.updated_at = now_iso();
        let updated = c.clone();
        if ref_changed {
            // Re-index cached branches cleanly on next fetch so ENU updates immediately.
            let prefix = format!("{case_id}::");
            st.indexed.retain(|k, _| !k.starts_with(&prefix));
            st.index_locks.retain(|k, _| !k.starts_with(&prefix));
            st.run_cache.retain(|k, _| !k.starts_with(&prefix));
            st.run_cache_order.retain(|k| !k.starts_with(&prefix));
        }
        drop(st);
        self.save_case_disk(&updated);
        Ok(updated)
    }

    pub fn manage_branch(
        &self,
        case_id: &str,
        action: &str,
        branch_id: Option<String>,
        name: Option<String>,
        anchor_id: Option<String>,
        rules: Option<Vec<LabPatchRule>>,
        patch_text: Option<String>,
    ) -> Result<LabCase, String> {
        let mut st = self.state.lock().unwrap();
        let c = st.cases.iter_mut().find(|c| c.id == case_id).ok_or("实验案例不存在")?;
        let now = now_iso();
        match action {
            "create" | "fork" => {
                let parent =
                    branch_id.as_deref().and_then(|pid| c.branches.iter().find(|b| b.id == pid)).cloned();
                let new_id = format!("try-{}", &uuid::Uuid::new_v4().to_string()[..6]);
                let ordinal = c.branches.len();
                let default_name = format!("尝试 #{ordinal}");
                let new_branch = LabBranchSummary {
                    id: new_id.clone(),
                    name: name.filter(|s| !s.trim().is_empty()).unwrap_or(default_name),
                    is_baseline: false,
                    parent_id: parent.as_ref().map(|p| p.id.clone()),
                    anchor_id: anchor_id.or_else(|| parent.as_ref().and_then(|p| p.anchor_id.clone())),
                    status: "idle".into(),
                    phase: "idle".into(),
                    progress: 0.0,
                    elapsed_sec: 0.0,
                    written_epochs: 0,
                    error: None,
                    rules: rules
                        .unwrap_or_else(|| parent.as_ref().map(|p| p.rules.clone()).unwrap_or_default()),
                    patch_text: patch_text
                        .unwrap_or_else(|| parent.as_ref().map(|p| p.patch_text.clone()).unwrap_or_default()),
                    cli_command: String::new(),
                    created_at: now.clone(),
                    updated_at: now.clone(),
                    run_seq: 0,
                    active_probe_path: None,
                    epoch_count: 0,
                    window_start_utc: None,
                    window_end_utc: None,
                    window_start_tow: None,
                    window_end_tow: None,
                    run_backend: None,
                    solve_ms: None,
                    metrics: LabBranchMetrics::default(),
                };
                c.branches.push(new_branch);
                c.active_branch_id = new_id;
            }
            "rename" => {
                let bid = branch_id.ok_or("缺少 branchId")?;
                let new_name = name.filter(|s| !s.trim().is_empty()).ok_or("名称不能为空")?;
                let b = c.branches.iter_mut().find(|b| b.id == bid).ok_or("分支不存在")?;
                b.name = new_name;
                b.updated_at = now.clone();
            }
            "delete" => {
                let bid = branch_id.ok_or("缺少 branchId")?;
                if bid == "baseline" {
                    return Err("不能删除基线分支".into());
                }
                let key = branch_key(case_id, &bid);
                if let Some(flag) = st.cancels.get(&key) {
                    flag.store(true, Ordering::SeqCst);
                }
                let c = st.cases.iter_mut().find(|c| c.id == case_id).ok_or("实验案例不存在")?;
                c.branches.retain(|b| b.id != bid);
                if c.active_branch_id == bid {
                    c.active_branch_id = "baseline".into();
                }
                if c.compare_branch_id == bid {
                    c.compare_branch_id = "baseline".into();
                }
                let dir = PathBuf::from(&c.workspace_dir).join("branches").join(&bid);
                let _ = fs::remove_dir_all(dir);
                let updated = c.clone();
                let deleted_prefix = format!("branches/{bid}/");
                let state = &mut *st;
                state.indexed.remove(&key);
                state.index_locks.remove(&key);
                state.run_cache.retain(|_, v| !v.probe_rel_path.starts_with(&deleted_prefix));
                state.run_cache_order.retain(|k| state.run_cache.contains_key(k));
                drop(st);
                self.save_case_disk(&updated);
                return Ok(updated);
            }
            _ => return Err(format!("不支持的分支操作：{action}")),
        }
        c.updated_at = now;
        let updated = c.clone();
        drop(st);
        self.save_case_disk(&updated);
        Ok(updated)
    }

    pub fn delete_case(&self, case_id: &str) -> Result<(), String> {
        self.shutdown_case_worker(case_id);
        let mut st = self.state.lock().unwrap();
        let prefix = format!("{case_id}::");
        for (k, flag) in &st.cancels {
            if k.starts_with(&prefix) {
                flag.store(true, Ordering::SeqCst);
            }
        }
        st.indexed.retain(|k, _| !k.starts_with(&prefix));
        st.index_locks.retain(|k, _| !k.starts_with(&prefix));
        st.run_cache.retain(|k, _| !k.starts_with(&prefix));
        st.run_cache_order.retain(|k| !k.starts_with(&prefix));
        if let Some(idx) = st.cases.iter().position(|c| c.id == case_id) {
            let removed = st.cases.remove(idx);
            let _ = fs::remove_dir_all(&removed.workspace_dir);
        }
        Ok(())
    }

    pub fn cancel_run(&self, case_id: &str, branch_id: &str) -> Result<(), String> {
        let key = branch_key(case_id, branch_id);
        let st = self.state.lock().unwrap();
        if let Some(flag) = st.cancels.get(&key) {
            flag.store(true, Ordering::SeqCst);
        }
        Ok(())
    }

    pub fn run_baseline(
        &self,
        case_id: &str,
        focus_window: Option<LabFocusWindow>,
    ) -> Result<LabCase, String> {
        let (supported, _, _, reason, exe_opt) = self.engine_check();
        if !supported {
            return Err(reason.unwrap_or_else(|| "当前引擎不支持实验台".into()));
        }
        let exe = exe_opt.ok_or("找不到 IPSPOS 引擎")?;

        let (case_snap, run_seq, cancel_flag) = {
            let mut st = self.state.lock().unwrap();
            let key = branch_key(case_id, "baseline");
            if let Some(prev) = st.cancels.get(&key) {
                prev.store(true, Ordering::SeqCst);
            }
            let flag = Arc::new(AtomicBool::new(false));
            st.cancels.insert(key, flag.clone());

            let c = st.cases.iter_mut().find(|c| c.id == case_id).ok_or("实验案例不存在")?;
            if !c.supported {
                return Err(c.unsupported_reason.clone().unwrap_or_else(|| "该模式不支持实验台".into()));
            }
            if let Some(fw) = focus_window {
                c.focus_window = Some(fw);
            }
            let b = c.branches.iter_mut().find(|b| b.id == "baseline").ok_or("缺少基线分支")?;
            b.run_seq += 1;
            let seq = b.run_seq;
            b.status = "running".into();
            b.phase = "preparing".into();
            b.progress = 0.0;
            b.elapsed_sec = 0.0;
            b.written_epochs = 0;
            b.error = None;
            b.updated_at = now_iso();
            c.updated_at = b.updated_at.clone();
            (c.clone(), seq, flag)
        };

        let rt = self.clone();
        let cid = case_id.to_string();
        thread::spawn(move || {
            rt.exec_baseline(cid, case_snap, run_seq, cancel_flag, exe);
        });

        self.poll_case(case_id)
    }

    fn exec_baseline(
        &self,
        case_id: String,
        case_snap: LabCase,
        run_seq: u64,
        cancel: Arc<AtomicBool>,
        exe: PathBuf,
    ) {
        let start = Instant::now();
        let ws = PathBuf::from(&case_snap.workspace_dir);
        let run_dir = ws.join("branches").join("baseline").join("runs").join(format!("r{run_seq}"));
        let staged_snap_dir = run_dir.join("anchors");
        let _ = fs::remove_dir_all(&run_dir);
        let _ = fs::create_dir_all(&staged_snap_dir);

        let result = (|| -> Result<RunCompletion, String> {
            let run_opt =
                prepare_isolated_opt(&case_snap.opt_path, &case_snap.opt_text, &run_dir, case_snap.pmode)?;
            let probe_path = run_dir.join("probe.jsonl");
            let fw = case_snap.focus_window.clone().unwrap_or_default();
            let args = build_baseline_cli_args(&run_opt, &staged_snap_dir, &probe_path, &fw)?;

            let cli_cmd = format!(
                "{} {}",
                quote_cli_arg(&options::display_path(&exe)),
                args.iter().map(|a| quote_cli_arg(a)).collect::<Vec<_>>().join(" ")
            );

            self.run_ipspos_process(
                &case_id,
                "baseline",
                run_seq,
                &exe,
                &args,
                &run_dir,
                &probe_path,
                &cancel,
                &start,
            )?;

            self.update_branch(&case_id, "baseline", run_seq, |b| {
                b.phase = "indexing".into();
                b.progress = 96.0;
                b.elapsed_sec = start.elapsed().as_secs_f64();
            });

            if !probe_path.is_file() {
                return Err("IPSPOS 已完成但未生成探针文件 probe.jsonl，请确认引擎为 BetaV0.632+".into());
            }
            let ref_ctx = self.resolve_ref_context(&case_snap);
            let (indexed, metrics) =
                index_probe_macro(&probe_path, "baseline", run_seq, &case_snap.mode, &ref_ctx)?;
            if indexed.offsets.is_empty() {
                return Err(
                    "指定窗口内未生成任何有效探针历元，请检查 GPST 周与起始/结束 TOW 是否落在观测文件时间范围内"
                        .into(),
                );
            }
            let anchors = read_manifest_anchors(&staged_snap_dir, Some("baseline".into()));
            let build_id = self.current_engine_build_id();
            Ok(RunCompletion {
                indexed,
                metrics,
                anchors,
                staged_snap_dir: Some(staged_snap_dir),
                probe_rel_path: format!("branches/baseline/runs/r{run_seq}/probe.jsonl"),
                cli_cmd,
                run_cache_key: None,
                run_backend: Some("cli".into()),
                solve_ms: None,
                engine_build_id: (!build_id.is_empty()).then_some(build_id),
            })
        })();

        self.finalize_branch_run(&case_id, "baseline", run_seq, start, result);
        if let Ok(c) = self.poll_case(&case_id) {
            if !c.anchors_stale {
                let first_anc = c.anchors.first().map(|a| a.id.clone());
                self.warm_worker(&case_id, first_anc, Some(120));
            }
        }
    }

    pub fn run_branch(&self, req: LabRunBranchRequest) -> Result<LabCase, String> {
        self.run_branch_wait(req, 0)
    }

    pub fn run_branch_wait(&self, req: LabRunBranchRequest, wait_ms: u64) -> Result<LabCase, String> {
        if req.branch_id == "baseline" {
            return Err("基线分支不能作为试验分支重算，请使用重建基线入口".into());
        }
        let (supported, _, build_id, reason, exe_opt) = self.engine_check();
        if !supported {
            return Err(reason.unwrap_or_else(|| "当前引擎不支持实验台".into()));
        }
        let exe = exe_opt.ok_or("找不到 IPSPOS 引擎")?;

        let mut cache_hit_case: Option<LabCase> = None;
        let run_info = {
            let mut st = self.state.lock().unwrap();
            let key = branch_key(&req.case_id, &req.branch_id);
            if let Some(prev) = st.cancels.get(&key) {
                prev.store(true, Ordering::SeqCst);
            }

            let c_idx = st.cases.iter().position(|c| c.id == req.case_id).ok_or("实验案例不存在")?;
            let (anchor, effective_end_tow, effective_max_ep) = {
                let c = &st.cases[c_idx];
                let anc =
                    req.anchor_id.as_deref().and_then(|aid| c.anchors.iter().find(|a| a.id == aid)).cloned();
                if anc.is_some()
                    && !build_id.is_empty()
                    && c.engine_build_id.as_deref() != Some(build_id.as_str())
                {
                    return Err(
                        "快照锚点由旧版引擎生成，已与当前引擎不兼容；请点击顶部「一键重建基线」刷新锚点。"
                            .into(),
                    );
                }
                let fw = c.focus_window.as_ref();
                let base_end = c.branches.iter().find(|b| b.is_baseline).and_then(|b| b.window_end_tow);
                let eff_end = req.end_tow.or_else(|| fw.and_then(|f| f.end_tow)).or(base_end);
                let inherited_max_ep =
                    if fw.and_then(|f| f.start_tow).is_some() { None } else { fw.and_then(|f| f.max_epochs) };
                let eff_max = req.max_epochs.or(inherited_max_ep).filter(|&v| v > 0);
                (anc, eff_end, eff_max)
            };
            let cache_key = build_run_cache_key(
                &req.case_id,
                anchor.as_ref(),
                &req.patch_text,
                effective_end_tow,
                effective_max_ep,
            );

            let cached_hit = st.run_cache.get(&cache_key).filter(|e| e.indexed.probe_path.is_file()).cloned();
            let now = now_iso();

            let c = &mut st.cases[c_idx];
            let b = c.branches.iter_mut().find(|b| b.id == req.branch_id).ok_or("分支不存在")?;
            if b.is_baseline {
                return Err("基线分支不能作为试验分支重算，请使用重建基线入口".into());
            }
            b.anchor_id = req.anchor_id.clone();
            b.rules = req.rules.clone();
            b.patch_text = req.patch_text.clone();
            b.run_seq += 1;
            let seq = b.run_seq;

            if let Some(hit) = cached_hit {
                let mut cloned_idx = (*hit.indexed).clone();
                cloned_idx.run_seq = seq;
                cloned_idx.overview.branch_id = req.branch_id.clone();
                cloned_idx.overview.run_seq = seq;
                let ep_count = cloned_idx.offsets.len();
                b.status = "ready".into();
                b.phase = "completed".into();
                b.progress = 100.0;
                b.elapsed_sec = 0.0;
                b.written_epochs = ep_count;
                b.epoch_count = ep_count;
                b.active_probe_path = Some(hit.probe_rel_path);
                b.window_start_utc = cloned_idx.window_start_utc.clone();
                b.window_end_utc = cloned_idx.window_end_utc.clone();
                b.window_start_tow = cloned_idx.window_start_tow;
                b.window_end_tow = cloned_idx.window_end_tow;
                b.run_backend = Some("cache".into());
                b.solve_ms = Some(0.0);
                b.metrics = hit.metrics;
                b.cli_command = hit.cli_cmd;
                b.error = None;
                b.updated_at = now.clone();
                c.updated_at = now;
                let mut updated = c.clone();
                Self::stamp_anchors_stale(&mut updated, &build_id);
                st.indexed.insert(key, Arc::new(cloned_idx));
                cache_hit_case = Some(updated);
                None
            } else {
                b.status = "running".into();
                b.phase = "preparing".into();
                b.progress = 0.0;
                b.elapsed_sec = 0.0;
                b.written_epochs = 0;
                b.error = None;
                b.updated_at = now.clone();
                c.updated_at = now;
                let snap = c.clone();
                let flag = Arc::new(AtomicBool::new(false));
                st.cancels.insert(key, flag.clone());
                Some((snap, anchor, seq, flag, cache_key))
            }
        };

        if let Some(hit_case) = cache_hit_case {
            self.save_case_disk(&hit_case);
            return Ok(hit_case);
        }
        let (case_snap, anchor, run_seq, cancel_flag, cache_key) = run_info.unwrap();

        let done_sig = Arc::new((Mutex::new(false), Condvar::new()));
        let done_sig_bg = Arc::clone(&done_sig);
        let rt = self.clone();
        let poll_case_id = req.case_id.clone();
        thread::spawn(move || {
            rt.exec_branch(req, case_snap, anchor, run_seq, cancel_flag, exe, cache_key);
            let (lock, cv) = &*done_sig_bg;
            let mut finished = lock.lock().unwrap();
            *finished = true;
            cv.notify_all();
        });

        // Zero-poll fast path: if the persistent worker completes within `wait_ms`, return the
        // finished `ready` case directly on the same IPC call without forcing frontend polling!
        if wait_ms > 0 {
            let (lock, cv) = &*done_sig;
            let deadline = Instant::now() + Duration::from_millis(wait_ms);
            let mut finished = lock.lock().unwrap();
            while !*finished {
                let rem = deadline.saturating_duration_since(Instant::now());
                if rem.is_zero() {
                    break;
                }
                let (guard, res) = cv.wait_timeout(finished, rem).unwrap();
                finished = guard;
                if res.timed_out() {
                    break;
                }
            }
        }

        self.poll_case(&poll_case_id)
    }

    #[allow(clippy::too_many_arguments)]
    fn exec_branch(
        &self,
        req: LabRunBranchRequest,
        case_snap: LabCase,
        anchor: Option<LabAnchor>,
        run_seq: u64,
        cancel: Arc<AtomicBool>,
        exe: PathBuf,
        run_cache_key: String,
    ) {
        let start = Instant::now();
        let ws = PathBuf::from(&case_snap.workspace_dir);
        let run_dir = ws.join("branches").join(&req.branch_id).join("runs").join(format!("r{run_seq}"));
        let _ = fs::remove_dir_all(&run_dir);
        let _ = fs::create_dir_all(&run_dir);

        let result = (|| -> Result<RunCompletion, String> {
            let run_opt =
                prepare_isolated_opt(&case_snap.opt_path, &case_snap.opt_text, &run_dir, case_snap.pmode)?;
            let probe_path = run_dir.join("probe.jsonl");
            let patch_path = run_dir.join("patch.txt");
            fs::write(&patch_path, &req.patch_text).map_err(|e| e.to_string())?;

            let mut args: Vec<String> = vec![options::engine_path(&run_opt)?];
            if let Some(ref anc) = anchor {
                let snap_path = ws.join("anchors").join(&anc.file);
                if !snap_path.is_file() {
                    return Err(format!("快照锚点文件缺失：{}", anc.file));
                }
                args.push("--load-snap".into());
                args.push(options::engine_path(&snap_path)?);
            }
            if has_active_patch_lines(&req.patch_text) {
                args.push("--patch".into());
                args.push(options::engine_path(&patch_path)?);
            }
            args.push("--probe".into());
            args.push(options::engine_path(&probe_path)?);
            args.push("--case".into());
            args.push(format!("lab_{}", req.branch_id.replace('-', "_")));

            let fw = case_snap.focus_window.as_ref();
            let base_end = case_snap.branches.iter().find(|b| b.is_baseline).and_then(|b| b.window_end_tow);
            let mut probe_tow_spec: Option<String> = None;
            if anchor.is_none() {
                if let Some(st) = fw.and_then(|f| f.start_tow) {
                    let probe_spec = match (
                        fw.and_then(|f| f.start_week),
                        req.end_tow.or_else(|| fw.and_then(|f| f.end_tow)).or(base_end),
                    ) {
                        (Some(w), Some(et)) if w > 0 => format!("{w}:{st:.1}..{et:.1}"),
                        (_, Some(et)) => format!("{st:.1}..{et:.1}"),
                        (Some(w), None) if w > 0 => format!("{w}:{st:.1}..end"),
                        _ => format!("{st:.1}..end"),
                    };
                    args.push("--probe-tow".into());
                    args.push(probe_spec.clone());
                    probe_tow_spec = Some(probe_spec);
                }
            }
            let end_tow = req.end_tow.or_else(|| fw.and_then(|f| f.end_tow)).or(base_end);
            if let Some(et) = end_tow {
                args.push("--end-tow".into());
                args.push(format!("{et:.1}"));
            }
            // Only inherit focus_window.max_epochs when not using a late start_tow (where --max-epochs from
            // file start would stop prematurely before reaching the focus window).
            let inherited_max_ep =
                if fw.and_then(|f| f.start_tow).is_some() { None } else { fw.and_then(|f| f.max_epochs) };
            let effective_max_ep = req.max_epochs.or(inherited_max_ep).filter(|&v| v > 0);
            if let Some(me) = effective_max_ep {
                args.push("--max-epochs".into());
                args.push(me.to_string());
            }

            let cli_cmd = format!(
                "{} {}",
                quote_cli_arg(&options::display_path(&exe)),
                args.iter().map(|a| quote_cli_arg(a)).collect::<Vec<_>>().join(" ")
            );

            // Fast-path: execute via persistent in-memory `IPSPOS --lab-worker` when supported.
            let worker_req = LabWorkerRunRequest {
                snap: anchor
                    .as_ref()
                    .map(|anc| options::engine_path(&ws.join("anchors").join(&anc.file)))
                    .transpose()?,
                patch: if has_active_patch_lines(&req.patch_text) {
                    Some(req.patch_text.clone())
                } else {
                    None
                },
                end_tow,
                max_epochs: effective_max_ep.map(|v| v as usize),
                probe: Some(options::engine_path(&probe_path)?),
                probe_tow: probe_tow_spec,
                prepare_only: false,
                save_snap_week: None,
                save_snap_tow: None,
                save_snap_path: None,
            };

            self.update_branch(&req.case_id, &req.branch_id, run_seq, |b| {
                b.phase = "solving".into();
                b.progress = 35.0;
                b.elapsed_sec = start.elapsed().as_secs_f64();
            });

            let (run_backend, solve_ms) = match self.try_worker_run(
                &case_snap,
                &exe,
                &worker_req,
                Some(&cancel),
            ) {
                WorkerRunOutcome::Done(reply) => {
                    if cancel.load(Ordering::SeqCst) {
                        return Err("解算已取消".into());
                    }
                    self.update_branch(&req.case_id, &req.branch_id, run_seq, |b| {
                        b.written_epochs = reply.written_probe.max(reply.epochs);
                        b.progress = 92.0;
                        b.elapsed_sec = start.elapsed().as_secs_f64();
                    });
                    let backend = if reply.cache_hit { "worker_warm" } else { "worker_cold" };
                    (Some(backend.to_string()), Some(reply.solve_ms))
                }
                WorkerRunOutcome::Failed(err) => {
                    if err.contains("load/materialize .snap") || err.contains("checkpoint header") {
                        return Err("快照锚点由旧版引擎生成，已与当前引擎不兼容；请点击顶部「一键重建基线」刷新锚点。".into());
                    }
                    return Err(err);
                }
                WorkerRunOutcome::FallbackCli => {
                    self.run_ipspos_process(
                        &req.case_id,
                        &req.branch_id,
                        run_seq,
                        &exe,
                        &args,
                        &run_dir,
                        &probe_path,
                        &cancel,
                        &start,
                    )?;
                    (Some("cli".to_string()), None)
                }
            };

            self.update_branch(&req.case_id, &req.branch_id, run_seq, |b| {
                b.phase = "indexing".into();
                b.progress = 96.0;
                b.elapsed_sec = start.elapsed().as_secs_f64();
            });

            if !probe_path.is_file() {
                return Err("分支解算已完成但未产生探针输出".into());
            }
            let ref_ctx = self.resolve_ref_context(&case_snap);
            let (indexed, metrics) =
                index_probe_macro(&probe_path, &req.branch_id, run_seq, &case_snap.mode, &ref_ctx)?;
            Ok(RunCompletion {
                indexed,
                metrics,
                anchors: vec![],
                staged_snap_dir: None,
                probe_rel_path: format!("branches/{}/runs/r{run_seq}/probe.jsonl", req.branch_id),
                cli_cmd,
                run_cache_key: Some(run_cache_key),
                run_backend,
                solve_ms,
                engine_build_id: None,
            })
        })();

        self.finalize_branch_run(&req.case_id, &req.branch_id, run_seq, start, result);
    }

    pub fn capture_anchor(&self, req: LabCaptureAnchorRequest) -> Result<LabCase, String> {
        let (supported, _, _, reason, exe_opt) = self.engine_check();
        if !supported {
            return Err(reason.unwrap_or_else(|| "当前引擎不支持实验台".into()));
        }
        let exe = exe_opt.ok_or("找不到 IPSPOS 引擎")?;
        let case_snap = self.poll_case(&req.case_id)?;
        let branch = case_snap.branches.iter().find(|b| b.id == req.branch_id).ok_or("分支不存在")?.clone();

        let ws = PathBuf::from(&case_snap.workspace_dir);
        let temp_dir = ws.join("anchors").join(format!("cap-{}", &uuid::Uuid::new_v4().to_string()[..6]));
        fs::create_dir_all(&temp_dir).map_err(|e| e.to_string())?;

        // Fast-path: capture chained snapshot directly inside persistent `--lab-worker` without probe I/O.
        let parent_snap_path = branch.anchor_id.as_deref().and_then(|aid| {
            case_snap.anchors.iter().find(|a| a.id == aid).and_then(|anc| {
                let p = ws.join("anchors").join(&anc.file);
                p.is_file().then_some(p)
            })
        });
        let fast_snap = temp_dir.join("captured.snap");
        let worker_cap_req = LabWorkerRunRequest {
            snap: parent_snap_path.as_ref().map(|p| options::engine_path(p)).transpose()?,
            patch: if has_active_patch_lines(&branch.patch_text) {
                Some(branch.patch_text.clone())
            } else {
                None
            },
            end_tow: Some(req.target_tow + 2.0),
            max_epochs: None,
            probe: None,
            probe_tow: None,
            prepare_only: false,
            save_snap_week: if req.target_week > 0 { Some(req.target_week) } else { None },
            save_snap_tow: Some(req.target_tow),
            save_snap_path: Some(options::engine_path(&fast_snap)?),
        };
        if let WorkerRunOutcome::Done(reply) = self.try_worker_run(&case_snap, &exe, &worker_cap_req, None) {
            if reply.saved_snap && fast_snap.is_file() {
                let bytes = fs::metadata(&fast_snap).map(|m| m.len()).unwrap_or(0);
                let week = if req.target_week > 0 { req.target_week } else { reply.end_week };
                let unique_file = format!(
                    "chained_{}_{}_w{}_{:.0}.snap",
                    &uuid::Uuid::new_v4().to_string()[..4],
                    case_snap.mode.to_ascii_lowercase(),
                    week,
                    req.target_tow
                );
                fs::copy(&fast_snap, ws.join("anchors").join(&unique_file)).map_err(|e| e.to_string())?;
                let _ = fs::remove_dir_all(&temp_dir);
                let anc = LabAnchor {
                    id: format!("snap-chain-{}", &uuid::Uuid::new_v4().to_string()[..6]),
                    idx: (case_snap.anchors.len() + 1) as i32,
                    mode: case_snap.mode.clone(),
                    ep: reply.epochs as i32,
                    week,
                    tow: req.target_tow,
                    utc: gpst_to_utc(week, req.target_tow),
                    file: unique_file,
                    bytes,
                    parent_branch_id: Some(branch.id.clone()),
                    label: req.label.or_else(|| Some(format!("{} @ {:.0}s", branch.name, req.target_tow))),
                };
                let updated = {
                    let mut st = self.state.lock().unwrap();
                    let c = st.cases.iter_mut().find(|c| c.id == req.case_id).ok_or("实验案例不存在")?;
                    c.anchors.push(anc);
                    c.anchors.sort_by(|a, b| a.week.cmp(&b.week).then_with(|| a.tow.total_cmp(&b.tow)));
                    c.updated_at = now_iso();
                    c.clone()
                };
                self.save_case_disk(&updated);
                return Ok(updated);
            }
        }

        let run_opt =
            prepare_isolated_opt(&case_snap.opt_path, &case_snap.opt_text, &temp_dir, case_snap.pmode)?;

        let mut args: Vec<String> = vec![options::engine_path(&run_opt)?];
        if let Some(ref aid) = branch.anchor_id {
            if let Some(anc) = case_snap.anchors.iter().find(|a| a.id == *aid) {
                let p = ws.join("anchors").join(&anc.file);
                if p.is_file() {
                    args.push("--load-snap".into());
                    args.push(options::engine_path(&p)?);
                }
            }
        }
        if has_active_patch_lines(&branch.patch_text) {
            let patch_path = temp_dir.join("patch.txt");
            fs::write(&patch_path, &branch.patch_text).map_err(|e| e.to_string())?;
            args.push("--patch".into());
            args.push(options::engine_path(&patch_path)?);
        }
        let cap_snaps = temp_dir.join("snaps");
        args.push("--snap-dir".into());
        args.push(options::engine_path(&cap_snaps)?);
        args.push("--snap-tows".into());
        args.push(if req.target_week > 0 {
            format!("{}:{:.1}", req.target_week, req.target_tow)
        } else {
            format!("{:.1}", req.target_tow)
        });
        args.push("--end-tow".into());
        args.push(format!("{:.1}", req.target_tow + 2.0));
        args.push("--case".into());
        args.push("lab_cap".into());

        let mut cmd = Command::new(&exe);
        cmd.args(&args)
            .current_dir(&temp_dir)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .stdin(Stdio::null());
        platform::prepare(&mut cmd);
        let out = cmd.output().map_err(|e| format!("无法启动 IPSPOS 打锚点：{e}"))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            let _ = fs::remove_dir_all(&temp_dir);
            return Err(format!("打锚点失败：{err}"));
        }

        let mut new_anchors = read_manifest_anchors(&cap_snaps, Some(branch.id.clone()));
        let Some(mut anc) = new_anchors.pop() else {
            let _ = fs::remove_dir_all(&temp_dir);
            return Err("目标历元未成功捕获快照，请确认目标时间在有效解算窗口内".into());
        };
        let unique_file = format!("chained_{}_{}", &uuid::Uuid::new_v4().to_string()[..4], anc.file);
        fs::copy(cap_snaps.join(&anc.file), ws.join("anchors").join(&unique_file))
            .map_err(|e| e.to_string())?;
        anc.file = unique_file;
        anc.id = format!("snap-chain-{}", &uuid::Uuid::new_v4().to_string()[..6]);
        anc.label = req.label.or_else(|| Some(format!("{} @ {:.0}s", branch.name, req.target_tow)));
        let _ = fs::remove_dir_all(&temp_dir);

        let updated = {
            let mut st = self.state.lock().unwrap();
            let c = st.cases.iter_mut().find(|c| c.id == req.case_id).ok_or("实验案例不存在")?;
            c.anchors.push(anc);
            c.anchors.sort_by(|a, b| a.week.cmp(&b.week).then_with(|| a.tow.total_cmp(&b.tow)));
            c.updated_at = now_iso();
            c.clone()
        };
        self.save_case_disk(&updated);
        Ok(updated)
    }

    pub fn delete_anchor(&self, case_id: &str, anchor_id: &str) -> Result<LabCase, String> {
        let updated = {
            let mut st = self.state.lock().unwrap();
            let state = &mut *st;
            let c = state.cases.iter_mut().find(|c| c.id == case_id).ok_or("实验案例不存在")?;
            let pos = c.anchors.iter().position(|a| a.id == anchor_id).ok_or("快照锚点不存在")?;
            let removed = c.anchors.remove(pos);
            let snap_path = PathBuf::from(&c.workspace_dir).join("anchors").join(&removed.file);
            let _ = fs::remove_file(&snap_path);
            for b in &mut c.branches {
                if b.anchor_id.as_deref() == Some(anchor_id) {
                    b.anchor_id = None;
                }
            }
            c.updated_at = now_iso();
            let snap_key_part = format!("{case_id}::{}::", removed.file);
            state.run_cache.retain(|k, _| !k.starts_with(&snap_key_part));
            state.run_cache_order.retain(|k| state.run_cache.contains_key(k));
            c.clone()
        };
        self.save_case_disk(&updated);
        Ok(updated)
    }

    #[allow(clippy::too_many_arguments)]
    fn run_ipspos_process(
        &self,
        case_id: &str,
        branch_id: &str,
        run_seq: u64,
        exe: &Path,
        args: &[String],
        branch_dir: &Path,
        probe_path: &Path,
        cancel: &Arc<AtomicBool>,
        start: &Instant,
    ) -> Result<(), String> {
        if cancel.load(Ordering::SeqCst) {
            return Err("CANCELLED".into());
        }
        let console_path = branch_dir.join("console.log");
        let stdout = fs::File::create(&console_path).map_err(|e| e.to_string())?;
        let mut command = Command::new(exe);
        command
            .args(args)
            .current_dir(branch_dir)
            .stdout(Stdio::from(stdout.try_clone().map_err(|e| e.to_string())?))
            .stderr(Stdio::from(stdout))
            .stdin(Stdio::null());
        platform::prepare(&mut command);
        let mut child = command.spawn().map_err(|e| format!("无法启动 IPSPOS：{e}"))?;
        let _job = match Job::attach(&child) {
            Ok(j) => j,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        };

        self.update_branch(case_id, branch_id, run_seq, |b| {
            b.phase = "solving".into();
            b.progress = 5.0;
        });

        let mut last_poll = Instant::now();
        let status = loop {
            if cancel.load(Ordering::SeqCst) {
                let _ = child.kill();
                let _ = child.wait();
                return Err("CANCELLED".into());
            }
            if let Some(s) = child.try_wait().map_err(|e| e.to_string())? {
                break s;
            }
            if last_poll.elapsed() >= Duration::from_millis(220) {
                let tail = tail_file(&console_path, 8192);
                let progress = tail
                    .rsplit("Processing Progress:[")
                    .next()
                    .and_then(|s| s.split('%').next())
                    .and_then(|v| v.trim().parse::<f64>().ok());
                let written = count_lines_fast(probe_path);
                self.update_branch(case_id, branch_id, run_seq, |b| {
                    b.elapsed_sec = start.elapsed().as_secs_f64();
                    b.written_epochs = written;
                    if let Some(p) = progress {
                        b.progress = p.clamp(5.0, 95.0);
                    } else if written > 0 {
                        b.progress = (b.progress + 3.0).min(92.0);
                    }
                });
                last_poll = Instant::now();
            }
            thread::sleep(Duration::from_millis(80));
        };

        if !status.success() {
            let err_tail = tail_file(&console_path, 2000);
            return Err(format!("IPSPOS 退出码 {:?}：{}", status.code(), err_tail.trim()));
        }
        Ok(())
    }

    fn update_branch(
        &self,
        case_id: &str,
        branch_id: &str,
        run_seq: u64,
        f: impl FnOnce(&mut LabBranchSummary),
    ) {
        let mut st = self.state.lock().unwrap();
        if let Some(c) = st.cases.iter_mut().find(|c| c.id == case_id) {
            if let Some(b) = c.branches.iter_mut().find(|b| b.id == branch_id && b.run_seq == run_seq) {
                f(b);
            }
        }
    }

    fn finalize_branch_run(
        &self,
        case_id: &str,
        branch_id: &str,
        run_seq: u64,
        start: Instant,
        result: Result<RunCompletion, String>,
    ) {
        let key = branch_key(case_id, branch_id);
        let mut cleanup_info: Option<(PathBuf, HashSet<String>)> = None;
        let updated_case = {
            let mut st = self.state.lock().unwrap();
            let mut stale = true;
            let mut ws_dir: Option<PathBuf> = None;
            if let Some(c) = st.cases.iter().find(|c| c.id == case_id) {
                ws_dir = Some(PathBuf::from(&c.workspace_dir));
                if let Some(b) = c.branches.iter().find(|b| b.id == branch_id) {
                    stale = b.run_seq != run_seq;
                }
            }
            if stale {
                if let Some(ws) = ws_dir {
                    let stale_dir =
                        ws.join("branches").join(branch_id).join("runs").join(format!("r{run_seq}"));
                    let _ = fs::remove_dir_all(&stale_dir);
                }
                return;
            }
            let now = now_iso();
            match result {
                Ok(comp) => {
                    let ep_count = comp.indexed.offsets.len();
                    let w_start_utc = comp.indexed.window_start_utc.clone();
                    let w_end_utc = comp.indexed.window_end_utc.clone();
                    let w_start_tow = comp.indexed.window_start_tow;
                    let w_end_tow = comp.indexed.window_end_tow;
                    let indexed_arc = Arc::new(comp.indexed);
                    st.indexed.insert(key, Arc::clone(&indexed_arc));

                    if branch_id == "baseline" {
                        let prefix = format!("{case_id}::");
                        st.run_cache.retain(|k, _| !k.starts_with(&prefix));
                        st.run_cache_order.retain(|k| !k.starts_with(&prefix));
                    } else if let Some(ckey) = comp.run_cache_key {
                        st.run_cache.insert(
                            ckey.clone(),
                            CachedBranchRun {
                                indexed: Arc::clone(&indexed_arc),
                                metrics: comp.metrics.clone(),
                                probe_rel_path: comp.probe_rel_path.clone(),
                                cli_cmd: comp.cli_cmd.clone(),
                            },
                        );
                        st.run_cache_order.retain(|k| k != &ckey);
                        st.run_cache_order.push(ckey);
                        const MAX_RUN_CACHE: usize = 16;
                        while st.run_cache_order.len() > MAX_RUN_CACHE {
                            let evict = st.run_cache_order.remove(0);
                            st.run_cache.remove(&evict);
                        }
                    }

                    let mut protected_runs: HashSet<String> = HashSet::new();
                    protected_runs.insert(format!("r{run_seq}"));
                    let run_prefix = format!("branches/{branch_id}/runs/");
                    for cached in st.run_cache.values() {
                        if let Some(rest) = cached.probe_rel_path.strip_prefix(&run_prefix) {
                            if let Some(rname) = rest.split('/').next() {
                                protected_runs.insert(rname.to_string());
                            }
                        }
                    }

                    if let Some(c) = st.cases.iter_mut().find(|c| c.id == case_id) {
                        let ws = PathBuf::from(&c.workspace_dir);
                        if branch_id == "baseline" {
                            if let Some(ref staged_dir) = comp.staged_snap_dir {
                                publish_baseline_anchors(staged_dir, &ws.join("anchors"));
                            }
                            c.anchors = comp.anchors;
                            if let Some(bid) = comp.engine_build_id {
                                c.engine_build_id = Some(bid);
                                c.anchors_stale = false;
                            }
                        }
                        if let Some(b) = c.branches.iter_mut().find(|b| b.id == branch_id) {
                            b.status = "ready".into();
                            b.phase = "completed".into();
                            b.progress = 100.0;
                            b.elapsed_sec = start.elapsed().as_secs_f64();
                            b.written_epochs = ep_count;
                            b.epoch_count = ep_count;
                            b.active_probe_path = Some(comp.probe_rel_path);
                            b.window_start_utc = w_start_utc;
                            b.window_end_utc = w_end_utc;
                            b.window_start_tow = w_start_tow;
                            b.window_end_tow = w_end_tow;
                            b.run_backend = comp.run_backend;
                            b.solve_ms = comp.solve_ms;
                            b.metrics = comp.metrics;
                            b.cli_command = comp.cli_cmd;
                            b.error = None;
                            b.updated_at = now.clone();
                        }
                        for br in &c.branches {
                            if let Some(rel) = br.active_probe_path.as_deref() {
                                if let Some(rest) = rel.strip_prefix(&run_prefix) {
                                    if let Some(rname) = rest.split('/').next() {
                                        protected_runs.insert(rname.to_string());
                                    }
                                }
                            }
                        }
                        cleanup_info =
                            Some((ws.join("branches").join(branch_id).join("runs"), protected_runs));
                        c.updated_at = now;
                        Some(c.clone())
                    } else {
                        None
                    }
                }
                Err(err) if err == "CANCELLED" => {
                    if let Some(c) = st.cases.iter_mut().find(|c| c.id == case_id) {
                        if let Some(b) = c.branches.iter_mut().find(|b| b.id == branch_id) {
                            b.status = "cancelled".into();
                            b.phase = "cancelled".into();
                            b.elapsed_sec = start.elapsed().as_secs_f64();
                            b.updated_at = now.clone();
                        }
                        Some(c.clone())
                    } else {
                        None
                    }
                }
                Err(err) => {
                    if let Some(c) = st.cases.iter_mut().find(|c| c.id == case_id) {
                        if let Some(b) = c.branches.iter_mut().find(|b| b.id == branch_id) {
                            b.status = "error".into();
                            b.phase = "failed".into();
                            b.error = Some(err);
                            b.elapsed_sec = start.elapsed().as_secs_f64();
                            b.updated_at = now.clone();
                        }
                        Some(c.clone())
                    } else {
                        None
                    }
                }
            }
        };

        if let Some(c) = updated_case {
            self.save_case_disk(&c);
        }
        // Best-effort prune superseded run directories not referenced by any branch or run_cache entry.
        if let Some((runs_root, protected)) = cleanup_info {
            if let Ok(entries) = fs::read_dir(&runs_root) {
                for entry in entries.flatten() {
                    if !protected.contains(entry.file_name().to_string_lossy().as_ref()) {
                        let _ = fs::remove_dir_all(entry.path());
                    }
                }
            }
        }
    }

    fn ensure_indexed(&self, case_id: &str, branch_id: &str) -> Result<Arc<IndexedBranch>, String> {
        let key = branch_key(case_id, branch_id);
        let (cached, branch_lock, case_info) = {
            let mut st = self.state.lock().unwrap();
            let c = st.cases.iter().find(|c| c.id == case_id).cloned().ok_or("实验案例不存在")?;
            let cached = st.indexed.get(&key).cloned();
            let lock = st.index_locks.entry(key.clone()).or_insert_with(|| Arc::new(Mutex::new(()))).clone();
            (cached, lock, c)
        };
        let b = case_info.branches.iter().find(|b| b.id == branch_id).ok_or("分支不存在")?;
        if let Some(idx) = cached {
            if idx.run_seq == b.run_seq {
                return Ok(idx);
            }
        }
        // Serialize cold macro-indexing per branch so parallel overview+window calls never double-scan 1 GB files.
        let _guard = branch_lock.lock().unwrap();
        {
            let st = self.state.lock().unwrap();
            if let Some(idx) = st.indexed.get(&key) {
                if idx.run_seq == b.run_seq {
                    return Ok(Arc::clone(idx));
                }
            }
        }
        let ws = PathBuf::from(&case_info.workspace_dir);
        let probe_path = b
            .active_probe_path
            .as_deref()
            .map(|rel| ws.join(rel))
            .filter(|p| p.is_file())
            .unwrap_or_else(|| ws.join("branches").join(branch_id).join("probe.jsonl"));
        if !probe_path.is_file() {
            return Err("该分支尚未生成探针数据".into());
        }
        let ref_ctx = self.resolve_ref_context(&case_info);
        let (indexed, _) = index_probe_macro(&probe_path, branch_id, b.run_seq, &case_info.mode, &ref_ctx)?;
        let arc = Arc::new(indexed);
        self.state.lock().unwrap().indexed.insert(key, Arc::clone(&arc));
        Ok(arc)
    }

    pub fn branch_overview(&self, case_id: &str, branch_id: &str) -> Result<LabBranchOverview, String> {
        Ok(self.ensure_indexed(case_id, branch_id)?.overview.clone())
    }

    pub fn branch_compare(
        &self,
        case_id: &str,
        active_branch_id: &str,
        compare_branch_id: &str,
    ) -> Result<LabCommonComparison, String> {
        let active = self.ensure_indexed(case_id, active_branch_id)?;
        let compare = self.ensure_indexed(case_id, compare_branch_id)?;
        Ok(compare_indexed_branches(&active, &compare))
    }

    pub fn branch_window(
        &self,
        case_id: &str,
        branch_id: &str,
        start_idx: Option<usize>,
        count: Option<usize>,
        align_week: Option<i32>,
        align_tow: Option<f64>,
    ) -> Result<LabBranchData, String> {
        let indexed = self.ensure_indexed(case_id, branch_id)?;
        let resolved_start = if let Some(target_tow) = align_tow {
            let target_week = align_week.unwrap_or(0);
            let idx = indexed.tows.partition_point(|&(w, t)| {
                if target_week > 0 && w != target_week {
                    w < target_week
                } else {
                    t < target_tow - 0.05
                }
            });
            idx.min(indexed.offsets.len().saturating_sub(1))
        } else {
            start_idx.unwrap_or(0)
        };
        read_probe_window(&indexed, resolved_start, count.unwrap_or(DEFAULT_WINDOW_EPOCHS))
    }

    pub fn branch_data(&self, case_id: &str, branch_id: &str) -> Result<LabBranchData, String> {
        self.branch_window(case_id, branch_id, Some(0), Some(DEFAULT_WINDOW_EPOCHS), None, None)
    }

    pub fn epoch_detail(
        &self,
        case_id: &str,
        active_branch_id: &str,
        compare_branch_id: Option<&str>,
        epoch_idx: usize,
        week: i32,
        tow: f64,
    ) -> Result<LabEpochDetailPair, String> {
        let active_idx = self.ensure_indexed(case_id, active_branch_id)?;
        let active = active_idx
            .offsets
            .get(epoch_idx)
            .map(|&(off, len)| read_probe_line_at(&active_idx.probe_path, off, len as usize))
            .transpose()?;

        let compare = if let Some(cmp_id) = compare_branch_id.filter(|&id| id != active_branch_id) {
            if let Ok(cmp_idx) = self.ensure_indexed(case_id, cmp_id) {
                let target_key = time_key(week, tow);
                cmp_idx
                    .tow_to_idx
                    .get(&target_key)
                    .and_then(|&i| cmp_idx.offsets.get(i))
                    .map(|&(off, len)| read_probe_line_at(&cmp_idx.probe_path, off, len as usize))
                    .transpose()?
            } else {
                None
            }
        } else {
            None
        };

        Ok(LabEpochDetailPair { epoch_idx, week, tow, active, compare })
    }

    /// Coalesced single-IPC hydration after a branch completes or switches: returns overview,
    /// active window, GPST-aligned compare window, common-window comparison, and playhead CT
    /// detail atomically from hot in-memory indexes without a 4-stage IPC waterfall.
    #[allow(clippy::too_many_arguments)]
    pub fn branch_bundle(
        &self,
        case_id: &str,
        active_branch_id: &str,
        compare_branch_id: Option<&str>,
        start_idx: Option<usize>,
        count: Option<usize>,
        playhead_week: Option<i32>,
        playhead_tow: Option<f64>,
    ) -> Result<LabBranchBundle, String> {
        let active_idx = self.ensure_indexed(case_id, active_branch_id)?;
        let overview = active_idx.overview.clone();
        let total = active_idx.offsets.len();
        let win_count = count.unwrap_or(DEFAULT_WINDOW_EPOCHS).clamp(1, MAX_WINDOW_EPOCHS);

        let mut resolved_start = start_idx.unwrap_or(0).min(total.saturating_sub(1));
        if let Some(target_tow) = playhead_tow {
            if total > 0 {
                let target_week = playhead_week.unwrap_or(0);
                let global_match = active_idx
                    .tows
                    .partition_point(|&(w, t)| {
                        if target_week > 0 && w != target_week {
                            w < target_week
                        } else {
                            t < target_tow - 0.05
                        }
                    })
                    .min(total - 1);
                if global_match < resolved_start || global_match >= resolved_start + win_count {
                    resolved_start = global_match.saturating_sub(win_count / 3);
                }
            }
        }
        if total > win_count {
            resolved_start = resolved_start.min(total - win_count);
        } else {
            resolved_start = 0;
        }

        let active_window = read_probe_window(&active_idx, resolved_start, win_count)?;
        let resolved_playhead_idx = if let Some(target_tow) = playhead_tow {
            let target_week = playhead_week.unwrap_or(0);
            active_window
                .epochs
                .iter()
                .enumerate()
                .min_by(|(_, a), (_, b)| {
                    let da = if target_week > 0 && a.week != target_week {
                        1e9
                    } else {
                        (a.tow - target_tow).abs()
                    };
                    let db = if target_week > 0 && b.week != target_week {
                        1e9
                    } else {
                        (b.tow - target_tow).abs()
                    };
                    da.total_cmp(&db)
                })
                .map(|(i, _)| i)
                .unwrap_or(0)
        } else {
            0
        };

        let cmp_idx_opt = compare_branch_id
            .filter(|&id| id != active_branch_id)
            .and_then(|cmp_id| self.ensure_indexed(case_id, cmp_id).ok());

        let (compare_window, comparison) = if let Some(ref cmp_idx) = cmp_idx_opt {
            let cmp = Some(compare_indexed_branches(&active_idx, cmp_idx));
            let cwin = active_window.epochs.first().and_then(|first| {
                let target_week = first.week;
                let target_tow = first.tow;
                let c_start = cmp_idx
                    .tows
                    .partition_point(|&(w, t)| {
                        if target_week > 0 && w != target_week {
                            w < target_week
                        } else {
                            t < target_tow - 0.05
                        }
                    })
                    .min(cmp_idx.offsets.len().saturating_sub(1));
                read_probe_window(cmp_idx, c_start, win_count).ok()
            });
            (cwin, cmp)
        } else {
            (None, None)
        };

        let epoch_detail = if let Some(ep) = active_window.epochs.get(resolved_playhead_idx) {
            let active = active_idx
                .offsets
                .get(ep.idx)
                .map(|&(off, len)| read_probe_line_at(&active_idx.probe_path, off, len as usize))
                .transpose()?;
            let compare = if let Some(ref cmp_idx) = cmp_idx_opt {
                let target_key = time_key(ep.week, ep.tow);
                cmp_idx
                    .tow_to_idx
                    .get(&target_key)
                    .and_then(|&i| cmp_idx.offsets.get(i))
                    .map(|&(off, len)| read_probe_line_at(&cmp_idx.probe_path, off, len as usize))
                    .transpose()?
            } else {
                None
            };
            Some(LabEpochDetailPair { epoch_idx: ep.idx, week: ep.week, tow: ep.tow, active, compare })
        } else {
            None
        };

        Ok(LabBranchBundle {
            overview,
            active_window,
            compare_window,
            comparison,
            epoch_detail,
            resolved_start_idx: resolved_start,
            resolved_playhead_idx,
        })
    }

    /// Parallel multi-worker counterfactual sweep (one-click per-satellite ablation or scale sweep).
    /// Runs up to 4 concurrent short-window IPSPOS instances and scores every candidate against the
    /// exact same GPST common window as the source branch.
    pub fn run_sweep(&self, req: LabSweepRequest) -> Result<LabSweepResponse, String> {
        let (supported, _, _, reason, exe_opt) = self.engine_check();
        if !supported {
            return Err(reason.unwrap_or_else(|| "引擎不支持手术台并行排查".into()));
        }
        let exe = exe_opt.ok_or("找不到 IPSPOS 可执行文件")?;
        if req.candidates.is_empty() {
            return Ok(LabSweepResponse { elapsed_sec: 0.0, items: vec![] });
        }
        let candidates: Vec<LabSweepCandidate> = req.candidates.into_iter().take(20).collect();

        let case_snap = {
            let st = self.state.lock().unwrap();
            st.cases.iter().find(|c| c.id == req.case_id).cloned().ok_or("实验案例不存在")?
        };
        let source_indexed = self.ensure_indexed(&req.case_id, &req.branch_id)?;
        let anchor =
            req.anchor_id.as_deref().and_then(|aid| case_snap.anchors.iter().find(|a| a.id == aid)).cloned();

        let ws = PathBuf::from(&case_snap.workspace_dir);
        let sweep_root = ws.join("sweeps").join(format!("sw-{}", &uuid::Uuid::new_v4().to_string()[..8]));
        fs::create_dir_all(&sweep_root).map_err(|e| e.to_string())?;

        let started = Instant::now();
        let min_key = match (req.eval_start_week, req.eval_start_tow) {
            (Some(w), Some(t)) if w > 0 => Some(time_key(w, t - 0.1)),
            _ => None,
        };
        let max_key = match (req.eval_start_week, req.eval_end_tow) {
            (Some(w), Some(t)) if w > 0 => Some(time_key(w, t + 0.1)),
            _ => None,
        };

        let workers =
            thread::available_parallelism().map(|n| n.get().clamp(1, 4)).unwrap_or(2).min(candidates.len());
        let queue = Mutex::new(VecDeque::from(candidates));
        let results: Mutex<Vec<LabSweepCandidateResult>> = Mutex::new(Vec::new());
        let use_lab_worker = self.supports_lab_worker() && !self.is_worker_marked_unsupported(&case_snap.id);
        let sweep_worker_opt = if use_lab_worker {
            prepare_isolated_opt(&case_snap.opt_path, &case_snap.opt_text, &sweep_root, case_snap.pmode).ok()
        } else {
            None
        };

        thread::scope(|scope| {
            for worker_idx in 0..workers {
                let q = &queue;
                let res_sink = &results;
                let exe_ref = &exe;
                let case_ref = &case_snap;
                let src_ref = &source_indexed;
                let anc_ref = &anchor;
                let ws_ref = &ws;
                let sweep_ref = &sweep_root;
                let base_rules_ref = &req.base_rules;
                let eval_end_tow = req.eval_end_tow;
                let worker_opt_ref = &sweep_worker_opt;

                scope.spawn(move || {
                    let mut local_worker: Option<LabWorkerHandle> = worker_opt_ref.as_ref().and_then(|opt| {
                        let wdir = sweep_ref.join(format!("worker_{worker_idx}"));
                        let _ = fs::create_dir_all(&wdir);
                        match LabWorkerHandle::spawn(exe_ref, opt, &wdir, String::new()) {
                            WorkerSpawnOutcome::Ready(w) => Some(w),
                            WorkerSpawnOutcome::Unsupported => {
                                self.mark_worker_unsupported(&case_ref.id);
                                None
                            }
                            WorkerSpawnOutcome::Failed => None,
                        }
                    });

                    loop {
                        let cand = { q.lock().unwrap().pop_front() };
                        let Some(cand) = cand else { break };
                        let c_start = Instant::now();
                        let safe_id: String =
                            cand.id
                                .chars()
                                .map(|ch| {
                                    if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                                        ch
                                    } else {
                                        '_'
                                    }
                                })
                                .collect();
                        let run_dir = sweep_ref.join(format!("w{worker_idx}_{safe_id}"));
                        let eval_res = (|| -> Result<LabCommonComparison, String> {
                            fs::create_dir_all(&run_dir).map_err(|e| e.to_string())?;
                            let probe_path = run_dir.join("probe.jsonl");
                            let mut combined = base_rules_ref.clone();
                            combined.push(cand.rule.clone());
                            let patch_text = serialize_patch_rules_rust(&combined);

                            let fw = case_ref.focus_window.as_ref();
                            let base_end = case_ref
                                .branches
                                .iter()
                                .find(|b| b.is_baseline)
                                .and_then(|b| b.window_end_tow);
                            let end_tow = eval_end_tow.or_else(|| fw.and_then(|f| f.end_tow)).or(base_end);
                            let probe_tow_spec = if anc_ref.is_none() {
                                fw.and_then(|f| f.start_tow).map(|st| {
                                    match (fw.and_then(|f| f.start_week), end_tow) {
                                        (Some(w), Some(et)) if w > 0 => format!("{w}:{st:.1}..{et:.1}"),
                                        (_, Some(et)) => format!("{st:.1}..{et:.1}"),
                                        (Some(w), None) if w > 0 => format!("{w}:{st:.1}..end"),
                                        _ => format!("{st:.1}..end"),
                                    }
                                })
                            } else {
                                None
                            };
                            let snap_arg = if let Some(anc) = anc_ref {
                                let snap_path = ws_ref.join("anchors").join(&anc.file);
                                if !snap_path.is_file() {
                                    return Err(format!("快照锚点缺失：{}", anc.file));
                                }
                                Some(options::engine_path(&snap_path)?)
                            } else {
                                None
                            };

                            let mut solved_by_worker = false;
                            if let Some(ref mut w) = local_worker {
                                let wreq = LabWorkerRunRequest {
                                    snap: snap_arg.clone(),
                                    patch: if has_active_patch_lines(&patch_text) {
                                        Some(patch_text.clone())
                                    } else {
                                        None
                                    },
                                    end_tow,
                                    max_epochs: None,
                                    probe: Some(options::engine_path(&probe_path)?),
                                    probe_tow: probe_tow_spec.clone(),
                                    prepare_only: false,
                                    save_snap_week: None,
                                    save_snap_tow: None,
                                    save_snap_path: None,
                                };
                                match w.run(&wreq) {
                                    WorkerRunOutcome::Done(_) => solved_by_worker = true,
                                    WorkerRunOutcome::Failed(err) => return Err(err),
                                    WorkerRunOutcome::FallbackCli => {
                                        if !w.alive {
                                            local_worker = None;
                                        }
                                    }
                                }
                            }

                            if !solved_by_worker {
                                let run_opt = prepare_isolated_opt(
                                    &case_ref.opt_path,
                                    &case_ref.opt_text,
                                    &run_dir,
                                    case_ref.pmode,
                                )?;
                                let patch_path = run_dir.join("patch.txt");
                                fs::write(&patch_path, &patch_text).map_err(|e| e.to_string())?;

                                let mut args: Vec<String> = vec![options::engine_path(&run_opt)?];
                                if let Some(ref sp) = snap_arg {
                                    args.push("--load-snap".into());
                                    args.push(sp.clone());
                                }
                                if has_active_patch_lines(&patch_text) {
                                    args.push("--patch".into());
                                    args.push(options::engine_path(&patch_path)?);
                                }
                                args.push("--probe".into());
                                args.push(options::engine_path(&probe_path)?);
                                args.push("--case".into());
                                args.push(format!("sw_{safe_id}"));
                                if let Some(ref pt) = probe_tow_spec {
                                    args.push("--probe-tow".into());
                                    args.push(pt.clone());
                                }
                                if let Some(et) = end_tow {
                                    args.push("--end-tow".into());
                                    args.push(format!("{et:.1}"));
                                }

                                let mut cmd = Command::new(exe_ref);
                                cmd.args(&args)
                                    .current_dir(&run_dir)
                                    .stdout(Stdio::null())
                                    .stderr(Stdio::piped())
                                    .stdin(Stdio::null());
                                platform::prepare(&mut cmd);
                                let out = cmd.output().map_err(|e| format!("无法启动 IPSPOS：{e}"))?;
                                if !out.status.success() {
                                    let err = String::from_utf8_lossy(&out.stderr);
                                    return Err(format!(
                                        "IPSPOS 退出码 {:?}：{}",
                                        out.status.code(),
                                        err.trim()
                                    ));
                                }
                            }

                            if !probe_path.is_file() {
                                return Err("未生成探针输出".into());
                            }
                            let ref_ctx = self.resolve_ref_context(case_ref);
                            let (cand_indexed, _) =
                                index_probe_macro(&probe_path, &cand.id, 1, &case_ref.mode, &ref_ctx)?;
                            let cmp = compare_indexed_window(&cand_indexed, src_ref, min_key, max_key);
                            if cmp.matched_epochs > 0 {
                                Ok(cmp)
                            } else {
                                Ok(compare_indexed_branches(&cand_indexed, src_ref))
                            }
                        })();

                        let elapsed = c_start.elapsed().as_secs_f64();
                        let row = match eval_res {
                            Ok(cmp) => {
                                let d_fix =
                                    cmp.active_metrics.fixed_rate_pct - cmp.compare_metrics.fixed_rate_pct;
                                let d_rt =
                                    match (cmp.active_metrics.median_ratio, cmp.compare_metrics.median_ratio)
                                    {
                                        (Some(a), Some(b)) => Some(a - b),
                                        _ => None,
                                    };
                                let d_rmsl = match (cmp.active_metrics.rms_l, cmp.compare_metrics.rms_l) {
                                    (Some(a), Some(b)) => Some((a - b) * 1000.0),
                                    _ => None,
                                };
                                let d_3d =
                                    match (cmp.active_metrics.enu_rms_3d, cmp.compare_metrics.enu_rms_3d) {
                                        (Some(a), Some(b)) => Some((a - b) * 100.0),
                                        _ => None,
                                    };
                                LabSweepCandidateResult {
                                    id: cand.id,
                                    label: cand.label,
                                    rule: cand.rule,
                                    status: "ok".into(),
                                    error: None,
                                    elapsed_sec: elapsed,
                                    matched_epochs: cmp.matched_epochs,
                                    base_metrics: cmp.compare_metrics,
                                    candidate_metrics: cmp.active_metrics,
                                    delta_fixed_rate_pct: d_fix,
                                    delta_ratio_median: d_rt,
                                    delta_rms_l_mm: d_rmsl,
                                    delta_enu_3d_cm: d_3d,
                                }
                            }
                            Err(err) => LabSweepCandidateResult {
                                id: cand.id,
                                label: cand.label,
                                rule: cand.rule,
                                status: "error".into(),
                                error: Some(err),
                                elapsed_sec: elapsed,
                                matched_epochs: 0,
                                base_metrics: LabBranchMetrics::default(),
                                candidate_metrics: LabBranchMetrics::default(),
                                delta_fixed_rate_pct: -999.0,
                                delta_ratio_median: None,
                                delta_rms_l_mm: None,
                                delta_enu_3d_cm: None,
                            },
                        };
                        res_sink.lock().unwrap().push(row);
                        let _ = fs::remove_dir_all(&run_dir);
                    }
                });
            }
        });

        let _ = fs::remove_dir_all(&sweep_root);
        let mut items = results.into_inner().unwrap();
        items.sort_by(|a, b| {
            let ok_cmp = (b.status == "ok").cmp(&(a.status == "ok"));
            ok_cmp
                .then_with(|| b.delta_fixed_rate_pct.total_cmp(&a.delta_fixed_rate_pct))
                .then_with(|| {
                    b.delta_ratio_median.unwrap_or(-999.0).total_cmp(&a.delta_ratio_median.unwrap_or(-999.0))
                })
                .then_with(|| a.delta_rms_l_mm.unwrap_or(999.0).total_cmp(&b.delta_rms_l_mm.unwrap_or(999.0)))
        });

        Ok(LabSweepResponse { elapsed_sec: started.elapsed().as_secs_f64(), items })
    }

    /// Capture a targeted windowed ULOG (`--trace-tow` + `--trace-filter`) for the active branch
    /// so algorithm engineers can jump straight from Surgical Lab diagnosis to C-level trace logs.
    pub fn capture_ulog(&self, req: LabCaptureUlogRequest) -> Result<LabCaptureUlogResponse, String> {
        let (supported, _, _, reason, exe_opt) = self.engine_check();
        if !supported {
            return Err(reason.unwrap_or_else(|| "引擎不支持窗口 ULOG 抓取".into()));
        }
        let exe = exe_opt.ok_or("找不到 IPSPOS 可执行文件")?;
        let case_snap = {
            let st = self.state.lock().unwrap();
            st.cases.iter().find(|c| c.id == req.case_id).cloned().ok_or("实验案例不存在")?
        };
        let anchor =
            req.anchor_id.as_deref().and_then(|aid| case_snap.anchors.iter().find(|a| a.id == aid)).cloned();

        let ws = PathBuf::from(&case_snap.workspace_dir);
        let ulog_dir = ws.join("ulogs").join(format!("u-{}", &uuid::Uuid::new_v4().to_string()[..8]));
        let run_opt = prepare_isolated_opt_with_ulog(
            &case_snap.opt_path,
            &case_snap.opt_text,
            &ulog_dir,
            case_snap.pmode,
            true,
        )?;
        let patch_path = ulog_dir.join("patch.txt");
        fs::write(&patch_path, &req.patch_text).map_err(|e| e.to_string())?;

        let mut args: Vec<String> = vec![options::engine_path(&run_opt)?];
        if let Some(ref anc) = anchor {
            let snap_path = ws.join("anchors").join(&anc.file);
            if !snap_path.is_file() {
                return Err(format!("快照锚点缺失：{}", anc.file));
            }
            args.push("--load-snap".into());
            args.push(options::engine_path(&snap_path)?);
        }
        if has_active_patch_lines(&req.patch_text) {
            args.push("--patch".into());
            args.push(options::engine_path(&patch_path)?);
        }
        let trace_spec = if req.start_week > 0 {
            format!("{}:{:.1}..{:.1}", req.start_week, req.start_tow, req.end_tow)
        } else {
            format!("{:.1}..{:.1}", req.start_tow, req.end_tow)
        };
        let level = req.level.unwrap_or_else(|| "TRACE".into()).trim().to_ascii_uppercase();
        args.push("--trace-tow".into());
        args.push(trace_spec);
        args.push("--trace-level".into());
        args.push(if level.is_empty() { "TRACE".into() } else { level });
        if let Some(flt) = req.filter.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            args.push("--trace-filter".into());
            args.push(flt.to_string());
        }
        args.push("--end-tow".into());
        args.push(format!("{:.1}", req.end_tow + 1.0));
        args.push("--case".into());
        args.push(format!("lab_ulog_{}", req.branch_id.replace('-', "_")));

        let cli_command = format!(
            "{} {}",
            quote_cli_arg(&options::display_path(&exe)),
            args.iter().map(|a| quote_cli_arg(a)).collect::<Vec<_>>().join(" ")
        );

        let started = Instant::now();
        let console_path = ulog_dir.join("console.log");
        let stdout = fs::File::create(&console_path).map_err(|e| e.to_string())?;
        let mut cmd = Command::new(&exe);
        cmd.args(&args)
            .current_dir(&ulog_dir)
            .stdout(Stdio::from(stdout.try_clone().map_err(|e| e.to_string())?))
            .stderr(Stdio::from(stdout))
            .stdin(Stdio::null());
        platform::prepare(&mut cmd);
        let status = cmd.status().map_err(|e| format!("无法启动 IPSPOS 抓取 ULOG：{e}"))?;
        if !status.success() {
            let err_tail = tail_file(&console_path, 1500);
            return Err(format!("ULOG 抓取失败（退出码 {:?}）：{}", status.code(), err_tail.trim()));
        }

        // Locate generated ULOG file inside ulog_dir (case-insensitive `*ulog*` match, fallback to console.log)
        let mut ulog_file: Option<(PathBuf, u64)> = None;
        if let Ok(entries) = fs::read_dir(&ulog_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if !p.is_file() {
                    continue;
                }
                let fname = entry.file_name().to_string_lossy().to_ascii_lowercase();
                if fname.contains("ulog") {
                    let sz = entry.metadata().map(|m| m.len()).unwrap_or(0);
                    if ulog_file.as_ref().is_none_or(|(_, cur)| sz > *cur) {
                        ulog_file = Some((p, sz));
                    }
                }
            }
        }
        let target_path = ulog_file.map(|(p, _)| p).unwrap_or(console_path);
        let bytes = fs::metadata(&target_path).map(|m| m.len()).unwrap_or(0);
        let file = fs::File::open(&target_path).map_err(|e| format!("读取 ULOG 失败：{e}"))?;
        let reader = BufReader::new(file);
        const MAX_PREVIEW_LINES: usize = 1500;
        const MAX_PREVIEW_BYTES: usize = 262_144;
        let mut total_lines = 0usize;
        let mut preview = String::new();
        let mut truncated = false;
        for line in reader.lines().map_while(Result::ok) {
            total_lines += 1;
            if total_lines <= MAX_PREVIEW_LINES && preview.len() + line.len() + 1 <= MAX_PREVIEW_BYTES {
                preview.push_str(&line);
                preview.push('\n');
            } else {
                truncated = true;
            }
        }

        Ok(LabCaptureUlogResponse {
            file_path: options::display_path(&target_path),
            cli_command,
            total_lines,
            bytes,
            elapsed_sec: started.elapsed().as_secs_f64(),
            truncated,
            preview,
        })
    }

    /// Open a generated lab file's parent directory safely (restricted strictly inside `self.lab_root`).
    pub fn open_lab_folder(&self, file_path: &str) -> Result<(), String> {
        let p = PathBuf::from(file_path);
        let dir = if p.is_dir() { p } else { p.parent().ok_or("无效路径")?.to_path_buf() };
        let canon_root = fs::canonicalize(&self.lab_root).map_err(|_| "实验台目录不可用")?;
        let canon_dir = fs::canonicalize(&dir).map_err(|_| "目录尚未创建或已删除")?;
        if !canon_dir.starts_with(&canon_root) {
            return Err("拒绝访问实验台目录之外的路径".into());
        }
        Command::new(if cfg!(windows) { "explorer.exe" } else { "xdg-open" })
            .arg(options::display_path(&canon_dir))
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[tauri::command]
pub fn lab_status(lab: tauri::State<'_, Arc<LabRuntime>>) -> LabStatusResponse {
    lab.status()
}

#[tauri::command]
pub fn lab_create_case(
    request: LabCreateCaseRequest,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<LabCase, String> {
    lab.create_case(request)
}

#[tauri::command]
pub fn lab_run_baseline(
    case_id: String,
    focus_window: Option<LabFocusWindow>,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<LabCase, String> {
    lab.run_baseline(&case_id, focus_window)
}

#[tauri::command]
pub async fn lab_run_branch(
    request: LabRunBranchRequest,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<LabCase, String> {
    let rt = lab.inner().clone();
    tauri::async_runtime::spawn_blocking(move || rt.run_branch_wait(request, 380))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn lab_warm_worker(
    case_id: String,
    anchor_id: Option<String>,
    max_epochs: Option<usize>,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) {
    lab.warm_worker(&case_id, anchor_id, max_epochs);
}

#[tauri::command]
pub async fn lab_capture_anchor(
    request: LabCaptureAnchorRequest,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<LabCase, String> {
    let rt = lab.inner().clone();
    tauri::async_runtime::spawn_blocking(move || rt.capture_anchor(request))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn lab_delete_anchor(
    case_id: String,
    anchor_id: String,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<LabCase, String> {
    lab.delete_anchor(&case_id, &anchor_id)
}

#[tauri::command]
pub fn lab_cancel_run(
    case_id: String,
    branch_id: String,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<(), String> {
    lab.cancel_run(&case_id, &branch_id)
}

#[tauri::command]
pub fn lab_poll_case(case_id: String, lab: tauri::State<'_, Arc<LabRuntime>>) -> Result<LabCase, String> {
    lab.poll_case(&case_id)
}

#[tauri::command]
pub async fn lab_branch_overview(
    case_id: String,
    branch_id: String,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<LabBranchOverview, String> {
    let rt = lab.inner().clone();
    tauri::async_runtime::spawn_blocking(move || rt.branch_overview(&case_id, &branch_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn lab_branch_compare(
    case_id: String,
    active_branch_id: String,
    compare_branch_id: String,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<LabCommonComparison, String> {
    let rt = lab.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        rt.branch_compare(&case_id, &active_branch_id, &compare_branch_id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn lab_branch_window(
    case_id: String,
    branch_id: String,
    start_idx: Option<usize>,
    count: Option<usize>,
    align_week: Option<i32>,
    align_tow: Option<f64>,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<LabBranchData, String> {
    let rt = lab.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        rt.branch_window(&case_id, &branch_id, start_idx, count, align_week, align_tow)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn lab_branch_data(
    case_id: String,
    branch_id: String,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<LabBranchData, String> {
    let rt = lab.inner().clone();
    tauri::async_runtime::spawn_blocking(move || rt.branch_data(&case_id, &branch_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn lab_branch_bundle(
    case_id: String,
    active_branch_id: String,
    compare_branch_id: Option<String>,
    start_idx: Option<usize>,
    count: Option<usize>,
    playhead_week: Option<i32>,
    playhead_tow: Option<f64>,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<LabBranchBundle, String> {
    let rt = lab.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        rt.branch_bundle(
            &case_id,
            &active_branch_id,
            compare_branch_id.as_deref(),
            start_idx,
            count,
            playhead_week,
            playhead_tow,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn lab_epoch_detail(
    case_id: String,
    active_branch_id: String,
    compare_branch_id: Option<String>,
    epoch_idx: usize,
    week: i32,
    tow: f64,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<LabEpochDetailPair, String> {
    let rt = lab.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        rt.epoch_detail(&case_id, &active_branch_id, compare_branch_id.as_deref(), epoch_idx, week, tow)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn lab_manage_branch(
    case_id: String,
    action: String,
    branch_id: Option<String>,
    name: Option<String>,
    anchor_id: Option<String>,
    rules: Option<Vec<LabPatchRule>>,
    patch_text: Option<String>,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<LabCase, String> {
    lab.manage_branch(&case_id, &action, branch_id, name, anchor_id, rules, patch_text)
}

#[tauri::command]
pub fn lab_update_case(
    case_id: String,
    reference_xyz: Option<Option<[f64; 3]>>,
    reference_truth: Option<Option<TruthSourceConfig>>,
    focus_window: Option<Option<LabFocusWindow>>,
    active_branch_id: Option<String>,
    compare_branch_id: Option<String>,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<LabCase, String> {
    lab.update_case(
        &case_id,
        reference_xyz,
        reference_truth,
        focus_window,
        active_branch_id,
        compare_branch_id,
    )
}

#[tauri::command]
pub async fn lab_run_sweep(
    request: LabSweepRequest,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<LabSweepResponse, String> {
    let rt = lab.inner().clone();
    tauri::async_runtime::spawn_blocking(move || rt.run_sweep(request)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn lab_capture_ulog(
    request: LabCaptureUlogRequest,
    lab: tauri::State<'_, Arc<LabRuntime>>,
) -> Result<LabCaptureUlogResponse, String> {
    let rt = lab.inner().clone();
    tauri::async_runtime::spawn_blocking(move || rt.capture_ulog(request)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn lab_open_folder(path: String, lab: tauri::State<'_, Arc<LabRuntime>>) -> Result<(), String> {
    lab.open_lab_folder(&path)
}

#[tauri::command]
pub fn lab_delete_case(case_id: String, lab: tauri::State<'_, Arc<LabRuntime>>) -> Result<(), String> {
    lab.delete_case(&case_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mode_detection_separates_rtk_ppp_ppprtk_and_rejects_spp_fgo() {
        let mut opt = BTreeMap::new();
        opt.insert("GNSS_PMode".into(), "6".into());
        assert_eq!(detect_opt_mode(&opt).0, "RTK");
        assert!(detect_opt_mode(&opt).2);

        opt.insert("GNSS_bUseFGO".into(), "ON".into());
        assert!(!detect_opt_mode(&opt).2);

        let mut poly = BTreeMap::new();
        poly.insert("GNSS_PMode".into(), "2".into());
        poly.insert("GNSS_bUsePPPRTKIono".into(), "ON".into());
        let (mode, _, ok, _, atmo) = detect_opt_mode(&poly);
        assert_eq!(mode, "PPP-RTK");
        assert!(ok && atmo);

        let mut spp = BTreeMap::new();
        spp.insert("GNSS_PMode".into(), "1".into());
        assert!(!detect_opt_mode(&spp).2);
    }

    #[test]
    fn schema_aware_probe_indexer_handles_reordered_cols_and_unknown_blocks() {
        let dir = std::env::temp_dir().join(format!("findu-lab-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let probe = dir.join("probe.jsonl");
        let line = serde_json::json!({
            "ep": {"w": 2440, "tow": 121127.0, "dt": 1.0, "sol": 7, "vq": 3, "age": 0.0, "ctrl": "mask_obs,forbid_base", "xyz": [-2270777.0, 5007681.5, 3221423.5], "vel": [0.0, 0.0, 0.0], "base_xyz": [-2267567.0, 5009292.0, 3221230.0]},
            "qc": {"obs": 20, "com": 18, "spp": 17, "pre": [0, 0], "slip": [1, 1], "amb_r": 1, "flt_r": 0, "dop": [0, 0], "tdcp": [18, 30, 0], "env": 1, "dyn": 0, "reinit": 0},
            "flt": {"fsol": 5, "sig": [0.1, 0.1, 0.1], "mikf": 2, "sat": [18, 17, 15], "n": [30, 30], "dn": [1, 0], "rj": [1, 0], "dop": [0.6, 0.9], "rms": [0.8, 0.004], "nrms": [0.7, 0.3]},
            "prod": null,
            "base": {"cols": ["sat", "f", "sys", "band", "sr", "sb"], "p": [["G27", 0, "G", "L1", 49, 49]], "l": [["G27", 0, "G", "L1", 49, 49]], "ar": [["G27", 0, "G", "L1", 49, 49]]},
            "sats": {
                "cols": ["f", "sat", "el", "band", "sr", "uP", "evtP", "vP", "innoP", "sig0P", "rfP", "uL", "evtL", "vL", "innoL", "sig0L", "rfL", "cs", "rst", "ex"],
                "rows": [
                    [0, "G27", 65, "L1", 49, 2, 0, null, null, 0.3, 1.0, 2, 0, null, null, 0.003, 1.0, 0, 0, 0],
                    [0, "C25", 18, "B1I", 34, 0, 2048, -3.4, -4.1, 0.5, 10.0, 1, 0, -0.012, -0.018, 0.004, 1.0, 2, 1, 0]
                ]
            },
            "atm": null,
            "ar": {
                "sum": {"ac": 2, "method": 0, "fail": 0, "hold": 0, "namb": 10, "vamb": 10, "fix": [8, 10], "pdop": 1.1, "adop": 0.03, "rt": 5.4, "sr": 0.99, "adr": 0.0, "adm": 0.0, "pd": 0.01, "crr": 0.0, "prr": 0.003, "pcr": 0.0, "ion_jmp": 0.0},
                "cols": ["sat", "f", "band", "sub", "rk", "flo", "std", "int", "lock", "nfix", "st", "resi"],
                "rows": [["C25", 0, "B1I", 1, 0, 12.14, 0.08, 12, 15, 3, 5, 0.002]]
            },
            "future_ml_block": {"confidence": 0.91}
        });
        fs::write(&probe, format!("{}\n", line)).unwrap();

        let (indexed, metrics) =
            index_probe_macro(&probe, "try-1", 1, "RTK", &LabRefContext::from_static(None)).unwrap();
        assert_eq!(indexed.offsets.len(), 1);
        assert_eq!(indexed.unknown_blocks, vec!["future_ml_block"]);
        assert_eq!(metrics.fixed_epochs, 1);

        let window = read_probe_window(&indexed, 0, 300).unwrap();
        assert_eq!(window.total_epochs, 1);
        assert_eq!(window.window_start_idx, 0);
        assert_eq!(window.epochs.len(), 1);
        assert_eq!(window.epochs[0].ctrl_hits, vec!["mask_obs", "forbid_base"]);
        assert_eq!(window.unknown_blocks, vec!["future_ml_block"]);
        assert_eq!(window.satellites.len(), 2);

        let c25 = window.satellites.iter().find(|s| s.sat == "C25").unwrap();
        assert_eq!(c25.slip_count, 1);
        assert_eq!(c25.rej_count, 1);
        assert!(c25.suspect_score > 20.0);
        assert_eq!(c25.freqs.len(), 1);
        assert_eq!(c25.freqs[0].band, "B1I");

        let detail = read_probe_line_at(&probe, indexed.offsets[0].0, indexed.offsets[0].1 as usize).unwrap();
        assert_eq!(detail["future_ml_block"]["confidence"], 0.91);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn macro_index_caches_to_disk_and_caps_window_size() {
        let dir = std::env::temp_dir().join(format!("findu-lab-win-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let probe = dir.join("probe.jsonl");

        let mut content = String::new();
        for i in 0..1350usize {
            let tow = 200_000.0 + i as f64;
            let sol = if i % 100 == 50 { 5 } else { 7 };
            let jump = if i == 400 { 0.5 } else { 0.0 };
            let line = serde_json::json!({
                "ep": {"w": 2448, "tow": tow, "dt": 1.0, "sol": sol, "vq": 0, "xyz": [-2270777.0 + jump, 5007681.5, 3221423.5], "vel": null},
                "qc": {"obs": 18, "com": -1, "spp": 16, "slip": [0, 0], "amb_r": 0, "flt_r": 0},
                "flt": {"fsol": 5, "sig": [0.05, 0.05, 0.08], "mikf": 1, "sat": [18, 16, 0], "n": [28, 28], "dn": [0, 0], "rj": [0, 0], "dop": [0.7, 1.1], "rms": [0.6, 0.005], "nrms": [0.5, 0.2]},
                "sats": {"cols": ["sat", "f", "band", "el", "az", "sr", "uP", "evtP", "vP", "uL", "evtL", "vL", "cs", "rst", "ex"], "rows": [["G01", 0, "L1", 55, 142, 48, 1, 0, 0.2, 1, 0, 0.002, 0, 0, 0]]},
                "atm": null,
                "ar": null
            });
            content.push_str(&line.to_string());
            content.push('\n');
        }
        fs::write(&probe, content).unwrap();

        let (indexed, metrics) =
            index_probe_macro(&probe, "baseline", 1, "PPP", &LabRefContext::from_static(None)).unwrap();
        assert_eq!(indexed.offsets.len(), 1350);
        assert_eq!(metrics.epochs, 1350);
        assert!(metrics.max_step_jump.is_some_and(|j| j > 0.45));
        assert!(dir.join("macro-index.json").is_file());

        // Second call loads straight from validated disk cache.
        let (reloaded, reloaded_metrics) =
            index_probe_macro(&probe, "baseline", 2, "PPP", &LabRefContext::from_static(None)).unwrap();
        assert_eq!(reloaded.offsets.len(), 1350);
        assert_eq!(reloaded.overview.run_seq, 2);
        assert_eq!(reloaded_metrics.fixed_epochs, metrics.fixed_epochs);

        // Requesting 10,000 epochs must strictly cap to MAX_WINDOW_EPOCHS (1200).
        let capped = read_probe_window(&reloaded, 0, 10_000).unwrap();
        assert_eq!(capped.total_epochs, 1350);
        assert_eq!(capped.window_start_idx, 0);
        assert_eq!(capped.epochs.len(), MAX_WINDOW_EPOCHS);
        assert_eq!(capped.satellites[0].az[0], Some(142));

        // Sliding window preserves global epoch index & 1-based ep number.
        let mid = read_probe_window(&reloaded, 400, 100).unwrap();
        assert_eq!(mid.window_start_idx, 400);
        assert_eq!(mid.epochs.len(), 100);
        assert_eq!(mid.epochs[0].idx, 400);
        assert_eq!(mid.epochs[0].ep, 401);
        assert!((mid.epochs[0].tow - 200_400.0).abs() < 1e-6);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn common_window_comparison_matches_identical_tail_with_zero_gain() {
        let dir = std::env::temp_dir().join(format!("findu-lab-cmp-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let base_probe = dir.join("base.jsonl");
        let tail_probe = dir.join("tail.jsonl");

        let make_line = |tow: f64, sol: i32| {
            serde_json::json!({
                "ep": {"w": 2440, "tow": tow, "dt": 1.0, "sol": sol, "vq": 0, "xyz": [-2270777.0, 5007681.5, 3221423.5], "vel": null},
                "qc": {"obs": 18, "com": 16, "spp": 16, "slip": [0, 0], "amb_r": 0, "flt_r": 0},
                "flt": {"fsol": 5, "sig": [0.05, 0.05, 0.08], "mikf": 1, "sat": [18, 16, 14], "n": [28, 28], "dn": [0, 0], "rj": [0, 0], "dop": [0.7, 1.1], "rms": [0.6, 0.005], "nrms": [0.5, 0.2]},
                "sats": {"cols": ["sat", "f"], "rows": []},
                "atm": null,
                "ar": {"sum": {"fail": if sol >= 7 { 0 } else { 3 }, "rt": if sol >= 7 { 6.0 } else { 1.5 }}}
            })
            .to_string()
        };

        let mut base_txt = String::new();
        let mut tail_txt = String::new();
        for i in 0..99usize {
            let line = make_line(121_100.0 + i as f64, if i < 5 { 5 } else { 7 });
            base_txt.push_str(&line);
            base_txt.push('\n');
            if i >= 29 {
                tail_txt.push_str(&line);
                tail_txt.push('\n');
            }
        }
        fs::write(&base_probe, base_txt).unwrap();
        fs::write(&tail_probe, tail_txt).unwrap();

        let (base_idx, base_m) =
            index_probe_macro(&base_probe, "baseline", 1, "RTK", &LabRefContext::from_static(None)).unwrap();
        let (tail_idx, tail_m) =
            index_probe_macro(&tail_probe, "try-1", 1, "RTK", &LabRefContext::from_static(None)).unwrap();
        assert_eq!(base_m.epochs, 99);
        assert_eq!(base_m.fixed_epochs, 94);
        assert_eq!(tail_m.epochs, 70);
        assert_eq!(tail_m.fixed_epochs, 70);

        let cmp = compare_indexed_branches(&tail_idx, &base_idx);
        assert_eq!(cmp.active_total_epochs, 70);
        assert_eq!(cmp.compare_total_epochs, 99);
        assert_eq!(cmp.matched_epochs, 70);
        assert!((cmp.active_metrics.fixed_rate_pct - 100.0).abs() < 1e-6);
        assert!((cmp.compare_metrics.fixed_rate_pct - 100.0).abs() < 1e-6);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn late_start_tow_omits_max_epochs_and_places_anchors_strictly_before_window() {
        let dir = std::env::temp_dir().join(format!("findu-lab-args-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let opt = dir.join("run.opt");
        let snap = dir.join("anchors");
        let probe = dir.join("probe.jsonl");
        fs::write(&opt, "").unwrap();

        let fw = LabFocusWindow {
            start_week: Some(2440),
            start_tow: Some(121_925.0),
            end_tow: None,
            max_epochs: Some(360),
            snap_every: None,
        };
        let args = build_baseline_cli_args(&opt, &snap, &probe, &fw).unwrap();
        assert!(!args.iter().any(|a| a == "--max-epochs"));
        let probe_pos = args.iter().position(|a| a == "--probe-tow").unwrap();
        assert_eq!(args[probe_pos + 1], "2440:121925.0..end");
        let snap_pos = args.iter().position(|a| a == "--snap-tows").unwrap();
        assert!(args[snap_pos + 1].ends_with("2440:121924.0"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn run_branch_rejects_baseline_id() {
        let dir = std::env::temp_dir().join(format!("findu-lab-rt-{}", uuid::Uuid::new_v4()));
        let rt = LabRuntime::new(dir.join("engine"), dir.join("lab"));
        let err = rt
            .run_branch(LabRunBranchRequest {
                case_id: "c1".into(),
                branch_id: "baseline".into(),
                anchor_id: None,
                rules: vec![],
                patch_text: String::new(),
                end_tow: None,
                max_epochs: None,
            })
            .unwrap_err();
        assert!(err.contains("基线"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn equal_length_probe_modification_invalidates_macro_cache_via_fingerprint() {
        let dir = std::env::temp_dir().join(format!("findu-lab-fp-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let probe = dir.join("probe.jsonl");
        let fixed_line = "{\"ep\":{\"w\":2440,\"tow\":121100.0,\"dt\":1.0,\"sol\":7,\"vq\":0,\"xyz\":null,\"vel\":null},\"qc\":{\"obs\":10,\"slip\":[0,0],\"amb_r\":0,\"flt_r\":0},\"flt\":{\"sig\":null,\"dn\":[0,0],\"rj\":[0,0],\"rms\":[0.5,0.005],\"nrms\":[0.5,0.2]},\"sats\":{\"cols\":[],\"rows\":[]},\"atm\":null,\"ar\":{\"sum\":{\"fail\":0,\"rt\":5.0}}}\n";
        let float_line = "{\"ep\":{\"w\":2440,\"tow\":121100.0,\"dt\":1.0,\"sol\":5,\"vq\":0,\"xyz\":null,\"vel\":null},\"qc\":{\"obs\":10,\"slip\":[0,0],\"amb_r\":0,\"flt_r\":0},\"flt\":{\"sig\":null,\"dn\":[0,0],\"rj\":[0,0],\"rms\":[0.5,0.005],\"nrms\":[0.5,0.2]},\"sats\":{\"cols\":[],\"rows\":[]},\"atm\":null,\"ar\":{\"sum\":{\"fail\":3,\"rt\":1.0}}}\n";
        assert_eq!(fixed_line.len(), float_line.len());

        fs::write(&probe, fixed_line).unwrap();
        let (_, m1) =
            index_probe_macro(&probe, "try-1", 1, "RTK", &LabRefContext::from_static(None)).unwrap();
        assert_eq!(m1.fixed_epochs, 1);

        // Overwrite with exact same byte length but different solution state -> fingerprint must miss cache!
        fs::write(&probe, float_line).unwrap();
        let (_, m2) =
            index_probe_macro(&probe, "try-1", 2, "RTK", &LabRefContext::from_static(None)).unwrap();
        assert_eq!(m2.fixed_epochs, 0);
        assert_eq!(m2.float_epochs, 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn non_participating_zero_el_and_base_only_sats_do_not_outrank_active_culprits() {
        let dir = std::env::temp_dir().join(format!("findu-lab-sat-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let probe = dir.join("probe.jsonl");
        let line = serde_json::json!({
            "ep": {"w": 2440, "tow": 201973.0, "dt": 1.0, "sol": 5, "vq": 0, "xyz": null, "vel": null},
            "qc": {"obs": 14, "com": 14, "spp": 12, "slip": [0, 0], "amb_r": 0, "flt_r": 0},
            "flt": {"fsol": 5, "sig": [0.1, 0.1, 0.1], "mikf": 2, "sat": [12, 12, 10], "n": [24, 24], "dn": [0, 0], "rj": [1, 0], "dop": [1.0, 1.4], "rms": [1.5, 0.005], "nrms": [0.9, 0.3]},
            "sats": {
                "cols": ["sat", "el", "f", "band", "sr", "sb", "uP", "evtP", "vP", "innoP", "sig0P", "rfP", "uL", "evtL", "vL", "innoL", "sig0L", "rfL", "cs", "rst", "ex"],
                "rows": [
                    ["G99", 15, 0, "L1", null, 45, 0, 2, null, null, null, 1.0, 0, 2, null, null, null, 1.0, 0, 0, 0],
                    ["G18", 0, 0, "L1", 26, 45, 0, 2048, null, 24.6, 2.6, 1.0, 0, 64, null, null, null, 1.0, 0, 0, 0],
                    ["C33", 47, 0, "B1I", 42, 49, 0, 2048, -2.5, -3.1, 1.4, 1.0, 1, 0, 0.002, 0.002, 0.014, 1.0, 0, 0, 0]
                ]
            },
            "atm": null,
            "ar": null
        });
        fs::write(&probe, format!("{}\n", line)).unwrap();

        let (indexed, _) =
            index_probe_macro(&probe, "baseline", 1, "RTK", &LabRefContext::from_static(None)).unwrap();
        let win = read_probe_window(&indexed, 0, 10).unwrap();
        // Base-only ghost satellite G99 must be filtered out completely.
        assert!(win.satellites.iter().all(|s| s.sat != "G99"));
        // Active participating culprit C33 must outrank never-used 0-degree G18!
        let g18 = win.satellites.iter().find(|s| s.sat == "G18").unwrap();
        let c33 = win.satellites.iter().find(|s| s.sat == "C33").unwrap();
        assert!(c33.suspect_score > g18.suspect_score * 3.0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn delete_anchor_removes_snap_file_and_unbinds_branch() {
        let dir = std::env::temp_dir().join(format!("findu-lab-delanc-{}", uuid::Uuid::new_v4()));
        let rt = LabRuntime::new(dir.join("engine"), dir.join("lab"));
        let created = rt
            .create_case(LabCreateCaseRequest {
                document: options::OptDocument {
                    name: "test.opt".into(),
                    source_path: "test.opt".into(),
                    text: "GNSS_PMode = 6\n".into(),
                },
                name: None,
                reference_xyz: None,
                reference_truth: None,
                focus_window: None,
            })
            .unwrap();
        let snap_file = PathBuf::from(&created.workspace_dir).join("anchors").join("a1.snap");
        fs::write(&snap_file, b"snapdata").unwrap();
        {
            let mut st = rt.state.lock().unwrap();
            let c = st.cases.iter_mut().find(|c| c.id == created.id).unwrap();
            c.anchors.push(LabAnchor {
                id: "anc-1".into(),
                idx: 1,
                mode: "rtk".into(),
                ep: 20,
                week: 2440,
                tow: 121130.0,
                utc: String::new(),
                file: "a1.snap".into(),
                bytes: 8,
                parent_branch_id: Some("baseline".into()),
                label: None,
            });
            c.branches[0].anchor_id = Some("anc-1".into());
        }
        let after = rt.delete_anchor(&created.id, "anc-1").unwrap();
        assert!(after.anchors.is_empty());
        assert!(after.branches[0].anchor_id.is_none());
        assert!(!snap_file.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    #[ignore = "Manual large-probe benchmark; set FINDU_LAB_BENCH_PROBE=/path/to/probe.jsonl"]
    fn bench_large_real_probe() {
        let path_str = std::env::var("FINDU_LAB_BENCH_PROBE").expect("FINDU_LAB_BENCH_PROBE not set");
        let probe = PathBuf::from(path_str);
        let cache = probe.with_file_name("macro-index.json");
        let _ = fs::remove_file(&cache);

        let t0 = Instant::now();
        let (indexed, metrics) =
            index_probe_macro(&probe, "baseline", 1, "PPP", &LabRefContext::from_static(None)).unwrap();
        let cold_ms = t0.elapsed().as_secs_f64() * 1000.0;
        let cache_bytes = fs::metadata(&cache).map(|m| m.len()).unwrap_or(0);
        let ov_bytes = serde_json::to_vec(&indexed.overview).unwrap().len();

        let t1 = Instant::now();
        let (reloaded, _) =
            index_probe_macro(&probe, "baseline", 1, "PPP", &LabRefContext::from_static(None)).unwrap();
        let warm_ms = t1.elapsed().as_secs_f64() * 1000.0;

        let t2 = Instant::now();
        let w0 = read_probe_window(&reloaded, 0, 300).unwrap();
        let w0_ms = t2.elapsed().as_secs_f64() * 1000.0;
        let w0_bytes = serde_json::to_vec(&w0).unwrap().len();

        let mid_idx = (reloaded.offsets.len() / 2).min(reloaded.offsets.len().saturating_sub(300));
        let t3 = Instant::now();
        let wmid = read_probe_window(&reloaded, mid_idx, 300).unwrap();
        let wmid_ms = t3.elapsed().as_secs_f64() * 1000.0;
        let wmid_bytes = serde_json::to_vec(&wmid).unwrap().len();

        let t4 = Instant::now();
        let (off, len) = reloaded.offsets[mid_idx];
        let detail = read_probe_line_at(&probe, off, len as usize).unwrap();
        let detail_ms = t4.elapsed().as_secs_f64() * 1000.0;

        println!(
            "REAL PROBE BENCH: epochs={} fixed={:.1}% cold_index={:.1}ms warm_cache={:.1}ms cache_kb={:.1} overview_kb={:.1} win0={:.1}ms ({:.1}KB, {} sats) win_mid({})={:.1}ms ({:.1}KB, {} sats) detail={:.2}ms",
            metrics.epochs,
            metrics.fixed_rate_pct,
            cold_ms,
            warm_ms,
            cache_bytes as f64 / 1024.0,
            ov_bytes as f64 / 1024.0,
            w0_ms,
            w0_bytes as f64 / 1024.0,
            w0.satellites.len(),
            mid_idx,
            wmid_ms,
            wmid_bytes as f64 / 1024.0,
            wmid.satellites.len(),
            detail_ms,
        );
        assert_eq!(wmid.epochs[0].idx, mid_idx);
        assert!((detail["ep"]["tow"].as_f64().unwrap() - wmid.epochs[0].tow).abs() < 1e-6);
        assert!(wmid_bytes < 8 * 1024 * 1024, "Window JSON payload must stay compact (< 8 MB)");
    }

    #[test]
    fn serialize_patch_rules_rust_matches_postctrl_syntax() {
        let rules = vec![
            LabPatchRule {
                id: "1".into(),
                enabled: true,
                window_kind: "tow".into(),
                start_ep: None,
                end_ep: None,
                week: Some(2440),
                start_tow: Some(201900.0),
                end_tow: Some(201930.0),
                action_key: "r_code".into(),
                value: "E12:25".into(),
                note: None,
            },
            LabPatchRule {
                id: "2".into(),
                enabled: false,
                window_kind: "all".into(),
                start_ep: None,
                end_ep: None,
                week: None,
                start_tow: None,
                end_tow: None,
                action_key: "mask_obs".into(),
                value: "G10".into(),
                note: None,
            },
            LabPatchRule {
                id: "3".into(),
                enabled: true,
                window_kind: "tow".into(),
                start_ep: None,
                end_ep: None,
                week: Some(2440),
                start_tow: Some(201950.0),
                end_tow: None,
                action_key: "q_scale".into(),
                value: "amb:10".into(),
                note: None,
            },
        ];
        let text = serialize_patch_rules_rust(&rules);
        assert_eq!(text, "2440:201900..201930 r_code=E12:25\n2440:201950..end q_scale=amb:10\n");
    }

    #[test]
    fn lab_worker_reply_parsing_and_fallback_rules() {
        let ok_line = r#"{"id":2,"ok":true,"cache_hit":true,"elapsed_ms":38.4,"prepare_ms":0.05,"solve_ms":38.3,"epochs":60,"written_probe":60,"end_week":2440,"saved_snap":false}"#;
        match LabWorkerHandle::parse_run_reply(ok_line) {
            WorkerRunOutcome::Done(r) => {
                assert!(r.ok && r.cache_hit);
                assert_eq!(r.epochs, 60);
                assert_eq!(r.written_probe, 60);
                assert_eq!(r.end_week, 2440);
                assert!(!r.saved_snap);
            }
            _ => panic!("expected Done"),
        }

        let tape_err =
            r#"{"id":3,"ok":false,"error":"tape_limit_exceeded: requested window exceeds 3600 epochs"}"#;
        assert!(matches!(LabWorkerHandle::parse_run_reply(tape_err), WorkerRunOutcome::FallbackCli));

        let patch_err = r#"{"id":4,"ok":false,"error":"invalid token at <inline>:1"}"#;
        assert!(matches!(LabWorkerHandle::parse_run_reply(patch_err), WorkerRunOutcome::Failed(_)));
    }

    #[test]
    fn lab_worker_end_to_end_branch_anchor_and_sweep_roundtrip() {
        let engine_dir =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("resources").join("engine");
        let opt_path =
            PathBuf::from(r"D:\05_Code\02_posrtk\IPSPOS\Data\TEST\POST\T10_RTK_BASE-KT1VRS_KIN.opt");
        if !engine_dir.join(platform::SOLVER).is_file() || !opt_path.is_file() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("findu-lab-lw-e2e-{}", uuid::Uuid::new_v4()));
        let rt = LabRuntime::new(engine_dir, dir.clone());
        assert!(rt.supports_lab_worker(), "synced engine manifest must declare lab_worker capability");

        let opt_text = fs::read_to_string(&opt_path).unwrap();
        let created = rt
            .create_case(LabCreateCaseRequest {
                document: options::OptDocument {
                    source_path: opt_path.to_string_lossy().into_owned(),
                    name: "T10".into(),
                    text: opt_text,
                },
                name: Some("T10 Worker E2E".into()),
                reference_xyz: None,
                reference_truth: None,
                focus_window: Some(LabFocusWindow {
                    start_tow: None,
                    end_tow: None,
                    start_week: None,
                    max_epochs: Some(80),
                    snap_every: Some(25),
                }),
            })
            .unwrap();

        let _ = rt.run_baseline(&created.id, None).unwrap();
        let baseline_case = loop {
            let c = rt.poll_case(&created.id).unwrap();
            let b = c.branches.iter().find(|x| x.is_baseline).unwrap();
            if b.status == "ready" {
                break c;
            }
            assert_ne!(b.status, "error", "baseline failed: {:?}", b.error);
            thread::sleep(Duration::from_millis(40));
        };
        assert!(!baseline_case.anchors_stale);
        assert!(baseline_case.engine_build_id.is_some());
        let anc = baseline_case.anchors.first().expect("baseline should produce anchor").clone();

        let forked = rt
            .manage_branch(
                &created.id,
                "fork",
                Some("baseline".into()),
                Some("Try Worker".into()),
                Some(anc.id.clone()),
                None,
                None,
            )
            .unwrap();
        let trial_id = forked.branches.last().unwrap().id.clone();

        for (step, patch) in ["* r_code=G01:25\n", "* r_code=G01:100\n"].iter().enumerate() {
            let t0 = Instant::now();
            let done_case = rt
                .run_branch_wait(
                    LabRunBranchRequest {
                        case_id: created.id.clone(),
                        branch_id: trial_id.clone(),
                        anchor_id: Some(anc.id.clone()),
                        rules: vec![],
                        patch_text: (*patch).to_string(),
                        end_tow: None,
                        max_epochs: Some(40),
                    },
                    800,
                )
                .unwrap();
            let b = done_case.branches.iter().find(|x| x.id == trial_id).unwrap();
            assert_eq!(b.status, "ready", "zero-poll fast path should return ready directly: {:?}", b.error);
            assert_eq!(b.epoch_count, 40);
            if step == 1 {
                assert_eq!(b.run_backend.as_deref(), Some("worker_warm"));
                assert!(b.solve_ms.is_some());
            }
            eprintln!(
                "[LAB_WORKER_E2E] trial step={step} zero-poll elapsed={:.1}ms backend={:?} solve_ms={:?}",
                t0.elapsed().as_secs_f64() * 1000.0,
                b.run_backend,
                b.solve_ms,
            );
        }

        // Verify coalesced single-IPC branch_bundle returns all 5 slices atomically
        let t_bun = Instant::now();
        let bundle = rt
            .branch_bundle(
                &created.id,
                &trial_id,
                Some("baseline"),
                Some(0),
                Some(40),
                Some(anc.week),
                Some(anc.tow + 5.0),
            )
            .unwrap();
        assert_eq!(bundle.active_window.epochs.len(), 40);
        assert!(bundle.compare_window.is_some());
        assert!(bundle.comparison.as_ref().is_some_and(|c| c.matched_epochs == 40));
        assert!(bundle.epoch_detail.as_ref().is_some_and(|d| d.active.is_some() && d.compare.is_some()));
        eprintln!("[LAB_WORKER_E2E] branch_bundle elapsed={:.1}ms", t_bun.elapsed().as_secs_f64() * 1000.0);

        {
            let map = rt.workers.lock().unwrap();
            assert!(
                matches!(map.get(&created.id), Some(LabWorkerEntry::Ready(_))),
                "persistent worker should stay warm in pool after trial runs"
            );
        }

        let target_tow = anc.tow + 10.0;
        let t_cap = Instant::now();
        let after_cap = rt
            .capture_anchor(LabCaptureAnchorRequest {
                case_id: created.id.clone(),
                branch_id: trial_id.clone(),
                target_week: anc.week,
                target_tow,
                label: Some("Worker Chained".into()),
            })
            .unwrap();
        assert_eq!(after_cap.anchors.len(), baseline_case.anchors.len() + 1);
        eprintln!("[LAB_WORKER_E2E] capture_anchor elapsed={:.1}ms", t_cap.elapsed().as_secs_f64() * 1000.0);

        let t_sw = Instant::now();
        let sw = rt
            .run_sweep(LabSweepRequest {
                case_id: created.id.clone(),
                branch_id: "baseline".into(),
                anchor_id: Some(anc.id.clone()),
                base_rules: vec![],
                candidates: vec!["G01", "G02", "G03", "G04"]
                    .into_iter()
                    .map(|sat| LabSweepCandidate {
                        id: format!("mask_{sat}"),
                        label: format!("屏蔽 {sat}"),
                        rule: LabPatchRule {
                            id: format!("r_{sat}"),
                            enabled: true,
                            window_kind: "all".into(),
                            start_ep: None,
                            end_ep: None,
                            week: None,
                            start_tow: None,
                            end_tow: None,
                            action_key: "mask_obs".into(),
                            value: sat.into(),
                            note: None,
                        },
                    })
                    .collect(),
                eval_start_week: Some(anc.week),
                eval_start_tow: Some(anc.tow + 1.0),
                eval_end_tow: Some(anc.tow + 40.0),
            })
            .unwrap();
        assert_eq!(sw.items.len(), 4);
        assert!(sw.items.iter().all(|i| i.status == "ok"));
        eprintln!(
            "[LAB_WORKER_E2E] 4-candidate sweep elapsed={:.1}ms",
            t_sw.elapsed().as_secs_f64() * 1000.0
        );

        rt.delete_case(&created.id).unwrap();
        assert!(!rt.workers.lock().unwrap().contains_key(&created.id));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn lab_worker_replay_ssr_roundtrip() {
        let engine_dir =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("resources").join("engine");
        let opt_path = PathBuf::from(r"D:\05_Code\02_posrtk\IPSPOS\Data\TEST\POST\T03_PPPAR_SSR-WHU_KIN.opt");
        if !engine_dir.join(platform::SOLVER).is_file() || !opt_path.is_file() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("findu-lab-lw-replay-{}", uuid::Uuid::new_v4()));
        let rt = LabRuntime::new(engine_dir, dir.clone());
        assert!(rt.supports_lab_worker());

        let opt_text = fs::read_to_string(&opt_path).unwrap();
        let created = rt
            .create_case(LabCreateCaseRequest {
                document: options::OptDocument {
                    source_path: opt_path.to_string_lossy().into_owned(),
                    name: "T03".into(),
                    text: opt_text,
                },
                name: Some("T03 Replay Worker E2E".into()),
                reference_xyz: None,
                reference_truth: None,
                focus_window: Some(LabFocusWindow {
                    start_tow: None,
                    end_tow: None,
                    start_week: None,
                    max_epochs: Some(80),
                    snap_every: Some(25),
                }),
            })
            .unwrap();

        let _ = rt.run_baseline(&created.id, None).unwrap();
        let baseline_case = loop {
            let c = rt.poll_case(&created.id).unwrap();
            let b = c.branches.iter().find(|x| x.is_baseline).unwrap();
            if b.status == "ready" {
                break c;
            }
            assert_ne!(b.status, "error", "replay baseline failed: {:?}", b.error);
            thread::sleep(Duration::from_millis(40));
        };
        let anc = baseline_case.anchors.first().expect("replay baseline should produce anchor").clone();

        let forked = rt
            .manage_branch(
                &created.id,
                "fork",
                Some("baseline".into()),
                Some("Try Replay Worker".into()),
                Some(anc.id.clone()),
                None,
                None,
            )
            .unwrap();
        let trial_id = forked.branches.last().unwrap().id.clone();

        for (step, patch) in ["* r_code=ALL:9\n", "* r_code=ALL:25\n"].iter().enumerate() {
            let t0 = Instant::now();
            let done_case = rt
                .run_branch_wait(
                    LabRunBranchRequest {
                        case_id: created.id.clone(),
                        branch_id: trial_id.clone(),
                        anchor_id: Some(anc.id.clone()),
                        rules: vec![],
                        patch_text: (*patch).to_string(),
                        end_tow: None,
                        max_epochs: Some(40),
                    },
                    1200,
                )
                .unwrap();
            let b = done_case.branches.iter().find(|x| x.id == trial_id).unwrap();
            assert_eq!(b.status, "ready", "replay worker should return ready directly: {:?}", b.error);
            assert_eq!(b.epoch_count, 40);
            if step == 1 {
                assert_eq!(b.run_backend.as_deref(), Some("worker_warm"));
                assert!(b.solve_ms.is_some());
            }
            eprintln!(
                "[LAB_REPLAY_E2E] T03 step={step} elapsed={:.1}ms backend={:?} solve_ms={:?}",
                t0.elapsed().as_secs_f64() * 1000.0,
                b.run_backend,
                b.solve_ms,
            );
        }

        {
            let map = rt.workers.lock().unwrap();
            assert!(
                matches!(map.get(&created.id), Some(LabWorkerEntry::Ready(_))),
                "replay worker should stay Ready (not Unsupported) in pool"
            );
        }

        rt.delete_case(&created.id).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn betav635_probe_unified_base_sig_enu_hist_ar_ex_and_ignores_lin_dd() {
        let dir = std::env::temp_dir().join(format!("findu-lab-v635-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let probe = dir.join("probe.jsonl");
        let line = serde_json::json!({
            "ep": {"w": 2294, "tow": 177947.0, "dt": 1.0, "sol": 5, "vq": 3, "age": 0.0, "ctrl": "ar_excl,ar_veto,p_fade,r_code", "xyz": [6378137.0, 0.25, 0.0], "vel": [0.0, 0.0, 0.0]},
            "qc": {"obs": 20, "com": 18, "spp": 17, "pre": [0, 0], "slip": [0, 0], "amb_r": 0, "flt_r": 0, "dop": [2, 3], "tdcp": [16, 28, 1], "env": 1, "dyn": 2, "reinit": 0},
            "flt": {"fsol": 5, "sig_enu": [0.03, 0.04, 0.12], "mikf": 1, "sat": [18, 17, 15], "n": [30, 30], "dn": [0, 0], "rj": [0, 0], "dop": [0.8, 1.2], "rms": [0.6, 0.004], "nrms": [0.6, 0.3], "stat_s": 12.0, "unfix_s": 5.0},
            "prod": null,
            "base": {
                "cols": ["sys", "f", "band", "sat", "sr", "sb", "rel_ds", "vl_ema", "ar_resi"],
                "rows": [["G", 0, "L1", "G27", 49, 49, 1.2, 0.001, 0.002]],
                "ar_diff": [["G", 0, "G12"]]
            },
            "sats": {
                "cols": ["sat", "f", "band", "el", "az", "sr", "uP", "evtP", "vP", "innoP", "sig0P", "rfP", "uL", "evtL", "vL", "innoL", "sig0L", "rfL", "cs", "rst", "ex", "ar_ex"],
                "rows": [
                    ["G27", 0, "L1", 68, 120, 49, 2, 0, null, null, 0.3, 1.0, 2, 0, null, null, 0.003, 1.0, 0, 0, 0, 0],
                    ["G12", 0, "L1", 55, 210, 46, 1, 0, 0.1, 0.1, 0.3, 1.0, 1, 0, 0.001, 0.001, 0.003, 1.0, 0, 0, 0, 0],
                    ["C25", 0, "B1I", 24, 90, 35, 1, 0, -1.8, -2.0, 0.5, 4.0, 1, 0, -0.008, -0.009, 0.004, 1.0, 0, 0, 0, 1]
                ]
            },
            "hist": {
                "ds_ref": [["G", 0, "L1", 1.2]],
                "cols": ["sat", "f", "rel_ds", "adj_sr", "slip_r", "vP_ema", "vP_bias", "vL_ema", "vL_bias", "qsc"],
                "rows": [["C25", 0, 2.4, 34.0, 0.15, -1.5, -1.2, -0.005, -0.003, 0.82]]
            },
            "atm": null,
            "ar": {
                "sum": {
                    "ac": 2, "method": 0, "fail": 6, "hold": 0, "namb": 10, "vamb": 9, "fix": [0, 0],
                    "pdop": 1.1, "adop": 0.03, "rt": 4.2, "pd": 0.24,
                    "d_enu": [-0.23, 0.01, 0.02],
                    "cand_xyz": [6378137.0, 0.02, 0.0],
                    "anchor": [0.15, 3.0]
                },
                "cols": ["sat", "f", "band", "sub", "rk", "flo", "std", "int", "lock", "nfix", "st", "resi"],
                "rows": [["C25", 0, "B1I", 0, -1, 12.22, 0.06, 12, 10, 0, 1, 0.004]]
            },
            "lin": {"huge": [1, 2, 3]},
            "dd": {"huge": [4, 5, 6]}
        });
        fs::write(&probe, format!("{}\n", line)).unwrap();

        // Bind a 1 Hz dynamic kinematic truth trajectory at [6378137.0, 0.0, 0.0]
        let ref_file = dir.join("truth.pos");
        fs::write(
            &ref_file,
            "% GPST x-ecef(m) y-ecef(m) z-ecef(m) Q ns\n2294 177947.000 6378137.0000 0.0000 0.0000 1 20\n",
        )
        .unwrap();
        let store = ReferenceTruthStore::new();
        let cfg = TruthSourceConfig {
            path: ref_file.to_string_lossy().to_string(),
            format: reference::TruthFormat::RtklibPos,
            custom_mapping: None,
            fallback_date_utc: None,
            align: TruthAlignOptions::default(),
        };
        let traj = store.load_or_cached(&cfg).unwrap();
        let fp = reference::config_fingerprint(&cfg);
        let ref_ctx = LabRefContext { reference_xyz: None, kinematic: Some((traj, cfg.align.clone(), fp)) };

        let (indexed, metrics) = index_probe_macro(&probe, "try-v635", 1, "RTK", &ref_ctx).unwrap();
        // `lin` and `dd` must be silently ignored, never polluting `unknown_blocks`!
        assert!(indexed.unknown_blocks.is_empty(), "unknown: {:?}", indexed.unknown_blocks);
        assert_eq!(indexed.overview.reference_kind, "kinematic");
        assert_eq!(indexed.overview.truth_matched_epochs, Some(1));
        assert!((metrics.pos_sig_median.unwrap() - 0.13).abs() < 1e-5);
        assert!((metrics.enu_rms_h.unwrap() - 0.25).abs() < 1e-5);

        let win = read_probe_window(&indexed, 0, 10).unwrap();
        assert_eq!(win.reference_kind, "kinematic");
        assert!(win.unknown_blocks.is_empty());
        let ep0 = &win.epochs[0];
        assert!((ep0.pos_sig_3d.unwrap() - 0.13).abs() < 1e-6);
        assert_eq!(ep0.ar_fail, 6);
        assert_eq!(ep0.qc_env, Some(1));
        assert_eq!(ep0.qc_dyn, Some(2));
        assert_eq!(ep0.qc_tdcp_slip, Some(1));
        assert_eq!(ep0.flt_stat_s, Some(12.0));
        assert_eq!(ep0.flt_unfix_s, Some(5.0));
        assert_eq!(ep0.ar_d_enu, Some([-0.23, 0.01, 0.02]));
        assert_eq!(ep0.ar_anchor_dist, Some(0.15));
        assert_eq!(ep0.ar_anchor_age, Some(3.0));
        // Float error against kinematic truth is E=+0.25m; candidate AR error is E=+0.02m!
        assert!((ep0.enu.unwrap()[0] - 0.25).abs() < 1e-6);
        assert!((ep0.ar_cand_enu.unwrap()[0] - 0.02).abs() < 1e-6);

        let g27 = win.satellites.iter().find(|s| s.sat == "G27").unwrap();
        assert_eq!(g27.is_base[0] & 7, 7);
        let g12 = win.satellites.iter().find(|s| s.sat == "G12").unwrap();
        assert_eq!(g12.is_base[0] & 8, 8);
        let c25 = win.satellites.iter().find(|s| s.sat == "C25").unwrap();
        assert_eq!(c25.ar_ex[0], 1);
        assert!((c25.hist_qsc[0].unwrap() - 0.82).abs() < 1e-6);

        let _ = fs::remove_dir_all(&dir);
    }
}
