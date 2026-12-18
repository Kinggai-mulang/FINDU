//! Single-instance `IPSClient --engine` daemon supervisor and TCP control client.
//!
//! Coordinates the pure-C11 `StreamPool` and `SolverPool` over `127.0.0.1:<port>`
//! while keeping credentials strictly in memory/DPAPI and spawning lazily so
//! pure configuration unit tests work without engine binaries on disk.

use crate::{native::Job, options};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeSet, HashSet},
    fs,
    io::{BufRead, BufReader, Write},
    net::{SocketAddr, TcpStream},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU16, AtomicU32, Ordering},
        mpsc, Mutex, TryLockError,
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct EngineStreamMetrics {
    #[serde(default)]
    pub slot: i32,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub endpoint: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub format: String,
    #[serde(default)]
    pub data_mask: u32,
    #[serde(default)]
    pub data_type: String,
    #[serde(default)]
    pub account_id: String,
    #[serde(default)]
    pub has_credentials: bool,
    #[serde(default)]
    pub record_raw: bool,
    #[serde(default)]
    pub send_gga: bool,
    #[serde(default)]
    pub http_status: i32,
    #[serde(default)]
    pub connect_attempts: u32,
    #[serde(default)]
    pub reconnects: u32,
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub bps: f64,
    #[serde(default)]
    pub frames: u64,
    #[serde(default)]
    pub obs_seq: u64,
    #[serde(default)]
    pub obs_sats: i32,
    #[serde(default)]
    pub ssr_orbit_sats: i32,
    #[serde(default)]
    pub ssr_clock_sats: i32,
    #[serde(default)]
    pub ssr_code_bias_sats: i32,
    #[serde(default)]
    pub ssr_phase_bias_sats: i32,
    #[serde(default)]
    pub eph_updates: u64,
    #[serde(default)]
    pub atmo_epochs: u64,
    #[serde(default)]
    pub atmo_iono_sats: i32,
    #[serde(default)]
    pub atmo_trop_nets: i32,
    #[serde(default)]
    pub atmo_trop_grids: i32,
    #[serde(default)]
    pub atmo_week: i32,
    #[serde(default)]
    pub atmo_tow: f64,
    #[serde(default)]
    pub week: i32,
    #[serde(default)]
    pub tow: f64,
    #[serde(default)]
    pub ssr_tow: f64,
    #[serde(default)]
    pub last_arrival_unix: i64,
    #[serde(default)]
    pub xyz: [f64; 3],
    #[serde(default)]
    pub antenna: String,
    #[serde(default)]
    pub observed_types: String,
    #[serde(default)]
    pub last_error: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct EngineAppMetrics {
    #[serde(default)]
    pub slot: i32,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub station: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub wait_reason: String,
    #[serde(default)]
    pub pmode: i32,
    #[serde(default)]
    pub armode: i32,
    #[serde(default)]
    pub mode_name: String,
    #[serde(default)]
    pub elev_mask_deg: f64,
    #[serde(default)]
    pub output_dir: String,
    #[serde(default)]
    pub rove_stream: String,
    #[serde(default)]
    pub base_stream: String,
    #[serde(default)]
    pub product_stream: String,
    #[serde(default)]
    pub bias_stream: String,
    #[serde(default)]
    pub atmo_stream: String,
    #[serde(default)]
    pub week: i32,
    #[serde(default)]
    pub tow: f64,
    #[serde(default)]
    pub epochs_solved: u64,
    #[serde(default)]
    pub sol_type: i32,
    #[serde(default)]
    pub ar_code: i32,
    #[serde(default)]
    pub obs_sats: i32,
    #[serde(default)]
    pub used_sats: i32,
    #[serde(default)]
    pub fixed_sats: i32,
    #[serde(default)]
    pub iono_sats: i32,
    #[serde(default)]
    pub xyz: [f64; 3],
    #[serde(default)]
    pub hdop: f64,
    #[serde(default)]
    pub vdop: f64,
    #[serde(default)]
    pub ratio: f64,
    #[serde(default)]
    pub atmo_age: f64,
    #[serde(default)]
    pub last_solved_unix: i64,
    #[serde(default)]
    pub log_path: String,
    #[serde(default)]
    pub last_error: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct EngineSnapshot {
    #[serde(default)]
    pub uptime_sec: i64,
    #[serde(default)]
    pub control_port: u16,
    #[serde(default)]
    pub worker_threads: u32,
    #[serde(default)]
    pub eph_bank_sats: i32,
    #[serde(default)]
    pub eph_bank_updates: u64,
    #[serde(default)]
    pub streams: Vec<EngineStreamMetrics>,
    #[serde(default)]
    pub apps: Vec<EngineAppMetrics>,
}

#[derive(Clone, Debug, Default)]
pub struct EngineStreamUpsert {
    pub id: String,
    pub host: String,
    pub port: u16,
    pub mount: String,
    pub account_id: Option<String>,
    pub user: Option<String>,
    pub pass: Option<String>,
    pub mask: Option<String>,
    pub format: Option<String>,
    pub request_mode: Option<String>,
    pub send_gga: Option<bool>,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
    pub record_raw: Option<bool>,
    pub autostart: bool,
}

#[derive(Clone, Debug, Default)]
pub struct EngineAppUpsert {
    pub id: String,
    pub station: String,
    pub label: String,
    pub opt_file: Option<PathBuf>,
    pub output_dir: PathBuf,
    pub rove: Option<String>,
    pub base: Option<String>,
    pub product: Option<String>,
    pub bias: Option<String>,
    pub atmo: Option<String>,
    pub storage_level: Option<u8>,
    pub focused: Option<bool>,
    pub autostart: bool,
    pub overrides: Vec<(String, String)>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoppedStreamPromptItem {
    pub stream_id: String,
    pub endpoint: String,
    pub role: String,
    pub caster_host: String,
    pub caster_port: u16,
    pub mountpoint: String,
    pub state: String,
}

/// Canonical `lowercase(host):port/mount` matching `FormatCanonicalEndpoint` in `EngineConfig.c`.
pub fn canonical_endpoint(host: &str, port: u16, mount: &str) -> String {
    let p = if port == 0 { 2101 } else { port };
    format!("{}:{}/{}", host.trim().to_ascii_lowercase(), p, mount.trim().trim_start_matches('/'))
}

pub fn split_canonical_endpoint(ep: &str) -> Option<(String, u16, String)> {
    let (host_port, mount) = ep.trim().split_once('/')?;
    let (host, port_str) = host_port.rsplit_once(':')?;
    let port = port_str.parse::<u16>().ok().filter(|p| *p > 0)?;
    let host = host.trim();
    let mount = mount.trim().trim_start_matches('/');
    if host.is_empty() || mount.is_empty() {
        return None;
    }
    Some((host.to_string(), port, mount.to_string()))
}

/// Matches `MakeSafeEngineToken` in `EngineConfig.c` for raw `.rtcm3` prefix matching.
pub fn safe_engine_token(raw: &str, fallback: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        out
    }
}

/// Parse `StreamPool.c` `observed_types` histogram (`"1074:55,4076/21:4"`) into `(messages, ssr_subtypes)`.
pub fn parse_observed_types(raw: &str) -> (Vec<u32>, Vec<u32>) {
    let mut msgs = BTreeSet::new();
    let mut subs = BTreeSet::new();
    for entry in raw.split(',') {
        let head = entry.split(':').next().unwrap_or("").trim();
        if head.is_empty() {
            continue;
        }
        if let Some((m, s)) = head.split_once('/') {
            if let Ok(mid) = m.parse::<u32>() {
                msgs.insert(mid);
            }
            if let Ok(sid) = s.parse::<u32>() {
                subs.insert(sid);
            }
        } else if let Ok(mid) = head.parse::<u32>() {
            msgs.insert(mid);
        }
    }
    (msgs.into_iter().collect(), subs.into_iter().collect())
}

fn quote_token(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 2);
    out.push('"');
    for ch in raw.chars() {
        match ch {
            '\r' | '\n' => out.push(' '),
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

fn kv_token(key: &str, val: &str) -> String {
    format!("{key}={}", quote_token(val))
}

struct DaemonProcess {
    child: Child,
    _job: Job,
    pid: u32,
    port: u16,
    conn: Option<BufReader<TcpStream>>,
}

pub struct EngineDaemon {
    engine_dir: PathBuf,
    work_root: PathBuf,
    worker_threads: u32,
    proc: Mutex<Option<DaemonProcess>>,
    cache: Mutex<Option<(Instant, EngineSnapshot)>>,
    cached_pid: AtomicU32,
    cached_port: AtomicU16,
    hub_focus: Mutex<HashSet<String>>,
    delta_focus: Mutex<HashSet<String>>,
    applied_focus: Mutex<HashSet<String>>,
    manifest_verified: AtomicBool,
}

/// Pack command lines into wire chunks <= `max_bytes` (fitting inside `EngineControl.c`'s 1024-byte recv buffer)
/// so multiple commands execute in a single main-loop pass without Windows 15.6 ms `Sleep(10)` gaps between them.
pub(crate) fn pack_command_batches(cmds: &[String], max_bytes: usize, max_items: usize) -> Vec<&[String]> {
    let mut batches = Vec::new();
    let mut start = 0usize;
    while start < cmds.len() {
        let mut bytes = 0usize;
        let mut end = start;
        while end < cmds.len() && (end - start) < max_items {
            let need = cmds[end].len() + 1;
            if end > start && bytes + need > max_bytes {
                break;
            }
            bytes += need;
            end += 1;
        }
        batches.push(&cmds[start..end]);
        start = end;
    }
    batches
}

impl EngineDaemon {
    pub fn new(engine_dir: PathBuf, work_root: PathBuf) -> Self {
        let workers =
            std::thread::available_parallelism().map(|n| (n.get() as u32).clamp(4, 16)).unwrap_or(8);
        Self {
            engine_dir,
            work_root,
            worker_threads: workers,
            proc: Mutex::new(None),
            cache: Mutex::new(None),
            cached_pid: AtomicU32::new(0),
            cached_port: AtomicU16::new(0),
            hub_focus: Mutex::new(HashSet::new()),
            delta_focus: Mutex::new(HashSet::new()),
            applied_focus: Mutex::new(HashSet::new()),
            manifest_verified: AtomicBool::new(false),
        }
    }

    pub fn raw_record_dir(&self) -> PathBuf {
        self.work_root.join("engine/raw")
    }

    pub fn is_running(&self) -> bool {
        let mut guard = self.proc.lock().unwrap();
        if let Some(p) = guard.as_mut() {
            if p.child.try_wait().ok().flatten().is_some() {
                *guard = None;
                self.cached_pid.store(0, Ordering::Relaxed);
                self.cached_port.store(0, Ordering::Relaxed);
                return false;
            }
            return true;
        }
        false
    }

    pub fn process_id(&self) -> Option<u32> {
        match self.proc.try_lock() {
            Ok(mut guard) => {
                if let Some(p) = guard.as_mut() {
                    if p.child.try_wait().ok().flatten().is_some() {
                        *guard = None;
                        self.cached_pid.store(0, Ordering::Relaxed);
                        self.cached_port.store(0, Ordering::Relaxed);
                        return None;
                    }
                    return Some(p.pid);
                }
                None
            }
            Err(TryLockError::WouldBlock) => {
                let pid = self.cached_pid.load(Ordering::Relaxed);
                (pid > 0).then_some(pid)
            }
            Err(TryLockError::Poisoned(_)) => None,
        }
    }

    pub fn control_port(&self) -> u16 {
        match self.proc.try_lock() {
            Ok(mut guard) => {
                if let Some(p) = guard.as_mut() {
                    if p.child.try_wait().ok().flatten().is_some() {
                        *guard = None;
                        self.cached_pid.store(0, Ordering::Relaxed);
                        self.cached_port.store(0, Ordering::Relaxed);
                        return 0;
                    }
                    return p.port;
                }
                0
            }
            Err(TryLockError::WouldBlock) => self.cached_port.load(Ordering::Relaxed),
            Err(TryLockError::Poisoned(_)) => 0,
        }
    }

    pub fn manifest(&self) -> Result<Value, String> {
        let bytes = fs::read(self.engine_dir.join("manifest.json")).map_err(|e| e.to_string())?;
        let manifest: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        if !self.manifest_verified.load(Ordering::Relaxed) {
            let client_bin = self.engine_dir.join(crate::native::platform::CLIENT);
            if manifest["client_sha256"].as_str() != Some(options::hash(&client_bin)?.as_str()) {
                return Err("IPSClient 与引擎构建记录不一致".into());
            }
            options::check_protocol(&manifest)?;
            if manifest["capabilities"]["realtime_engine"].as_u64().unwrap_or(0) < 1 {
                return Err("当前引擎版本未启用实时流池与解算池内核 (realtime_engine)".into());
            }
            self.manifest_verified.store(true, Ordering::Relaxed);
        }
        Ok(manifest)
    }

    fn invalidate_cache(&self) {
        *self.cache.lock().unwrap() = None;
    }

    fn ensure_started_locked<'a>(
        &self,
        guard: &'a mut Option<DaemonProcess>,
    ) -> Result<&'a mut DaemonProcess, String> {
        if let Some(existing) = guard.as_mut() {
            if existing.child.try_wait().ok().flatten().is_none() {
                return Ok(guard.as_mut().unwrap());
            }
            *guard = None;
            self.applied_focus.lock().unwrap().clear();
        }

        let _ = self.manifest()?;
        let engine_out = self.work_root.join("engine");
        let eph_dir = engine_out.join("eph_cache");
        let raw_dir = engine_out.join("raw");
        fs::create_dir_all(&eph_dir).map_err(|e| e.to_string())?;
        fs::create_dir_all(&raw_dir).map_err(|e| e.to_string())?;

        let boot_opt = engine_out.join("engine.opt");
        let boot_text = format!(
            "[ENGINE]\n\
             OutputRoot = {};\n\
             ShareEPHPath = {};\n\
             RawRecordDir = {};\n\
             WorkerThreads = {};\n\
             ControlPort = 0;\n\
             CasterConnectBurst = 16;\n\
             CasterConnectPaceMs = 30;\n\
             ConnectTimeoutMs = 5000;\n\
             HeaderTimeoutMs = 10000;\n\
             SummaryIntervalMs = 1000;\n\
             ULogLevel = INFO;\n\
             ULogMaxMB = 8;\n",
            options::engine_path(&engine_out)?,
            options::engine_path(&eph_dir)?,
            options::engine_path(&raw_dir)?,
            self.worker_threads
        );
        fs::write(&boot_opt, boot_text).map_err(|e| e.to_string())?;

        let stderr_file =
            fs::File::create(engine_out.join("engine_stderr.log")).map_err(|e| e.to_string())?;
        let mut cmd = Command::new(self.engine_dir.join(crate::native::platform::CLIENT));
        cmd.arg("--engine")
            .arg(options::engine_path(&boot_opt)?)
            .arg("--port")
            .arg("0")
            .current_dir(&engine_out)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(stderr_file));
        crate::native::platform::prepare(&mut cmd);

        let mut child = cmd.spawn().map_err(|e| format!("IPSClient --engine 启动失败：{e}"))?;
        let job = match Job::attach(&child) {
            Ok(j) => j,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        };
        let pid = child.id();
        let stdout = child.stdout.take().ok_or("无法读取 IPSClient --engine 标准输出")?;
        let stdout_log_path = engine_out.join("engine_stdout.log");
        let (tx, rx) = mpsc::channel::<Result<u16, String>>();

        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut log_file = fs::File::create(stdout_log_path).ok();
            let mut line = String::new();
            let mut announced = false;
            while reader.read_line(&mut line).unwrap_or(0) > 0 {
                if let Some(f) = log_file.as_mut() {
                    let _ = f.write_all(line.as_bytes());
                }
                if !announced {
                    if let Some(rest) = line.trim().strip_prefix("ENGINE_READY") {
                        let port = rest
                            .split_whitespace()
                            .find_map(|tok| tok.strip_prefix("port="))
                            .and_then(|p| p.parse::<u16>().ok())
                            .filter(|p| *p > 0);
                        if let Some(p) = port {
                            let _ = tx.send(Ok(p));
                            announced = true;
                        }
                    }
                }
                line.clear();
            }
            if !announced {
                let _ = tx.send(Err("IPSClient --engine 未输出 ENGINE_READY 端口就绪信号".into()));
            }
        });

        let port = match rx.recv_timeout(Duration::from_secs(6)) {
            Ok(Ok(p)) => p,
            Ok(Err(e)) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("等待 IPSClient --engine 控制端口就绪超时".into());
            }
        };

        let conn = Self::connect_tcp(port).ok();
        self.cached_pid.store(pid, Ordering::Relaxed);
        self.cached_port.store(port, Ordering::Relaxed);
        *guard = Some(DaemonProcess { child, _job: job, pid, port, conn });
        Ok(guard.as_mut().unwrap())
    }

    fn connect_tcp(port: u16) -> Result<BufReader<TcpStream>, String> {
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))
            .map_err(|e| format!("连接引擎控制端口 127.0.0.1:{port} 失败：{e}"))?;
        let _ = stream.set_nodelay(true);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(6)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(6)));
        Ok(BufReader::new(stream))
    }

    fn send_on_proc(proc: &mut DaemonProcess, cmd_line: &str) -> Result<Value, String> {
        if cmd_line.len() + 2 >= 4096 {
            return Err("引擎控制命令长度超出上限".into());
        }
        let mut payload = String::with_capacity(cmd_line.len() + 1);
        payload.push_str(cmd_line);
        payload.push('\n');

        for attempt in 0..2 {
            if proc.conn.is_none() {
                proc.conn = Some(Self::connect_tcp(proc.port)?);
            }
            let io_res = (|| -> Result<String, String> {
                let reader = proc.conn.as_mut().unwrap();
                reader.get_mut().write_all(payload.as_bytes()).map_err(|e| e.to_string())?;
                reader.get_mut().flush().map_err(|e| e.to_string())?;
                let mut resp = String::new();
                let n = reader.read_line(&mut resp).map_err(|e| e.to_string())?;
                if n == 0 {
                    return Err("EOF".into());
                }
                Ok(resp)
            })();

            match io_res {
                Ok(line) => {
                    let val: Value = serde_json::from_str(line.trim())
                        .map_err(|e| format!("解析引擎响应 JSON 失败：{e}"))?;
                    if val["ok"].as_bool() == Some(false) {
                        return Err(val["error"].as_str().unwrap_or("引擎命令执行失败").to_string());
                    }
                    return Ok(val);
                }
                Err(e) => {
                    proc.conn = None;
                    if attempt == 1 {
                        return Err(format!("与 IPSClient --engine 通信失败：{e}"));
                    }
                }
            }
        }
        Err("与 IPSClient --engine 通信失败".into())
    }

    fn send_batch_on_proc(
        proc: &mut DaemonProcess,
        cmds: &[String],
    ) -> Result<Vec<Result<Value, String>>, String> {
        if cmds.is_empty() {
            return Ok(Vec::new());
        }
        for cmd_line in cmds {
            if cmd_line.len() + 2 >= 4096 {
                return Err("引擎控制命令长度超出上限".into());
            }
        }
        let mut results: Vec<Result<Value, String>> = Vec::with_capacity(cmds.len());
        let mut offset = 0usize;
        while offset < cmds.len() {
            let slice = &cmds[offset..];
            let mut payload = String::with_capacity(slice.iter().map(|s| s.len() + 1).sum());
            for c in slice {
                payload.push_str(c);
                payload.push('\n');
            }
            let mut retried = false;
            loop {
                if proc.conn.is_none() {
                    proc.conn = Some(Self::connect_tcp(proc.port)?);
                }
                let reader = proc.conn.as_mut().unwrap();
                let write_res =
                    reader.get_mut().write_all(payload.as_bytes()).and_then(|_| reader.get_mut().flush());
                if let Err(e) = write_res {
                    proc.conn = None;
                    if retried {
                        return Err(format!("与 IPSClient --engine 通信失败：{e}"));
                    }
                    retried = true;
                    continue;
                }
                let mut completed_in_pass = 0usize;
                let mut io_err: Option<String> = None;
                for _ in 0..slice.len() {
                    let mut resp = String::new();
                    match reader.read_line(&mut resp) {
                        Ok(0) => {
                            io_err = Some("EOF".into());
                            break;
                        }
                        Ok(_) => {
                            let parsed = serde_json::from_str::<Value>(resp.trim())
                                .map_err(|e| format!("解析引擎响应 JSON 失败：{e}"))
                                .and_then(|val| {
                                    if val["ok"].as_bool() == Some(false) {
                                        Err(val["error"].as_str().unwrap_or("引擎命令执行失败").to_string())
                                    } else {
                                        Ok(val)
                                    }
                                });
                            results.push(parsed);
                            completed_in_pass += 1;
                        }
                        Err(e) => {
                            io_err = Some(e.to_string());
                            break;
                        }
                    }
                }
                offset += completed_in_pass;
                if let Some(e) = io_err {
                    proc.conn = None;
                    if retried {
                        return Err(format!("与 IPSClient --engine 通信失败：{e}"));
                    }
                    // Retry remaining unconfirmed commands on a fresh connection.
                    break;
                }
                break;
            }
        }
        Ok(results)
    }

    /// Execute a slice of engine commands using bounded TCP pipelining (`<= 960 B` per packet),
    /// releasing the daemon lock between packets so concurrent polls and actions stay responsive.
    pub fn command_batch(&self, cmds: &[String]) -> Result<Vec<Result<Value, String>>, String> {
        if cmds.is_empty() {
            return Ok(Vec::new());
        }
        let mut all = Vec::with_capacity(cmds.len());
        for packet in pack_command_batches(cmds, 960, 8) {
            let mut guard = self.proc.lock().unwrap();
            let proc = self.ensure_started_locked(&mut guard)?;
            let batch_res = Self::send_batch_on_proc(proc, packet)?;
            all.extend(batch_res);
        }
        Ok(all)
    }

    pub fn command_batch_if_running(&self, cmds: &[String]) -> Result<Vec<Result<Value, String>>, String> {
        if cmds.is_empty() {
            return Ok(Vec::new());
        }
        let mut all = Vec::with_capacity(cmds.len());
        for packet in pack_command_batches(cmds, 960, 8) {
            let mut guard = self.proc.lock().unwrap();
            let Some(proc) = guard.as_mut() else {
                break;
            };
            if proc.child.try_wait().ok().flatten().is_some() {
                *guard = None;
                self.cached_pid.store(0, Ordering::Relaxed);
                self.cached_port.store(0, Ordering::Relaxed);
                break;
            }
            let batch_res = Self::send_batch_on_proc(proc, packet)?;
            all.extend(batch_res);
        }
        Ok(all)
    }

    pub fn command(&self, cmd_line: &str) -> Result<Value, String> {
        let mut guard = self.proc.lock().unwrap();
        let proc = self.ensure_started_locked(&mut guard)?;
        Self::send_on_proc(proc, cmd_line)
    }

    pub fn command_if_running(&self, cmd_line: &str) -> Result<Option<Value>, String> {
        let mut guard = self.proc.lock().unwrap();
        let Some(proc) = guard.as_mut() else {
            return Ok(None);
        };
        if proc.child.try_wait().ok().flatten().is_some() {
            *guard = None;
            self.cached_pid.store(0, Ordering::Relaxed);
            self.cached_port.store(0, Ordering::Relaxed);
            return Ok(None);
        }
        Self::send_on_proc(proc, cmd_line).map(Some)
    }

    pub fn snapshot(&self, max_age: Duration) -> Result<EngineSnapshot, String> {
        if !max_age.is_zero() {
            if let Some((at, cached)) = self.cache.lock().unwrap().as_ref() {
                if at.elapsed() <= max_age {
                    return Ok(cached.clone());
                }
            }
        }
        let val = self.command("engine.snapshot")?;
        let snap: EngineSnapshot =
            serde_json::from_value(val).map_err(|e| format!("解析引擎快照失败：{e}"))?;
        *self.cache.lock().unwrap() = Some((Instant::now(), snap.clone()));
        Ok(snap)
    }

    pub fn snapshot_if_running(&self, max_age: Duration) -> Option<EngineSnapshot> {
        if !self.is_running() {
            return None;
        }
        self.snapshot(max_age).ok()
    }

    /// Non-blocking variant for 1 Hz UI polling: never queues behind an active bulk launch.
    /// If the daemon mutex is currently held by a bulk command packet, returns the last cached snapshot.
    pub fn snapshot_if_running_nonblocking(&self, max_age: Duration) -> Option<EngineSnapshot> {
        if !max_age.is_zero() {
            if let Some((at, cached)) = self.cache.lock().unwrap().as_ref() {
                if at.elapsed() <= max_age {
                    return Some(cached.clone());
                }
            }
        }
        match self.proc.try_lock() {
            Ok(mut guard) => {
                let proc = guard.as_mut()?;
                if proc.child.try_wait().ok().flatten().is_some() {
                    *guard = None;
                    self.cached_pid.store(0, Ordering::Relaxed);
                    self.cached_port.store(0, Ordering::Relaxed);
                    return None;
                }
                let val = Self::send_on_proc(proc, "engine.snapshot").ok()?;
                let snap: EngineSnapshot = serde_json::from_value(val).ok()?;
                *self.cache.lock().unwrap() = Some((Instant::now(), snap.clone()));
                Some(snap)
            }
            Err(TryLockError::WouldBlock) => {
                self.cache.lock().unwrap().as_ref().map(|(_, cached)| cached.clone())
            }
            Err(TryLockError::Poisoned(_)) => None,
        }
    }

    pub fn build_upsert_stream_cmd(spec: &EngineStreamUpsert) -> String {
        let mut parts = vec![
            "stream.upsert".to_string(),
            kv_token("id", &spec.id),
            kv_token("host", &spec.host),
            format!("port={}", spec.port),
            kv_token("mount", spec.mount.trim_start_matches('/')),
            format!("autostart={}", if spec.autostart { 1 } else { 0 }),
        ];
        if let Some(acc) = spec.account_id.as_deref().filter(|s| !s.is_empty()) {
            parts.push(kv_token("account", acc));
        }
        if let Some(u) = spec.user.as_deref() {
            parts.push(kv_token("user", u));
        }
        if let Some(pw) = spec.pass.as_deref() {
            parts.push(kv_token("pass", pw));
        }
        if let Some(mask) = spec.mask.as_deref().filter(|s| !s.is_empty()) {
            parts.push(kv_token("mask", mask));
        }
        if let Some(fmt) = spec.format.as_deref().filter(|s| !s.is_empty()) {
            parts.push(kv_token("format", fmt));
        }
        if let Some(rm) = spec.request_mode.as_deref().filter(|s| matches!(*s, "V1" | "V2")) {
            parts.push(kv_token("request_mode", rm));
        }
        if let Some(gga) = spec.send_gga {
            parts.push(format!("gga={}", if gga { 1 } else { 0 }));
        }
        if let Some(lat) = spec.lat.filter(|v| v.is_finite()) {
            parts.push(format!("lat={lat:.7}"));
        }
        if let Some(lon) = spec.lon.filter(|v| v.is_finite()) {
            parts.push(format!("lon={lon:.7}"));
        }
        if let Some(rec) = spec.record_raw {
            parts.push(format!("record={}", if rec { 1 } else { 0 }));
        }
        parts.join(" ")
    }

    pub fn upsert_stream(&self, spec: &EngineStreamUpsert) -> Result<EngineStreamMetrics, String> {
        let cmd = Self::build_upsert_stream_cmd(spec);
        let val = self.command(&cmd)?;
        self.invalidate_cache();
        Ok(serde_json::from_value(val["stream"].clone()).unwrap_or_default())
    }

    pub fn upsert_streams_batch(
        &self,
        specs: &[EngineStreamUpsert],
    ) -> Result<Vec<Result<EngineStreamMetrics, String>>, String> {
        if specs.is_empty() {
            return Ok(Vec::new());
        }
        let cmds: Vec<String> = specs.iter().map(Self::build_upsert_stream_cmd).collect();
        let raw = self.command_batch(&cmds)?;
        self.invalidate_cache();
        Ok(raw
            .into_iter()
            .map(|r| r.map(|val| serde_json::from_value(val["stream"].clone()).unwrap_or_default()))
            .collect())
    }

    pub fn stop_streams_batch(&self, ids_or_endpoints: &[String]) -> Result<(), String> {
        if ids_or_endpoints.is_empty() {
            return Ok(());
        }
        let cmds: Vec<String> =
            ids_or_endpoints.iter().map(|id| format!("stream.stop {}", quote_token(id))).collect();
        let _ = self.command_batch_if_running(&cmds)?;
        self.invalidate_cache();
        Ok(())
    }

    pub fn start_stream(&self, id_or_endpoint: &str) -> Result<(), String> {
        self.command(&format!("stream.start {}", quote_token(id_or_endpoint)))?;
        self.invalidate_cache();
        Ok(())
    }

    pub fn stop_stream(&self, id_or_endpoint: &str) -> Result<(), String> {
        let _ = self.command_if_running(&format!("stream.stop {}", quote_token(id_or_endpoint)))?;
        self.invalidate_cache();
        Ok(())
    }

    pub fn set_stream_record(&self, id_or_endpoint: &str, record_raw: bool) -> Result<(), String> {
        let _ = self.command_if_running(&format!(
            "stream.record {} {}",
            quote_token(id_or_endpoint),
            if record_raw { "on" } else { "off" }
        ))?;
        self.invalidate_cache();
        Ok(())
    }

    pub fn remove_stream(&self, id_or_endpoint: &str) -> Result<(), String> {
        let _ = self.command_if_running(&format!("stream.remove {}", quote_token(id_or_endpoint)))?;
        self.invalidate_cache();
        Ok(())
    }

    pub fn build_upsert_app_cmd(spec: &EngineAppUpsert) -> Result<String, String> {
        let mut parts = vec![
            "app.upsert".to_string(),
            kv_token("id", &spec.id),
            kv_token("station", &spec.station),
            kv_token("label", &spec.label),
            kv_token("outdir", &options::engine_path(&spec.output_dir)?),
            format!("autostart={}", if spec.autostart { 1 } else { 0 }),
        ];
        if let Some(opt) = &spec.opt_file {
            parts.push(kv_token("opt", &options::engine_path(opt)?));
        }
        if let Some(r) = spec.rove.as_deref().filter(|s| !s.is_empty()) {
            parts.push(kv_token("rove", r));
        }
        if let Some(b) = spec.base.as_deref().filter(|s| !s.is_empty()) {
            parts.push(kv_token("base", b));
        }
        if let Some(p) = spec.product.as_deref().filter(|s| !s.is_empty()) {
            parts.push(kv_token("product", p));
        }
        if let Some(bi) = spec.bias.as_deref().filter(|s| !s.is_empty()) {
            parts.push(kv_token("bias", bi));
        }
        if let Some(at) = spec.atmo.as_deref().filter(|s| !s.is_empty()) {
            parts.push(kv_token("atmo", at));
        }
        if let Some(st) = spec.storage_level {
            parts.push(format!("storage={st}"));
        }
        if let Some(foc) = spec.focused {
            parts.push(format!("focused={}", if foc { 1 } else { 0 }));
        }
        for (k, v) in &spec.overrides {
            parts.push(kv_token(k, v));
        }
        Ok(parts.join(" "))
    }

    pub fn upsert_app(&self, spec: &EngineAppUpsert) -> Result<EngineAppMetrics, String> {
        let cmd = Self::build_upsert_app_cmd(spec)?;
        let val = self.command(&cmd)?;
        self.invalidate_cache();
        Ok(serde_json::from_value(val["app"].clone()).unwrap_or_default())
    }

    pub fn upsert_apps_batch(
        &self,
        specs: &[EngineAppUpsert],
    ) -> Result<Vec<Result<EngineAppMetrics, String>>, String> {
        if specs.is_empty() {
            return Ok(Vec::new());
        }
        let mut cmds = Vec::with_capacity(specs.len());
        for spec in specs {
            cmds.push(Self::build_upsert_app_cmd(spec)?);
        }
        let raw = self.command_batch(&cmds)?;
        self.invalidate_cache();
        Ok(raw
            .into_iter()
            .map(|r| r.map(|val| serde_json::from_value(val["app"].clone()).unwrap_or_default()))
            .collect())
    }

    pub fn stop_apps_batch(&self, app_ids: &[String]) -> Result<(), String> {
        if app_ids.is_empty() {
            return Ok(());
        }
        let cmds: Vec<String> = app_ids.iter().map(|id| format!("app.stop {}", quote_token(id))).collect();
        let _ = self.command_batch_if_running(&cmds)?;
        self.invalidate_cache();
        Ok(())
    }

    pub fn pause_app(&self, app_id: &str) -> Result<(), String> {
        self.command(&format!("app.pause {}", quote_token(app_id)))?;
        self.invalidate_cache();
        Ok(())
    }

    pub fn resume_app(&self, app_id: &str) -> Result<(), String> {
        self.command(&format!("app.resume {}", quote_token(app_id)))?;
        self.invalidate_cache();
        Ok(())
    }

    pub fn reset_app(&self, app_id: &str) -> Result<(), String> {
        self.command(&format!("app.reset {}", quote_token(app_id)))?;
        self.invalidate_cache();
        Ok(())
    }

    pub fn stop_app(&self, app_id: &str) -> Result<(), String> {
        let _ = self.command_if_running(&format!("app.stop {}", quote_token(app_id)))?;
        self.invalidate_cache();
        Ok(())
    }

    pub fn remove_app(&self, app_id: &str) -> Result<(), String> {
        let _ = self.command_if_running(&format!("app.remove {}", quote_token(app_id)))?;
        self.applied_focus.lock().unwrap().remove(app_id);
        self.invalidate_cache();
        Ok(())
    }

    pub fn set_app_options(&self, app_id: &str, kvs: &[(&str, &str)]) -> Result<(), String> {
        if kvs.is_empty() {
            return Ok(());
        }
        let mut parts = vec!["app.set".to_string(), quote_token(app_id)];
        for (k, v) in kvs {
            parts.push(kv_token(k, v));
        }
        let _ = self.command_if_running(&parts.join(" "))?;
        self.invalidate_cache();
        Ok(())
    }

    pub fn set_hub_focus(&self, ids: &HashSet<String>) {
        *self.hub_focus.lock().unwrap() = ids.clone();
        self.reconcile_focus();
    }

    pub fn set_delta_focus(&self, ids: &HashSet<String>) {
        *self.delta_focus.lock().unwrap() = ids.clone();
        self.reconcile_focus();
    }

    fn reconcile_focus(&self) {
        let mut desired = self.hub_focus.lock().unwrap().clone();
        desired.extend(self.delta_focus.lock().unwrap().iter().cloned());
        self.sync_focused_apps(&desired);
    }

    /// Synchronize `Focused=1/0` across active `SolverPool` apps without resetting Kalman filters.
    pub fn sync_focused_apps(&self, desired: &HashSet<String>) {
        if !self.is_running() {
            return;
        }
        let (to_enable, to_disable) = {
            let mut cur = self.applied_focus.lock().unwrap();
            let en: Vec<String> = desired.difference(&cur).cloned().collect();
            let dis: Vec<String> = cur.difference(desired).cloned().collect();
            if en.is_empty() && dis.is_empty() {
                return;
            }
            *cur = desired.clone();
            (en, dis)
        };
        for id in to_enable {
            let _ = self.set_app_options(&id, &[("Focused", "1")]);
        }
        for id in to_disable {
            let _ = self.set_app_options(&id, &[("Focused", "0")]);
        }
    }

    pub fn shutdown(&self) {
        let mut guard = self.proc.lock().unwrap();
        if let Some(mut proc) = guard.take() {
            let _ = Self::send_on_proc(&mut proc, "shutdown");
            let deadline = Instant::now() + Duration::from_secs(3);
            while Instant::now() < deadline {
                if proc.child.try_wait().ok().flatten().is_some() {
                    break;
                }
                thread::sleep(Duration::from_millis(40));
            }
            let _ = proc.child.kill();
            let _ = proc.child.wait();
        }
        *self.cache.lock().unwrap() = None;
        self.cached_pid.store(0, Ordering::Relaxed);
        self.cached_port.store(0, Ordering::Relaxed);
        self.applied_focus.lock().unwrap().clear();
    }
}

impl Drop for EngineDaemon {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub const STREAM_FAST_RECONNECT_GRACE_SEC: i64 = 15;
pub const STREAM_STALE_WARN_SEC: i64 = 45;

fn translate_stream_error(raw: &str, age_sec: Option<i64>) -> String {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    let is_peer_close =
        lower == "socket error 0" || lower == "stream disconnected" || lower.contains("connection reset");
    if is_peer_close {
        if let Some(age) = age_sec {
            if age <= STREAM_STALE_WARN_SEC {
                return format!("服务端主动断开，正在快连（数据延迟 {age}s）");
            }
            return format!("连接已断开 {age}s 无新数据，持续重连中");
        }
        return "服务端主动断开，正在重连".into();
    }
    if trimmed.is_empty() {
        if let Some(age) = age_sec.filter(|a| *a > STREAM_STALE_WARN_SEC) {
            return format!("已超过 {age}s 未收到新数据");
        }
        return "连接异常".into();
    }
    trimmed.to_string()
}

/// Three-state stream health classifier shared by `StreamHub` and synthesized `RealtimeHeartbeat`.
///
/// Commercial casters (e.g. CHC SSR) periodically close TCP cleanly (`socket error 0`) and accept
/// an immediate reconnect within 1–2s while cached SSR corrections remain fresh. Treating brief
/// post-data reconnects (<= 15s) as live (`"streaming"`) and 16–45s as warning (`"connecting"`)
/// avoids false red alarms across hundreds of actively solving stations while still flagging real
/// HTTP 4xx/5xx rejections and genuine >45s outages immediately.
pub fn classify_stream_health(
    raw_state: &str,
    http_status: i32,
    last_arrival_unix: i64,
    last_error: &str,
    now_unix: i64,
) -> (&'static str, Option<String>) {
    if raw_state == "STOPPED" {
        return ("idle", None);
    }
    if last_error.starts_with("ephemeris batch synced") {
        return ("streaming", None);
    }
    if raw_state == "STREAMING" {
        return ("streaming", None);
    }
    if http_status >= 400 {
        let msg = if last_error.trim().is_empty() {
            format!("HTTP {http_status}")
        } else {
            last_error.trim().to_string()
        };
        return ("error", Some(msg));
    }
    let age = (last_arrival_unix > 0).then(|| (now_unix - last_arrival_unix).max(0));
    if let Some(a) = age {
        if a <= STREAM_FAST_RECONNECT_GRACE_SEC {
            return ("streaming", None);
        }
        if a <= STREAM_STALE_WARN_SEC {
            return ("connecting", Some(translate_stream_error(last_error, Some(a))));
        }
    }
    if raw_state == "CONNECTING" && last_error.trim().is_empty() {
        return ("connecting", None);
    }
    ("error", Some(translate_stream_error(last_error, age)))
}

fn find_stream<'a>(snap: &'a EngineSnapshot, ref_or_ep: &str) -> Option<&'a EngineStreamMetrics> {
    if ref_or_ep.is_empty() {
        return None;
    }
    snap.streams
        .iter()
        .find(|s| s.endpoint.eq_ignore_ascii_case(ref_or_ep) || s.id.eq_ignore_ascii_case(ref_or_ep))
}

fn stream_heartbeat_entry(
    role: &str,
    sm: Option<&EngineStreamMetrics>,
    endpoint_fallback: &str,
    now_unix: i64,
) -> Value {
    if let Some(s) = sm {
        let (health_state, friendly_err) =
            classify_stream_health(&s.state, s.http_status, s.last_arrival_unix, &s.last_error, now_unix);
        let state_code = match health_state {
            "idle" => 0,
            "connecting" => 1,
            "streaming" => 2,
            _ => 3,
        };
        json!({
            "role": role,
            "endpoint": s.endpoint,
            "state": state_code,
            "errorCode": if state_code == 3 { -1 } else { 0 },
            "httpStatus": s.http_status.max(0),
            "attempts": s.connect_attempts,
            "reconnects": s.reconnects,
            "bytes": s.bytes,
            "bps": s.bps,
            "frames": s.frames,
            "hasPages": if s.format == "HAS" { s.frames } else { 0 },
            "lastArrival": s.last_arrival_unix.max(0),
            "lastError": friendly_err.map_or(Value::Null, |m| json!(m)),
            "queued": 0,
            "committed": 0,
            "dropped": 0
        })
    } else {
        json!({
            "role": role,
            "endpoint": endpoint_fallback,
            "state": 0,
            "errorCode": 0,
            "httpStatus": 0,
            "attempts": 0,
            "reconnects": 0,
            "bytes": 0,
            "bps": 0.0,
            "frames": 0,
            "hasPages": 0,
            "lastArrival": 0,
            "lastError": Value::Null,
            "queued": 0,
            "committed": 0,
            "dropped": 0
        })
    }
}

fn compute_gpst_age(ref_week: i32, ref_tow: f64, prod_week: i32, prod_tow: f64) -> Option<f64> {
    if ref_week <= 0 || !(0.0..604_800.0).contains(&ref_tow) || !(0.0..604_800.0).contains(&prod_tow) {
        return None;
    }
    let dt = if prod_week > 10 {
        f64::from(ref_week - prod_week) * 604_800.0 + (ref_tow - prod_tow)
    } else {
        let mut d = ref_tow - prod_tow;
        if d > 302_400.0 {
            d -= 604_800.0;
        } else if d < -302_400.0 {
            d += 604_800.0;
        }
        d
    };
    Some((dt * 100.0).round() / 100.0)
}

/// Synthesize a `RealtimeHeartbeat` JSON snapshot (compatible with `results::product_metric` and `RealtimeMonitor`)
/// directly from `EngineSnapshot` without writing `StatusLog=1` text files.
pub fn build_app_heartbeat(snap: &EngineSnapshot, app: &EngineAppMetrics) -> Value {
    let now_unix = Utc::now().timestamp();
    let mut streams = Vec::new();
    for (role, ep) in [
        ("ROVE", app.rove_stream.as_str()),
        ("BASE", app.base_stream.as_str()),
        ("PRODUCT", app.product_stream.as_str()),
        ("BIAS", app.bias_stream.as_str()),
        ("ATMO", app.atmo_stream.as_str()),
    ] {
        if !ep.is_empty() {
            streams.push(stream_heartbeat_entry(role, find_stream(snap, ep), ep, now_unix));
        }
    }

    let rove_sm = find_stream(snap, &app.rove_stream);
    let prod_sm = find_stream(snap, &app.product_stream);
    let bias_sm = find_stream(snap, &app.bias_stream);
    let atmo_sm = find_stream(snap, &app.atmo_stream);

    let ref_week =
        if app.week > 0 { app.week } else { rove_sm.map(|s| s.week).filter(|w| *w > 0).unwrap_or(0) };
    let ref_tow = if app.week > 0 { app.tow } else { rove_sm.map(|s| s.tow).unwrap_or(0.0) };

    let mut products = Vec::new();
    let mut product_unix: Option<i64> = None;

    if let Some(ps) = prod_sm.filter(|s| s.last_arrival_unix > 0) {
        product_unix = Some(ps.last_arrival_unix);
        let ssr_age = compute_gpst_age(ref_week, ref_tow, ps.week, ps.ssr_tow)
            .unwrap_or_else(|| (now_unix - ps.last_arrival_unix).max(0) as f64);
        let ssr_fresh = (-15.0..=180.0).contains(&ssr_age);
        let p_week = if ps.week > 0 { ps.week } else { ref_week.max(1) };
        let p_tow = if ps.ssr_tow > 0.0 { ps.ssr_tow } else { ref_tow.max(0.0) };

        products.push(json!({
            "component": "orbit",
            "system": "ALL",
            "decoded": ps.ssr_orbit_sats.max(0),
            "fresh": if ssr_fresh { ps.ssr_orbit_sats.max(0) } else { 0 },
            "signals": ps.ssr_orbit_sats.max(0),
            "week": p_week,
            "tow": p_tow,
            "age": ssr_age
        }));
        products.push(json!({
            "component": "clock",
            "system": "ALL",
            "decoded": ps.ssr_clock_sats.max(0),
            "fresh": if ssr_fresh { ps.ssr_clock_sats.max(0) } else { 0 },
            "signals": ps.ssr_clock_sats.max(0),
            "week": p_week,
            "tow": p_tow,
            "age": ssr_age
        }));

        let code_src = bias_sm.filter(|b| b.ssr_code_bias_sats > 0).unwrap_or(ps);
        let code_age = compute_gpst_age(ref_week, ref_tow, code_src.week, code_src.ssr_tow)
            .unwrap_or_else(|| (now_unix - code_src.last_arrival_unix).max(0) as f64);
        let code_fresh = (-15.0..=300.0).contains(&code_age);
        if code_src.ssr_code_bias_sats > 0 || bias_sm.is_some() {
            products.push(json!({
                "component": "code",
                "system": "ALL",
                "decoded": code_src.ssr_code_bias_sats.max(0),
                "fresh": if code_fresh { code_src.ssr_code_bias_sats.max(0) } else { 0 },
                "signals": code_src.ssr_code_bias_sats.max(0),
                "week": if code_src.week > 0 { code_src.week } else { p_week },
                "tow": if code_src.ssr_tow > 0.0 { code_src.ssr_tow } else { p_tow },
                "age": code_age
            }));
        }

        let phase_src = bias_sm.filter(|b| b.ssr_phase_bias_sats > 0).unwrap_or(ps);
        let phase_age = compute_gpst_age(ref_week, ref_tow, phase_src.week, phase_src.ssr_tow)
            .unwrap_or_else(|| (now_unix - phase_src.last_arrival_unix).max(0) as f64);
        let phase_fresh = (-15.0..=300.0).contains(&phase_age);
        if phase_src.ssr_phase_bias_sats > 0 || app.armode > 0 {
            products.push(json!({
                "component": "phase",
                "system": "ALL",
                "decoded": phase_src.ssr_phase_bias_sats.max(0),
                "fresh": if phase_fresh { phase_src.ssr_phase_bias_sats.max(0) } else { 0 },
                "signals": phase_src.ssr_phase_bias_sats.max(0),
                "week": if phase_src.week > 0 { phase_src.week } else { p_week },
                "tow": if phase_src.ssr_tow > 0.0 { phase_src.ssr_tow } else { p_tow },
                "age": phase_age
            }));
        }
    }

    let atmo_src = atmo_sm
        .filter(|a| a.atmo_epochs > 0)
        .or_else(|| bias_sm.filter(|b| b.atmo_epochs > 0))
        .or_else(|| prod_sm.filter(|p| p.atmo_epochs > 0));
    if let Some(asrc) = atmo_src {
        product_unix = Some(product_unix.map_or(asrc.last_arrival_unix, |u| u.max(asrc.last_arrival_unix)));
        // Prefer stream-level 4073 epoch age against the solver's observation time so iono & trop
        // share the exact same freshness clock regardless of single-station binding gaps.
        let atmo_age = if asrc.atmo_week > 10 && ref_week > 10 {
            ((ref_week - asrc.atmo_week) as f64) * 604_800.0 + (ref_tow - asrc.atmo_tow)
        } else if app.atmo_age >= 0.0 {
            app.atmo_age
        } else {
            (now_unix - asrc.last_arrival_unix).max(0) as f64
        };
        let atmo_fresh = atmo_age >= -1.0 && atmo_age <= 300.0;
        let has_stream_atmo_counts =
            asrc.atmo_iono_sats > 0 || asrc.atmo_trop_nets > 0 || asrc.atmo_trop_grids > 0;
        let iono_decoded =
            if has_stream_atmo_counts { asrc.atmo_iono_sats.max(0) } else { app.iono_sats.max(0) };
        let trop_nets = if has_stream_atmo_counts { asrc.atmo_trop_nets.max(0) } else { 1 };
        let trop_grids = if has_stream_atmo_counts { asrc.atmo_trop_grids.max(0) } else { 1 };
        let p_week = if asrc.atmo_week > 10 { asrc.atmo_week } else { ref_week.max(1) };
        let p_tow = if asrc.atmo_week > 10 { asrc.atmo_tow } else { ref_tow.max(0.0) };
        products.push(json!({
            "component": "iono",
            "system": "ALL",
            "decoded": iono_decoded,
            "fresh": if atmo_fresh { iono_decoded } else { 0 },
            "signals": iono_decoded,
            "week": p_week,
            "tow": p_tow,
            "age": atmo_age
        }));
        products.push(json!({
            "component": "trop",
            "system": "ALL",
            "decoded": trop_nets,
            "fresh": if atmo_fresh { trop_nets } else { 0 },
            "signals": trop_grids,
            "week": p_week,
            "tow": p_tow,
            "age": atmo_age
        }));
    }

    json!({
        "schemaVersion": 1,
        "arrivalUnix": now_unix,
        "streamUnix": now_unix,
        "productUnix": product_unix,
        "week": (ref_week > 0).then_some(ref_week),
        "tow": (ref_week > 0).then_some(ref_tow),
        "waitReason": if app.wait_reason.is_empty() { Value::Null } else { json!(app.wait_reason) },
        "ephBankSats": snap.eph_bank_sats,
        "streams": streams,
        "products": products
    })
}

pub fn build_record_heartbeat(snap: &EngineSnapshot, role_endpoints: &[(String, String)]) -> Value {
    let now_unix = Utc::now().timestamp();
    let streams: Vec<Value> = role_endpoints
        .iter()
        .map(|(role, ep)| stream_heartbeat_entry(role, find_stream(snap, ep), ep, now_unix))
        .collect();
    json!({
        "schemaVersion": 1,
        "arrivalUnix": now_unix,
        "streamUnix": now_unix,
        "productUnix": Value::Null,
        "week": Value::Null,
        "tow": Value::Null,
        "waitReason": Value::Null,
        "ephBankSats": snap.eph_bank_sats,
        "streams": streams,
        "products": []
    })
}

/// Extract configured NTRIP role endpoints `(role, host, port, mount, user, pass, data_type, format, request_mode)` from `.opt` values.
#[allow(clippy::type_complexity)]
pub fn extract_opt_stream_roles(
    v: &std::collections::BTreeMap<String, String>,
) -> Vec<(String, String, u16, String, String, String, String, String, Option<String>)> {
    let mode = v.get("GNSS_PMode").map(String::as_str).unwrap_or("");
    let record_only = mode == "0";
    let spp = mode == "1";
    let rtk = matches!(mode, "5" | "6");
    let prod_type = v.get("PRODUCT_NTRIP_Type").map(String::as_str).unwrap_or("SSR");
    let rove_host = v.get("ROVE_NTRIP_CasterHost").map(String::as_str).unwrap_or("").trim();
    let rove_port = v.get("ROVE_NTRIP_Port").and_then(|s| s.parse::<u16>().ok()).unwrap_or(2101);
    let rove_user = v.get("ROVE_NTRIP_UserID").map(String::as_str).unwrap_or("").trim();
    let rove_pass = v.get("ROVE_NTRIP_Password").map(String::as_str).unwrap_or("");
    let prod_host = v.get("PRODUCT_NTRIP_CasterHost").map(String::as_str).unwrap_or("").trim();
    let prod_port = v.get("PRODUCT_NTRIP_Port").and_then(|s| s.parse::<u16>().ok()).unwrap_or(2101);
    let prod_user = v.get("PRODUCT_NTRIP_UserID").map(String::as_str).unwrap_or("").trim();
    let prod_pass = v.get("PRODUCT_NTRIP_Password").map(String::as_str).unwrap_or("");
    let parse_rm = |raw: Option<&String>| -> Option<String> {
        match raw.map(|s| s.trim().to_ascii_uppercase()).as_deref() {
            Some("V1" | "1") => Some("V1".into()),
            Some("V2" | "2") => Some("V2".into()),
            _ => None,
        }
    };
    let global_rm = parse_rm(v.get("NTRIP_RequestMode"));

    let mut out = Vec::new();
    for role in ["ROVE", "BASE", "PRODUCT", "BIAS", "ATMO", "EPH"] {
        if !record_only
            && ((spp && !["ROVE", "EPH"].contains(&role))
                || (rtk && !["ROVE", "BASE", "EPH"].contains(&role))
                || (!spp && !rtk && role == "BASE"))
        {
            continue;
        }
        let mount = v
            .get(&format!("{role}_NTRIP_Mountpoint"))
            .map(String::as_str)
            .unwrap_or("")
            .trim()
            .trim_start_matches('/');
        if mount.is_empty() {
            continue;
        }
        let (fb_host, fb_port, fb_user, fb_pass) = if role == "EPH" && prod_host.is_empty() {
            (rove_host, rove_port, rove_user, rove_pass)
        } else {
            (prod_host, prod_port, prod_user, prod_pass)
        };
        let inherits = matches!(role, "BIAS" | "ATMO" | "EPH");
        let raw_host = v.get(&format!("{role}_NTRIP_CasterHost")).map(String::as_str).unwrap_or("").trim();
        let host = if raw_host.is_empty() && inherits { fb_host } else { raw_host };
        if host.is_empty() {
            continue;
        }
        let port = v
            .get(&format!("{role}_NTRIP_Port"))
            .and_then(|s| s.parse::<u16>().ok())
            .filter(|p| *p > 0)
            .unwrap_or(if inherits { fb_port } else { 2101 });

        let raw_user = v.get(&format!("{role}_NTRIP_UserID")).map(String::as_str).unwrap_or("").trim();
        let raw_pass = v.get(&format!("{role}_NTRIP_Password")).map(String::as_str).unwrap_or("");
        let (user, pass) = if raw_user.is_empty()
            && inherits
            && (raw_host.is_empty() || raw_host.eq_ignore_ascii_case(fb_host))
        {
            (fb_user.to_string(), fb_pass.to_string())
        } else {
            (raw_user.to_string(), raw_pass.to_string())
        };

        let dt = v.get(&format!("{role}_NTRIP_DataType")).cloned().unwrap_or_else(|| match role {
            "ROVE" | "BASE" => "OBS|EPH".into(),
            "BIAS" => "CODE_OSB|PHASE_OSB".into(),
            "ATMO" => "TROP|ION".into(),
            "EPH" => "EPH".into(),
            _ => "ORB|CLK|CODE_OSB|PHASE_OSB|EPH".into(),
        });
        let fmt = match role {
            "ROVE" | "BASE" => {
                let f = v.get(&format!("{role}_NTRIP_Format")).map(String::as_str).unwrap_or("").trim();
                if f.is_empty() {
                    "AUTO".into()
                } else {
                    f.to_ascii_uppercase()
                }
            }
            "PRODUCT" if matches!(prod_type, "HAS" | "B2B") => prod_type.to_string(),
            _ => "AUTO".into(),
        };
        let req_mode = parse_rm(v.get(&format!("{role}_NTRIP_RequestMode"))).or_else(|| global_rm.clone());
        out.push((
            role.to_string(),
            host.to_string(),
            port,
            mount.to_string(),
            user,
            pass,
            if record_only { "OFF".into() } else { dt },
            fmt,
            req_mode,
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_observed_types_and_canonical_endpoints() {
        let (msgs, subs) = parse_observed_types("1074:120,1084:120,4076/21:15,4076/101:15,1005:2");
        assert_eq!(msgs, vec![1005, 1074, 1084, 4076]);
        assert_eq!(subs, vec![21, 101]);
        assert_eq!(canonical_endpoint("NTRIP.Example.CN", 2101, "/CLK93"), "ntrip.example.cn:2101/CLK93");
        assert_eq!(
            split_canonical_endpoint("ntrip.example.cn:2101/CLK93"),
            Some(("ntrip.example.cn".into(), 2101, "CLK93".into()))
        );
    }

    #[test]
    fn quotes_special_characters_safely() {
        let kv = kv_token("pass", "Mig#Pass\"1\\2");
        assert_eq!(kv, "pass=\"Mig#Pass\\\"1\\\\2\"");
    }

    #[test]
    fn classifies_three_state_stream_health_for_fast_reconnect_and_real_outages() {
        let now = 1_750_000_000i64;
        // Brief peer FIN (`socket error 0`) within 15s grace after valid data -> stays streaming (no red flash).
        assert_eq!(classify_stream_health("ERROR", 200, now - 3, "socket error 0", now), ("streaming", None));
        // 16..=45s after valid data -> amber reconnecting warning with translated Chinese message.
        let (st_warn, msg_warn) = classify_stream_health("ERROR", 200, now - 25, "socket error 0", now);
        assert_eq!(st_warn, "connecting");
        assert!(msg_warn.as_deref().unwrap_or("").contains("正在快连"));
        // >45s without data -> genuine error.
        let (st_out, msg_out) = classify_stream_health("ERROR", 200, now - 60, "socket error 0", now);
        assert_eq!(st_out, "error");
        assert!(msg_out.as_deref().unwrap_or("").contains("60s"));
        // Real HTTP 4xx/5xx rejection is ALWAYS immediate error even if recent data arrived.
        assert_eq!(
            classify_stream_health("ERROR", 401, now - 2, "HTTP/1.1 401 Unauthorized", now).0,
            "error"
        );
        // STOPPED and periodic EPH batch sync.
        assert_eq!(classify_stream_health("STOPPED", 0, 0, "", now), ("idle", None));
        assert_eq!(
            classify_stream_health("ERROR", 200, 0, "ephemeris batch synced (180s refresh)", now),
            ("streaming", None)
        );
    }

    #[test]
    fn synthesizes_stream_level_atmo_iono_and_trop_products() {
        let mut atmo = EngineStreamMetrics::default();
        atmo.id = "stm-atmo".into();
        atmo.endpoint = "47.115.214.77:7000/PPP-RTK".into();
        atmo.state = "STREAMING".into();
        atmo.atmo_epochs = 73;
        atmo.atmo_iono_sats = 24;
        atmo.atmo_trop_nets = 9;
        atmo.atmo_trop_grids = 486;
        atmo.atmo_week = 2447;
        atmo.atmo_tow = 360_000.0;
        atmo.last_arrival_unix = 1_796_273_800;

        let mut app = EngineAppMetrics::default();
        app.id = "inst-brux".into();
        app.atmo_stream = atmo.endpoint.clone();
        app.week = 2447;
        app.tow = 360_120.0;
        // Even if the solver reports 0 iono_sats (e.g. station unbound or outside grid),
        // the product stream monitor must still reflect the stream's real 4073 STEC & trop counts.
        app.iono_sats = 0;
        app.atmo_age = -1.0;

        let snap = EngineSnapshot { streams: vec![atmo], apps: vec![app.clone()], ..Default::default() };
        let hb = build_app_heartbeat(&snap, &app);
        let products = hb["products"].as_array().expect("products array");
        let iono = products.iter().find(|p| p["component"] == "iono").expect("iono entry");
        let trop = products.iter().find(|p| p["component"] == "trop").expect("trop entry");
        assert_eq!(iono["decoded"], 24);
        assert_eq!(iono["fresh"], 24);
        assert_eq!(iono["age"], 120.0);
        assert_eq!(trop["decoded"], 9);
        assert_eq!(trop["fresh"], 9);
        assert_eq!(trop["signals"], 486);
        assert_eq!(trop["age"], 120.0);

        // When the 4073 epoch is older than 300 s, both iono and trop drop to fresh = 0 together.
        let mut stale_app = app;
        stale_app.tow = 360_360.0;
        let hb_stale = build_app_heartbeat(&snap, &stale_app);
        let stale_products = hb_stale["products"].as_array().unwrap();
        assert_eq!(stale_products.iter().find(|p| p["component"] == "iono").unwrap()["fresh"], 0);
        assert_eq!(stale_products.iter().find(|p| p["component"] == "trop").unwrap()["fresh"], 0);
    }

    #[test]
    fn opt_role_stream_format_defaults_to_auto_and_preserves_explicit_masks() {
        let mut rtk = std::collections::BTreeMap::new();
        rtk.insert("GNSS_PMode".into(), "6".into());
        rtk.insert("ROVE_NTRIP_CasterHost".into(), "127.0.0.1".into());
        rtk.insert("ROVE_NTRIP_Port".into(), "2101".into());
        rtk.insert("ROVE_NTRIP_Mountpoint".into(), "WHU_UBX_X20".into());
        rtk.insert("BASE_NTRIP_CasterHost".into(), "127.0.0.1".into());
        rtk.insert("BASE_NTRIP_Port".into(), "2101".into());
        rtk.insert("BASE_NTRIP_Mountpoint".into(), "BASE1".into());
        rtk.insert("BASE_NTRIP_Format".into(), "RTCM3|UBX".into());

        let rtk_roles = extract_opt_stream_roles(&rtk);
        let rtk_fmt = |r: &str| rtk_roles.iter().find(|item| item.0 == r).unwrap().7.clone();
        assert_eq!(rtk_fmt("ROVE"), "AUTO");
        assert_eq!(rtk_fmt("BASE"), "RTCM3|UBX");

        let mut ppp = std::collections::BTreeMap::new();
        ppp.insert("GNSS_PMode".into(), "2".into());
        ppp.insert("ROVE_NTRIP_CasterHost".into(), "127.0.0.1".into());
        ppp.insert("ROVE_NTRIP_Port".into(), "2101".into());
        ppp.insert("ROVE_NTRIP_Mountpoint".into(), "WHU_UBX_X20".into());
        ppp.insert("PRODUCT_NTRIP_CasterHost".into(), "127.0.0.1".into());
        ppp.insert("PRODUCT_NTRIP_Port".into(), "2101".into());
        ppp.insert("PRODUCT_NTRIP_Mountpoint".into(), "SSRC00".into());
        ppp.insert("PRODUCT_NTRIP_Type".into(), "SSR".into());

        let ppp_roles = extract_opt_stream_roles(&ppp);
        let ppp_fmt = |r: &str| ppp_roles.iter().find(|item| item.0 == r).unwrap().7.clone();
        assert_eq!(ppp_fmt("ROVE"), "AUTO");
        assert_eq!(ppp_fmt("PRODUCT"), "AUTO");
    }

    #[test]
    fn flags_week_mismatched_ssr_as_stale_instead_of_fresh() {
        let mut prod = EngineStreamMetrics::default();
        prod.id = "stm-prod".into();
        prod.endpoint = "139.9.162.148:2102/SSRC00CHC1".into();
        prod.state = "STREAMING".into();
        prod.week = 2449;
        prod.ssr_tow = 360_000.0;
        prod.ssr_orbit_sats = 96;
        prod.ssr_clock_sats = 96;
        prod.last_arrival_unix = 1_796_273_800;

        let mut app = EngineAppMetrics::default();
        app.id = "inst-ok".into();
        app.product_stream = prod.endpoint.clone();
        app.week = 2449;
        app.tow = 360_005.0;

        let snap =
            EngineSnapshot { streams: vec![prod.clone()], apps: vec![app.clone()], ..Default::default() };
        let hb_ok = build_app_heartbeat(&snap, &app);
        let orb_ok =
            hb_ok["products"].as_array().unwrap().iter().find(|p| p["component"] == "orbit").unwrap();
        assert_eq!(orb_ok["fresh"], 96);
        assert_eq!(orb_ok["age"], 5.0);

        let mut bad_app = app;
        bad_app.week = 2450; // +1 week offset -> +604805 s age, must not report fresh
        let hb_bad = build_app_heartbeat(&snap, &bad_app);
        let orb_bad =
            hb_bad["products"].as_array().unwrap().iter().find(|p| p["component"] == "orbit").unwrap();
        assert_eq!(orb_bad["decoded"], 96);
        assert_eq!(orb_bad["fresh"], 0);
        assert_eq!(orb_bad["age"], 604_805.0);
    }

    #[test]
    fn packs_command_batches_within_recv_chunk_budget() {
        let cmds: Vec<String> =
            (0..10).map(|i| format!("stream.upsert id=\"s{i}\" {}", "x".repeat(290))).collect();
        let batches = pack_command_batches(&cmds, 960, 8);
        assert_eq!(batches.len(), 4);
        for b in &batches {
            let total_bytes: usize = b.iter().map(|s| s.len() + 1).sum();
            assert!(total_bytes <= 960);
        }
        // Oversized single command still emits as a 1-element packet instead of hanging.
        let huge = vec!["a".repeat(1200), "b".repeat(100)];
        let huge_batches = pack_command_batches(&huge, 960, 8);
        assert_eq!(huge_batches.len(), 2);
        assert_eq!(huge_batches[0].len(), 1);
        assert_eq!(huge_batches[1].len(), 1);
    }
}
