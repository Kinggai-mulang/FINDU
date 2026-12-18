import type { BiasComparison, BiasKind, BiasRow, BiasSign } from '../../contracts';

/** Short account of the sign a test product was compared with, empty when it was used as given. */
export function signText(sign: BiasSign | undefined): string {
  if (!sign || (sign.code > 0 && sign.phase > 0)) return '';
  const what = sign.code < 0 && sign.phase < 0 ? '码和相位偏差' : sign.code < 0 ? '码偏差' : '相位偏差';
  return `${what}已取反${sign.auto ? '（自动判断）' : ''}`;
}

/** Display order: ambiguity-fixing wide-lane & physical narrow-lane first, then code biases and DCBs. */
export const kindOrder: BiasKind[] = ['wl', 'nlc', 'code', 'dcb', 'codec', 'nl', 'phase'];
/** Primary tabs shown by default; raw single-frequency phase & uncoupled NL are hidden behind an optional toggle. */
export const primaryBiasKinds: BiasKind[] = ['wl', 'nlc', 'code', 'dcb', 'codec'];
export const kindNames: Record<BiasKind, string> = {
  wl: '宽巷（WL）',
  nlc: '窄巷（NL）',
  code: '码偏差（OSB）',
  dcb: '码间差（DCB）',
  codec: '码偏差+钟差',
  nl: '单频相位波动（无钟差）',
  phase: '原始单频相位',
};
export const kindNotes: Record<BiasKind, string> = {
  wl: '各双频组合的宽巷偏差分布（如 GPS L1-L2/L1-L5、Galileo E1-E5a/E5b/E6、BDS B1I-B3I/B1C-B2a 等）：同星码相组合天然消除卫星钟差，去历元公共基准后取小数周。±0.1 周为跨产品一致性门限。',
  nlc: '物理窄巷（NL）：联合两份产品的无电离层相位偏差、卫星钟差（CLK）与 SP3 径向轨道补偿，并按整周宽巷对齐，直接评估跨产品相位模糊度一致性（单位：周，±0.1 周内越高越一致）。',
  code: '单频码 OSB 差值，已扣除每历元、每系统、每信号的星间中位数，单位 ns（1 ns ≈ 0.30 m）。受各机构钟差参考信号约定影响，建议结合 DCB 与「码偏差+钟差」综合核查。',
  dcb: '同星双频码偏差之差（频间偏差 DCB），已扣除每历元星间中位数，单位 ns；可消除同星共同钟差基准偏移。',
  codec: '比较两份产品的“码偏差 − 卫星钟差”，单位 ns，需各自配套钟差文件，用于消除一致定义下的共同钟差基准项。',
  nl: '仅参考：未联合卫星钟差的单频相位 OSB 日内波动（去掉逐星常量），波动里仍混有两份产品的卫星钟差差异。',
  phase:
    '仅参考：原始单频相位 OSB 小数周差，未联合卫星钟差（0.1 ns 钟差即对应约 0.5 周），跨产品直接比较无独立物理意义。',
};

export const unitLabel = (unit: BiasRow['unit']) => (unit === 'ns' ? 'ns' : '周');
export const digits = (unit: BiasRow['unit']) => (unit === 'ns' ? 3 : 3);
export const fixed = (value: number | null | undefined, unit: BiasRow['unit']) =>
  value === null || value === undefined || !Number.isFinite(value) ? '—' : value.toFixed(digits(unit));

/** Rows with no meaningful standalone comparison across analysis centres get a lighter treatment. */
export const isReferenceOnly = (kind: BiasKind) => kind === 'phase' || kind === 'nl';
export const isCyclic = (kind: BiasKind) => kind === 'phase' || kind === 'wl' || kind === 'nl' || kind === 'nlc';

/** Label of grid epoch `k`, e.g. `09-19 17:35`; the products' own time system, no zone shift. */
export function epochLabel(result: Pick<BiasComparison, 'start' | 'step'>, k: number): string {
  const stamp = new Date(Date.parse(`${result.start}Z`) + k * result.step * 1000).toISOString();
  return `${stamp.slice(5, 10)} ${stamp.slice(11, 16)}`;
}

export function biasCsv(results: BiasComparison[]): string {
  const lines = ['产品,卫星,系统,信号,类型,均值,RMS,日内标准差,历元数,异常,单位'];
  for (const result of results) {
    for (const item of result.items) {
      const unit = isCyclic(item.kind) ? '周' : 'ns';
      lines.push(
        [
          JSON.stringify(result.name),
          item.sat,
          item.system,
          JSON.stringify(item.signal),
          item.kind,
          item.mean.toFixed(5),
          item.rms.toFixed(5),
          item.temporalStd.toFixed(5),
          item.n,
          item.outlier ? '是' : '',
          unit,
        ].join(','),
      );
    }
  }
  return lines.join('\r\n') + '\r\n';
}
