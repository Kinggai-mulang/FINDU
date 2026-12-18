import { useMemo, useState } from 'react';
import { Button, Segmented, Select, Space } from 'antd';
import type { ProductComparison, ProductSatellite } from '../../contracts';
import { systemKeys, systemNames } from '../services/product-compare';
import { matchesSatelliteGroup, orbitClassNames, systemOrder } from '../services/satellite-select';
import { systemColors } from '../services/satellites';
import { fileColors } from './chart-data';
import { satelliteColor } from './chart-theme';
import { seriesNames, type SeriesKey } from './product-charts';
import { ProductTimeSeries } from './ProductTimeSeries';

type ViewLayout = 'focus' | 'facet' | 'overlay';

function metricScore(sat: ProductSatellite, metric: SeriesKey): number {
  if (metric === 'r') return sat.r.rms;
  if (metric === 'a') return sat.a.rms;
  if (metric === 'c') return sat.c.rms;
  return sat.clock.std;
}

function formatMetricBadge(sat: ProductSatellite, metric: SeriesKey): string {
  const val = metricScore(sat, metric);
  if (!Number.isFinite(val)) return '—';
  const cm = val * 100;
  if (metric === 'r' && Math.abs(sat.r.mean) >= 0.06 && Math.abs(sat.r.mean) >= 2.5 * Math.max(sat.r.std, 0.005)) {
    const sign = sat.r.mean >= 0 ? '+' : '';
    return `${sign}${(sat.r.mean * 100).toFixed(1)} cm`;
  }
  return `${cm.toFixed(1)} cm`;
}

function autoTopSatellites(
  result: ProductComparison,
  sats: string[],
  metric: SeriesKey,
  limit: number,
): ProductSatellite[] {
  const allowed = new Set(sats);
  return result.satellites
    .filter((s) => allowed.has(s.sat))
    .sort((a, b) => Number(b.outlier) - Number(a.outlier) || metricScore(b, metric) - metricScore(a, metric))
    .slice(0, limit);
}

/**
 * Clean, scientific multi-satellite time-series view for one compared product:
 * - Single-row constellation/orbit filter strip (replaces the 4-row 67-pill wall)
 * - Default "Focus" mode dims the constellation envelope into soft system-coloured traces and highlights
 *   Top-5 outliers/worst satellites (plus user-pinned satellites) with crisp end-of-line PRN labels
 * - "Facet" mode splits constellations into a 2-column grid with independent Y-axes
 * - "Overlay" mode shows all selected traces with an optional collapsible legend drawer
 */
export function ProductSeriesChart({
  result,
  satellites,
  metric,
  all = false,
}: {
  result: ProductComparison;
  satellites: string[];
  metric: SeriesKey;
  all?: boolean;
}) {
  const [layout, setLayout] = useState<ViewLayout>('focus');
  const [sysFilter, setSysFilter] = useState<string>('all');
  const [bdsOrbit, setBdsOrbit] = useState<string>('all');
  const [pinned, setPinned] = useState<string[] | null>(null);
  const [hidden, setHidden] = useState<string[]>([]);
  const [legendExpanded, setLegendExpanded] = useState(false);

  const results = useMemo(() => [result], [result]);
  const own = useMemo(
    () => satellites.filter((sat) => result.satellites.some((s) => s.sat === sat)),
    [result.satellites, satellites],
  );
  const satMap = useMemo(() => new Map(result.satellites.map((s) => [s.sat, s])), [result.satellites]);
  const systems = useMemo(
    () => [...new Set(own.map((s) => s[0]))].sort((a, b) => systemOrder.indexOf(a) - systemOrder.indexOf(b)),
    [own],
  );
  const bdsOrbitsAvailable = useMemo(
    () =>
      orbitClassNames.filter((type) =>
        own.some((sat) => sat[0] === 'C' && matchesSatelliteGroup(sat, `C:${type}`, result.orbitClasses)),
      ),
    [own, result.orbitClasses],
  );

  const effectiveSys = sysFilter === 'all' || systems.includes(sysFilter) ? sysFilter : 'all';
  const filtered = useMemo(() => {
    return own.filter((sat) => {
      if (effectiveSys !== 'all' && sat[0] !== effectiveSys) return false;
      if (effectiveSys === 'C' && bdsOrbit !== 'all') {
        return matchesSatelliteGroup(sat, `C:${bdsOrbit}`, result.orbitClasses);
      }
      return true;
    });
  }, [own, effectiveSys, bdsOrbit, result.orbitClasses]);

  const activeVisible = useMemo(() => filtered.filter((s) => !hidden.includes(s)), [filtered, hidden]);
  const defaultFocus = useMemo(
    () => autoTopSatellites(result, activeVisible, metric, 5),
    [result, activeVisible, metric],
  );
  const highlighted = useMemo(() => {
    if (pinned === null) return defaultFocus.map((s) => s.sat);
    return pinned.filter((s) => activeVisible.includes(s));
  }, [pinned, defaultFocus, activeVisible]);

  const toggleHidden = (members: string[]) =>
    setHidden((old) =>
      members.every((s) => old.includes(s))
        ? old.filter((s) => !members.includes(s))
        : [...new Set([...old, ...members])],
    );

  const removeFocusSat = (sat: string) => {
    const base = pinned === null ? highlighted : pinned;
    setPinned(base.filter((s) => s !== sat));
  };

  const addFocusSat = (sat: string) => {
    const base = pinned === null ? highlighted : pinned;
    if (!base.includes(sat)) setPinned([...base, sat]);
  };

  return (
    <div className="product-series-card">
      <div className="product-series-head">
        <div className="product-series-title">
          <span className="product-series-name">{result.name}</span>
          <span className="product-series-metric-pill">{seriesNames[metric]}</span>
          <span className="product-series-count">{activeVisible.length} 颗星</span>
        </div>
        <Segmented
          size="small"
          aria-label="多星视图模式"
          value={layout}
          onChange={(v) => setLayout(v as ViewLayout)}
          options={[
            { value: 'focus', label: '聚焦视图' },
            ...(systems.length > 1 ? [{ value: 'facet', label: '按系统分面' }] : []),
            { value: 'overlay', label: '全星叠加' },
          ]}
        />
      </div>

      {layout !== 'facet' && (
        <div className="product-series-filters" aria-label={`${result.name} 系统筛选`}>
          <div className="product-series-sys-strip">
            <button
              type="button"
              className={`product-sys-pill ${effectiveSys === 'all' ? 'active' : ''}`}
              onClick={() => {
                setSysFilter('all');
                setBdsOrbit('all');
              }}
            >
              全部 <span className="product-sys-pill-n">{own.length}</span>
            </button>
            {systems.map((sys) => {
              const count = own.filter((s) => s[0] === sys).length;
              const col = systemColors[systemKeys[sys]] ?? '#8ea1bc';
              return (
                <button
                  key={sys}
                  type="button"
                  className={`product-sys-pill ${effectiveSys === sys ? 'active' : ''}`}
                  onClick={() => {
                    setSysFilter(sys);
                    if (sys !== 'C') setBdsOrbit('all');
                  }}
                >
                  <i className="product-sys-dot" style={{ background: col }} />
                  {systemNames[sys] ?? sys}
                  <span className="product-sys-pill-n">{count}</span>
                </button>
              );
            })}
            {effectiveSys === 'C' && bdsOrbitsAvailable.length > 1 && (
              <span className="product-orbit-substrip">
                <button
                  type="button"
                  className={`product-orbit-pill ${bdsOrbit === 'all' ? 'active' : ''}`}
                  onClick={() => setBdsOrbit('all')}
                >
                  全部轨道
                </button>
                {bdsOrbitsAvailable.map((orb) => (
                  <button
                    key={orb}
                    type="button"
                    className={`product-orbit-pill ${bdsOrbit === orb ? 'active' : ''}`}
                    onClick={() => setBdsOrbit(orb)}
                  >
                    {orb}
                  </button>
                ))}
              </span>
            )}
          </div>

          {layout === 'focus' && (
            <div className="product-focus-bar">
              <span className="product-focus-label">焦点高亮</span>
              <div className="product-focus-chips">
                {highlighted.map((sat, idx) => {
                  const info = satMap.get(sat);
                  const col = fileColors[idx % fileColors.length];
                  return (
                    <span key={sat} className="product-focus-chip" style={{ borderColor: `${col}88` }}>
                      <i className="product-sys-dot" style={{ background: col }} />
                      <strong>{sat}</strong>
                      {info && <span className="product-focus-val">{formatMetricBadge(info, metric)}</span>}
                      <button
                        type="button"
                        className="product-focus-remove"
                        aria-label={`取消高亮 ${sat}`}
                        onClick={() => removeFocusSat(sat)}
                      >
                        ×
                      </button>
                    </span>
                  );
                })}
                <Select
                  size="small"
                  showSearch
                  placeholder="+ 置顶卫星"
                  value={null}
                  style={{ width: 112 }}
                  onChange={(v) => {
                    if (typeof v === 'string') addFocusSat(v);
                  }}
                  options={activeVisible
                    .filter((s) => !highlighted.includes(s))
                    .map((s) => {
                      const info = satMap.get(s);
                      return { value: s, label: info ? `${s} (${formatMetricBadge(info, metric)})` : s };
                    })}
                />
                {pinned !== null && (
                  <Button size="small" type="link" onClick={() => setPinned(null)} style={{ paddingInline: 4 }}>
                    重置 Top-5
                  </Button>
                )}
              </div>
            </div>
          )}

          {layout === 'overlay' && (
            <div className="product-overlay-bar">
              <Space size={8} wrap>
                <Button size="small" onClick={() => setLegendExpanded((v) => !v)}>
                  {legendExpanded ? '收起单星开关' : `单星显隐 (${activeVisible.length}/${filtered.length})`}
                </Button>
                {hidden.length > 0 && (
                  <Button size="small" type="link" onClick={() => setHidden([])}>
                    恢复全部隐藏 ({hidden.length})
                  </Button>
                )}
              </Space>
              {legendExpanded && (
                <div className="product-series-legend-drawer" aria-label={`${result.name} 卫星图例`}>
                  {filtered.map((sat) => {
                    const isHidden = hidden.includes(sat);
                    return (
                      <button
                        key={sat}
                        type="button"
                        className="product-legend-mini-chip"
                        aria-pressed={!isHidden}
                        onClick={() => toggleHidden([sat])}
                      >
                        <i className="product-sys-dot" style={{ background: satelliteColor(sat) }} />
                        {sat}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {layout === 'facet' ? (
        <div className="product-series-facets">
          {systems.map((sys) => {
            const members = own.filter((s) => s[0] === sys);
            const top = autoTopSatellites(result, members, metric, 3);
            const col = systemColors[systemKeys[sys]] ?? '#8ea1bc';
            return (
              <div key={sys} className="product-facet-card">
                <div className="product-facet-head">
                  <span className="product-facet-title">
                    <i className="product-sys-dot" style={{ background: col }} />
                    <strong>{systemNames[sys] ?? sys}</strong>
                    <span className="product-sys-pill-n">{members.length} 颗</span>
                  </span>
                  <div className="product-facet-top">
                    {top.map((s, idx) => (
                      <span key={s.sat} className="product-facet-badge">
                        <i className="product-sys-dot" style={{ background: fileColors[idx % fileColors.length] }} />
                        {s.sat} {formatMetricBadge(s, metric)}
                      </span>
                    ))}
                  </div>
                </div>
                <ProductTimeSeries
                  results={results}
                  satellites={members}
                  metric={metric}
                  all={all}
                  highlighted={top.map((s) => s.sat)}
                  focusMode
                  height={280}
                  label={`${result.name} ${systemNames[sys] ?? sys} 多星时间序列`}
                />
              </div>
            );
          })}
        </div>
      ) : (
        <ProductTimeSeries
          results={results}
          satellites={activeVisible}
          metric={metric}
          all={all}
          highlighted={layout === 'focus' ? highlighted : undefined}
          focusMode={layout === 'focus'}
          height={420}
          label={`${result.name} 多星时间序列`}
        />
      )}
    </div>
  );
}
