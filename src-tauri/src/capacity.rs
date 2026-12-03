use serde::Deserialize;
use std::sync::LazyLock;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capacity {
    pub realtime_runs: usize,
    pub realtime_records: usize,
    pub comparison_results: usize,
    pub postprocess_runs: usize,
    pub hub_groups: usize,
    pub hub_group_instances: usize,
    pub hub_total_instances: usize,
}
pub static LIMITS: LazyLock<Capacity> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../contracts/capacity.json"))
        .expect("valid bundled capacity settings")
});
pub fn live_admission(running: usize, retained: usize, is_new: bool) -> Result<(), String> {
    if running >= LIMITS.realtime_runs {
        return Err(format!("最多同时运行 {} 路，请先停止其它会话", LIMITS.realtime_runs));
    }
    if is_new && retained >= LIMITS.realtime_records {
        return Err(format!("最多保留 {} 路记录，请先移除已结束会话", LIMITS.realtime_records));
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn live_boundaries_enforce_configured_engine_limits() {
        let max = LIMITS.realtime_runs;
        let rec = LIMITS.realtime_records;
        assert_eq!(max, 512);
        assert!(live_admission(max - 1, rec - 1, true).is_ok());
        assert!(live_admission(max, rec, true).unwrap_err().contains(&max.to_string()));
        assert!(live_admission(0, rec, false).is_ok());
        assert!(live_admission(0, rec, true).is_err());
    }
}
