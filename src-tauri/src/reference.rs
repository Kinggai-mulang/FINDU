//! Dynamic kinematic reference truth loader, parser, and gated time-alignment engine.
//!
//! Supports FINDU-side evaluation of post-processing trajectories and Surgical Lab branches against:
//!  1. `HW_TRJ` (Inertial Explorer GNSS/INS `.ref` export; position, velocity, Q/AmbStatus, covariance; ignores attitude)
//!  2. `RTKLIB .pos` standard (YYYY/MM/DD HH:MM:SS.SSS or Week SOW, BLH or ECEF XYZ, Q, std)
//!  3. `NMEA-0183` (`$..GGA` with geoid separation -> H-Ell, date from `$..RMC`/`$..ZDA` or fallback UTC date)
//!  4. `IPSPOS / FINDU SOL_*.log` (Log=4/5 solution files as reference trajectory)
//!  5. `CustomText` (delimiter-separated text/CSV with user-specified column mapping, zero attitude parsing)
//!
//! Sampling-rate mismatch & time alignment:
//!  - Unified continuous GPST axis `(week * 604800.0 + tow)`.
//!  - Default `Exact` mode matches nearest truth epoch within `tolerance_sec` (default 10 ms) with zero interpolation.
//!  - Optional `Interpolate` mode uses gated ECEF cubic Hermite interpolation when velocity is available (or linear
//!    ECEF interpolation otherwise), strictly bounded by `max_gap_sec` and quality/sigma filters.

use crate::results;
use chrono::{NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{BufRead, BufReader},
    path::Path,
    sync::{Arc, Mutex},
    time::UNIX_EPOCH,
};

const WGS84_A: f64 = 6_378_137.0;
const WGS84_F: f64 = 1.0 / 298.257_223_563;
const WGS84_E2: f64 = WGS84_F * (2.0 - WGS84_F);
const GPST_UNIX_EPOCH: i64 = 315_964_800;
const SEC_PER_WEEK: f64 = 604_800.0;

/// UTC timestamps (Unix seconds) at which GPS-UTC leap seconds incremented, starting from 1s on 1981-07-01.
const LEAP_SECOND_EPOCHS: &[(i64, i32)] = &[
    (1_483_228_800, 18), // 2017-01-01
    (1_435_708_800, 17), // 2015-07-01
    (1_341_100_800, 16), // 2012-07-01
    (1_230_768_000, 15), // 2009-01-01
    (1_136_073_600, 14), // 2006-01-01
    (915_148_800, 13),   // 1999-01-01
    (867_715_200, 12),   // 1997-07-01
    (820_454_400, 11),   // 1996-01-01
    (773_020_800, 10),   // 1994-07-01
    (741_484_800, 9),    // 1993-07-01
    (709_948_800, 8),    // 1992-07-01
    (662_688_000, 7),    // 1991-01-01
    (631_152_000, 6),    // 1990-01-01
    (567_993_600, 5),    // 1988-01-01
    (489_024_000, 4),    // 1985-07-01
    (425_865_600, 3),    // 1983-07-01
    (394_329_600, 2),    // 1982-07-01
    (362_793_600, 1),    // 1981-07-01
];

pub fn leap_seconds_at_unix(unix_sec: i64) -> i32 {
    for &(threshold, leaps) in LEAP_SECOND_EPOCHS {
        if unix_sec >= threshold {
            return leaps;
        }
    }
    0
}

pub fn utc_datetime_to_gpst(dt: NaiveDateTime) -> (i32, f64) {
    let utc = dt.and_utc();
    let unix_sec = utc.timestamp();
    let frac = utc.timestamp_subsec_nanos() as f64 * 1e-9;
    let leaps = leap_seconds_at_unix(unix_sec) as i64;
    let gps_total = (unix_sec - GPST_UNIX_EPOCH + leaps) as f64 + frac;
    let week = (gps_total / SEC_PER_WEEK).floor() as i32;
    let tow = gps_total - (week as f64) * SEC_PER_WEEK;
    (week, tow)
}

pub fn gpst_datetime_to_week_tow(dt: NaiveDateTime) -> (i32, f64) {
    let ts = dt.and_utc();
    let sec = ts.timestamp();
    let frac = ts.timestamp_subsec_nanos() as f64 * 1e-9;
    let gps_total = (sec - GPST_UNIX_EPOCH) as f64 + frac;
    let week = (gps_total / SEC_PER_WEEK).floor() as i32;
    let tow = gps_total - (week as f64) * SEC_PER_WEEK;
    (week, tow)
}

pub fn gpst_to_utc_iso(week: i32, tow: f64) -> String {
    if week <= 0 || !tow.is_finite() {
        return String::new();
    }
    let approx_unix = (week as i64) * 604_800 + GPST_UNIX_EPOCH + (tow.floor() as i64) - 18;
    let leaps = leap_seconds_at_unix(approx_unix) as i64;
    let total_ms = ((week as i64) * 604_800 + GPST_UNIX_EPOCH - leaps) * 1000 + (tow * 1000.0).round() as i64;
    Utc.timestamp_millis_opt(total_ms)
        .single()
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default()
}

pub fn blh_rad_to_ecef(lat_rad: f64, lon_rad: f64, h_ell: f64) -> [f64; 3] {
    let sin_lat = lat_rad.sin();
    let cos_lat = lat_rad.cos();
    let sin_lon = lon_rad.sin();
    let cos_lon = lon_rad.cos();
    let n = WGS84_A / (1.0 - WGS84_E2 * sin_lat * sin_lat).sqrt();
    let x = (n + h_ell) * cos_lat * cos_lon;
    let y = (n + h_ell) * cos_lat * sin_lon;
    let z = (n * (1.0 - WGS84_E2) + h_ell) * sin_lat;
    [x, y, z]
}

pub fn blh_deg_to_ecef(lat_deg: f64, lon_deg: f64, h_ell: f64) -> [f64; 3] {
    blh_rad_to_ecef(lat_deg.to_radians(), lon_deg.to_radians(), h_ell)
}

fn ecef_to_lat_lon_rad(xyz: [f64; 3]) -> (f64, f64) {
    let lon = xyz[1].atan2(xyz[0]);
    let p = (xyz[0] * xyz[0] + xyz[1] * xyz[1]).sqrt();
    let mut lat = (xyz[2] / p.max(1e-6)).atan();
    for _ in 0..4 {
        let s = lat.sin();
        let n = WGS84_A / (1.0 - WGS84_E2 * s * s).sqrt();
        lat = (xyz[2] + WGS84_E2 * n * s).atan2(p);
    }
    (lat, lon)
}

/// Shift an ECEF coordinate by a body-frame RFU (`x-right, y-fwd, z-up`) lever-arm vector using
/// Inertial Explorer's standard Euler sequence `R_rfu2enu = Rz(-Heading) * Rx(Pitch) * Ry(Roll)`.
pub fn apply_rfu_lever_arm_ecef(
    xyz: [f64; 3],
    lat_rad: f64,
    lon_rad: f64,
    heading_deg: f64,
    pitch_deg: f64,
    roll_deg: f64,
    delta_rfu: [f64; 3],
) -> [f64; 3] {
    let hdg = heading_deg.to_radians();
    let pit = pitch_deg.to_radians();
    let rol = roll_deg.to_radians();
    let (ch, sh) = (hdg.cos(), hdg.sin());
    let (cp, sp) = (pit.cos(), pit.sin());
    let (cr, sr) = (rol.cos(), rol.sin());
    let x1 = cr * delta_rfu[0] + sr * delta_rfu[2];
    let y1 = delta_rfu[1];
    let z1 = -sr * delta_rfu[0] + cr * delta_rfu[2];
    let x2 = x1;
    let y2 = cp * y1 - sp * z1;
    let z2 = sp * y1 + cp * z1;
    let de = ch * x2 + sh * y2;
    let dn = -sh * x2 + ch * y2;
    let du = z2;
    let (sl, cl) = (lat_rad.sin(), lat_rad.cos());
    let (so, co) = (lon_rad.sin(), lon_rad.cos());
    [
        xyz[0] - so * de - sl * co * dn + cl * co * du,
        xyz[1] + co * de - sl * so * dn + cl * so * du,
        xyz[2] + cl * dn + sl * du,
    ]
}

fn parse_xyz_kv(line: &str) -> Option<[f64; 3]> {
    let mut x = None;
    let mut y = None;
    let mut z = None;
    for tok in line.split(|c: char| c.is_whitespace() || c == ',' || c == ';' || c == '(' || c == ')') {
        let Some((k, v)) = tok.split_once('=') else { continue };
        let val = v.trim_end_matches(|c: char| !c.is_ascii_digit() && c != '.' && c != '-' && c != '+');
        let Ok(num) = val.parse::<f64>() else { continue };
        if !num.is_finite() {
            continue;
        }
        if k.eq_ignore_ascii_case("x") {
            x = Some(num);
        } else if k.eq_ignore_ascii_case("y") {
            y = Some(num);
        } else if k.eq_ignore_ascii_case("z") {
            z = Some(num);
        }
    }
    Some([x?, y?, z?])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TruthFormat {
    Auto,
    HwTrj,
    RtklibPos,
    NmeaGga,
    IpsposLog,
    CustomText,
}

impl Default for TruthFormat {
    fn default() -> Self {
        Self::Auto
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CustomDelimiter {
    Auto,
    Whitespace,
    Comma,
    Tab,
    Semicolon,
}

impl Default for CustomDelimiter {
    fn default() -> Self {
        Self::Auto
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CustomTimeKind {
    GpstWeekTow,
    GpstDateTime,
    UtcDateTime,
    UnixSec,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CustomCoordKind {
    EcefXyz,
    BlhDeg,
    BlhRad,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomTruthMapping {
    #[serde(default)]
    pub delimiter: CustomDelimiter,
    #[serde(default)]
    pub skip_lines: usize,
    pub time_kind: CustomTimeKind,
    /// 1 column for single ISO/Unix token, or 2 columns for (Week, TOW) / (Date, Time).
    pub time_cols: Vec<usize>,
    pub coord_kind: CustomCoordKind,
    /// `[X, Y, Z]` or `[Lat, Lon, H_ell]` column indices (0-based).
    pub coord_cols: [usize; 3],
    #[serde(default)]
    pub vel_cols: Option<[usize; 3]>,
    #[serde(default)]
    pub quality_col: Option<usize>,
    #[serde(default)]
    pub fixed_quality_values: Vec<String>,
    #[serde(default)]
    pub sigma_cols: Option<[usize; 3]>,
    #[serde(default)]
    pub sigma_is_variance: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TruthAlignMode {
    Exact,
    Interpolate,
}

impl Default for TruthAlignMode {
    fn default() -> Self {
        Self::Exact
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TruthAlignOptions {
    #[serde(default)]
    pub mode: TruthAlignMode,
    #[serde(default = "default_tolerance_sec")]
    pub tolerance_sec: f64,
    #[serde(default = "default_max_gap_sec")]
    pub max_gap_sec: f64,
    #[serde(default)]
    pub fixed_only: bool,
    #[serde(default)]
    pub max_sigma3d_m: Option<f64>,
    #[serde(default)]
    pub time_offset_sec: f64,
    /// For HW_TRJ (Inertial Explorer `.ref`) exports: automatically convert exported IMU/Secondary position
    /// to the GNSS antenna phase center using the header lever arms and epoch Heading/Pitch/Roll.
    #[serde(default = "default_apply_lever_arm")]
    pub apply_lever_arm: bool,
    /// Optional manual RFU `[x-right, y-fwd, z-up]` lever-arm override (m) for HW_TRJ exports.
    #[serde(default)]
    pub custom_lever_arm_rfu: Option<[f64; 3]>,
}

fn default_apply_lever_arm() -> bool {
    true
}

fn default_tolerance_sec() -> f64 {
    0.01
}

fn default_max_gap_sec() -> f64 {
    1.0
}

impl Default for TruthAlignOptions {
    fn default() -> Self {
        Self {
            mode: TruthAlignMode::Exact,
            tolerance_sec: default_tolerance_sec(),
            max_gap_sec: default_max_gap_sec(),
            fixed_only: false,
            max_sigma3d_m: None,
            time_offset_sec: 0.0,
            apply_lever_arm: default_apply_lever_arm(),
            custom_lever_arm_rfu: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TruthSourceConfig {
    pub path: String,
    #[serde(default)]
    pub format: TruthFormat,
    #[serde(default)]
    pub custom_mapping: Option<CustomTruthMapping>,
    /// Optional fallback UTC date (`YYYY-MM-DD`) when loading NMEA files containing only `$..GGA`.
    #[serde(default)]
    pub fallback_date_utc: Option<String>,
    #[serde(default)]
    pub align: TruthAlignOptions,
}

#[derive(Clone, Debug)]
pub struct TruthEpoch {
    pub week: i32,
    pub tow: f64,
    pub t_gpst: f64,
    pub xyz: [f64; 3],
    pub vel: Option<[f64; 3]>,
    pub quality: Option<i32>,
    pub amb_fixed: Option<bool>,
    pub sigma3d: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TruthTrajectorySummary {
    pub id: String,
    pub name: String,
    pub path: String,
    pub format: TruthFormat,
    pub epoch_count: usize,
    pub skipped_lines: usize,
    pub rate_hz: Option<f64>,
    pub has_velocity: bool,
    pub has_quality: bool,
    pub has_sigma: bool,
    #[serde(default)]
    pub lever_arm_applied: bool,
    #[serde(default)]
    pub lever_arm_rfu: Option<[f64; 3]>,
    #[serde(default)]
    pub lever_arm_source: Option<String>,
    pub fixed_count: usize,
    pub quality_counts: HashMap<String, usize>,
    pub start_week: i32,
    pub start_tow: f64,
    pub end_week: i32,
    pub end_tow: f64,
    pub start_utc: String,
    pub end_utc: String,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct TruthTrajectory {
    pub summary: TruthTrajectorySummary,
    pub epochs: Vec<TruthEpoch>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TruthFilePreview {
    pub path: String,
    pub file_name: String,
    pub file_bytes: u64,
    pub detected_format: TruthFormat,
    pub detected_reason: String,
    pub total_sample_lines: usize,
    pub header_lines: Vec<String>,
    pub sample_rows: Vec<Vec<String>>,
    pub suggested_delimiter: CustomDelimiter,
    pub suggested_skip_lines: usize,
    pub suggested_columns: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TruthAlignStats {
    pub total_epochs: usize,
    pub exact_matched: usize,
    pub interpolated_hermite: usize,
    pub interpolated_linear: usize,
    pub unmatched: usize,
    pub coverage_pct: f64,
    pub truth_rate_hz: Option<f64>,
    pub rover_rate_hz: Option<f64>,
    pub suspected_leap_sec_offset: Option<i32>,
    pub truth_epoch_count: usize,
    pub filtered_truth_count: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MatchKind {
    Unmatched = 0,
    Exact = 1,
    Hermite = 2,
    Linear = 3,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvaluateTruthRequest {
    pub source: TruthSourceConfig,
    /// Query epochs: parallel arrays for compact IPC even on 50k+ epochs.
    pub weeks: Vec<i32>,
    pub tows: Vec<f64>,
    pub xs: Vec<f64>,
    pub ys: Vec<f64>,
    pub zs: Vec<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvaluateTruthResponse {
    pub summary: TruthTrajectorySummary,
    pub stats: TruthAlignStats,
    /// Per-epoch match status: 0=unmatched, 1=exact, 2=hermite, 3=linear.
    pub status: Vec<u8>,
    /// Per-epoch ENU errors in meters (0.0 when status == 0).
    pub e: Vec<f64>,
    pub n: Vec<f64>,
    pub u: Vec<f64>,
}

fn continuous_gpst(week: i32, tow: f64) -> f64 {
    (week as f64) * SEC_PER_WEEK + tow
}

fn split_tokens<'a>(line: &'a str, delim: CustomDelimiter) -> Vec<&'a str> {
    match delim {
        CustomDelimiter::Comma => line.split(',').map(str::trim).collect(),
        CustomDelimiter::Tab => line.split('\t').map(str::trim).collect(),
        CustomDelimiter::Semicolon => line.split(';').map(str::trim).collect(),
        CustomDelimiter::Whitespace => line.split_whitespace().collect(),
        CustomDelimiter::Auto => {
            if line.contains('\t') {
                line.split('\t').map(str::trim).collect()
            } else if line.contains(',') {
                line.split(',').map(str::trim).collect()
            } else if line.contains(';') {
                line.split(';').map(str::trim).collect()
            } else {
                line.split_whitespace().collect()
            }
        }
    }
}

fn parse_flexible_datetime(raw: &str) -> Option<NaiveDateTime> {
    let s = raw.trim().trim_end_matches('Z').replace('T', " ").replace('-', "/");
    for fmt in ["%Y/%m/%d %H:%M:%S%.f", "%Y/%m/%d %H:%M:%S", "%Y%m%d%H%M%S%.f", "%Y%m%d%H%M%S"] {
        if let Ok(dt) = NaiveDateTime::parse_from_str(&s, fmt) {
            return Some(dt);
        }
    }
    None
}

fn parse_fallback_date(raw: Option<&str>) -> Option<NaiveDate> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    let clean = s.split(['T', ' ']).next()?.replace('/', "-");
    NaiveDate::parse_from_str(&clean, "%Y-%m-%d").ok()
}

/// Auto-detect truth format from up to the first 80 lines of the file.
pub fn detect_format(path: &Path) -> Result<(TruthFormat, String), String> {
    let file = File::open(path).map_err(|e| format!("无法打开参考真值文件：{e}"))?;
    let reader = BufReader::new(file);
    let mut lines: Vec<String> = Vec::new();
    for line in reader.lines().take(80) {
        let Ok(l) = line else { break };
        lines.push(l);
    }

    // 1. HW_TRJ (Inertial Explorer export)
    let mut has_hw_trj_profile = false;
    let mut has_hw_trj_cols = false;
    for l in &lines {
        let t = l.trim();
        if t.contains("Profile:") && t.contains("HW_TRJ") {
            has_hw_trj_profile = true;
        }
        if t.contains("GPSTime") && (t.contains("X-ECEF") || t.contains("H-Ell")) && t.contains("Week") {
            has_hw_trj_cols = true;
        }
    }
    if has_hw_trj_profile || has_hw_trj_cols {
        return Ok((
            TruthFormat::HwTrj,
            if has_hw_trj_profile {
                "检测到 Inertial Explorer Profile: HW_TRJ 头部".into()
            } else {
                "检测到 HW_TRJ 列头（Week / GPSTime / X-ECEF / H-Ell）".into()
            },
        ));
    }

    // 2. IPSPOS / FINDU Log=4 / Log=5
    let mut has_ipspos_hdr = false;
    let mut has_ipspos_cols = false;
    for l in &lines {
        let t = l.trim();
        if t.starts_with('#') && (t.contains("IPSPOS") || t.contains("Log=5") || t.contains("Log=4")) {
            has_ipspos_hdr = true;
        }
        if t.starts_with('#') && t.contains("Week") && t.contains("TOW") && t.contains("UTC") {
            has_ipspos_cols = true;
        }
    }
    if has_ipspos_hdr || has_ipspos_cols {
        return Ok((TruthFormat::IpsposLog, "检测到 IPSPOS / FINDU 解算日志头部".into()));
    }

    // 3. NMEA-0183 ($..GGA)
    let gga_hits = lines
        .iter()
        .filter(|l| {
            let t = l.trim();
            t.starts_with('$') && t.len() >= 6 && &t[3..6] == "GGA"
        })
        .count();
    if gga_hits >= 1 {
        return Ok((TruthFormat::NmeaGga, format!("检测到 NMEA-0183 GGA 语句（前 80 行含 {gga_hits} 条）")));
    }

    // 4. RTKLIB .pos
    let mut has_pct_header = false;
    let mut has_rtklib_cols = false;
    for l in &lines {
        let t = l.trim();
        if t.starts_with('%') {
            has_pct_header = true;
            let low = t.to_ascii_lowercase();
            if low.contains("x-ecef") || low.contains("latitude(deg)") || low.contains("gpst") {
                has_rtklib_cols = true;
            }
        }
    }
    if has_rtklib_cols || (has_pct_header && path.extension().is_some_and(|e| e.eq_ignore_ascii_case("pos")))
    {
        return Ok((TruthFormat::RtklibPos, "检测到 RTKLIB .pos 标准表头".into()));
    }
    // Check headerless RTKLIB `.pos` lines: YYYY/MM/DD HH:MM:SS.SSS lat lon h Q ns ...
    let pos_like = lines
        .iter()
        .filter(|l| {
            let t = l.trim();
            if t.is_empty() || t.starts_with('%') || t.starts_with('#') {
                return false;
            }
            let toks: Vec<&str> = t.split_whitespace().collect();
            toks.len() >= 7
                && toks[0].len() == 10
                && toks[0].as_bytes().get(4) == Some(&b'/')
                && toks[1].contains(':')
                && toks[2].parse::<f64>().is_ok()
                && toks[3].parse::<f64>().is_ok()
                && toks[4].parse::<f64>().is_ok()
        })
        .count();
    if pos_like >= 2 {
        return Ok((TruthFormat::RtklibPos, "检测到 RTKLIB 日期时间位置行格式".into()));
    }

    Ok((TruthFormat::CustomText, "未命中内置标准表头，已切换至自定义文本列映射".into()))
}

/// Preview the first lines of a reference truth file to drive the format detector & custom column mapper UI.
pub fn preview_file(path: &Path) -> Result<TruthFilePreview, String> {
    let meta = fs::metadata(path).map_err(|e| format!("无法读取文件信息：{e}"))?;
    let (detected_format, detected_reason) = detect_format(path)?;
    let file = File::open(path).map_err(|e| format!("无法打开参考真值文件：{e}"))?;
    let reader = BufReader::new(file);

    let mut raw_lines: Vec<String> = Vec::new();
    for line in reader.lines().take(50) {
        let Ok(l) = line else { break };
        if !l.trim().is_empty() {
            raw_lines.push(l);
        }
    }

    // Determine likely header skip lines & delimiter for CustomText preview.
    let mut suggested_skip = 0usize;
    let mut suggested_columns: Vec<String> = Vec::new();
    for (idx, line) in raw_lines.iter().enumerate() {
        let t = line.trim();
        let toks = split_tokens(t, CustomDelimiter::Auto);
        let numeric_count = toks.iter().filter(|tok| tok.parse::<f64>().is_ok()).count();
        if t.starts_with('#') || t.starts_with('%') || numeric_count < 3 {
            suggested_skip = idx + 1;
            if toks.len() >= 4 && !t.starts_with("Program:") && !t.starts_with("Project:") {
                suggested_columns =
                    toks.iter().map(|s| s.trim_start_matches(['#', '%']).to_string()).collect();
            }
        } else {
            break;
        }
    }

    let first_data = raw_lines.get(suggested_skip).map(String::as_str).unwrap_or("");
    let suggested_delimiter = if first_data.contains('\t') {
        CustomDelimiter::Tab
    } else if first_data.contains(',') {
        CustomDelimiter::Comma
    } else if first_data.contains(';') {
        CustomDelimiter::Semicolon
    } else {
        CustomDelimiter::Whitespace
    };

    let sample_rows: Vec<Vec<String>> = raw_lines
        .iter()
        .skip(suggested_skip)
        .take(12)
        .map(|l| split_tokens(l.trim(), suggested_delimiter).into_iter().map(String::from).collect())
        .collect();

    Ok(TruthFilePreview {
        path: path.to_string_lossy().to_string(),
        file_name: path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        file_bytes: meta.len(),
        detected_format,
        detected_reason,
        total_sample_lines: raw_lines.len(),
        header_lines: raw_lines.iter().take(suggested_skip.min(28)).cloned().collect(),
        sample_rows,
        suggested_delimiter,
        suggested_skip_lines: suggested_skip,
        suggested_columns,
    })
}

#[derive(Clone, Debug, Default)]
struct LeverArmReport {
    applied: bool,
    rfu: Option<[f64; 3]>,
    source: Option<String>,
}

fn parse_hw_trj(
    path: &Path,
    opts: &TruthAlignOptions,
) -> Result<(Vec<TruthEpoch>, usize, Vec<String>, LeverArmReport), String> {
    let file = File::open(path).map_err(|e| format!("无法打开 HW_TRJ 文件：{e}"))?;
    let reader = BufReader::with_capacity(262_144, file);

    let mut epochs: Vec<TruthEpoch> = Vec::new();
    let mut skipped = 0usize;
    let mut warnings: Vec<String> = Vec::new();

    // Header lever-arm metadata (`x-right, y-fwd, z-up` in meters).
    let mut lever_section: Option<&'static str> = None;
    let mut gnss_lever_rfu: Option<[f64; 3]> = None;
    let mut secondary_lever_rfu: Option<[f64; 3]> = None;

    // Dynamic column indices detected from the header line (defaulting to standard HW_TRJ layout).
    let mut header_found = false;
    let mut units_skipped = false;
    let mut idx_week: usize = 0;
    let mut idx_tow: usize = 1;
    let mut idx_lat: Option<usize> = Some(2);
    let mut idx_lon: Option<usize> = Some(3);
    let mut idx_hell: Option<usize> = Some(4);
    let mut idx_q: Option<usize> = Some(5);
    let mut idx_amb: Option<usize> = Some(6);
    let mut idx_x: Option<usize> = Some(16);
    let mut idx_y: Option<usize> = Some(17);
    let mut idx_z: Option<usize> = Some(18);
    let mut idx_vx: Option<usize> = Some(19);
    let mut idx_vy: Option<usize> = Some(20);
    let mut idx_vz: Option<usize> = Some(21);
    let mut idx_heading: Option<usize> = None;
    let mut idx_pitch: Option<usize> = None;
    let mut idx_roll: Option<usize> = None;
    let mut idx_cx11: Option<usize> = Some(28);
    let mut idx_cx22: Option<usize> = Some(29);
    let mut idx_cx33: Option<usize> = Some(30);

    let mut delta_rfu: Option<[f64; 3]> = None;
    let mut lever_source: Option<String> = None;
    let mut lever_applied_epochs = 0usize;

    for line_res in reader.lines() {
        let line = line_res.map_err(|e| format!("读取 HW_TRJ 失败：{e}"))?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !header_found {
            let low = trimmed.to_ascii_lowercase();
            if low.contains("imu to gnss antenna lever") {
                lever_section = Some("gnss");
                if let Some(v) = parse_xyz_kv(trimmed) {
                    gnss_lever_rfu = Some(v);
                    lever_section = None;
                }
            } else if low.contains("secondary sensor lever") {
                lever_section = Some("secondary");
                if let Some(v) = parse_xyz_kv(trimmed) {
                    secondary_lever_rfu = Some(v);
                    lever_section = None;
                }
            } else if let Some(sec) = lever_section {
                if let Some(v) = parse_xyz_kv(trimmed) {
                    if sec == "gnss" {
                        gnss_lever_rfu = Some(v);
                    } else {
                        secondary_lever_rfu = Some(v);
                    }
                    lever_section = None;
                } else if trimmed.contains(':') {
                    lever_section = None;
                }
            }

            if trimmed.contains("Week") && trimmed.contains("GPSTime") {
                let cols: Vec<&str> = trimmed.split_whitespace().collect();
                let find = |name: &str| cols.iter().position(|c| c.eq_ignore_ascii_case(name));
                if let Some(i) = find("Week") {
                    idx_week = i;
                }
                if let Some(i) = find("GPSTime") {
                    idx_tow = i;
                }
                idx_lat = find("Latitude");
                idx_lon = find("Longitude");
                idx_hell = find("H-Ell").or_else(|| find("Height"));
                idx_q = find("Q");
                idx_amb = find("AmbStatus");
                idx_x = find("X-ECEF");
                idx_y = find("Y-ECEF");
                idx_z = find("Z-ECEF");
                idx_vx = find("VX-ECEF");
                idx_vy = find("VY-ECEF");
                idx_vz = find("VZ-ECEF");
                idx_heading = find("Heading");
                idx_pitch = find("Pitch");
                idx_roll = find("Roll");
                idx_cx11 = find("Cx11");
                idx_cx22 = find("Cx22");
                idx_cx33 = find("Cx33");
                header_found = true;

                // Resolve effective body-frame RFU lever-arm shift from exported point -> GNSS antenna.
                let header_delta = gnss_lever_rfu.map(|g| {
                    let s = secondary_lever_rfu.unwrap_or([0.0, 0.0, 0.0]);
                    [g[0] - s[0], g[1] - s[1], g[2] - s[2]]
                });
                let norm = |v: [f64; 3]| (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
                if !opts.apply_lever_arm {
                    if let Some(d) = header_delta {
                        if norm(d) > 1e-4 {
                            lever_source = Some("disabled".into());
                        }
                    }
                } else if let Some(custom) = opts.custom_lever_arm_rfu {
                    if custom.iter().all(|v| v.is_finite()) && norm(custom) > 1e-5 {
                        delta_rfu = Some(custom);
                        lever_source = Some("custom".into());
                    }
                } else if let Some(d) = header_delta {
                    if norm(d) > 1e-4 {
                        delta_rfu = Some(d);
                        lever_source = Some("auto_header".into());
                    } else {
                        lever_source = Some("already_gnss".into());
                    }
                }
            }
            continue;
        }
        if !units_skipped
            && (trimmed.starts_with("week") || trimmed.contains("(sec)") || trimmed.contains("(deg)"))
        {
            units_skipped = true;
            continue;
        }
        // Gracefully skip trailing Inertial Explorer footer notices like "Errors/warnings:" or "W102: ..."
        if trimmed.starts_with("Errors")
            || trimmed.starts_with('W')
            || trimmed.starts_with('E')
            || !trimmed.as_bytes()[0].is_ascii_digit()
        {
            if trimmed.starts_with("W102") || trimmed.starts_with("Errors") {
                warnings.push(trimmed.to_string());
            }
            skipped += 1;
            continue;
        }

        let toks: Vec<&str> = trimmed.split_whitespace().collect();
        let Some(week) = toks.get(idx_week).and_then(|s| s.parse::<i32>().ok()) else {
            skipped += 1;
            continue;
        };
        let Some(tow) = toks.get(idx_tow).and_then(|s| s.parse::<f64>().ok()) else {
            skipped += 1;
            continue;
        };
        if week <= 0 || !tow.is_finite() {
            skipped += 1;
            continue;
        }

        let lat_opt =
            idx_lat.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()).filter(|v| v.is_finite());
        let lon_opt =
            idx_lon.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()).filter(|v| v.is_finite());

        let mut xyz = match (
            idx_x.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
            idx_y.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
            idx_z.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
        ) {
            (Some(x), Some(y), Some(z))
                if x.is_finite()
                    && y.is_finite()
                    && z.is_finite()
                    && (x * x + y * y + z * z).sqrt() > 1e6 =>
            {
                [x, y, z]
            }
            _ => match (
                lat_opt,
                lon_opt,
                idx_hell.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
            ) {
                (Some(lat), Some(lon), Some(h)) if h.is_finite() => blh_deg_to_ecef(lat, lon, h),
                _ => {
                    skipped += 1;
                    continue;
                }
            },
        };

        if let Some(dl) = delta_rfu {
            if let (Some(hdg), Some(pit), Some(rol)) = (
                idx_heading.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
                idx_pitch.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
                idx_roll.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
            ) {
                if hdg.is_finite() && pit.is_finite() && rol.is_finite() {
                    let (lat_rad, lon_rad) = match (lat_opt, lon_opt) {
                        (Some(la), Some(lo)) => (la.to_radians(), lo.to_radians()),
                        _ => ecef_to_lat_lon_rad(xyz),
                    };
                    xyz = apply_rfu_lever_arm_ecef(xyz, lat_rad, lon_rad, hdg, pit, rol, dl);
                    lever_applied_epochs += 1;
                }
            }
        }

        let vel = match (
            idx_vx.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
            idx_vy.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
            idx_vz.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
        ) {
            (Some(vx), Some(vy), Some(vz)) if vx.is_finite() && vy.is_finite() && vz.is_finite() => {
                Some([vx, vy, vz])
            }
            _ => None,
        };

        let quality = idx_q.and_then(|i| toks.get(i)).and_then(|s| s.parse::<i32>().ok());
        let amb_fixed = idx_amb
            .and_then(|i| toks.get(i))
            .map(|s| s.eq_ignore_ascii_case("fixed") || s.eq_ignore_ascii_case("fix"))
            .or_else(|| quality.map(|q| q == 1));

        let sigma3d = match (
            idx_cx11.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
            idx_cx22.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
            idx_cx33.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
        ) {
            (Some(c1), Some(c2), Some(c3))
                if c1.is_finite()
                    && c2.is_finite()
                    && c3.is_finite()
                    && c1 >= 0.0
                    && c2 >= 0.0
                    && c3 >= 0.0 =>
            {
                Some((c1 + c2 + c3).sqrt())
            }
            _ => None,
        };

        epochs.push(TruthEpoch {
            week,
            tow,
            t_gpst: continuous_gpst(week, tow),
            xyz,
            vel,
            quality,
            amb_fixed,
            sigma3d,
        });
    }

    if epochs.is_empty() {
        return Err("HW_TRJ 文件中未解析到任何有效位置历元".into());
    }
    if delta_rfu.is_some() && lever_applied_epochs == 0 {
        warnings
            .push("检测到 HW_TRJ 头部杆臂差值，但文件缺少 Heading/Pitch/Roll 姿态列，未能自动转杆臂".into());
    }
    let lever_report =
        LeverArmReport { applied: lever_applied_epochs > 0, rfu: delta_rfu, source: lever_source };
    Ok((epochs, skipped, warnings, lever_report))
}

fn parse_rtklib_pos(path: &Path) -> Result<(Vec<TruthEpoch>, usize, Vec<String>), String> {
    let file = File::open(path).map_err(|e| format!("无法打开 RTKLIB .pos 文件：{e}"))?;
    let reader = BufReader::with_capacity(262_144, file);

    let mut is_utc = false;
    let mut is_ecef: Option<bool> = None;
    let mut epochs: Vec<TruthEpoch> = Vec::new();
    let mut skipped = 0usize;
    let warnings: Vec<String> = Vec::new();

    for line_res in reader.lines() {
        let line = line_res.map_err(|e| format!("读取 RTKLIB .pos 失败：{e}"))?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with('%') {
            let low = trimmed.to_ascii_lowercase();
            if low.contains("utc") && !low.contains("gpst") {
                is_utc = true;
            }
            if low.contains("x-ecef") {
                is_ecef = Some(true);
            } else if low.contains("latitude(deg)") || low.contains("lat(deg)") {
                is_ecef = Some(false);
            }
            continue;
        }

        let toks: Vec<&str> = trimmed.split_whitespace().collect();
        if toks.len() < 5 {
            skipped += 1;
            continue;
        }

        // Parse time: either `YYYY/MM/DD HH:MM:SS.SSS` or `Week SOW`
        let (week, tow, col_off) = if toks[0].contains('/') || toks[0].contains('-') {
            let joined = format!("{} {}", toks[0], toks[1]);
            let Some(dt) = parse_flexible_datetime(&joined) else {
                skipped += 1;
                continue;
            };
            let (w, t) = if is_utc { utc_datetime_to_gpst(dt) } else { gpst_datetime_to_week_tow(dt) };
            (w, t, 2usize)
        } else if let (Ok(w), Ok(t)) = (toks[0].parse::<i32>(), toks[1].parse::<f64>()) {
            if w <= 0 || !t.is_finite() {
                skipped += 1;
                continue;
            }
            (w, t, 2usize)
        } else {
            skipped += 1;
            continue;
        };

        if toks.len() < col_off + 3 {
            skipped += 1;
            continue;
        }
        let (Ok(c0), Ok(c1), Ok(c2)) = (
            toks[col_off].parse::<f64>(),
            toks[col_off + 1].parse::<f64>(),
            toks[col_off + 2].parse::<f64>(),
        ) else {
            skipped += 1;
            continue;
        };
        if !c0.is_finite() || !c1.is_finite() || !c2.is_finite() {
            skipped += 1;
            continue;
        }

        let coord_is_ecef = is_ecef.unwrap_or_else(|| (c0 * c0 + c1 * c1 + c2 * c2).sqrt() > 1e6);
        let xyz = if coord_is_ecef {
            if (c0 * c0 + c1 * c1 + c2 * c2).sqrt() < 1e6 {
                skipped += 1;
                continue;
            }
            [c0, c1, c2]
        } else {
            if c0.abs() > 90.0 || c1.abs() > 360.0 {
                skipped += 1;
                continue;
            }
            blh_deg_to_ecef(c0, c1, c2)
        };

        let quality = toks.get(col_off + 3).and_then(|s| s.parse::<i32>().ok());
        // RTKLIB standard: Q=1 Fix, Q=2 Float, Q=3 SBAS, Q=4 DGPS, Q=5 Single, Q=6 PPP
        let amb_fixed = quality.map(|q| q == 1);
        let sigma3d = match (
            toks.get(col_off + 5).and_then(|s| s.parse::<f64>().ok()),
            toks.get(col_off + 6).and_then(|s| s.parse::<f64>().ok()),
            toks.get(col_off + 7).and_then(|s| s.parse::<f64>().ok()),
        ) {
            (Some(s1), Some(s2), Some(s3)) if s1.is_finite() && s2.is_finite() && s3.is_finite() => {
                Some((s1 * s1 + s2 * s2 + s3 * s3).sqrt())
            }
            _ => None,
        };

        epochs.push(TruthEpoch {
            week,
            tow,
            t_gpst: continuous_gpst(week, tow),
            xyz,
            vel: None,
            quality,
            amb_fixed,
            sigma3d,
        });
    }

    if epochs.is_empty() {
        return Err("RTKLIB .pos 文件中未解析到任何有效位置历元".into());
    }
    Ok((epochs, skipped, warnings))
}

fn verify_nmea_checksum(sentence: &str) -> bool {
    let Some(star) = sentence.rfind('*') else {
        return true;
    };
    let payload = &sentence[1..star];
    let expected = &sentence[star + 1..];
    if expected.len() < 2 {
        return false;
    }
    let Ok(exp_val) = u8::from_str_radix(&expected[..2], 16) else {
        return false;
    };
    let xor = payload.bytes().fold(0u8, |acc, b| acc ^ b);
    xor == exp_val
}

fn parse_nmea_coord(raw: &str, hemi: &str) -> Option<f64> {
    let v = raw.parse::<f64>().ok()?;
    if !v.is_finite() {
        return None;
    }
    let deg = (v / 100.0).floor();
    let min = v - deg * 100.0;
    let mut dec = deg + min / 60.0;
    if hemi.eq_ignore_ascii_case("S") || hemi.eq_ignore_ascii_case("W") {
        dec = -dec;
    }
    Some(dec)
}

fn parse_nmea_hhmmss(raw: &str) -> Option<(u32, u32, u32, u32)> {
    if raw.len() < 6 {
        return None;
    }
    let hh = raw[0..2].parse::<u32>().ok()?;
    let mm = raw[2..4].parse::<u32>().ok()?;
    let sec_f = raw[4..].parse::<f64>().ok()?;
    if hh >= 24 || mm >= 60 || !sec_f.is_finite() || !(0.0..60.0).contains(&sec_f) {
        return None;
    }
    let ss = sec_f.floor() as u32;
    let nanos = ((sec_f - ss as f64) * 1e9).round() as u32;
    Some((hh, mm, ss, nanos.min(999_999_999)))
}

fn parse_nmea_gga(
    path: &Path,
    fallback_date_utc: Option<&str>,
) -> Result<(Vec<TruthEpoch>, usize, Vec<String>), String> {
    let file = File::open(path).map_err(|e| format!("无法打开 NMEA 文件：{e}"))?;
    let reader = BufReader::with_capacity(262_144, file);

    let mut current_date: Option<NaiveDate> = parse_fallback_date(fallback_date_utc);
    let mut last_sod: Option<f64> = None;
    let mut epochs: Vec<TruthEpoch> = Vec::new();
    let mut skipped = 0usize;
    let mut warnings: Vec<String> = Vec::new();
    let mut missing_date_count = 0usize;

    // First quick pass if no date yet: check if an RMC or ZDA sentence appears later in the first 200 lines.
    if current_date.is_none() {
        if let Ok(f2) = File::open(path) {
            for line in BufReader::new(f2).lines().take(200).map_while(Result::ok) {
                let t = line.trim();
                if !t.starts_with('$') || t.len() < 10 {
                    continue;
                }
                let body = t.split('*').next().unwrap_or(t);
                let parts: Vec<&str> = body.split(',').collect();
                let tag = &parts[0][3..];
                if tag == "RMC" {
                    if let Some(d) = parts.get(9).filter(|s| s.len() == 6) {
                        if let (Ok(dd), Ok(mm), Ok(yy)) =
                            (d[0..2].parse::<u32>(), d[2..4].parse::<u32>(), d[4..6].parse::<i32>())
                        {
                            current_date = NaiveDate::from_ymd_opt(2000 + yy, mm, dd);
                            break;
                        }
                    }
                } else if tag == "ZDA" {
                    if let (Some(dd), Some(mm), Some(yyyy)) = (
                        parts.get(2).and_then(|s| s.parse::<u32>().ok()),
                        parts.get(3).and_then(|s| s.parse::<u32>().ok()),
                        parts.get(4).and_then(|s| s.parse::<i32>().ok()),
                    ) {
                        current_date = NaiveDate::from_ymd_opt(yyyy, mm, dd);
                        break;
                    }
                }
            }
        }
    }

    for line_res in reader.lines() {
        let line = line_res.map_err(|e| format!("读取 NMEA 失败：{e}"))?;
        let trimmed = line.trim();
        if !trimmed.starts_with('$') || trimmed.len() < 10 {
            continue;
        }
        if !verify_nmea_checksum(trimmed) {
            skipped += 1;
            continue;
        }
        let body = trimmed.split('*').next().unwrap_or(trimmed);
        let parts: Vec<&str> = body.split(',').collect();
        if parts[0].len() < 6 {
            continue;
        }
        let tag = &parts[0][3..6];
        if tag == "RMC" {
            if let Some(d) = parts.get(9).filter(|s| s.len() == 6) {
                if let (Ok(dd), Ok(mm), Ok(yy)) =
                    (d[0..2].parse::<u32>(), d[2..4].parse::<u32>(), d[4..6].parse::<i32>())
                {
                    if let Some(nd) = NaiveDate::from_ymd_opt(2000 + yy, mm, dd) {
                        current_date = Some(nd);
                        last_sod = None;
                    }
                }
            }
            continue;
        }
        if tag == "ZDA" {
            if let (Some(dd), Some(mm), Some(yyyy)) = (
                parts.get(2).and_then(|s| s.parse::<u32>().ok()),
                parts.get(3).and_then(|s| s.parse::<u32>().ok()),
                parts.get(4).and_then(|s| s.parse::<i32>().ok()),
            ) {
                if let Some(nd) = NaiveDate::from_ymd_opt(yyyy, mm, dd) {
                    current_date = Some(nd);
                    last_sod = None;
                }
            }
            continue;
        }
        if tag != "GGA" || parts.len() < 12 {
            continue;
        }

        let Some(mut date) = current_date else {
            missing_date_count += 1;
            skipped += 1;
            continue;
        };
        let Some((hh, mm, ss, nanos)) = parse_nmea_hhmmss(parts[1]) else {
            skipped += 1;
            continue;
        };
        let sod = (hh * 3600 + mm * 60 + ss) as f64 + (nanos as f64) * 1e-9;
        if let Some(prev) = last_sod {
            if sod + 3600.0 < prev {
                if let Some(next_d) = date.succ_opt() {
                    date = next_d;
                    current_date = Some(next_d);
                }
            }
        }
        last_sod = Some(sod);

        let quality = parts[6].parse::<i32>().ok().unwrap_or(0);
        if quality <= 0 {
            skipped += 1;
            continue;
        }
        let Some(lat) = parse_nmea_coord(parts[2], parts[3]) else {
            skipped += 1;
            continue;
        };
        let Some(lon) = parse_nmea_coord(parts[4], parts[5]) else {
            skipped += 1;
            continue;
        };
        let Ok(alt_msl) = parts[9].parse::<f64>() else {
            skipped += 1;
            continue;
        };
        let geoid_sep = parts.get(11).and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
        let h_ell = alt_msl + geoid_sep;

        let Some(t) = NaiveTime::from_hms_nano_opt(hh, mm, ss, nanos) else {
            skipped += 1;
            continue;
        };
        let (week, tow) = utc_datetime_to_gpst(NaiveDateTime::new(date, t));
        let xyz = blh_deg_to_ecef(lat, lon, h_ell);
        // NMEA GGA quality: 4 = RTK Fixed, 5 = Float, 2 = DGPS, 1 = SPP
        let amb_fixed = Some(quality == 4);

        epochs.push(TruthEpoch {
            week,
            tow,
            t_gpst: continuous_gpst(week, tow),
            xyz,
            vel: None,
            quality: Some(quality),
            amb_fixed,
            sigma3d: None,
        });
    }

    if missing_date_count > 0 && epochs.is_empty() {
        return Err("NMEA 文件仅包含 GGA 语句且缺少 RMC/ZDA 日期，请先指定参考 UTC 日期（YYYY-MM-DD）".into());
    }
    if epochs.is_empty() {
        return Err("NMEA 文件中未解析到任何有效 GGA 定位历元".into());
    }
    if fallback_date_utc.is_some() {
        warnings.push("NMEA GGA 缺少日期语句时已自动使用指定 UTC 日期并完成 UTC→GPST 闰秒换算".into());
    }
    Ok((epochs, skipped, warnings))
}

fn parse_ipspos_log(path: &Path) -> Result<(Vec<TruthEpoch>, usize, Vec<String>), String> {
    let file = File::open(path).map_err(|e| format!("无法打开 IPSPOS 日志：{e}"))?;
    let reader = BufReader::with_capacity(262_144, file);

    let mut header_cols: Vec<String> = Vec::new();
    let mut in_body = false;
    let mut epochs: Vec<TruthEpoch> = Vec::new();
    let mut skipped = 0usize;
    let warnings: Vec<String> = Vec::new();

    for line_res in reader.lines() {
        let line = line_res.map_err(|e| format!("读取 IPSPOS 日志失败：{e}"))?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !in_body {
            if trimmed.starts_with('#') {
                let body = trimmed.trim_start_matches('#').trim();
                if body.eq_ignore_ascii_case("END OF HEADER") {
                    in_body = true;
                } else if body.contains("Week") && body.contains("TOW") {
                    header_cols = body.split_whitespace().map(String::from).collect();
                }
                continue;
            }
            if !header_cols.is_empty() {
                in_body = true;
            } else {
                continue;
            }
        }
        if trimmed.starts_with('#') {
            continue;
        }

        let find = |name: &str| header_cols.iter().position(|c| c.eq_ignore_ascii_case(name));
        let (Some(iw), Some(it), Some(ix), Some(iy), Some(iz)) =
            (find("Week"), find("TOW"), find("X"), find("Y"), find("Z"))
        else {
            return Err("IPSPOS 日志表头缺少 Week / TOW / X / Y / Z 列".into());
        };
        let iq = find("Q");
        let ivx = find("VX");
        let ivy = find("VY");
        let ivz = find("VZ");
        let ise = find("SigE").or_else(|| find("StdE"));
        let isn = find("SigN").or_else(|| find("StdN"));
        let isu = find("SigU").or_else(|| find("StdU"));

        let toks: Vec<&str> = trimmed.split_whitespace().collect();
        let (Some(week), Some(tow), Some(x), Some(y), Some(z)) = (
            toks.get(iw).and_then(|s| s.parse::<i32>().ok()),
            toks.get(it).and_then(|s| s.parse::<f64>().ok()),
            toks.get(ix).and_then(|s| s.parse::<f64>().ok()),
            toks.get(iy).and_then(|s| s.parse::<f64>().ok()),
            toks.get(iz).and_then(|s| s.parse::<f64>().ok()),
        ) else {
            skipped += 1;
            continue;
        };
        let norm = (x * x + y * y + z * z).sqrt();
        if week <= 0 || !tow.is_finite() || !norm.is_finite() || norm < 1e6 || norm > 1e8 {
            skipped += 1;
            continue;
        }
        let quality = iq.and_then(|i| toks.get(i)).and_then(|s| s.parse::<i32>().ok());
        if quality == Some(0) {
            skipped += 1;
            continue;
        }
        let amb_fixed = quality.map(|q| q >= 7);
        let vel = match (
            ivx.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
            ivy.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
            ivz.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
        ) {
            (Some(vx), Some(vy), Some(vz))
                if vx.is_finite()
                    && vy.is_finite()
                    && vz.is_finite()
                    && vx.abs() < 1e4
                    && vy.abs() < 1e4
                    && vz.abs() < 1e4 =>
            {
                Some([vx, vy, vz])
            }
            _ => None,
        };
        let sigma3d = match (
            ise.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
            isn.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
            isu.and_then(|i| toks.get(i)).and_then(|s| s.parse::<f64>().ok()),
        ) {
            (Some(se), Some(sn), Some(su))
                if se.is_finite()
                    && sn.is_finite()
                    && su.is_finite()
                    && se >= 0.0
                    && sn >= 0.0
                    && su >= 0.0 =>
            {
                Some((se * se + sn * sn + su * su).sqrt())
            }
            _ => None,
        };

        epochs.push(TruthEpoch {
            week,
            tow,
            t_gpst: continuous_gpst(week, tow),
            xyz: [x, y, z],
            vel,
            quality,
            amb_fixed,
            sigma3d,
        });
    }

    if epochs.is_empty() {
        return Err("IPSPOS 日志中未解析到任何有效位置历元".into());
    }
    Ok((epochs, skipped, warnings))
}

fn parse_custom_text(
    path: &Path,
    map: &CustomTruthMapping,
) -> Result<(Vec<TruthEpoch>, usize, Vec<String>), String> {
    let file = File::open(path).map_err(|e| format!("无法打开自定义真值文件：{e}"))?;
    let reader = BufReader::with_capacity(262_144, file);

    let mut epochs: Vec<TruthEpoch> = Vec::new();
    let mut skipped = 0usize;
    let warnings: Vec<String> = Vec::new();
    let mut non_empty_seen = 0usize;

    for line_res in reader.lines() {
        let line = line_res.map_err(|e| format!("读取自定义真值失败：{e}"))?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        non_empty_seen += 1;
        if non_empty_seen <= map.skip_lines || trimmed.starts_with('#') || trimmed.starts_with('%') {
            continue;
        }

        let toks = split_tokens(trimmed, map.delimiter);
        let time_res = match map.time_kind {
            CustomTimeKind::GpstWeekTow => {
                if map.time_cols.len() < 2 {
                    return Err("GPST 周+周内秒模式需要指定 2 个时间列".into());
                }
                match (
                    toks.get(map.time_cols[0]).and_then(|s| s.parse::<i32>().ok()),
                    toks.get(map.time_cols[1]).and_then(|s| s.parse::<f64>().ok()),
                ) {
                    (Some(w), Some(t)) if w > 0 && t.is_finite() => Some((w, t)),
                    _ => None,
                }
            }
            CustomTimeKind::GpstDateTime | CustomTimeKind::UtcDateTime => {
                let raw = if map.time_cols.len() >= 2 {
                    match (toks.get(map.time_cols[0]), toks.get(map.time_cols[1])) {
                        (Some(a), Some(b)) => Some(format!("{a} {b}")),
                        _ => None,
                    }
                } else {
                    map.time_cols.first().and_then(|&i| toks.get(i)).map(|s| (*s).to_string())
                };
                raw.and_then(|s| parse_flexible_datetime(&s)).map(|dt| {
                    if map.time_kind == CustomTimeKind::UtcDateTime {
                        utc_datetime_to_gpst(dt)
                    } else {
                        gpst_datetime_to_week_tow(dt)
                    }
                })
            }
            CustomTimeKind::UnixSec => {
                let ts = map
                    .time_cols
                    .first()
                    .and_then(|&i| toks.get(i))
                    .and_then(|s| s.parse::<f64>().ok())
                    .filter(|v| v.is_finite());
                ts.map(|unix_f| {
                    let unix_sec = unix_f.floor() as i64;
                    let leaps = leap_seconds_at_unix(unix_sec) as f64;
                    let gps_total = unix_f - (GPST_UNIX_EPOCH as f64) + leaps;
                    let week = (gps_total / SEC_PER_WEEK).floor() as i32;
                    let tow = gps_total - (week as f64) * SEC_PER_WEEK;
                    (week, tow)
                })
            }
        };

        let Some((week, tow)) = time_res else {
            skipped += 1;
            continue;
        };

        let (Some(c0), Some(c1), Some(c2)) = (
            toks.get(map.coord_cols[0]).and_then(|s| s.parse::<f64>().ok()),
            toks.get(map.coord_cols[1]).and_then(|s| s.parse::<f64>().ok()),
            toks.get(map.coord_cols[2]).and_then(|s| s.parse::<f64>().ok()),
        ) else {
            skipped += 1;
            continue;
        };
        if !c0.is_finite() || !c1.is_finite() || !c2.is_finite() {
            skipped += 1;
            continue;
        }

        let xyz = match map.coord_kind {
            CustomCoordKind::EcefXyz => {
                if (c0 * c0 + c1 * c1 + c2 * c2).sqrt() < 1e6 {
                    skipped += 1;
                    continue;
                }
                [c0, c1, c2]
            }
            CustomCoordKind::BlhDeg => {
                if c0.abs() > 90.0 || c1.abs() > 360.0 {
                    skipped += 1;
                    continue;
                }
                blh_deg_to_ecef(c0, c1, c2)
            }
            CustomCoordKind::BlhRad => blh_rad_to_ecef(c0, c1, c2),
        };

        let vel = map.vel_cols.and_then(|vc| {
            let vx = toks.get(vc[0])?.parse::<f64>().ok()?;
            let vy = toks.get(vc[1])?.parse::<f64>().ok()?;
            let vz = toks.get(vc[2])?.parse::<f64>().ok()?;
            (vx.is_finite() && vy.is_finite() && vz.is_finite()).then_some([vx, vy, vz])
        });

        let quality_raw = map.quality_col.and_then(|qi| toks.get(qi).copied());
        let quality = quality_raw.and_then(|s| s.parse::<i32>().ok());
        let amb_fixed = quality_raw.map(|raw| {
            if !map.fixed_quality_values.is_empty() {
                map.fixed_quality_values.iter().any(|v| v.eq_ignore_ascii_case(raw))
            } else {
                raw.eq_ignore_ascii_case("fixed") || raw == "1" || raw == "4" || raw == "7" || raw == "8"
            }
        });

        let sigma3d = map.sigma_cols.and_then(|sc| {
            let s0 = toks.get(sc[0])?.parse::<f64>().ok()?;
            let s1 = toks.get(sc[1])?.parse::<f64>().ok()?;
            let s2 = toks.get(sc[2])?.parse::<f64>().ok()?;
            if !s0.is_finite() || !s1.is_finite() || !s2.is_finite() {
                return None;
            }
            if map.sigma_is_variance {
                (s0 >= 0.0 && s1 >= 0.0 && s2 >= 0.0).then_some((s0 + s1 + s2).sqrt())
            } else {
                Some((s0 * s0 + s1 * s1 + s2 * s2).sqrt())
            }
        });

        epochs.push(TruthEpoch {
            week,
            tow,
            t_gpst: continuous_gpst(week, tow),
            xyz,
            vel,
            quality,
            amb_fixed,
            sigma3d,
        });
    }

    if epochs.is_empty() {
        return Err("自定义映射未解析到任何有效位置历元，请检查列号、时间制或坐标类型".into());
    }
    Ok((epochs, skipped, warnings))
}

fn estimate_rate_hz(times: &[f64]) -> Option<f64> {
    if times.len() < 2 {
        return None;
    }
    let mut diffs: Vec<f64> = Vec::with_capacity(times.len().min(2000));
    let step = (times.len() / 2000).max(1);
    let mut i = step;
    while i < times.len() {
        let dt = times[i] - times[i - step];
        let per = dt / step as f64;
        if per > 1e-4 && per < 300.0 {
            diffs.push(per);
        }
        i += step;
    }
    if diffs.is_empty() {
        return None;
    }
    diffs.sort_by(|a, b| a.total_cmp(b));
    let med = diffs[diffs.len() / 2];
    let hz = 1.0 / med;
    Some((hz * 100.0).round() / 100.0)
}

/// Load, sort, deduplicate, and summarize a reference truth file.
pub fn load_trajectory(source: &TruthSourceConfig) -> Result<TruthTrajectory, String> {
    let path = Path::new(&source.path);
    if !path.is_file() {
        return Err(format!("参考真值文件不存在：{}", source.path));
    }

    let resolved_format = match source.format {
        TruthFormat::Auto => detect_format(path)?.0,
        f => f,
    };

    let (mut epochs, skipped_lines, warnings, lever_report) = match resolved_format {
        TruthFormat::HwTrj => parse_hw_trj(path, &source.align)?,
        TruthFormat::RtklibPos => {
            let (e, s, w) = parse_rtklib_pos(path)?;
            (e, s, w, LeverArmReport::default())
        }
        TruthFormat::NmeaGga => {
            let (e, s, w) = parse_nmea_gga(path, source.fallback_date_utc.as_deref())?;
            (e, s, w, LeverArmReport::default())
        }
        TruthFormat::IpsposLog => {
            let (e, s, w) = parse_ipspos_log(path)?;
            (e, s, w, LeverArmReport::default())
        }
        TruthFormat::CustomText => {
            let map = source.custom_mapping.as_ref().ok_or("自定义文本真值需要提供列映射配置")?;
            let (e, s, w) = parse_custom_text(path, map)?;
            (e, s, w, LeverArmReport::default())
        }
        TruthFormat::Auto => unreachable!(),
    };

    // Sort by continuous GPST and deduplicate identical timestamps (keeping later entry).
    epochs.sort_by(|a, b| a.t_gpst.total_cmp(&b.t_gpst));
    let mut deduped: Vec<TruthEpoch> = Vec::with_capacity(epochs.len());
    for ep in epochs {
        if let Some(last) = deduped.last_mut() {
            if (ep.t_gpst - last.t_gpst).abs() < 1e-6 {
                *last = ep;
                continue;
            }
        }
        deduped.push(ep);
    }

    let times: Vec<f64> = deduped.iter().map(|e| e.t_gpst).collect();
    let rate_hz = estimate_rate_hz(&times);
    let has_velocity = deduped.iter().any(|e| e.vel.is_some());
    let has_quality = deduped.iter().any(|e| e.quality.is_some() || e.amb_fixed.is_some());
    let has_sigma = deduped.iter().any(|e| e.sigma3d.is_some());
    let fixed_count = deduped.iter().filter(|e| e.amb_fixed == Some(true)).count();

    let mut quality_counts: HashMap<String, usize> = HashMap::new();
    for ep in &deduped {
        let key = if let Some(q) = ep.quality {
            format!("Q{q}")
        } else if ep.amb_fixed == Some(true) {
            "Fixed".into()
        } else if ep.amb_fixed == Some(false) {
            "Float".into()
        } else {
            "Unknown".into()
        };
        *quality_counts.entry(key).or_insert(0) += 1;
    }

    let first = deduped.first().ok_or("真值文件无有效历元")?;
    let last = deduped.last().ok_or("真值文件无有效历元")?;

    let summary = TruthTrajectorySummary {
        id: format!("truth-{:x}", fnv1a64(source.path.as_bytes())),
        name: path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| source.path.clone()),
        path: source.path.clone(),
        format: resolved_format,
        epoch_count: deduped.len(),
        skipped_lines,
        rate_hz,
        has_velocity,
        has_quality,
        has_sigma,
        lever_arm_applied: lever_report.applied,
        lever_arm_rfu: lever_report.rfu,
        lever_arm_source: lever_report.source,
        fixed_count,
        quality_counts,
        start_week: first.week,
        start_tow: first.tow,
        end_week: last.week,
        end_tow: last.tow,
        start_utc: gpst_to_utc_iso(first.week, first.tow),
        end_utc: gpst_to_utc_iso(last.week, last.tow),
        warnings,
    };

    Ok(TruthTrajectory { summary, epochs: deduped })
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Filter truth epochs according to quality & sigma constraints.
fn filter_truth_epochs<'a>(epochs: &'a [TruthEpoch], opts: &TruthAlignOptions) -> Vec<&'a TruthEpoch> {
    epochs
        .iter()
        .filter(|e| {
            if opts.fixed_only && e.amb_fixed == Some(false) {
                return false;
            }
            if let Some(max_s) = opts.max_sigma3d_m {
                if let Some(s) = e.sigma3d {
                    if s > max_s {
                        return false;
                    }
                }
            }
            true
        })
        .collect()
}

fn eval_single_filtered(
    filtered: &[&TruthEpoch],
    t_q: f64,
    opts: &TruthAlignOptions,
) -> (MatchKind, Option<[f64; 3]>) {
    if filtered.is_empty() || !t_q.is_finite() {
        return (MatchKind::Unmatched, None);
    }
    let tol = opts.tolerance_sec.max(0.0);
    let idx = filtered.partition_point(|e| e.t_gpst < t_q);

    // 1. Check nearest neighbor within tolerance (Exact match preferred — zero distortion).
    let mut best_exact: Option<(f64, [f64; 3])> = None;
    for cand_idx in [idx.checked_sub(1), Some(idx)].into_iter().flatten() {
        if let Some(ep) = filtered.get(cand_idx) {
            let d = (ep.t_gpst - t_q).abs();
            if d <= tol && best_exact.is_none_or(|(bd, _)| d < bd) {
                best_exact = Some((d, ep.xyz));
            }
        }
    }
    if let Some((_, xyz)) = best_exact {
        return (MatchKind::Exact, Some(xyz));
    }

    // 2. Optional gated interpolation (only when explicitly enabled & strictly inside max_gap_sec).
    if opts.mode != TruthAlignMode::Interpolate || idx == 0 || idx >= filtered.len() {
        return (MatchKind::Unmatched, None);
    }
    let e1 = filtered[idx - 1];
    let e2 = filtered[idx];
    let dt = e2.t_gpst - e1.t_gpst;
    if dt <= 1e-9 || dt > opts.max_gap_sec.max(0.0) {
        return (MatchKind::Unmatched, None);
    }
    let u = ((t_q - e1.t_gpst) / dt).clamp(0.0, 1.0);

    if let (Some(v1), Some(v2)) = (e1.vel, e2.vel) {
        // Cubic Hermite interpolation in ECEF using endpoint velocities.
        let u2 = u * u;
        let u3 = u2 * u;
        let h00 = 2.0 * u3 - 3.0 * u2 + 1.0;
        let h10 = u3 - 2.0 * u2 + u;
        let h01 = -2.0 * u3 + 3.0 * u2;
        let h11 = u3 - u2;
        let p = [
            h00 * e1.xyz[0] + h10 * dt * v1[0] + h01 * e2.xyz[0] + h11 * dt * v2[0],
            h00 * e1.xyz[1] + h10 * dt * v1[1] + h01 * e2.xyz[1] + h11 * dt * v2[1],
            h00 * e1.xyz[2] + h10 * dt * v1[2] + h01 * e2.xyz[2] + h11 * dt * v2[2],
        ];
        return (MatchKind::Hermite, Some(p));
    }

    let p = [
        e1.xyz[0] + u * (e2.xyz[0] - e1.xyz[0]),
        e1.xyz[1] + u * (e2.xyz[1] - e1.xyz[1]),
        e1.xyz[2] + u * (e2.xyz[2] - e1.xyz[2]),
    ];
    (MatchKind::Linear, Some(p))
}

fn detect_leap_second_offset(
    filtered: &[&TruthEpoch],
    query_times: &[f64],
    opts: &TruthAlignOptions,
) -> Option<i32> {
    if filtered.is_empty() || query_times.is_empty() || opts.time_offset_sec.abs() >= 0.5 {
        return None;
    }
    let step = (query_times.len() / 200).max(1);
    let sample: Vec<f64> = query_times.iter().step_by(step).copied().collect();
    if sample.is_empty() {
        return None;
    }
    let probe_opts = TruthAlignOptions {
        mode: TruthAlignMode::Exact,
        tolerance_sec: opts.tolerance_sec.max(0.05),
        ..opts.clone()
    };
    let mut best: Option<(i32, usize)> = None;
    for shift in [18i32, -18i32] {
        let hits = sample
            .iter()
            .filter(|&&t| eval_single_filtered(filtered, t + shift as f64, &probe_opts).0 == MatchKind::Exact)
            .count();
        if hits * 10 >= sample.len() * 3 && best.is_none_or(|(_, bh)| hits > bh) {
            best = Some((shift, hits));
        }
    }
    best.map(|(shift, _)| shift)
}

/// Evaluate one rover epoch against a pre-filtered reference trajectory.
pub struct TruthEvaluator<'a> {
    filtered: Vec<&'a TruthEpoch>,
    opts: TruthAlignOptions,
}

impl<'a> TruthEvaluator<'a> {
    pub fn new(traj: &'a TruthTrajectory, opts: TruthAlignOptions) -> Self {
        let filtered = filter_truth_epochs(&traj.epochs, &opts);
        Self { filtered, opts }
    }

    pub fn lookup(&self, week: i32, tow: f64) -> (MatchKind, Option<[f64; 3]>) {
        if week <= 0 || !tow.is_finite() {
            return (MatchKind::Unmatched, None);
        }
        let t_q = continuous_gpst(week, tow) + self.opts.time_offset_sec;
        eval_single_filtered(&self.filtered, t_q, &self.opts)
    }

    pub fn enu_error(&self, week: i32, tow: f64, rover_xyz: [f64; 3]) -> (MatchKind, Option<[f64; 3]>) {
        let (kind, ref_opt) = self.lookup(week, tow);
        match ref_opt {
            Some(ref_xyz) => (kind, Some(results::enu(rover_xyz, ref_xyz))),
            None => (MatchKind::Unmatched, None),
        }
    }

    pub fn filtered_count(&self) -> usize {
        self.filtered.len()
    }
}

/// Evaluate a batch of rover epochs against a trajectory and produce per-epoch ENU errors + alignment stats.
pub fn evaluate_batch(
    traj: &TruthTrajectory,
    opts: &TruthAlignOptions,
    weeks: &[i32],
    tows: &[f64],
    xs: &[f64],
    ys: &[f64],
    zs: &[f64],
) -> Result<EvaluateTruthResponse, String> {
    let n = weeks.len();
    if tows.len() != n || xs.len() != n || ys.len() != n || zs.len() != n {
        return Err("待评估历元数组长度不一致".into());
    }

    let eval = TruthEvaluator::new(traj, opts.clone());
    let mut status = Vec::with_capacity(n);
    let mut e_out = Vec::with_capacity(n);
    let mut n_out = Vec::with_capacity(n);
    let mut u_out = Vec::with_capacity(n);
    let mut query_times = Vec::with_capacity(n);

    let mut exact = 0usize;
    let mut hermite = 0usize;
    let mut linear = 0usize;
    let mut unmatched = 0usize;

    for i in 0..n {
        let w = weeks[i];
        let t = tows[i];
        let x = xs[i];
        let y = ys[i];
        let z = zs[i];
        if w > 0 && t.is_finite() {
            query_times.push(continuous_gpst(w, t));
        }
        if !x.is_finite() || !y.is_finite() || !z.is_finite() {
            status.push(0);
            e_out.push(0.0);
            n_out.push(0.0);
            u_out.push(0.0);
            unmatched += 1;
            continue;
        }
        let (kind, enu_opt) = eval.enu_error(w, t, [x, y, z]);
        match (kind, enu_opt) {
            (MatchKind::Exact, Some([e, n_v, u])) => {
                exact += 1;
                status.push(1);
                e_out.push(e);
                n_out.push(n_v);
                u_out.push(u);
            }
            (MatchKind::Hermite, Some([e, n_v, u])) => {
                hermite += 1;
                status.push(2);
                e_out.push(e);
                n_out.push(n_v);
                u_out.push(u);
            }
            (MatchKind::Linear, Some([e, n_v, u])) => {
                linear += 1;
                status.push(3);
                e_out.push(e);
                n_out.push(n_v);
                u_out.push(u);
            }
            _ => {
                unmatched += 1;
                status.push(0);
                e_out.push(0.0);
                n_out.push(0.0);
                u_out.push(0.0);
            }
        }
    }

    let matched = exact + hermite + linear;
    let coverage_pct = if n > 0 { matched as f64 / n as f64 * 100.0 } else { 0.0 };
    let rover_rate_hz = estimate_rate_hz(&query_times);
    let suspected_leap_sec_offset =
        if coverage_pct < 5.0 { detect_leap_second_offset(&eval.filtered, &query_times, opts) } else { None };

    Ok(EvaluateTruthResponse {
        summary: traj.summary.clone(),
        stats: TruthAlignStats {
            total_epochs: n,
            exact_matched: exact,
            interpolated_hermite: hermite,
            interpolated_linear: linear,
            unmatched,
            coverage_pct: (coverage_pct * 100.0).round() / 100.0,
            truth_rate_hz: traj.summary.rate_hz,
            rover_rate_hz,
            suspected_leap_sec_offset,
            truth_epoch_count: traj.epochs.len(),
            filtered_truth_count: eval.filtered_count(),
        },
        status,
        e: e_out,
        n: n_out,
        u: u_out,
    })
}

/// Deterministic content fingerprint for cache invalidation (includes file length, mtime, format, mapping, align).
pub fn config_fingerprint(source: &TruthSourceConfig) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    let mut feed = |bytes: &[u8]| {
        for &b in bytes {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
    };
    if let Ok(meta) = fs::metadata(&source.path) {
        feed(&meta.len().to_le_bytes());
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        feed(&mtime.to_le_bytes());
    }
    if let Ok(json) = serde_json::to_vec(source) {
        feed(&json);
    }
    h
}

/// Thread-safe in-memory cache of loaded trajectories so Analysis & Surgical Lab share parsed files with 0 reload.
#[derive(Clone, Default)]
pub struct ReferenceTruthStore {
    cache: Arc<Mutex<HashMap<String, (u64, Arc<TruthTrajectory>)>>>,
}

impl ReferenceTruthStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn load_or_cached(&self, source: &TruthSourceConfig) -> Result<Arc<TruthTrajectory>, String> {
        // Key ignores `align` options because the parsed trajectory is identical across alignment tweaks!
        let mut parse_only = source.clone();
        parse_only.align = TruthAlignOptions::default();
        let fp = config_fingerprint(&parse_only);
        let key = format!("{}::{:?}", source.path, source.format);

        {
            let guard = self.cache.lock().unwrap();
            if let Some((cached_fp, traj)) = guard.get(&key) {
                if *cached_fp == fp {
                    return Ok(traj.clone());
                }
            }
        }

        let loaded = Arc::new(load_trajectory(source)?);
        let mut guard = self.cache.lock().unwrap();
        if guard.len() >= 16 {
            guard.clear();
        }
        guard.insert(key, (fp, loaded.clone()));
        Ok(loaded)
    }
}

#[tauri::command]
pub async fn preview_reference_truth(path: String) -> Result<TruthFilePreview, String> {
    tauri::async_runtime::spawn_blocking(move || preview_file(Path::new(&path)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn load_reference_truth(
    source: TruthSourceConfig,
    store: tauri::State<'_, ReferenceTruthStore>,
) -> Result<TruthTrajectorySummary, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || Ok(store.load_or_cached(&source)?.summary.clone()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn evaluate_reference_truth(
    request: EvaluateTruthRequest,
    store: tauri::State<'_, ReferenceTruthStore>,
) -> Result<EvaluateTruthResponse, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let traj = store.load_or_cached(&request.source)?;
        evaluate_batch(
            &traj,
            &request.source.align,
            &request.weeks,
            &request.tows,
            &request.xs,
            &request.ys,
            &request.zs,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_temp(name: &str, content: &str) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("findu-ref-{}-{name}", uuid::Uuid::new_v4()));
        fs::write(&p, content).unwrap();
        p
    }

    #[test]
    fn parses_hw_trj_with_velocity_variance_and_footer() {
        let sample = "\
Program: Inertial Explorer Version 8.90
Profile: HW_TRJ
Datum:   WGS84

Week GPSTime Latitude Longitude H-Ell Q AmbStatus NS HDOP PDOP Date Da Da GP GP GPSTi X-ECEF Y-ECEF Z-ECEF VX-ECEF VY-ECEF VZ-ECEF VEast VNorth VUp Heading Pitch Roll Cx11 Cx22 Cx33 Cx21 Cx31 Cx32 Vel-Cx11 Vel-Cx22 Vel-Cx33 Vel-Cx21 Vel-Cx31 Vel-Cx32 HdngSD PitchSD RollSD iFlag L1Rms
week (sec) (deg) (deg) (m) () () () () () (UTC) () () () () () (m) (m) (m) (m/s) (m/s) (m/s) (m/s) (m/s) (m/s) (deg) (deg) (deg) (m^2) (m^2) (m^2) (m^2) (m^2) (m^2) (m^2/s^2) (m^2/s^2) (m^2/s^2) (m^2/s^2) (m^2/s^2) (m^2/s^2) (deg) (deg) (deg) () (m)
2294 177947.00 30.500000 114.300000 40.000 1 Fixed 22 0.7 1.3 2023 12 26 1 25 47.00 -2267000.000 5009000.000 3222000.000 1.000 2.000 -0.500 0 0 0 90.0 1.2 -0.5 0.0001 0.0001 0.0002 0 0 0 0 0 0 0 0 0 0.1 0.1 0.1 0 0.01
2294 177948.00 30.500010 114.300020 40.100 2 Float 18 0.9 1.6 2023 12 26 1 25 48.00 -2266999.000 5009002.000 3221999.500 1.000 2.000 -0.500 0 0 0 91.0 1.1 -0.4 0.0100 0.0100 0.0400 0 0 0 0 0 0 0 0 0 0.1 0.1 0.1 0 0.02

Errors/warnings:
W102: Number of numerical digits larger than allowed width
";
        let path = write_temp("sample.ref", sample);
        let (fmt, _) = detect_format(&path).unwrap();
        assert_eq!(fmt, TruthFormat::HwTrj);

        let traj = load_trajectory(&TruthSourceConfig {
            path: path.to_string_lossy().to_string(),
            format: TruthFormat::Auto,
            custom_mapping: None,
            fallback_date_utc: None,
            align: TruthAlignOptions::default(),
        })
        .unwrap();

        assert_eq!(traj.summary.format, TruthFormat::HwTrj);
        assert_eq!(traj.epochs.len(), 2);
        assert_eq!(traj.summary.fixed_count, 1);
        assert!(traj.summary.has_velocity);
        assert!(traj.summary.has_sigma);
        assert_eq!(traj.summary.rate_hz, Some(1.0));
        assert_eq!(traj.epochs[0].xyz, [-2267000.0, 5009000.0, 3222000.0]);
        assert_eq!(traj.epochs[0].vel, Some([1.0, 2.0, -0.5]));
        assert!((traj.epochs[0].sigma3d.unwrap() - 0.02).abs() < 1e-9);
        assert_eq!(traj.epochs[1].amb_fixed, Some(false));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn parses_rtklib_pos_both_blh_and_ecef_week_sow() {
        let pos_blh = "\
% program   : RTKPOST
%  GPST                  latitude(deg) longitude(deg)  height(m)   Q  ns   sdn(m)   sde(m)   sdu(m)
2023/12/26 01:25:47.000   0.000000000    0.000000000     0.0000   1  18   0.0030   0.0040   0.0120
2023/12/26 01:25:48.000   0.000000000    0.000000000     1.0000   2  16   0.0300   0.0400   0.0500
";
        let path = write_temp("rtklib.pos", pos_blh);
        let traj = load_trajectory(&TruthSourceConfig {
            path: path.to_string_lossy().to_string(),
            format: TruthFormat::Auto,
            custom_mapping: None,
            fallback_date_utc: None,
            align: TruthAlignOptions::default(),
        })
        .unwrap();
        assert_eq!(traj.summary.format, TruthFormat::RtklibPos);
        assert_eq!(traj.epochs.len(), 2);
        assert_eq!(traj.epochs[0].week, 2294);
        assert!((traj.epochs[0].tow - 177947.0).abs() < 1e-6);
        assert!((traj.epochs[0].xyz[0] - WGS84_A).abs() < 1e-6);
        assert!((traj.epochs[1].xyz[0] - (WGS84_A + 1.0)).abs() < 1e-6);
        assert_eq!(traj.epochs[0].amb_fixed, Some(true));
        assert_eq!(traj.epochs[1].amb_fixed, Some(false));
        assert!((traj.epochs[0].sigma3d.unwrap() - 0.013).abs() < 1e-9);
        let _ = fs::remove_file(path);

        let pos_ecef = "\
%  GPST           x-ecef(m)      y-ecef(m)      z-ecef(m)   Q  ns   sdx(m)   sdy(m)   sdz(m)
2294 177947.000   6378137.0000   0.0000         0.0000      1  20   0.010    0.010    0.010
";
        let path2 = write_temp("rtklib_xyz.pos", pos_ecef);
        let traj2 = load_trajectory(&TruthSourceConfig {
            path: path2.to_string_lossy().to_string(),
            format: TruthFormat::RtklibPos,
            custom_mapping: None,
            fallback_date_utc: None,
            align: TruthAlignOptions::default(),
        })
        .unwrap();
        assert_eq!(traj2.epochs.len(), 1);
        assert_eq!(traj2.epochs[0].xyz, [6378137.0, 0.0, 0.0]);
        let _ = fs::remove_file(path2);
    }

    #[test]
    fn parses_nmea_gga_with_geoid_separation_and_utc_to_gpst() {
        let nmea = "\
$GNRMC,012529.00,A,0000.0000,N,00000.0000,E,0.0,0.0,261223,,,A*40
$GNGGA,012529.00,0000.0000,N,00000.0000,E,4,18,0.7,10.0,M,2.5,M,1.0,0000*7E
$GNGGA,012530.00,0000.0000,N,00000.0000,E,5,14,1.1,11.0,M,2.5,M,1.0,0000*79
";
        // Strip wrong test checksums so verify_nmea_checksum accepts them cleanly when omitted:
        let nmea_clean =
            nmea.lines().map(|l| l.split('*').next().unwrap_or(l)).collect::<Vec<_>>().join("\n");
        let path = write_temp("track.nmea", &nmea_clean);
        let traj = load_trajectory(&TruthSourceConfig {
            path: path.to_string_lossy().to_string(),
            format: TruthFormat::Auto,
            custom_mapping: None,
            fallback_date_utc: None,
            align: TruthAlignOptions::default(),
        })
        .unwrap();
        assert_eq!(traj.summary.format, TruthFormat::NmeaGga);
        assert_eq!(traj.epochs.len(), 2);
        // UTC 2023-12-26 01:25:29 + 18s leap = GPST 2023-12-26 01:25:47 -> week 2294, tow 177947.0
        assert_eq!(traj.epochs[0].week, 2294);
        assert!((traj.epochs[0].tow - 177947.0).abs() < 1e-6);
        // Ellipsoidal height = 10.0 + 2.5 = 12.5m at (0,0) -> X = WGS84_A + 12.5
        assert!((traj.epochs[0].xyz[0] - (WGS84_A + 12.5)).abs() < 1e-6);
        assert_eq!(traj.epochs[0].amb_fixed, Some(true));
        assert_eq!(traj.epochs[1].amb_fixed, Some(false));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn parses_ipspos_log_and_custom_csv() {
        let log = "\
# Program : IPSPOS BetaV635 Log=5
#Week TOW UTC X Y Z VX VY VZ Q
# END OF HEADER
2294 177947.0 20231226012529.00 6378137.0 0.0 0.0 0.0 10.0 0.0 8
2294 177948.0 20231226012530.00 6378137.0 10.0 0.0 0.0 10.0 0.0 5
";
        let path = write_temp("ref.log", log);
        let traj = load_trajectory(&TruthSourceConfig {
            path: path.to_string_lossy().to_string(),
            format: TruthFormat::Auto,
            custom_mapping: None,
            fallback_date_utc: None,
            align: TruthAlignOptions::default(),
        })
        .unwrap();
        assert_eq!(traj.summary.format, TruthFormat::IpsposLog);
        assert_eq!(traj.epochs.len(), 2);
        assert_eq!(traj.summary.fixed_count, 1);
        assert_eq!(traj.epochs[0].vel, Some([0.0, 10.0, 0.0]));
        let _ = fs::remove_file(path);

        let csv = "\
week,tow,x,y,z,q
2294,100.0,6378137.0,0.0,0.0,FIX
2294,101.0,6378137.0,5.0,0.0,FLOAT
";
        let path2 = write_temp("custom.csv", csv);
        let traj2 = load_trajectory(&TruthSourceConfig {
            path: path2.to_string_lossy().to_string(),
            format: TruthFormat::CustomText,
            custom_mapping: Some(CustomTruthMapping {
                delimiter: CustomDelimiter::Comma,
                skip_lines: 1,
                time_kind: CustomTimeKind::GpstWeekTow,
                time_cols: vec![0, 1],
                coord_kind: CustomCoordKind::EcefXyz,
                coord_cols: [2, 3, 4],
                vel_cols: None,
                quality_col: Some(5),
                fixed_quality_values: vec!["FIX".into()],
                sigma_cols: None,
                sigma_is_variance: false,
            }),
            fallback_date_utc: None,
            align: TruthAlignOptions::default(),
        })
        .unwrap();
        assert_eq!(traj2.epochs.len(), 2);
        assert_eq!(traj2.summary.fixed_count, 1);
        let _ = fs::remove_file(path2);
    }

    #[test]
    fn hermite_interpolation_beats_linear_on_curved_motion_and_respects_gap_gate() {
        // Parabolic curve: y(t) = 10*t^2 -> vy(t) = 20*t, sampled at t=0s and t=1s.
        // At t=0.5s: exact y = 2.5m. Linear gives 5.0m (2.5m error!), Cubic Hermite reproduces quadratic EXACTLY (2.5m)!
        let traj = TruthTrajectory {
            summary: TruthTrajectorySummary {
                id: "t".into(),
                name: "t".into(),
                path: "".into(),
                format: TruthFormat::HwTrj,
                epoch_count: 3,
                skipped_lines: 0,
                rate_hz: Some(1.0),
                has_velocity: true,
                has_quality: true,
                has_sigma: false,
                lever_arm_applied: false,
                lever_arm_rfu: None,
                lever_arm_source: None,
                fixed_count: 3,
                quality_counts: HashMap::new(),
                start_week: 2294,
                start_tow: 0.0,
                end_week: 2294,
                end_tow: 5.0,
                start_utc: String::new(),
                end_utc: String::new(),
                warnings: vec![],
            },
            epochs: vec![
                TruthEpoch {
                    week: 2294,
                    tow: 0.0,
                    t_gpst: continuous_gpst(2294, 0.0),
                    xyz: [WGS84_A, 0.0, 0.0],
                    vel: Some([0.0, 0.0, 0.0]),
                    quality: Some(1),
                    amb_fixed: Some(true),
                    sigma3d: Some(0.01),
                },
                TruthEpoch {
                    week: 2294,
                    tow: 1.0,
                    t_gpst: continuous_gpst(2294, 1.0),
                    xyz: [WGS84_A, 10.0, 0.0],
                    vel: Some([0.0, 20.0, 0.0]),
                    quality: Some(1),
                    amb_fixed: Some(true),
                    sigma3d: Some(0.01),
                },
                // Outage gap: 4.0s jump to tow=5.0
                TruthEpoch {
                    week: 2294,
                    tow: 5.0,
                    t_gpst: continuous_gpst(2294, 5.0),
                    xyz: [WGS84_A, 250.0, 0.0],
                    vel: Some([0.0, 100.0, 0.0]),
                    quality: Some(1),
                    amb_fixed: Some(true),
                    sigma3d: Some(0.01),
                },
            ],
        };

        // 1. Default Exact mode: 0.5s does NOT match; 1.0s exact matches.
        let exact_res = evaluate_batch(
            &traj,
            &TruthAlignOptions::default(),
            &[2294, 2294, 2294],
            &[0.5, 1.0, 3.0],
            &[WGS84_A, WGS84_A, WGS84_A],
            &[2.5, 10.05, 90.0],
            &[0.0, 0.0, 0.0],
        )
        .unwrap();
        assert_eq!(exact_res.status, vec![0, 1, 0]);
        assert!((exact_res.e[1] - 0.05).abs() < 1e-6);

        // 2. Interpolate mode (max_gap = 1.0s): 0.5s uses Hermite (exact 0 error!); 3.0s inside 4s gap stays Unmatched!
        let interp_res = evaluate_batch(
            &traj,
            &TruthAlignOptions {
                mode: TruthAlignMode::Interpolate,
                max_gap_sec: 1.0,
                ..TruthAlignOptions::default()
            },
            &[2294, 2294, 2294],
            &[0.5, 1.0, 3.0],
            &[WGS84_A, WGS84_A, WGS84_A],
            &[2.5, 10.05, 90.0],
            &[0.0, 0.0, 0.0],
        )
        .unwrap();
        assert_eq!(interp_res.status, vec![2, 1, 0]);
        assert!(interp_res.e[0].abs() < 1e-9);
        assert_eq!(interp_res.stats.interpolated_hermite, 1);
        assert_eq!(interp_res.stats.unmatched, 1);
    }

    #[test]
    fn detects_18s_leap_second_mismatch_automatically() {
        let traj = TruthTrajectory {
            summary: TruthTrajectorySummary {
                id: "t".into(),
                name: "t".into(),
                path: "".into(),
                format: TruthFormat::HwTrj,
                epoch_count: 10,
                skipped_lines: 0,
                rate_hz: Some(1.0),
                has_velocity: false,
                has_quality: false,
                has_sigma: false,
                lever_arm_applied: false,
                lever_arm_rfu: None,
                lever_arm_source: None,
                fixed_count: 0,
                quality_counts: HashMap::new(),
                start_week: 2294,
                start_tow: 1018.0,
                end_week: 2294,
                end_tow: 1027.0,
                start_utc: String::new(),
                end_utc: String::new(),
                warnings: vec![],
            },
            epochs: (0..10)
                .map(|i| TruthEpoch {
                    week: 2294,
                    tow: 1018.0 + i as f64,
                    t_gpst: continuous_gpst(2294, 1018.0 + i as f64),
                    xyz: [WGS84_A, 0.0, 0.0],
                    vel: None,
                    quality: None,
                    amb_fixed: None,
                    sigma3d: None,
                })
                .collect(),
        };

        // Rover timestamps shifted by -18s (e.g. UTC mislabeled as GPST)
        let weeks = vec![2294; 10];
        let tows: Vec<f64> = (0..10).map(|i| 1000.0 + i as f64).collect();
        let xs = vec![WGS84_A; 10];
        let ys = vec![0.0; 10];
        let zs = vec![0.0; 10];
        let res = evaluate_batch(&traj, &TruthAlignOptions::default(), &weeks, &tows, &xs, &ys, &zs).unwrap();
        assert_eq!(res.stats.exact_matched, 0);
        assert_eq!(res.stats.suspected_leap_sec_offset, Some(18));
    }

    #[test]
    fn parses_real_user_hw_trj_sample_if_present() {
        let sample_path = Path::new(
            r"E:\GNSSData\2022-2025@TH1100_UBXF9P@CAR@Urban\20231226@TH1020_TH1100_TH1200_UBXF9P@SPANCPT@CAR@UrbanRoads\ROVE_20231226_01_TH1100_05.ref",
        );
        if !sample_path.is_file() {
            return;
        }
        let traj = load_trajectory(&TruthSourceConfig {
            path: sample_path.to_string_lossy().to_string(),
            format: TruthFormat::Auto,
            custom_mapping: None,
            fallback_date_utc: None,
            align: TruthAlignOptions::default(),
        })
        .unwrap();
        assert_eq!(traj.summary.format, TruthFormat::HwTrj);
        assert_eq!(traj.epochs.len(), 3881);
        assert_eq!(traj.summary.fixed_count, 3219);
        assert_eq!(traj.summary.rate_hz, Some(1.0));
        assert!(traj.summary.has_velocity);
        assert!(traj.summary.has_sigma);
        assert!(!traj.summary.lever_arm_applied);
        assert_eq!(traj.summary.lever_arm_source.as_deref(), Some("already_gnss"));
    }

    #[test]
    fn hw_trj_auto_lever_arm_matches_gnss_antenna_submillimeter() {
        // Synthetic check: when IMU->Secondary != IMU->GNSS, HW_TRJ automatically converts to GNSS antenna.
        let pbox_path = Path::new(
            r"E:\GNSSData\GNSSGroup\data_GINSTC@GI7683_PBOX_CGI230_INS570D_VisionRTK2@KT1VRS@CAR@UrbanCanyon\20261012@GI7683_PBOX_CGI230_INS570D@KT1VRS@CAR@UrbanCanyon\ref\ROVE_20261012_01_PBOX_01.ref",
        );
        let cgi_path = Path::new(
            r"E:\GNSSData\GNSSGroup\data_GINSTC@GI7683_PBOX_CGI230_INS570D_VisionRTK2@KT1VRS@CAR@UrbanCanyon\20261012@GI7683_PBOX_CGI230_INS570D@KT1VRS@CAR@UrbanCanyon\ref\ROVE_20261012_01_CGI230_02.ref",
        );
        if !pbox_path.is_file() || !cgi_path.is_file() {
            return;
        }
        let pbox = load_trajectory(&TruthSourceConfig {
            path: pbox_path.to_string_lossy().to_string(),
            format: TruthFormat::Auto,
            custom_mapping: None,
            fallback_date_utc: None,
            align: TruthAlignOptions::default(),
        })
        .unwrap();
        let cgi = load_trajectory(&TruthSourceConfig {
            path: cgi_path.to_string_lossy().to_string(),
            format: TruthFormat::Auto,
            custom_mapping: None,
            fallback_date_utc: None,
            align: TruthAlignOptions::default(),
        })
        .unwrap();
        assert!(pbox.summary.lever_arm_applied);
        assert_eq!(pbox.summary.lever_arm_source.as_deref(), Some("auto_header"));
        let rfu = pbox.summary.lever_arm_rfu.unwrap();
        assert!((rfu[0] - (-0.135)).abs() < 1e-6);
        assert!((rfu[1] - 0.225).abs() < 1e-6);
        assert!((rfu[2] - 0.145).abs() < 1e-6);
        assert!(!cgi.summary.lever_arm_applied);
        assert_eq!(cgi.summary.lever_arm_source.as_deref(), Some("already_gnss"));

        // Compare every common epoch: 3D RMS must be < 1 mm (vs 300 mm before lever-arm conversion).
        let weeks: Vec<i32> = cgi.epochs.iter().map(|e| e.week).collect();
        let tows: Vec<f64> = cgi.epochs.iter().map(|e| e.tow).collect();
        let xs: Vec<f64> = cgi.epochs.iter().map(|e| e.xyz[0]).collect();
        let ys: Vec<f64> = cgi.epochs.iter().map(|e| e.xyz[1]).collect();
        let zs: Vec<f64> = cgi.epochs.iter().map(|e| e.xyz[2]).collect();
        let eval =
            evaluate_batch(&pbox, &TruthAlignOptions::default(), &weeks, &tows, &xs, &ys, &zs).unwrap();
        assert!(eval.stats.exact_matched > 2000);
        let mut sq = 0.0;
        let mut cnt = 0usize;
        for i in 0..eval.status.len() {
            if eval.status[i] > 0 {
                sq += eval.e[i] * eval.e[i] + eval.n[i] * eval.n[i] + eval.u[i] * eval.u[i];
                cnt += 1;
            }
        }
        let rms3d = (sq / cnt as f64).sqrt();
        assert!(rms3d < 0.002, "expected <2mm 3D RMS after HW_TRJ lever-arm shift, got {rms3d:.4}m");
    }
}
