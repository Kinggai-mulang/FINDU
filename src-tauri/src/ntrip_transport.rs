use std::time::Duration;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{lookup_host, TcpStream},
    time::{timeout, timeout_at, Instant},
};

trait Socket: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Socket for T {}

pub struct Response {
    socket: Box<dyn Socket>,
    pub status: u16,
    pub source_table: bool,
    pub retry_after: Option<u64>,
    first_body: Vec<u8>,
    chunks: Option<Chunks>,
    remaining: Option<usize>,
}

pub struct Failure {
    pub message: String,
    fallback: bool,
}

pub fn validate_endpoint(host: &str, port: u16, mount: &str) -> Result<(), String> {
    if host.is_empty() || port == 0 || host.chars().any(|c| c.is_control() || c.is_whitespace() || c == '/') {
        return Err("请填写有效的 Caster 主机名或 IP 及端口".into());
    }
    if mount.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("挂载点不能包含空白或控制字符".into());
    }
    Ok(())
}

pub async fn open(
    host: &str,
    port: u16,
    mount: &str,
    auth: Option<(&str, &str)>,
    v2: bool,
) -> Result<Response, Failure> {
    let endpoint = host.trim_start_matches('[').trim_end_matches(']');
    let fail = |message: String| Failure { message, fallback: false };
    validate_endpoint(host, port, mount).map_err(fail)?;
    let addresses: Vec<_> = timeout(Duration::from_secs(5), lookup_host((endpoint, port)))
        .await
        .map_err(|_| fail(format!("解析 Caster 地址 {host} 超时")))?
        .map_err(|e| fail(format!("无法解析 Caster 地址 {host}：{e}")))?
        .collect();
    let mut addresses = addresses.into_iter().peekable();
    let prefer_v6 = addresses.peek().is_some_and(|addr| addr.is_ipv6());
    let (preferred, alternate): (Vec<_>, Vec<_>) = addresses.partition(|addr| addr.is_ipv6() == prefer_v6);
    let mut candidates = Vec::new();
    for index in 0..preferred.len().max(alternate.len()).min(3) {
        candidates.extend(preferred.get(index).into_iter().chain(alternate.get(index)).copied());
    }
    let mut last_error = "服务器地址没有可用的 IP".into();
    let mut connected = None;
    let deadline = Instant::now() + Duration::from_secs(8);
    for address in candidates {
        match timeout_at(
            deadline.min(Instant::now() + Duration::from_millis(2500)),
            TcpStream::connect(address),
        )
        .await
        {
            Ok(Ok(socket)) => {
                connected = Some(socket);
                break;
            }
            Ok(Err(e)) => last_error = format!("{address}：{e}"),
            Err(_) => last_error = format!("{address} 连接超时"),
        }
        if Instant::now() >= deadline {
            break;
        }
    }
    let tcp = connected.ok_or_else(|| fail(format!("无法连接 {host}:{port}：{last_error}")))?;
    let _ = tcp.set_nodelay(true);
    let mut socket: Box<dyn Socket> = if port == 443 {
        let connector = tokio_native_tls::native_tls::TlsConnector::new()
            .map_err(|e| fail(format!("无法启用 TLS：{e}")))?;
        let connector = tokio_native_tls::TlsConnector::from(connector);
        Box::new(
            timeout(Duration::from_secs(6), connector.connect(endpoint, tcp))
                .await
                .map_err(|_| fail(format!("{host}:{port} TLS 握手超时")))?
                .map_err(|e| fail(format!("{host}:{port} TLS 握手失败：{e}")))?,
        )
    } else {
        Box::new(tcp)
    };
    let authority =
        if endpoint.contains(':') { format!("[{endpoint}]:{port}") } else { format!("{host}:{port}") };
    let mut request = if v2 {
        format!("GET /{mount} HTTP/1.1\r\nHost: {authority}\r\nNtrip-Version: Ntrip/2.0\r\n")
    } else {
        format!("GET /{mount} HTTP/1.0\r\n")
    };
    request.push_str("User-Agent: NTRIP IPSPOS/1.0\r\nAccept: */*\r\nConnection: close\r\n");
    if let Some((user, password)) = auth {
        let value = super::ntrip::base64(format!("{user}:{password}").as_bytes());
        request.push_str(&format!("Authorization: Basic {value}\r\n"));
    }
    request.push_str("\r\n");
    timeout(Duration::from_secs(5), socket.write_all(request.as_bytes()))
        .await
        .map_err(|_| fail("发送 NTRIP 请求超时".into()))?
        .map_err(|e| fail(format!("发送 NTRIP 请求失败：{e}")))?;

    let deadline = Instant::now() + Duration::from_secs(8);
    let mut pending = Vec::new();
    let mut buf = [0; 4096];
    let (header_end, body_start) = loop {
        let wait = if pending.starts_with(b"ICY 200") && pending.ends_with(b"\n") {
            deadline.min(Instant::now() + Duration::from_millis(250))
        } else {
            deadline
        };
        let read = timeout_at(wait, socket.read(&mut buf)).await;
        let settled = !matches!(read, Ok(Ok(n)) if n > 0);
        if let Ok(Ok(n)) = read {
            pending.extend_from_slice(&buf[..n]);
        }
        if let Some(bounds) = header_end(&pending, settled) {
            break bounds;
        }
        if settled || pending.len() >= 32 * 1024 {
            return Err(Failure {
                message: if matches!(read, Ok(Ok(0))) {
                    "Caster 在返回 NTRIP 响应头前关闭连接".into()
                } else {
                    "Caster 未返回完整的 NTRIP 响应头".into()
                },
                fallback: matches!(read, Ok(Ok(0)) | Ok(Err(_))) && pending.is_empty(),
            });
        }
    };
    let head = String::from_utf8_lossy(&pending[..header_end]);
    let mut lines = head.lines();
    let first = lines.next().unwrap_or_default();
    let source_table = first.starts_with("SOURCETABLE ");
    let status: u16 = first
        .split_ascii_whitespace()
        .nth(1)
        .and_then(|code| code.parse().ok())
        .filter(|_| source_table || first.starts_with("ICY ") || first.starts_with("HTTP/"))
        .ok_or_else(|| fail("Caster 返回了无法识别的 NTRIP 状态行".into()))?;
    let mut chunked = false;
    let mut retry_after = None;
    let mut table_type = source_table;
    let mut content_length = None;
    for (name, value) in lines.filter_map(|line| line.split_once(':')) {
        let value = value.trim();
        if name.eq_ignore_ascii_case("transfer-encoding") {
            chunked = value.split(',').any(|v| v.trim().eq_ignore_ascii_case("chunked"));
        } else if name.eq_ignore_ascii_case("retry-after") {
            retry_after = value.parse().ok().or_else(|| {
                let date = chrono::DateTime::parse_from_rfc2822(value).ok()?;
                Some((date.timestamp() - chrono::Utc::now().timestamp()).max(1) as u64)
            });
        } else if name.eq_ignore_ascii_case("content-type") {
            table_type |= value.to_ascii_lowercase().contains("sourcetable");
        } else if mount.is_empty() && name.eq_ignore_ascii_case("content-length") {
            content_length = value.parse().ok();
        }
    }
    let first_body = pending.split_off(body_start);
    Ok(Response {
        socket,
        status,
        source_table: table_type,
        retry_after,
        first_body,
        chunks: chunked.then(Chunks::default),
        remaining: if chunked { None } else { content_length },
    })
}

pub fn use_v1(result: &Result<Response, Failure>) -> bool {
    match result {
        Ok(response) => matches!(response.status, 400 | 405 | 501 | 505),
        Err(failure) => failure.fallback,
    }
}

pub fn status_message(status: u16) -> String {
    match status {
        401 => "HTTP 401：认证被拒，请核对账号、密码或服务商授权".into(),
        403 => "HTTP 403：该账号或当前连接无权访问此挂载点".into(),
        404 => "HTTP 404：挂载点不存在或未播发".into(),
        429 => "HTTP 429：Caster 请求过多，等待重试".into(),
        503 => "HTTP 503：Caster 暂不可用，等待重试".into(),
        _ => format!("Caster 返回 HTTP {status}"),
    }
}

impl Response {
    pub async fn write_gga(&mut self, gga: &str) -> Result<(), String> {
        timeout(Duration::from_secs(5), self.socket.write_all(gga.as_bytes()))
            .await
            .map_err(|_| "发送 GGA 超时".to_string())?
            .map_err(|e| format!("发送 GGA 失败：{e}"))
    }

    pub async fn read(&mut self, buf: &mut [u8]) -> Result<Option<Vec<u8>>, String> {
        if self.remaining == Some(0) || self.chunks.as_ref().is_some_and(|chunks| chunks.done) {
            return Ok(None);
        }
        let mut bytes = if self.first_body.is_empty() {
            let n = self.socket.read(buf).await.map_err(|e| format!("读取 NTRIP 数据失败：{e}"))?;
            if n == 0 {
                return Ok(None);
            }
            buf[..n].to_vec()
        } else {
            std::mem::take(&mut self.first_body)
        };
        if let Some(remaining) = &mut self.remaining {
            bytes.truncate(*remaining);
            *remaining -= bytes.len();
        }
        match &mut self.chunks {
            Some(chunks) => chunks.push(&bytes).map(Some),
            None => Ok(Some(bytes)),
        }
    }
}

fn header_end(buf: &[u8], settled: bool) -> Option<(usize, usize)> {
    let line_end = buf.iter().position(|b| *b == b'\n')? + 1;
    let body = &buf[line_end..];
    if (buf.starts_with(b"ICY ")
        && body.first().is_some_and(|b| !b.is_ascii_alphabetic() && !matches!(b, b'\r' | b'\n')))
        || (buf.starts_with(b"SOURCETABLE ")
            && [b"STR;", b"CAS;", b"NET;", b"ENDS"].iter().any(|tag| body.starts_with(*tag)))
    {
        return Some((line_end, line_end));
    }
    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
        return Some((pos, pos + 4));
    }
    if let Some(pos) = buf.windows(2).position(|w| w == b"\n\n") {
        return Some((pos, pos + 2));
    }
    (settled && body.is_empty() && buf.starts_with(b"ICY ")).then_some((line_end, line_end))
}

#[derive(Default)]
struct Chunks {
    pending: Vec<u8>,
    remaining: usize,
    separator: bool,
    done: bool,
}

impl Chunks {
    fn push(&mut self, bytes: &[u8]) -> Result<Vec<u8>, String> {
        self.pending.extend_from_slice(bytes);
        let mut out = Vec::new();
        let mut input = self.pending.as_slice();
        while !input.is_empty() && !self.done {
            if self.remaining > 0 {
                let take = self.remaining.min(input.len());
                out.extend_from_slice(&input[..take]);
                input = &input[take..];
                self.remaining -= take;
                self.separator = self.remaining == 0;
            } else if self.separator {
                if input.len() < 2 {
                    break;
                }
                if !input.starts_with(b"\r\n") {
                    return Err("NTRIP 分块响应缺少分隔符".into());
                }
                input = &input[2..];
                self.separator = false;
            } else {
                let Some(end) = input.windows(2).position(|w| w == b"\r\n") else {
                    if input.len() > 4096 {
                        return Err("NTRIP 分块响应头过长".into());
                    }
                    break;
                };
                let line = std::str::from_utf8(&input[..end]).unwrap_or_default();
                let size = line.split(';').next().unwrap_or_default().trim();
                self.remaining = usize::from_str_radix(size, 16).map_err(|_| "NTRIP 分块长度无效")?;
                self.done = self.remaining == 0;
                input = &input[end + 2..];
            }
        }
        let consumed = self.pending.len() - input.len();
        self.pending.drain(..consumed);
        Ok(out)
    }
}

pub fn gga(latitude: f64, longitude: f64) -> String {
    fn coordinate(value: f64, width: usize) -> String {
        let total_minutes = (value.abs() * 60.0 * 100_000.0).round() as u64;
        let degrees = total_minutes / 6_000_000;
        let minutes = (total_minutes % 6_000_000) as f64 / 100_000.0;
        format!("{degrees:0width$}{minutes:08.5}")
    }
    let ns = if latitude < 0.0 { "S" } else { "N" };
    let ew = if longitude < 0.0 { "W" } else { "E" };
    let time = chrono::Utc::now().format("%H%M%S%.3f");
    let body = format!(
        "GPGGA,{time},{},{ns},{},{ew},1,08,1.0,0.0,M,0.0,M,,",
        coordinate(latitude, 2),
        coordinate(longitude, 3)
    );
    let checksum = body.bytes().fold(0, |acc, byte| acc ^ byte);
    format!("${body}*{checksum:02X}\r\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn legacy_heads_and_fragmented_chunks_keep_the_payload() {
        let icy = b"ICY 200 OK\r\n\xd3\0\r\n\r\n";
        assert_eq!(header_end(icy, false), Some((12, 12)));
        let table = b"SOURCETABLE 200 OK\r\nSTR;STATION;RTCM 3\r\n";
        assert_eq!(header_end(table, false), Some((20, 20)));
        let mut chunks = Chunks::default();
        let mut data = Vec::new();
        for byte in b"2\r\nAB\r\n3;extension=value\r\nCDE\r\n0\r\n\r\n" {
            data.extend(chunks.push(&[*byte]).unwrap());
        }
        assert_eq!(data, b"ABCDE");
        assert!(chunks.done);
    }

    #[tokio::test]
    async fn reads_a_fragmented_http_response_and_preserves_retry_after() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let caster = tokio::spawn(async move {
            let (mut tcp, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(tcp.read_u8().await.unwrap());
            }
            assert!(request.starts_with(b"GET /STATION HTTP/1.1\r\n"));
            assert!(request
                .windows(b"Ntrip-Version: Ntrip/2.0".len())
                .any(|w| w == b"Ntrip-Version: Ntrip/2.0"));
            tcp.write_all(b"HTTP/1.1 429 Too Many Requests\r\nRetry-").await.unwrap();
            tcp.write_all(b"After: 17\r\nContent-Length: 0\r\n\r\n").await.unwrap();
        });
        let response =
            open("127.0.0.1", port, "STATION", None, true).await.map_err(|error| error.message).unwrap();
        assert_eq!(response.status, 429);
        assert_eq!(response.retry_after, Some(17));
        caster.await.unwrap();
    }

    #[test]
    fn generates_signed_gga_with_checksum() {
        let line = gga(-30.5, 114.25);
        assert!(line.contains(",3030.00000,S,11415.00000,E,"));
        let (body, checksum) = line.trim().split_once('*').unwrap();
        assert_eq!(checksum, format!("{:02X}", body[1..].bytes().fold(0, |acc, byte| acc ^ byte)));
    }
}
