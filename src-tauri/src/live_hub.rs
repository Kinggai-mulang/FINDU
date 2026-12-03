use crate::{
    engine_daemon::EngineDaemon,
    realtime::{DeltaRequest, LiveDelta, LiveRequest, LiveSnapshot, RealtimeRuntime},
    results::RealResult,
};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
#[derive(Clone)]
pub struct LiveHub {
    sessions: Arc<Mutex<BTreeMap<String, RealtimeRuntime>>>,
    latest: Arc<Mutex<Option<String>>>,
    engine: PathBuf,
    root: PathBuf,
    daemon: Arc<EngineDaemon>,
    library: Option<Arc<crate::library::Library>>,
}
pub fn active(state: &str) -> bool {
    matches!(state, "starting" | "running" | "paused" | "stopping")
}
impl LiveHub {
    pub fn new(engine: PathBuf, root: PathBuf) -> Self {
        let daemon = Arc::new(EngineDaemon::new(engine.clone(), root.clone()));
        Self {
            sessions: Arc::new(Mutex::new(BTreeMap::new())),
            latest: Arc::new(Mutex::new(None)),
            engine,
            root,
            daemon,
            library: None,
        }
    }
    pub fn with_daemon(mut self, daemon: Arc<EngineDaemon>) -> Self {
        self.daemon = daemon;
        self
    }
    pub fn with_library(mut self, library: Arc<crate::library::Library>) -> Self {
        self.library = Some(library);
        self
    }
    pub fn start(&self, request: LiveRequest, key: Option<String>) -> Result<String, String> {
        let key = key.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        if key.len() > 80 || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return Err("会话标识无效".into());
        }
        let mut sessions = self.sessions.lock().unwrap();
        crate::native::capacity::live_admission(
            sessions.iter().filter(|(k, r)| !k.starts_with("hub-") && active(&r.summary().state)).count(),
            sessions.keys().filter(|k| !k.starts_with("hub-")).count(),
            !sessions.contains_key(&key),
        )?;
        let runtime = sessions.get(&key).cloned().unwrap_or_else(|| {
            RealtimeRuntime::new(self.engine.clone(), self.root.clone())
                .with_daemon(self.daemon.clone())
                .with_library(self.library.clone())
        });
        runtime.set_key(&key);
        runtime.start(request)?;
        runtime.set_key(&key);
        sessions.insert(key.clone(), runtime);
        *self.latest.lock().unwrap() = Some(key.clone());
        Ok(key)
    }
    pub fn engine_dir(&self) -> PathBuf {
        self.engine.clone()
    }
    pub fn root_dir(&self) -> PathBuf {
        self.root.clone()
    }
    pub fn upsert_cluster_watcher(&self, key: String, runtime: RealtimeRuntime, select: bool) {
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(prev) = sessions.insert(key.clone(), runtime) {
            prev.stop_watcher_only();
        }
        if select {
            *self.latest.lock().unwrap() = Some(key);
        }
    }
    pub fn prune_cluster_watchers(&self, keep_keys: &HashSet<String>) {
        let mut sessions = self.sessions.lock().unwrap();
        let stale: Vec<String> =
            sessions.keys().filter(|k| k.starts_with("hub-") && !keep_keys.contains(*k)).cloned().collect();
        for key in stale {
            if let Some(rt) = sessions.remove(&key) {
                rt.stop_watcher_only();
            }
        }
        let mut latest = self.latest.lock().unwrap();
        if latest.as_ref().is_some_and(|k| !sessions.contains_key(k)) {
            *latest = sessions.keys().next_back().cloned();
        }
    }
    pub(crate) fn runtime(&self, key: Option<&str>) -> Result<RealtimeRuntime, String> {
        let selected = key
            .map(str::to_string)
            .or_else(|| self.latest.lock().unwrap().clone())
            .ok_or("尚未创建实时会话")?;
        self.sessions.lock().unwrap().get(&selected).cloned().ok_or("会话不存在或已移除".into())
    }
    pub fn snapshot(&self, key: Option<&str>) -> Result<LiveSnapshot, String> {
        if key.is_none() && self.latest.lock().unwrap().is_none() {
            return Ok(LiveSnapshot { state: "idle".into(), ..Default::default() });
        }
        Ok(self.runtime(key)?.snapshot())
    }
    pub fn overview(&self) -> Vec<LiveSnapshot> {
        self.sessions.lock().unwrap().values().map(RealtimeRuntime::summary).collect()
    }
    /// Incremental buffers for the detail view and live comparisons; removed sessions are omitted.
    pub fn deltas(&self, requests: &[DeltaRequest]) -> Result<Vec<LiveDelta>, String> {
        let limit = crate::native::capacity::LIMITS.comparison_results + 1;
        if requests.len() > limit {
            return Err(format!("一次最多读取 {limit} 路实时缓冲"));
        }
        let focus_ids: HashSet<String> = requests
            .iter()
            .map(|r| r.session_id.strip_prefix("hub-").unwrap_or(&r.session_id).to_string())
            .collect();
        self.daemon.set_delta_focus(&focus_ids);
        let sessions = self.sessions.lock().unwrap();
        Ok(requests
            .iter()
            .filter_map(|r| sessions.get(&r.session_id).map(|rt| rt.delta(r.cursor.as_ref(), r.with_logs)))
            .collect())
    }
    pub fn stop(&self, key: Option<&str>) -> Result<(), String> {
        self.runtime(key)?.stop();
        Ok(())
    }
    pub fn pause(&self, key: Option<&str>) -> Result<(), String> {
        self.runtime(key)?.pause()
    }
    pub fn resume(&self, key: Option<&str>) -> Result<(), String> {
        self.runtime(key)?.resume()
    }
    pub fn reset(&self, key: Option<&str>) -> Result<(), String> {
        self.runtime(key)?.reset()
    }
    pub fn stop_all(&self) {
        for rt in self.sessions.lock().unwrap().values() {
            rt.stop();
        }
    }
    pub fn stop_all_independent(&self) {
        for (key, rt) in self.sessions.lock().unwrap().iter() {
            if !key.starts_with("hub-") {
                rt.stop();
            }
        }
    }
    pub fn remove(&self, key: &str) -> Result<(), String> {
        let mut sessions = self.sessions.lock().unwrap();
        if sessions.get(key).is_some_and(|s| active(&s.summary().state)) {
            return Err("请先停止此会话，再移除记录".into());
        }
        sessions.remove(key);
        if !key.starts_with("hub-") {
            let _ = self.daemon.remove_app(key);
        }
        let mut latest = self.latest.lock().unwrap();
        if latest.as_deref() == Some(key) {
            *latest = sessions.keys().next_back().cloned();
        }
        Ok(())
    }
    pub fn directory(&self, key: Option<&str>) -> Result<PathBuf, String> {
        Ok(Path::new(&self.runtime(key)?.summary().output_dir).to_path_buf())
    }
    pub fn results(&self, keys: &[String]) -> Result<Vec<RealResult>, String> {
        if keys.len() > crate::native::capacity::LIMITS.comparison_results {
            return Err(format!(
                "实时对比一次最多选择 {} 路",
                crate::native::capacity::LIMITS.comparison_results
            ));
        }
        let mut results = Vec::new();
        for key in keys {
            let snapshot = self.runtime(Some(key))?.snapshot();
            if snapshot.solution_mode != "RECORD" {
                results.push(comparison_snapshot(snapshot));
            }
        }
        Ok(results)
    }
}
fn comparison_snapshot(s: LiveSnapshot) -> RealResult {
    let times: HashSet<String> =
        s.history.iter().filter_map(|m| m["time"].as_str().map(str::to_string)).collect();
    let epochs: Vec<_> = s.epochs.into_iter().filter(|e| times.contains(&e.time)).collect();
    let origin = s.reference_xyz;
    RealResult {
        id: format!("live-{}", s.session_key),
        name: s.label,
        station: s.station,
        source: "ipspos".into(),
        reference_xyz: origin,
        reference_kind: "first-valid".into(),
        total_rows: s.history.len(),
        rejected_rows: s.history.len().saturating_sub(epochs.len()),
        epochs,
        quality_counts: HashMap::new(),
        output_dir: s.output_dir,
        log_path: s.log_path.unwrap_or_default(),
        engine_commit: s.engine_commit,
        diagnostics: crate::table::Table::from_rows(&s.history),
        analysis_config: s.analysis_config,
        duplicate_rows: 0,
        is_live_cache: true,
        product_history: s.product_history,
        run_id: s.id,
        solution_mode: s.solution_mode,
        log_version: s.log_version,
        engine_build_id: s.engine_build_id,
        ntrip_log_path: s.ntrip_log_path,
        product_log_path: s.product_log_path,
        client_status: s.heartbeat,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn idle_and_invalid_selection_do_not_target_another_session() {
        let hub = LiveHub::new(PathBuf::new(), PathBuf::new());
        assert_eq!(hub.snapshot(None).unwrap().state, "idle");
        assert!(hub.snapshot(Some("missing")).is_err());
        assert!(hub.stop(Some("missing")).is_err());
        assert!(hub.results(&vec![String::new(); 7]).is_err());
        hub.stop_all();
        assert!(hub.overview().is_empty());
    }
    #[test]
    fn stop_all_independent_leaves_hub_watchers_untouched() {
        let hub = LiveHub::new(PathBuf::new(), PathBuf::new());
        let ind = RealtimeRuntime::new(PathBuf::new(), PathBuf::new());
        ind.set_key("plan-1");
        let cluster = RealtimeRuntime::new(PathBuf::new(), PathBuf::new());
        cluster.set_key("hub-inst-1");
        {
            let mut sessions = hub.sessions.lock().unwrap();
            sessions.insert("plan-1".into(), ind);
            sessions.insert("hub-inst-1".into(), cluster);
        }
        hub.stop_all_independent();
        assert_eq!(hub.sessions.lock().unwrap().len(), 2);
    }
}

#[cfg(test)]
mod comparison_tests {
    use super::*;
    #[test]
    fn pending_solution_still_carries_its_own_diagnostics_and_products() {
        let s = LiveSnapshot {
            session_key: "pending".into(),
            id: "run-pending".into(),
            history: vec![serde_json::json!({"time":"2026-10-18T08:20:03Z","Obs":31,"OC":0})],
            product_history: vec![serde_json::json!({"time":"2026-10-18T08:20:03Z","orbit":12,"orbitAge":5})],
            ..Default::default()
        };
        let result = comparison_snapshot(s);
        assert_eq!(result.id, "live-pending");
        assert!(result.epochs.is_empty());
        assert!(result.reference_xyz.is_none());
        assert_eq!(result.diagnostics.get(0, "Obs").as_f64(), Some(31.));
        assert_eq!(result.product_history[0]["orbit"], 12);
        let json = serde_json::to_value(result).unwrap();
        assert!(json.get("referenceXyz").is_none());
    }
}

#[cfg(test)]
mod capacity_tests {
    use super::*;
    #[test]
    fn compares_six_distinct_sessions_and_rejects_seven() {
        let hub = LiveHub::new(PathBuf::new(), PathBuf::new());
        let keys: Vec<String> = (0..6).map(|i| format!("session-{i}")).collect();
        for key in &keys {
            let rt = RealtimeRuntime::new(PathBuf::new(), PathBuf::new());
            rt.set_key(key);
            hub.sessions.lock().unwrap().insert(key.clone(), rt);
        }
        let results = hub.results(&keys).unwrap();
        assert_eq!(results.len(), 6);
        assert_eq!(results.iter().map(|r| r.id.clone()).collect::<HashSet<_>>().len(), 6);
        let mut seven = keys;
        seven.push("seventh".into());
        assert!(hub.results(&seven).err().unwrap().contains("6"));
    }
}
