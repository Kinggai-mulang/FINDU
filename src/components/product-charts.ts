import * as echarts from 'echarts/core';
import type { EChartsCoreOption } from 'echarts/core';
import type { ProductAvailability, ProductComparison, ProductSatellite } from '../../contracts';
import { systemColors } from '../services/satellites';
import { buildOverviewRows, systemKeys, systemNames } from '../services/product-compare';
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

export interface SeriesOptionStyle {
  /** Satellites emphasized in focus mode (rendered bold with distinct colours and end labels). */
  highlighted?: string[];
  /** Dim non-highlighted satellites into a soft constellation-coloured background envelope. */
  focusMode?: boolean;
}

function formatUtcTooltipTime(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
}

export function seriesOption(
  results: ProductComparison[],
  sat: string | string[],
  key: SeriesKey,
  drawings?: ProductDrawing[],
  style?: SeriesOptionStyle,
): EChartsCoreOption {
  const multi = Array.isArray(sat);
  const highlightedList = multi ? (style?.highlighted ?? []) : [];
  const highlightIndex = new Map<string, number>(highlightedList.map((s, idx) => [s, idx]));
  const focusMode = multi && Boolean(style?.focusMode) && highlightedList.length > 0;

  const series = results.flatMap((result, i) =>
    result.satellites
      .filter((s) => (multi ? sat.includes(s.sat) : s.sat === sat))
      .map((s) => {
        const values = { r: s.rSeries, a: s.aSeries, c: s.cSeries, clock: s.clockSeries }[key];
        const hiIdx = highlightIndex.get(s.sat);
        const isHighlighted = hiIdx !== undefined;
        const color = !multi
          ? fileColors[i % fileColors.length]
          : focusMode
            ? isHighlighted
              ? fileColors[hiIdx % fileColors.length]
              : systemColor(s.system)
            : satelliteColor(s.sat);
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
          z: focusMode ? (isHighlighted ? 6 : 1) : 2,
          emphasis: focusMode
            ? { focus: 'none' as const, lineStyle: { width: isHighlighted ? 2.6 : 1.6, opacity: 0.9 } }
            : { disabled: true },
          lineStyle: {
            width: focusMode ? (isHighlighted ? 2.1 : 1.0) : 1.35,
            opacity: focusMode ? (isHighlighted ? 1 : 0.22) : 0.78,
            color,
          },
          itemStyle: { color },
          ...(focusMode && isHighlighted
            ? {
                endLabel: {
                  show: true,
                  distance: 5,
                  color,
                  fontSize: 11,
                  fontWeight: 600,
                  formatter: () => s.sat,
                },
              }
            : {}),
          dimensions: ['time', 'value'],
          encode: { x: 'time', y: 'value' },
          data: drawings ? (drawings.find((d) => d.id === `${i}:${s.sat}`)?.data ?? new Float64Array()) : data,
        };
      }),
  );
  const tooltipConfig = multi
    ? {
        ...tooltipStyle,
        trigger: 'axis' as const,
        confine: true,
        formatter: (params: unknown) => {
          const raw = (Array.isArray(params) ? params : []) as {
            seriesName: string;
            color: string;
            value: [number, number] | number;
            axisValue?: number;
          }[];
          const entries: { sat: string; color: string; val: number; hi: boolean }[] = [];
          let ts: number | undefined;
          for (const p of raw) {
            const v = Array.isArray(p.value) ? p.value[1] : p.value;
            if (ts === undefined) {
              ts = Array.isArray(p.value) ? p.value[0] : p.axisValue;
            }
            if (typeof v === 'number' && Number.isFinite(v)) {
              entries.push({ sat: p.seriesName, color: p.color, val: v, hi: highlightIndex.has(p.seriesName) });
            }
          }
          if (!entries.length) return '';
          entries.sort((a, b) => Number(b.hi) - Number(a.hi) || Math.abs(b.val) - Math.abs(a.val));
          const maxRows = 8;
          const shown = entries.slice(0, maxRows);
          const header =
            ts !== undefined
              ? `<div style="margin-bottom:4px;color:#9fb0c8;font-size:11px">${formatUtcTooltipTime(ts)}</div>`
              : '';
          const rowsHtml = shown
            .map(
              (e) =>
                `<div style="display:flex;align-items:center;justify-content:space-between;gap:14px;line-height:1.55">` +
                `<span><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${e.color};margin-right:6px"></span>` +
                `<span style="${e.hi ? 'font-weight:600;color:#eef4ff' : 'color:#c4d1e3'}">${e.sat}</span></span>` +
                `<span style="font-variant-numeric:tabular-nums;font-weight:${e.hi ? 600 : 500}">${e.val >= 0 ? '+' : ''}${e.val.toFixed(2)} cm</span>` +
                `</div>`,
            )
            .join('');
          let footer = '';
          if (entries.length > maxRows) {
            const vals = entries.map((e) => e.val).sort((a, b) => a - b);
            const med = vals[Math.floor(vals.length / 2)];
            footer = `<div style="margin-top:5px;padding-top:4px;border-top:1px solid rgba(255,255,255,0.08);color:#8ea1bc;font-size:11px">共 ${entries.length} 颗 · 中位数 ${med >= 0 ? '+' : ''}${med.toFixed(2)} · 范围 [${vals[0].toFixed(1)}, ${vals[vals.length - 1].toFixed(1)}] cm</div>`;
          }
          return header + rowsHtml + footer;
        },
      }
    : {
        ...tooltipStyle,
        trigger: 'axis' as const,
        confine: true,
        valueFormatter: (value: unknown) =>
          typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(3)).toString() : '—',
      };

  return {
    animation: false,
    textStyle: chartText,
    legend: multi ? { show: false } : legendStyle(),
    tooltip: tooltipConfig,
    grid: { left: 60, right: focusMode ? 52 : 24, top: multi ? 24 : 52, bottom: 58 },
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

export type OverviewChartMetric = 'd3' | 'clock' | 'sisre';
export type HourlyMetric = 'd3' | 'clock' | 'sisre';
export type HourlyBucket = 'hour' | 'day';

const overviewMetricLabels: Record<OverviewChartMetric, string> = {
  d3: '轨道三维 RMS 中位数 / cm',
  clock: '钟差标准差中位数 / cm',
  sisre: 'SISRE 中位数 / cm',
};

/** Grouped bar chart comparing products across constellations (and optional BDS GEO/IGSO/MEO breakdown). */
export function systemOverviewBarOption(
  results: ProductComparison[],
  metric: OverviewChartMetric = 'd3',
  splitBdsOrbit = false,
): EChartsCoreOption {
  const rows = buildOverviewRows(results, splitBdsOrbit);
  const order = ['G', 'R', 'E', 'C', 'C:GEO', 'C:IGSO', 'C:MEO', 'J'];
  const categories = [...new Set(rows.map((r) => r.system))].sort(
    (a, b) => (order.indexOf(a) === -1 ? 99 : order.indexOf(a)) - (order.indexOf(b) === -1 ? 99 : order.indexOf(b)),
  );
  const pick = (r: ReturnType<typeof buildOverviewRows>[number]) => {
    const raw = metric === 'd3' ? r.d3Median : metric === 'clock' ? r.clockStdMedian : r.sisreMedian;
    return raw !== null && Number.isFinite(raw) ? Number((raw * 100).toFixed(2)) : null;
  };
  return {
    animation: false,
    textStyle: chartText,
    legend: legendStyle(),
    tooltip: { ...tooltipStyle, trigger: 'axis', axisPointer: { type: 'shadow' } },
    grid: { left: 64, right: 24, top: 48, bottom: 36 },
    xAxis: {
      type: 'category',
      data: categories.map((c) => systemNames[c] ?? c),
      axisLabel: { ...chartText, fontSize: 12 },
      axisLine: { lineStyle: { color: palette.axisLine } },
    },
    yAxis: { type: 'value', ...valueAxisStyle(overviewMetricLabels[metric]) },
    series: results.map((r, i) => ({
      name: r.name,
      type: 'bar' as const,
      barMaxWidth: 28,
      itemStyle: { color: fileColors[i % fileColors.length], borderRadius: [4, 4, 0, 0] },
      label: { show: results.length <= 4, position: 'top' as const, fontSize: 10, color: palette.textSecondary },
      data: categories.map((cat) => {
        const hit = rows.find((row) => row.productIndex === i && row.system === cat);
        return hit ? pick(hit) : null;
      }),
    })),
  };
}

/** Orbit 3D RMS, clock STD, or SISRE per UTC hour or day and constellation. */
export function hourlyOption(
  results: ProductComparison[],
  metric: HourlyMetric = 'd3',
  bucket: HourlyBucket = 'hour',
): EChartsCoreOption {
  const pickVal = (h: ProductComparison['hourly'][number]): number | null => {
    if (metric === 'clock') return h.clockStd != null && Number.isFinite(h.clockStd) ? h.clockStd : null;
    if (metric === 'sisre') return h.sisre != null && Number.isFinite(h.sisre) ? h.sisre : null;
    return Number.isFinite(h.d3Rms) && h.d3Rms > 0 ? h.d3Rms : null;
  };
  const yTitle = metric === 'clock' ? '钟差标准差 / cm' : metric === 'sisre' ? 'SISRE / cm' : '轨道三维 RMS / cm';

  const series = results.flatMap((result, i) => {
    const systems = [...new Set(result.hourly.map((h) => h.system))];
    return systems.map((system) => {
      const points = result.hourly.filter((h) => h.system === system);
      let data: [number, number][];
      if (bucket === 'day') {
        const byDay = new Map<number, { sq: number; n: number }>();
        for (const h of points) {
          const v = pickVal(h);
          if (v === null) continue;
          const day = Math.floor(h.time / 86_400_000) * 86_400_000;
          const cur = byDay.get(day) ?? { sq: 0, n: 0 };
          cur.sq += v * v;
          cur.n += 1;
          byDay.set(day, cur);
        }
        data = [...byDay.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([day, { sq, n }]) => [day, Number((Math.sqrt(sq / n) * 100).toFixed(3))]);
      } else {
        data = points
          .map((h): [number, number] | null => {
            const v = pickVal(h);
            return v === null ? null : [h.time, Number((v * 100).toFixed(3))];
          })
          .filter((d): d is [number, number] => d !== null);
      }
      return {
        name:
          results.length > 1 ? `${result.name} · ${systemNames[system] ?? system}` : (systemNames[system] ?? system),
        type: 'line' as const,
        showSymbol: true,
        symbolSize: bucket === 'day' ? 6 : 4,
        lineStyle: {
          width: 1.7,
          color: results.length > 1 ? fileColors[i % fileColors.length] : systemColor(system),
          type: i === 0 ? ('solid' as const) : ('dashed' as const),
        },
        itemStyle: { color: results.length > 1 ? fileColors[i % fileColors.length] : systemColor(system) },
        data,
      };
    });
  });
  return {
    textStyle: chartText,
    legend: legendStyle(),
    tooltip: { ...tooltipStyle, trigger: 'axis' },
    grid: { left: 64, right: 24, top: 52, bottom: 40 },
    xAxis: { type: 'time', axisLabel: { ...chartText, formatter: utcAxisLabel }, ...timeAxisStyle },
    yAxis: { type: 'value', scale: true, ...valueAxisStyle(yTitle) },
    series,
  };
}

/** Render an ECharts option on a clean white paper background (2x DPI) for papers and Word/PPT reports. */
export function renderPaperChartPng(option: EChartsCoreOption, width = 1080, height = 420): string {
  const host = document.createElement('div');
  host.style.position = 'fixed';
  host.style.left = '-99999px';
  host.style.width = `${width}px`;
  host.style.height = `${height}px`;
  document.body.appendChild(host);
  const instance = echarts.init(host, undefined, { renderer: 'canvas', width, height });
  try {
    const lightText = { color: '#1f2937', fontFamily: chartText.fontFamily };
    const patchAxis = (axis: unknown): unknown => {
      if (Array.isArray(axis)) return axis.map(patchAxis);
      if (!axis || typeof axis !== 'object') return axis;
      const obj = axis as Record<string, unknown>;
      return {
        ...obj,
        nameTextStyle: { ...(obj.nameTextStyle as object | undefined), color: '#1f2937' },
        axisLabel: { ...(obj.axisLabel as object | undefined), color: '#374151' },
        axisLine: { lineStyle: { color: '#9ca3af' } },
        splitLine: { lineStyle: { color: '#e5e7eb' } },
      };
    };
    const raw = option as Record<string, unknown>;
    const paperOption: EChartsCoreOption = {
      ...option,
      animation: false,
      backgroundColor: '#ffffff',
      textStyle: lightText,
      legend: raw.legend ? { ...(raw.legend as object), textStyle: { color: '#1f2937' } } : undefined,
      xAxis: patchAxis(raw.xAxis) as EChartsCoreOption['xAxis'],
      yAxis: patchAxis(raw.yAxis) as EChartsCoreOption['yAxis'],
      dataZoom: undefined,
    };
    instance.setOption(paperOption, true);
    return instance.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: '#ffffff' });
  } finally {
    instance.dispose();
    host.remove();
  }
}
