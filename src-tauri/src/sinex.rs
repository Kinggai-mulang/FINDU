use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    io::{BufRead, BufReader},
    path::Path,
    process::{Command, Stdio},
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SinexStation {
    pub code: String,
    pub domes: String,
    pub soln: String,
    pub epoch: String,
    pub xyz: [f64; 3],
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SinexCatalog {
    pub file_name: String,
    pub count: usize,
    pub stations: BTreeMap<String, SinexStation>,
}

fn parse_fortran_float(token: &str) -> Option<f64> {
    let normalized = if token.contains(['D', 'd']) {
        token.replace('D', "E").replace('d', "e")
    } else {
        token.to_string()
    };
    let val = normalized.parse::<f64>().ok()?;
    val.is_finite().then_some(val)
}

pub fn parse_sinex_reader<R: BufRead>(reader: R, file_name: &str) -> Result<SinexCatalog, String> {
    let mut header_seen = false;
    let mut section = "";
    let mut domes_by_code: BTreeMap<String, String> = BTreeMap::new();
    #[derive(Default)]
    struct Partial {
        soln: String,
        epoch: String,
        x: Option<f64>,
        y: Option<f64>,
        z: Option<f64>,
    }
    let mut coords: BTreeMap<String, Partial> = BTreeMap::new();

    for (line_idx, line_res) in reader.lines().enumerate() {
        let line = line_res.map_err(|e| format!("读取 SINEX 失败：{e}"))?;
        if line_idx == 0 {
            if !line.starts_with("%=SNX") {
                return Err("不是有效的 IGS SINEX (.snx) 坐标解文件（缺少 %=SNX 文件头）".into());
            }
            header_seen = true;
            continue;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || line.starts_with('*') {
            continue;
        }
        if trimmed.starts_with('+') {
            if trimmed.starts_with("+SITE/ID") {
                section = "SITE/ID";
            } else if trimmed.starts_with("+SOLUTION/ESTIMATE") {
                section = "SOLUTION/ESTIMATE";
            } else {
                section = "";
            }
            continue;
        }
        if trimmed.starts_with('-') {
            section = "";
            continue;
        }

        if section == "SITE/ID" && line.starts_with(' ') {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() >= 3 && parts[0].len() == 4 {
                domes_by_code.insert(parts[0].to_ascii_uppercase(), parts[2].to_string());
            }
        } else if section == "SOLUTION/ESTIMATE" && line.starts_with(' ') {
            let parts: Vec<&str> = line.split_whitespace().collect();
            // Expected columns: INDEX TYPE CODE PT SOLN REF_EPOCH UNIT S ESTIMATED_VALUE STD_DEV
            if parts.len() < 9 {
                continue;
            }
            let kind = parts[1];
            if !matches!(kind, "STAX" | "STAY" | "STAZ") {
                continue;
            }
            let code = parts[2].to_ascii_uppercase();
            if code.len() < 4 {
                continue;
            }
            let soln = parts[4].to_string();
            let epoch = parts[5].to_string();
            // Unit is normally 'm' at parts[6], constraint at parts[7], value at parts[8]
            let Some(val) = parse_fortran_float(parts[8]) else {
                continue;
            };
            let entry = coords.entry(code).or_default();
            if !entry.soln.is_empty() && entry.soln != soln {
                // Keep latest solution block encountered in the file
                entry.x = None;
                entry.y = None;
                entry.z = None;
            }
            entry.soln = soln;
            entry.epoch = epoch;
            match kind {
                "STAX" => entry.x = Some(val),
                "STAY" => entry.y = Some(val),
                "STAZ" => entry.z = Some(val),
                _ => {}
            }
        }
    }

    if !header_seen {
        return Err("SINEX 文件为空".into());
    }

    let mut stations = BTreeMap::new();
    for (code, p) in coords {
        if let (Some(x), Some(y), Some(z)) = (p.x, p.y, p.z) {
            let norm = (x * x + y * y + z * z).sqrt();
            if (5.0e6..8.0e6).contains(&norm) {
                let domes = domes_by_code.remove(&code).unwrap_or_default();
                stations.insert(
                    code.clone(),
                    SinexStation { code, domes, soln: p.soln, epoch: p.epoch, xyz: [x, y, z] },
                );
            }
        }
    }

    if stations.is_empty() {
        return Err("SINEX 文件中未找到有效的测站 STAX/STAY/STAZ 坐标估计块".into());
    }

    Ok(SinexCatalog { file_name: file_name.to_string(), count: stations.len(), stations })
}

pub fn load_sinex_file(path: &Path, python: Option<&Path>) -> Result<SinexCatalog, String> {
    if !path.is_file() {
        return Err("SINEX 文件不存在".into());
    }
    let meta = fs::metadata(path).map_err(|e| e.to_string())?;
    if meta.len() > 200 * 1024 * 1024 {
        return Err("SINEX 文件超过 200 MiB 限制".into());
    }
    let file_name =
        path.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "solution.snx".into());
    let lower = file_name.to_ascii_lowercase();
    if lower.ends_with(".gz") {
        let py =
            python.filter(|p| p.is_file()).ok_or("解压 .snx.gz 需要内置运行时，或请先解压为 .snx 文件")?;
        let mut cmd = Command::new(py);
        cmd.args([
            "-I",
            "-B",
            "-c",
            "import gzip,sys,shutil;shutil.copyfileobj(gzip.open(sys.argv[1],'rb'),sys.stdout.buffer)",
        ])
        .arg(path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        crate::native::platform::prepare(&mut cmd);
        let out = cmd.output().map_err(|e| format!("解压 .snx.gz 失败：{e}"))?;
        if !out.status.success() {
            return Err(format!("解压 .snx.gz 失败：{}", String::from_utf8_lossy(&out.stderr).trim()));
        }
        return parse_sinex_reader(BufReader::new(out.stdout.as_slice()), &file_name);
    }
    let file = fs::File::open(path).map_err(|e| format!("打开 SINEX 失败：{e}"))?;
    parse_sinex_reader(BufReader::new(file), &file_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_igs_sinex_estimate_with_fortran_exponents_and_latest_soln() {
        let sample = "\
%=SNX 2.02 IGS 26:334:12000 IGS 26:332:00000 26:333:00000 P 00120 2 S
+SITE/ID
*CODE PT __DOMES__ T _STATION DESCRIPTION__ _LONGITUDE_ _LATITUDE__ HEIGHT_
 WUH2  A 21602M007 P Wuhan, China           114 21 26.1  30 31 53.9    25.8
 ABMF  A 97103M001 P Raizet, Guadeloupe     298 28 20.9  16 15 44.3   -25.6
-SITE/ID
+SOLUTION/ESTIMATE
*INDEX TYPE__ CODE PT SOLN _REF_EPOCH__ UNIT S __ESTIMATED VALUE____ _STD_DEV___
     1 STAX   WUH2  A    1 26:332:43200 m    2 -2.26774910000000E+06 4.10000E-04
     2 STAY   WUH2  A    1 26:332:43200 m    2  5.00915420000000E+06 6.20000E-04
     3 STAZ   WUH2  A    1 26:332:43200 m    2  3.22129030000000E+06 5.10000E-04
     4 STAX   WUH2  A    2 26:332:64800 m    2 -2.26774951230000D+06 3.10000D-04
     5 STAY   WUH2  A    2 26:332:64800 m    2  5.00915446890000D+06 5.20000D-04
     6 STAZ   WUH2  A    2 26:332:64800 m    2  3.22129068120000D+06 4.10000D-04
     7 STAX   ABMF  A    1 26:332:43200 m    2  2.91978570120000E+06 4.00000E-04
     8 STAY   ABMF  A    1 26:332:43200 m    2 -5.38374505340000E+06 5.00000E-04
     9 STAZ   ABMF  A    1 26:332:43200 m    2  1.77460407560000E+06 3.50000E-04
-SOLUTION/ESTIMATE
%ENDSNX
";
        let cat = parse_sinex_reader(BufReader::new(sample.as_bytes()), "IGS0OPSSNX.SNX").unwrap();
        assert_eq!(cat.count, 2);
        let wuh = &cat.stations["WUH2"];
        assert_eq!(wuh.domes, "21602M007");
        assert_eq!(wuh.soln, "2");
        assert!((wuh.xyz[0] - -2267749.5123).abs() < 1e-6);
        assert!((wuh.xyz[1] - 5009154.4689).abs() < 1e-6);
        assert!((wuh.xyz[2] - 3221290.6812).abs() < 1e-6);
        assert!(parse_sinex_reader(BufReader::new("not a sinex".as_bytes()), "bad.snx").is_err());
    }
}
