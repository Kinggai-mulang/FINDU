import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert } from 'antd';
import type { ProductComparison } from '../../contracts';
import { Chart } from './Charts';
import { productTraces, seriesOption, type SeriesKey } from './product-charts';
import type { ProductDrawing } from './product-series-data';

export function ProductTimeSeries({
  results,
  satellites,
  metric,
  all,
  label,
  highlighted,
  focusMode = false,
  height = 420,
}: {
  results: ProductComparison[];
  satellites: string | string[];
  metric: SeriesKey;
  all: boolean;
  label: string;
  highlighted?: string[];
  focusMode?: boolean;
  height?: number;
}) {
  const selection = JSON.stringify(satellites);
  const multi = Array.isArray(satellites);
  const single = multi ? '' : selection;
  // Send the raw metric once; legend changes and zooms only send a small selection/window message.
  const traces = useMemo(
    () =>
      productTraces(
        results,
        multi ? results.flatMap((r) => r.satellites.map((s) => s.sat)) : JSON.parse(single),
        metric,
      ),
    [results, multi, single, metric],
  );
  const worker = useRef<Worker | null>(null);
  const sent = useRef<typeof traces | null>(null);
  const ticket = useRef(0);
  const [range, setRange] = useState<[number, number]>();
  const [drawings, setDrawings] = useState<ProductDrawing[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => setRange(undefined), [results]);
  useEffect(() => {
    const w = new Worker(new URL('./product-series.worker.ts', import.meta.url), { type: 'module' });
    worker.current = w;
    w.onmessage = ({ data }) => {
      if (data.id !== ticket.current) return;
      setBusy(false);
      setError(data.error ?? '');
      if (data.drawings) setDrawings(data.drawings);
    };
    w.onerror = () => {
      setBusy(false);
      setError('绘图数据准备失败，请切换显示模式后重试');
    };
    return () => {
      w.terminate();
      sent.current = null;
    };
  }, []);
  useEffect(() => {
    setBusy(true);
    const sats: string | string[] = JSON.parse(selection);
    const selected = traces
      .filter((t) => typeof sats === 'string' || sats.includes(t.id.split(':')[1]))
      .map((t) => t.id);
    worker.current?.postMessage({
      id: ++ticket.current,
      traces: sent.current === traces ? undefined : traces,
      selected,
      all,
      range,
    });
    sent.current = traces;
  }, [traces, selection, all, range]);
  const highlightKey = JSON.stringify(highlighted ?? []);
  const option = useMemo(
    () =>
      seriesOption(results, JSON.parse(selection), metric, drawings, {
        highlighted: JSON.parse(highlightKey) as string[],
        focusMode,
      }),
    [results, selection, metric, drawings, highlightKey, focusMode],
  );
  const drawn = drawings.reduce((n, d) => n + d.data.length / 2, 0),
    raw = drawings.reduce((n, d) => n + d.rawCount, 0);
  return (
    <>
      <div className="chart-note" role="status">
        {busy
          ? '正在后台准备曲线…'
          : `${all ? '全部历元' : '自动抽稀'} · 当前窗口 ${raw.toLocaleString()} 个样本 / 绘制 ${drawn.toLocaleString()} 个点（含断点）`}
      </div>
      {error && <Alert type="error" title={error} />}
      <Chart
        key={results.map((r) => `${r.epochs[0]}:${r.epochs.at(-1)}`).join('|')}
        label={label}
        option={option}
        height={height}
        onTimeRange={(start, end) => setRange([start, end])}
      />
    </>
  );
}
