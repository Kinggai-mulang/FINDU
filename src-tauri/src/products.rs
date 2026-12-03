use crate::{native::Job, options};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

fn default_job_kind() -> String {
    "prepare".into()
}
fn default_grade() -> String {
    "rapid".into()
}
fn default_mode() -> String {
    "ar".into()
}
fn default_motion() -> String {
    "static".into()
}
fn default_obs_rate() -> String {
    "30s".into()
}
fn default_true() -> bool {
    true
}
fn default_workers() -> usize {
    4
}
fn default_timeout() -> u64 {
    45
}
fn default_attempts() -> usize {
    2
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    #[serde(default = "default_job_kind")]
    pub job_kind: String,
    #[serde(default)]
    pub observation: String,
    #[serde(default)]
    pub observation_date: String,
    #[serde(default)]
    pub start_date: String,
    #[serde(default)]
    pub end_date: String,
    #[serde(default)]
    pub centers: Vec<String>,
    #[serde(default = "default_grade")]
    pub grade: String,
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default = "default_motion")]
    pub motion: String,
    #[serde(default)]
    pub product_types: Vec<String>,
    #[serde(default)]
    pub stations: Vec<String>,
    #[serde(default = "default_obs_rate")]
    pub obs_rate: String,
    #[serde(default)]
    pub prepare_post: bool,
    #[serde(default)]
    pub output_root: String,
    #[serde(default = "default_true")]
    pub download_antenna: bool,
    #[serde(default)]
    pub antenna_path: String,
    #[serde(default)]
    pub local_root: String,
    #[serde(default = "default_true")]
    pub switch_source: bool,
    #[serde(default)]
    pub offline: bool,
    #[serde(default = "default_workers")]
    pub workers: usize,
    #[serde(default = "default_timeout")]
    pub timeout: u64,
    #[serde(default = "default_attempts")]
    pub attempts: usize,
}

impl Request {
    fn validate(&self) -> Result<(), String> {
        if !(1..=8).contains(&self.workers)
            || !(5..=300).contains(&self.timeout)
            || !(1..=4).contains(&self.attempts)
        {
            return Err("并行数、超时或重试次数超出范围".into());
        }
        if !self.local_root.is_empty() && !Path::new(&self.local_root).is_dir() {
            return Err("本地产品目录不存在".into());
        }
        match self.job_kind.as_str() {
            "prepare" | "" => {
                if !self.observation_date.is_empty()
                    && chrono::NaiveDate::parse_from_str(&self.observation_date, "%Y-%m-%d").is_err()
                {
                    return Err("观测日期须为 YYYY-MM-DD（GPST）".into());
                }
                if !Path::new(&self.observation).is_file() {
                    return Err("观测文件不存在".into());
                }
                if self.centers.is_empty()
                    || self.centers.len() > 3
                    || self.centers.iter().any(|c| !["WHU", "COD", "GFZ"].contains(&c.as_str()))
                {
                    return Err("请选择有效产品中心".into());
                }
                if !["final", "rapid", "ultra", "rts", "best"].contains(&self.grade.as_str())
                    || !["ar", "float"].contains(&self.mode.as_str())
                    || !["static", "kinematic"].contains(&self.motion.as_str())
                {
                    return Err("产品策略无效".into());
                }
                if self.grade == "rts" && self.centers.iter().any(|c| c != "WHU") {
                    return Err("实时归档目前仅支持 WHU".into());
                }
            }
            "batch_products" => {
                let start = chrono::NaiveDate::parse_from_str(&self.start_date, "%Y-%m-%d")
                    .map_err(|_| "开始日期须为 YYYY-MM-DD")?;
                let end = chrono::NaiveDate::parse_from_str(&self.end_date, "%Y-%m-%d")
                    .map_err(|_| "结束日期须为 YYYY-MM-DD")?;
                if end < start {
                    return Err("结束日期不能早于开始日期".into());
                }
                if (end - start).num_days() > 120 {
                    return Err("单次批量日期跨度最多 120 天".into());
                }
                if self.centers.is_empty()
                    || self.centers.len() > 4
                    || self.centers.iter().any(|c| !["WHU", "COD", "GFZ", "IGS"].contains(&c.as_str()))
                {
                    return Err("请选择有效分析中心".into());
                }
                if !["final", "rapid", "ultra", "rts", "best"].contains(&self.grade.as_str()) {
                    return Err("产品等级无效".into());
                }
                if self.grade == "rts" && self.centers.iter().any(|c| c != "WHU") {
                    return Err("实时归档目前仅支持 WHU".into());
                }
                if self.product_types.is_empty()
                    || self
                        .product_types
                        .iter()
                        .any(|t| !["sp3", "clk", "bia", "nav", "erp"].contains(&t.as_str()))
                {
                    return Err("请至少勾选一种产品类型".into());
                }
            }
            "batch_observations" => {
                let start = chrono::NaiveDate::parse_from_str(&self.start_date, "%Y-%m-%d")
                    .map_err(|_| "开始日期须为 YYYY-MM-DD")?;
                let end = chrono::NaiveDate::parse_from_str(&self.end_date, "%Y-%m-%d")
                    .map_err(|_| "结束日期须为 YYYY-MM-DD")?;
                if end < start {
                    return Err("结束日期不能早于开始日期".into());
                }
                if (end - start).num_days() > 120 {
                    return Err("单次批量日期跨度最多 120 天".into());
                }
                if self.stations.is_empty() || self.stations.len() > 200 {
                    return Err("请勾选 1 至 200 个测站".into());
                }
                if !["30s", "01s"].contains(&self.obs_rate.as_str()) {
                    return Err("观测采样率须为 30s 或 01s".into());
                }
                if self.prepare_post {
                    if self.centers.is_empty()
                        || self.centers.iter().any(|c| !["WHU", "COD", "GFZ"].contains(&c.as_str()))
                    {
                        return Err("联动生成 OPT 需选择有效产品中心（WHU / COD / GFZ）".into());
                    }
                }
            }
            _ => return Err("未知下载任务类型".into()),
        }
        Ok(())
    }

    fn title(&self) -> String {
        let range = if self.start_date == self.end_date {
            self.start_date.clone()
        } else {
            format!("{} ~ {}", self.start_date, self.end_date)
        };
        match self.job_kind.as_str() {
            "batch_products" => format!("批量产品 · {} ({})", range, self.centers.join("/")),
            "batch_observations" => format!("批量观测 · {} 站 · {}", self.stations.len(), range),
            _ => Path::new(&self.observation)
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| "观测产品准备".into()),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductJob {
    pub id: String,
    pub name: String,
    pub status: String,
    pub created_at: String,
    pub request: Request,
    pub directory: String,
    pub error: Option<String>,
}

struct Inner {
    jobs: Vec<ProductJob>,
    cancel: HashMap<String, Arc<AtomicBool>>,
}

#[derive(Clone)]
pub struct Products {
    root: PathBuf,
    tools: PathBuf,
    python: PathBuf,
    data: Arc<Mutex<Inner>>,
    slots: Arc<Mutex<usize>>,
    max_concurrent: usize,
}

fn active(s: &str) -> bool {
    ["queued", "running"].contains(&s)
}

fn read(path: &Path) -> Value {
    fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null)
}

fn persist(job: &ProductJob) {
    if let Ok(bytes) = serde_json::to_vec_pretty(job) {
        let p = Path::new(&job.directory).join("job.json");
        let t = p.with_extension("tmp");
        if fs::write(&t, bytes).is_ok() {
            let _ = fs::rename(t, p);
        }
    }
}

impl Products {
    pub fn new(root: PathBuf, tools: PathBuf, python: PathBuf) -> Self {
        let dir = root.join("downloads");
        let _ = fs::create_dir_all(&dir);
        let mut jobs = Vec::new();
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if !p.is_dir() || p.join(".queue-removed").exists() {
                    continue;
                }
                if let Ok(mut job) = serde_json::from_value::<ProductJob>(read(&p.join("job.json"))) {
                    if uuid::Uuid::parse_str(&job.id).is_err()
                        || p.file_name().and_then(|s| s.to_str()) != Some(&job.id)
                    {
                        continue;
                    }
                    if job.request.job_kind.is_empty() {
                        job.request.job_kind = "prepare".into();
                    }
                    job.directory = options::display_path(&p);
                    if active(&job.status) {
                        job.status = "interrupted".into();
                        job.error = Some("上次运行中断，点击重试即可断点续传并复用已下载文件".into());
                        persist(&job);
                    }
                    jobs.push(job);
                }
            }
        }
        jobs.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        Self {
            root,
            tools,
            python,
            data: Arc::new(Mutex::new(Inner { jobs, cancel: HashMap::new() })),
            slots: Arc::new(Mutex::new(0)),
            max_concurrent: 2,
        }
    }

    pub fn start(&self, mut request: Request) -> Result<String, String> {
        if request.job_kind.is_empty() {
            request.job_kind = "prepare".into();
        }
        request.validate()?;
        if !self.python.is_file() || !self.tools.join("findyou_products.py").is_file() {
            return Err("产品下载组件缺失，请使用完整便携包".into());
        }
        let mut d = self.data.lock().unwrap();
        if d.jobs.iter().filter(|j| active(&j.status)).count() >= 12 {
            return Err("下载队列最多同时排队 12 项，请等待或取消".into());
        }
        let id = uuid::Uuid::new_v4().to_string();
        let path = self.root.join("downloads").join(&id);
        fs::create_dir_all(&path).map_err(|e| e.to_string())?;
        let job = ProductJob {
            id: id.clone(),
            name: request.title(),
            created_at: chrono::Utc::now().to_rfc3339(),
            status: "queued".into(),
            request,
            directory: options::display_path(&path),
            error: None,
        };
        persist(&job);
        d.jobs.insert(0, job);
        drop(d);
        self.dispatch(id.clone());
        Ok(id)
    }

    pub fn retry(&self, id: &str) -> Result<(), String> {
        let mut d = self.data.lock().unwrap();
        if d.jobs.iter().filter(|j| active(&j.status)).count() >= 12 {
            return Err("准备队列已满".into());
        }
        let j = d.jobs.iter_mut().find(|j| j.id == id).ok_or("任务不存在")?;
        if active(&j.status) {
            return Err("任务尚未结束".into());
        }
        j.request.validate()?;
        j.status = "queued".into();
        j.error = None;
        persist(j);
        drop(d);
        self.dispatch(id.into());
        Ok(())
    }

    pub fn build_opts(
        &self,
        id: &str,
        centers: Vec<String>,
        grade: String,
        mode: String,
        motion: String,
    ) -> Result<(), String> {
        {
            let mut d = self.data.lock().unwrap();
            let j = d.jobs.iter_mut().find(|j| j.id == id).ok_or("任务不存在")?;
            if active(&j.status) {
                return Err("请等当前观测下载结束后再生成批量 OPT".into());
            }
            if j.request.job_kind != "batch_observations" {
                return Err("仅批量测站观测任务支持后续联动生成 OPT".into());
            }
            j.request.prepare_post = true;
            j.request.centers = centers;
            j.request.grade = grade;
            j.request.mode = mode;
            j.request.motion = motion;
            j.request.validate()?;
            persist(j);
        }
        self.retry(id)
    }

    fn update(&self, id: &str, status: &str, error: Option<String>) {
        let mut d = self.data.lock().unwrap();
        if let Some(j) = d.jobs.iter_mut().find(|j| j.id == id) {
            j.status = status.into();
            j.error = error;
            persist(j);
        }
        if !active(status) {
            d.cancel.remove(id);
        }
    }

    fn try_acquire_slot(&self) -> bool {
        let mut count = self.slots.lock().unwrap();
        if *count < self.max_concurrent {
            *count += 1;
            true
        } else {
            false
        }
    }

    fn release_slot(&self) {
        let mut count = self.slots.lock().unwrap();
        *count = count.saturating_sub(1);
    }

    fn dispatch(&self, id: String) {
        let cancelled = Arc::new(AtomicBool::new(false));
        self.data.lock().unwrap().cancel.insert(id.clone(), cancelled.clone());
        let rt = self.clone();
        std::thread::spawn(move || {
            loop {
                if cancelled.load(Ordering::SeqCst) {
                    rt.update(&id, "cancelled", None);
                    return;
                }
                if rt.try_acquire_slot() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            if cancelled.load(Ordering::SeqCst) {
                rt.release_slot();
                rt.update(&id, "cancelled", None);
                return;
            }
            rt.update(&id, "running", None);
            let result = rt.execute(&id, &cancelled);
            if cancelled.load(Ordering::SeqCst) {
                rt.update(&id, "cancelled", None);
            } else {
                match result {
                    Ok(0) => rt.update(&id, "ready", None),
                    Ok(4) => rt.update(&id, "needs_date", Some("请补充观测 GPST 日期后继续".into())),
                    Ok(3) => rt.update(
                        &id,
                        "incomplete",
                        Some("已完成可用项；部分条目未发布或网络受阻，可点击重试仅补下缺项".into()),
                    ),
                    Ok(code) => {
                        rt.update(&id, "failed", Some(format!("任务执行异常（{code}），请展开详情查看")))
                    }
                    Err(e) => rt.update(&id, "failed", Some(e)),
                }
            }
            rt.data.lock().unwrap().cancel.remove(&id);
            rt.release_slot();
        });
    }

    fn execute(&self, id: &str, cancelled: &AtomicBool) -> Result<i32, String> {
        let job = self.data.lock().unwrap().jobs.iter().find(|j| j.id == id).cloned().ok_or("任务不存在")?;
        let dir = PathBuf::from(&job.directory);
        let mut value = serde_json::to_value(&job.request).map_err(|e| e.to_string())?;
        value["cache"] = json!(options::display_path(&self.root.join("cache/products")));
        fs::write(dir.join("request.json"), serde_json::to_vec_pretty(&value).unwrap())
            .map_err(|e| e.to_string())?;
        let stderr = fs::File::create(dir.join("worker.log")).map_err(|e| e.to_string())?;
        let stdout = stderr.try_clone().map_err(|e| e.to_string())?;
        let scratch = dir.join("scratch");
        fs::create_dir_all(&scratch).map_err(|e| e.to_string())?;
        let mut cmd = Command::new(&self.python);
        cmd.args(["-I", "-B", "-X", "utf8"])
            .arg(self.tools.join("findyou_products.py"))
            .arg(dir.join("request.json"))
            .current_dir(&dir)
            .env("TEMP", &scratch)
            .env("TMP", &scratch)
            .env("TMPDIR", &scratch)
            .env("PYTHONDONTWRITEBYTECODE", "1")
            .env("PYTHONUTF8", "1")
            .stdout(Stdio::from(stdout))
            .stderr(Stdio::from(stderr));
        crate::native::platform::prepare(&mut cmd);
        let mut child = cmd.spawn().map_err(|e| format!("无法启动下载组件：{e}"))?;
        let _job = match Job::attach(&child) {
            Ok(j) => j,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        };
        loop {
            if cancelled.load(Ordering::SeqCst) {
                let _ = child.kill();
                let _ = child.wait();
                return Ok(-1);
            }
            match child.try_wait() {
                Ok(Some(s)) => {
                    let code = s.code().unwrap_or(-1);
                    if code != 0 && code != 3 && code != 4 {
                        let log = fs::read_to_string(dir.join("worker.log")).unwrap_or_default();
                        if let Some(message) = log
                            .lines()
                            .rev()
                            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                            .find_map(|v| v["message"].as_str().map(str::to_owned))
                        {
                            return Err(message);
                        }
                    }
                    return Ok(code);
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(150)),
                Err(e) => return Err(e.to_string()),
            }
        }
    }

    pub fn cancel(&self, id: &str) -> Result<(), String> {
        let d = self.data.lock().unwrap();
        let flag = d.cancel.get(id).ok_or("任务已结束")?;
        flag.store(true, Ordering::SeqCst);
        Ok(())
    }

    pub fn stop_all(&self) {
        let d = self.data.lock().unwrap();
        for flag in d.cancel.values() {
            flag.store(true, Ordering::SeqCst);
        }
    }

    pub fn python_path(&self) -> PathBuf {
        self.python.clone()
    }

    pub fn set_date(&self, id: &str, date: String) -> Result<(), String> {
        if chrono::NaiveDate::parse_from_str(&date, "%Y-%m-%d").is_err() {
            return Err("日期须为 YYYY-MM-DD（GPST）".into());
        }
        {
            let mut d = self.data.lock().unwrap();
            let j = d.jobs.iter_mut().find(|j| j.id == id).ok_or("任务不存在")?;
            if j.status != "needs_date" {
                return Err("任务没有等待日期".into());
            }
            j.request.observation_date = date;
            persist(j);
        }
        self.retry(id)
    }

    pub fn dismiss(&self, ids: Option<Vec<String>>) -> Result<(), String> {
        let mut d = self.data.lock().unwrap();
        let selected = ids
            .unwrap_or_else(|| d.jobs.iter().filter(|j| !active(&j.status)).map(|j| j.id.clone()).collect());
        if d.jobs.iter().any(|j| selected.contains(&j.id) && active(&j.status)) {
            return Err("请先取消运行中的任务，结束后再移除".into());
        }
        for j in d.jobs.iter().filter(|j| selected.contains(&j.id)) {
            fs::write(Path::new(&j.directory).join(".queue-removed"), b"removed; outputs retained")
                .map_err(|e| e.to_string())?;
        }
        d.jobs.retain(|j| !selected.contains(&j.id));
        for id in selected {
            d.cancel.remove(&id);
        }
        Ok(())
    }

    pub fn directory(&self, id: &str) -> Result<PathBuf, String> {
        let job = self
            .data
            .lock()
            .unwrap()
            .jobs
            .iter()
            .find(|j| j.id == id)
            .cloned()
            .ok_or_else(|| String::from("任务不存在"))?;
        if job.request.job_kind != "prepare" && !job.request.output_root.is_empty() {
            let custom = PathBuf::from(&job.request.output_root);
            if custom.is_dir() {
                return Ok(custom);
            }
        }
        let base = PathBuf::from(&job.directory);
        let files_dir = base.join("files");
        if job.request.job_kind != "prepare" && files_dir.is_dir() {
            return Ok(files_dir);
        }
        Ok(base)
    }

    pub fn station_catalog(&self) -> Result<Value, String> {
        let cached = self.root.join("cache/products/stations.json");
        if cached.is_file() {
            let val = read(&cached);
            if val["stations"].is_array() {
                return Ok(val);
            }
        }
        let bundled = self.tools.join("stations.json");
        if bundled.is_file() {
            let val = read(&bundled);
            if val["stations"].is_array() {
                return Ok(val);
            }
        }
        Ok(json!({ "updatedAt": "", "source": "empty", "count": 0, "stations": [] }))
    }

    pub fn run_helper(&self, args: &[&str], timeout_secs: u64) -> Result<Value, String> {
        if !self.python.is_file() || !self.tools.join("findyou_products.py").is_file() {
            return Err("下载组件缺失，请使用完整便携包".into());
        }
        let cache = self.root.join("cache/products");
        let _ = fs::create_dir_all(&cache);
        let mut cmd = Command::new(&self.python);
        cmd.args(["-I", "-B", "-X", "utf8"])
            .arg(self.tools.join("findyou_products.py"))
            .args(args)
            .env("PYTHONDONTWRITEBYTECODE", "1")
            .env("PYTHONUTF8", "1")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        crate::native::platform::prepare(&mut cmd);
        let mut child = cmd.spawn().map_err(|e| format!("无法启动下载辅助进程：{e}"))?;
        let start = std::time::Instant::now();
        loop {
            match child.try_wait() {
                Ok(Some(_)) => {
                    let out = child.wait_with_output().map_err(|e| e.to_string())?;
                    if !out.status.success() {
                        let err = String::from_utf8_lossy(&out.stderr);
                        if let Some(msg) = err
                            .lines()
                            .rev()
                            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                            .find_map(|v| v["message"].as_str().map(str::to_owned))
                        {
                            return Err(msg);
                        }
                        return Err(format!("操作失败：{}", err.trim()));
                    }
                    return serde_json::from_slice::<Value>(&out.stdout).map_err(|e| e.to_string());
                }
                Ok(None) => {
                    if start.elapsed() > Duration::from_secs(timeout_secs) {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err("网络请求超时".into());
                    }
                    std::thread::sleep(Duration::from_millis(80));
                }
                Err(e) => return Err(e.to_string()),
            }
        }
    }

    pub fn snapshot(&self) -> Value {
        let jobs = self.data.lock().unwrap().jobs.clone();
        json!(jobs
            .iter()
            .take(100)
            .map(|j| {
                let dir = PathBuf::from(&j.directory);
                let log = fs::read_to_string(dir.join("worker.log")).unwrap_or_default();
                let log = log
                    .lines()
                    .rev()
                    .take(35)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join("\n");
                let plan = read(&dir.join("work/plan.json"));
                let mut m = if !active(&j.status) {
                    read(&dir.join("work/manifest.json"))
                } else {
                    Value::Null
                };
                if let Some(rows) = m.get_mut("results").and_then(Value::as_array_mut) {
                    for row in rows {
                        if row["status"] == "ready"
                            && !row["opt"].as_str().is_some_and(|p| Path::new(p).is_file())
                        {
                            row["status"] = json!("failed");
                            row["opt"] = Value::Null;
                            row["check"]["warnings"] =
                                json!(["已生成的 OPT 已移动或在重试中失效，请重试复用产品缓存"]);
                        }
                    }
                }
                let compact = if m.is_null() {
                    Value::Null
                } else {
                    json!({
                        "jobKind": m["jobKind"],
                        "ready": m["ready"],
                        "archiveRoot": m["archiveRoot"],
                        "obsRoot": m["obsRoot"],
                        "sharedProductsRoot": m["sharedProductsRoot"],
                        "optsRoot": m["optsRoot"],
                        "sharedProductCount": m["sharedProductCount"],
                        "counts": m["counts"],
                        "warnings": m["execution"]["progressWarnings"].as_array().cloned().unwrap_or_default(),
                        "skipped": m["skipped"].as_array().cloned().unwrap_or_default(),
                        "results": m["results"]
                            .as_array()
                            .map(|rs| {
                                rs.iter()
                                    .map(|r| {
                                        json!({
                                            "id": r["id"],
                                            "status": r["status"],
                                            "bundle": r["bundle"],
                                            "opt": r["opt"],
                                            "preparationLevel": r["preparationLevel"],
                                            "effectiveMode": r["effectiveMode"],
                                            "check": {
                                                "errors": r["check"]["errors"].as_array().cloned().unwrap_or_default(),
                                                "warnings": r["check"]["warnings"].as_array().cloned().unwrap_or_default()
                                            },
                                            "skipped": r["skipped"].as_array().cloned().unwrap_or_default(),
                                            "failed_tasks": r["failed_tasks"]
                                        })
                                    })
                                    .collect::<Vec<_>>()
                            })
                            .unwrap_or_default()
                    })
                };
                json!({
                    "job": j,
                    "plan": {
                        "jobKind": plan["jobKind"],
                        "archiveRoot": plan["archiveRoot"],
                        "obsRoot": plan["obsRoot"],
                        "observation": plan["observation"],
                        "tasks": plan["tasks"]
                    },
                    "progress": read(&dir.join("work/progress.json")),
                    "manifest": compact,
                    "log": log
                })
            })
            .collect::<Vec<_>>())
    }
}

#[tauri::command]
pub fn product_jobs(rt: tauri::State<'_, Products>) -> Value {
    rt.snapshot()
}
#[tauri::command]
pub fn start_product(request: Request, rt: tauri::State<'_, Products>) -> Result<String, String> {
    rt.start(request)
}
#[tauri::command]
pub fn retry_product(id: String, rt: tauri::State<'_, Products>) -> Result<(), String> {
    rt.retry(&id)
}
#[tauri::command]
pub fn build_batch_opts(
    id: String,
    centers: Vec<String>,
    grade: String,
    mode: String,
    motion: String,
    rt: tauri::State<'_, Products>,
) -> Result<(), String> {
    rt.build_opts(&id, centers, grade, mode, motion)
}
#[tauri::command]
pub fn cancel_product(id: String, rt: tauri::State<'_, Products>) -> Result<(), String> {
    rt.cancel(&id)
}
#[tauri::command]
pub fn open_product_folder(id: String, rt: tauri::State<'_, Products>) -> Result<(), String> {
    crate::open_folder(&rt.directory(&id)?)
}
#[tauri::command]
pub fn dismiss_products(ids: Option<Vec<String>>, rt: tauri::State<'_, Products>) -> Result<(), String> {
    rt.dismiss(ids)
}
#[tauri::command]
pub fn set_product_date(id: String, date: String, rt: tauri::State<'_, Products>) -> Result<(), String> {
    rt.set_date(&id, date)
}
#[tauri::command]
pub fn product_station_catalog(rt: tauri::State<'_, Products>) -> Result<Value, String> {
    rt.station_catalog()
}
#[tauri::command]
pub async fn refresh_product_stations(rt: tauri::State<'_, Products>) -> Result<Value, String> {
    let p = rt.inner().clone();
    let cache = options::display_path(&p.root.join("cache/products"));
    tauri::async_runtime::spawn_blocking(move || p.run_helper(&["--refresh-stations", &cache], 35))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn probe_product_mirrors(rt: tauri::State<'_, Products>) -> Result<Value, String> {
    let p = rt.inner().clone();
    tauri::async_runtime::spawn_blocking(move || p.run_helper(&["--probe"], 15))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub fn create_post_document(
    text: String,
    paths: tauri::State<'_, crate::paths::RuntimePaths>,
) -> Result<options::OptDocument, String> {
    if text.len() > 1_048_576 || !options::parse(&text).contains_key("GNSS_PMode") {
        return Err("配置无效或大于 1 MiB".into());
    }
    let dir = Path::new(&paths.root).join("config/post-drafts");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("manual-{}.opt", uuid::Uuid::new_v4()));
    fs::write(&path, &text).map_err(|e| e.to_string())?;
    Ok(options::OptDocument {
        source_path: options::display_path(&path),
        name: path.file_name().unwrap().to_string_lossy().into(),
        text,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn request(obs: &Path) -> Request {
        Request {
            job_kind: "prepare".into(),
            observation: options::display_path(obs),
            observation_date: String::new(),
            start_date: String::new(),
            end_date: String::new(),
            centers: vec!["WHU".into()],
            grade: "final".into(),
            mode: "ar".into(),
            motion: "static".into(),
            product_types: vec![],
            stations: vec![],
            obs_rate: "30s".into(),
            prepare_post: false,
            output_root: String::new(),
            download_antenna: true,
            antenna_path: String::new(),
            local_root: String::new(),
            switch_source: true,
            offline: true,
            workers: 4,
            timeout: 10,
            attempts: 2,
        }
    }

    #[test]
    fn rejects_unsupported_profiles_and_validates_batch_modes() {
        let root = std::env::temp_dir().join(format!("products-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let obs = root.join("obs.24o");
        fs::write(&obs, "test").unwrap();
        let mut r = request(&obs);
        assert!(r.validate().is_ok());
        r.grade = "rts".into();
        r.centers.push("COD".into());
        assert!(r.validate().is_err());

        // Batch products validation
        let mut bp = request(&obs);
        bp.job_kind = "batch_products".into();
        bp.start_date = "2026-11-25".into();
        bp.end_date = "2026-11-26".into();
        bp.centers = vec!["WHU".into(), "IGS".into()];
        bp.grade = "rapid".into();
        bp.product_types = vec!["sp3".into(), "clk".into(), "bia".into(), "nav".into()];
        assert!(bp.validate().is_ok());
        bp.end_date = "2026-11-20".into();
        assert!(bp.validate().is_err());

        // Batch observations validation
        let mut bo = request(&obs);
        bo.job_kind = "batch_observations".into();
        bo.start_date = "2026-11-25".into();
        bo.end_date = "2026-11-26".into();
        bo.stations = vec!["WUH200CHN".into(), "JFNG00CHN".into()];
        assert!(bo.validate().is_ok());
        bo.stations.clear();
        assert!(bo.validate().is_err());

        fs::remove_file(obs).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn restoration_marks_interrupted_and_accepts_legacy_job_json() {
        let root = std::env::temp_dir().join(format!("products-recovery-{}", uuid::Uuid::new_v4()));
        let id = uuid::Uuid::new_v4().to_string();
        let dir = root.join("downloads").join(&id);
        fs::create_dir_all(&dir).unwrap();
        let obs = dir.join("keep.24o");
        fs::write(&obs, "input unchanged").unwrap();
        // Simulate legacy job.json with dcbPath field and without jobKind
        let legacy = json!({
            "id": id,
            "name": "recover",
            "status": "running",
            "createdAt": "2026-10-17",
            "directory": "C:/untrusted",
            "request": {
                "observation": options::display_path(&obs),
                "dcbPath": "C:/old.bia",
                "centers": ["WHU"],
                "grade": "rapid",
                "mode": "ar",
                "motion": "static",
                "downloadAntenna": true,
                "antennaPath": "",
                "localRoot": "",
                "switchSource": true,
                "offline": true,
                "workers": 4,
                "timeout": 10,
                "attempts": 2
            }
        });
        fs::write(dir.join("job.json"), serde_json::to_vec(&legacy).unwrap()).unwrap();
        let rt = Products::new(root.clone(), root.clone(), root.clone());
        let snap = rt.snapshot();
        assert_eq!(snap[0]["job"]["status"], "interrupted");
        assert_eq!(snap[0]["job"]["request"]["jobKind"], "prepare");
        assert_eq!(rt.directory(&id).unwrap(), dir);
        assert_eq!(fs::read_to_string(obs).unwrap(), "input unchanged");
    }

    #[test]
    fn terminal_queue_removal_survives_restart_without_deleting_outputs() {
        let root = std::env::temp_dir().join(format!("products-dismiss-{}", uuid::Uuid::new_v4()));
        let id = uuid::Uuid::new_v4().to_string();
        let dir = root.join("downloads").join(&id);
        fs::create_dir_all(&dir).unwrap();
        let obs = dir.join("keep.24o");
        fs::write(&obs, "input").unwrap();
        let job = ProductJob {
            id: id.clone(),
            name: "remove".into(),
            status: "incomplete".into(),
            created_at: "2026-10-18".into(),
            request: request(&obs),
            directory: options::display_path(&dir),
            error: None,
        };
        persist(&job);
        let rt = Products::new(root.clone(), root.clone(), root.clone());
        rt.dismiss(None).unwrap();
        assert_eq!(rt.snapshot(), json!([]));
        assert_eq!(Products::new(root.clone(), root.clone(), root).snapshot(), json!([]));
        assert!(obs.is_file());
    }

    #[test]
    fn failed_job_still_delivers_existing_completed_opt_but_never_a_stale_path() {
        let root = std::env::temp_dir().join(format!("products-partial-{}", uuid::Uuid::new_v4()));
        let id = uuid::Uuid::new_v4().to_string();
        let dir = root.join("downloads").join(&id);
        fs::create_dir_all(dir.join("work")).unwrap();
        let obs = dir.join("obs.24o");
        fs::write(&obs, "input").unwrap();
        let opt = dir.join("work/valid.opt");
        fs::write(&opt, "GNSS_PMode=2;").unwrap();
        let job = ProductJob {
            id,
            name: "partial".into(),
            status: "failed".into(),
            created_at: "2026-10-18".into(),
            request: request(&obs),
            directory: options::display_path(&dir),
            error: Some("other product failed".into()),
        };
        persist(&job);
        fs::write(
            dir.join("work/manifest.json"),
            serde_json::to_vec(&json!({
                "ready": false,
                "results": [
                    { "id": "usable", "status": "ready", "opt": options::display_path(&opt) },
                    { "id": "stale", "status": "ready", "opt": options::display_path(&dir.join("missing.opt")) }
                ]
            }))
            .unwrap(),
        )
        .unwrap();
        let rt = Products::new(root.clone(), root.clone(), root);
        let s = rt.snapshot();
        assert_eq!(s[0]["manifest"]["results"][0]["status"], "ready");
        assert_eq!(s[0]["manifest"]["results"][1]["status"], "failed");
        assert!(s[0]["manifest"]["results"][1]["opt"].is_null());
        assert!(opt.is_file());
    }

    #[test]
    fn queued_cancellation_does_not_delete_partial_data() {
        let root = std::env::temp_dir().join(format!("products-cancel-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let obs = root.join("obs.24o");
        fs::write(&obs, "input").unwrap();
        let exe = root.join("python.exe");
        fs::write(&exe, "").unwrap();
        fs::write(root.join("findyou_products.py"), "").unwrap();
        let rt = Products::new(root.clone(), root.clone(), exe);
        *rt.slots.lock().unwrap() = rt.max_concurrent;
        let id = rt.start(request(&obs)).unwrap();
        let dir = rt.directory(&id).unwrap();
        fs::write(dir.join("partial.part"), "retain").unwrap();
        rt.cancel(&id).unwrap();
        for _ in 0..30 {
            if rt.snapshot()[0]["job"]["status"] == "cancelled" {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(rt.snapshot()[0]["job"]["status"], "cancelled");
        assert!(dir.join("partial.part").is_file());
        assert_eq!(fs::read_to_string(obs).unwrap(), "input");
    }
}
