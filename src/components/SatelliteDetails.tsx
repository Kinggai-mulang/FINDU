import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Alert, Button, Segmented, Select, Space, Table, Tag } from 'antd';
import * as echarts from 'echarts/core';
import { BarChart, ScatterChart } from 'echarts/charts';
import { GridComponent, PolarComponent, TooltipComponent, DataZoomComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsCoreOption } from 'echarts/core';
import {
  formatSatelliteProducts,
  satelliteCounts,
  satelliteDiagnosticCounts,
  satelliteStatusColors,
  satelliteStatusNames,
  systemColors,
  systemInk,
  systemNames,
  systemFlags,
  type Satellite,
  type SatelliteSnapshot,
} from '../services/satellites';
import { tooltipStyle } from './chart-theme';

import '../diagnostics.css';

echarts.use([
  BarChart,
  ScatterChart,
  GridComponent,
  PolarComponent,
  TooltipComponent,
  DataZoomComponent,
  CanvasRenderer,
]);

// Keep the PRN and marker in one symbol so nearby satellites cannot mix labels and colours.
const axis = {
  axisLabel: { color: '#9EADC3', fontSize: 12 },
  axisLine: { show: false },
  axisTick: { show: false },
  splitLine: { lineStyle: { color: '#FFFFFF0D' } },
};
type ColorMode = 'system' | 'product' | 'solver';

const productLegendItems = [
  { color: '#58D8AF', code: 'OC | OSB | ATMO', desc: '轨钟 + 码相偏差 + 区域电离层' },
  { color: '#38BDF8', code: 'OC | OSB', desc: '轨钟 + 码相偏差（AR 可做）' },
  { color: '#69A8FF', code: 'OC', desc: '仅精密轨钟（基础 PPP）' },
  { color: '#D9824B', code: 'NONE', desc: '无精密产品（仅广播星历）' },
];

function solverLegendItems(hasBaseInfo: boolean) {
  return [
    { color: '#58D8AF', label: '参与固定解' },
    { color: '#69A8FF', label: '参与浮点 / 码解' },
    { color: '#9CC2FF', label: '参与单点解 (SPP)' },
    { color: '#E5BE62', label: '低高度角 / 低信噪比剔除' },
    { color: '#D9824B', label: hasBaseInfo ? '无基站共视 / 缺星历' : '缺产品 / 星历 / 天线' },
    { color: '#F07891', label: '质控残差 / 不健康剔除' },
    { color: '#7F93AD', label: '系统屏蔽 / 未参与' },
  ];
}

function satelliteTierColor(s: Satellite, mode: ColorMode): { color: string; ink: string } {
  if (mode === 'product') {
    if (s.hasOC && s.hasPhaseBias && s.hasIono) return { color: '#58D8AF', ink: '#062018' };
    if (s.hasOC && s.hasPhaseBias) return { color: '#38BDF8', ink: '#071E28' };
    if (s.hasOC && s.hasIono) return { color: '#58D8AF', ink: '#062018' };
    if (s.hasOC) return { color: '#69A8FF', ink: '#0B1730' };
    return { color: '#D9824B', ink: '#FFFFFF' };
  }
  if (mode === 'solver') {
    if (s.fixed) return { color: '#58D8AF', ink: '#062018' };
    if (s.status === 'spp') return { color: '#9CC2FF', ink: '#0B1730' };
    if (s.used) return { color: '#69A8FF', ink: '#0B1730' };
    const statusColor = (s.status && satelliteStatusColors[s.status]) || '#7F93AD';
    return { color: statusColor, ink: '#0B1730' };
  }
  return { color: systemColors[s.system] ?? '#69A8FF', ink: systemInk[s.system] ?? '#0B1730' };
}

function satelliteSymbol(s: Satellite, mode: ColorMode = 'system') {
  const { color, ink: filledInk } = satelliteTierColor(s, mode);
  const solid = Boolean(s.used);
  const fill = solid ? color : '#152133';
  const ink = solid ? filledInk : color;
  const shape = s.used === null ? '<path d="M18 1.5L34.5 18L18 34.5L1.5 18Z"/>' : '<circle cx="18" cy="18" r="15.5"/>';
  const ring =
    s.fixed && mode !== 'solver'
      ? '<circle cx="18" cy="18" r="17.2" fill="none" stroke="#58D8AF" stroke-width="1.8"/>'
      : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72" viewBox="0 0 36 36">${ring}<g fill="${fill}" stroke="${color}" stroke-width="${solid ? 1 : 2}">${shape}</g><text x="18" y="22" text-anchor="middle" font-family="Arial,sans-serif" font-size="12" font-weight="700" fill="${ink}">${s.prn}</text></svg>`;
  return 'image://data:image/svg+xml,' + encodeURIComponent(svg);
}

function resolveStatusLabel(s: Satellite) {
  if (s.status && satelliteStatusNames[s.status]) return satelliteStatusNames[s.status];
  if (s.fixed) return '参与固定解';
  if (s.used === true) return '参与解算';
  if (s.used === false) return '未参与本历元更新';
  return '参与状态未知';
}

function formatSatelliteNote(s: Satellite, hasProducts: boolean, hasBaseInfo: boolean) {
  const sysLabel = systemNames[s.system] ?? s.system;
  const geoLine =
    s.elevation !== null && s.azimuth !== null
      ? `基础几何：高度角 ${s.elevation.toFixed(1)}° · 方位角 ${s.azimuth.toFixed(1)}°`
      : '基础几何：星历未就绪，暂无方位/高度角';
  const contextLine = hasProducts
    ? `产品增强：${formatSatelliteProducts(s)}`
    : hasBaseInfo
      ? `共视状态：${s.hasBase ? '双站共视 (Rover + Base)' : '仅流动站（基站无观测）'}`
      : null;
  const statusLine = `解算状态：${resolveStatusLabel(s)}`;
  const sigLines = s.signals.length
    ? [
        '频点信噪比：',
        ...s.signals.map(
          (f) =>
            `  ${f.band} (${f.signal})  ${f.cn0 !== null ? f.cn0.toFixed(1) + ' dB-Hz' : '—'}${f.used ? '  [参与]' : ''}`,
        ),
      ]
    : ['频点信噪比：无可用信号'];
  return [`${s.prn} · ${sysLabel}`, geoLine, ...(contextLine ? [contextLine] : []), statusLine, ...sigLines].join('\n');
}

function SnapshotChart({
  option,
  label,
  height = 300,
  onSelect,
}: {
  option: EChartsCoreOption;
  label: string;
  height?: number;
  onSelect?: (prn: string) => void;
}) {
  const categories = useRef('');
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.EChartsType | undefined>(undefined);
  const select = useRef(onSelect);
  select.current = onSelect;
  useEffect(() => {
    if (!element.current) return;
    const instance = echarts.init(element.current, undefined, { renderer: 'canvas' });
    chart.current = instance;
    instance.on('click', (p) => {
      const row = p.data as { prn?: string };
      if (row?.prn) select.current?.(row.prn);
    });
    const resize = new ResizeObserver(() => instance.resize());
    resize.observe(element.current);
    return () => {
      resize.disconnect();
      instance.dispose();
      chart.current = undefined;
    };
  }, []);
  useEffect(() => {
    const instance = chart.current;
    if (!instance) return;
    const key = JSON.stringify(option.xAxis);
    const previous = instance.getOption()?.dataZoom as { start: number; end: number }[] | undefined;
    const zoom = option.dataZoom as Record<string, unknown>[] | undefined;
    // Keep the selected window across epochs; changing a filter resets the window.
    const next =
      key === categories.current && previous?.length && zoom?.length
        ? {
            ...option,
            dataZoom: zoom.map((z) => ({
              ...z,
              start: previous[0].start,
              end: previous[0].end,
              startValue: undefined,
              endValue: undefined,
            })),
          }
        : option;
    categories.current = key;
    instance.setOption(next, { notMerge: true, lazyUpdate: true });
  }, [option]);
  return <div role="img" aria-label={label} ref={element} style={{ height, width: '100%' }} />;
}

const latestSnapshotCache = new Map<string, SatelliteSnapshot>();
function rememberSatelliteSnapshot(key: string, snap: SatelliteSnapshot) {
  if (!latestSnapshotCache.has(key) && latestSnapshotCache.size >= 32) {
    const oldest = latestSnapshotCache.keys().next().value;
    if (oldest !== undefined) latestSnapshotCache.delete(oldest);
  }
  latestSnapshotCache.set(key, snap);
}

function SatelliteLive({
  sessionKey,
  runId,
  sample,
  active,
}: {
  sessionKey: string;
  runId: string;
  sample: number;
  active: boolean;
}) {
  const cacheKey = `${sessionKey}:${runId}`;
  const [data, setData] = useState<SatelliteSnapshot | undefined>(() => latestSnapshotCache.get(cacheKey));
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now() / 1000);
  const [system, setSystem] = useState('all');
  const [band, setBand] = useState('all');
  const [prn, setPrn] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [colorMode, setColorMode] = useState<ColorMode>('system');
  useEffect(() => {
    setData(latestSnapshotCache.get(`${sessionKey}:${runId}`));
    setSystem('all');
    setBand('all');
    setPrn('all');
    setStatusFilter('all');
  }, [sessionKey, runId]);
  useEffect(() => {
    let disposed = false,
      pending = false,
      lastPoll = -Infinity;
    setError('');
    const poll = async () => {
      const tick = performance.now();
      if (disposed || pending || document.hidden || !active || tick - lastPoll < 1000) return;
      lastPoll = tick;
      pending = true;
      setNow(Date.now() / 1000);
      try {
        const next = await invoke<SatelliteSnapshot | null>('realtime_satellites', { sessionId: sessionKey, runId });
        if (!disposed) {
          setError('');
          if (next) {
            setData((old) => {
              if (!old || next.sequence > old.sequence) {
                rememberSatelliteSnapshot(`${sessionKey}:${runId}`, next);
                return next;
              }
              return old;
            });
          }
        }
      } catch (e) {
        if (!disposed) setError(String(e));
      } finally {
        pending = false;
      }
    };
    const visibility = () => {
      if (!document.hidden) void poll();
    };
    void poll();
    const timer = setInterval(() => void poll(), 1000);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      disposed = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [sessionKey, runId, active]);
  const stale = !active || !data || now - data.publishedAt > Math.max(3, 3 * sample);
  const counts = useMemo(() => satelliteCounts(data?.satellites ?? []), [data]);
  const diagCounts = useMemo(() => satelliteDiagnosticCounts(data?.satellites ?? []), [data]);
  const effectiveColorMode: ColorMode = !diagCounts.hasProducts && colorMode === 'product' ? 'system' : colorMode;
  const systems = useMemo(() => [...new Set(data?.satellites.map((s) => s.system) ?? [])].sort(), [data]);
  const rows = useMemo(
    () =>
      data?.satellites
        .filter((s) => system === 'all' || s.system === system)
        .filter((s) => {
          if (statusFilter === 'used') return s.used === true;
          if (statusFilter === 'fixed') return s.fixed === true;
          if (statusFilter === 'iono') return s.hasIono === true;
          if (statusFilter === 'common') return s.hasBase === true;
          if (statusFilter === 'unused') return s.used === false;
          return true;
        })
        .sort((a, b) => a.prn.localeCompare(b.prn)) ?? [],
    [data, system, statusFilter],
  );
  const bands = useMemo(() => [...new Set(rows.flatMap((s) => s.signals.map((f) => f.band)))].sort(), [rows]);
  const selected = useMemo(() => rows.filter((s) => prn === 'all' || s.prn === prn), [rows, prn]);

  const fill = (color: string) => ({
    type: 'linear' as const,
    x: 0,
    y: 0,
    x2: 0,
    y2: 1,
    colorStops: [
      { offset: 0, color },
      { offset: 1, color: color + '90' },
    ],
  });
  const countOption = useMemo<EChartsCoreOption>(() => {
    const groups = counts.bands.flatMap((r, i) => (i > 0 && counts.bands[i - 1].system !== r.system ? [null, r] : [r]));
    const labels = groups.map(() => '');
    for (const name of systems) {
      const indices = groups.flatMap((r, i) => (r?.system === name ? [i] : []));
      if (indices.length) labels[indices[Math.floor(indices.length / 2)]] = name;
    }
    return {
      animation: false,
      tooltip: { ...tooltipStyle, trigger: 'axis', renderMode: 'richText' },
      grid: { left: 36, right: 16, bottom: 68, top: 38 },
      xAxis: [
        {
          type: 'category',
          data: groups.map((r) => r?.band ?? ''),
          ...axis,
          axisLabel: { color: '#C7D3E4', fontSize: 12, fontWeight: 600, interval: 0 },
        },
        {
          type: 'category',
          position: 'bottom',
          offset: 27,
          data: labels,
          ...axis,
          axisLabel: {
            interval: 0,
            formatter: (v: string) => (v ? `{${v}|${v}}` : ''),
            rich: Object.fromEntries(
              systems.map((v) => [v, { color: systemColors[v], fontWeight: 700, fontSize: 13 }]),
            ),
          },
        },
      ],
      yAxis: { type: 'value', minInterval: 1, ...axis },
      series: [
        {
          type: 'bar',
          barCategoryGap: '0%',
          data: groups.map((r) =>
            r
              ? {
                  value: r.count,
                  name: r.system + ' ' + r.band,
                  itemStyle: {
                    color: fill(systemColors[r.system]),
                    borderColor: '#121C2A',
                    borderWidth: 1.5,
                    borderRadius: [5, 5, 0, 0],
                  },
                }
              : null,
          ),
          label: { show: true, position: 'top', distance: 8, fontSize: 18, fontWeight: 700, color: '#EDF4FF' },
        },
      ],
    };
  }, [counts, systems]);
  const skyOption = useMemo<EChartsCoreOption>(
    () => ({
      animation: false,
      tooltip: {
        ...tooltipStyle,
        renderMode: 'richText',
        formatter: (p: unknown) => {
          const row = (p as { data: { prn: string; note: string } }).data;
          return row.note;
        },
      },
      polar: { radius: '84%', center: ['50%', '51%'] },
      angleAxis: {
        type: 'value',
        min: 0,
        max: 360,
        startAngle: 90,
        clockwise: true,
        interval: 90,
        axisLine: { lineStyle: { color: '#52647F' } },
        splitLine: { lineStyle: { color: '#8095B22E' } },
        axisLabel: {
          color: '#C3D0E1',
          fontSize: 13,
          fontWeight: 600,
          margin: 12,
          formatter: (v: number) => ({ 0: '北 N', 90: '东 E', 180: '南 S', 270: '西 W' })[v] ?? '',
        },
      },
      radiusAxis: {
        min: 0,
        max: 90,
        inverse: true,
        interval: 30,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: '#7D91AD', fontSize: 11, formatter: '{value}°' },
        splitLine: { lineStyle: { color: '#8095B22E' } },
        splitArea: { show: true, areaStyle: { color: ['#131E2C', '#162233', '#19273A'] } },
      },
      series: [
        {
          type: 'scatter',
          coordinateSystem: 'polar',
          symbolSize: 36,
          itemStyle: { opacity: 1 },
          emphasis: { scale: 1.3 },
          data: selected
            .filter((s) => s.azimuth !== null && s.elevation !== null)
            .map((s) => ({
              prn: s.prn,
              value: [s.elevation, s.azimuth],
              symbol: satelliteSymbol(s, effectiveColorMode),
              note: formatSatelliteNote(s, diagCounts.hasProducts, diagCounts.hasBaseInfo),
            })),
        },
      ],
    }),
    [selected, effectiveColorMode, diagCounts.hasProducts, diagCounts.hasBaseInfo],
  );
  const signalOption = useMemo<EChartsCoreOption>(() => {
    const signals = selected.flatMap((s) =>
      s.signals.filter((f) => band === 'all' || f.band === band).map((f) => ({ sat: s, ...f })),
    );
    const labels = signals.map(() => '');
    for (const sat of selected) {
      const indices = signals.flatMap((r, i) => (r.sat.prn === sat.prn ? [i] : []));
      if (indices.length) labels[indices[Math.floor(indices.length / 2)]] = sat.prn;
    }
    return {
      animation: false,
      tooltip: { ...tooltipStyle, trigger: 'axis', renderMode: 'richText' },
      grid: { left: 42, right: 12, top: 36, bottom: signals.length > 18 ? 112 : 76 },
      xAxis: [
        {
          type: 'category',
          data: signals.map((r) => r.band),
          ...axis,
          axisLabel: { color: '#AEBFD6', fontSize: 11, interval: 0 },
        },
        {
          type: 'category',
          position: 'bottom',
          offset: 23,
          data: labels,
          ...axis,
          axisLabel: { color: '#E0E9F6', fontSize: 12, fontWeight: 700, interval: 0 },
        },
      ],
      yAxis: {
        type: 'value',
        name: 'dB-Hz',
        min: 0,
        max: Math.max(60, ...signals.map((r) => Math.ceil((r.cn0 ?? 0) / 15) * 15)),
        interval: 15,
        ...axis,
        nameTextStyle: { color: '#94A9C5', padding: [0, 0, 6, 0] },
      },
      dataZoom:
        signals.length > 18
          ? [
              {
                type: 'slider',
                xAxisIndex: [0, 1],
                startValue: 0,
                endValue: 17,
                bottom: 15,
                height: 22,
                showDetail: false,
                borderColor: '#354860',
                fillerColor: '#597EA833',
                handleStyle: { color: '#87A5CB' },
                dataBackground: { lineStyle: { color: '#536985' }, areaStyle: { color: '#31445F' } },
              },
              { type: 'inside', xAxisIndex: [0, 1], zoomOnMouseWheel: false, moveOnMouseWheel: true },
            ]
          : [],
      series: [
        {
          type: 'bar',
          barCategoryGap: '20%',
          barMaxWidth: 48,
          data: signals.map((r) => {
            const barColor = satelliteTierColor(r.sat, effectiveColorMode).color;
            return {
              name: r.sat.prn + ' ' + r.band,
              value: r.cn0,
              itemStyle: {
                color: fill(barColor),
                borderColor: barColor,
                borderWidth: 1,
                borderRadius: [4, 4, 0, 0],
                opacity: r.used === false ? 0.55 : 1,
              },
            };
          }),
          label: {
            show: true,
            position: 'top',
            color: '#D9E6F6',
            fontSize: 12,
            fontWeight: 600,
            formatter: (p: unknown) => {
              const v = (p as { value: unknown }).value;
              return typeof v === 'number' ? Math.round(v).toString() : '';
            },
          },
        },
      ],
    };
  }, [selected, band, effectiveColorMode]);
  return (
    <div className="satellite-details">
      {error && <Alert type="warning" title="卫星详情暂不可用，解算继续" description={error} />}
      <div className="satellite-summary">
        <div className="satellite-totals">
          <span>
            观测 <b>{counts.total}</b> 颗
          </span>
          {diagCounts.hasProducts && (
            <>
              <span>
                轨钟 OC <b>{diagCounts.oc}</b> 颗
              </span>
              <span>
                码相偏差 OSB <b>{diagCounts.phaseBias}</b> 颗
              </span>
              <span>
                区域电离层 ATMO <b>{diagCounts.iono}</b> 颗
              </span>
            </>
          )}
          {diagCounts.hasBaseInfo && (
            <span>
              基站共视 <b>{diagCounts.common}</b> 颗
            </span>
          )}
          <span>
            参与 <b>{counts.used}</b> 颗
          </span>
          {(diagCounts.hasProducts || diagCounts.hasBaseInfo) && (
            <span>
              固定 <b>{diagCounts.fixed}</b> 颗
            </span>
          )}
          {counts.unknown > 0 && (
            <span>
              未知 <b>{counts.unknown}</b> 颗
            </span>
          )}
        </div>
        <div className="satellite-epoch">
          <Tag color={stale ? 'default' : 'green'}>
            {!active ? '已停止' : stale ? '等待新快照 / 数据已陈旧' : '实时 · 1 Hz'}
          </Tag>
          {data && (
            <span>
              GPST {data.week} / {data.tow.toFixed(3)}
            </span>
          )}
        </div>
      </div>
      <section className="satellite-chart-panel satellite-count-panel">
        <div className="satellite-panel-heading">
          <h4>星座与频点</h4>
          <span>每个频点的观测卫星数</span>
        </div>
        <div className="satellite-system-key">
          {systems.map((name) => (
            <span key={name} style={{ borderColor: systemColors[name] + '55' }}>
              <img src={systemFlags[name]} alt="" />
              <strong style={{ color: systemColors[name] }}>{systemNames[name] ?? name}</strong>
            </span>
          ))}
        </div>
        <SnapshotChart label="各星座频点观测卫星数" option={countOption} height={280} />
      </section>
      <Space wrap className="satellite-filters">
        <span>筛选</span>
        <Select
          aria-label="卫星星座"
          value={system}
          onChange={(v) => {
            setSystem(v);
            setPrn('all');
            setBand('all');
          }}
          options={[{ value: 'all', label: '全部星座' }, ...systems.map((value) => ({ value, label: value }))]}
        />
        <Select
          aria-label="卫星频点"
          value={band}
          onChange={setBand}
          options={[{ value: 'all', label: '全部频点' }, ...bands.map((value) => ({ value, label: value }))]}
        />
        <Select
          aria-label="解算状态筛选"
          value={statusFilter}
          onChange={(v) => {
            setStatusFilter(v);
            setPrn('all');
          }}
          options={[
            { value: 'all', label: '全部状态' },
            { value: 'used', label: '参与解算' },
            ...(diagCounts.hasProducts || diagCounts.hasBaseInfo ? [{ value: 'fixed', label: '已固定 (AR)' }] : []),
            ...(diagCounts.hasProducts ? [{ value: 'iono', label: '具备区域电离层' }] : []),
            ...(diagCounts.hasBaseInfo ? [{ value: 'common', label: '基站共视' }] : []),
            { value: 'unused', label: '未参与 / 受限' },
          ]}
        />
        <Select
          aria-label="单颗卫星"
          showSearch
          value={prn}
          onChange={setPrn}
          options={[{ value: 'all', label: '全部卫星' }, ...rows.map((s) => ({ value: s.prn, label: s.prn }))]}
        />
        {diagCounts.hasDiagnostics && (
          <Segmented
            size="small"
            aria-label="天空图着色模式"
            value={effectiveColorMode}
            onChange={(v) => setColorMode(v as ColorMode)}
            options={[
              { value: 'system', label: '星座视图' },
              ...(diagCounts.hasProducts ? [{ value: 'product', label: '产品与增强层级' }] : []),
              { value: 'solver', label: '解算与固定状态' },
            ]}
          />
        )}
      </Space>
      <div className="satellite-detail-charts">
        <section className="satellite-chart-panel">
          <div className="satellite-panel-heading">
            <h4>卫星天空图</h4>
            <span>点选卫星聚焦 · 悬停查看诊断详情</span>
          </div>
          <div className="satellite-sky-legend" aria-label="天空图着色与形状图例">
            {effectiveColorMode === 'system' && (
              <>
                <span className="legend-group-title">星座视图：</span>
                <span>颜色同上方星座</span>
                <span className="legend-shape-item">
                  <i className="shape-solid" /> 实心 = 参与解算
                </span>
                <span className="legend-shape-item">
                  <i className="shape-hollow" /> 空心 = 未参与
                </span>
                {(diagCounts.hasProducts || diagCounts.hasBaseInfo) && (
                  <span className="legend-shape-item">
                    <i className="shape-ring" /> 绿环 = 模糊度已固定
                  </span>
                )}
              </>
            )}
            {effectiveColorMode === 'product' && (
              <>
                <span className="legend-group-title">产品与增强层级：</span>
                {productLegendItems.map((item) => (
                  <span key={item.code} className="legend-swatch-item" title={item.desc}>
                    <i style={{ background: item.color }} />
                    <b>{item.code}</b>
                    <small>{item.desc}</small>
                  </span>
                ))}
                <span className="legend-shape-item">
                  <i className="shape-solid" /> 实心参与 / 空心未参与
                </span>
              </>
            )}
            {effectiveColorMode === 'solver' && (
              <>
                <span className="legend-group-title">解算与固定状态：</span>
                {solverLegendItems(diagCounts.hasBaseInfo).map((item) => (
                  <span key={item.label} className="legend-swatch-item">
                    <i style={{ background: item.color }} />
                    {item.label}
                  </span>
                ))}
              </>
            )}
          </div>
          <SnapshotChart label="卫星天空图" option={skyOption} height={500} onSelect={setPrn} />
        </section>
        <section className="satellite-chart-panel">
          <div className="satellite-panel-heading">
            <h4>当前载噪比</h4>
            <span>同星频点相邻 · 半透明为未参与频点 · 横向拖动查看更多</span>
          </div>
          <div className="satellite-sky-legend">
            <span className="legend-group-title">柱色与状态：</span>
            <span>
              跟随上方“
              {effectiveColorMode === 'system'
                ? '星座视图'
                : effectiveColorMode === 'product'
                  ? '产品与增强层级'
                  : '解算与固定状态'}
              ”配色 · 高亮柱为当前历元参与解算信号
            </span>
          </div>
          <SnapshotChart label="当前历元卫星载噪比" option={signalOption} height={500} />
        </section>
      </div>
      {selected.length > 0 && (
        <section className="satellite-chart-panel satellite-diagnostic-panel">
          <div className="satellite-panel-heading">
            <h4>当前历元逐星解算诊断</h4>
            <Space size={8}>
              <span>
                显示 {selected.length} 颗卫星 ·{' '}
                {diagCounts.hasProducts
                  ? 'OC=精密轨钟 | OSB=码与相位偏差 | ATMO=区域电离层'
                  : diagCounts.hasBaseInfo
                    ? '双站共视卫星可构建站间单差与双差观测'
                    : '基于广播星历单点解算'}
              </span>
              {prn !== 'all' && (
                <Button size="small" type="link" onClick={() => setPrn('all')}>
                  显示全部卫星
                </Button>
              )}
            </Space>
          </div>
          <Table<Satellite>
            size="small"
            rowKey="prn"
            pagination={{ pageSize: 12, hideOnSinglePage: true }}
            scroll={{ x: 780 }}
            dataSource={selected}
            columns={[
              {
                title: 'PRN',
                dataIndex: 'prn',
                width: 78,
                render: (v: string, r) => (
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0, color: systemColors[r.system] ?? '#EDF4FF', fontWeight: 700 }}
                    onClick={() => setPrn(prn === v ? 'all' : v)}
                  >
                    {v}
                  </Button>
                ),
              },
              {
                title: '系统',
                dataIndex: 'system',
                width: 80,
                render: (v: string) => systemNames[v] ?? v,
              },
              {
                title: '基础几何（高度 / 方位）',
                width: 158,
                render: (_, r) =>
                  r.elevation !== null && r.azimuth !== null
                    ? `${r.elevation.toFixed(1)}° / ${r.azimuth.toFixed(1)}°`
                    : '—',
              },
              {
                title: diagCounts.hasProducts ? '产品与增强类型' : diagCounts.hasBaseInfo ? '基站共视状态' : '星历类型',
                width: 190,
                render: (_, r) => {
                  if (diagCounts.hasProducts) {
                    const code = formatSatelliteProducts(r);
                    const color =
                      code === 'OC | OSB | ATMO'
                        ? 'success'
                        : code === 'OC | OSB'
                          ? 'cyan'
                          : code === 'OC'
                            ? 'blue'
                            : 'default';
                    return <Tag color={color}>{code}</Tag>;
                  }
                  if (diagCounts.hasBaseInfo) {
                    return <Tag color={r.hasBase ? 'cyan' : 'default'}>{r.hasBase ? '双站共视' : '仅流动站'}</Tag>;
                  }
                  return <span className="subtle">广播星历</span>;
                },
              },
              {
                title: '参与解状态',
                width: 165,
                render: (_, r) => {
                  const statusKey =
                    r.status || (r.fixed ? 'fixed' : r.used === true ? 'float' : r.used === false ? 'unused' : '');
                  const label = resolveStatusLabel(r);
                  const color =
                    statusKey === 'fixed'
                      ? 'success'
                      : ['float', 'code', 'spp'].includes(statusKey)
                        ? 'processing'
                        : ['low_elev', 'no_base', 'no_product', 'no_ephemeris', 'no_antenna', 'low_snr'].includes(
                              statusKey,
                            )
                          ? 'warning'
                          : ['rejected', 'unhealthy'].includes(statusKey)
                            ? 'error'
                            : 'default';
                  return <Tag color={color}>{label}</Tag>;
                },
              },
              {
                title: '各频点及信噪比 (dB-Hz)',
                render: (_, r) => (
                  <Space size={[6, 4]} wrap>
                    {r.signals.map((f) => (
                      <span
                        key={`${f.slot}:${f.band}:${f.signal}`}
                        className={`satellite-signal-chip ${f.used ? 'is-used' : 'is-unused'}`}
                      >
                        <b>{f.band}</b> {f.signal} · {f.cn0 !== null ? f.cn0.toFixed(1) : '—'}
                      </span>
                    ))}
                  </Space>
                ),
              },
            ]}
          />
        </section>
      )}
      <p className="chart-note">
        总数按 PRN
        去重；各频点分别计数。实心为参与、空心为未参与、菱形为未知，外圈绿环为模糊度已固定；重叠编号可悬停查看；无当期角度的卫星不绘制天空位置。仅显示当前引擎保留的信号，不保存逐星历史。
      </p>
    </div>
  );
}

/**
 * Shown directly: the monitor mounts this only while the 卫星详情 tab is open (destroyOnHidden), so the 1 Hz
 * subscription starts on entering the tab and is released on leaving it or when the window is hidden.
 */
export default function SatelliteDetails(props: {
  sessionKey: string;
  runId: string;
  sample: number;
  active: boolean;
}) {
  return <SatelliteLive {...props} />;
}
