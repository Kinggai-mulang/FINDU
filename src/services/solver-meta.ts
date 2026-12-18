import type {
  DomainTier,
  DynamicsTier,
  EnvironmentTier,
  HubSolverMode,
  ObsQualityTier,
  SolverPModeCode,
} from '../../contracts';

export interface SolverModeMeta {
  code: SolverPModeCode;
  hubMode: HubSolverMode | 'RECORD';
  label: string;
  shortDesc: string;
  disabled?: boolean;
  disabledReason?: string;
  usesAr: boolean;
  doubleStation: boolean;
  usesProducts: boolean;
  usesAtmo: boolean;
  realtimeOnly?: boolean;
}

export const SOLVER_MODES: readonly SolverModeMeta[] = [
  {
    code: '0',
    hubMode: 'RECORD',
    label: '录制/解码',
    shortDesc: '仅接收原始数据流或解码观测，不执行定位解算',
    usesAr: false,
    doubleStation: false,
    usesProducts: false,
    usesAtmo: false,
    realtimeOnly: true,
  },
  {
    code: '1',
    hubMode: 'SPP',
    label: 'SPP',
    shortDesc: '单点定位（仅需流动站观测与广播星历）',
    usesAr: false,
    doubleStation: false,
    usesProducts: false,
    usesAtmo: false,
  },
  {
    code: '2',
    hubMode: 'PPP',
    label: 'PPP',
    shortDesc: '精密单点定位（配合 AR 模式支持浮点或模糊度固定）',
    usesAr: true,
    doubleStation: false,
    usesProducts: true,
    usesAtmo: false,
  },
  {
    code: '3',
    hubMode: 'PPP-RTK',
    label: 'PPP-RTK',
    shortDesc: '区域大气增强精密单点定位（引擎自动启用电离层与对流层约束）',
    usesAr: true,
    doubleStation: false,
    usesProducts: true,
    usesAtmo: true,
  },
  {
    code: '4',
    hubMode: 'PPP-LEO',
    label: 'PPP-LEO',
    shortDesc: '低轨卫星增强定位（引擎暂未开放）',
    disabled: true,
    disabledReason: '暂不支持',
    usesAr: true,
    doubleStation: false,
    usesProducts: true,
    usesAtmo: false,
  },
  {
    code: '5',
    hubMode: 'RTD',
    label: 'RTD',
    shortDesc: '伪距差分相对定位（双站，无需模糊度固定）',
    usesAr: false,
    doubleStation: true,
    usesProducts: false,
    usesAtmo: false,
  },
  {
    code: '6',
    hubMode: 'RTK',
    label: 'RTK',
    shortDesc: '载波相位实时动态相对定位（双站）',
    usesAr: true,
    doubleStation: true,
    usesProducts: false,
    usesAtmo: false,
  },
];

export const POST_SOLVER_MODES = SOLVER_MODES.filter((m) => !m.realtimeOnly);

export const AR_MODES = [
  { value: '0', label: '关闭(浮点)', short: '浮点' },
  { value: '1', label: '单历元', short: '单历元' },
  { value: '2', label: '连续固定', short: '连续' },
  { value: '3', label: '固定保持', short: '保持' },
] as const;

export interface TierStop<T extends string = string> {
  value: T;
  label: string;
  hint: string;
}

export interface SolverTierDimension<T extends string = string> {
  key: 'obsQuality' | 'dynamics' | 'domain' | 'environment';
  optKey: 'GNSS_ObsQuality' | 'GNSS_Dynamics' | 'GNSS_Domain' | 'GNSS_Environment';
  label: string;
  defaultValue: T;
  stops: readonly TierStop<T>[];
}

export const OBS_QUALITY_STOPS: readonly TierStop<ObsQualityTier>[] = [
  { value: 'SURVEY', label: '测量型', hint: '测量型接收机与稳定天线，连续载波观测' },
  { value: 'DEFAULT', label: '默认', hint: '通用标准观测随机模型' },
  { value: 'NAVIGATION', label: '导航型', hint: '常规导航模组与小型天线，加强信噪比筛选' },
  { value: 'HANDHELD', label: '手持型', hint: '内置天线，载波连续性较弱' },
];

export const DYNAMICS_STOPS: readonly TierStop<DynamicsTier>[] = [
  { value: 'STATIC', label: '静态', hint: '测站静止固定（静态位置估计模型）' },
  { value: 'SMOOTH', label: '平稳', hint: '低速平稳移动，约束垂向速度' },
  { value: 'DEFAULT', label: '默认', hint: '通用动态运动模型' },
  { value: 'VEHICLE', label: '车载', hint: '常规车辆加减速与转弯机动' },
  { value: 'AGILE', label: '高机动', hint: '急转、急停或剧烈机动场景' },
];

export const DOMAIN_STOPS: readonly TierStop<DomainTier>[] = [
  { value: 'LAND', label: '地面', hint: '地面载体运行域' },
  { value: 'DEFAULT', label: '默认', hint: '通用运动先验边界' },
  { value: 'AIR', label: '空中', hint: '航空/无人机运行域，放开垂向速度限制' },
];

export const ENVIRONMENT_STOPS: readonly TierStop<EnvironmentTier>[] = [
  { value: 'OPEN', label: '开阔', hint: '天空视野开阔，低多径环境' },
  { value: 'DEFAULT', label: '默认', hint: '通用筛选、抗差与恢复策略' },
  { value: 'OBSTRUCTED', label: '遮挡', hint: '城市峡谷、林荫遮挡与多径断续环境' },
];

export const SOLVER_TIER_DIMENSIONS: readonly SolverTierDimension[] = [
  {
    key: 'obsQuality',
    optKey: 'GNSS_ObsQuality',
    label: '观测质量',
    defaultValue: 'DEFAULT',
    stops: OBS_QUALITY_STOPS,
  },
  {
    key: 'dynamics',
    optKey: 'GNSS_Dynamics',
    label: '运动模型',
    defaultValue: 'DEFAULT',
    stops: DYNAMICS_STOPS,
  },
  {
    key: 'domain',
    optKey: 'GNSS_Domain',
    label: '运行域',
    defaultValue: 'DEFAULT',
    stops: DOMAIN_STOPS,
  },
  {
    key: 'environment',
    optKey: 'GNSS_Environment',
    label: '观测环境',
    defaultValue: 'DEFAULT',
    stops: ENVIRONMENT_STOPS,
  },
];

export interface SolverTiersValue {
  obsQuality: ObsQualityTier;
  dynamics: DynamicsTier;
  domain: DomainTier;
  environment: EnvironmentTier;
}

export const DEFAULT_SOLVER_TIERS: SolverTiersValue = {
  obsQuality: 'DEFAULT',
  dynamics: 'DEFAULT',
  domain: 'DEFAULT',
  environment: 'DEFAULT',
};

export function normalizeTierValue<T extends string>(
  raw: string | undefined,
  stops: readonly TierStop<T>[],
  fallback: T,
): T {
  const up = (raw ?? '').trim().toUpperCase();
  const hit = stops.find((s) => s.value === up);
  return hit ? hit.value : fallback;
}

export function tiersFromOpt(values: Record<string, string>): SolverTiersValue {
  return {
    obsQuality: normalizeTierValue(values.GNSS_ObsQuality, OBS_QUALITY_STOPS, 'DEFAULT'),
    dynamics: normalizeTierValue(values.GNSS_Dynamics, DYNAMICS_STOPS, 'DEFAULT'),
    domain: normalizeTierValue(values.GNSS_Domain, DOMAIN_STOPS, 'DEFAULT'),
    environment: normalizeTierValue(values.GNSS_Environment, ENVIRONMENT_STOPS, 'DEFAULT'),
  };
}

export function modeMetaByCode(code?: string): SolverModeMeta {
  return SOLVER_MODES.find((m) => m.code === code) ?? SOLVER_MODES[2];
}

export function modeMetaByHub(hubMode?: string): SolverModeMeta {
  if (hubMode === 'PPP-AR') return SOLVER_MODES[2];
  return SOLVER_MODES.find((m) => m.hubMode === hubMode) ?? SOLVER_MODES[2];
}

export function normalizeHubMode(mode?: string): HubSolverMode {
  if (mode === 'PPP-AR') return 'PPP';
  if (mode === 'SPP' || mode === 'PPP' || mode === 'PPP-RTK' || mode === 'RTD' || mode === 'RTK') return mode;
  return 'PPP';
}

export function isDoubleStationCode(code?: string): boolean {
  return code === '5' || code === '6';
}

export function isPppCode(code?: string): boolean {
  return code === '2' || code === '3';
}

export function isPppRtkCode(code?: string): boolean {
  return code === '3';
}

export function isSppCode(code?: string): boolean {
  return code === '1';
}

export function modeUsesAr(code?: string): boolean {
  return modeMetaByCode(code).usesAr;
}

export function dynamicsShortLabel(dynamics?: string, motion?: string): string {
  const eff = dynamics
    ? normalizeTierValue(dynamics, DYNAMICS_STOPS, 'DEFAULT')
    : motion === 'static'
      ? 'STATIC'
      : 'DEFAULT';
  return DYNAMICS_STOPS.find((s) => s.value === eff)?.label ?? '默认';
}

export function arShortLabel(arMode?: string): string {
  return AR_MODES.find((m) => m.value === arMode)?.short ?? '连续';
}
