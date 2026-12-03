//! Incremental, bounded readers for files still being appended by IPSClient.
use crate::results::{enu, quality_name, RealEpoch};
use serde_json::Value;
use std::{
    fs,
    io::{Read, Seek, SeekFrom},
    path::Path,
};

#[derive(Default)]
pub struct LineTail {
    offset: u64,
    pending: Vec<u8>,
    prefix: Vec<u8>,
    anchor: Vec<u8>,
}
impl LineTail {
    pub fn read(&mut self, path: &Path) -> Result<(bool, Vec<String>), String> {
        let mut f = fs::File::open(path).map_err(|e| e.to_string())?;
        let len = f.metadata().map_err(|e| e.to_string())?.len();
        let mut prefix = vec![0; len.min(64) as usize];
        f.read_exact(&mut prefix).map_err(|e| e.to_string())?;
        let mut replaced = false;
        if self.offset >= self.anchor.len() as u64 && len >= self.offset && !self.anchor.is_empty() {
            f.seek(SeekFrom::Start(self.offset - self.anchor.len() as u64)).map_err(|e| e.to_string())?;
            let mut anchor = vec![0; self.anchor.len()];
            f.read_exact(&mut anchor).map_err(|e| e.to_string())?;
            replaced = anchor != self.anchor;
        }
        let reset =
            len < self.offset || (!self.prefix.is_empty() && !prefix.starts_with(&self.prefix)) || replaced;
        if reset {
            *self = Self::default();
        }
        self.prefix = prefix;
        f.seek(SeekFrom::Start(self.offset)).map_err(|e| e.to_string())?;
        let mut bytes = vec![];
        Read::by_ref(&mut f).take(1_048_576).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        self.offset += bytes.len() as u64;
        let anchor_len = self.offset.min(64) as usize;
        f.seek(SeekFrom::Start(self.offset - anchor_len as u64)).map_err(|e| e.to_string())?;
        self.anchor = vec![0; anchor_len];
        f.read_exact(&mut self.anchor).map_err(|e| e.to_string())?;
        self.pending.extend(bytes);
        let end = self.pending.iter().rposition(|b| *b == b'\n').map(|i| i + 1).unwrap_or(0);
        let lines = String::from_utf8_lossy(&self.pending[..end]).lines().map(String::from).collect();
        self.pending.drain(..end);
        if self.pending.len() > 65536 {
            self.pending.clear();
            return Err("实时文件单行超过 64 KiB".into());
        }
        Ok((reset, lines))
    }

    /// Seeds the tail at a known byte offset in an existing log file while returning its `#` header lines.
    pub fn seed_at(&mut self, path: &Path, offset: u64) -> Result<Vec<String>, String> {
        let mut f = fs::File::open(path).map_err(|e| e.to_string())?;
        let len = f.metadata().map_err(|e| e.to_string())?.len();
        if offset == 0 || len < offset {
            return Ok(Vec::new());
        }
        let mut prefix = vec![0; len.min(64) as usize];
        f.read_exact(&mut prefix).map_err(|e| e.to_string())?;
        let head_len = offset.min(65536) as usize;
        f.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
        let mut head_bytes = vec![0; head_len];
        f.read_exact(&mut head_bytes).map_err(|e| e.to_string())?;
        let mut headers = Vec::new();
        for line in String::from_utf8_lossy(&head_bytes).lines() {
            if !line.starts_with('#') {
                break;
            }
            headers.push(line.to_string());
        }
        let anchor_len = offset.min(64) as usize;
        f.seek(SeekFrom::Start(offset - anchor_len as u64)).map_err(|e| e.to_string())?;
        let mut anchor = vec![0; anchor_len];
        f.read_exact(&mut anchor).map_err(|e| e.to_string())?;
        self.offset = offset;
        self.prefix = prefix;
        self.anchor = anchor;
        self.pending.clear();
        Ok(headers)
    }

    /// Seeds the tail near the end of an existing log file (at `max(min_offset, len - max_tail_bytes)`),
    /// aligning to the next line boundary when skipping past `min_offset`, and returns the leading `#` header lines.
    pub fn seed_tail(
        &mut self,
        path: &Path,
        min_offset: u64,
        max_tail_bytes: u64,
    ) -> Result<Vec<String>, String> {
        let mut f = fs::File::open(path).map_err(|e| e.to_string())?;
        let len = f.metadata().map_err(|e| e.to_string())?.len();
        let floor = min_offset.min(len);
        let tail_start = len.saturating_sub(max_tail_bytes);
        let raw_start = floor.max(tail_start);
        if raw_start == 0 {
            return Ok(Vec::new());
        }
        let mut prefix = vec![0; len.min(64) as usize];
        f.read_exact(&mut prefix).map_err(|e| e.to_string())?;
        let head_len = len.min(65536) as usize;
        f.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
        let mut head_bytes = vec![0; head_len];
        f.read_exact(&mut head_bytes).map_err(|e| e.to_string())?;
        let mut headers = Vec::new();
        for line in String::from_utf8_lossy(&head_bytes).lines() {
            if !line.starts_with('#') {
                break;
            }
            headers.push(line.to_string());
        }
        let start = if raw_start > floor {
            f.seek(SeekFrom::Start(raw_start)).map_err(|e| e.to_string())?;
            let probe_len = 4096.min((len - raw_start) as usize);
            let mut probe = vec![0; probe_len];
            if f.read_exact(&mut probe).is_ok() {
                probe.iter().position(|b| *b == b'\n').map(|i| raw_start + i as u64 + 1).unwrap_or(raw_start)
            } else {
                raw_start
            }
        } else {
            raw_start
        };
        let anchor_len = start.min(64) as usize;
        f.seek(SeekFrom::Start(start - anchor_len as u64)).map_err(|e| e.to_string())?;
        let mut anchor = vec![0; anchor_len];
        f.read_exact(&mut anchor).map_err(|e| e.to_string())?;
        self.offset = start;
        self.prefix = prefix;
        self.anchor = anchor;
        self.pending.clear();
        Ok(headers)
    }

    /// Position the tail near the end of an existing rolling text log on initial attach.
    pub fn seek_tail(&mut self, path: &Path, max_tail_bytes: u64) {
        let Ok(mut f) = fs::File::open(path) else { return };
        let Ok(meta) = f.metadata() else { return };
        let len = meta.len();
        if len <= max_tail_bytes {
            return;
        }
        let mut prefix = vec![0; len.min(64) as usize];
        if f.read_exact(&mut prefix).is_err() {
            return;
        }
        let raw_start = len - max_tail_bytes;
        if f.seek(SeekFrom::Start(raw_start)).is_err() {
            return;
        }
        let mut probe = vec![0; 512.min((len - raw_start) as usize)];
        let start = if f.read_exact(&mut probe).is_ok() {
            probe.iter().position(|b| *b == b'\n').map(|i| raw_start + i as u64 + 1).unwrap_or(raw_start)
        } else {
            raw_start
        };
        let anchor_len = start.min(64) as usize;
        if f.seek(SeekFrom::Start(start - anchor_len as u64)).is_err() {
            return;
        }
        let mut anchor = vec![0; anchor_len];
        if f.read_exact(&mut anchor).is_err() {
            return;
        }
        self.offset = start;
        self.prefix = prefix;
        self.anchor = anchor;
        self.pending.clear();
    }
}

#[derive(Default)]
pub struct LiveLog {
    pub header: crate::gnss_log::Header,
    pub origin: Option<[f64; 3]>,
    last_gps: Option<f64>,
}
impl LiveLog {
    pub fn line(&mut self, line: &str) -> Result<Option<(Option<RealEpoch>, Value)>, String> {
        if line.starts_with('#') {
            self.header.line(line)?;
            return Ok(None);
        }
        if line.trim().is_empty() {
            return Ok(None);
        }
        let fields = self.header.fields(line)?;
        let n = |key: &str| fields.get(key).and_then(|v| crate::gnss_log::number(key, v));
        let mut value = crate::results::diagnostic(&fields)?;
        value["solutionMode"] = serde_json::json!(self.header.mode);
        value["logVersion"] = serde_json::json!(self.header.version);
        let utc = value["time"].as_str().ok_or("实时 UTC 无效")?.to_string();
        let q = fields["Q"].parse::<u8>().map_err(|_| "实时 Q 无效")?;
        let mut epoch = None;
        if let (Some(x), Some(y), Some(z)) = (n("X"), n("Y"), n("Z")) {
            let xyz = [x, y, z];
            if matches!(q, 1 | 2 | 4 | 5 | 6 | 7 | 8) && xyz.iter().map(|n| n * n).sum::<f64>().sqrt() > 1e6 {
                let week = n("Week").ok_or("缺少 Week")?;
                let tow = n("TOW").ok_or("缺少 TOW")?;
                let gps = week * 604800. + tow;
                if self.last_gps.is_some_and(|t| gps < t) {
                    return Err("实时日志历元倒退，请分开不同会话".into());
                }
                if self.last_gps.is_none_or(|t| gps > t) {
                    self.last_gps = Some(gps);
                    let origin = *self.origin.get_or_insert(xyz);
                    let [e, north, u] = enu(xyz, origin);
                    epoch = Some(RealEpoch {
                        time: utc,
                        e,
                        n: north,
                        u,
                        x,
                        y,
                        z,
                        satellites: n("FloUse").or_else(|| n("SppS")).unwrap_or(0.) as i32,
                        solution: quality_name(q).into(),
                        raw_quality: q,
                        gps_week: week as u32,
                        tow,
                    });
                }
            }
        }
        Ok(Some((epoch, value)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn append_partial_truncate_and_replacement() {
        let p = std::env::temp_dir().join(format!("tail-{}", uuid::Uuid::new_v4()));
        let mut t = LineTail::default();
        fs::write(&p, "first\npar").unwrap();
        assert_eq!(t.read(&p).unwrap().1, vec!["first"]);
        fs::write(&p, "first\npartial\n").unwrap();
        assert_eq!(t.read(&p).unwrap().1, vec!["partial"]);
        assert!(t.read(&p).unwrap().1.is_empty());
        fs::write(&p, "new\n").unwrap();
        let (reset, lines) = t.read(&p).unwrap();
        assert!(reset);
        assert_eq!(lines, vec!["new"]);
        fs::remove_file(p).unwrap();
    }
    #[test]
    fn seed_at_skips_prior_epochs_and_preserves_headers() {
        let p = std::env::temp_dir().join(format!("tail-seed-{}", uuid::Uuid::new_v4()));
        let prior = "# Program: IPSPOS Log=4\n#Week TOW UTC X Y Z Q\n# END OF HEADER\n2438 1 20261201000001.00 6378137 0 0 4\n";
        fs::write(&p, prior).unwrap();
        let mut t = LineTail::default();
        let headers = t.seed_at(&p, prior.len() as u64).unwrap();
        assert_eq!(headers.len(), 3);
        assert!(t.read(&p).unwrap().1.is_empty());
        let next = format!("{prior}2438 2 20261201000002.00 6378137 0 0 4\n");
        fs::write(&p, next).unwrap();
        let (reset, lines) = t.read(&p).unwrap();
        assert!(!reset);
        assert_eq!(lines, vec!["2438 2 20261201000002.00 6378137 0 0 4"]);
        fs::remove_file(p).unwrap();
    }
    #[test]
    fn seed_tail_jumps_near_eof_preserving_headers_and_floor() {
        let p = std::env::temp_dir().join(format!("tail-seed-tail-{}", uuid::Uuid::new_v4()));
        let mut content = String::from("# Program: IPSPOS Log=5\n#Week TOW UTC X Y Z Q\n# END OF HEADER\n");
        for i in 1..=200 {
            content.push_str(&format!("2438 {i} 2026120100{:02}{:02}.00 6378137 0 0 7\n", i / 60, i % 60));
        }
        fs::write(&p, &content).unwrap();

        // Jump to last 300 bytes -> skips early lines, lands on clean line boundary, keeps latest lines and headers.
        let mut t = LineTail::default();
        let headers = t.seed_tail(&p, 0, 300).unwrap();
        assert_eq!(headers.len(), 3);
        let (reset, lines) = t.read(&p).unwrap();
        assert!(!reset);
        assert!(!lines.is_empty() && lines.len() < 20);
        assert!(lines.last().unwrap().starts_with("2438 200 "));
        assert!(lines.first().unwrap().starts_with("2438 "));

        // Respect min_offset floor when min_offset is closer to EOF than max_tail_bytes.
        let last_line = "2438 200 20261201000320.00 6378137 0 0 7\n";
        let floor = (content.len() - last_line.len()) as u64;
        let mut t2 = LineTail::default();
        let headers2 = t2.seed_tail(&p, floor, 10_000).unwrap();
        assert_eq!(headers2.len(), 3);
        let (reset2, lines2) = t2.read(&p).unwrap();
        assert!(!reset2);
        assert_eq!(lines2.len(), 1);
        assert!(lines2[0].starts_with("2438 200 "));

        fs::remove_file(p).unwrap();
    }
    #[test]
    fn log5_live_rows_keep_protocol_and_missing_atmosphere_fields() {
        let mut p = LiveLog::default();
        p.line("# Program: IPSPOS Log=5").unwrap();
        p.line("# Mode : PPP").unwrap();
        p.line("#Week TOW UTC X Y Z Q NIon NTrp PAge").unwrap();
        p.line("# END OF HEADER").unwrap();
        let (_, metrics) = p.line("2438 1 20261001000000.00 6378137 0 0 5 2 0 -1.000").unwrap().unwrap();
        assert_eq!(metrics["logVersion"], 5);
        assert_eq!(metrics["NIon"], 2.0);
        assert_eq!(metrics["NTrp"], 0.0);
        assert!(metrics["PAge"].is_null());
    }
    #[test]
    fn metrics_preserve_unknown_and_origin_is_stable() {
        let mut p = LiveLog::default();
        p.line("# Program: IPSPOS Log=5").unwrap();
        p.line("# Mode : PPP").unwrap();
        p.line("#Week TOW UTC X Y Z Q FloUse Ratio Obs").unwrap();
        p.line("# END OF HEADER").unwrap();
        let (_, m) = p.line("2438 1 20261001000000.00 0 0 0 0 -99999999 -99999999 12").unwrap().unwrap();
        assert!(m["Ratio"].is_null());
        assert_eq!(m["Obs"], 12.);
        p.line("2438 2 20261001000001.00 6378137 0 0 7 10 4 12").unwrap();
        let (e, _) = p.line("2438 3 20261001000002.00 6378138 2 3 8 11 5 13").unwrap().unwrap();
        let e = e.unwrap();
        assert_eq!([e.e, e.n, e.u], [2., 3., 1.]);
        assert_eq!(e.solution, "HOLD");
    }
    #[test]
    fn a_missing_coordinate_cannot_be_replaced_with_zero() {
        let mut p = LiveLog::default();
        p.line("# Program: IPSPOS Log=5").unwrap();
        p.line("# Mode : RTK").unwrap();
        p.line("#Week TOW UTC X Y Z Q VX").unwrap();
        p.line("# END OF HEADER").unwrap();
        let (e, m) = p.line("2438 1 20261001000000.00 6378137 -99999999.999 0 5 -999.999").unwrap().unwrap();
        assert!(e.is_none());
        assert!(m["Y"].is_null());
        assert!(m["VX"].is_null());
    }
}
