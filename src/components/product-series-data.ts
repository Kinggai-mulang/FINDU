import { decimateIndices, DISPLAY_COLUMNS, FULL_DETAIL_LIMIT } from './decimate';

export type ProductTrace = { id: string; times: number[]; values: (number | null)[]; step: number };
export type ProductDrawing = { id: string; data: Float64Array; rawCount: number };
export type ProductDrawRequest = {
  id: number;
  traces?: ProductTrace[];
  selected: string[];
  all: boolean;
  range?: [number, number];
};

function lowerBound(times: number[], time: number) {
  let lo = 0,
    hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Window first, then retain extrema and both sides of every gap. Full resolution never touches statistics. */
export function drawProductTrace(
  trace: ProductTrace,
  all: boolean,
  range?: [number, number],
  columns = DISPLAY_COLUMNS,
): ProductDrawing {
  const { times, values, step } = trace;
  const start = range ? Math.max(0, lowerBound(times, range[0]) - 1) : 0;
  const end = range ? Math.min(times.length, lowerBound(times, range[1]) + 2) : times.length;
  const t = times.slice(start, end),
    v = values.slice(start, end);
  const gap = (i: number) => i > 0 && step > 0 && t[i] - t[i - 1] > step * 1.5;
  const valid = (i: number) => v[i] != null && Number.isFinite(v[i]);
  const keep = (i: number) => gap(i) || gap(i + 1) || valid(i) !== valid(i - 1) || valid(i) !== valid(i + 1);
  const indices = all
    ? Array.from({ length: t.length }, (_, i) => i)
    : decimateIndices(t, v, columns, keep, FULL_DETAIL_LIMIT);
  let gaps = 0;
  for (const i of indices) if (gap(i)) gaps++;
  const data = new Float64Array((indices.length + gaps) * 2);
  let k = 0;
  for (const i of indices) {
    if (gap(i)) {
      data[k++] = t[i - 1] + step;
      data[k++] = NaN;
    }
    data[k++] = t[i];
    data[k++] = valid(i) ? v[i]! * 100 : NaN;
  }
  return { id: trace.id, data, rawCount: t.length };
}
