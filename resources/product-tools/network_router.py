"""Smart proxy/direct split routing, parallel mirror racing, pinned PRIDE FTPS, and anti-ban rate limiting."""
import ftplib
import hashlib
import os
import random
import re
import shutil
import socket
import ssl
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
DOMESTIC_HOSTS = {'igs.gnsswhu.cn', 'www.igs.gnsswhu.cn', 'bdspride.com', 'data.bdsmart.cn'}

CLUSTER_RULES = {
    'whu_web': ({'www.igs.gnsswhu.cn'}, 3, 0.20),
    'whu_ftp': ({'igs.gnsswhu.cn'}, 1, 0.15),
    'pride': ({'bdspride.com'}, 2, 0.10),
    'bkg': ({'igs.bkg.bund.de'}, 3, 0.18),
    'gfz': ({'ftp.gfz-potsdam.de'}, 1, 0.25),
    'ga_s3': ({'ga-gnss-data-rinex-v1.s3.amazonaws.com'}, 4, 0.10),
    'igs_org': ({'files.igs.org'}, 2, 0.25),
    'esa': ({'navigation-office.esa.int'}, 2, 0.25),
    'hk': ({'rinex.geodetic.gov.hk'}, 2, 0.25),
}

MIRROR_PROBES = [
    ('bdspride.com', '武大 PRIDE 国内镜像', 'ftps://bdspride.com/wum/'),
    ('www.igs.gnsswhu.cn', '武大 IGS 官网接口', 'http://www.igs.gnsswhu.cn/index.php/igs/jmxlList'),
    ('igs.bkg.bund.de', '德国 BKG HTTPS 中心', 'https://igs.bkg.bund.de/root_ftp/IGS/'),
    ('ga-gnss-data-rinex-v1.s3.amazonaws.com', '澳洲 GA AWS S3 镜像', 'https://ga-gnss-data-rinex-v1.s3.amazonaws.com/?list-type=2&max-keys=1'),
    ('ftp.gfz-potsdam.de', '德国 GFZ 匿名源', 'ftp://ftp.gfz-potsdam.de/pub/GNSS/'),
    ('files.igs.org', 'IGS 官方天线与站点库', 'https://files.igs.org/pub/station/general/'),
    ('navigation-office.esa.int', '欧空局 ESOC 中心', 'http://navigation-office.esa.int/products/gnss-products/'),
    ('igs.gnsswhu.cn', '武大匿名 FTP 源', 'ftp://igs.gnsswhu.cn/pub/'),
]


def _tcp_alive(host: str, port: int, timeout: float = 0.4) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def detect_system_proxy() -> str | None:
    for env_key in ('HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'):
        val = os.environ.get(env_key, '').strip()
        if val:
            if '://' not in val:
                val = 'http://' + val
            parsed = urlsplit(val)
            if parsed.hostname and parsed.port and _tcp_alive(parsed.hostname, parsed.port):
                return f'{parsed.scheme}://{parsed.hostname}:{parsed.port}'
    if os.name == 'nt':
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r'Software\Microsoft\Windows\CurrentVersion\Internet Settings') as key:
                enabled, _ = winreg.QueryValueEx(key, 'ProxyEnable')
                server, _ = winreg.QueryValueEx(key, 'ProxyServer')
            if enabled and server:
                raw = str(server).strip()
                if '=' in raw:
                    parts = dict(item.split('=', 1) for item in raw.split(';') if '=' in item)
                    raw = parts.get('https') or parts.get('http') or next(iter(parts.values()), '')
                if raw:
                    if '://' not in raw:
                        raw = 'http://' + raw
                    parsed = urlsplit(raw)
                    if parsed.hostname and parsed.port and _tcp_alive(parsed.hostname, parsed.port):
                        return f'http://{parsed.hostname}:{parsed.port}'
        except OSError:
            pass
    return None


class ImplicitFTP_TLS(ftplib.FTP_TLS):
    """Implicit FTPS on port 990 with pinned certificate SHA-256 and TLS session reuse on data channels."""

    def __init__(self, context: ssl.SSLContext, pinned_sha256: str | None = None, timeout: float = 15.0):
        super().__init__(context=context, timeout=timeout)
        self.pinned_sha256 = pinned_sha256

    def _verify_pin(self, tls_sock: ssl.SSLSocket):
        if not self.pinned_sha256:
            return
        der = tls_sock.getpeercert(binary_form=True)
        if not der or hashlib.sha256(der).hexdigest() != self.pinned_sha256:
            raise ssl.SSLCertVerificationError('PRIDE 服务器证书指纹不匹配')

    def connect(self, host='', port=990, timeout=-999, source_address=None):
        if host:
            self.host = host
        if port > 0:
            self.port = port
        if timeout != -999:
            self.timeout = timeout
        if source_address is not None:
            self.source_address = source_address
        raw = socket.create_connection((self.host, self.port), self.timeout, source_address=self.source_address)
        self.af = raw.family
        self.sock = self.context.wrap_socket(raw, server_hostname=self.host)
        try:
            self._verify_pin(self.sock)
        except Exception:
            self.sock.close()
            raise
        self.file = self.sock.makefile('r', encoding=self.encoding)
        self.welcome = self.getresp()
        return self.welcome

    def ntransfercmd(self, cmd, rest=None):
        conn, size = ftplib.FTP.ntransfercmd(self, cmd, rest)
        if self._prot_p:
            session = getattr(self.sock, 'session', None)
            conn = self.context.wrap_socket(conn, server_hostname=self.host, session=session)
            self._verify_pin(conn)
        return conn, size


def _pride_ssl_context() -> tuple[ssl.SSLContext, str | None]:
    pem = HERE / 'bdspride.pem'
    if pem.is_file():
        der = ssl.PEM_cert_to_DER_cert(pem.read_text(encoding='utf-8'))
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        return ctx, hashlib.sha256(der).hexdigest()
    return ssl.create_default_context(), None


def pride_list_dir(remote_dir: str, timeout: float = 8.0) -> list[str]:
    ctx, pin = _pride_ssl_context()
    names = []
    with ImplicitFTP_TLS(ctx, pinned_sha256=pin, timeout=timeout) as ftp:
        ftp.connect('bdspride.com', 990, timeout=timeout)
        ftp.login('anonymous', 'findu@example.com')
        ftp.prot_p()
        ftp.cwd(remote_dir)
        lines = []
        ftp.retrlines('LIST', lines.append)
        for line in lines:
            parts = line.split()
            if parts:
                names.append(parts[-1])
    return names


class _FtpSlot:
    """One reusable persistent FTP or implicit-FTPS connection guarded by its own lock."""

    def __init__(self, scheme: str, host: str, port: int):
        self.scheme = scheme
        self.host = host
        self.port = port
        self.lock = threading.Lock()
        self.conn: ftplib.FTP | None = None
        self.last_used = 0.0
        self._is_binary = False

    def _close_quiet(self):
        if self.conn is not None:
            try:
                self.conn.quit()
            except Exception:
                try:
                    self.conn.close()
                except Exception:
                    pass
            self.conn = None
        self._is_binary = False

    def _ensure_connected(self, timeout: float) -> ftplib.FTP:
        now = time.monotonic()
        if self.conn is not None and (now - self.last_used) > 75.0:
            self._close_quiet()
        if self.conn is not None:
            try:
                if self.conn.sock is not None:
                    self.conn.sock.settimeout(min(15.0, max(5.0, timeout)))
                return self.conn
            except Exception:
                self._close_quiet()
        eff_conn_to = min(10.0, max(4.0, timeout))
        if self.scheme == 'ftps' and self.host == 'bdspride.com':
            ctx, pin = _pride_ssl_context()
            ftp = ImplicitFTP_TLS(ctx, pinned_sha256=pin, timeout=min(15.0, max(6.0, timeout)))
            ftp.connect(self.host, self.port, timeout=eff_conn_to)
            ftp.login('anonymous', 'findu@example.com')
            ftp.prot_p()
            ftp.voidcmd('TYPE I')
        else:
            ftp = ftplib.FTP(timeout=min(15.0, max(6.0, timeout)))
            ftp.connect(self.host, self.port, timeout=eff_conn_to)
            ftp.login('anonymous', 'findu@example.com')
            ftp.set_pasv(True)
            ftp.voidcmd('TYPE I')
        self.conn = ftp
        self.last_used = time.monotonic()
        self._is_binary = True
        return ftp

    def list_dir(self, remote_dir: str, timeout: float = 12.0) -> tuple[bool, list[str], str]:
        """Return (ok, filenames, code). 550 directory-not-found returns (True, [], '550') so callers know it is empty."""
        with self.lock:
            for reconnect_round in range(2):
                had_warm = self.conn is not None
                try:
                    ftp = self._ensure_connected(timeout)
                    # ftplib.retrlines() / nlst() switch the control session to TYPE A (ASCII);
                    # mark binary=False so the next binary RETR always restores TYPE I first.
                    self._is_binary = False
                    names: list[str] = []
                    if self.host == 'bdspride.com':
                        ftp.cwd(remote_dir)
                        lines: list[str] = []
                        ftp.retrlines('LIST', lines.append)
                        for line in lines:
                            parts = line.split()
                            if parts:
                                names.append(parts[-1])
                    else:
                        raw_items = ftp.nlst(remote_dir)
                        for item in raw_items:
                            base = item.rstrip('/').rsplit('/', 1)[-1]
                            if base and base not in ('.', '..'):
                                names.append(base)
                    self.last_used = time.monotonic()
                    return True, list(dict.fromkeys(names)), '226'
                except ftplib.error_perm as exc:
                    msg = str(exc)
                    self.last_used = time.monotonic()
                    if '550' in msg:
                        return True, [], '550'
                    return False, [], ('530' if '530' in msg else msg[:3])
                except (ftplib.error_temp, OSError, ssl.SSLError, TimeoutError, EOFError) as exc:
                    self._close_quiet()
                    if had_warm and reconnect_round == 0:
                        continue
                    msg = str(exc)
                    code = '421' if '421' in msg else '000'
                    return False, [], code
            return False, [], '000'

    def download(self, remote_path: str, target_part: Path, timeout: float = 45.0) -> tuple[bool, str, str]:
        with self.lock:
            for reconnect_round in range(2):
                had_warm = self.conn is not None
                resume_from = target_part.stat().st_size if target_part.is_file() else 0
                try:
                    ftp = self._ensure_connected(timeout)
                    if not self._is_binary:
                        ftp.voidcmd('TYPE I')
                        self._is_binary = True
                    deadline = time.monotonic() + timeout
                    mode = 'ab' if resume_from > 0 else 'wb'
                    try:
                        conn, _ = ftp.ntransfercmd(f'RETR {remote_path}', rest=resume_from if resume_from > 0 else None)
                    except ftplib.error_perm as exc:
                        msg = str(exc)
                        self.last_used = time.monotonic()
                        if '550' in msg:
                            return False, '550', '未找到文件'
                        if resume_from > 0:
                            target_part.unlink(missing_ok=True)
                            resume_from = 0
                            mode = 'wb'
                            conn, _ = ftp.ntransfercmd(f'RETR {remote_path}', rest=None)
                        else:
                            return False, ('530' if '530' in msg else msg[:3]), msg
                    with conn, target_part.open(mode) as out:
                        conn.settimeout(min(15.0, max(5.0, timeout)))
                        while True:
                            if time.monotonic() > deadline:
                                raise TimeoutError(f'{self.host} FTP 传输超时')
                            chunk = conn.recv(65536)
                            if not chunk:
                                break
                            out.write(chunk)
                    ftp.voidresp()
                    self.last_used = time.monotonic()
                    return True, '226', ''
                except ftplib.error_perm as exc:
                    msg = str(exc)
                    self.last_used = time.monotonic()
                    return False, ('550' if '550' in msg else '530' if '530' in msg else '500'), msg
                except (ftplib.error_temp, OSError, ssl.SSLError, TimeoutError, EOFError) as exc:
                    self._close_quiet()
                    if had_warm and reconnect_round == 0:
                        continue
                    msg = str(exc)
                    code = '421' if '421' in msg else '000'
                    return False, code, msg
            return False, '000', 'FTP 连接重试失败'

    def close(self):
        with self.lock:
            self._close_quiet()


class PersistentFtpPool:
    """Keeps 1-2 persistent FTP/FTPS sessions per host to prevent IP login-rate bans on batch downloads."""

    def __init__(self):
        self._lock = threading.Lock()
        self._slots: dict[tuple[str, str, int], list[_FtpSlot]] = {}
        self._rr: dict[tuple[str, str, int], int] = {}

    def _capacity(self, scheme: str, host: str) -> int:
        # bdspride.com (Tencent Cloud FTPS) comfortably serves 2 warm streams;
        # legacy FTP servers (e.g. igs.gnsswhu.cn, GFZ) stay strictly at 1 persistent connection
        # so hundreds of files reuse a single login and never trip IP connection-rate firewalls.
        if scheme == 'ftps' and host == 'bdspride.com':
            return 2
        return 1

    def _pick_slot(self, scheme: str, host: str, port: int) -> _FtpSlot:
        key = (scheme, host, port)
        with self._lock:
            slots = self._slots.get(key)
            if slots is None:
                cap = self._capacity(scheme, host)
                slots = [_FtpSlot(scheme, host, port) for _ in range(cap)]
                self._slots[key] = slots
                self._rr[key] = 0
            # Prefer an unlocked slot first; otherwise round-robin across slots.
            for slot in slots:
                if not slot.lock.locked():
                    return slot
            idx = self._rr[key] % len(slots)
            self._rr[key] = idx + 1
            return slots[idx]

    def list_dir(self, url: str, timeout: float = 12.0) -> tuple[bool, list[str], str]:
        parsed = urlsplit(url)
        scheme = parsed.scheme.lower()
        host = (parsed.hostname or '').lower()
        port = parsed.port or (990 if scheme == 'ftps' else 21)
        slot = self._pick_slot(scheme, host, port)
        return slot.list_dir(parsed.path or '/', timeout=timeout)

    def download(self, url: str, target_part: Path, timeout: float = 45.0) -> tuple[bool, str, str]:
        parsed = urlsplit(url)
        scheme = parsed.scheme.lower()
        host = (parsed.hostname or '').lower()
        port = parsed.port or (990 if scheme == 'ftps' else 21)
        slot = self._pick_slot(scheme, host, port)
        return slot.download(parsed.path, target_part, timeout=timeout)

    def close_all(self):
        with self._lock:
            all_slots = [s for group in self._slots.values() for s in group]
            self._slots.clear()
            self._rr.clear()
        for slot in all_slots:
            slot.close()


def pride_download(url: str, target_part: Path, timeout: float = 45.0) -> tuple[bool, str, str]:
    slot = _FtpSlot('ftps', 'bdspride.com', 990)
    try:
        return slot.download(urlsplit(url).path, target_part, timeout=timeout)
    finally:
        slot.close()


class _ClusterGate:
    def __init__(self, concurrency: int, min_interval: float):
        self.semaphore = threading.Semaphore(concurrency)
        self.min_interval = min_interval
        self.lock = threading.Lock()
        self.next_allowed = 0.0
        self.cooldown_until = 0.0
        self.backoff_step = 0
        self.timeouts = 0
        self.degraded = False
        self.degraded_until = 0.0

    def is_degraded(self) -> bool:
        with self.lock:
            if self.degraded and time.monotonic() >= self.degraded_until:
                self.degraded = False
                self.timeouts = 0
            return self.degraded

    def reset_degraded(self):
        with self.lock:
            self.backoff_step = 0
            self.timeouts = 0
            self.degraded = False
            self.degraded_until = 0.0
            self.cooldown_until = 0.0

    def acquire(self):
        self.semaphore.acquire()
        with self.lock:
            now = time.monotonic()
            target = max(now, self.next_allowed, self.cooldown_until)
            jitter = random.uniform(0.04, 0.16) if self.min_interval > 0 else 0.0
            self.next_allowed = target + self.min_interval + jitter
            wait = target - now
        if wait > 0:
            time.sleep(min(wait, 12.0))

    def release(self):
        self.semaphore.release()

    def record_outcome(self, ok: bool, code: str = '', timed_out: bool = False):
        with self.lock:
            if ok:
                self.backoff_step = 0
                self.timeouts = 0
                self.degraded = False
                return
            if code in ('421', '429', '503'):
                self.backoff_step = min(self.backoff_step + 1, 4)
                delay = min(20.0, 3.5 * (2 ** (self.backoff_step - 1)))
                self.cooldown_until = max(self.cooldown_until, time.monotonic() + delay)
            if timed_out:
                self.timeouts += 1
                if self.timeouts >= 3:
                    self.degraded = True
                    # Back off long enough for IP connection-rate firewalls to clear instead of re-triggering bans.
                    self.backoff_step = min(self.backoff_step + 1, 3)
                    self.degraded_until = time.monotonic() + min(120.0, 60.0 * self.backoff_step)


class HostRateLimiter:
    """Limits per-cluster concurrency and spacing to prevent 421/429 IP bans while parallelizing across hosts."""

    def __init__(self):
        self.lock = threading.Lock()
        self.clusters: dict[str, _ClusterGate] = {}

    def _cluster_for(self, hostname: str) -> _ClusterGate:
        host = (hostname or '').lower()
        cluster_key = host
        concurrency, spacing = 2, 0.25
        for key, (members, max_c, min_s) in CLUSTER_RULES.items():
            if host in members:
                cluster_key, concurrency, spacing = key, max_c, min_s
                break
        with self.lock:
            gate = self.clusters.get(cluster_key)
            if gate is None:
                gate = _ClusterGate(concurrency, spacing)
                self.clusters[cluster_key] = gate
            return gate

    def guard(self, hostname: str) -> _ClusterGate:
        return self._cluster_for(hostname)

    def reset_degraded(self):
        with self.lock:
            gates = list(self.clusters.values())
        for gate in gates:
            gate.reset_degraded()


class NetworkRouter:
    """Detects local VPN/system proxy, races mirrors in parallel, and picks optimal direct/proxy route per host."""

    def __init__(self, curl_path: str | None = None, offline: bool = False):
        self.curl = curl_path or shutil.which('curl.exe' if os.name == 'nt' else 'curl')
        self.offline = offline
        self.proxy = None if offline else detect_system_proxy()
        self.limiter = HostRateLimiter()
        self.lock = threading.Lock()
        self.routes: dict[str, dict] = {}
        self.dir_cache: dict[str, list[str]] = {}
        self._dir_exact: dict[str, set[str] | None] = {}
        self._dir_locks: dict[str, threading.Lock] = {}
        self.ftp_pool = PersistentFtpPool()

    def close(self):
        self.ftp_pool.close_all()

    def ftp_dir_contains(self, url: str, timeout: float = 12.0) -> bool | None:
        """Authoritative directory membership check for FTP/FTPS URLs using the warm session pool.

        Returns True if present, False if the directory listing succeeded and the file is absent,
        or None if listing failed (caller should fall back to direct RETR).
        """
        parsed = urlsplit(url)
        scheme = parsed.scheme.lower()
        host = (parsed.hostname or '').lower()
        if scheme not in ('ftp', 'ftps') or (scheme == 'ftps' and host != 'bdspride.com'):
            return None
        path = parsed.path or ''
        if '/' not in path:
            return None
        parent_path, filename = path.rsplit('/', 1)
        if not filename:
            return None
        dir_url = f'{scheme}://{parsed.netloc}{parent_path or "/"}'
        with self.lock:
            if dir_url in self._dir_exact:
                cached = self._dir_exact[dir_url]
                return None if cached is None else (filename in cached)
            dlock = self._dir_locks.setdefault(dir_url, threading.Lock())
        with dlock:
            with self.lock:
                if dir_url in self._dir_exact:
                    cached = self._dir_exact[dir_url]
                    return None if cached is None else (filename in cached)
            gate = self.limiter.guard(host)
            if gate.is_degraded():
                return None
            gate.acquire()
            try:
                ok, items, code = self.ftp_pool.list_dir(dir_url, timeout=timeout)
                gate.record_outcome(ok, code=code, timed_out=(code == '000'))
            finally:
                gate.release()
            if ok:
                exact = set(items)
                with self.lock:
                    self._dir_exact[dir_url] = exact
                    self.dir_cache[dir_url] = items
                return filename in exact
            return None

    def ftp_download(self, url: str, target_part: Path, timeout: float = 45.0) -> tuple[bool, str, str]:
        return self.ftp_pool.download(url, target_part, timeout=timeout)

    def _probe_single_route(self, host: str, url: str, via_proxy: bool, timeout: float) -> tuple[bool, int]:
        t0 = time.monotonic()
        if host == 'bdspride.com':
            try:
                eff_to = max(timeout, 5.0)
                ctx, pin = _pride_ssl_context()
                with ImplicitFTP_TLS(ctx, pinned_sha256=pin, timeout=eff_to) as ftp:
                    ftp.connect('bdspride.com', 990, timeout=eff_to)
                    ftp.login('anonymous', 'findu@example.com')
                return True, int((time.monotonic() - t0) * 1000)
            except Exception:
                return False, 99999
        if not self.curl:
            return False, 99999
        scheme = urlsplit(url).scheme
        args = [self.curl, '-sS', '-L', '--connect-timeout', f'{min(3.5, timeout):.1f}',
                '--max-time', f'{timeout:.1f}', '-o', os.devnull, '-w', '%{http_code}']
        if via_proxy and self.proxy and scheme in ('http', 'https'):
            args += ['--proxy', self.proxy]
        else:
            args += ['--noproxy', '*']
        if host == 'www.igs.gnsswhu.cn':
            args += ['--data-raw', '{"data":{"type":"jmxl","filename":"WUM0MGXRAP","start_time":"2026-01-01","end_time":"2026-01-02"},"start":0,"limit":1}', url]
        else:
            args += ['-I', url]
        try:
            proc = subprocess.run(
                args,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=timeout + 1.0,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            )
            code = proc.stdout.decode('ascii', errors='ignore').strip()[-3:]
            dt = int((time.monotonic() - t0) * 1000)
            ok = proc.returncode == 0 or code in ('200', '226', '250', '301', '302', '350', '403', '405')
            return ok, (dt if ok else 99999)
        except (OSError, subprocess.SubprocessError):
            return False, 99999

    def _probe_host(self, host: str, label: str, url: str, timeout: float) -> dict:
        scheme = urlsplit(url).scheme
        domestic_or_ftp = host in DOMESTIC_HOSTS or scheme in ('ftp', 'ftps')
        if domestic_or_ftp or not self.proxy:
            ok, ms = self._probe_single_route(host, url, False, timeout)
            return {
                'host': host,
                'label': label,
                'ok': ok,
                'route': 'direct',
                'fallbackRoute': None,
                'latencyMs': ms if ok else None,
            }
        # Overseas HTTP/HTTPS with local VPN/proxy present: race proxy and direct concurrently!
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_proxy = pool.submit(self._probe_single_route, host, url, True, timeout)
            f_direct = pool.submit(self._probe_single_route, host, url, False, timeout)
            ok_p, ms_p = f_proxy.result()
            ok_d, ms_d = f_direct.result()
        if ok_p and (not ok_d or ms_p <= ms_d + 150):
            return {
                'host': host,
                'label': label,
                'ok': True,
                'route': 'proxy',
                'fallbackRoute': 'direct' if ok_d else None,
                'latencyMs': ms_p,
            }
        if ok_d:
            return {
                'host': host,
                'label': label,
                'ok': True,
                'route': 'direct',
                'fallbackRoute': 'proxy' if ok_p else None,
                'latencyMs': ms_d,
            }
        return {
            'host': host,
            'label': label,
            'ok': False,
            'route': 'proxy',
            'fallbackRoute': 'direct',
            'latencyMs': None,
        }

    def probe_mirrors(self, timeout: float = 5.0) -> dict:
        if self.offline:
            return {'checkedAt': datetime.now(timezone.utc).isoformat(), 'proxy': None, 'mirrors': []}
        results = []
        with ThreadPoolExecutor(max_workers=len(MIRROR_PROBES)) as pool:
            futures = {pool.submit(self._probe_host, h, lbl, u, timeout): h for h, lbl, u in MIRROR_PROBES}
            for fut in as_completed(futures):
                try:
                    info = fut.result()
                    results.append(info)
                    with self.lock:
                        self.routes[info['host']] = info
                except Exception:
                    pass
        results.sort(key=lambda r: (0 if r['ok'] else 1, r['latencyMs'] if r['latencyMs'] is not None else 99999))
        return {
            'checkedAt': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
            'proxy': self.proxy,
            'mirrors': results,
        }

    def route_args(self, url: str, attempt: int = 0) -> list[str]:
        parsed = urlsplit(url)
        host = (parsed.hostname or '').lower()
        scheme = parsed.scheme.lower()
        # FTP/FTPS and domestic hosts NEVER go through HTTP proxy (prevents 502 and overseas detour).
        if scheme in ('ftp', 'ftps') or host in DOMESTIC_HOSTS or not self.proxy:
            return ['--noproxy', '*']
        with self.lock:
            info = self.routes.get(host)
        primary = info['route'] if info else 'proxy'
        chosen = primary if attempt == 0 else ('direct' if primary == 'proxy' else 'proxy')
        return ['--proxy', self.proxy] if chosen == 'proxy' else ['--noproxy', '*']

    def mark_host_alive(self, host: str):
        key = (host or '').lower()
        with self.lock:
            info = self.routes.get(key)
            if info and not info.get('ok', True):
                info['ok'] = True
                if info.get('latencyMs') is None:
                    info['latencyMs'] = 1800

    def host_Connect_timeout(self, host: str, base_timeout: float) -> float:
        gate = self.limiter.guard(host)
        if gate.is_degraded():
            return min(3.0, base_timeout)
        with self.lock:
            info = self.routes.get((host or '').lower())
        if info and not info['ok']:
            return min(3.5, base_timeout)
        return min(8.0, base_timeout)

    def sort_urls(self, urls: list[str]) -> list[str]:
        def rank(u: str):
            parsed = urlsplit(u)
            host = (parsed.hostname or '').lower()
            gate = self.limiter.guard(host)
            with self.lock:
                info = self.routes.get(host)
            degraded = 1 if gate.is_degraded() else 0
            if info:
                reachable = 0 if info['ok'] else 2
                ms = info['latencyMs'] if info['latencyMs'] is not None else 50000
            else:
                reachable = 0 if parsed.scheme in ('https', 'http') or host == 'bdspride.com' else 1
                ms = 500 if host in DOMESTIC_HOSTS else 1200
            scheme_pref = 0 if (parsed.scheme == 'https' or host in ('bdspride.com', 'www.igs.gnsswhu.cn')) else 1
            return (degraded, reachable, ms // 80, scheme_pref)

        return sorted(dict.fromkeys(urls), key=rank)

    def fetch_bytes(self, url: str, timeout: float = 15.0) -> bytes:
        if not self.curl:
            raise ValueError('未找到 curl 工具')
        parsed = urlsplit(url)
        host = (parsed.hostname or '').lower()
        gate = self.limiter.guard(host)
        last_err = '请求失败'
        for attempt in range(2):
            args = [
                self.curl, '-sS', '-L', '--fail',
                '--connect-timeout', f'{self.host_Connect_timeout(host, timeout):.1f}',
                '--max-time', f'{timeout:.1f}',
                *self.route_args(url, attempt),
                url,
            ]
            gate.acquire()
            try:
                proc = subprocess.run(
                    args,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    timeout=timeout + 2.0,
                    creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
                )
            except subprocess.TimeoutExpired:
                gate.record_outcome(False, timed_out=True)
                last_err = f'连接超时 ({host})'
                continue
            finally:
                gate.release()
            if proc.returncode == 0 and proc.stdout:
                gate.record_outcome(True)
                return proc.stdout
            err_txt = proc.stderr.decode('utf-8', errors='replace').strip()
            gate.record_outcome(False, timed_out=(proc.returncode == 28))
            last_err = err_txt or f'curl exit {proc.returncode}'
        raise ValueError(last_err)

    def list_directory(self, dir_url: str, timeout: float = 12.0) -> list[str]:
        with self.lock:
            if dir_url in self.dir_cache:
                return self.dir_cache[dir_url]
        parsed = urlsplit(dir_url)
        host = (parsed.hostname or '').lower()
        items: list[str] = []
        try:
            if host == 'bdspride.com' or parsed.scheme == 'ftp':
                gate = self.limiter.guard(host)
                gate.acquire()
                try:
                    ok, items, code = self.ftp_pool.list_dir(dir_url, timeout=timeout)
                    gate.record_outcome(ok, code=code, timed_out=(code == '000'))
                    if ok:
                        with self.lock:
                            self._dir_exact[dir_url] = set(items)
                finally:
                    gate.release()
            elif 's3.amazonaws.com' in host:
                text = self.fetch_bytes(dir_url, timeout=timeout).decode('utf-8', errors='replace')
                items = [Path(k).name for k in re.findall(r'<Key>([^<]+)</Key>', text) if k and not k.endswith('/')]
            else:
                text = self.fetch_bytes(dir_url, timeout=timeout).decode('utf-8', errors='replace')
                if parsed.scheme in ('http', 'https'):
                    items = [
                        Path(h).name
                        for h in re.findall(r'href="([^"?#]+)"', text, flags=re.IGNORECASE)
                        if h and not h.endswith('/') and '/' not in h.strip('/')
                    ]
                else:
                    for line in text.splitlines():
                        parts = line.split()
                        if parts:
                            items.append(parts[-1])
        except Exception:
            items = []
        unique = list(dict.fromkeys(items))
        if unique:
            with self.lock:
                self.dir_cache[dir_url] = unique
        return unique
