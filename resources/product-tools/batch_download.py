"""Fault-isolated batch product downloader, batch multi-station observation downloader, and shared-product batch OPT builder."""
import os
import re
import shutil
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta
from pathlib import Path

from atomic_io import atomic_text, dump
from observations import inspect as inspect_obs, sha
import prepare as core
from products_io import assemble, check_bundle, frame_name, product_info
from sources import BUNDLES, KINDS, Sources, gps_week_and_doy, resolve_station_obs_urls

ROOT = Path(__file__).resolve().parent


def date_range(start_str: str, end_str: str, max_days: int = 366) -> list[str]:
    start = date.fromisoformat(start_str)
    end = date.fromisoformat(end_str)
    if end < start:
        raise ValueError('结束日期不能早于开始日期')
    span = (end - start).days + 1
    if span > max_days:
        raise ValueError(f'单次批量日期跨度最多 {max_days} 天（当前选择了 {span} 天），请按年分段下载')
    return [(start + timedelta(days=i)).isoformat() for i in range(span)]


def archive_destination(base_root: Path, day: str, source_path: Path, target_name: str | None = None) -> Path:
    when = datetime.fromisoformat(day)
    _, _, yyyy, doy = gps_week_and_doy(when)
    dest_dir = base_root / yyyy / doy
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / (target_name or source_path.name)
    if dest.resolve() != source_path.resolve():
        tmp = dest.with_suffix(dest.suffix + '.copytmp')
        try:
            shutil.copy2(source_path, tmp)
            os.replace(tmp, dest)
        finally:
            tmp.unlink(missing_ok=True)
    return dest


def copy_atomic(source_path: Path, dest: Path) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and dest.resolve() == source_path.resolve():
        return dest
    tmp = dest.with_suffix(dest.suffix + '.copytmp')
    try:
        shutil.copy2(source_path, tmp)
        os.replace(tmp, dest)
    finally:
        tmp.unlink(missing_ok=True)
    return dest


def _write_progress(work_dir: Path, mirror_health: dict, all_transfers: dict, phase: dict | None = None):
    try:
        compact = {
            k: {field: t[field] for field in ('id', 'status', 'origin', 'path', 'savedPath', 'source', 'errors', 'warnings') if field in t}
            for k, t in all_transfers.items()
        }
        payload = {'mirrorHealth': mirror_health, 'transfers': compact}
        if phase is not None:
            payload['phase'] = phase
        dump(work_dir / 'progress.json', payload)
    except OSError:
        pass


def write_shared_station_opt(
    template_text: str,
    opt_path: Path,
    result_dir: Path,
    observation: dict,
    files: dict[str, Path],
    systems: list[str],
    mode: str,
    motion: str,
    station: str,
    day: str,
    bundle_id: str,
    extra_warnings: list[str] | None = None,
) -> str:
    """Write a per-station IPSPOS .opt referencing a single shared read-only products/ directory."""
    result_dir.mkdir(parents=True, exist_ok=True)
    rover = Path(observation['path'])
    paths = [str(rover), str(result_dir), *map(str, files.values())]
    if any(any(v in p for v in (';', '\n', '\r')) for p in paths):
        raise ValueError('IPSPOS 配置路径不能包含分号或换行')
    interval = observation.get('interval_s')
    if not interval or interval <= 0:
        raise ValueError('无法可靠识别观测采样间隔，暂不生成可运行配置')

    values = dict(
        GNSS_PMode='2',
        GNSS_Dynamics='STATIC' if motion == 'static' else 'DEFAULT',
        GNSS_ObsQuality='DEFAULT',
        GNSS_Domain='DEFAULT',
        GNSS_Environment='DEFAULT',
        GNSS_SatSYS='|'.join({'G': 'SYSGPS', 'E': 'SYSGAL', 'C': 'SYSBDS', 'R': 'SYSGLO', 'J': 'SYSQZS'}[s] for s in systems),
        GNSS_ARMode='2' if mode == 'ar' else '0',
        GNSS_bUsePPPAntenna='ON',
        GNSS_FilePath=str(result_dir),
        GNSS_RoveFile=str(rover),
        GNSS_NaviFile=str(files.get('nav', '')),
        GNSS_SP3File=str(files['sp3']),
        GNSS_CLKFile=str(files['clk']),
        GNSS_BIAFile=str(files.get('bia', '')),
        GNSS_ATXFile=str(files.get('atx', '')),
        GNSS_RefFile='',
        GNSS_ProductFile='',
        GNSS_BIASFile='',
        GNSS_BaseFile='',
        GNSS_ProductType='SSR',
        GNSS_bOutputLOG='ON',
        GNSS_bOutputNMEA='OFF',
        GNSS_bOutputULog='OFF',
        GNSS_RoveSampleTime=f'{interval:g}',
    )
    lines = [
        '# 由 FINDU 批量数据模块生成；多测站共用 products/ 只读精密产品，独立读取 obs/ 测站观测。\n',
        f'# 测站：{station}（{day}） · 产品方案：{bundle_id} · {motion} · PPP-{mode.upper()}。\n',
        '# 其余算法参数继承 FINDU 1.0 模板（IPSPOS BetaV0.632）；默认输出 Log=5。\n',
    ]
    seen = set()
    for line in template_text.splitlines(True):
        m = re.match(r'\s*(GNSS_\w+)\s*=', line)
        if m and m[1] in ('GNSS_HASFile', 'GNSS_bUsePPPOSB', 'GNSS_bAddTropGrad'):
            continue
        if m and m[1] in values:
            key = m[1]
            if key not in seen:
                lines.append(f'{key} = {values[key]};\n')
                seen.add(key)
        elif m:
            lines.append(line if line.endswith('\n') else line + '\n')
        elif line.startswith('#') and not any(s in line for s in ('golden', 'BAUT', 'IPS_MASTER', 'Run from', 'Regression')):
            lines.append(line if line.endswith('\n') else line + '\n')
    for key, val in values.items():
        if key not in seen:
            lines.append(f'{key} = {val};\n')
    if extra_warnings:
        lines.append('\n# 配套说明：\n')
        for w in extra_warnings:
            lines.append('# ' + w.replace('\n', ' ') + '\n')
    opt_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_text(opt_path, ''.join(lines))
    return str(opt_path)


def run_batch_products(request: dict, work_dir: Path, fast_root: Path) -> int:
    from findyou_products import configure

    configure({
        'antennaPath': request.get('antennaPath', ''),
        'downloadAntenna': bool(request.get('downloadAntenna', True)),
        'switchSource': bool(request.get('switchSource', True)),
    })
    days = date_range(request['startDate'], request['endDate'])
    centers = request.get('centers') or ['WHU']
    grade = request.get('grade') or 'rapid'
    raw_types = request.get('productTypes') or ['sp3', 'clk', 'bia', 'nav']
    wanted = {t.lower().replace('osb', 'bia').replace('brdc', 'nav') for t in raw_types}
    archive_root = Path(request['outputRoot']).resolve() if request.get('outputRoot') else (work_dir.parent / 'files')
    archive_root.mkdir(parents=True, exist_ok=True)
    local_roots = [request['localRoot']] if request.get('localRoot') else []
    local_roots.append(str(archive_root))

    sources = Sources(ROOT, fast_root)
    transfer = core.Transfer(
        request['cache'],
        local_roots,
        fast_root,
        offline=bool(request.get('offline', False)),
        timeout=int(request.get('timeout', 45)),
        attempts=int(request.get('attempts', 2)),
    )
    mirror_health = transfer.probe_mirrors(timeout=min(5.0, float(request.get('timeout', 45))))

    tasks: dict[str, dict] = {}
    skipped: list[dict] = []

    for day in days:
        if 'nav' in wanted:
            tid = f'BRDC:{day}'
            tasks[tid] = dict(
                id=tid,
                kind='nav',
                day=day,
                dtype='GCRE_brdc',
                prefix=None,
                urls=sources.urls('GCRE_brdc', day),
            )
        for center in centers:
            candidate_grades = ['final', 'rapid', 'ultra'] if grade == 'best' else [grade]
            chosen_bundle = None
            for g in candidate_grades:
                b = BUNDLES.get(f'{center}_{g.upper()}')
                if b:
                    chosen_bundle = (g, b)
                    break
            if not chosen_bundle:
                skipped.append({'bundle': f'{center}_{grade.upper()}', 'reason': f'{center} 无 {grade} 等级目录方案'})
                continue
            eff_grade, bundle = chosen_bundle
            prefix = bundle['prefix']
            for idx, kind in enumerate(KINDS):
                if kind not in wanted:
                    continue
                dtype = bundle['types'][idx]
                if not dtype:
                    if day == days[0]:
                        skipped.append({'bundle': f'{center}_{eff_grade.upper()}', 'reason': f'{prefix} 无配套 {kind.upper()} 产品入口'})
                    continue
                urls = sources.urls(dtype, day, prefix)
                if not urls:
                    continue
                tid = f'{prefix}_{kind.upper()}:{day}'
                tasks[tid] = dict(id=tid, kind=kind, day=day, dtype=dtype, prefix=prefix, urls=urls)
            if 'erp' in wanted:
                erp_prefix, erp_urls = sources.erp_urls(center, eff_grade, day)
                if erp_urls:
                    tid = f'{erp_prefix}_ERP:{day}'
                    tasks[tid] = dict(id=tid, kind='erp', day=day, dtype='ERP', prefix=erp_prefix, urls=erp_urls)

    if not tasks:
        raise ValueError('所选分析中心、等级与产品类型组合没有可下载条目')

    dump(work_dir / 'plan.json', {'jobKind': 'batch_products', 'archiveRoot': str(archive_root), 'days': days, 'tasks': tasks})
    all_transfers: dict[str, dict] = {}
    _write_progress(
        work_dir,
        mirror_health,
        all_transfers,
        phase={
            'stage': 'downloading_products',
            'title': f'正在并发测速并批量下载产品（0 / {len(tasks)}）',
            'detail': '多源自动优选最快可用镜像，单条目失败自动隔离。',
            'done': 0,
            'total': len(tasks),
        },
    )

    def fetch_one(task: dict, single_pass: bool = True, is_retry: bool = False) -> dict:
        eff_task = {**task, '_single_pass': single_pass, '_retry': is_retry}
        res = dict(transfer.get(eff_task))
        if res.get('status') == 'ok' and res.get('path'):
            saved = archive_destination(archive_root, task['day'], Path(res['path']))
            res['savedPath'] = str(saved)
        return res

    def _split_counts() -> tuple[int, int, int, int]:
        ok_c = sum(1 for t in all_transfers.values() if t.get('status') == 'ok')
        miss_c = sum(1 for t in all_transfers.values() if t.get('status') in ('missing', 'authentication'))
        inv_c = sum(1 for t in all_transfers.values() if t.get('status') == 'invalid')
        net_c = len(all_transfers) - ok_c - miss_c - inv_c
        return ok_c, miss_c, inv_c, net_c

    workers = max(1, min(8, int(request.get('workers', 4))))
    attempts = int(request.get('attempts', 2))
    offline = bool(request.get('offline', False))
    try:
        # Phase 1: Fast pass — each candidate mirror gets 1 attempt; unreachable/throttled items yield immediately
        # so healthy files finish without stalling the queue.
        last_flush = 0.0
        with ThreadPoolExecutor(max_workers=workers) as pool:
            future_map = {pool.submit(fetch_one, t, True, False): k for k, t in tasks.items()}
            for fut in as_completed(future_map):
                key = future_map[fut]
                try:
                    all_transfers[key] = fut.result()
                except Exception as exc:
                    all_transfers[key] = {'id': key, 'status': 'network', 'errors': [{'status': 'network', 'source': key, 'message': str(exc)}]}
                processed = len(all_transfers)
                ok_now, miss_now, inv_now, net_now = _split_counts()
                print(f'{key}: {all_transfers[key]["status"]}', file=sys.stderr, flush=True)
                now = time.monotonic()
                if processed == len(tasks) or (now - last_flush) >= 0.25:
                    last_flush = now
                    parts = [f'成功 {ok_now}']
                    if miss_now:
                        parts.append(f'源端无数据 {miss_now}')
                    if inv_now:
                        parts.append(f'源端空/无效 {inv_now}')
                    if net_now:
                        parts.append(f'待补漏 {net_now}')
                    _write_progress(
                        work_dir,
                        mirror_health,
                        all_transfers,
                        phase={
                            'stage': 'downloading_products',
                            'title': f'阶段 1/2 · 并发下载产品（已处理 {processed} / {len(tasks)}）',
                            'detail': ' · '.join(parts) + '；单文件异常自动让路，不阻塞后续条目。',
                            'done': processed,
                            'total': len(tasks),
                        },
                    )

        # Phase 2: Gentle tail retry — retry ONLY transient network / rate_limited failures once at low concurrency.
        # Confirmed `missing` items (404/550 / directory pre-check absent) are NEVER retried.
        retry_keys = [
            k for k, t in all_transfers.items()
            if t.get('status') in ('network', 'rate_limited')
        ]
        if retry_keys and attempts > 1 and not offline:
            has_rate_limit = any(all_transfers[k].get('status') == 'rate_limited' for k in retry_keys)
            if has_rate_limit:
                time.sleep(3.0)
            transfer.router.limiter.reset_degraded()
            retry_workers = max(1, min(2, workers))
            retry_done = 0
            _write_progress(
                work_dir,
                mirror_health,
                all_transfers,
                phase={
                    'stage': 'retrying_products',
                    'title': f'阶段 2/2 · 低并发温和补漏网络异常项（0 / {len(retry_keys)}）',
                    'detail': f'仅对 {len(retry_keys)} 项网络/限流失败条目补漏，跳过已确认无数据的条目。',
                    'done': 0,
                    'total': len(retry_keys),
                },
            )
            last_flush = 0.0
            with ThreadPoolExecutor(max_workers=retry_workers) as pool:
                future_map = {pool.submit(fetch_one, tasks[k], True, True): k for k in retry_keys}
                for fut in as_completed(future_map):
                    key = future_map[fut]
                    retry_done += 1
                    try:
                        all_transfers[key] = fut.result()
                    except Exception as exc:
                        all_transfers[key] = {'id': key, 'status': 'network', 'errors': [{'status': 'network', 'source': key, 'message': str(exc)}]}
                    print(f'[retry] {key}: {all_transfers[key]["status"]}', file=sys.stderr, flush=True)
                    now = time.monotonic()
                    if retry_done == len(retry_keys) or (now - last_flush) >= 0.25:
                        last_flush = now
                        ok_now, miss_now, inv_now, net_now = _split_counts()
                        _write_progress(
                            work_dir,
                            mirror_health,
                            all_transfers,
                            phase={
                                'stage': 'retrying_products',
                                'title': f'阶段 2/2 · 低并发温和补漏网络异常项（{retry_done} / {len(retry_keys)}）',
                                'detail': f'累计成功 {ok_now} · 源端无数据 {miss_now + inv_now} · 剩余网络异常 {net_now}。',
                                'done': retry_done,
                                'total': len(retry_keys),
                            },
                        )
    finally:
        transfer.close()

    ok_count, missing_count, invalid_count, network_count = _split_counts()
    failed_count = len(tasks) - ok_count
    ready = ok_count == len(tasks) and len(tasks) > 0
    manifest = {
        'jobKind': 'batch_products',
        'ready': ready,
        'archiveRoot': str(archive_root),
        'counts': {
            'total': len(tasks),
            'ok': ok_count,
            'missing': missing_count,
            'invalid': invalid_count,
            'network': network_count,
            'failed': failed_count,
        },
        'results': [],
        'skipped': skipped,
        'execution': {'progressWarnings': []},
    }
    dump(work_dir / 'manifest.json', manifest)
    dump(work_dir.parent / 'outcome.json', {'status': 'ready' if ready else 'incomplete', 'counts': manifest['counts'], 'archiveRoot': str(archive_root)})
    return 0 if ready else 3


def prepare_shared_post_opts(
    request: dict,
    work_dir: Path,
    fast_root: Path,
    archive_root: Path,
    transfer,
    mirror_health: dict,
    tasks: dict[str, dict],
    all_transfers: dict[str, dict],
    ok_items: list[tuple[str, dict]],
    workers: int,
) -> tuple[list[dict], list[dict], int]:
    """Download & assemble daily products ONCE into <archive_root>/products/, then generate per-station OPTs in <archive_root>/opts/."""
    products_root = archive_root / 'products'
    opts_root = archive_root / 'opts'
    results_root = archive_root / 'results'
    products_root.mkdir(parents=True, exist_ok=True)
    opts_root.mkdir(parents=True, exist_ok=True)

    template_path = (ROOT / 'opt/IPSPOS.opt').resolve()
    template_text = template_path.read_text(encoding='utf-8-sig')
    sources = Sources(ROOT, fast_root)

    centers = list(dict.fromkeys(request.get('centers') or ['WHU']))
    grade = request.get('grade') or 'rapid'
    mode = request.get('mode') or 'ar'
    motion = request.get('motion') or 'static'
    orbit_margin = 900
    clock_margin = 30

    skipped_notes: list[dict] = []
    opt_results: list[dict] = []

    # Step 2a: Parallel RINEX observation header & window inspection
    _write_progress(
        work_dir,
        mirror_health,
        all_transfers,
        phase={
            'stage': 'inspecting_observations',
            'title': f'阶段 2/3 · 正在解析已下载测站的观测时段与频点（0 / {len(ok_items)}）',
            'detail': '正在并发校验解压后的标准 RINEX 观测数据，准备汇总全天共用精密产品清单…',
            'done': 0,
            'total': len(ok_items),
        },
    )

    valid_obs: list[tuple[str, dict, dict]] = []
    inspect_workers = max(1, min(8, os.cpu_count() or 4))

    def _inspect_one(kv: tuple[str, dict]):
        key, item = kv
        meta = tasks[key]
        obs_info = inspect_obs(item['savedPath'], ROOT, date=meta['day'])
        return key, meta, obs_info

    done_inspect = 0
    with ThreadPoolExecutor(max_workers=inspect_workers) as pool:
        futs = {pool.submit(_inspect_one, kv): kv for kv in sorted(ok_items, key=lambda kv: kv[0])}
        for fut in as_completed(futs):
            key, item = futs[fut]
            meta = tasks[key]
            done_inspect += 1
            try:
                valid_obs.append(fut.result())
            except Exception as exc:
                msg = str(exc)
                if 'RINEX 4' in msg:
                    skipped_notes.append({
                        'bundle': f"{meta['station']} · {meta['day']}",
                        'reason': f"{meta['station']} ({meta['day']})：观测已解压保存至 obs/，但该站为 RINEX 4 格式（当前解算器仅读取 RINEX 3），已自动跳过生成 OPT",
                    })
                else:
                    opt_results.append({
                        'id': f"{meta['station']}_{meta['day']}",
                        'bundle': f"{meta['station']} · {meta['day']}",
                        'status': 'failed',
                        'check': {'errors': [f'观测识别未通过：{msg}'], 'warnings': []},
                    })
            if done_inspect == len(ok_items) or done_inspect % 4 == 0:
                _write_progress(
                    work_dir,
                    mirror_health,
                    all_transfers,
                    phase={
                        'stage': 'inspecting_observations',
                        'title': f'阶段 2/3 · 正在解析测站观测时段与频点（{done_inspect} / {len(ok_items)}）',
                        'detail': f'已校验 {len(valid_obs)} 个可用 RINEX 3 测站，所有测站将共用同一份精密产品。',
                        'done': done_inspect,
                        'total': len(ok_items),
                    },
                )

    valid_obs.sort(key=lambda row: row[0])
    if not valid_obs:
        return opt_results, skipped_notes, 0

    # Step 2b: Plan & download shared products ONCE across all stations!
    obs_by_day: dict[str, list[tuple[str, dict, dict]]] = {}
    for row in valid_obs:
        obs_by_day.setdefault(row[1]['day'], []).append(row)

    all_starts = [datetime.fromisoformat(o['start']) for _, _, o in valid_obs]
    all_ends = [datetime.fromisoformat(o['end']) for _, _, o in valid_obs]
    overall_start = min(all_starts).isoformat()
    overall_end = max(all_ends).isoformat()
    overall_sats = sorted({sv for _, _, o in valid_obs for sv in o['satellites'] if sv and sv[0] in 'GRECJ'})

    product_tasks: dict[str, dict] = {}
    day_plans: dict[str, dict] = {}

    def register_prod_task(kind: str, d: str, dtype: str, prefix: str | None = None) -> str:
        tid = f'{dtype}:{d}'
        if tid not in product_tasks:
            product_tasks[tid] = dict(
                id=tid,
                kind=kind,
                day=d,
                dtype=dtype,
                prefix=prefix,
                urls=sources.urls(dtype, d, prefix),
            )
        return tid

    first_day = sorted(obs_by_day)[0]
    default_atx_id = register_prod_task('atx', first_day, 'MGEX_IGS20_atx')
    product_tasks[default_atx_id].update(
        local_names=['igs20.atx', 'antenna.atx'],
        required_frame='IGS20',
        observation_window=[overall_start, overall_end],
        observed_satellites=overall_sats,
    )

    initial_task_ids: list[str] = [default_atx_id]

    for day, rows in sorted(obs_by_day.items()):
        min_start = min(datetime.fromisoformat(o['start']) for _, _, o in rows)
        max_end = max(datetime.fromisoformat(o['end']) for _, _, o in rows)
        primary_days = set(core.days(min_start, max_end))
        nav_ids = [register_prod_task('nav', d, 'GCRE_brdc') for d in sorted(primary_days)]
        initial_task_ids.extend(nav_ids)

        center_candidates: dict[str, list[dict]] = {}
        for center in centers:
            cand_grades = ['final', 'rapid', 'ultra'] if grade == 'best' else [grade]
            cands = []
            for g in cand_grades:
                bkey = f'{center}_{g.upper()}'
                bundle = BUNDLES.get(bkey)
                if not bundle or (mode == 'ar' and not bundle['types'][2]):
                    if grade != 'best':
                        skipped_notes.append({'bundle': bkey, 'reason': f'{bkey} 无完整配套产品目录方案'})
                    continue
                kind_tasks: dict[str, list[tuple[str, str, bool]]] = {'sp3': [], 'clk': [], 'bia': []}
                for kind, dtype in zip(KINDS, bundle['types']):
                    if kind == 'bia' and mode != 'ar':
                        continue
                    if not dtype:
                        continue
                    margin = orbit_margin if kind == 'sp3' else clock_margin if kind == 'clk' else 0
                    span_days = core.days(min_start - timedelta(seconds=margin), max_end + timedelta(seconds=margin))
                    for d in span_days:
                        tid = register_prod_task(kind, d, dtype, bundle['prefix'])
                        is_primary = d in primary_days
                        kind_tasks[kind].append((tid, d, is_primary))
                cands.append({'id': bkey, 'grade': g, 'kind_tasks': kind_tasks})
            if cands:
                # Pre-fetch the top priority candidate for each center concurrently; fallback grades fetched on demand
                for entries in cands[0]['kind_tasks'].values():
                    initial_task_ids.extend(tid for tid, _, _ in entries)
            center_candidates[center] = cands

        day_plans[day] = {
            'primary_days': primary_days,
            'nav_ids': nav_ids,
            'center_candidates': center_candidates,
        }

    prod_transfers: dict[str, dict] = {}

    def fetch_product_ids(ids: list[str]):
        todo = [tid for tid in dict.fromkeys(ids) if tid not in prod_transfers]
        if not todo:
            return
        total_now = len(prod_transfers) + len(todo)
        _write_progress(
            work_dir,
            mirror_health,
            all_transfers,
            phase={
                'stage': 'downloading_products',
                'title': f'阶段 2/3 · 正在下载并校验多站共用精密产品（{len(prod_transfers)} / {total_now}）',
                'detail': '星历、天线、轨道、钟差与相位 OSB 全天仅下载一份，供所有测站共享读取…',
                'done': len(prod_transfers),
                'total': total_now,
            },
        )
        with ThreadPoolExecutor(max_workers=max(1, min(6, workers))) as pool:
            fmap = {pool.submit(transfer.get, product_tasks[tid]): tid for tid in todo}
            for fut in as_completed(fmap):
                tid = fmap[fut]
                try:
                    prod_transfers[tid] = fut.result()
                except Exception as exc:
                    prod_transfers[tid] = {'id': tid, 'status': 'network', 'errors': [{'message': str(exc)}]}
                done_p = len(prod_transfers)
                print(f'[shared-product] {tid}: {prod_transfers[tid]["status"]}', file=sys.stderr, flush=True)
                _write_progress(
                    work_dir,
                    mirror_health,
                    all_transfers,
                    phase={
                        'stage': 'downloading_products',
                        'title': f'阶段 2/3 · 正在下载并校验多站共用精密产品（{done_p} / {total_now}）',
                        'detail': f'已完成 {tid}（{prod_transfers[tid]["status"]}）；多站共用同一份只读产品目录 products/。',
                        'done': done_p,
                        'total': total_now,
                    },
                )

    # Clear any host degradation/cooldown accumulated during 100+ OBS downloads so critical
    # shared products (BRDC nav, SP3, CLK, OSB, ATX) get full-timeout attempts.
    if hasattr(transfer, 'router') and hasattr(transfer.router, 'limiter'):
        transfer.router.limiter.reset_degraded()

    fetch_product_ids(initial_task_ids)

    # Broadcast navigation (GCRE_brdc) is mandatory for RINEX post-processing in IPSPOS;
    # if any nav day hit a transient network error, reset gates and retry once.
    failed_nav_ids = [
        tid for tid in initial_task_ids
        if product_tasks.get(tid, {}).get('kind') == 'nav'
        and prod_transfers.get(tid, {}).get('status') == 'network'
    ]
    if failed_nav_ids and not transfer.offline:
        time.sleep(2.0)
        if hasattr(transfer, 'router') and hasattr(transfer.router, 'limiter'):
            transfer.router.limiter.reset_degraded()
        for tid in failed_nav_ids:
            prod_transfers.pop(tid, None)
        fetch_product_ids(failed_nav_ids)

    # Assemble & parse shared products ONCE per day/bundle into <archive_root>/products/
    shared_atx_cache: dict[str, tuple[Path, dict, list[str]]] = {}
    shared_bundles: dict[tuple[str, str], dict] = {}
    shared_saved_files: set[str] = set()

    def ensure_shared_atx(frame: str) -> tuple[Path | None, dict | None, list[str]]:
        if frame in shared_atx_cache:
            p, m, w = shared_atx_cache[frame]
            return p, m, w
        if frame == 'IGS20':
            tid = default_atx_id
        else:
            tid = register_prod_task('atx', first_day, 'MGEX_IGS14_atx')
            product_tasks[tid].update(
                local_names=['igs14.atx', 'antenna.atx'],
                required_frame=frame,
                observation_window=[overall_start, overall_end],
                observed_satellites=overall_sats,
            )
            fetch_product_ids([tid])
        tr = prod_transfers.get(tid, {})
        if tr.get('status') != 'ok' or not tr.get('path'):
            return None, None, [e.get('message', '') for e in tr.get('errors', []) if e.get('message')]
        atx_name = 'igs20.atx' if frame == 'IGS20' else 'igs14.atx'
        dest = copy_atomic(Path(tr['path']), products_root / atx_name)
        shared_saved_files.add(str(dest))
        info = product_info(dest, 'atx')
        warns = list(tr.get('warnings', []))
        shared_atx_cache[frame] = (dest, info, warns)
        return dest, info, warns

    for day, dplan in sorted(day_plans.items()):
        when = datetime.fromisoformat(day)
        _, _, yyyy, doy = gps_week_and_doy(when)
        day_prod_dir = products_root / yyyy / doy
        day_prod_dir.mkdir(parents=True, exist_ok=True)

        # Shared daily broadcast ephemeris (1 file per day)
        nav_paths = [prod_transfers[tid]['path'] for tid in dplan['nav_ids'] if prod_transfers.get(tid, {}).get('status') == 'ok']
        shared_nav_file: Path | None = None
        shared_nav_meta: dict | None = None
        if nav_paths:
            try:
                target_nav = day_prod_dir / core.NAMES['nav']
                assemble(nav_paths, target_nav, 'nav')
                shared_nav_meta = product_info(target_nav, 'nav')
                shared_nav_file = target_nav
                shared_saved_files.add(str(target_nav))
            except (ValueError, OSError) as exc:
                print(f'[shared-product] nav assemble failed for {day}: {exc}', file=sys.stderr, flush=True)

        for center, cands in dplan['center_candidates'].items():
            chosen_state = None
            for cand in cands:
                all_cand_ids = [tid for entries in cand['kind_tasks'].values() for tid, _, _ in entries]
                fetch_product_ids(all_cand_ids)

                primary_sp3 = [tid for tid, _, p in cand['kind_tasks']['sp3'] if p]
                primary_clk = [tid for tid, _, p in cand['kind_tasks']['clk'] if p]
                primary_ok = (
                    bool(primary_sp3)
                    and bool(primary_clk)
                    and all(prod_transfers[tid]['status'] == 'ok' for tid in primary_sp3 + primary_clk)
                )
                if not primary_ok:
                    failed_statuses = {
                        prod_transfers[tid]['status']
                        for tid in primary_sp3 + primary_clk
                        if prod_transfers[tid]['status'] != 'ok'
                    }
                    chosen_state = {
                        'ready': False,
                        'bundle_id': cand['id'],
                        'errors': [
                            f"{cand['id']} 当日精密轨道或钟差不可用："
                            + ', '.join(
                                f"{tid} ({prod_transfers[tid]['status']})"
                                for tid in primary_sp3 + primary_clk
                                if prod_transfers[tid]['status'] != 'ok'
                            )
                        ],
                    }
                    if grade == 'best' and failed_statuses <= {'missing', 'offline_miss'}:
                        continue
                    break

                # Assemble SP3, CLK, and optional BIA into <archive_root>/products/<YYYY>/<DOY>/<BUNDLE_ID>/
                bundle_dir = day_prod_dir / cand['id']
                bundle_dir.mkdir(parents=True, exist_ok=True)
                files: dict[str, Path] = {}
                meta: dict[str, dict] = {}
                bundle_warnings: list[str] = []
                missing_boundary = False

                if shared_nav_file and shared_nav_meta:
                    files['nav'] = shared_nav_file
                    meta['nav'] = shared_nav_meta
                else:
                    bundle_warnings.append('当日广播星历未取得，GNSS_NaviFile 留空')

                try:
                    for kind in ('sp3', 'clk', 'bia'):
                        entries = cand['kind_tasks'].get(kind, [])
                        if not entries:
                            continue
                        ok_paths = [prod_transfers[tid]['path'] for tid, _, _ in entries if prod_transfers[tid]['status'] == 'ok']
                        missed_primary = [tid for tid, _, p in entries if p and prod_transfers[tid]['status'] != 'ok']
                        missed_margin = [tid for tid, _, p in entries if not p and prod_transfers[tid]['status'] != 'ok']
                        if missed_margin and kind in ('sp3', 'clk'):
                            missing_boundary = True
                        if missed_primary:
                            bundle_warnings.append(
                                f"{kind.upper()} 缺项：" + ', '.join(f"{tid} ({prod_transfers[tid]['status']})" for tid in missed_primary)
                            )
                        if not ok_paths:
                            continue
                        target_file = bundle_dir / core.NAMES[kind]
                        assemble(ok_paths, target_file, kind)
                        meta[kind] = product_info(target_file, kind)
                        files[kind] = target_file
                        shared_saved_files.add(str(target_file))

                    sp3_frame = frame_name(meta['sp3']['frame'])
                    if sp3_frame in ('IGS20', 'IGS14'):
                        atx_file, atx_meta, atx_warns = ensure_shared_atx(sp3_frame)
                        bundle_warnings.extend(atx_warns)
                        if atx_file and atx_meta:
                            files['atx'] = atx_file
                            meta['atx'] = atx_meta

                    sp3_first = min(r['first'] for r in meta['sp3']['satellites'].values())
                    sp3_last = max(r['last'] for r in meta['sp3']['satellites'].values())
                    chosen_state = {
                        'ready': True,
                        'bundle_id': cand['id'],
                        'files': files,
                        'meta': meta,
                        'warnings': bundle_warnings,
                        'missing_boundary': missing_boundary,
                        'sp3_first': datetime.fromisoformat(sp3_first),
                        'sp3_last': datetime.fromisoformat(sp3_last),
                    }
                except (ValueError, OSError) as exc:
                    chosen_state = {
                        'ready': False,
                        'bundle_id': cand['id'],
                        'errors': [f"{cand['id']} 共用产品组装校验失败：{exc}"],
                    }
                break

            if chosen_state:
                shared_bundles[(day, center)] = chosen_state

    # Step 3: Fast in-memory compatibility check & OPT generation for each station
    total_opts_work = len(valid_obs)
    for idx, (key, task_meta, obs_info) in enumerate(valid_obs, start=1):
        site = task_meta['station']
        day = task_meta['day']
        when = datetime.fromisoformat(day)
        _, _, yyyy, doy = gps_week_and_doy(when)

        if idx == 1 or idx == total_opts_work or idx % 4 == 0:
            _write_progress(
                work_dir,
                mirror_health,
                all_transfers,
                phase={
                    'stage': 'generating_opts',
                    'title': f'阶段 3/3 · 正在批量生成测站 OPT 配置（{idx} / {total_opts_work}）',
                    'detail': f'当前生成 {site}（{day}）；所有测站 OPT 均指向共用 products/ 目录，无需重复拷贝产品。',
                    'done': idx,
                    'total': total_opts_work,
                },
            )

        systems = sorted(set(obs_info['systems']) & set('GEC')) or sorted(set(obs_info['systems']) & set('GRECJ'))
        if not systems:
            opt_results.append({
                'id': f'{site}_{day}',
                'bundle': f'{site} · {day}',
                'status': 'failed',
                'check': {'errors': ['观测文件不含可用导航卫星系统'], 'warnings': []},
            })
            continue

        for center in centers:
            bstate = shared_bundles.get((day, center))
            if not bstate:
                continue
            b_id = bstate['bundle_id']
            row_id = f'{site}_{day}_{b_id}'
            row_label = f'{site} · {day} · {b_id}'
            if not bstate['ready']:
                opt_results.append({
                    'id': row_id,
                    'bundle': row_label,
                    'status': 'failed',
                    'check': {'errors': list(bstate.get('errors', ['共用精密产品未就绪'])), 'warnings': []},
                })
                continue

            meta = bstate['meta']
            files = dict(bstate['files'])
            station_warnings = list(bstate['warnings'])

            # Clamp evaluation window by <= orbit_margin when only unpublished adjacent-day boundary SP3 is absent
            eval_obs = dict(obs_info)
            obs_start = datetime.fromisoformat(obs_info['start'])
            obs_end = datetime.fromisoformat(obs_info['end'])
            if bstate['missing_boundary']:
                clamped = False
                if 0 < (obs_end - bstate['sp3_last']).total_seconds() <= orbit_margin:
                    eval_obs['end'] = bstate['sp3_last'].isoformat()
                    clamped = True
                if 0 < (bstate['sp3_first'] - obs_start).total_seconds() <= orbit_margin:
                    eval_obs['start'] = bstate['sp3_first'].isoformat()
                    clamped = True
                if clamped and eval_obs['start'] < eval_obs['end']:
                    station_warnings.append('相邻日边界产品尚未发布，首尾边界（≤15 min）采用当日精密轨道内插延伸，完整保留相位 OSB 与天线改正。')

            check = check_bundle(
                meta,
                eval_obs,
                systems,
                mode,
                obs_info.get('antenna', ''),
                None,
            )

            eff_mode = mode
            prep_level = 'complete'
            if not check['ready']:
                common_svs = set(meta['sp3']['satellites']) & set(meta['clk']['satellites']) & set(obs_info['satellites'])
                usable_basic = [
                    sv
                    for sv in common_svs
                    if meta['sp3']['satellites'][sv]['first'] <= obs_info['end']
                    and meta['sp3']['satellites'][sv]['last'] >= obs_info['start']
                    and meta['clk']['satellites'][sv]['first'] <= obs_info['end']
                    and meta['clk']['satellites'][sv]['last'] >= obs_info['start']
                ]
                if not usable_basic:
                    opt_results.append({
                        'id': row_id,
                        'bundle': row_label,
                        'status': 'failed',
                        'check': {
                            'errors': check.get('errors', []) or ['轨道与钟差未覆盖该站观测时段'],
                            'warnings': station_warnings + check.get('warnings', []),
                        },
                    })
                    continue
                eff_mode = 'float'
                prep_level = 'basic'
                files.pop('bia', None)
                station_warnings.extend(check.get('errors', []))
                station_warnings.append('该站双频相位 OSB 未完全覆盖，已自动降级生成基础 PPP 浮点配置（GNSS_ARMode=0）。')

            if 'atx' not in files:
                prep_level = 'basic'
                station_warnings.append('天线文件不可用，已设置 GNSS_bUsePPPAntenna=OFF。')
            if 'nav' not in files:
                prep_level = 'basic'
                station_warnings.append('广播星历未取得，GNSS_NaviFile 留空。')

            all_warns = list(dict.fromkeys(station_warnings + check.get('warnings', [])))
            opt_file = opts_root / yyyy / doy / f'{site}_{day}_{b_id}.opt'
            station_res_dir = results_root / yyyy / doy / f'{site}_{b_id}'
            try:
                written_opt = write_shared_station_opt(
                    template_text=template_text,
                    opt_path=opt_file,
                    result_dir=station_res_dir,
                    observation=obs_info,
                    files=files,
                    systems=systems,
                    mode=eff_mode,
                    motion=motion,
                    station=site,
                    day=day,
                    bundle_id=b_id,
                    extra_warnings=all_warns if prep_level == 'basic' else None,
                )
                opt_results.append({
                    'id': row_id,
                    'bundle': row_label,
                    'status': 'ready',
                    'opt': written_opt,
                    'preparationLevel': prep_level,
                    'effectiveMode': eff_mode,
                    'products': {k: str(v) for k, v in files.items()},
                    'check': {'errors': [], 'warnings': all_warns},
                })
            except Exception as exc:
                opt_results.append({
                    'id': row_id,
                    'bundle': row_label,
                    'status': 'failed',
                    'check': {'errors': [str(exc)], 'warnings': all_warns},
                })

    return opt_results, skipped_notes, len(shared_saved_files)


def run_batch_observations(request: dict, work_dir: Path, fast_root: Path) -> int:
    from findyou_products import configure

    configure({
        'antennaPath': request.get('antennaPath', ''),
        'downloadAntenna': bool(request.get('downloadAntenna', True)),
        'switchSource': bool(request.get('switchSource', True)),
    })

    days = date_range(request['startDate'], request['endDate'])
    raw_stations = request.get('stations') or []
    stations = list(dict.fromkeys(s.strip().upper() for s in raw_stations if isinstance(s, str) and len(s.strip()) >= 4))
    if not stations:
        raise ValueError('请至少勾选一个测站')
    if len(stations) > 200:
        raise ValueError('单次批量最多勾选 200 个测站，请分批执行')
    obs_rate = request.get('obsRate') or '30s'
    if obs_rate not in ('30s', '01s'):
        raise ValueError('观测采样类型仅支持 30s 或 01s')

    archive_root = Path(request['outputRoot']).resolve() if request.get('outputRoot') else (work_dir.parent / 'files')
    obs_root = archive_root / 'obs'
    obs_root.mkdir(parents=True, exist_ok=True)
    local_roots = [request['localRoot']] if request.get('localRoot') else []
    local_roots.append(str(archive_root))

    prepare_post = bool(request.get('preparePost'))
    total_expected = len(days) * len(stations)

    transfer = core.Transfer(
        request['cache'],
        local_roots,
        fast_root,
        offline=bool(request.get('offline', False)),
        timeout=int(request.get('timeout', 60)),
        attempts=int(request.get('attempts', 2)),
    )
    mirror_health = transfer.probe_mirrors(timeout=min(5.0, float(request.get('timeout', 60))))
    _write_progress(
        work_dir,
        mirror_health,
        {},
        phase={
            'stage': 'probing',
            'title': '正在探测多源镜像并预热全球目录索引',
            'detail': '正在建立按天测站列表索引，加速多测站并发拉取…',
            'done': 0,
            'total': total_expected,
        },
    )

    # Pre-warm day-level HTTPS directory indexes (1 HTTP GET per day covers all selected stations!)
    if not transfer.offline and obs_rate == '30s':
        def warm_day(day_str: str):
            when = datetime.fromisoformat(day_str)
            _, _, yyyy, doy = gps_week_and_doy(when)
            transfer.router.list_directory(f'https://igs.bkg.bund.de/root_ftp/IGS/obs/{yyyy}/{doy}/')
            transfer.router.list_directory(f'https://igs.bkg.bund.de/root_ftp/MGEX/obs/{yyyy}/{doy}/')

        with ThreadPoolExecutor(max_workers=min(3, len(days))) as warm_pool:
            list(warm_pool.map(warm_day, days))

    tasks: dict[str, dict] = {}
    for day in days:
        for site in stations:
            tid = f'OBS_{site}_{obs_rate}:{day}'
            urls = resolve_station_obs_urls(site, day, obs_rate, transfer.router if not transfer.offline else None)
            tasks[tid] = dict(
                id=tid,
                kind='obs',
                day=day,
                station=site,
                dtype=f'OBS_{obs_rate}',
                prefix=site[:4],
                urls=urls,
            )

    dump(
        work_dir / 'plan.json',
        {
            'jobKind': 'batch_observations',
            'archiveRoot': str(archive_root),
            'obsRoot': str(obs_root),
            'days': days,
            'stations': stations,
            'obsRate': obs_rate,
            'tasks': tasks,
        },
    )
    all_transfers: dict[str, dict] = {}
    stage_prefix = '阶段 1/3 · ' if prepare_post else ''
    _write_progress(
        work_dir,
        mirror_health,
        all_transfers,
        phase={
            'stage': 'downloading_observations',
            'title': f'{stage_prefix}正在并发下载并解压测站观测（已处理 0 / {len(tasks)}）',
            'detail': '自动转换 Hatanaka (.crx.gz) 为标准 RINEX 并存入 obs/ 目录；单站缺失自动隔离跳过。',
            'done': 0,
            'total': len(tasks),
        },
    )

    def fetch_obs(task: dict, single_pass: bool = True, is_retry: bool = False) -> dict:
        eff_task = {**task, '_single_pass': single_pass, '_retry': is_retry}
        res = dict(transfer.get(eff_task))
        if res.get('status') == 'ok' and res.get('path'):
            saved = archive_destination(obs_root, task['day'], Path(res['path']))
            res['savedPath'] = str(saved)
        return res

    workers = max(1, min(8, int(request.get('workers', 4))))
    attempts = int(request.get('attempts', 2))
    offline = bool(request.get('offline', False))
    try:
        last_flush = 0.0
        with ThreadPoolExecutor(max_workers=workers) as pool:
            future_map = {pool.submit(fetch_obs, t, True, False): k for k, t in tasks.items()}
            for fut in as_completed(future_map):
                key = future_map[fut]
                try:
                    all_transfers[key] = fut.result()
                except Exception as exc:
                    all_transfers[key] = {'id': key, 'status': 'network', 'errors': [{'status': 'network', 'source': key, 'message': str(exc)}]}
                processed = len(all_transfers)
                ok_now = sum(1 for t in all_transfers.values() if t.get('status') == 'ok')
                skip_now = processed - ok_now
                print(f'{key}: {all_transfers[key]["status"]} ({processed}/{len(tasks)})', file=sys.stderr, flush=True)
                now = time.monotonic()
                if processed == len(tasks) or (now - last_flush) >= 0.25:
                    last_flush = now
                    _write_progress(
                        work_dir,
                        mirror_health,
                        all_transfers,
                        phase={
                            'stage': 'downloading_observations',
                            'title': f'{stage_prefix}正在并发下载并解压测站观测（已处理 {processed} / {len(tasks)}）',
                            'detail': f'已成功 {ok_now} 站'
                            + (f'，{skip_now} 站未发布或异常已跳过' if skip_now else '')
                            + ('；全部测站轮询完毕后将立即配齐共用产品。' if prepare_post else '。'),
                            'done': processed,
                            'total': len(tasks),
                        },
                    )

        retry_keys = [
            k for k, t in all_transfers.items()
            if t.get('status') in ('network', 'rate_limited')
        ]
        if retry_keys and attempts > 1 and not offline:
            transfer.router.limiter.reset_degraded()
            retry_workers = max(1, min(2, workers))
            retry_done = 0
            with ThreadPoolExecutor(max_workers=retry_workers) as pool:
                future_map = {pool.submit(fetch_obs, tasks[k], True, True): k for k in retry_keys}
                for fut in as_completed(future_map):
                    key = future_map[fut]
                    retry_done += 1
                    try:
                        all_transfers[key] = fut.result()
                    except Exception as exc:
                        all_transfers[key] = {'id': key, 'status': 'network', 'errors': [{'status': 'network', 'source': key, 'message': str(exc)}]}
                    print(f'[retry] {key}: {all_transfers[key]["status"]} ({retry_done}/{len(retry_keys)})', file=sys.stderr, flush=True)

        ok_items = [(k, t) for k, t in all_transfers.items() if t.get('status') == 'ok' and t.get('savedPath')]
        missing_count = sum(1 for t in all_transfers.values() if t.get('status') in ('missing', 'authentication'))
        invalid_count = sum(1 for t in all_transfers.values() if t.get('status') == 'invalid')
        network_count = len(tasks) - len(ok_items) - missing_count - invalid_count

        opt_results: list[dict] = []
        skipped_notes: list[dict] = []
        shared_product_count = 0
        if prepare_post and ok_items:
            opt_results, skipped_notes, shared_product_count = prepare_shared_post_opts(
                request=request,
                work_dir=work_dir,
                fast_root=fast_root,
                archive_root=archive_root,
                transfer=transfer,
                mirror_health=mirror_health,
                tasks=tasks,
                all_transfers=all_transfers,
                ok_items=ok_items,
                workers=workers,
            )
    finally:
        transfer.close()

    ready = len(ok_items) == len(tasks) and len(tasks) > 0
    if prepare_post and ok_items:
        ready = ready and any(r.get('status') == 'ready' for r in opt_results)

    manifest = {
        'jobKind': 'batch_observations',
        'ready': ready,
        'archiveRoot': str(archive_root),
        'obsRoot': str(obs_root),
        'sharedProductsRoot': str(archive_root / 'products') if prepare_post and ok_items else '',
        'optsRoot': str(archive_root / 'opts') if prepare_post and ok_items else '',
        'sharedProductCount': shared_product_count,
        'counts': {
            'total': len(tasks),
            'ok': len(ok_items),
            'missing': missing_count,
            'invalid': invalid_count,
            'network': max(0, network_count),
            'failed': len(tasks) - len(ok_items),
        },
        'results': opt_results,
        'skipped': skipped_notes,
        'execution': {'progressWarnings': []},
    }
    dump(work_dir / 'manifest.json', manifest)
    dump(
        work_dir.parent / 'outcome.json',
        {
            'status': 'ready' if ready else 'incomplete',
            'counts': manifest['counts'],
            'archiveRoot': str(archive_root),
            'readyOpts': sum(1 for r in opt_results if r.get('status') == 'ready'),
        },
    )
    return 0 if ready else 3
