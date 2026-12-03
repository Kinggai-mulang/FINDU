import { memo } from 'react';
import * as echarts from 'echarts/core';
import type { RealtimeMetrics } from '../../../contracts';
import { Chart } from '../../components/Charts';
import { NoData } from '../../components/common';
import { fileColors } from '../../components/chart-data';
import { utcAxisLabel } from '../../time';
import { chartText, legendStyle, timeAxisStyle, tooltipStyle, valueAxisStyle } from '../../components/chart-theme';

const activeIonoCache = new WeakMap<RealtimeMetrics[], (number | null)[]>();

/**
 * Derive active constrained ionosphere target satellite count (口径 A, matching NIon SD target convention):
 * holds the accepted NIon target count while the same regional atmosphere cohort remains bound and fresh,
 * capped by current FloUse, and resets immediately on filter reset, cohort expiry, or regional iono OFF.
 */
function activeIonoSeries(history: RealtimeMetrics[]): (number | null)[] {
  const cached = activeIonoCache.get(history);
  if (cached) return cached;
  let activeNet = 0;
  let lastAge = Infinity;
  let activeIon = 0;
  const series = history.map((m) => {
    if (typeof m.FltR === 'number' && m.FltR > 0) {
      activeNet = 0;
      lastAge = Infinity;
      activeIon = 0;
    }
    const ionS = typeof m.IonS === 'number' ? m.IonS : null;
    const floUse = typeof m.FloUse === 'number' ? m.FloUse : null;
    if (ionS !== 3) {
      activeNet = 0;
      lastAge = Infinity;
      activeIon = 0;
      return ionS !== null || floUse !== null ? 0 : null;
    }
    const pAge = typeof m.PAge === 'number' ? m.PAge : null;
    const net = typeof m.Net === 'number' ? m.Net : 0;
    const nIon = typeof m.NIon === 'number' ? m.NIon : null;
    if (pAge === null || pAge < 0 || net <= 0) {
      activeNet = 0;
      lastAge = Infinity;
      activeIon = 0;
      return 0;
    }
    if (net !== activeNet || pAge < lastAge - 0.2) {
      activeIon = nIon !== null && nIon > 0 ? nIon : 0;
      activeNet = net;
      lastAge = pAge;
    } else {
      if (nIon !== null && nIon > 0) activeIon = nIon;
      lastAge = pAge;
    }
    return floUse !== null ? Math.min(activeIon, Math.max(0, floUse)) : activeIon;
  });
  activeIonoCache.set(history, series);
  return series;
}

function readMetricValue(history: RealtimeMetrics[], index: number, key: string): number | null {
  const m = history[index];
  if (!m) return null;
  if (key === 'SPP') return typeof m.SppS === 'number' ? m.SppS : null;
  if (key === 'FLO') return typeof m.FloUse === 'number' ? m.FloUse : null;
  if (key === 'AR') return typeof m.FixS === 'number' ? m.FixS : null;
  if (key === 'INO') return activeIonoSeries(history)[index] ?? null;
  return typeof m[key] === 'number' ? m[key] : null;
}

function formatLatestMetric(history: RealtimeMetrics[], key: string): string {
  if (!history.length) return '—';
  const v = readMetricValue(history, history.length - 1, key);
  if (v === null || !Number.isFinite(v)) return '—';
  return v.toFixed(['HDOP', 'VDOP'].includes(key) ? 3 : 0);
}

/** Small time-series panel for product counts, solver participation counts, and ages in the realtime monitor. */
export const MetricHistory = memo(
  function MetricHistory({
    history,
    keys,
    label,
    unit,
  }: {
    history: RealtimeMetrics[];
    keys: string[];
    label: string;
    unit: string;
  }) {
    const available = history.some((_, i) => keys.some((k) => readMetricValue(history, i, k) !== null));
    if (!available)
      return (
        <>
          <NoData text={history.length ? '日志已读取，当前未提供这些诊断值' : '等待逐历元诊断日志'} />
          <div className="chart-note">{keys.join(' / ')} · 未提供的值不会填成 0</div>
        </>
      );
    return (
      <div>
        <Chart
          height={216}
          label={label}
          option={{
            animation: false,
            color: fileColors,
            textStyle: chartText,
            legend: legendStyle(52),
            tooltip: { ...tooltipStyle, trigger: 'axis' },
            grid: { left: 52, right: 16, top: 38, bottom: 26 },
            xAxis: { ...timeAxisStyle, type: 'time', axisLabel: { ...chartText, formatter: utcAxisLabel } },
            yAxis: { ...valueAxisStyle(unit), type: 'value', scale: true, minInterval: unit === '颗' ? 1 : undefined },
            series: keys.map((k, idx) => {
              const color = fileColors[idx % fileColors.length];
              return {
                name:
                  (
                    {
                      orbit: '轨道',
                      clock: '钟差',
                      code: '码偏差',
                      phase: '相位偏差',
                      iono: '区域电离层',
                      trop: '对流层网络',
                      tropGrids: '对流层格点',
                      orbitAge: '轨道',
                      clockAge: '钟差',
                      codeAge: '码偏差',
                      phaseAge: '相位偏差',
                      ionoAge: '区域电离层',
                      tropAge: '区域对流层',
                      SPP: 'SPP',
                      FLO: 'FLO',
                      INO: 'INO',
                      AR: 'AR',
                      Obs: '观测 Obs',
                      OC: '轨钟 OC',
                      IFBSup: '多频码 IFBSup',
                      ARSup: '相位偏差 ARSup',
                      IonSup: '区域电离层 IonSup',
                      FloIn: '进入更新 FloIn',
                      FloUse: '接受使用 FloUse',
                      Com: '共同卫星 Com',
                    } as Record<string, string>
                  )[k] ?? k,
                type: 'line',
                showSymbol: history.length < 3,
                connectNulls: false,
                showAllSymbol: history.length < 3,
                symbolSize: 4.5,
                step: unit === '颗' ? 'end' : undefined,
                lineStyle: { width: 1.75, color },
                itemStyle: { color },
                areaStyle:
                  unit === '颗' || keys.length === 1
                    ? {
                        color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                          { offset: 0, color: `${color}22` },
                          { offset: 1, color: `${color}02` },
                        ]),
                      }
                    : undefined,
                data: history.map((m, i) => [Date.parse(m.time), readMetricValue(history, i, k)]),
              };
            }),
          }}
        />
        <div className="chart-note">
          {keys.map((k) => `${k}: ${formatLatestMetric(history, k)}`).join(' · ')} · — 为算法未提供
        </div>
      </div>
    );
  },
  (a, b) =>
    a.history === b.history && a.keys.join('|') === b.keys.join('|') && a.label === b.label && a.unit === b.unit,
);
