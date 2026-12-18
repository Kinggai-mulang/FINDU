import type { Epoch, Solution } from '../../contracts';

export const fileColors = ['#4ea1ff', '#38d9a9', '#f6a64d', '#b892ff', '#f27894', '#56cfe1', '#95d65c', '#f07167'];
export const directionColors = { e: '#4ea1ff', n: '#38d9a9', u: '#f6a64d' } as const;
export const solutionGroups = [
  { name: '计算参考', states: ['REFERENCE'], color: '#5bd8bc' },
  { name: '固定解', states: ['FIX', 'HOLD'], color: '#58d8af' },
  { name: '部分固定', states: ['FLOFIX'], color: '#ac9afa' },
  { name: '浮点解', states: ['FLOAT'], color: '#79afff' },
  { name: '码解', states: ['CODE'], color: '#efbd75' },
  { name: '单点解', states: ['SPP', 'SPP_EKF'], color: '#e494a8' },
  { name: '预测 / 无解', states: ['PRE', 'NONE'], color: '#8290a5' },
] as const;
export function solutionColor(solution: Solution) {
  return solutionGroups.find((g) => (g.states as readonly string[]).includes(solution))?.color ?? '#8290a5';
}
/** Only include epochs whose own solution belongs to `states`; never bridge from an adjacent different state. */
export function coloredData(epochs: Epoch[], states: readonly string[], values: (e: Epoch) => number[]) {
  return epochs.map((e) =>
    states.includes(e.solution)
      ? [...values(e), e.solution, e.time]
      : [...values(e).map(() => null), e.solution, e.time],
  );
}
export function equalExtent(epochs: Epoch[], width: number, height: number) {
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (const e of epochs) {
    if (!Number.isFinite(e.e) || !Number.isFinite(e.n)) continue;
    minX = Math.min(minX, e.e);
    maxX = Math.max(maxX, e.e);
    minY = Math.min(minY, e.n);
    maxY = Math.max(maxY, e.n);
  }
  if (!Number.isFinite(minX)) return { minX: -1, maxX: 1, minY: -1, maxY: 1 };
  const cx = (minX + maxX) / 2,
    cy = (minY + maxY) / 2;
  const unit =
    Math.max((maxX - minX) / Math.max(width, 1), (maxY - minY) / Math.max(height, 1), 0.002 / Math.max(height, 1)) *
    1.12;
  return {
    minX: cx - (unit * width) / 2,
    maxX: cx + (unit * width) / 2,
    minY: cy - (unit * height) / 2,
    maxY: cy + (unit * height) / 2,
  };
}

const hashSuffix = /\s·\s[0-9a-f]{6,}$/;
/**
 * Short legend labels for compared results: the common prefix and suffix are dropped
 * (`…_30S_MO_KIN_BetaV0.605 · ba6d9a` / `…_STA_…` → `KIN` / `STA`). Falls back to the full names
 * whenever the short ones would be empty or ambiguous.
 */
export function distinctNames(names: string[]): string[] {
  if (names.length < 2) return names;
  const shorten = (input: string[]) => {
    const tokens = input.map((n) => n.split(/([_\-\s·.]+)/));
    const first = tokens[0];
    let p = 0;
    while (tokens.every((t) => p < t.length - 1 && t[p] === first[p])) p++;
    let s = 0;
    while (tokens.every((t) => s < t.length - p - 1 && t[t.length - 1 - s] === first[first.length - 1 - s])) s++;
    return tokens.map((t) =>
      t
        .slice(p, t.length - s)
        .join('')
        .replace(/^[_\-\s·.]+|[_\-\s·.]+$/g, ''),
    );
  };
  const unique = (out: string[]) => out.every(Boolean) && new Set(out).size === out.length;
  const withoutHash = shorten(names.map((n) => n.replace(hashSuffix, '')));
  if (unique(withoutHash)) return withoutHash;
  const withHash = shorten(names);
  return unique(withHash) ? withHash : names;
}
