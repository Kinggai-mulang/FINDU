import type { EChartsCoreOption } from 'echarts/core';
import type { ProductAvailability, ProductComparison, ProductSatellite } from '../../contracts';
import { systemColors } from '../services/satellites';
import { systemKeys, systemNames } from '../services/product-compare';
import { fileColors } from './chart-data';
import {
  chartText,
  legendStyle,
  satelliteColor,
  timeAxisStyle,
  timeSlider,
  tooltipStyle,
  valueAxisStyle,
} from './chart-theme';
import { utcAxisLabel } from '../time';
import { palette } from '../theme';
import type { ProductDrawing, ProductTrace } from './product-series-data';

export type SeriesKey = 'r' | 'a' | 'c' | 'clock';
export const seriesNames: Record<SeriesKey, string> = {
  r: '径向',
  a: '切向',
  c: '法向',
  clock: '钟差（去公共偏移）',
};

const systemColor = (system: string) => systemColors[systemKeys[system]] ?? palette.textSecondary;

export function availabilityWindow(coverage: ProductAvailability, scope = 'product') {
  const step = coverage.stepSeconds * 1000;
  const lo = scope === 'reference' ? coverage.start : Math.max(coverage.start, coverage.fileStart ?? coverage.start);
  const end = scope === 'reference' ? coverage.end : Math.min(coverage.end, coverage.fileEnd ?? coverage.end);
  const start = coverage.start + Math.ceil((lo - coverage.start) / step) * step;
  return { start, end: Math.max(start, end), expected: Math.max(0, Math.round((end - start) / step)) };
}

export function availabilityOption(
  coverage: ProductAvailability,
  system: string,
  scope = 'product',
): EChartsCoreOption {
  const rows = coverage.satellites.filter((s) => system === 'all' || s.sat[0] === system);
  const window = availabilityWindow(coverage, scope);
  const clip = (spans: [number, number][], start = window.start, end = window.end): [number, number][] =>
    spans.map(([a, b]): [number, number] => [Math.max(a, start), Math.min(b, end)]).filter(([a, b]) => b > a);
  return {
    animation: false,
    textStyle: chartText,
    legend: legendStyle(110),
    tooltip: { ...tooltipStyle, trigger: 'item' },
    grid: { left: 110, right: 24, top: 40, bottom: 65 },
    xAxis: {
      type: 'time',
      min: window.start,
      max: window.end,
      ...timeAxisStyle,
      axisLabel: { ...chartText, formatter: utcAxisLabel },
    },
    yAxis: {
      type: 'category',
      inverse: true,
      data: rows.map(
        (s) =>
          `${s.sat}  ${window.expected ? ((100 * clip(s.spans).reduce((n, [a, b]) => n + (b - a) / (coverage.stepSeconds * 1000), 0)) / window.expected).toFixed(1) + '%' : '—'}`,
      ),
      axisLabel: { ...chartText, interval: 0 },
    },
    dataZoom: [
      { type: 'inside', xAxisIndex: 0, filterMode: 'none' },
      { ...timeSlider(0), filterMode: 'none' },
    ],
    series: rows.flatMap((s, i) => {
      const missing: [number, number][] = [];
      let cursor = coverage.start;
      for (const span of s.spans) {
        if (cursor < span[0]) missing.push([cursor, span[0]]);
        cursor = span[1];
      }
      if (cursor < coverage.end) missing.push([cursor, coverage.end]);
      return [
        { name: '有效样本', color: palette.success, spans: clip(s.spans) },
        {
          name: '缺失',
          color: palette.error,
          spans: clip(clip(missing, coverage.fileStart ?? coverage.start, coverage.fileEnd ?? coverage.end)),
        },
        ...(coverage.fileStart !== undefined
          ? [
              {
                name: '文件时段外（未评估）',
                color: palette.textSecondary,
                spans: clip([
                  [coverage.start, coverage.fileStart],
                  [coverage.fileEnd ?? coverage.end, coverage.end],
                ]),
              },
            ]
          : []),
      ].map(({ name, color, spans }) => ({
        name,
        type: 'line',
        showSymbol: false,
        connectNulls: false,
        lineStyle: { color, width: 8 },
        itemStyle: { color },
        data: spans.flatMap(([start, end]) => [
          [start, i],
          [end, i],
          [end, null],
        ]),
      }));
    }),
  };
}

export type BarMetric = 'd3' | 'r' | 'a' | 'c' | 'clock' | 'sisre' | 'rMean';
/** What the per-satellite bar chart can show; every value is in centimetres. */
export const barMetrics: Record<BarMetric, { label: string; pick: (s: ProductSatellite) => number | null }> = {
  d3: { label: '三维 RMS', pick: (s) => s.d3.rms * 100 },
  r: { label: '径向 RMS', pick: (s) => s.r.rms * 100 },
  a: { label: '切向 RMS', pick: (s) => s.a.rms * 100 },
  c: { label: '法向 RMS', pick: (s) => s.c.rms * 100 },
  clock: { label: '钟差标准差', pick: (s) => (s.clock.n > 10 ? s.clock.std * 100 : null) },
  sisre: { label: 'SISRE', pick: (s) => (s.sisre === null ? null : s.sisre * 100) },
  rMean: { label: '径向平均偏差', pick: (s) => s.r.mean * 100 },
};

/**
 * One metric of every satellite, grouped by compared product. A single product is coloured by constellation, and
 * satellites flagged as orbit outliers get a ring; several products use one colour each.
 */
export function satelliteBarOption(results: ProductComparison[], metric: BarMetric = 'd3'): EChartsCoreOption {
  const { label, pick } = barMetrics[metric];
  const sats = [...new Set(results.flatMap((r) => r.satellites.map((s) => s.sat)))].sort();
  const single = results.length === 1;
  const find = (r: ProductComparison, sat: string) => r.satellites.find((s) => s.sat === sat);
  const round = (v: number | null) => (v === null ? null : Number(v.toFixed(3)));
  return {
    textStyle: chartText,
    legend: single ? undefined : legendStyle(),
    tooltip: {
      ...tooltipStyle,
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (params: unknown) => {
        const items = params as { seriesIndex: number; dataIndex: number }[];
        const sat = sats[items[0].dataIndex];
        const lines = items.flatMap((p) => {
          const r = results[p.seriesIndex];
          const s = find(r, sat);
          if (!s) return [];
          const value = pick(s);
          return [
            `<b>${single ? sat : `${r.name} · ${sat}`}</b>（${systemNames[s.system] ?? s.system}）`,
            `${label} ${value === null ? '—' : `${value.toFixed(2)} cm`}`,
            `三维 ${(s.d3.rms * 100).toFixed(2)} · 径向 ${(s.r.rms * 100).toFixed(2)} · 切向 ${(s.a.rms * 100).toFixed(2)} · 法向 ${(s.c.rms * 100).toFixed(2)} cm`,
            s.clock.n ? `钟差标准差 ${(s.clock.std * 100).toFixed(2)} cm` : '无钟差',
            s.outlier ? '<span style="color:#f27d90">异常卫星</span>' : '',
          ];
        });
        return lines.filter(Boolean).join('<br/>');
      },
    },
    grid: { left: 64, right: 24, top: single ? 40 : 56, bottom: 56 },
    xAxis: {
      type: 'category',
      data: sats,
      axisLabel: { ...chartText, rotate: 60, interval: 0, fontSize: 10 },
      axisLine: { lineStyle: { color: palette.axisLine } },
    },
    yAxis: { type: 'value', ...valueAxisStyle(`${label} / cm`) },
    dataZoom: [{ type: 'inside', xAxisIndex: 0 }],
    series: results.map((r, i) => ({
      name: r.name,
      type: 'bar' as const,
      barMaxWidth: single ? 18 : 12,
      // the legend takes the colour of the series, not that of the bars
      itemStyle: { color: single ? undefined : fileColors[i % fileColors.length] },
      data: sats.map((sat) => {
        const s = find(r, sat);
        const value = s ? round(pick(s)) : null;
        if (!single) return { value, itemStyle: { color: fileColors[i % fileColors.length] } };
        const ring = s?.outlier && metric === 'd3';
        return {
          value,
          itemStyle: {
            color: systemColor(s?.system ?? sat[0]),
            borderColor: ring ? palette.error : 'transparent',
            borderWidth: ring ? 2 : 0,
          },
        };
      }),
    })),
  };
}

/** Exact epoch matching repeats at the least common multiple of the two nominal cadences. */
function matchedStep(result: ProductComparison) {
  const reference = Math.round(result.stepSeconds * 1000);
  const product = Math.round(
    (result.availability?.find((a) => a.kind === 'orbit')?.stepSeconds ?? result.stepSeconds) * 1000,
  );
  let a = reference,
    b = product;
  while (b > 0) [a, b] = [b, a % b];
  return a > 0 ? (reference * product) / a : 0;
}

/** Raw arrays stay shared on the page; structured cloning preserves shared epoch arrays inside the worker. */
export function productTraces(results: ProductComparison[], sat: string | string[], key: SeriesKey): ProductTrace[] {
  return results.flatMap((result, i) =>
    result.satellites
      .filter((s) => (Array.isArray(sat) ? sat.includes(s.sat) : sat === s.sat))
      .map((s) => {
        return {
          id: `${i}:${s.sat}`,
          times: result.epochs,
          values: { r: s.rSeries, a: s.aSeries, c: s.cSeries, clock: s.clockSeries }[key],
          step: matchedStep(result),
        };
      }),
  );
}

export function seriesOption(
  results: ProductComparison[],
  sat: string | string[],
  key: SeriesKey,
  drawings?: ProductDrawing[],
): EChartsCoreOption {
  const multi = Array.isArray(sat);
  const series = results.flatMap((result, i) =>
    result.satellites
      .filter((s) => (multi ? sat.includes(s.sat) : s.sat === sat))
      .map((s) => {
        const values = { r: s.rSeries, a: s.aSeries, c: s.cSeries, clock: s.clockSeries }[key];
        const color = multi ? satelliteColor(s.sat) : fileColors[i % fileColors.length];
        const step = matchedStep(result);
        const data: (number | null)[][] = [];
        if (!drawings)
          result.epochs.forEach((t, k) => {
            // A whole-product outage is absent from the comparison grid; break that gap explicitly.
            if (k && step > 0 && t - result.epochs[k - 1] > step * 1.5) data.push([result.epochs[k - 1] + step, null]);
            data.push([t, values[k] == null ? null : Number((values[k]! * 100).toFixed(3))]);
          });
        return {
          name: multi ? s.sat : result.name,
          type: 'line' as const,
          showSymbol: false,
          connectNulls: false,
          emphasis: { disabled: true },
          lineStyle: { width: 1.4, color },
          itemStyle: { color },
          dimensions: ['time', 'value'],
          encode: { x: 'time', y: 'value' },
          data: drawings ? (drawings.find((d) => d.id === `${i}:${s.sat}`)?.data ?? new Float64Array()) : data,
        };
      }),
  );
  return {
    animation: false,
    textStyle: chartText,
    legend: multi ? { show: false } : legendStyle(),
    tooltip: {
      ...tooltipStyle,
      trigger: 'axis',
      confine: true,
      valueFormatter: (value: unknown) =>
        typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(3)).toString() : '—',
    },
    grid: { left: 64, right: 24, top: multi ? 32 : 52, bottom: 64 },
    xAxis: {
      type: 'time',
      min: Math.min(...results.filter((r) => r.epochs.length).map((r) => r.epochs[0])),
      max: Math.max(...results.filter((r) => r.epochs.length).map((r) => r.epochs.at(-1)!)),
      axisLabel: { ...chartText, formatter: utcAxisLabel },
      ...timeAxisStyle,
    },
    yAxis: { type: 'value', scale: true, ...valueAxisStyle(`${multi ? '' : sat + ' '}${seriesNames[key]} / cm`) },
    dataZoom: [
      { id: 'time-inside', type: 'inside', xAxisIndex: 0, filterMode: 'none' },
      { ...timeSlider(0), filterMode: 'none' },
    ],
    series,
  };
}

/** Orbit 3D RMS per GPST hour and constellation; every compared product is one line style per constellation. */
export function hourlyOption(results: ProductComparison[]): EChartsCoreOption {
  const series = results.flatMap((result, i) => {
    const systems = [...new Set(result.hourly.map((h) => h.system))];
    return systems.map((system) => ({
      name: results.length > 1 ? `${result.name} · ${systemNames[system] ?? system}` : (systemNames[system] ?? system),
      type: 'line' as const,
      showSymbol: true,
      symbolSize: 4,
      lineStyle: { width: 1.6, color: systemColor(system), type: i === 0 ? ('solid' as const) : ('dashed' as const) },
      itemStyle: { color: systemColor(system) },
      data: result.hourly.filter((h) => h.system === system).map((h) => [h.time, Number((h.d3Rms * 100).toFixed(3))]),
    }));
  });
  return {
    textStyle: chartText,
    legend: legendStyle(),
    tooltip: { ...tooltipStyle, trigger: 'axis' },
    grid: { left: 64, right: 24, top: 52, bottom: 40 },
    xAxis: { type: 'time', axisLabel: { ...chartText, formatter: utcAxisLabel }, ...timeAxisStyle },
    yAxis: { type: 'value', scale: true, ...valueAxisStyle('轨道三维 RMS / cm') },
    series,
  };
}
