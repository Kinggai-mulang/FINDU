import type { HubStreamKind, NtripMountpoint } from '../../contracts';

export type ConstellationCode = 'G' | 'R' | 'E' | 'C' | 'J';
export type StreamPoolCategory = 'OBS' | 'PRODUCT' | 'EPH' | 'ATMO';

export const CONSTELLATION_META: Record<ConstellationCode, { label: string; short: string; color: string }> = {
  G: { label: 'GPS', short: 'G', color: 'blue' },
  C: { label: 'BDS 北斗', short: 'C', color: 'cyan' },
  E: { label: 'GAL 伽利略', short: 'E', color: 'purple' },
  R: { label: 'GLO 格洛纳斯', short: 'R', color: 'gold' },
  J: { label: 'QZS 准天顶', short: 'J', color: 'magenta' },
};

export const COUNTRY_ZH_MAP: Record<string, { zh: string; continent: string }> = {
  CHN: { zh: '中国', continent: '亚洲' },
  TWN: { zh: '中国台湾', continent: '亚洲' },
  HKG: { zh: '中国香港', continent: '亚洲' },
  MAC: { zh: '中国澳门', continent: '亚洲' },
  JPN: { zh: '日本', continent: '亚洲' },
  KOR: { zh: '韩国', continent: '亚洲' },
  SGP: { zh: '新加坡', continent: '亚洲' },
  THA: { zh: '泰国', continent: '亚洲' },
  MYS: { zh: '马来西亚', continent: '亚洲' },
  IDN: { zh: '印度尼西亚', continent: '亚洲' },
  PHL: { zh: '菲律宾', continent: '亚洲' },
  VNM: { zh: '越南', continent: '亚洲' },
  IND: { zh: '印度', continent: '亚洲' },
  PAK: { zh: '巴基斯坦', continent: '亚洲' },
  BGD: { zh: '孟加拉国', continent: '亚洲' },
  LKA: { zh: '斯里兰卡', continent: '亚洲' },
  MNG: { zh: '蒙古', continent: '亚洲' },
  KAZ: { zh: '哈萨克斯坦', continent: '亚洲' },
  UZB: { zh: '乌兹别克斯坦', continent: '亚洲' },
  KGZ: { zh: '吉尔吉斯斯坦', continent: '亚洲' },
  ISR: { zh: '以色列', continent: '亚洲' },
  SAU: { zh: '沙特阿拉伯', continent: '亚洲' },
  ARE: { zh: '阿联酋', continent: '亚洲' },
  IRN: { zh: '伊朗', continent: '亚洲' },
  DEU: { zh: '德国', continent: '欧洲' },
  GBR: { zh: '英国', continent: '欧洲' },
  FRA: { zh: '法国', continent: '欧洲' },
  ITA: { zh: '意大利', continent: '欧洲' },
  ESP: { zh: '西班牙', continent: '欧洲' },
  PRT: { zh: '葡萄牙', continent: '欧洲' },
  SWE: { zh: '瑞典', continent: '欧洲' },
  NOR: { zh: '挪威', continent: '欧洲' },
  FIN: { zh: '芬兰', continent: '欧洲' },
  DNK: { zh: '丹麦', continent: '欧洲' },
  ISL: { zh: '冰岛', continent: '欧洲' },
  IRL: { zh: '爱尔兰', continent: '欧洲' },
  NLD: { zh: '荷兰', continent: '欧洲' },
  BEL: { zh: '比利时', continent: '欧洲' },
  CHE: { zh: '瑞士', continent: '欧洲' },
  AUT: { zh: '奥地利', continent: '欧洲' },
  POL: { zh: '波兰', continent: '欧洲' },
  CZE: { zh: '捷克', continent: '欧洲' },
  SVK: { zh: '斯洛伐克', continent: '欧洲' },
  HUN: { zh: '匈牙利', continent: '欧洲' },
  ROU: { zh: '罗马尼亚', continent: '欧洲' },
  BGR: { zh: '保加利亚', continent: '欧洲' },
  GRC: { zh: '希腊', continent: '欧洲' },
  TUR: { zh: '土耳其', continent: '欧洲' },
  UKR: { zh: '乌克兰', continent: '欧洲' },
  RUS: { zh: '俄罗斯', continent: '欧洲' },
  LTU: { zh: '立陶宛', continent: '欧洲' },
  LVA: { zh: '拉脱维亚', continent: '欧洲' },
  EST: { zh: '爱沙尼亚', continent: '欧洲' },
  USA: { zh: '美国', continent: '北美洲' },
  CAN: { zh: '加拿大', continent: '北美洲' },
  MEX: { zh: '墨西哥', continent: '北美洲' },
  GRL: { zh: '格陵兰', continent: '北美洲' },
  CRI: { zh: '哥斯达黎加', continent: '北美洲' },
  PAN: { zh: '巴拿马', continent: '北美洲' },
  CUB: { zh: '古巴', continent: '北美洲' },
  BRA: { zh: '巴西', continent: '南美洲' },
  ARG: { zh: '阿根廷', continent: '南美洲' },
  CHL: { zh: '智利', continent: '南美洲' },
  COL: { zh: '哥伦比亚', continent: '南美洲' },
  PER: { zh: '秘鲁', continent: '南美洲' },
  ECU: { zh: '厄瓜多尔', continent: '南美洲' },
  URY: { zh: '乌拉圭', continent: '南美洲' },
  BOL: { zh: '玻利维亚', continent: '南美洲' },
  VEN: { zh: '委内瑞拉', continent: '南美洲' },
  PRY: { zh: '巴拉圭', continent: '南美洲' },
  AUS: { zh: '澳大利亚', continent: '大洋洲' },
  NZL: { zh: '新西兰', continent: '大洋洲' },
  FJI: { zh: '斐济', continent: '大洋洲' },
  PNG: { zh: '巴布亚新几内亚', continent: '大洋洲' },
  ZAF: { zh: '南非', continent: '非洲' },
  EGY: { zh: '埃及', continent: '非洲' },
  MAR: { zh: '摩洛哥', continent: '非洲' },
  DZA: { zh: '阿尔及利亚', continent: '非洲' },
  TUN: { zh: '突尼斯', continent: '非洲' },
  KEN: { zh: '肯尼亚', continent: '非洲' },
  ETH: { zh: '埃塞俄比亚', continent: '非洲' },
  NGA: { zh: '尼日利亚', continent: '非洲' },
  TZA: { zh: '坦桑尼亚', continent: '非洲' },
  NAM: { zh: '纳米比亚', continent: '非洲' },
  ATA: { zh: '南极洲', continent: '南极洲' },
};

export function inferContinentFromGeo(
  lat?: number | null,
  lon?: number | null,
  countryCode?: string,
  kind?: HubStreamKind,
): string {
  const code = countryCode?.trim().toUpperCase();
  if (code && COUNTRY_ZH_MAP[code]) {
    return COUNTRY_ZH_MAP[code].continent;
  }
  if (typeof lat === 'number' && Number.isFinite(lat) && typeof lon === 'number' && Number.isFinite(lon)) {
    if (lat <= -60) return '南极洲';
    if (lon >= -170 && lon <= -30) return lat >= 12 ? '北美洲' : '南美洲';
    if (lon > -30 && lon <= 60) {
      if (lat >= 35) return '欧洲';
      if (lat <= 35 && lon >= 34 && lat >= 12) return '亚洲';
      return '非洲';
    }
    if (lon > 60 && lon <= 180) {
      return lat <= -10 && lon >= 110 ? '大洋洲' : '亚洲';
    }
  }
  if (kind && kind !== 'OBS') return '全球产品';
  return '其他区域';
}

export function formatCountryLabel(countryCode?: string): string {
  const code = countryCode?.trim().toUpperCase();
  if (!code) return '未标注';
  const entry = COUNTRY_ZH_MAP[code];
  return entry ? `${entry.zh} (${code})` : code;
}

export function parseConstellations(systems?: string, details?: string, messages?: number[]): ConstellationCode[] {
  const found = new Set<ConstellationCode>();
  const text = `${systems ?? ''} ${details ?? ''}`.toUpperCase();
  const tokens = text.split(/[^A-Z0-9]+/).filter(Boolean);
  for (const tok of tokens) {
    if (tok === 'G' || tok === 'GPS' || tok === 'SYSGPS') found.add('G');
    else if (tok === 'R' || tok === 'GLO' || tok === 'GLONASS' || tok === 'SYSGLO') found.add('R');
    else if (tok === 'E' || tok === 'GAL' || tok === 'GALILEO' || tok === 'SYSGAL') found.add('E');
    else if (tok === 'C' || tok === 'BDS' || tok === 'BEIDOU' || tok === 'BD2' || tok === 'BD3' || tok === 'SYSBDS')
      found.add('C');
    else if (tok === 'J' || tok === 'QZS' || tok === 'QZSS' || tok === 'SYSQZS') found.add('J');
  }
  for (const msg of messages ?? []) {
    if ((msg >= 1001 && msg <= 1004) || msg === 1019 || (msg >= 1071 && msg <= 1077)) found.add('G');
    else if ((msg >= 1009 && msg <= 1012) || msg === 1020 || (msg >= 1081 && msg <= 1087)) found.add('R');
    else if (msg === 1045 || msg === 1046 || (msg >= 1091 && msg <= 1097)) found.add('E');
    else if (msg === 1042 || (msg >= 1121 && msg <= 1127)) found.add('C');
    else if (msg === 1044 || (msg >= 1111 && msg <= 1117)) found.add('J');
  }
  const order: ConstellationCode[] = ['G', 'C', 'E', 'R', 'J'];
  return order.filter((c) => found.has(c));
}

export function ssrContents(messages: number[], details = '', subtypes: number[] = []): string[] {
  const types = new Set<string>();
  const groups = [
    [1057, 1058, 1059, 1060],
    [1063, 1064, 1065, 1066],
    [1240, 1241, 1242, 1243],
    [1246, 1247, 1248, 1249],
    [1252, 1253, 1254, 1255],
    [1258, 1259, 1260, 1261],
  ];
  const add = (part: number) => {
    if (part === 1 || part === 3) types.add('ORB');
    if (part === 2 || part === 3 || part === 4) types.add('CLK');
    if (part === 5) types.add('CODE_OSB');
    if (part === 6) types.add('PHASE_OSB');
  };
  for (const id of messages) {
    for (const [orbit, clock, bias, combined] of groups) {
      if (id === orbit) add(1);
      if (id === clock || id === combined + 2) add(2);
      if (id === combined) add(3);
      if (id === bias) add(5);
    }
    if (id >= 1265 && id <= 1270) add(6);
  }
  const advertised = [...details.matchAll(/\b4076[_ .-](\d{1,3})\b/g)].map((match) => Number(match[1]));
  for (const subtype of [...advertised, ...subtypes]) {
    if (subtype >= 21 && subtype <= 127) add(subtype % 20);
  }
  return ['ORB', 'CLK', 'CODE_OSB', 'PHASE_OSB'].filter((type) => types.has(type));
}

export function ssrContentsLabel(types: string[]): string {
  const orbit = types.includes('ORB');
  const clock = types.includes('CLK');
  const code = types.includes('CODE_OSB');
  const phase = types.includes('PHASE_OSB');
  return [
    orbit && clock ? '轨道钟差' : orbit ? '轨道' : clock ? '钟差' : '',
    code && phase ? '码/相位 OSB' : code ? '码 OSB' : phase ? '相位 OSB' : '',
  ]
    .filter(Boolean)
    .join(' + ');
}

export function inferHubStreamKind(m: NtripMountpoint): HubStreamKind {
  if (/ATMO|IONO|IONC|TROP|PPP-RTK|STEC/i.test(m.mountpoint) || m.messages.includes(4073)) {
    return 'ATMO';
  }
  const contents = ssrContents(m.messages, m.details);
  if (contents.includes('ORB') || contents.includes('CLK')) return 'SSR';
  if (contents.length || /^(OSB|BIAS|DCB)/i.test(m.mountpoint)) return 'BIAS';
  if (m.kinds.includes('SSR') || /^(SSR|CLK|ORB|HAS|B2B|CLAS)/i.test(m.mountpoint)) {
    return 'SSR';
  }
  if (!m.kinds.includes('OBS') && (m.kinds.includes('EPH') || /^(BCEP|EPH|RTCM3EPH)/i.test(m.mountpoint))) {
    return 'EPH';
  }
  return 'OBS';
}

export function inferHubStreamRoles(m: NtripMountpoint): HubStreamKind[] {
  const roles = new Set<HubStreamKind>();
  const contents = ssrContents(m.messages, m.details);
  const hasAtmo = /ATMO|IONO|IONC|TROP|PPP-RTK|STEC/i.test(m.mountpoint) || m.messages.includes(4073);
  const hasOrbClk = contents.includes('ORB') || contents.includes('CLK');
  const hasOsb = contents.some((c) => c.endsWith('_OSB'));

  if (m.kinds.includes('OBS')) roles.add('OBS');
  if (hasOrbClk || m.kinds.includes('SSR') || /^(SSR|CLK|ORB|HAS|B2B|CLAS)/i.test(m.mountpoint)) {
    roles.add('SSR');
  }
  if ((hasOsb && (!hasOrbClk || hasAtmo)) || /^(OSB|BIAS|DCB)/i.test(m.mountpoint)) {
    roles.add('BIAS');
  }
  if (hasAtmo) roles.add('ATMO');
  if (!m.kinds.includes('OBS') && (m.kinds.includes('EPH') || /^(BCEP|EPH|RTCM3EPH)/i.test(m.mountpoint))) {
    roles.add('EPH');
  }
  if (roles.size === 0) roles.add(inferHubStreamKind(m));
  const order: HubStreamKind[] = ['OBS', 'SSR', 'BIAS', 'ATMO', 'EPH'];
  return order.filter((k) => roles.has(k));
}

export function streamPoolCategory(kind: HubStreamKind): StreamPoolCategory {
  if (kind === 'SSR' || kind === 'BIAS') return 'PRODUCT';
  if (kind === 'EPH') return 'EPH';
  if (kind === 'ATMO') return 'ATMO';
  return 'OBS';
}

export function streamPoolCategories(roles: HubStreamKind[]): StreamPoolCategory[] {
  const cats = new Set<StreamPoolCategory>();
  for (const r of roles) cats.add(streamPoolCategory(r));
  return [...cats];
}
