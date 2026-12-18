export interface Satellite {
  prn: string;
  system: string;
  azimuth: number | null;
  elevation: number | null;
  used: boolean | null;
  fixed?: boolean | null;
  hasOC?: boolean | null;
  hasPhaseBias?: boolean | null;
  hasIono?: boolean | null;
  hasBase?: boolean | null;
  status?: string | null;
  signals: { slot: number; band: string; signal: string; cn0: number | null; used: boolean | null }[];
}
export const satelliteStatusNames: Record<string, string> = {
  fixed: '参与固定解',
  float: '参与浮点解',
  code: '参与 PPP 码解',
  spp: '参与单点解 (SPP)',
  excluded: '未参与 · 系统屏蔽',
  unhealthy: '未参与 · 星历不健康',
  low_elev: '未参与 · 低高度角剔除',
  no_base: '未参与 · 无基站共视',
  no_ephemeris: '未参与 · 缺广播星历',
  no_product: '未参与 · 缺精密轨钟',
  no_antenna: '未参与 · 缺天线或码偏差',
  low_snr: '未参与 · 低载噪比剔除',
  rejected: '未参与 · 质控残差剔除',
  unused: '未参与本历元更新',
};
export const satelliteStatusColors: Record<string, string> = {
  fixed: '#58D8AF',
  float: '#69A8FF',
  code: '#69A8FF',
  spp: '#9CC2FF',
  excluded: '#7F93AD',
  unhealthy: '#F07891',
  low_elev: '#E5BE62',
  no_base: '#D9824B',
  no_ephemeris: '#D9824B',
  no_product: '#D9824B',
  no_antenna: '#D9824B',
  low_snr: '#E5BE62',
  rejected: '#F07891',
  unused: '#7F93AD',
};
export function formatSatelliteProducts(s: Satellite): string {
  const parts: string[] = [];
  if (s.hasOC) parts.push('OC');
  if (s.hasPhaseBias) parts.push('OSB');
  if (s.hasIono) parts.push('ATMO');
  return parts.length ? parts.join(' | ') : 'NONE';
}
export function satelliteDiagnosticCounts(satellites: Satellite[]) {
  const unique = [...new Map(satellites.map((s) => [s.prn, s])).values()];
  const hasProducts = unique.some(
    (s) => typeof s.hasOC === 'boolean' || typeof s.hasPhaseBias === 'boolean' || typeof s.hasIono === 'boolean',
  );
  const hasBaseInfo = unique.some((s) => typeof s.hasBase === 'boolean');
  return {
    hasDiagnostics:
      hasProducts || hasBaseInfo || unique.some((s) => typeof s.fixed === 'boolean' || typeof s.status === 'string'),
    hasProducts,
    hasBaseInfo,
    fixed: unique.filter((s) => s.fixed === true).length,
    oc: unique.filter((s) => s.hasOC === true).length,
    phaseBias: unique.filter((s) => s.hasPhaseBias === true).length,
    iono: unique.filter((s) => s.hasIono === true).length,
    common: unique.filter((s) => s.hasBase === true).length,
  };
}
export interface SatelliteSnapshot {
  schemaVersion: 2;
  sequence: number;
  week: number;
  tow: number;
  publishedAt: number;
  satellites: Satellite[];
}
export interface SatelliteSystemSpec {
  key: 'GPS' | 'BDS' | 'GAL' | 'QZSS' | 'GLO';
  letter: 'G' | 'C' | 'E' | 'J' | 'R';
  optToken: string;
  label: string;
  color: string;
  ink: string;
  engineSupported: boolean;
  note?: string;
}

/** Single source of truth for GNSS constellations across Skyplot, diagnostics, and solver setup. */
export const SATELLITE_SYSTEM_REGISTRY: readonly SatelliteSystemSpec[] = [
  {
    key: 'GPS',
    letter: 'G',
    optToken: 'SYSGPS',
    label: 'GPS',
    color: '#69A8FF',
    ink: '#0B1730',
    engineSupported: true,
  },
  {
    key: 'BDS',
    letter: 'C',
    optToken: 'SYSBDS',
    label: '北斗',
    color: '#D8323A',
    ink: '#FFFFFF',
    engineSupported: true,
  },
  {
    key: 'GAL',
    letter: 'E',
    optToken: 'SYSGAL',
    label: 'Galileo',
    color: '#E7BD66',
    ink: '#271E0B',
    engineSupported: true,
  },
  {
    key: 'QZSS',
    letter: 'J',
    optToken: 'SYSQZS',
    label: 'QZSS',
    color: '#62CDB8',
    ink: '#08261F',
    engineSupported: true,
  },
  {
    key: 'GLO',
    letter: 'R',
    optToken: 'SYSGLO',
    label: 'GLONASS',
    color: '#B49AF5',
    ink: '#211835',
    engineSupported: false,
    note: '引擎暂未开放（显示兼容已预留）',
  },
];

export const SATELLITE_SYSTEM_ORDER: readonly string[] = SATELLITE_SYSTEM_REGISTRY.map((s) => s.key);

export const systemColors: Record<string, string> = Object.fromEntries(
  SATELLITE_SYSTEM_REGISTRY.map((s) => [s.key, s.color]),
);
export const systemInk: Record<string, string> = Object.fromEntries(
  SATELLITE_SYSTEM_REGISTRY.map((s) => [s.key, s.ink]),
);
export const systemNames: Record<string, string> = Object.fromEntries(
  SATELLITE_SYSTEM_REGISTRY.map((s) => [s.key, s.label]),
);

export function parseSatSys(raw?: string): ('GPS' | 'BDS' | 'GAL' | 'QZSS' | 'GLO')[] {
  const text = (raw ?? '').trim().toUpperCase();
  if (!text) return ['GPS', 'BDS', 'GAL', 'QZSS'];
  if (text.includes('SYSALL')) {
    return SATELLITE_SYSTEM_REGISTRY.filter((s) => s.engineSupported).map((s) => s.key);
  }
  const tokens = new Set(text.split(/[^A-Z0-9]+/).filter(Boolean));
  const out: ('GPS' | 'BDS' | 'GAL' | 'QZSS' | 'GLO')[] = [];
  for (const spec of SATELLITE_SYSTEM_REGISTRY) {
    const has =
      tokens.has(spec.letter) ||
      tokens.has(spec.key) ||
      tokens.has(spec.optToken) ||
      (spec.key === 'BDS' &&
        (tokens.has('SYSBD2') || tokens.has('SYSBD3') || tokens.has('BD2') || tokens.has('BD3'))) ||
      (spec.key === 'QZSS' && (tokens.has('QZS') || tokens.has('SYSQZ')));
    if (has) out.push(spec.key);
  }
  return out.length ? out : ['GPS', 'BDS', 'GAL', 'QZSS'];
}

export function formatSatSysOpt(keys: readonly string[]): string {
  const set = new Set(keys);
  const tokens = SATELLITE_SYSTEM_REGISTRY.filter((s) => set.has(s.key)).map((s) => s.optToken);
  return tokens.length ? tokens.join('|') : 'SYSGPS|SYSGAL|SYSBDS|SYSQZS';
}

export function formatSatSysLetters(keys: readonly string[]): string {
  const set = new Set(keys);
  const letters = SATELLITE_SYSTEM_REGISTRY.filter((s) => set.has(s.key)).map((s) => s.letter);
  return letters.length ? letters.join(',') : 'G,E,C,J';
}

export function systemSortIndex(system: string): number {
  const idx = SATELLITE_SYSTEM_ORDER.indexOf(system);
  return idx >= 0 ? idx : SATELLITE_SYSTEM_ORDER.length;
}
const star = (x: number, y: number, size: number, color: string) =>
  `<use href="#s" fill="${color}" transform="translate(${x} ${y}) scale(${size})"/>`;
const flags: Record<string, string> = {
  GPS: `<rect width="30" height="20" fill="white"/>${Array.from({ length: 7 }, (_, i) => `<rect y="${(i * 40) / 13}" width="30" height="${20 / 13}" fill="#B22234"/>`).join('')}<rect width="13" height="10.77" fill="#3C3B6E"/>${Array.from({ length: 9 }, (_, row) => Array.from({ length: row % 2 ? 5 : 6 }, (_, col) => star(1.1 + col * 2.15 + (row % 2 ? 1.075 : 0), 0.8 + row * 1.15, 0.48, 'white')).join('')).join('')}`,
  BDS: `<rect width="30" height="20" fill="#DE2910"/>${star(5, 5, 3, '#FFDE00')}${[
    [10, 2],
    [12, 4],
    [12, 7],
    [10, 9],
  ]
    .map(([x, y]) => star(x, y, 1, '#FFDE00'))
    .join('')}`,
  GAL: `<rect width="30" height="20" fill="#003399"/>${Array.from({ length: 12 }, (_, i) => star(15 + 6 * Math.sin((i * Math.PI) / 6), 10 - 6 * Math.cos((i * Math.PI) / 6), 1, '#FFCC00')).join('')}`,
  GLO: '<rect width="30" height="20" fill="white"/><path d="M0 6.67H30V13.33H0Z" fill="#0039A6"/><path d="M0 13.33H30V20H0Z" fill="#D52B1E"/>',
  QZSS: '<rect width="30" height="20" fill="white"/><circle cx="15" cy="10" r="6" fill="#BC002D"/>',
};
export const systemFlags = Object.fromEntries(
  Object.entries(flags).map(([key, body]) => [
    key,
    'data:image/svg+xml,' +
      encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 20"><defs><path id="s" d="M0 -1L.2245 -.309L.9511 -.309L.3633 .118L.5878 .809L0 .382L-.5878 .809L-.3633 .118L-.9511 -.309L-.2245 -.309Z"/></defs>${body}</svg>`,
      ),
  ]),
);
export function satelliteCounts(satellites: Satellite[]) {
  const unique = [...new Map(satellites.map((s) => [s.prn, s])).values()];
  const bands = new Map<string, { system: string; band: string; count: number }>();
  for (const s of unique)
    for (const band of new Set(s.signals.map((f) => f.band))) {
      const key = s.system + ':' + band;
      const row = bands.get(key) ?? { system: s.system, band, count: 0 };
      row.count++;
      bands.set(key, row);
    }
  return {
    total: unique.length,
    used: unique.filter((s) => s.used === true).length,
    unknown: unique.filter((s) => s.used === null).length,
    bands: [...bands.values()].sort(
      (a, b) => systemSortIndex(a.system) - systemSortIndex(b.system) || a.band.localeCompare(b.band),
    ),
  };
}
