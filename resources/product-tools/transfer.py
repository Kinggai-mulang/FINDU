"""Bounded parallel transfers with mirror racing, VPN split routing, rate limiting, and Hatanaka unpack."""
import gzip
import hashlib
import json
import os
import re
import shutil
import subprocess
import threading
import time
import uuid
import zlib
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import unquote, urlsplit

from atomic_io import dump as atomic_dump
from network_router import NetworkRouter, pride_download
from observations import sha
import products_io
from products_io import product_info, frame_name, covers

WHU_WEB = 'http://www.igs.gnsswhu.cn/index.php/igs'
WHU_WEB_DOWNLOAD = f'{WHU_WEB}/download?'
WHU_PORTAL_PREFIXES = (
    'WUM0MGXFIN', 'WUM0MGXRAP', 'WUM0MGXNRT',
    'COD0MGXFIN', 'IGS0OPSFIN', 'IGS0OPSRAP', 'IGS0OPSULT',
)
WHU_BRDC_PREFIXES = ('BRDC00IGS', 'BRDM00DLR')


def strip_archive_suffix(name: str) -> str:
    if name.lower().endswith('.gz'):
        return name[:-3]
    if name.endswith('.Z') or name.endswith('.z'):
        return name[:-2]
    return name


def plain_output_name(name: str) -> str:
    base = strip_archive_suffix(name)
    if base.lower().endswith('.crx'):
        suffix = '.RNX' if base.endswith('.CRX') else '.rnx'
        return base[:-4] + suffix
    if re.search(r'\.\d{2}[dD]$', base):
        return base[:-1] + ('O' if base.endswith('D') else 'o')
    return base


def is_hatanaka_name(name: str) -> bool:
    base = strip_archive_suffix(name)
    return base.lower().endswith('.crx') or bool(re.search(r'\.\d{2}[dD]$', base))


def unpack_whu_web_gzip(source, target):
    # The portal appends a ThinkPHP trace after a complete, CRC-checked gzip member.
    marker = b'<div id="think_page_trace"'
    decoder = zlib.decompressobj(31)
    with source.open('rb') as stream, target.open('wb') as out:
        while not decoder.eof:
            block = stream.read(65536)
            if not block:
                raise EOFError('武大官网返回的 gzip 文件不完整')
            try:
                out.write(decoder.decompress(block))
            except zlib.error as exc:
                raise ValueError('武大官网返回的 gzip 文件无效') from exc
        tail = decoder.unused_data + stream.read(max(0, len(marker) - len(decoder.unused_data)))
        if tail and not tail.startswith(marker):
            raise ValueError('武大官网返回的 gzip 文件含未知尾部数据')


def validate_aux_file(path: Path, kind: str) -> dict:
    size = path.stat().st_size
    if size < 64:
        raise ValueError(f'{kind} 文件过小或为空 ({size} B)')
    with path.open('rb') as stream:
        head = stream.read(4096)
    if head.lstrip().startswith((b'<!DOCTYPE', b'<html', b'<HTML')):
        raise ValueError('服务器返回了 HTML 错误页而非数据文件')
    if kind == 'obs':
        if b'COMPACT RINEX FORMAT' in head:
            raise ValueError('Hatanaka 压缩观测尚未展开为标准 RINEX O 文件')
        if b'RINEX VERSION' not in head or b'OBSERVATION' not in head.upper():
            raise ValueError('观测文件缺少有效 RINEX OBSERVATION 头')
    elif kind == 'erp':
        upper = head.upper()
        if not any(tok in upper for tok in (b'VERSION', b'EOP', b'ERP', b'MJD', b'XPOLE', b'UT1')):
            raise ValueError('ERP 文件缺少有效极移/世界时表头')
    return {'kind': kind, 'sha256': sha(path), 'bytes': size}


class Transfer:
    def __init__(self, cache, roots, fast_root, offline=False, timeout=60, attempts=2, router=None):
        self.cache = Path(cache).resolve()
        self.cache.mkdir(parents=True, exist_ok=True)
        self.fast_root = Path(fast_root)
        self.offline, self.timeout, self.attempts = offline, timeout, attempts
        self.curl = shutil.which('curl.exe' if os.name == 'nt' else 'curl')
        if not self.curl and not offline:
            raise ValueError('需要 curl；Windows 自带 curl.exe，或安装 curl 后重试')
        self.router = router or NetworkRouter(self.curl, offline=offline)
        self.index = {}
        self.lock = threading.Lock()
        self.results = {}
        self._whu_catalog_cache = {}
        # Search names only; never parse unrelated files or scan the whole repository by default.
        for root in dict.fromkeys([self.cache, *map(Path, roots)]):
            if not root.is_dir():
                continue
            for directory, dirs, files in os.walk(root):
                dirs[:] = [d for d in dirs if d not in ('.git', '__pycache__', '.partials', 'eph_cache', 'MYSQL', 'FAST')]
                for name in files:
                    lower = name.lower()
                    if lower.endswith(('.sp3', '.clk', '.bia', '.bsx', '.rnx', '.crx', '.nav', '.erp', '.atx', '.gz', '.z')) or re.search(r'\.\d{2}[do]$', lower):
                        self.index.setdefault(lower, []).append(Path(directory) / name)

    def probe_mirrors(self, timeout: float = 3.0) -> dict:
        return self.router.probe_mirrors(timeout=timeout)

    def _crx2rnx_executable(self) -> str | None:
        candidates = [
            self.fast_root / 'src/fast/bin/crx2rnx.exe',
            self.fast_root / 'src/win_bin/bin/crx2rnx.exe',
        ]
        if os.name == 'nt':
            found = next((p for p in candidates if p.is_file()), None)
            if found:
                return str(found)
        return shutil.which('crx2rnx') or shutil.which('CRX2RNX')

    def metadata(self, path, kind):
        if kind in ('obs', 'erp'):
            return validate_aux_file(Path(path), kind)
        digest = sha(path)
        info_path = self.cache / 'checks' / (digest + '.' + kind + '.json')
        if info_path.is_file():
            try:
                meta = json.loads(info_path.read_text(encoding='utf-8'))
            except (OSError, ValueError):
                meta = {}
            if meta.get('sha256') == digest and meta.get('kind') == kind and meta.get('validator_sha256') == sha(products_io.__file__):
                return meta
        meta = product_info(path, kind)
        info_path.parent.mkdir(exist_ok=True)
        with self.lock:
            try:
                atomic_dump(info_path, meta)
            except OSError as exc:
                meta['cacheWarning'] = '校验缓存暂不可写，已使用本次文件实际校验结果：' + str(exc)
        return meta

    def unpack(self, source, name, target, *, whu_web=False):
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_suffix(target.suffix + '.unpacking')
        crx_stage = target.with_suffix(target.suffix + '.crx_stage')
        try:
            stage_out = crx_stage if is_hatanaka_name(name) else temporary
            if whu_web and name.lower().endswith('.gz'):
                unpack_whu_web_gzip(source, stage_out)
            elif name.lower().endswith('.gz'):
                with gzip.open(source, 'rb') as f, stage_out.open('wb') as out:
                    shutil.copyfileobj(f, out)
            elif name.endswith('.Z'):
                executable = next(
                    (p for p in [self.fast_root / 'src/fast/bin/gzip.exe', self.fast_root / 'src/win_bin/bin/gzip.exe'] if os.name == 'nt' and p.is_file()),
                    None,
                )
                executable = str(executable) if executable else shutil.which('gzip')
                if not executable:
                    raise ValueError('缺少 FAST gzip，无法解压 .Z')
                with stage_out.open('wb') as out:
                    r = subprocess.run(
                        [executable, '-dc', str(source)],
                        stdout=out,
                        stderr=subprocess.PIPE,
                        timeout=self.timeout,
                        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
                    )
                if r.returncode:
                    raise ValueError('.Z 解压失败')
            else:
                shutil.copy2(source, stage_out)

            # Check whether Hatanaka Compact RINEX conversion is needed
            need_crx = stage_out == crx_stage
            if not need_crx and stage_out.is_file():
                with stage_out.open('rb') as probe:
                    if b'COMPACT RINEX FORMAT' in probe.read(256):
                        shutil.move(str(stage_out), str(crx_stage))
                        need_crx = True

            if need_crx:
                crx_exe = self._crx2rnx_executable()
                if not crx_exe:
                    raise ValueError('缺少 crx2rnx 工具，无法将 Hatanaka .crx 转换为标准 RINEX 观测文件')
                with crx_stage.open('rb') as crx_in, temporary.open('wb') as rnx_out:
                    r = subprocess.run(
                        [crx_exe, '-'],
                        stdin=crx_in,
                        stdout=rnx_out,
                        stderr=subprocess.PIPE,
                        timeout=max(30, self.timeout),
                        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
                    )
                if r.returncode != 0 or not temporary.is_file() or temporary.stat().st_size < 128:
                    err = r.stderr.decode('utf-8', errors='replace').strip()
                    raise ValueError(f'Hatanaka 转换失败：{err or r.returncode}')

            os.replace(temporary, target)
        finally:
            temporary.unlink(missing_ok=True)
            crx_stage.unlink(missing_ok=True)

    def close(self):
        self.router.close()

    def get(self, task):
        key = task['id']
        if not task.get('_retry'):
            with self.lock:
                if key in self.results:
                    return self.results[key]
        result = self._get(task)
        with self.lock:
            self.results[key] = result
        return result

    def _get(self, task):
        if task['kind'] == 'atx':
            from antenna_cache import fetch_antenna
            return fetch_antenna(self, task)
        return self._get_file(task)

    def validate_task(self, meta, task):
        if task.get('required_frame') and frame_name(meta['frame']) != task['required_frame']:
            raise ValueError('天线参考框架不匹配：' + str(meta['frame']) + ' / ' + task['required_frame'])
        window = task.get('observation_window')
        satellites = task.get('observed_satellites', [])
        if task['kind'] == 'atx' and window and satellites:
            start, end = map(datetime.fromisoformat, window)
            if not any(covers(meta['antenna_validity'].get(sv, []), start, end) for sv in satellites):
                raise ValueError('卫星天线标定有效期未覆盖所选观测；需更新 ANTEX，不能用接收机标定代替。')

    def _query_whu_catalog(self, endpoint: str, data_type: str, filename: str, sunday_str: str, end_str: str, gate, timeout: float):
        cache_key = (endpoint, data_type, filename, sunday_str, end_str)
        with self.lock:
            if cache_key in self._whu_catalog_cache:
                return self._whu_catalog_cache[cache_key]
        data = dict(type=data_type, filename=filename, start_time=sunday_str, end_time=end_str)
        args = [
            self.curl, '--silent', '--show-error', '--fail',
            '--noproxy', '*',
            '--connect-timeout', '4', '--max-time', str(timeout), '--max-filesize', '524288',
            '--header', 'Content-Type: application/json',
            '--data-raw', json.dumps(dict(data=data, start=0, limit=100)),
            endpoint,
        ]
        gate.acquire()
        try:
            result = subprocess.run(
                args,
                capture_output=True,
                timeout=timeout + 2,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            )
            catalog = json.loads(result.stdout) if result.returncode == 0 else None
            gate.record_outcome(result.returncode == 0, timed_out=(result.returncode == 28))
        except (OSError, subprocess.TimeoutExpired, ValueError):
            gate.record_outcome(False, timed_out=True)
            catalog = None
        finally:
            gate.release()
        rows = catalog.get('rows') if isinstance(catalog, dict) and catalog.get('result_code') == 0 else None
        if isinstance(rows, list):
            with self.lock:
                self._whu_catalog_cache[cache_key] = rows
            return rows
        return None

    def whu_web_downloads(self, task, errors):
        if not self.curl:
            return []
        is_brdc = task.get('kind') == 'nav' or task.get('dtype') == 'GCRE_brdc'
        prefix = task.get('prefix')
        if not is_brdc and prefix not in WHU_PORTAL_PREFIXES:
            return []
        gate = self.router.limiter.guard('www.igs.gnsswhu.cn')
        if gate.degraded:
            return []
        names = dict.fromkeys(Path(urlsplit(url).path).name for url in task['urls'])
        urls = {}
        timeout = min(self.timeout, 8)
        if is_brdc:
            endpoint = f'{WHU_WEB}/gbxlList'
            day_str = task.get('day')
            if not day_str:
                for name in names:
                    m = re.match(r'^BRD[CM0-9A-Z]+_[RS]_([0-9]{7})[0-9]{4}_', name)
                    if m:
                        day_str = str(datetime.strptime(m[1], '%Y%j').date())
                        break
            if not day_str:
                return []
            date = datetime.fromisoformat(day_str).date()
            sunday = date - timedelta(days=date.isoweekday() % 7)
            sunday_str, end_str = str(sunday), str(sunday + timedelta(days=7))
            for brdc_prefix in WHU_BRDC_PREFIXES:
                rows = self._query_whu_catalog(endpoint, 'gbxl', brdc_prefix, sunday_str, end_str, gate, timeout)
                if rows is None:
                    errors.append(dict(source=endpoint, status='network', message=f'武大官网广播星历目录查询失败：{brdc_prefix}'))
                    continue
                for row in rows:
                    if not isinstance(row, dict):
                        continue
                    name, year, record_id = row.get('filename'), str(row.get('year')), str(row.get('id'))
                    if (
                        isinstance(name, str)
                        and name in names
                        and name.startswith(f'{brdc_prefix}_')
                        and re.fullmatch(r'[0-9]{4}', year)
                        and re.fullmatch(r'[0-9]+', record_id)
                    ):
                        urls[name] = f'{WHU_WEB_DOWNLOAD}year={year}&id={record_id}'
            if not urls:
                errors.append(dict(source=endpoint, status='missing', message=f'武大官网目录未收录广播星历：{day_str}'))
            return [(urls[name], name) for name in names if name in urls]

        searches = set()
        for name in names:
            match = re.match(rf'^{prefix}_([0-9]{{7}})[0-9]{{4}}_', name)
            if match:
                searches.add(match[1])
        endpoint = f'{WHU_WEB}/jmxlList'
        for day in sorted(searches):
            date = datetime.strptime(day, '%Y%j').date()
            sunday = date - timedelta(days=date.isoweekday() % 7)
            rows = self._query_whu_catalog(endpoint, 'jmxl', prefix, str(sunday), str(sunday + timedelta(days=7)), gate, timeout)
            if rows is None:
                errors.append(dict(source=endpoint, status='network', message=f'武大官网目录查询失败：{prefix}'))
                continue
            for row in rows:
                if not isinstance(row, dict):
                    continue
                name, year, record_id = row.get('filename'), str(row.get('year')), str(row.get('id'))
                if (
                    isinstance(name, str)
                    and name in names
                    and name.startswith(f'{prefix}_')
                    and re.fullmatch(r'[0-9]{4}', year)
                    and re.fullmatch(r'[0-9]+', record_id)
                ):
                    urls[name] = f'{WHU_WEB_DOWNLOAD}year={year}&id={record_id}'
            if not any(name.startswith(f'{prefix}_{day}') for name in urls):
                errors.append(dict(source=endpoint, status='missing', message=f'武大官网目录未收录：{prefix}_{day}'))
        return [(urls[name], name) for name in names if name in urls]

    def _get_file(self, task):
        key = task['id']
        errors = []
        raw_urls = self.router.sort_urls(task['urls'])
        names = list(dict.fromkeys([*task.get('local_names', []), *[unquote(Path(urlsplit(u).path).name) for u in raw_urls]]))
        if task.get('_skip_local'):
            names = []
        for name in names:
            plain = plain_output_name(name)
            stripped = strip_archive_suffix(name)
            search_keys = list(dict.fromkeys([plain.lower(), stripped.lower(), name.lower()]))
            candidates = [c for k in search_keys for c in self.index.get(k, [])]
            for candidate in dict.fromkeys(candidates):
                try:
                    if candidate.suffix.lower() in ('.gz', '.z', '.crx') or is_hatanaka_name(candidate.name):
                        identity = sha(candidate) if task['kind'] == 'atx' else str(candidate)
                        target = self.cache / 'products' / hashlib.sha256(identity.encode()).hexdigest()[:16] / plain
                        if not target.is_file():
                            self.unpack(candidate, candidate.name, target)
                        meta = self.metadata(target, task['kind'])
                        path = target
                    else:
                        path = candidate
                        meta = self.metadata(path, task['kind'])
                    self.validate_task(meta, task)
                    return dict(id=task['id'], status='ok', origin='local', path=str(path), metadata=meta, errors=errors)
                except (OSError, ValueError, EOFError, subprocess.SubprocessError) as exc:
                    errors.append(dict(status='invalid', source=str(candidate), message=str(exc)))
        if self.offline or task.get('_local_only'):
            return dict(id=key, status='offline_miss', errors=errors)

        statuses = []
        pride_first = [u for u in raw_urls if urlsplit(u).hostname == 'bdspride.com']
        other_urls = [u for u in raw_urls if urlsplit(u).hostname != 'bdspride.com']

        def candidate_stream():
            for u in pride_first:
                yield u, unquote(Path(urlsplit(u).path).name)
            for u, n in self.whu_web_downloads(task, errors):
                yield u, n
            for u in other_urls:
                yield u, unquote(Path(urlsplit(u).path).name)

        for url, name in candidate_stream():
            parsed = urlsplit(url)
            host = (parsed.hostname or '').lower()
            whu_web = url.startswith(WHU_WEB_DOWNLOAD)
            if not name or name != Path(name).name or parsed.scheme not in ('http', 'https', 'ftp', 'ftps'):
                raise ValueError('下载地址或文件名无效')
            plain = plain_output_name(name)
            digest = hashlib.sha256(url.encode()).hexdigest()[:24]
            folder = self.cache / '.partials' / digest
            folder.mkdir(parents=True, exist_ok=True)
            partial = folder / 'payload.part'
            target = self.cache / 'products' / digest / plain
            if task.get('_refresh'):
                target = self.cache / 'products' / digest / uuid.uuid4().hex[:12] / plain
            if target.is_file():
                try:
                    meta = self.metadata(target, task['kind'])
                    self.validate_task(meta, task)
                    return dict(id=key, status='ok', origin='cache', source=url, path=str(target), metadata=meta, errors=errors)
                except (OSError, ValueError):
                    target = target.with_name('retry_' + plain)

            gate = self.router.limiter.guard(host)
            with self.router.lock:
                host_route = self.router.routes.get(host)
            host_dead = bool(host_route and not host_route.get('ok', True))
            if host_dead and ('missing' in statuses or any(e.get('status') == 'missing' for e in errors)):
                continue

            # Pre-check cached FTP/FTPS directory listing: skip absent files in 0ms without sending RETR!
            use_ftp_pool = parsed.scheme == 'ftp' or (host == 'bdspride.com' and parsed.scheme == 'ftps')
            if use_ftp_pool:
                present = self.router.ftp_dir_contains(url, timeout=min(15.0, float(self.timeout)))
                if present is False:
                    statuses.append('missing')
                    errors.append(dict(
                        source=url,
                        status='missing',
                        http_or_ftp='550',
                        attempt=1,
                        message='该镜像目录未收录此文件（目录预检确认）',
                        detail='',
                    ))
                    continue

            single_pass = bool(task.get('_single_pass'))
            max_attempts = 1 if (single_pass or host_dead or gate.is_degraded()) else self.attempts
            for attempt in range(max_attempts):
                if attempt > 0:
                    time.sleep(min(4.0, 0.7 * attempt))
                headers = folder / 'response.headers'
                previous = task.get('_previous', {})

                # Path A: Persistent FTP/FTPS session pool (reuses 1-2 warm connections per host, avoids IP login bans)
                if use_ftp_pool:
                    if single_pass and gate.is_degraded():
                        statuses.append('rate_limited')
                        errors.append(dict(
                            source=url,
                            status='rate_limited',
                            http_or_ftp='421',
                            attempt=attempt + 1,
                            message=f'{host} 正在冷却退避，已延后至补漏轮次',
                            detail='',
                        ))
                        break
                    eff_ftp_to = min(30.0, float(self.timeout)) if (host_dead or gate.is_degraded()) else float(self.timeout)
                    gate.acquire()
                    try:
                        ok, code, err_detail = self.router.ftp_download(url, partial, timeout=eff_ftp_to)
                        gate.record_outcome(ok, code=code, timed_out=(code == '000'))
                    finally:
                        gate.release()
                    r_ok = ok
                    r_rc = 0 if ok else (78 if code == '550' else 67 if code == '530' else 28)
                else:
                    # Path B: curl with smart direct/proxy routing & anti-ban rate limiting
                    # Dead/degraded hosts already get a short --connect-timeout so unreachable hosts fail fast;
                    # once connected, allow enough time for multi-MB BRDC/SP3 files instead of killing them at 6s.
                    conn_to = self.router.host_Connect_timeout(host, self.timeout)
                    eff_max_time = min(25, self.timeout) if (host_dead or gate.degraded) else self.timeout
                    args = [
                        self.curl, '--silent', '--show-error', '--location', '--fail',
                        '--connect-timeout', f'{conn_to:.1f}', '--max-time', str(eff_max_time),
                        '--speed-limit', '1024', '--speed-time', '10',
                        '--continue-at', '-', '--output', str(partial), '--write-out', '%{http_code}',
                        *self.router.route_args(url, attempt),
                    ]
                    if not whu_web:
                        args.append('--netrc-optional')
                    actual_url = url
                    if parsed.scheme == 'ftps' and host != 'bdspride.com':
                        actual_url = 'ftp' + url[4:]
                        args.append('--ssl-reqd')
                    if task['kind'] == 'atx':
                        args.extend(['--dump-header', str(headers)])
                        if previous.get('source') == url:
                            for field, hname in [('etag', 'If-None-Match'), ('last_modified', 'If-Modified-Since')]:
                                value = previous.get(field)
                                if value and '\r' not in value and '\n' not in value:
                                    args.extend(['--header', hname + ': ' + value])
                    args.append(actual_url)
                    r = None
                    code = ''
                    err_detail = ''
                    for resume_round in range(2):
                        gate.acquire()
                        try:
                            r = subprocess.run(
                                args,
                                stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE,
                                timeout=eff_max_time + 5,
                                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
                            )
                            code = r.stdout.decode('ascii', errors='ignore').strip()[-3:]
                            err_detail = r.stderr.decode('utf-8', errors='replace').strip()
                            gate.record_outcome(
                                r.returncode == 0,
                                code=code,
                                timed_out=(r.returncode == 28),
                            )
                        except subprocess.TimeoutExpired:
                            r, code, err_detail = None, '000', '传输超时'
                            gate.record_outcome(False, code='000', timed_out=True)
                        finally:
                            gate.release()
                        if r is not None and (r.returncode == 33 or code == '416') and resume_round == 0:
                            partial.unlink(missing_ok=True)
                            continue
                        break
                    r_ok = r is not None and r.returncode == 0
                    r_rc = r.returncode if r is not None else 28

                if r_ok:
                    if host_dead:
                        self.router.mark_host_alive(host)
                    try:
                        response = {}
                        if task['kind'] == 'atx' and headers.is_file():
                            for line in headers.read_text(encoding='iso-8859-1').splitlines():
                                if line.startswith('HTTP/'):
                                    response = {}
                                elif ':' in line:
                                    field, value = line.split(':', 1)
                                    if field.lower() in ('etag', 'last-modified'):
                                        response[field.lower().replace('-', '_')] = value.strip()
                        if code == '304':
                            if previous.get('source') != url or not previous.get('path'):
                                raise ValueError('服务器返回 304，但没有对应的可用天线缓存')
                            old = Path(previous['path'])
                            meta = self.metadata(old, task['kind'])
                            self.validate_task(meta, task)
                            if meta['sha256'] != previous['sha256']:
                                raise ValueError('天线缓存内容已改变，不能接受 304')
                            partial.unlink(missing_ok=True)
                            return dict(
                                id=key,
                                status='ok',
                                origin='cache',
                                source=url,
                                path=str(old),
                                metadata=meta,
                                response={**{k: previous[k] for k in ('etag', 'last_modified') if k in previous}, **response},
                                revalidated=True,
                                errors=errors,
                            )
                        if not partial.is_file() or not partial.stat().st_size:
                            raise ValueError('服务器返回空文件')
                        self.unpack(partial, name, target, whu_web=whu_web)
                        meta = self.metadata(target, task['kind'])
                        self.validate_task(meta, task)
                        partial.unlink(missing_ok=True)
                        with self.lock:
                            self.index.setdefault(plain.lower(), []).append(target)
                        return dict(
                            id=key,
                            status='ok',
                            origin='download',
                            source=url,
                            path=str(target),
                            metadata=meta,
                            errors=errors,
                            **({'response': response} if task['kind'] == 'atx' else {}),
                        )
                    except (OSError, ValueError, EOFError, subprocess.SubprocessError) as exc:
                        statuses.append('invalid')
                        errors.append(dict(source=url, status='invalid', message=str(exc)))
                        partial.unlink(missing_ok=True)
                        if target.is_file():
                            rejected = self.cache / 'rejected' / digest / plain
                            rejected.parent.mkdir(parents=True, exist_ok=True)
                            os.replace(target, rejected)
                            errors[-1]['retained'] = str(rejected)
                        break

                status = 'network'
                if code in ('404', '410', '550') or r_rc == 78:
                    status = 'missing'
                elif code in ('401', '403', '530') or r_rc == 67:
                    status = 'authentication'
                elif code in ('421', '429', '503'):
                    status = 'rate_limited'
                if r_rc == 33 or code == '416':
                    partial.unlink(missing_ok=True)
                msg = (
                    '源端需认证，已自动跳过切换免登录镜像'
                    if status == 'authentication'
                    else '该镜像尚未发布此文件'
                    if status == 'missing'
                    else f'站点繁忙限流 ({code})，已自动退避并切换镜像'
                    if status == 'rate_limited'
                    else f'连接或传输异常 ({code or r_rc})，自动重试或切换备用源'
                )
                errors.append(dict(source=url, status=status, http_or_ftp=code, attempt=attempt + 1, message=msg, detail=err_detail[:120] if err_detail else ''))
                statuses.append(status)
                if status in ('missing', 'authentication', 'rate_limited'):
                    # Do not hammer the same mirror on 404/401/421; fail over to next mirror immediately!
                    break

        status = (
            'authentication'
            if statuses and set(statuses) == {'authentication'}
            else 'missing'
            if statuses and set(statuses) <= {'missing', 'authentication'}
            else 'invalid'
            if 'invalid' in statuses and 'network' not in statuses and 'rate_limited' not in statuses
            else 'rate_limited'
            if statuses and set(statuses) <= {'rate_limited', 'missing'}
            else 'network'
        )
        return dict(id=key, status=status, errors=errors)
