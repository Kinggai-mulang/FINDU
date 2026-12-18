import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Button, Dropdown, InputNumber, Popover, Segmented, Space, Tooltip } from 'antd';
import { ExpandOutlined, ReloadOutlined } from '@ant-design/icons';
import * as echarts from 'echarts/core';
import { LineChart, BarChart, ScatterChart, HeatmapChart } from 'echarts/charts';
import {
  GridComponent,
  GraphicComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  MarkPointComponent,
  MarkLineComponent,
  VisualMapComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsCoreOption } from 'echarts/core';
import type { Epoch, RealtimeMetrics, ResultSet } from '../../contracts';
import {
  coloredData,
  distinctNames,
  equalExtent,
  fileColors,
  directionColors,
  solutionGroups,
  solutionColor,
} from './chart-data';
import {
  chartText,
  eventMarkerColors,
  legendStyle,
  paneStyle,
  timeAxisStyle,
  timeSlider,
  tooltipStyle,
  valueAxisStyle,
} from './chart-theme';
import {
  epochXyz,
  extractPositionEvents,
  projectEpochs,
  positionTooltip,
  type PositionEventKind,
  type Xyz,
} from './positioning-data';
import { utcAxisLabel } from '../time';
import { SYMBOL_LIMIT, thinEpochs } from './decimate';
import { useCrosshairBus, useDetail } from './detail-context';

echarts.use([
  LineChart,
  BarChart,
  ScatterChart,
  HeatmapChart,
  GridComponent,
  GraphicComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  MarkPointComponent,
  MarkLineComponent,
  VisualMapComponent,
  CanvasRenderer,
]);
type ZoomState = { id: string; start: number; end: number; startValue?: number; endValue?: number };
type ZoomModel = { id: string; getPercentRange: () => number[]; getValueRange: () => number[] };
/**
 * Current dataZoom windows. `getOption()` would deep-copy every series' data on each update, which is what made
 * long charts stall; the component models hold the same windows without copying.
 */
function readZooms(chart: echarts.EChartsType): ZoomState[] {
  const model = (
    chart as unknown as { getModel?: () => { eachComponent: (t: string, cb: (c: ZoomModel) => void) => void } }
  ).getModel?.();
  const fallback = () => (chart.getOption()?.dataZoom ?? []) as ZoomState[];
  if (!model?.eachComponent) return fallback();
  try {
    const zooms: ZoomState[] = [];
    model.eachComponent('dataZoom', (c) => {
      const [start, end] = c.getPercentRange();
      const [startValue, endValue] = c.getValueRange();
      zooms.push({ id: c.id, start, end, startValue, endValue });
    });
    return zooms;
  } catch {
    return fallback();
  }
}

export const Chart = memo(function Chart({
  option,
  label,
  height = 280,
  onTimeRange,
  onPoint,
  coordinateKey,
}: {
  option: EChartsCoreOption;
  label: string;
  height?: number;
  onTimeRange?: (start: number, end: number) => void;
  onPoint?: (value: unknown[]) => void;
  coordinateKey?: string;
}) {
  const el = useRef<HTMLDivElement>(null);
  const hairlineRef = useRef<HTMLDivElement>(null);
  const hairlineLabelRef = useRef<HTMLSpanElement>(null);
  const instance = useRef<echarts.EChartsType | undefined>(undefined);
  const chartIdRef = useRef(Symbol());
  const bus = useCrosshairBus();
  const busRef = useRef(bus);
  busRef.current = bus;
  const firstX = (Array.isArray(option.xAxis) ? option.xAxis[0] : option.xAxis) as { type?: string } | undefined;
  const gridCount = Array.isArray(option.grid) ? option.grid.length : 1;
  const isTimeRef = useRef(false);
  isTimeRef.current = firstX?.type === 'time';
  const gridCountRef = useRef(1);
  gridCountRef.current = gridCount;
  const [visible, setVisible] = useState(false);
  const visibility = useRef(false);
  visibility.current = visible;
  const limits = useRef<string | undefined>(undefined);
  const previousWidth = useRef(0);
  const inspected = useRef(new Set<string>());
  const previousCoordinates = useRef(coordinateKey);
  const pointCallback = useRef(onPoint);
  pointCallback.current = onPoint;
  const callback = useRef(onTimeRange);
  callback.current = onTimeRange;
  const applying = useRef(false);
  useEffect(() => {
    if (!el.current) return;
    instance.current = echarts.init(el.current, undefined, { renderer: 'canvas' });
    instance.current.on('click', (params) => {
      const value = (params as unknown as { value?: unknown[] }).value;
      if (Array.isArray(value)) pointCallback.current?.(value);
    });
    instance.current.getZr().on('mousemove', (event) => {
      const chart = instance.current;
      const activeBus = busRef.current;
      if (!chart || !activeBus?.enabled || !isTimeRef.current) return;
      let inGrid = false;
      for (let gi = 0; gi < gridCountRef.current; gi++) {
        try {
          if (chart.containPixel({ gridIndex: gi }, [event.offsetX, event.offsetY])) {
            inGrid = true;
            break;
          }
        } catch {
          // Ignore uninitialized grid indices
        }
      }
      if (!inGrid) {
        activeBus.emit(null, chartIdRef.current);
        return;
      }
      try {
        const t = chart.convertFromPixel({ xAxisIndex: 0 }, event.offsetX);
        if (typeof t === 'number' && Number.isFinite(t)) activeBus.emit(t, chartIdRef.current);
      } catch {
        activeBus.emit(null, chartIdRef.current);
      }
    });
    instance.current.getZr().on('globalout', () => {
      busRef.current?.emit(null, chartIdRef.current);
    });
    // Sparse visible symbols keep dash patterns legible; hit testing still uses every epoch.
    instance.current.getZr().on('click', (event) => {
      const chart = instance.current;
      if (!chart || !pointCallback.current) return;
      let best: unknown[] | undefined;
      let distance = 81;
      const current = chart.getOption();
      const legends = (current.legend ?? []) as { selected?: Record<string, boolean> }[];
      const all = (current.series ?? []) as ({ name?: string; data?: unknown[] } | null)[];
      all.forEach((series, seriesIndex) => {
        if (!series) return;
        if (legends.some((l) => series.name && l.selected?.[series.name] === false)) return;
        if (!chart.containPixel({ seriesIndex }, [event.offsetX, event.offsetY])) return;
        for (const item of series.data ?? []) {
          const value = Array.isArray(item) ? item : (item as { value?: unknown[] })?.value;
          if (
            !value ||
            typeof value[0] !== 'number' ||
            typeof value[1] !== 'number' ||
            !Number.isFinite(value[0]) ||
            !Number.isFinite(value[1])
          )
            continue;
          const pixel = chart.convertToPixel({ seriesIndex }, value.slice(0, 2)) as number[];
          const d = (pixel[0] - event.offsetX) ** 2 + (pixel[1] - event.offsetY) ** 2;
          if (d < distance) {
            distance = d;
            best = value;
          }
        }
      });
      if (best) pointCallback.current(best);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    instance.current.on('datazoom', (event: unknown) => {
      if (applying.current) return;
      const change = event as { dataZoomId?: string; batch?: { dataZoomId?: string }[] };
      const ids = (change.batch ?? [change]).flatMap((v) => (v.dataZoomId ? [v.dataZoomId] : []));
      for (const id of ids)
        inspected.current.add(id === 'time-slider' ? 'time-inside' : id.replace('coordinate-slider-', 'coordinate-'));
      // A Y-only inspection must not freeze the shared live time window.
      if (!callback.current || !ids.some((id) => id === 'time-inside' || id === 'time-slider')) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const z = instance.current && readZooms(instance.current).find((z) => z.id === 'time-inside');
        if (typeof z?.startValue === 'number' && typeof z?.endValue === 'number')
          callback.current?.(z.startValue, z.endValue);
      }, 180);
    });
    const observer = new ResizeObserver(() => {
      if (visibility.current) instance.current?.resize();
    });
    observer.observe(el.current);
    const intersection = new IntersectionObserver((entries) => setVisible(entries[0].isIntersecting), {
      rootMargin: '180px',
    });
    intersection.observe(el.current);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      intersection.disconnect();
      instance.current?.dispose();
      instance.current = undefined;
    };
  }, []);
  useEffect(() => {
    const node = el.current,
      chart = instance.current;
    if (!visible || !node?.clientWidth || !node.clientHeight || !chart) return;
    if (Math.abs(chart.getWidth() - node.clientWidth) > 1 || Math.abs(chart.getHeight() - node.clientHeight) > 1)
      chart.resize();
    const ys = (Array.isArray(option.yAxis) ? option.yAxis : [option.yAxis]) as { min?: number; max?: number }[];
    const next = JSON.stringify(ys.map((y) => [y?.min, y?.max]));
    const originChanged = previousCoordinates.current !== coordinateKey;
    const boundsChanged = originChanged || (limits.current !== undefined && limits.current !== next);
    const zooms = readZooms(chart);
    // Lock inspected intervals to absolute values while new live samples extend the data domain.
    const width = instance.current?.getWidth() ?? 0;
    const locked = zooms.filter(
      (z) =>
        inspected.current.has(z.id) &&
        (z.id === 'time-inside' ||
          (!boundsChanged && /^coordinate-\d$/.test(z.id)) ||
          (!originChanged && previousWidth.current === width && /^en-[xy]$/.test(z.id))) &&
        (z.start > 0 || z.end < 100) &&
        z.startValue !== undefined &&
        z.endValue !== undefined,
    );
    applying.current = true;
    instance.current?.setOption(
      { ...option, useUTC: true },
      { replaceMerge: ['series'], lazyUpdate: true, silent: true },
    );
    if (
      !inspected.current.has('time-inside') &&
      (Array.isArray(option.dataZoom) ? option.dataZoom : []).some((z) => (z as { id?: string }).id === 'time-inside')
    )
      instance.current?.dispatchAction(
        { type: 'dataZoom', dataZoomId: 'time-inside', start: 0, end: 100 },
        { silent: true },
      );
    locked.forEach((z) =>
      instance.current?.dispatchAction(
        { type: 'dataZoom', dataZoomId: z.id, startValue: z.startValue, endValue: z.endValue },
        { silent: true },
      ),
    );
    if (boundsChanged)
      ys.forEach((_, i) =>
        instance.current?.dispatchAction(
          { type: 'dataZoom', dataZoomId: `coordinate-${i}`, start: 0, end: 100 },
          { silent: true },
        ),
      );
    if (originChanged)
      for (const id of ['en-x', 'en-y'])
        if (zooms.some((z) => z.id === id))
          instance.current?.dispatchAction({ type: 'dataZoom', dataZoomId: id, start: 0, end: 100 }, { silent: true });
    previousCoordinates.current = coordinateKey;
    limits.current = next;
    previousWidth.current = width;
    applying.current = false;
  }, [option, coordinateKey, visible]);
  useEffect(() => {
    if (!bus) return;
    return bus.subscribe((timeMs, sourceId) => {
      const line = hairlineRef.current;
      const chart = instance.current;
      if (!line) return;
      if (
        timeMs === null ||
        sourceId === chartIdRef.current ||
        !bus.enabled ||
        !isTimeRef.current ||
        !visibility.current ||
        !chart
      ) {
        line.style.display = 'none';
        return;
      }
      try {
        const px = chart.convertToPixel({ xAxisIndex: 0 }, timeMs);
        if (typeof px !== 'number' || !Number.isFinite(px) || px < 36 || px > chart.getWidth() - 18) {
          line.style.display = 'none';
          return;
        }
        line.style.display = 'block';
        line.style.transform = `translateX(${Math.round(px)}px)`;
        if (hairlineLabelRef.current) {
          hairlineLabelRef.current.textContent = new Date(timeMs).toISOString().slice(11, 19);
        }
      } catch {
        line.style.display = 'none';
      }
    });
  }, [bus]);
  return (
    <div className="chart-host">
      <div ref={el} role="img" aria-label={label} style={{ height, width: '100%' }} />
      <div ref={hairlineRef} className="chart-sync-hairline" aria-hidden="true">
        <span ref={hairlineLabelRef} />
      </div>
    </div>
  );
});
function base(): EChartsCoreOption {
  return {
    animation: false,
    backgroundColor: 'transparent',
    color: fileColors,
    textStyle: chartText,
    tooltip: {
      ...tooltipStyle,
      trigger: 'axis',
      valueFormatter: (v: unknown) => (typeof v === 'number' ? v.toFixed(4) : String(v)),
    },
    legend: legendStyle(68),
    grid: { left: 68, right: 44, top: 48, bottom: 54 },
    xAxis: timeAxis(0),
    yAxis: valueAxis('m', 0),
    dataZoom: [
      {
        id: 'time-inside',
        type: 'inside',
        xAxisIndex: 0,
        filterMode: 'none',
        zoomOnMouseWheel: true,
        moveOnMouseMove: true,
      },
      timeSlider(0),
    ],
  };
}
const timeAxis = (gridIndex: number) => ({
  ...timeAxisStyle,
  type: 'time',
  gridIndex,
  axisLabel: { ...chartText, hideOverlap: true, formatter: utcAxisLabel },
});
const valueAxis = (name: string, gridIndex: number) => ({
  ...valueAxisStyle(name),
  type: 'value',
  gridIndex,
  scale: true,
  axisLabel: {
    ...valueAxisStyle(name).axisLabel,
    formatter: (value: number) => Number(value.toPrecision(5)).toString(),
  },
});
export type EnuAxis = 'e' | 'n' | 'u';
export type EnuViewMode =
  'split-enu' | 'split-en' | 'split-eu' | 'split-nu' | 'split-e' | 'split-n' | 'split-u' | 'overlay' | 'trajectory';
export type EnuColorBy = 'direction' | 'solution';
type View = EnuViewMode;

const AXIS_LABELS: Record<EnuAxis, string> = { e: 'E · 东', n: 'N · 北', u: 'U · 天' };

function parseSplitAxes(view: EnuViewMode): EnuAxis[] {
  if (view === 'overlay' || view === 'trajectory') return [];
  const suffix = view.replace(/^split-/, '');
  return (['e', 'n', 'u'] as const).filter((k) => suffix.includes(k));
}

function axesToView(active: EnuAxis[]): EnuViewMode {
  const ordered = (['e', 'n', 'u'] as const).filter((k) => active.includes(k));
  if (ordered.length === 0) return 'overlay';
  return `split-${ordered.join('')}` as EnuViewMode;
}
type Dataset = {
  id: string;
  name: string;
  epochs: Epoch[];
  diagnostics?: RealtimeMetrics[];
  referenceXyz?: number[];
  runId?: string;
  meanXyz?: Xyz;
};
const axes = ['e', 'n', 'u'] as const;
const EVENT_KIND_META: { kind: PositionEventKind; label: string; color: string }[] = [
  { kind: 'reset', label: '滤波重置 (FltR)', color: eventMarkerColors.reset },
  { kind: 'slip', label: '周跳事件 (SlS)', color: eventMarkerColors.slip },
];
const SYMMETRIC_PRESETS = [0.05, 0.1, 0.2, 0.5, 1, 5] as const;

function axisStatsSummary(epochs: Epoch[], axis: 'e' | 'n' | 'u', timeDomain?: { start?: number; end?: number }) {
  let n = 0;
  let sum = 0;
  let sumSq = 0;
  for (const e of epochs) {
    const v = e[axis];
    if (!Number.isFinite(v)) continue;
    if (timeDomain?.start !== undefined || timeDomain?.end !== undefined) {
      const t = Date.parse(e.time);
      if (
        (timeDomain.start !== undefined && t < timeDomain.start) ||
        (timeDomain.end !== undefined && t > timeDomain.end)
      )
        continue;
    }
    n++;
    sum += v;
    sumSq += v * v;
  }
  if (!n) return null;
  const mean = sum / n;
  const rms = Math.sqrt(sumSq / n);
  const variance = Math.max(0, sumSq / n - mean * mean);
  return { rms, std: Math.sqrt(variance), n };
}

/** A common view for live, post-process preview and result analysis. */
function PositioningChartView({
  datasets: inputs,
  height: requestedHeight = 480,
  onTimeRange,
  timeDomain,
  coordinateExtent: defaultExtent,
  allowOriginSelection = true,
  view: controlledView,
  onViewChange,
  colorBy: controlledColorBy,
  onColorByChange,
  showEvents: controlledShowEvents,
  onShowEventsChange,
  persistedOrigin,
  persistedOriginLabel,
  onPersistOrigin,
  toolbarCenter,
  onRestoreFullRange,
  isCustomRange,
  fullRangeTitle,
  isDynamicError = false,
}: {
  datasets: Dataset[];
  toolbarCenter?: ReactNode;
  toolbarCenterKey?: string;
  onRestoreFullRange?: () => void;
  isCustomRange?: boolean;
  fullRangeTitle?: string;
  isDynamicError?: boolean;
  height?: number;
  onTimeRange?: (start: number, end: number) => void;
  timeDomain?: { start?: number; end?: number };
  coordinateExtent?: number[][];
  allowOriginSelection?: boolean;
  view?: EnuViewMode;
  onViewChange?: (view: EnuViewMode) => void;
  colorBy?: EnuColorBy;
  onColorByChange?: (colorBy: EnuColorBy) => void;
  showEvents?: boolean;
  onShowEventsChange?: (show: boolean) => void;
  persistedOrigin?: Xyz | null;
  persistedOriginLabel?: string;
  onPersistOrigin?: (xyz: Xyz | null) => Promise<void> | void;
}) {
  const [localView, setLocalView] = useState<View>('split-enu');
  const view = controlledView ?? localView;
  const setView = (next: View) => {
    setLocalView(next);
    onViewChange?.(next);
  };
  const splitAxes = parseSplitAxes(view);
  const isSplit = splitAxes.length > 0;
  const isSingleAxis = splitAxes.length === 1;
  // Lock height across split (1/2/3 panes), overlay, and trajectory so toggling never jumps layout.
  const height = Math.max(requestedHeight, 520);
  const toggleAxis = (axis: EnuAxis) => {
    if (view === 'trajectory') {
      setView(`split-${axis}` as EnuViewMode);
      return;
    }
    const next = splitAxes.includes(axis) ? splitAxes.filter((k) => k !== axis) : [...splitAxes, axis];
    setView(axesToView(next));
  };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const tag = (event.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (event.key === '1') {
        event.preventDefault();
        toggleAxis('e');
      } else if (event.key === '2') {
        event.preventDefault();
        toggleAxis('n');
      } else if (event.key === '3') {
        event.preventDefault();
        toggleAxis('u');
      } else if (event.key === '0') {
        event.preventDefault();
        setView(view === 'overlay' ? 'split-enu' : 'overlay');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });
  const [revision, setRevision] = useState(0);
  const [localColorBy, setLocalColorBy] = useState<'direction' | 'solution'>('direction');
  const colorBy = controlledColorBy ?? localColorBy;
  const setColorBy = (next: 'direction' | 'solution') => {
    setLocalColorBy(next);
    onColorByChange?.(next);
  };
  const [localShowEvents, setLocalShowEvents] = useState(false);
  const showEvents = controlledShowEvents ?? localShowEvents;
  const setShowEvents = (next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(showEvents) : next;
    setLocalShowEvents(resolved);
    onShowEventsChange?.(resolved);
  };
  const [originBusy, setOriginBusy] = useState(false);
  const [enabledEventKinds, setEnabledEventKinds] = useState<PositionEventKind[]>(['reset', 'slip']);
  const toggleEventKind = (k: PositionEventKind) => {
    setEnabledEventKinds((prev) =>
      prev.includes(k) ? (prev.length > 1 ? prev.filter((x) => x !== k) : prev) : [...prev, k],
    );
  };
  const hasEventDiagnostics = inputs.some((d) => (d.diagnostics?.length ?? 0) > 0);
  const identity = inputs.map((d) => `${d.id}:${d.runId ?? ''}`).join('|');
  const [originState, setOrigin] = useState<{ identity: string; xyz: Xyz; label: string } | null>(null);
  const [selection, setSelection] = useState<{ identity: string; xyz: Xyz; time: string; name: string } | null>(null);
  const origin = originState?.identity === identity ? originState : null;
  const selected = selection?.identity === identity ? selection : null;
  const datasets = useMemo(
    () => inputs.map((d) => ({ ...d, epochs: projectEpochs(d.epochs, origin?.xyz ?? null) })),
    [inputs, origin],
  );
  // When dynamic reference truth is active, e/n/u hold per-epoch truth errors rather than positions.
  // Reproject from raw ECEF coordinates onto a fixed spatial origin so EN trajectory shows the real track.
  const trajectoryDatasets = useMemo(() => {
    if (view !== 'trajectory' || !isDynamicError || origin) return datasets;
    let trajOrigin: Xyz | null = null;
    for (const d of inputs) {
      for (const ep of d.epochs) {
        const xyz = epochXyz(ep);
        if (xyz) {
          trajOrigin = xyz;
          break;
        }
      }
      if (trajOrigin) break;
    }
    if (!trajOrigin) return datasets;
    return inputs.map((d) => ({ ...d, epochs: projectEpochs(d.epochs, trajOrigin) }));
  }, [datasets, inputs, isDynamicError, origin, view]);
  const coordinateExtent = useMemo(() => {
    if (!origin || !defaultExtent) return defaultExtent;
    // Keep the domain independent of legend visibility after reprojecting an analysis result.
    return axes.map((axis) => {
      let min = Infinity;
      let max = -Infinity;
      for (const dataset of datasets) {
        for (const epoch of dataset.epochs) {
          const value = epoch[axis];
          if (!Number.isFinite(value)) continue;
          min = Math.min(min, value);
          max = Math.max(max, value);
        }
      }
      const pad = Math.max((max - min) * 0.06, 0.001);
      return Number.isFinite(min) ? [min - pad, max + pad] : [-1, 1];
    });
  }, [datasets, defaultExtent, origin]);
  const defaultOrigin = inputs[0]?.referenceXyz;
  const pickable = allowOriginSelection && inputs.some((d) => d.epochs.some((e) => epochXyz(e)));
  const meanOptions = pickable ? inputs.filter((d) => d.meanXyz) : [];
  const applyOrigin = (xyz: Xyz, label: string) => {
    if (onPersistOrigin) {
      setOriginBusy(true);
      void Promise.resolve(onPersistOrigin(xyz))
        .then(() => {
          setOrigin(null);
          setSelection(null);
        })
        .finally(() => setOriginBusy(false));
      return;
    }
    setOrigin({ identity, xyz, label });
  };
  const clearOrigin = () => {
    if (onPersistOrigin) {
      setOriginBusy(true);
      void Promise.resolve(onPersistOrigin(null))
        .then(() => {
          setOrigin(null);
          setSelection(null);
        })
        .finally(() => setOriginBusy(false));
      return;
    }
    setOrigin(null);
  };
  const selectMean = (dataset: Dataset) => {
    if (dataset.meanXyz) applyOrigin(dataset.meanXyz, `均值 · ${dataset.name}`);
  };
  const pickPoint = (value: unknown[]) => {
    if (!pickable) return;
    const data = inputs.find((d) => d.id === value[6]);
    const e = data?.epochs.find((e) => e.time === value[3]);
    const xyz = e && epochXyz(e);
    if (xyz && data) setSelection({ identity, xyz, time: e!.time, name: data.name });
  };
  const [bounds, setBounds] = useState<Partial<Record<'e' | 'n' | 'u', [number | null, number | null]>>>({});
  const [size, setSize] = useState(800);
  const wrapper = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!wrapper.current) return;
    const o = new ResizeObserver((e) => setSize(e[0].contentRect.width));
    o.observe(wrapper.current);
    return () => o.disconnect();
  }, []);
  const compare = datasets.length > 1;
  const byDirection = view === 'overlay' && !compare && colorBy === 'direction';
  const hasCustomBounds = Object.values(bounds).some((pair) => pair && (pair[0] !== null || pair[1] !== null));
  // Built once per data, view or size change; live updates arrive at most once per second.
  const detail = useDetail();
  const shortNames = useMemo(() => distinctNames(datasets.map((d) => d.name)), [datasets]);
  const eventKindSet = useMemo(() => new Set(enabledEventKinds), [enabledEventKinds]);
  const positionEvents = useMemo(
    () =>
      showEvents && view !== 'trajectory' ? extractPositionEvents(inputs, shortNames, timeDomain, eventKindSet) : [],
    [inputs, shortNames, showEvents, timeDomain, view, eventKindSet],
  );
  const option = useMemo(() => {
    const option = base();
    const series: unknown[] = [];
    // Legend and tooltip show only the part of the names that tells compared results apart.
    const short = shortNames;
    const add = (
      source: Dataset,
      di: number,
      key: 'e' | 'n' | 'u',
      paneIdx: number,
      withZeroLine = false,
      withEvents = false,
    ) => {
      const data = {
        ...source,
        epochs: detail === 'all' ? source.epochs : thinEpochs(source.epochs, view === 'trajectory' ? 'en' : key),
      };
      const symbols = data.epochs.length <= SYMBOL_LIMIT;
      const index = isSplit ? paneIdx : 0;
      const values = (e: Epoch) => (view === 'trajectory' ? [e.e, e.n] : [Date.parse(e.time), e[key]]);
      const metadata = (value: unknown[]) => [
        ...value,
        view === 'trajectory' ? 'EN' : key.toUpperCase(),
        short[di],
        data.id,
      ];
      const markData: Record<string, unknown>[] = [];
      if (withZeroLine) {
        markData.push({
          yAxis: 0,
          lineStyle: { color: 'rgba(138, 180, 248, 0.24)', type: 'dashed' as const, width: 1 },
          label: { show: false },
        });
      }
      if (withEvents && positionEvents.length > 0) {
        positionEvents.forEach((ev) => {
          markData.push({
            xAxis: ev.timeMs,
            lineStyle: { color: ev.color, type: 'dotted' as const, width: 1.15, opacity: 0.72 },
            label: {
              show: index === 0 && positionEvents.length <= 18,
              position: 'insideEndTop',
              rotate: 0,
              formatter: ev.shortTag,
              fontSize: 10,
              color: ev.color,
              backgroundColor: '#0e1623d9',
              padding: [1, 4],
              borderRadius: 3,
            },
          });
        });
      }
      const zeroMarkLine = markData.length
        ? {
            silent: true,
            symbol: 'none',
            data: markData,
          }
        : undefined;
      const softArea = (hex: string) =>
        isSingleAxis && !compare
          ? {
              areaStyle: {
                color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                  { offset: 0, color: `${hex}22` },
                  { offset: 1, color: `${hex}00` },
                ]),
                origin: 'auto',
              },
            }
          : {};
      const shape = {
        type: 'line',
        xAxisIndex: index,
        yAxisIndex: index,
        symbol: 'circle',
        symbolSize: view === 'overlay' && symbols ? 3.6 : 4.5,
        showSymbol: symbols,
        connectNulls: false,
        animation: false,
        emphasis: { focus: 'series' },
        // Overlay with drawn points: points mark valid epochs, a faint line only links them so jumps and gaps show.
        lineStyle:
          view === 'overlay' && symbols
            ? { width: 1, type: 'solid' as const, opacity: 0.38 }
            : {
                width: isSingleAxis || view === 'overlay' ? 1.85 : 1.6,
                type: 'solid' as const,
              },
        encode: { x: 0, y: 1 },
        dimensions: ['x', 'y', '原始解状态', 'UTC', '方向', '方案', '方案ID'],
        ...(zeroMarkLine ? { markLine: zeroMarkLine } : {}),
      };
      if (compare)
        series.push({
          ...shape,
          id: `${data.id}:${key}`,
          name: view === 'overlay' ? `${short[di]} · ${key.toUpperCase()}` : short[di],
          itemStyle: { color: fileColors[di % fileColors.length] },
          data: data.epochs.map((e) => metadata([...values(e), e.solution, e.time])),
        });
      else if (byDirection)
        series.push({
          ...shape,
          id: `${data.id}:${key}:direction`,
          name: AXIS_LABELS[key],
          lineStyle: { ...shape.lineStyle, color: directionColors[key] },
          itemStyle: { color: directionColors[key] },
          data: data.epochs.map((e) => metadata([...values(e), e.solution, e.time])),
        });
      else {
        let markAttached = false;
        for (const group of solutionGroups) {
          if (!data.epochs.some((e) => (group.states as readonly string[]).includes(e.solution))) continue;
          const rows = coloredData(data.epochs, group.states, values);
          const itemSeries: Record<string, unknown> = {
            ...shape,
            ...softArea(group.color),
            markLine: !markAttached ? zeroMarkLine : undefined,
            id: `${data.id}:${key}:${group.name}`,
            name: group.name,
            lineStyle: { ...shape.lineStyle, color: group.color },
            itemStyle: { color: group.color },
            // Per-point colours only matter while symbols are drawn; for long series, show dots on isolated 1-epoch points.
            data: rows.map((value, idx) => {
              const meta = metadata(value);
              if (symbols) return { value: meta, itemStyle: { color: solutionColor(value[2] as Epoch['solution']) } };
              if (
                value[0] !== null &&
                value[1] !== null &&
                (idx === 0 || rows[idx - 1][1] === null) &&
                (idx + 1 >= rows.length || rows[idx + 1][1] === null)
              ) {
                return { value: meta, showSymbol: true, symbolSize: 4 };
              }
              return meta;
            }),
          };
          markAttached = true;
          series.push(itemSeries);
        }
      }
    };
    if (view === 'trajectory') {
      const extent = equalExtent(
        trajectoryDatasets.flatMap((d) => d.epochs),
        Math.max(size - 112, 100),
        height - 102,
      );
      option.xAxis = { ...valueAxis('E / m', 0), min: extent.minX, max: extent.maxX };
      option.yAxis = { ...valueAxis('N / m', 0), min: extent.minY, max: extent.maxY };
      option.tooltip = {
        ...tooltipStyle,
        trigger: 'item',
        formatter: (p: unknown) => positionTooltip(p, true),
      };
      // Both controllers share the grid: a wheel applies the same factor, while drag uses each axis.
      option.dataZoom = [
        { id: 'en-x', type: 'inside', xAxisIndex: 0, filterMode: 'none' },
        { id: 'en-y', type: 'inside', yAxisIndex: 0, filterMode: 'none' },
      ];
      trajectoryDatasets.forEach((d, i) => add(d, i, 'e', 0));
      trajectoryDatasets.forEach((d, di) => {
        const points = d.epochs.filter((e) => Number.isFinite(e.e) && Number.isFinite(e.n));
        if (!points.length) return;
        const name = compare
          ? short[di]
          : solutionGroups.find((g) => (g.states as readonly string[]).includes(points[points.length - 1].solution))
              ?.name;
        series.push({
          id: `${d.id}:endpoints`,
          type: 'line',
          name,
          data: [],
          showSymbol: false,
          z: 50,
          markPoint: {
            symbol: 'triangle',
            symbolSize: 8,
            z: 100,
            label: { show: false },
            data: [
              {
                name: '起点',
                coord: [points[0].e, points[0].n],
                value: [points[0].e, points[0].n, points[0].solution, points[0].time, 'EN', short[di], d.id],
                itemStyle: { color: '#05603a', borderColor: '#34ff83', borderWidth: 1.5 },
              },
              {
                name: '当前终点',
                coord: [points[points.length - 1].e, points[points.length - 1].n],
                symbolRotate: 180,
                value: [
                  points[points.length - 1].e,
                  points[points.length - 1].n,
                  points[points.length - 1].solution,
                  points[points.length - 1].time,
                  'EN',
                  short[di],
                  d.id,
                ],
                itemStyle: { color: '#960c26', borderColor: '#ff5265', borderWidth: 1.5 },
              },
            ],
          },
        });
      });
    } else {
      option.tooltip = { ...(option.tooltip as object), formatter: (p: unknown) => positionTooltip(p, false) };
      const paneAxes: EnuAxis[] = isSplit ? splitAxes : ['e'];
      const count = isSplit ? splitAxes.length : 1;
      const gap = count === 3 ? 18 : 22;
      const topPad = 34;
      const bottomPad = 40;
      const pane = (height - topPad - bottomPad - (count - 1) * gap) / count;
      option.legend = { ...(legendStyle(60) as object), top: 4 };
      option.grid = Array.from({ length: count }, (_, i) => ({
        ...paneStyle,
        left: 60,
        right: 18,
        top: topPad + i * (pane + gap),
        height: pane,
      }));
      option.xAxis = Array.from({ length: count }, (_, i) => ({
        ...timeAxis(i),
        min: timeDomain?.start,
        max: timeDomain?.end,
        axisLabel: { ...timeAxis(i).axisLabel, show: i === count - 1 },
      }));
      option.yAxis = Array.from({ length: count }, (_, i) => {
        const axisKey = paneAxes[i];
        const extentIdx = axes.indexOf(axisKey);
        const baseY = valueAxis(isSplit ? `${axisKey.toUpperCase()} / m` : 'ENU / m', i);
        return {
          ...baseY,
          nameGap: 7,
          axisLabel: {
            ...baseY.axisLabel,
            hideOverlap: true,
            showMinLabel: count === 1 || i === count - 1,
            formatter: (value: number) => Number(value.toFixed(3)).toString(),
          },
          min:
            bounds[axisKey]?.[0] ??
            (isSplit
              ? coordinateExtent?.[extentIdx]?.[0]
              : coordinateExtent
                ? Math.min(...coordinateExtent.map((e) => e[0]))
                : undefined),
          max:
            bounds[axisKey]?.[1] ??
            (isSplit
              ? coordinateExtent?.[extentIdx]?.[1]
              : coordinateExtent
                ? Math.max(...coordinateExtent.map((e) => e[1]))
                : undefined),
        };
      });
      if (isSplit && size >= 480) {
        option.graphic = paneAxes
          .map((axisKey, i) => {
            const parts = datasets
              .slice(0, 4)
              .map((d, di) => {
                const st = axisStatsSummary(d.epochs, axisKey, timeDomain);
                if (!st) return null;
                return compare
                  ? `${short[di]}: RMS ${st.rms.toFixed(3)}m / STD ${st.std.toFixed(3)}m`
                  : `RMS ${st.rms.toFixed(3)} m · STD ${st.std.toFixed(3)} m`;
              })
              .filter(Boolean);
            if (!parts.length) return null;
            return {
              type: 'text',
              right: 26,
              top: topPad + i * (pane + gap) + 6,
              silent: true,
              z: 30,
              style: {
                text: parts.join('   |   '),
                fill: '#9ab4d6',
                font: '11px "Cascadia Mono", Consolas, monospace',
                backgroundColor: 'rgba(11, 17, 27, 0.78)',
                padding: [3, 8],
                borderRadius: 5,
              },
            };
          })
          .filter(Boolean);
      }
      option.axisPointer = { link: [{ xAxisIndex: 'all' }] };
      option.dataZoom = [
        {
          id: 'time-inside',
          type: 'inside',
          xAxisIndex: Array.from({ length: count }, (_, i) => i),
          filterMode: 'none',
          zoomOnMouseWheel: 'shift',
          moveOnMouseMove: 'shift',
        },
        timeSlider(
          Array.from({ length: count }, (_, i) => i),
          8,
        ),
        ...Array.from({ length: count }, (_, i) => ({
          id: `coordinate-${i}`,
          type: 'inside',
          yAxisIndex: i,
          filterMode: 'none',
          zoomOnMouseWheel: true,
          moveOnMouseMove: true,
        })),
      ];
      if (isSplit) {
        datasets.forEach((d, i) =>
          splitAxes.forEach((k, paneIdx) => add(d, i, k, paneIdx, i === 0, i === 0 && showEvents)),
        );
      } else {
        datasets.forEach((d, i) =>
          axes.forEach((k, a) => add(d, i, k, 0, i === 0 && a === 0, i === 0 && showEvents && a === 0)),
        );
      }
    }
    option.series = series;
    return option;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    datasets,
    trajectoryDatasets,
    view,
    colorBy,
    showEvents,
    positionEvents,
    size,
    height,
    bounds,
    timeDomain?.start,
    timeDomain?.end,
    coordinateExtent,
    detail,
  ]);
  const effectiveOriginLabel =
    origin?.label ?? (persistedOrigin ? (persistedOriginLabel ?? '测站固定参考坐标') : '自动首历元基准');
  const originCoordText = (origin?.xyz ?? persistedOrigin ?? defaultOrigin)?.map((v) => v.toFixed(3)).join(', ');
  const originPopover = allowOriginSelection ? (
    <div className="chart-popover-panel">
      <div className="chart-popover-title">ENU 显示原点（ECEF / m）</div>
      <div className="chart-popover-coords">{originCoordText ? `${originCoordText} m` : '沿用结果默认坐标'}</div>
      <div className="chart-popover-sub">
        当前：{effectiveOriginLabel}
        {selected ? ` · 已选曲线点 ${selected.name} (${selected.time.slice(11, 19)} UTC)` : ' · 点击曲线可拾取任意历元'}
      </div>
      <Space wrap size={6} style={{ marginTop: 8 }}>
        <Button
          size="small"
          type={selected ? 'primary' : 'default'}
          disabled={!selected}
          loading={originBusy}
          onClick={() => {
            if (selected) applyOrigin(selected.xyz, `选定点 · ${selected.time} UTC`);
          }}
        >
          {onPersistOrigin ? '将选中点固定为测站原点' : '将选中点设为原点'}
        </Button>
        {meanOptions.length === 1 && (
          <Button size="small" loading={originBusy} onClick={() => selectMean(meanOptions[0])}>
            {onPersistOrigin ? '将当前均值固定为原点' : '将当前均值设为原点'}
          </Button>
        )}
        {meanOptions.length > 1 && (
          <Dropdown
            trigger={['click']}
            menu={{
              items: meanOptions.map((d) => ({ key: d.id, label: d.name })),
              onClick: ({ key }) => {
                const dataset = meanOptions.find((d) => d.id === key);
                if (dataset) selectMean(dataset);
              },
            }}
          >
            <Button size="small" loading={originBusy}>
              将当前均值设为原点
            </Button>
          </Dropdown>
        )}
        <Button size="small" disabled={!origin && !persistedOrigin} loading={originBusy} onClick={clearOrigin}>
          {onPersistOrigin ? '恢复自动原点' : '恢复默认原点'}
        </Button>
      </Space>
      <div className="chart-popover-hint">
        {onPersistOrigin
          ? '固定后将持久保存为该测站参考坐标（不重置滤波），切站或重启软件后依然保持不变。'
          : '仅改变图表显示原点，统计指标与导出保持分析参考口径。'}
      </div>
    </div>
  ) : null;
  const rangeAxes: EnuAxis[] = isSplit ? splitAxes : ['e'];
  const multiSplit = splitAxes.length > 1;
  const firstSplitAxis = splitAxes[0] ?? 'e';
  const firstMin = bounds[firstSplitAxis]?.[0] ?? null;
  const firstMax = bounds[firstSplitAxis]?.[1] ?? null;
  const sharedMin = multiSplit && splitAxes.every((k) => (bounds[k]?.[0] ?? null) === firstMin) ? firstMin : null;
  const sharedMax = multiSplit && splitAxes.every((k) => (bounds[k]?.[1] ?? null) === firstMax) ? firstMax : null;
  const applySharedBound = (idx: 0 | 1, val: number | null) => {
    setBounds((prev) => {
      const next = { ...prev };
      for (const k of splitAxes) {
        const pair: [number | null, number | null] = [prev[k]?.[0] ?? null, prev[k]?.[1] ?? null];
        pair[idx] = val;
        next[k] = pair;
      }
      return next;
    });
  };
  const applySymmetricPreset = (half: number) => {
    if (multiSplit) {
      setBounds((prev) => {
        const next = { ...prev };
        for (const k of splitAxes) next[k] = [-half, half];
        return next;
      });
    } else {
      const targetKey = isSplit ? splitAxes[0] : 'e';
      setBounds((prev) => ({ ...prev, [targetKey]: [-half, half] }));
    }
  };
  const rangePopover =
    view !== 'trajectory' ? (
      <div className="chart-popover-panel">
        <div className="chart-popover-title">限定纵轴显示范围（单位：m）</div>
        <div className="chart-range-presets">
          <span>对称快捷：</span>
          {SYMMETRIC_PRESETS.map((v) => (
            <Button key={v} size="small" onClick={() => applySymmetricPreset(v)}>
              ±{v}
            </Button>
          ))}
        </div>
        <div className="chart-range-rows">
          {multiSplit && (
            <div className="chart-range-row is-shared">
              <b>公共</b>
              <InputNumber
                aria-label="公共 最小值"
                placeholder={hasCustomBounds ? '各轴独立' : '统一下限'}
                size="small"
                step={0.1}
                value={sharedMin}
                onChange={(v) => applySharedBound(0, v)}
              />
              <span>至</span>
              <InputNumber
                aria-label="公共 最大值"
                placeholder={hasCustomBounds ? '各轴独立' : '统一上限'}
                size="small"
                step={0.1}
                value={sharedMax}
                onChange={(v) => applySharedBound(1, v)}
              />
            </div>
          )}
          {rangeAxes.map((k) => (
            <div key={k} className="chart-range-row">
              <b>{isSplit ? k.toUpperCase() : 'ENU'}</b>
              <InputNumber
                aria-label={`${k} 最小值`}
                placeholder="自动下限"
                size="small"
                step={0.1}
                value={bounds[k]?.[0]}
                onChange={(v) => setBounds((b) => ({ ...b, [k]: [v, b[k]?.[1] ?? null] }))}
              />
              <span>至</span>
              <InputNumber
                aria-label={`${k} 最大值`}
                placeholder="自动上限"
                size="small"
                step={0.1}
                value={bounds[k]?.[1]}
                onChange={(v) => setBounds((b) => ({ ...b, [k]: [b[k]?.[0] ?? null, v] }))}
              />
            </div>
          ))}
        </div>
        <div className="chart-popover-hint">
          {multiSplit
            ? '「公共」可同步设好各分图相同上下限直观对比；下方仍可单独微调任一方向。'
            : '输入上下限或点选对称快捷量程。'}
        </div>
        <Space style={{ marginTop: 8 }}>
          <Button size="small" disabled={!hasCustomBounds} onClick={() => setBounds({})}>
            恢复自动量程
          </Button>
        </Space>
      </div>
    ) : null;
  return (
    <div ref={wrapper} className="positioning-chart">
      <div className="chart-toolbar compact">
        <Space wrap size={8} align="center">
          <div className="enu-tri-switch" role="group" aria-label="ENU 方向分图与叠加切换">
            {(['e', 'n', 'u'] as const).map((axis, idx) => {
              const lit = splitAxes.includes(axis);
              return (
                <Tooltip
                  key={axis}
                  title={
                    lit
                      ? `点击熄灭 ${axis.toUpperCase()} 分图（全暗时自动切入 ENU 叠加 · Alt+${idx + 1}）`
                      : `点击点亮 ${axis.toUpperCase()} 分图（Alt+${idx + 1}）`
                  }
                >
                  <button
                    type="button"
                    aria-pressed={lit}
                    className={`enu-tri-btn ${lit ? 'is-lit' : ''}`}
                    style={lit ? ({ '--enu-accent': directionColors[axis] } as CSSProperties) : undefined}
                    onClick={() => toggleAxis(axis)}
                  >
                    {axis.toUpperCase()}
                  </button>
                </Tooltip>
              );
            })}
          </div>
          <div className="enu-mode-stack">
            <Tooltip title="一键在三分图与 ENU 同图叠加间切换 (Alt+0)">
              <Button
                size="small"
                type={view === 'overlay' ? 'primary' : 'default'}
                ghost={view === 'overlay'}
                onClick={() => setView(view === 'overlay' ? 'split-enu' : 'overlay')}
              >
                {view === 'overlay' ? '叠加中' : '叠加'}
              </Button>
            </Tooltip>
            <Tooltip title="EN 平面轨迹">
              <Button
                size="small"
                type={view === 'trajectory' ? 'primary' : 'default'}
                ghost={view === 'trajectory'}
                onClick={() => setView(view === 'trajectory' ? 'split-enu' : 'trajectory')}
              >
                EN 轨迹
              </Button>
            </Tooltip>
          </div>
          {view === 'overlay' && !compare && (
            <Segmented
              size="small"
              aria-label="叠加图着色"
              value={colorBy}
              onChange={(v) => setColorBy(v as 'direction' | 'solution')}
              options={[
                { value: 'direction', label: '按方向' },
                { value: 'solution', label: '按解态' },
              ]}
            />
          )}
        </Space>
        {toolbarCenter && <div className="enu-toolbar-center">{toolbarCenter}</div>}
        <Space wrap size={6}>
          {allowOriginSelection && selected && (
            <Button
              size="small"
              type="primary"
              ghost
              loading={originBusy}
              onClick={() => applyOrigin(selected.xyz, `选定点 · ${selected.time} UTC`)}
            >
              {onPersistOrigin ? '固定选中点为原点' : '设选中点为原点'} ({selected.time.slice(11, 19)})
            </Button>
          )}
          {allowOriginSelection && (
            <Popover trigger="click" placement="bottomRight" content={originPopover}>
              <Tooltip
                title={
                  originCoordText
                    ? `当前原点 ECEF: ${originCoordText} m（点击可均值归零、设选定点或恢复默认）`
                    : '点击设置显示原点或均值归零'
                }
              >
                <Button
                  size="small"
                  type={persistedOrigin || origin ? 'primary' : 'default'}
                  ghost={Boolean(persistedOrigin || origin)}
                >
                  原点 · {origin ? origin.label.split(' · ')[0] : persistedOrigin ? '已固定' : '默认'}
                </Button>
              </Tooltip>
            </Popover>
          )}
          {view !== 'trajectory' && hasEventDiagnostics && (
            <Tooltip title="在曲线上标出滤波重置 (FltR) 及显著周跳 (SlS) 时刻">
              <Button
                size="small"
                type={showEvents ? 'primary' : 'default'}
                ghost={showEvents}
                onClick={() => setShowEvents((v) => !v)}
              >
                事件标记{showEvents ? ` (${positionEvents.length})` : ''}
              </Button>
            </Tooltip>
          )}
          {view !== 'trajectory' && (
            <Popover trigger="click" placement="bottomRight" content={rangePopover}>
              <Button size="small" type={hasCustomBounds ? 'primary' : 'default'} ghost={hasCustomBounds}>
                坐标范围{hasCustomBounds ? ' · 已限定' : ''}
              </Button>
            </Popover>
          )}
          <span className="enu-icon-group">
            {onRestoreFullRange && (
              <Tooltip
                title={
                  isCustomRange
                    ? `${fullRangeTitle ?? '恢复全时段'}（当前已截断时间窗）`
                    : (fullRangeTitle ?? '恢复全时段')
                }
              >
                <Button
                  size="small"
                  className={`enu-icon-btn${isCustomRange ? ' is-active' : ''}`}
                  icon={<ExpandOutlined />}
                  aria-label={fullRangeTitle ?? '恢复全时段'}
                  onClick={onRestoreFullRange}
                />
              </Tooltip>
            )}
            <Tooltip title="重置视图（恢复默认纵轴范围与缩放）">
              <Button
                size="small"
                className="enu-icon-btn"
                icon={<ReloadOutlined />}
                aria-label="重置视图"
                onClick={() => {
                  setBounds({});
                  setRevision((r) => r + 1);
                }}
              />
            </Tooltip>
          </span>
        </Space>
      </div>
      {showEvents && view !== 'trajectory' && (
        <div className="chart-event-legend" aria-label="ENU 事件标记图例">
          {EVENT_KIND_META.map((item) => {
            const on = enabledEventKinds.includes(item.kind);
            return (
              <button
                key={item.kind}
                type="button"
                className={`chart-event-chip ${on ? 'is-on' : 'is-off'}`}
                onClick={() => toggleEventKind(item.kind)}
                title="点击可单独显隐此类事件标记"
              >
                <i style={{ background: item.color }} /> {item.label}
              </button>
            );
          })}
          <small>
            {positionEvents.length
              ? `当前窗口均匀标注 ${positionEvents.length} 处关键状态变化（点击标签可筛选类别，放大时间轴可查看局部细节）`
              : '当前时间窗未检出所选类型的状态变化'}
          </small>
        </div>
      )}
      {view === 'trajectory' && (
        <div className="trajectory-key" aria-label="轨迹起终点图例">
          <span>
            <i />
            起点
          </span>
          <span>
            <i />
            当前终点
          </span>
        </div>
      )}
      <Chart
        key={`${view}-${revision}-${identity}`}
        option={option}
        height={height}
        onTimeRange={view === 'trajectory' ? undefined : onTimeRange}
        onPoint={pickPoint}
        coordinateKey={`${origin?.xyz.join(',') ?? 'default'}:${view === 'trajectory' && isDynamicError ? 'traj' : 'enu'}`}
        label={view === 'trajectory' ? 'EN 等比例轨迹，单位米' : 'ENU 三方向曲线，时间 UTC，单位米'}
      />
      <div className="chart-note">
        {view === 'trajectory'
          ? isDynamicError && !origin
            ? '已按真实 ECEF 坐标还原平面轨迹（相对首个有效点） · E、N 等比例 · 滚轮缩放与拖动同步作用于两轴 · 起终点按当前数据窗口更新'
            : 'E、N 等比例 · 滚轮缩放与拖动同步作用于两轴 · 起终点按当前数据窗口更新'
          : `滚轮 / 拖动：纵轴缩放与平移 · Shift + 滚轮 / 拖动：时间轴 · 底部滑块：选定时间窗${allowOriginSelection ? ' · 点击曲线点可设为显示原点' : ''}`}{' '}
        ·{' '}
        {compare ? '每路方案独立配色' : byDirection ? 'E / N / U 按方向着色' : '按解状态着色（FIX / HOLD 均为固定解）'}{' '}
        · 点击图例可显隐
      </div>
    </div>
  );
}
export const PositioningChart = memo(
  PositioningChartView,
  (a, b) =>
    a.height === b.height &&
    // The centre slot is fresh JSX on every render; callers describe its content with a key string instead.
    a.toolbarCenterKey === b.toolbarCenterKey &&
    a.onRestoreFullRange === b.onRestoreFullRange &&
    a.isCustomRange === b.isCustomRange &&
    a.fullRangeTitle === b.fullRangeTitle &&
    a.isDynamicError === b.isDynamicError &&
    a.allowOriginSelection === b.allowOriginSelection &&
    a.view === b.view &&
    a.colorBy === b.colorBy &&
    a.showEvents === b.showEvents &&
    a.persistedOrigin === b.persistedOrigin &&
    a.persistedOriginLabel === b.persistedOriginLabel &&
    a.onPersistOrigin === b.onPersistOrigin &&
    a.onTimeRange === b.onTimeRange &&
    a.timeDomain?.start === b.timeDomain?.start &&
    a.timeDomain?.end === b.timeDomain?.end &&
    a.coordinateExtent === b.coordinateExtent &&
    a.datasets.length === b.datasets.length &&
    a.datasets.every((d, i) => {
      const other = b.datasets[i];
      return (
        d.id === other.id &&
        d.name === other.name &&
        d.runId === other.runId &&
        d.epochs === other.epochs &&
        d.diagnostics === other.diagnostics &&
        d.referenceXyz === other.referenceXyz &&
        d.meanXyz === other.meanXyz
      );
    }),
);
export function EnuChart({
  epochs,
  diagnostics,
  height = 440,
  referenceXyz,
  runId,
  timeDomain,
  onTimeRange,
  view,
  onViewChange,
  colorBy,
  onColorByChange,
  showEvents,
  onShowEventsChange,
  persistedOrigin,
  persistedOriginLabel,
  onPersistOrigin,
  toolbarCenter,
  toolbarCenterKey,
}: {
  toolbarCenter?: ReactNode;
  toolbarCenterKey?: string;
  epochs: Epoch[];
  diagnostics?: RealtimeMetrics[];
  height?: number;
  referenceXyz?: number[] | null;
  runId?: string;
  timeDomain?: { start?: number; end?: number };
  onTimeRange?: (start: number, end: number) => void;
  view?: EnuViewMode;
  onViewChange?: (view: EnuViewMode) => void;
  colorBy?: EnuColorBy;
  onColorByChange?: (colorBy: EnuColorBy) => void;
  showEvents?: boolean;
  onShowEventsChange?: (show: boolean) => void;
  persistedOrigin?: Xyz | null;
  persistedOriginLabel?: string;
  onPersistOrigin?: (xyz: Xyz | null) => Promise<void> | void;
}) {
  const meanXyz = useMemo<Xyz | undefined>(() => {
    let sx = 0;
    let sy = 0;
    let sz = 0;
    let n = 0;
    for (const e of epochs) {
      const xyz = epochXyz(e);
      if (!xyz) continue;
      sx += xyz[0];
      sy += xyz[1];
      sz += xyz[2];
      n++;
    }
    return n >= 2 ? [sx / n, sy / n, sz / n] : undefined;
  }, [epochs]);
  return (
    <PositioningChart
      timeDomain={timeDomain}
      onTimeRange={onTimeRange}
      view={view}
      onViewChange={onViewChange}
      colorBy={colorBy}
      onColorByChange={onColorByChange}
      showEvents={showEvents}
      onShowEventsChange={onShowEventsChange}
      persistedOrigin={persistedOrigin}
      persistedOriginLabel={persistedOriginLabel}
      onPersistOrigin={onPersistOrigin}
      toolbarCenter={toolbarCenter}
      toolbarCenterKey={toolbarCenterKey}
      datasets={[
        { id: 'single', name: '当前解', epochs, diagnostics, referenceXyz: referenceXyz ?? undefined, runId, meanXyz },
      ]}
      height={Math.max(height, 400)}
    />
  );
}
export function CompareChart({
  results,
  onTimeRange,
  timeDomain,
  coordinateExtent,
  allowOriginSelection,
  toolbarCenter,
  toolbarCenterKey,
  onRestoreFullRange,
  isCustomRange,
  fullRangeTitle,
  isDynamicError,
}: {
  results: (ResultSet & { meanXyz?: Xyz })[];
  axis?: 'e' | 'n' | 'u';
  onTimeRange?: (start: number, end: number) => void;
  timeDomain?: { start?: number; end?: number };
  coordinateExtent?: number[][];
  allowOriginSelection?: boolean;
  toolbarCenter?: ReactNode;
  toolbarCenterKey?: string;
  onRestoreFullRange?: () => void;
  isCustomRange?: boolean;
  fullRangeTitle?: string;
  isDynamicError?: boolean;
}) {
  return (
    <PositioningChart
      datasets={results}
      onTimeRange={onTimeRange}
      timeDomain={timeDomain}
      coordinateExtent={coordinateExtent}
      allowOriginSelection={allowOriginSelection}
      toolbarCenter={toolbarCenter}
      toolbarCenterKey={toolbarCenterKey}
      onRestoreFullRange={onRestoreFullRange}
      isCustomRange={isCustomRange}
      fullRangeTitle={fullRangeTitle}
      isDynamicError={isDynamicError}
    />
  );
}
export function SatelliteChart({ epochs }: { epochs: Epoch[] }) {
  const option = base();
  option.yAxis = { ...valueAxis('颗', 0), min: 0 };
  option.dataZoom = [];
  option.grid = { left: 45, right: 18, top: 36, bottom: 28 };
  option.series = [
    {
      name: '参与解算卫星',
      type: 'line',
      step: 'end',
      showSymbol: false,
      lineStyle: { width: 1.6, color: '#58d8af' },
      areaStyle: { color: '#58d8af15' },
      data: epochs.map((e) => [Date.parse(e.time), e.satellites]),
    },
  ];
  return <Chart option={option} label="参与解算卫星数量" height={180} />;
}
