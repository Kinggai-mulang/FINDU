use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
};

pub const FILE_KEYS: &[&str] = &[
    "GNSS_RoveFile",
    "GNSS_BaseFile",
    "GNSS_NaviFile",
    "GNSS_SP3File",
    "GNSS_CLKFile",
    "GNSS_BIAFile",
    "GNSS_ATXFile",
    "GNSS_RefFile",
    "GNSS_ProductFile",
    "GNSS_BIASFile",
    "GNSS_ATMOFile",
    "GNSS_CLASGridFile",
    "GNSS_PolyFile",
];
pub fn canonical(key: &str) -> &str {
    match key {
        "GNSS_SSRFile" => "GNSS_ProductFile",
        "GNSS_AllPreEphFile" => "GNSS_SP3File",
        "GNSS_AllPreClkFile" => "GNSS_CLKFile",
        "GNSS_ALLNavFile" => "GNSS_NaviFile",
        "GNSS_bOutputSessNMEA" => "GNSS_bOutputSessionNMEA",
        "GNSS_bOutputLog" => "GNSS_bOutputLOG",
        "GNSS_bOutputULOG" => "GNSS_bOutputULog",
        "GNSS_ULOGLevel" => "GNSS_ULogLevel",
        "GNSS_ULOGFileFilter" => "GNSS_ULogFileFilter",
        "GNSS_BasePoss" => "GNSS_BaseXYZ",
        other => other,
    }
}
pub fn parse(text: &str) -> BTreeMap<String, String> {
    text.trim_start_matches('\u{feff}')
        .lines()
        .filter_map(|line| {
            let line = line.trim();
            if line.starts_with('#') {
                return None;
            }
            let (key, value) = line.split_once('=').or_else(|| line.split_once(':'))?;
            Some((canonical(key.trim()).to_string(), value.split_once(';')?.0.trim().to_string()))
        })
        .collect()
}
pub fn hash(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut h = Sha256::new();
    let mut buf = [0_u8; 131072];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(format!("{:x}", h.finalize()))
}
pub fn absolute(base: &Path, value: &str) -> PathBuf {
    let p = PathBuf::from(value);
    if p.is_absolute() {
        p
    } else {
        base.join(p)
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OptDocument {
    pub source_path: String,
    pub name: String,
    pub text: String,
}
pub fn load(paths: Vec<String>) -> Result<Vec<OptDocument>, String> {
    if paths.is_empty() || paths.len() > crate::native::capacity::LIMITS.postprocess_runs {
        return Err(format!("一次导入 1–{} 个 .opt 文件", crate::native::capacity::LIMITS.postprocess_runs));
    }
    paths
        .into_iter()
        .map(|p| {
            let path = fs::canonicalize(p).map_err(|e| e.to_string())?;
            if !path.extension().is_some_and(|s| s.eq_ignore_ascii_case("opt")) {
                return Err("只接受单测站 .opt 文件".into());
            }
            if fs::metadata(&path).map_err(|e| e.to_string())?.len() > 1_048_576 {
                return Err("配置超过 1 MB".into());
            }
            let text = fs::read_to_string(&path).map_err(|e| e.to_string())?;
            let values = parse(&text);
            if values.get("GNSS_RoveFile").is_none_or(|v| v.is_empty())
                || !values.contains_key("GNSS_PMode")
                || values.contains_key("GNSS_OBSFile")
            {
                return Err(
                    "需要单测站后处理配置（GNSS_RoveFile + GNSS_PMode），不支持列表或 GNSS_OBSFile 组合入口"
                        .into(),
                );
            }
            Ok(OptDocument {
                source_path: display_path(&path),
                name: path.file_name().unwrap().to_string_lossy().into(),
                text,
            })
        })
        .collect()
}
pub fn display_path(path: &Path) -> String {
    path.to_string_lossy().trim_start_matches("\\\\?\\").to_string()
}

pub fn engine_path(path: &Path) -> Result<String, String> {
    let text = display_path(path);
    if text.is_ascii() || !cfg!(windows) {
        return Ok(text);
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut out = vec![0_u16; 32768];
        let n = unsafe {
            windows_sys::Win32::Storage::FileSystem::GetShortPathNameW(
                wide.as_ptr(),
                out.as_mut_ptr(),
                out.len() as u32,
            )
        };
        if n > 0 && (n as usize) < out.len() {
            let short = String::from_utf16_lossy(&out[..n as usize]);
            let short = short.trim_start_matches("\\\\?\\").to_string();
            if short.is_ascii() {
                return Ok(short);
            }
        }
    }
    Err(format!("IPSPOS 的 C 文件接口需要英文路径，且此路径无可用短文件名：{text}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn aliases_are_last_wins_and_case_sensitive() {
        let v = parse(
            "# X = y;\nGNSS_SSRFile = a;\nGNSS_ProductFile = b;\nGNSS_BIAFile = p;\nGNSS_BIASFile = q;",
        );
        assert_eq!(v["GNSS_ProductFile"], "b");
        assert_eq!(v["GNSS_BIAFile"], "p");
        assert_eq!(v["GNSS_BIASFile"], "q");
    }
    #[test]
    fn engine_identity_requires_the_current_protocol_pair() {
        let mut manifest = serde_json::json!({"build_id":"current-source","platform":crate::native::platform::TARGET,"protocols":{"gnss_log":5,"client_status":1}});
        assert!(check_protocol(&manifest).is_ok());
        manifest["protocols"]["gnss_log"] = serde_json::json!(4);
        assert!(check_protocol(&manifest).is_err());
        manifest["protocols"]["gnss_log"] = serde_json::json!(2);
        assert!(check_protocol(&manifest).is_err());
        manifest["protocols"]["gnss_log"] = serde_json::json!(5);
        manifest["protocols"]["client_status"] = serde_json::Value::Null;
        assert!(check_protocol(&manifest).is_err());
    }
}

/// Identity and protocol compatibility are separate from the human-readable engine version.
pub fn check_protocol(manifest: &serde_json::Value) -> Result<(), String> {
    if manifest["platform"].as_str().unwrap_or("windows-x64") != crate::native::platform::TARGET {
        return Err(format!("引擎平台不匹配，需要 {} 引擎", crate::native::platform::TARGET));
    }
    if manifest["protocols"]["gnss_log"].as_u64() != Some(5)
        || manifest["protocols"]["client_status"] != 1
        || manifest["build_id"].as_str().is_none()
    {
        return Err("需要兼容的 IPSPOS：Log=5、StatusLog=1 及可核验的引擎构建记录".into());
    }
    Ok(())
}

/// Valid 4-dimension solver environment tier enums (IPSPOS BetaV0.629+).
pub const OBS_QUALITY_VALUES: &[&str] = &["SURVEY", "DEFAULT", "NAVIGATION", "HANDHELD"];
pub const DYNAMICS_VALUES: &[&str] = &["STATIC", "SMOOTH", "DEFAULT", "VEHICLE", "AGILE"];
pub const DOMAIN_VALUES: &[&str] = &["LAND", "DEFAULT", "AIR"];
pub const ENVIRONMENT_VALUES: &[&str] = &["OPEN", "DEFAULT", "OBSTRUCTED"];

pub fn check_solver_options(values: &BTreeMap<String, String>) -> Result<(), String> {
    let tier_rules: &[(&str, &[&str])] = &[
        ("GNSS_ObsQuality", OBS_QUALITY_VALUES),
        ("GNSS_Dynamics", DYNAMICS_VALUES),
        ("GNSS_Domain", DOMAIN_VALUES),
        ("GNSS_Environment", ENVIRONMENT_VALUES),
    ];
    for (key, allowed) in tier_rules {
        if let Some(val) = values.get(*key).map(|s| s.trim()).filter(|s| !s.is_empty()) {
            let up = val.to_ascii_uppercase();
            if !allowed.iter().any(|a| *a == up) {
                return Err(format!("{key} 值无效（{val}），支持：{}", allowed.join(" / ")));
            }
        }
    }
    Ok(())
}

pub fn check_post_options(v: &BTreeMap<String, String>) -> Result<(), String> {
    let mode = v.get("GNSS_PMode").map(String::as_str).unwrap_or("");
    if mode == "4" {
        return Err("PPP-LEO 模式暂不支持".into());
    }
    if !matches!(mode, "1" | "2" | "3" | "5" | "6") {
        return Err("后处理支持 SPP / PPP / PPP-RTK / RTD / RTK 模式".into());
    }
    if matches!(mode, "2" | "3") {
        let kind = v
            .get("GNSS_ProductType")
            .or_else(|| v.get("GNSS_ProductFormat"))
            .map(String::as_str)
            .unwrap_or("SSR");
        if matches!(kind, "CLAS" | "QZSS_CLAS" | "4") {
            for key in ["GNSS_ProductFile", "GNSS_CLASGridFile"] {
                if v.get(key).is_none_or(|s| s.is_empty()) {
                    return Err(format!("CLAS 需要 {key}"));
                }
            }
            for key in ["GNSS_SP3File", "GNSS_CLKFile", "GNSS_BIAFile", "GNSS_BIASFile"] {
                if v.get(key).is_some_and(|s| !s.is_empty()) {
                    return Err(format!("CLAS 不可同时配置 {key}，请清空该项"));
                }
            }
            for (key, min, max) in [
                ("GNSS_CLASNetwork", 1., 31.),
                ("GNSS_CLASWeek", 0., 9999.),
                ("GNSS_CLASFirstTow", 0., 604799.999),
            ] {
                if v.get(key).and_then(|s| s.parse::<f64>().ok()).is_none_or(|n| {
                    !n.is_finite() || n < min || n > max || (key != "GNSS_CLASFirstTow" && n.fract() != 0.)
                }) {
                    return Err(format!("CLAS 的 {key} 缺失或超出范围"));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod compatibility_tests {
    use super::*;
    #[test]
    fn all_defined_solver_tiers_are_allowed_and_unknowns_are_rejected() {
        assert!(check_solver_options(&parse(
            "GNSS_ObsQuality=SURVEY;\nGNSS_Dynamics=STATIC;\nGNSS_Domain=AIR;\nGNSS_Environment=OBSTRUCTED;"
        ))
        .is_ok());
        assert!(check_solver_options(&parse(
            "GNSS_ObsQuality=navigation;\nGNSS_Dynamics=vehicle;\nGNSS_Domain=land;\nGNSS_Environment=open;"
        ))
        .is_ok());
        assert!(check_solver_options(&parse("GNSS_ObsQuality=UNKNOWN;")).is_err());
        assert!(check_solver_options(&parse("GNSS_Dynamics=ROCKET;")).is_err());
    }

    #[test]
    fn post_options_validate_modes_and_clas_conflicts() {
        assert!(check_post_options(&parse("GNSS_PMode=1;")).is_ok());
        assert!(check_post_options(&parse("GNSS_PMode=2;")).is_ok());
        assert!(check_post_options(&parse("GNSS_PMode=3;")).is_ok());
        assert!(check_post_options(&parse("GNSS_PMode=4;")).is_err());
        assert!(check_post_options(&parse("GNSS_PMode=5;")).is_ok());
        assert!(check_post_options(&parse("GNSS_PMode=6;")).is_ok());
        assert!(check_post_options(&parse("GNSS_PMode=7;")).is_err());
        let mut v = parse("GNSS_PMode=3;\nGNSS_ProductType=CLAS;\nGNSS_ProductFile=input.l6;\nGNSS_CLASGridFile=grid.def;\nGNSS_CLASNetwork=9;\nGNSS_CLASWeek=2297;\nGNSS_CLASFirstTow=86400;");
        assert!(check_post_options(&v).is_ok());
        v.insert("GNSS_SP3File".into(), "orbit.sp3".into());
        assert!(check_post_options(&v).unwrap_err().contains("GNSS_SP3File"));
    }
}

#[cfg(test)]
mod import_capacity_tests {
    use super::*;
    #[test]
    fn imports_thirty_two_documents_and_rejects_thirty_three() {
        let p = std::env::temp_dir().join(format!("findu-import-capacity-{}.opt", uuid::Uuid::new_v4()));
        fs::write(&p, "GNSS_PMode = 2;\nGNSS_RoveFile = sample.24o;\n").unwrap();
        let value = p.to_string_lossy().into_owned();
        assert_eq!(load(vec![value.clone(); 32]).unwrap().len(), 32);
        assert!(load(vec![value; 33]).err().unwrap().contains("32"));
        fs::remove_file(p).unwrap();
    }
}
