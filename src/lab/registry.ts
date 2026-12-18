/**
 * Declarative registry for IPSPOS GNSSCtrl atomic actions and GNSSProbe status dictionaries.
 *
 * Future engine changes (adding/removing an atomic action or probe column) only require
 * updating this single registry file — timeline tracks, context menus, hotkeys, and
 * patch serialization adapt automatically.
 */
import type { LabMode } from '../../contracts';
import { palette } from '../theme';

export type ActionModuleId = 'obs' | 'continuity' | 'stochastic' | 'reference' | 'atmosphere';
export type ActionTiming = 'range' | 'impulse';
export type ActionTargetKind = 'sat_freq_obs' | 'sat_freq' | 'sat' | 'q_group' | 'atmo_sat' | 'flag' | 'scalar';

export interface LabActionDef {
  key: string;
  label: string;
  shortLabel: string;
  module: ActionModuleId;
  moduleLabel: string;
  timing: ActionTiming;
  modes: LabMode[];
  requiresAtmoNet?: boolean;
  targetKind: ActionTargetKind;
  shortcut?: string;
  color: string;
  /** Matching names emitted by IPSPOS `FormatCtrlReceipt` in `ep.ctrl`. */
  receiptNames: string[];
  example: string;
  description: string;
  scalePresets?: number[];
  defaultScale?: number;
  qGroups?: { key: string; label: string }[];
}

export const ACTION_COLORS: Record<ActionModuleId, string> = {
  obs: palette.error, // #f27488 coral red
  continuity: '#b49af5', // violet impulse
  stochastic: palette.warning, // #f2b857 amber
  reference: palette.primary, // #5b9dff crisp blue
  atmosphere: palette.success, // #38d9a9 teal
};

export const SCALE_PRESETS = [0.25, 0.5, 1, 2, 4, 10, 25, 100] as const;
export const P_FADE_PRESETS = [4, 25, 100] as const;
export const LEGACY_REMOVED_ACTIONS = new Set(['r_phase']);

export const ACTION_REGISTRY: LabActionDef[] = [
  {
    key: 'mask_obs',
    label: '屏蔽观测',
    shortLabel: '屏蔽',
    module: 'obs',
    moduleLabel: '观测准入',
    timing: 'range',
    modes: ['RTK', 'RTD', 'PPP', 'PPP-RTK'],
    targetKind: 'sat_freq_obs',
    shortcut: 'X',
    color: ACTION_COLORS.obs,
    receiptNames: ['mask_obs'],
    example: 'C25:0P / C25:0L / C25',
    description: '硬屏蔽指定卫星、频点或码/相位观测（离开时间窗自动恢复）',
  },
  {
    key: 'ar_excl',
    label: '仅踢出 AR',
    shortLabel: '踢AR',
    module: 'obs',
    moduleLabel: 'AR 排除',
    timing: 'range',
    modes: ['RTK', 'RTD', 'PPP', 'PPP-RTK'],
    targetKind: 'sat_freq',
    shortcut: 'E',
    color: '#e88bd5',
    receiptNames: ['ar_excl'],
    example: 'C25 / C25:0 / G',
    description: '保留该星/频点参与浮点滤波，仅将其从模糊度固定（AR）候选集中排除',
  },
  {
    key: 'ar_veto',
    label: '否决 AR 固定',
    shortLabel: '否AR',
    module: 'obs',
    moduleLabel: 'AR 否决',
    timing: 'range',
    modes: ['RTK', 'RTD', 'PPP', 'PPP-RTK'],
    targetKind: 'flag',
    color: ACTION_COLORS.obs,
    receiptNames: ['ar_veto'],
    example: '1',
    description: '单向否决 AR 固定结果并退回浮点解（对应 ar.fail=6 VETO）',
  },
  {
    key: 'r_code',
    label: '伪距调权',
    shortLabel: '码权',
    module: 'stochastic',
    moduleLabel: '随机模型',
    timing: 'range',
    modes: ['RTK', 'RTD', 'PPP', 'PPP-RTK'],
    targetKind: 'sat_freq',
    shortcut: 'D',
    color: ACTION_COLORS.stochastic,
    receiptNames: ['r_code', 'r_scale'],
    example: 'C25:100 / C25:0:25',
    description: '伪距观测方差倍率（>1 降权，<1 提权）',
    scalePresets: [...SCALE_PRESETS],
    defaultScale: 25,
  },
  {
    key: 'p_fade',
    label: '协方差退化',
    shortLabel: 'P退化',
    module: 'stochastic',
    moduleLabel: '随机模型',
    timing: 'impulse',
    modes: ['RTK', 'RTD', 'PPP', 'PPP-RTK'],
    targetKind: 'scalar',
    color: ACTION_COLORS.stochastic,
    receiptNames: ['p_fade'],
    example: '4 / 25 / 100',
    description: '单发脉冲：保相关整体放大滤波状态协方差 StateP *= λ（常用档位 4 / 25 / 100）',
    scalePresets: [...P_FADE_PRESETS],
    defaultScale: 25,
  },
  {
    key: 'q_scale',
    label: '过程噪声调权',
    shortLabel: 'Q噪',
    module: 'stochastic',
    moduleLabel: '随机模型',
    timing: 'range',
    modes: ['RTK', 'RTD', 'PPP', 'PPP-RTK'],
    targetKind: 'q_group',
    color: ACTION_COLORS.stochastic,
    receiptNames: ['q_scale'],
    example: 'pos:10 / zwd:4 / ion:4',
    description: '按状态组调节滤波过程噪声方差倍率（BetaV635 仅允许 pos / zwd / ion）',
    scalePresets: [...SCALE_PRESETS],
    defaultScale: 10,
    qGroups: [
      { key: 'pos', label: '位置/速度 (pos)' },
      { key: 'zwd', label: '湿延迟 (zwd)' },
      { key: 'ion', label: '电离层 (ion)' },
    ],
  },
  {
    key: 'forbid_base',
    label: '禁止参考星',
    shortLabel: '禁参',
    module: 'reference',
    moduleLabel: '参考星策略',
    timing: 'range',
    modes: ['RTK', 'RTD', 'PPP', 'PPP-RTK'],
    targetKind: 'sat_freq',
    shortcut: 'B',
    color: ACTION_COLORS.reference,
    receiptNames: ['forbid_base'],
    example: 'G27 / C39:0 / G',
    description: '禁止指定卫星、频点或系统担任参考星',
  },
  {
    key: 'reset_amb',
    label: '重置模糊度',
    shortLabel: '断弧',
    module: 'continuity',
    moduleLabel: '连续性脉冲',
    timing: 'impulse',
    modes: ['RTK', 'RTD', 'PPP', 'PPP-RTK'],
    targetKind: 'sat_freq',
    shortcut: 'R',
    color: ACTION_COLORS.continuity,
    receiptNames: ['reset_amb'],
    example: 'G04:0 / G04',
    description: '单发脉冲：在窗口首历元强制单星/单频断弧并重置模糊度（禁止 ALL 或整系统）',
  },
  {
    key: 'clear_slip',
    label: '清除误报周跳',
    shortLabel: '保弧',
    module: 'continuity',
    moduleLabel: '连续性脉冲',
    timing: 'impulse',
    modes: ['RTK', 'RTD', 'PPP', 'PPP-RTK'],
    targetKind: 'sat_freq',
    shortcut: 'C',
    color: ACTION_COLORS.continuity,
    receiptNames: ['clear_slip'],
    example: 'G04:0 / G04',
    description: '单发脉冲：在窗口首历元清除单星/单频误报周跳并保持连续锁定（禁止 ALL 或整系统）',
  },
  {
    key: 'reset_ion',
    label: '重置斜电离层',
    shortLabel: '重电离',
    module: 'continuity',
    moduleLabel: '连续性脉冲',
    timing: 'impulse',
    modes: ['PPP', 'PPP-RTK'],
    targetKind: 'sat',
    color: ACTION_COLORS.continuity,
    receiptNames: ['reset_ion'],
    example: 'E11 / C3 / ALL',
    description: '单发脉冲：重置指定卫星/系统的斜电离层状态并清空约束缓存',
  },
  {
    key: 'reset_zwd',
    label: '重置天顶湿延迟',
    shortLabel: '重湿延',
    module: 'continuity',
    moduleLabel: '连续性脉冲',
    timing: 'impulse',
    modes: ['PPP', 'PPP-RTK'],
    targetKind: 'flag',
    color: ACTION_COLORS.continuity,
    receiptNames: ['reset_zwd'],
    example: '1',
    description: '单发脉冲：重置 PPP 天顶湿延迟（ZWD）状态',
  },
  {
    key: 'mask_atmo',
    label: '屏蔽区域大气约束',
    shortLabel: '屏大气',
    module: 'atmosphere',
    moduleLabel: '大气约束',
    timing: 'range',
    modes: ['PPP-RTK'],
    requiresAtmoNet: true,
    targetKind: 'atmo_sat',
    shortcut: 'A',
    color: ACTION_COLORS.atmosphere,
    receiptNames: ['mask_atmo'],
    example: 'E11 / trop / ALL',
    description: '屏蔽指定卫星外部 STEC 或对流层湿延迟（trop）区域约束',
  },
  {
    key: 'r_ion',
    label: '电离层约束调权',
    shortLabel: '电离权',
    module: 'atmosphere',
    moduleLabel: '大气约束',
    timing: 'range',
    modes: ['PPP-RTK'],
    requiresAtmoNet: true,
    targetKind: 'sat',
    color: ACTION_COLORS.atmosphere,
    receiptNames: ['r_atmo'],
    example: 'E11:25 / ALL:9',
    description: '调节外部区域 STEC 虚拟观测方差倍率',
    scalePresets: [...SCALE_PRESETS],
    defaultScale: 25,
  },
  {
    key: 'r_trop',
    label: '对流层约束调权',
    shortLabel: '对流权',
    module: 'atmosphere',
    moduleLabel: '大气约束',
    timing: 'range',
    modes: ['PPP-RTK'],
    requiresAtmoNet: true,
    targetKind: 'scalar',
    color: ACTION_COLORS.atmosphere,
    receiptNames: ['r_atmo'],
    example: '4',
    description: '调节外部湿延迟虚拟观测方差倍率',
    scalePresets: [...SCALE_PRESETS],
    defaultScale: 4,
  },
];

const ACTION_MAP = new Map(ACTION_REGISTRY.map((a) => [a.key, a]));

export function actionByKey(key: string): LabActionDef {
  return (
    ACTION_MAP.get(key) ?? {
      key,
      label: key,
      shortLabel: key.slice(0, 6),
      module: 'stochastic',
      moduleLabel: '扩展动作',
      timing: 'range',
      modes: ['RTK', 'RTD', 'PPP', 'PPP-RTK'],
      targetKind: 'sat',
      color: '#5ec8e5',
      receiptNames: [key],
      example: `${key}=...`,
      description: '引擎新增扩展控制键（自动兼容透传）',
    }
  );
}

export function availableActions(mode: LabMode, hasAtmoNet: boolean): LabActionDef[] {
  return ACTION_REGISTRY.filter((a) => {
    if (!a.modes.includes(mode)) return false;
    if (a.requiresAtmoNet && !hasAtmoNet) return false;
    return true;
  });
}

export function isPppFamily(mode: LabMode): boolean {
  return mode === 'PPP' || mode === 'PPP-RTK';
}

export function stepScalePreset(current: number, direction: 1 | -1): number {
  const presets = SCALE_PRESETS as readonly number[];
  let nearestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < presets.length; i++) {
    const d = Math.abs(Math.log2(presets[i]) - Math.log2(Math.max(0.01, current)));
    if (d < bestDist) {
      bestDist = d;
      nearestIdx = i;
    }
  }
  const nextIdx = Math.max(0, Math.min(presets.length - 1, nearestIdx + direction));
  return presets[nextIdx];
}

export const KNOWN_PROBE_BLOCKS = new Set(['ep', 'qc', 'flt', 'prod', 'base', 'sats', 'hist', 'atm', 'ar']);
/** Dense per-epoch diagnostic matrices intentionally excluded from FINDU display. */
export const IGNORED_PROBE_BLOCKS = new Set(['lin', 'dd']);

export const SOL_META: Record<number, { code: string; label: string; color: string }> = {
  0: { code: 'NONE', label: '无解', color: '#45546b' },
  1: { code: 'SPP', label: 'SPP', color: '#f27488' },
  2: { code: 'SPP_EKF', label: 'SPP-EKF', color: '#f59f64' },
  3: { code: 'PRE', label: '外推', color: '#b49af5' },
  4: { code: 'CODE', label: '码解/RTD', color: '#e88bd5' },
  5: { code: 'FLOAT', label: '浮点', color: '#f2b857' },
  6: { code: 'FLOFIX', label: '宽巷/部分', color: '#5ec8e5' },
  7: { code: 'FIX', label: '固定', color: '#38d9a9' },
  8: { code: 'HOLD', label: 'Hold', color: '#24b891' },
};

export function solMeta(sol: number) {
  return SOL_META[sol] ?? { code: `Q${sol}`, label: `状态${sol}`, color: '#6b7e99' };
}

export const AR_FAIL_PIPELINE: { code: number; short: string; label: string; desc: string }[] = [
  { code: 1, short: '候选', label: '候选数', desc: '有效候选模糊度不足 (NO_CAND)' },
  { code: 2, short: 'PDOP', label: 'PDOP 门控', desc: 'PAR 子集几何 PDOP 超限' },
  { code: 3, short: 'LAMBDA', label: 'LAMBDA', desc: 'Ratio / ADOP 检验未通过' },
  { code: 4, short: 'PosDif', label: 'PosDif', desc: '固定解与浮点解位置差超限' },
  { code: 5, short: '确认', label: '连续确认', desc: '瞬时固定但未通过连续一致确认' },
  { code: 6, short: '否决', label: 'AR 否决', desc: '外部动作 ar_veto=1 单向否决固定 (VETO)' },
];

export const AR_FAIL_LABELS: Record<number, string> = {
  0: '通过固定',
  1: '无足够候选',
  2: 'PDOP 超限',
  3: 'LAMBDA 未过',
  4: 'PosDif 超限',
  5: '连续确认未过',
  6: 'AR 已否决 (VETO)',
};

export const AR_METHOD_LABELS: Record<number, string> = {
  0: 'RTK-PAR',
  1: 'PPP-ILS',
  2: 'BIEROD',
  3: 'BIE',
  4: 'WLNL',
};

export const AMB_STATUS_META: Record<number, { code: string; label: string; color: string }> = {
  0: { code: 'NONE', label: '无', color: '#425066' },
  1: { code: 'FLO', label: '浮点', color: '#697b96' },
  2: { code: 'FLOFIX', label: '实值/部分', color: '#5ec8e5' },
  3: { code: 'INSTF', label: '瞬时', color: '#5b9dff' },
  4: { code: 'CONFIF', label: '待确认', color: '#8bb8ff' },
  5: { code: 'FIXED', label: '固定', color: '#38d9a9' },
  6: { code: 'HOLD', label: 'Hold', color: '#24b891' },
};

export const ATM_STATUS_META: Record<number, { label: string; short: string; color: string }> = {
  0: { label: '无参考', short: '无', color: '#52627b' },
  1: { label: '已采纳', short: '采纳', color: '#38d9a9' },
  2: { label: '3σ 剔除', short: '3σ剔', color: '#f27488' },
  3: { label: '非新鲜缓存', short: '缓存', color: '#8697b0' },
  4: { label: 'mask_atmo 屏蔽', short: '已屏', color: '#b49af5' },
};

export const OBSEVT_BITS: { bit: number; short: string; label: string; severe?: boolean }[] = [
  { bit: 0x02, short: '缺失', label: '观测缺失 (MISS)' },
  { bit: 0x04, short: '不健康', label: '卫星不健康 (SSVH)' },
  { bit: 0x08, short: '低仰角', label: '高度角不足 (ELEV)' },
  { bit: 0x10, short: '低SNR', label: '信噪比不足 (SNR)' },
  { bit: 0x20, short: '外删', label: '外部/手动屏蔽 (DELE)', severe: true },
  { bit: 0x40, short: '方程错', label: '列方程异常 (XMEQ)', severe: true },
  { bit: 0x100, short: '多普勒', label: '多普勒一致性剔除 (XDOP)', severe: true },
  { bit: 0x200, short: '验前v', label: '验前残差粗差 (Inno_v)', severe: true },
  { bit: 0x400, short: '验前nv', label: '验前标残粗差 (Inno_nv)', severe: true },
  { bit: 0x800, short: '验后v', label: '验后残差粗差 (Resi_v)', severe: true },
  { bit: 0x1000, short: '验后nv', label: '验后标残粗差 (Resi_nv)', severe: true },
  { bit: 0x2000, short: 'NLOS', label: 'NLOS / 多路径 (NLOS)', severe: true },
  { bit: 0x4000, short: '缺产品', label: '缺少精密轨钟/OSB (PRODUCT)' },
];

export const CS_BITS: { bit: number; short: string; label: string }[] = [
  { bit: 0x01, short: 'LLI', label: '接收机 LLI / Doppler' },
  { bit: 0x02, short: 'GF', label: '无几何组合 GF' },
  { bit: 0x04, short: 'MW', label: '宽巷组合 MW' },
  { bit: 0x08, short: '残差', label: '验后残差探测' },
  { bit: 0x10, short: '失锁', label: '失锁计数 OUTC' },
  { bit: 0x20, short: '全周跳', label: '全局周跳触发' },
  { bit: 0x40, short: 'TDCP', label: 'TDCP 探测周跳' },
];

export function decodeObsEvents(mask: number): { short: string; label: string; severe?: boolean }[] {
  if (!mask) return [];
  const list = OBSEVT_BITS.filter((b) => (mask & b.bit) !== 0);
  if (list.length === 0 && (mask & 0x80) !== 0) {
    return [{ short: '粗差', label: '观测粗差 (Outlier)', severe: true }];
  }
  return list;
}

export function decodeCycleSlips(mask: number): { short: string; label: string }[] {
  if (!mask) return [];
  return CS_BITS.filter((b) => (mask & b.bit) !== 0);
}
