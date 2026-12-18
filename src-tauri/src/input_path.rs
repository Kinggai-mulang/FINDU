use serde::Serialize;
use std::{collections::BTreeMap, fs, io::Read, path::Path};

/// Validate a drop without loading a potentially multi-gigabyte GNSS recording.
pub fn validate(path: &str, role: &str) -> Result<String, String> {
    if path.contains([';', '\r', '\n']) {
        return Err("路径不能包含 OPT 分隔符或换行".into());
    }
    let path = fs::canonicalize(path).map_err(|_| "路径不存在或无法访问")?;
    if role == "directory" {
        if !path.is_dir() {
            return Err("请拖入文件夹，而不是文件".into());
        }
    } else {
        if !path.is_file() {
            return Err("请拖入文件，而不是文件夹".into());
        }
        let name = path.file_name().unwrap().to_string_lossy().to_lowercase();
        if name.ends_with(".opt") {
            return Err("OPT 请拖入配置区域，以载入整份配置".into());
        }
        if name.ends_with(".gz") || name.ends_with(".z") || name.ends_with(".crx") {
            return Err("请先通过数据与下载准备／解压文件，再设置此路径".into());
        }
        let mut buf = [0_u8; 4096];
        let n =
            fs::File::open(&path).map_err(|e| e.to_string())?.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("文件为空".into());
        }
        let header = String::from_utf8_lossy(&buf[..n]);
        let rinex = header.lines().next().unwrap_or("");
        let obs = rinex.contains("RINEX VERSION / TYPE")
            && (rinex.contains("OBSERVATION") || rinex.chars().nth(20) == Some('O'));
        let nav = rinex.contains("RINEX VERSION / TYPE")
            && (rinex.contains("NAVIGATION")
                || matches!(rinex.chars().nth(20), Some('N' | 'G' | 'H' | 'J' | 'L')));
        let ext = path.extension().unwrap_or_default().to_string_lossy().to_lowercase();
        let valid = match role {
            "GNSS_RoveFile" | "GNSS_BaseFile" => {
                obs || (!nav
                    && matches!(
                        ext.as_str(),
                        "rtcm" | "rtcm3" | "bin" | "raw" | "dat" | "oem" | "ubx" | "unicore"
                    ))
            }
            "GNSS_NaviFile" => {
                nav || (!obs && matches!(ext.as_str(), "rtcm" | "rtcm3" | "bin" | "raw" | "dat"))
            }
            "GNSS_SP3File" => ext == "sp3" && header.starts_with('#'),
            "GNSS_CLKFile" => {
                ext == "clk"
                    && (header.contains("RINEX VERSION / TYPE")
                        || header.lines().any(|l| l.starts_with("AS ")))
            }
            "GNSS_CLASGridFile" => matches!(ext.as_str(), "def" | "txt"),
            "GNSS_PolyFile" => matches!(ext.as_str(), "poly" | "txt"),
            "GNSS_BIAFile" => matches!(ext.as_str(), "bia" | "bsx"),
            "GNSS_ATXFile" => ext == "atx" && header.contains("ANTEX VERSION / SYST"),
            "GNSS_RefFile" => matches!(ext.as_str(), "ref" | "txt"),
            "GNSS_ProductFile" | "GNSS_BIASFile" | "GNSS_ATMOFile" | "GNSS_ShareEPHPath" => {
                !obs && !nav && !matches!(ext.as_str(), "sp3" | "clk" | "bia" | "bsx" | "atx")
            }
            _ => false,
        };
        if !valid {
            return Err(format!("文件内容或类型与此输入项不符（{role}），原路径未改变"));
        }
    }
    Ok(crate::options::display_path(&path))
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassifiedPostFiles {
    pub assigned: BTreeMap<String, String>,
    pub detected_product_source: Option<String>,
    pub detected_product_type: Option<String>,
    pub unmatched: Vec<String>,
}

fn classify_single_file(path: &Path, is_double_station: bool, out: &mut ClassifiedPostFiles) {
    let Ok(canonical) = fs::canonicalize(path) else {
        return;
    };
    if !canonical.is_file() {
        return;
    }
    let display = crate::options::display_path(&canonical);
    let name_lc = canonical.file_name().map(|s| s.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if name_lc.ends_with(".opt") || name_lc.ends_with(".log") || name_lc.ends_with(".nmea") {
        return;
    }
    if name_lc.ends_with(".gz") || name_lc.ends_with(".z") || name_lc.ends_with(".crx") {
        out.unmatched.push(display);
        return;
    }
    let mut buf = [0_u8; 4096];
    let n = fs::File::open(&canonical).and_then(|mut f| f.read(&mut buf)).unwrap_or(0);
    if n == 0 {
        return;
    }
    let header = String::from_utf8_lossy(&buf[..n]);
    let rinex = header.lines().next().unwrap_or("");
    let obs = rinex.contains("RINEX VERSION / TYPE")
        && (rinex.contains("OBSERVATION") || rinex.chars().nth(20) == Some('O'));
    let nav = rinex.contains("RINEX VERSION / TYPE")
        && (rinex.contains("NAVIGATION")
            || matches!(rinex.chars().nth(20), Some('N' | 'G' | 'H' | 'J' | 'L')));
    let ext = canonical.extension().unwrap_or_default().to_string_lossy().to_ascii_lowercase();

    if ext == "sp3" && header.starts_with('#') {
        out.assigned.entry("GNSS_SP3File".into()).or_insert(display);
        out.detected_product_source.get_or_insert_with(|| "precise".into());
        return;
    }
    if ext == "clk"
        && (header.contains("RINEX VERSION / TYPE") || header.lines().any(|l| l.starts_with("AS ")))
    {
        out.assigned.entry("GNSS_CLKFile".into()).or_insert(display);
        out.detected_product_source.get_or_insert_with(|| "precise".into());
        return;
    }
    if matches!(ext.as_str(), "bia" | "bsx") {
        out.assigned.entry("GNSS_BIAFile".into()).or_insert(display);
        out.detected_product_source.get_or_insert_with(|| "precise".into());
        return;
    }
    if ext == "atx" && header.contains("ANTEX VERSION / SYST") {
        out.assigned.entry("GNSS_ATXFile".into()).or_insert(display);
        return;
    }
    if nav {
        out.assigned.entry("GNSS_NaviFile".into()).or_insert(display);
        return;
    }
    if ext == "poly" || (ext == "txt" && name_lc.contains("poly")) {
        out.assigned.entry("GNSS_PolyFile".into()).or_insert(display);
        return;
    }
    if ext == "def" || (ext == "txt" && name_lc.contains("grid")) {
        out.assigned.entry("GNSS_CLASGridFile".into()).or_insert(display);
        out.detected_product_source = Some("replay".into());
        out.detected_product_type = Some("CLAS".into());
        return;
    }
    if ext == "l6" || name_lc.contains("clas") {
        out.assigned.entry("GNSS_ProductFile".into()).or_insert(display);
        out.detected_product_source = Some("replay".into());
        out.detected_product_type = Some("CLAS".into());
        return;
    }
    if ext == "ref" {
        out.assigned.entry("GNSS_RefFile".into()).or_insert(display);
        return;
    }
    if obs {
        if is_double_station && (name_lc.contains("base") || out.assigned.contains_key("GNSS_RoveFile")) {
            out.assigned.entry("GNSS_BaseFile".into()).or_insert(display);
        } else {
            out.assigned.entry("GNSS_RoveFile".into()).or_insert(display);
        }
        return;
    }
    if matches!(ext.as_str(), "rtcm" | "rtcm3" | "bin" | "raw" | "dat" | "oem" | "ubx" | "unicore") {
        if name_lc.contains("atmo") || name_lc.contains("iono") || name_lc.contains("trop") {
            out.assigned.entry("GNSS_ATMOFile".into()).or_insert(display);
            out.detected_product_source = Some("replay".into());
            return;
        }
        if name_lc.contains("bias") || name_lc.contains("osb") {
            out.assigned.entry("GNSS_BIASFile".into()).or_insert(display);
            out.detected_product_source = Some("replay".into());
            return;
        }
        if name_lc.contains("eph") || name_lc.contains("brdc") || name_lc.contains("nav") {
            out.assigned.entry("GNSS_NaviFile".into()).or_insert(display);
            return;
        }
        if name_lc.contains("ssr")
            || name_lc.contains("prod")
            || name_lc.contains("b2b")
            || name_lc.contains("has")
            || name_lc.contains("madoca")
        {
            out.assigned.entry("GNSS_ProductFile".into()).or_insert(display);
            out.detected_product_source = Some("replay".into());
            if name_lc.contains("b2b") {
                out.detected_product_type = Some("B2B".into());
            } else if name_lc.contains("has") {
                out.detected_product_type = Some("HAS".into());
            } else if name_lc.contains("madoca") {
                out.detected_product_type = Some("MADOCA".into());
            } else {
                out.detected_product_type.get_or_insert_with(|| "SSR".into());
            }
            return;
        }
        if is_double_station && (name_lc.contains("base") || out.assigned.contains_key("GNSS_RoveFile")) {
            out.assigned.entry("GNSS_BaseFile".into()).or_insert(display);
        } else if !out.assigned.contains_key("GNSS_RoveFile") {
            out.assigned.entry("GNSS_RoveFile".into()).or_insert(display);
        } else {
            out.unmatched.push(display);
        }
        return;
    }
    out.unmatched.push(display);
}

#[tauri::command]
pub fn validate_input_path(path: String, role: String) -> Result<String, String> {
    validate(&path, &role)
}

#[tauri::command]
pub fn classify_post_files(paths: Vec<String>, mode: Option<String>) -> Result<ClassifiedPostFiles, String> {
    let is_double = matches!(mode.as_deref(), Some("5" | "6"));
    let mut out = ClassifiedPostFiles::default();
    let mut candidates = Vec::new();
    for raw in paths {
        let p = Path::new(raw.trim());
        if p.is_dir() {
            if let Ok(entries) = fs::read_dir(p) {
                let mut child_files: Vec<_> =
                    entries.flatten().map(|e| e.path()).filter(|c| c.is_file()).collect();
                child_files.sort();
                candidates.extend(child_files);
            }
        } else if p.is_file() {
            candidates.push(p.to_path_buf());
        }
    }
    for c in candidates {
        classify_single_file(&c, is_double, &mut out);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rinex_roles_and_wrong_drop_do_not_guess_from_rnx_extension() {
        let dir = std::env::temp_dir().join(format!("input-drop-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let obs = dir.join("obs.rnx");
        let nav = dir.join("nav.rnx");
        fs::write(&obs, "     3.04           OBSERVATION DATA    M                   RINEX VERSION / TYPE\n")
            .unwrap();
        fs::write(&nav, "     3.04           NAVIGATION DATA     M                   RINEX VERSION / TYPE\n")
            .unwrap();
        assert!(validate(obs.to_str().unwrap(), "GNSS_RoveFile").is_ok());
        assert!(validate(obs.to_str().unwrap(), "GNSS_BaseFile").is_ok());
        assert!(validate(nav.to_str().unwrap(), "GNSS_RoveFile").is_err());
        assert!(validate(nav.to_str().unwrap(), "GNSS_NaviFile").is_ok());
        assert!(validate(obs.to_str().unwrap(), "GNSS_SP3File").is_err());
        assert!(validate(dir.to_str().unwrap(), "GNSS_RoveFile").is_err());
        assert!(validate(dir.to_str().unwrap(), "directory").is_ok());

        let eph_stream = dir.join("EPH_BCEP00BKG0.rtcm3");
        let rove_stream = dir.join("ROVE_ALLOY.rtcm3");
        let prod_stream = dir.join("PROD_SSR.rtcm3");
        let bias_stream = dir.join("BIAS_OSB.rtcm3");
        fs::write(&eph_stream, [0xD3u8, 0x00, 0x04, 0x3F, 0xB0, 0x00, 0x00, 0x00, 0x00, 0x00]).unwrap();
        fs::write(&rove_stream, [0xD3u8, 0x00, 0x04, 0x43, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00]).unwrap();
        fs::write(&prod_stream, [0xD3u8, 0x00, 0x04, 0x42, 0x10, 0x00, 0x00, 0x00, 0x00, 0x00]).unwrap();
        fs::write(&bias_stream, [0xD3u8, 0x00, 0x04, 0x42, 0x30, 0x00, 0x00, 0x00, 0x00, 0x00]).unwrap();
        assert!(validate(eph_stream.to_str().unwrap(), "GNSS_NaviFile").is_ok());
        assert!(validate(obs.to_str().unwrap(), "GNSS_NaviFile").is_err());
        let classified = classify_post_files(
            vec![
                rove_stream.to_str().unwrap().into(),
                prod_stream.to_str().unwrap().into(),
                bias_stream.to_str().unwrap().into(),
                eph_stream.to_str().unwrap().into(),
            ],
            Some("2".into()),
        )
        .unwrap();
        assert!(classified.assigned.get("GNSS_NaviFile").is_some_and(|p| p.contains("EPH_BCEP00BKG0.rtcm3")));
        assert!(classified.assigned.get("GNSS_RoveFile").is_some_and(|p| p.contains("ROVE_ALLOY.rtcm3")));
        assert!(classified.assigned.get("GNSS_ProductFile").is_some_and(|p| p.contains("PROD_SSR.rtcm3")));
        assert!(classified.assigned.get("GNSS_BIASFile").is_some_and(|p| p.contains("BIAS_OSB.rtcm3")));
        fs::remove_dir_all(dir).unwrap();
    }
}
