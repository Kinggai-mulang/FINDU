"""Curated no-login multi-mirror GNSS product and observation URL catalog."""
import contextlib
import io
import json
import re
import shlex
import sys
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

from observations import sha

# Prefix identifies the product series, not just its institution.
BUNDLES = {
    'WHU_FINAL': dict(center='WHU', grade='final', prefix='WUM0MGXFIN', types=['GCRE_WHU_F_sp3', 'GCRE_WHU_F_clk', 'GCRE_WHU_F_osb']),
    'WHU_RAPID': dict(center='WHU', grade='rapid', prefix='WUM0MGXRAP', types=['GCRE_WHU_R_sp3', 'GCRE_WHU_R_clk', 'GCRE_WHU_R_osb']),
    'WHU_ULTRA': dict(center='WHU', grade='ultra', prefix='WUM0MGXNRT', types=['GCRE_WHU_U_sp3', 'GCRE_WHU_U_clk_30s', 'GCRE_WHU_U_osb']),
    'WHU_RTS': dict(center='WHU', grade='rts', prefix='WUM0MGXRTS', types=['GCRE_WHU_RTS_sp3', 'GCRE_WHU_RTS_clk', 'GCRE_WHU_RTS_osb']),
    'COD_FINAL': dict(center='COD', grade='final', prefix='COD0MGXFIN', types=['GCRE_COD_F_sp3', 'GCRE_COD_F_clk', 'GCRE_COD_F_osb']),
    'COD_RAPID': dict(center='COD', grade='rapid', prefix='COD0OPSRAP', types=['GRE_COD_R_sp3', 'GRE_COD_R_clk', 'GRE_COD_R_osb']),
    'GFZ_FINAL': dict(center='GFZ', grade='final', prefix='GFZ0OPSFIN', types=['GRE_GFZ_F_sp3', 'GRE_GFZ_F_clk', None]),
    'GFZ_RAPID': dict(center='GFZ', grade='rapid', prefix='GBM0MGXRAP', types=['GCRE_GFZ_R_sp3', 'GCRE_GFZ_R_clk', 'GCRE_GFZ_R_osb']),
    'IGS_FINAL': dict(center='IGS', grade='final', prefix='IGS0OPSFIN', types=['GPS_IGS_sp3', 'GPS_IGS_clk_30s', None]),
    'IGS_RAPID': dict(center='IGS', grade='rapid', prefix='IGS0OPSRAP', types=['GPS_IGR_sp3', 'GPS_IGR_clk', None]),
    'IGS_ULTRA': dict(center='IGS', grade='ultra', prefix='IGS0OPSULT', types=['GPS_IGU_sp3', None, None]),
}
GRADE_NAMES = {'final': '最终', 'rapid': '快速', 'ultra': '超快速', 'rts': '实时归档'}
KINDS = ['sp3', 'clk', 'bia']
LOGIN_REQUIRED_HOSTS = {'cddis.nasa.gov', 'gdc.cddis.eosdis.nasa.gov', 'garner.ucsd.edu'}


def gps_week_and_doy(when: datetime) -> tuple[int, int, str, str]:
    week = (when - datetime(1980, 1, 6)).days // 7
    doy = when.timetuple().tm_yday
    return week, doy, f'{when.year:04d}', f'{doy:03d}'


class Sources:
    def __init__(self, repo, root=None):
        self.root = Path(root or Path(repo) / 'ThirdParty/FAST').resolve()
        paths = [
            self.root / 'src/fast/bin/fast_download_src.json',
            self.root / 'src/bin/fast_download_src.json',
            self.root / 'src/win_bin/bin/fast_download_src.json',
        ]
        self.path = next((p for p in paths if p.is_file()), None)
        if self.path is None:
            raise ValueError('找不到 FAST 地址表；使用 --fast-root 指向本地 FAST 目录')
        self.table = json.loads(self.path.read_text(encoding='utf-8-sig'))
        sys.dont_write_bytecode = True
        sys.path.insert(0, str(self.root / 'src'))
        with contextlib.redirect_stdout(io.StringIO()):
            from fast.com.gnssTime import ReplaceTimeWildcard
        self.expand = ReplaceTimeWildcard
        self.version = dict(
            root=str(self.root),
            catalog=str(self.path),
            catalog_sha256=sha(self.path),
            time_expander_sha256=sha(self.root / 'src/fast/com/gnssTime.py'),
            extra_source_reference='https://igs.bkg.bund.de/root_ftp/ + ftps://bdspride.com/wum/',
        )

    def urls(self, dtype, day, prefix=None):
        when = datetime.fromisoformat(day)
        week, _, yyyy, doy = gps_week_and_doy(when)
        yy = yyyy[-2:]
        urls = []

        if dtype in ('MGEX_IGS20_atx', 'MGEX_IGS14_atx'):
            filename = 'igs20.atx' if dtype == 'MGEX_IGS20_atx' else 'igs14.atx'
            return [
                f'https://files.igs.org/pub/station/general/{filename}.gz',
                f'https://files.igs.org/pub/station/general/{filename}',
            ]

        # 1. Curated high-availability no-login HTTPS & domestic fast mirrors first
        if dtype == 'GCRE_brdc':
            urls.extend([
                # Geoscience Australia AWS S3 (no-login HTTPS, direct & proxy friendly, fast globally)
                f'https://ga-gnss-data-rinex-v1.s3.amazonaws.com/public/daily/{yyyy}/{doy}/BRDC00IGS_R_{yyyy}{doy}0000_01D_MN.rnx.gz',
                f'https://ga-gnss-data-rinex-v1.s3.amazonaws.com/public/daily/{yyyy}/{doy}/BRDM00DLR_S_{yyyy}{doy}0000_01D_MN.rnx.gz',
                # BKG HTTPS mirrors (Europe)
                f'https://igs.bkg.bund.de/root_ftp/IGS/BRDC/{yyyy}/{doy}/BRDC00IGS_R_{yyyy}{doy}0000_01D_MN.rnx.gz',
                f'https://igs.bkg.bund.de/root_ftp/IGS/BRDC/{yyyy}/{doy}/BRDC00WRD_R_{yyyy}{doy}0000_01D_MN.rnx.gz',
                f'https://igs.bkg.bund.de/root_ftp/IGS/BRDC/{yyyy}/{doy}/BRDM00DLR_S_{yyyy}{doy}0000_01D_MN.rnx.gz',
                f'https://igs.bkg.bund.de/root_ftp/EUREF/BRDC/{yyyy}/{doy}/BRDC00IGS_R_{yyyy}{doy}0000_01D_MN.rnx.gz',
                # WHU legacy FTP fallback
                f'ftp://igs.gnsswhu.cn/pub/gps/data/daily/{yyyy}/{doy}/{yy}p/BRDC00IGS_R_{yyyy}{doy}0000_01D_MN.rnx.gz',
                f'ftp://igs.gnsswhu.cn/pub/gps/data/daily/{yyyy}/{doy}/brdc/BRDC00IGS_R_{yyyy}{doy}0000_01D_MN.rnx.gz',
            ])

        for raw in self.table.get(dtype, []):
            tokens = shlex.split(raw)
            token = next((s for s in reversed(tokens) if re.match(r'^(?:https?|ftps?)://', s)), None)
            if not token:
                continue
            with contextlib.redirect_stdout(io.StringIO()):
                expanded = self.expand(token, when)
            parsed = urlsplit(expanded)
            host = (parsed.hostname or '').lower()
            if '<' in expanded or '>' in expanded or parsed.username or parsed.password:
                continue
            if host in LOGIN_REQUIRED_HOSTS:
                continue
            name = Path(parsed.path).name
            legacy_cod = dtype.startswith('GRE_COD_R_') and re.fullmatch(r'COD\d{5}\.(?:EPH|CLK)_M\.Z', name)
            if prefix and not name.startswith(prefix + '_') and not legacy_cod:
                continue
            urls.append(expanded)

        # PRIDE domestic mirror (0.25s Tencent Cloud node):
        # WUM0MGXRAP is archived back through 2020+ (week >= 2086); WUM0MGXRTS starts at week 2427 (2026-07-16).
        if ('_WHU_R_' in dtype and week >= 2086) or ('_WHU_RTS_' in dtype and week >= 2427):
            pride_urls = []
            for u in list(urls):
                name = Path(urlsplit(u).path).name
                if name.startswith(('WUM0MGXRAP_', 'WUM0MGXRTS_')):
                    pride_urls.append(f'ftps://bdspride.com/wum/{week}/{name}')
            urls = pride_urls + urls

        # BKG HTTPS mirror for IGS Final / Rapid / Ultra products
        if dtype.startswith(('GPS_IGS_', 'GPS_IGR_', 'GPS_IGU_')):
            bkg_urls = []
            for u in list(urls):
                name = Path(urlsplit(u).path).name
                if name.startswith(('IGS0OPSFIN_', 'IGS0OPSRAP_', 'IGS0OPSULT_')):
                    bkg_urls.append(f'https://igs.bkg.bund.de/root_ftp/IGS/products/{week}/{name}')
            urls = bkg_urls + urls

        # Prefer PRIDE FTPS & HTTPS mirrors over plain legacy FTP
        urls.sort(
            key=lambda u: (
                0 if u.startswith('ftps://bdspride.com/') else
                1 if u.startswith('https://') else
                2 if u.startswith('http://') else
                3 if u.startswith('ftp://ftp.gfz-potsdam.de/') else
                4
            )
        )
        return list(dict.fromkeys(urls))

    def erp_urls(self, center: str, grade: str, day: str) -> tuple[str, list[str]]:
        when = datetime.fromisoformat(day)
        week, _, yyyy, doy = gps_week_and_doy(when)
        key = f'{center}_{grade.upper()}'
        bundle = BUNDLES.get(key)
        prefix = bundle['prefix'] if bundle else f'{center}0MGXRAP'
        urls: list[str] = []
        if prefix in ('WUM0MGXRAP', 'WUM0MGXRTS'):
            name = f'{prefix}_{yyyy}{doy}0000_01D_01D_ERP.ERP.gz'
            if (prefix == 'WUM0MGXRAP' and week >= 2086) or (prefix == 'WUM0MGXRTS' and week >= 2427):
                urls.append(f'ftps://bdspride.com/wum/{week}/{name}')
            urls.append(f'ftp://igs.gnsswhu.cn/pub/whu/phasebias/{yyyy}/orbit/{name}')
        elif prefix == 'WUM0MGXFIN':
            name = f'WUM0MGXFIN_{yyyy}{doy}0000_01D_01D_ERP.ERP.gz'
            urls.append(f'ftp://igs.gnsswhu.cn/pub/gnss/products/mgex/{week}/{name}')
        elif prefix == 'COD0MGXFIN':
            name = f'COD0MGXFIN_{yyyy}{doy}0000_01D_12H_ERP.ERP.gz'
            urls.append(f'http://ftp.aiub.unibe.ch/CODE_MGEX/CODE/{yyyy}/{name}')
            urls.append(f'ftp://igs.gnsswhu.cn/pub/gps/products/{week}/{name}')
        elif prefix == 'COD0OPSRAP':
            name = f'COD0OPSRAP_{yyyy}{doy}0000_01D_01D_ERP.ERP'
            urls.append(f'http://ftp.aiub.unibe.ch/CODE/{name}')
        elif prefix == 'GBM0MGXRAP':
            name = f'GBM0MGXRAP_{yyyy}{doy}0000_01D_01D_ERP.ERP.gz'
            urls.append(f'ftp://ftp.gfz-potsdam.de/pub/GNSS/products/mgex/{week}_IGS20/{name}')
            urls.append(f'ftp://ftp.gfz-potsdam.de/pub/GNSS/products/mgex/{week}/{name}')
        elif prefix in ('IGS0OPSFIN', 'IGS0OPSRAP'):
            name = f'{prefix}_{yyyy}{doy}0000_01D_01D_ERP.ERP.gz'
            urls.append(f'https://igs.bkg.bund.de/root_ftp/IGS/products/{week}/{name}')
            urls.append(f'ftp://igs.gnsswhu.cn/pub/gps/products/{week}/{name}')
        return prefix, list(dict.fromkeys(urls))

    def catalog(self):
        result = []
        for key, b in BUNDLES.items():
            if b['center'] == 'IGS':
                continue
            present = [bool(t and t in self.table) for t in b['types']]
            result.append(
                dict(
                    id=key,
                    center=b['center'],
                    grade=b['grade'],
                    label=GRADE_NAMES[b['grade']],
                    precise_entry=all(present[:2]),
                    phase_osb_entry=present[2],
                    series=b['prefix'],
                    availability='目录入口；具体日期和信号覆盖在准备时验证',
                    note='最终系列无配套 OSB 入口，AR 模式跳过此系列' if key == 'GFZ_FINAL' else '',
                )
            )
        return result


def resolve_station_obs_urls(station_id: str, day: str, rate: str, router) -> list[str]:
    """Resolve exact no-login observation URLs for one station & day using cached day-level directory listings."""
    when = datetime.fromisoformat(day)
    _, _, yyyy, doy = gps_week_and_doy(when)
    yy = yyyy[-2:]
    site_id = station_id.strip().upper()
    code = site_id[:4]
    code_lower = code.lower()
    urls: list[str] = []

    if rate == '30s':
        # 1. Check BKG HTTPS daily directories (1 cached listing serves all stations on that day!)
        bkg_dirs = [
            f'https://igs.bkg.bund.de/root_ftp/IGS/obs/{yyyy}/{doy}/',
            f'https://igs.bkg.bund.de/root_ftp/MGEX/obs/{yyyy}/{doy}/',
            f'https://igs.bkg.bund.de/root_ftp/EUREF/obs/{yyyy}/{doy}/',
        ]
        pat_rnx3 = re.compile(rf'^({re.escape(site_id)}|{re.escape(code)}[0-9A-Z]{{5}})_[RS]_{yyyy}{doy}0000_01D_30S_MO\.(?:crx|rnx)\.(?:gz|Z)$', re.IGNORECASE)
        pat_rnx2 = re.compile(rf'^{re.escape(code_lower)}{doy}0\.{yy}[do]\.(?:gz|Z)$', re.IGNORECASE)
        bkg_indexed = False
        for base in bkg_dirs:
            entries = router.list_directory(base) if router else []
            if entries:
                bkg_indexed = True
            for entry in entries:
                if pat_rnx3.match(entry) or pat_rnx2.match(entry):
                    urls.append(base + entry)

        # 2. Check Geoscience Australia AWS S3 HTTPS (targeted prefix query by 4-char station code)
        if router:
            s3_query = f'https://ga-gnss-data-rinex-v1.s3.amazonaws.com/?list-type=2&prefix=public/daily/{yyyy}/{doy}/{code}'
            for entry in router.list_directory(s3_query):
                if pat_rnx3.match(entry):
                    urls.append(f'https://ga-gnss-data-rinex-v1.s3.amazonaws.com/public/daily/{yyyy}/{doy}/{entry}')

        # 3. Hong Kong Geodetic HTTPS for HK stations
        if code.startswith('HK'):
            urls.append(f'https://rinex.geodetic.gov.hk/rinex3/{yyyy}/{doy}/{code_lower}/30s/{site_id}_R_{yyyy}{doy}0000_01D_30S_MO.crx.gz')
            urls.append(f'https://rinex.geodetic.gov.hk/rinex2/{yyyy}/{doy}/{code_lower}/30s/{code_lower}{doy}0.{yy}d.gz')

        # 4. Only synthesize blind BKG URLs if BKG directory listing itself wasn't available
        if not urls and not bkg_indexed:
            urls.extend([
                f'https://igs.bkg.bund.de/root_ftp/IGS/obs/{yyyy}/{doy}/{site_id}_R_{yyyy}{doy}0000_01D_30S_MO.crx.gz',
                f'https://igs.bkg.bund.de/root_ftp/IGS/obs/{yyyy}/{doy}/{site_id}_S_{yyyy}{doy}0000_01D_30S_MO.crx.gz',
                f'https://ga-gnss-data-rinex-v1.s3.amazonaws.com/public/daily/{yyyy}/{doy}/{site_id}_R_{yyyy}{doy}0000_01D_30S_MO.crx.gz',
            ])
        whu_ftp_info = router.routes.get('igs.gnsswhu.cn') if router else None
        if whu_ftp_info is None or whu_ftp_info.get('ok'):
            urls.extend([
                f'ftp://igs.gnsswhu.cn/pub/gps/data/daily/{yyyy}/{doy}/{yy}d/{site_id}_R_{yyyy}{doy}0000_01D_30S_MO.crx.gz',
                f'ftp://igs.gnsswhu.cn/pub/gps/data/daily/{yyyy}/{doy}/{yy}d/{code_lower}{doy}0.{yy}d.gz',
            ])
        elif not urls:
            # Keep one compact S3 check so a truly unpublished station cleanly classifies as 404 'missing' in <1s
            urls.append(f'https://ga-gnss-data-rinex-v1.s3.amazonaws.com/public/daily/{yyyy}/{doy}/{site_id}_R_{yyyy}{doy}0000_01D_30S_MO.crx.gz')
    else:
        # Highrate daily merged or 00h00 15m/1h highrate sample from BKG HTTPS
        bkg_hr = f'https://igs.bkg.bund.de/root_ftp/IGS/highrate/{yyyy}/{doy}/{yy}d/00/'
        pat_hr = re.compile(rf'^({re.escape(site_id)}|{re.escape(code)}[0-9A-Z]{{5}})_[RS]_{yyyy}{doy}0000_(?:01H|15M)_01S_MO\.crx\.gz$', re.IGNORECASE)
        entries = router.list_directory(bkg_hr) if router else []
        for entry in entries:
            if pat_hr.match(entry):
                urls.append(bkg_hr + entry)
        if not urls:
            urls.extend([
                f'{bkg_hr}{site_id}_R_{yyyy}{doy}0000_15M_01S_MO.crx.gz',
                f'{bkg_hr}{site_id}_S_{yyyy}{doy}0000_15M_01S_MO.crx.gz',
                f'ftp://igs.gnsswhu.cn/pub/highrate/{yyyy}/{doy}/{yy}d/00/{code_lower}{doy}a00.{yy}d.gz',
            ])
    return list(dict.fromkeys(urls))
