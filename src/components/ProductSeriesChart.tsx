import { useMemo, useState } from 'react';
import type { ProductComparison } from '../../contracts';
import { systemNames } from '../services/product-compare';
import { matchesSatelliteGroup, orbitClassNames, systemOrder } from '../services/satellite-select';
import { ProductTimeSeries } from './ProductTimeSeries';
import { satelliteColor } from './chart-theme';
import { type SeriesKey } from './product-charts';

/** A wrapping, system-grouped legend stays available even when every trace is hidden. */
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
  const [hidden, setHidden] = useState<string[]>([]);
  const own = satellites.filter((sat) => result.satellites.some((s) => s.sat === sat));
  const toggle = (members: string[]) =>
    setHidden((old) =>
      members.every((s) => old.includes(s))
        ? old.filter((s) => !members.includes(s))
        : [...new Set([...old, ...members])],
    );
  const results = useMemo(() => [result], [result]);
  const systems = [...new Set(own.map((s) => s[0]))].sort((a, b) => systemOrder.indexOf(a) - systemOrder.indexOf(b));
  return (
    <>
      <div className="product-series-legend" aria-label={`${result.name} 卫星图例`}>
        {systems.map((system) => {
          const members = own.filter((s) => s[0] === system);
          const groups =
            system === 'C'
              ? [...orbitClassNames, 'unknown']
                  .map((type) => ({
                    label: type === 'unknown' ? '未分类' : type,
                    members: members.filter((sat) => matchesSatelliteGroup(sat, `C:${type}`, result.orbitClasses)),
                  }))
                  .filter((g) => g.members.length)
              : [{ label: '', members }];
          return (
            <div className="product-series-legend-row" data-system={system} key={system}>
              <button
                type="button"
                className="product-series-legend-system"
                aria-label={`切换 ${systemNames[system] ?? system} 全部卫星`}
                onClick={() => toggle(members)}
              >
                {systemNames[system] ?? system}
              </button>
              <div className="product-series-legend-members">
                {groups.map((group) => (
                  <div key={group.label} className="product-series-legend-group">
                    {group.label && (
                      <button
                        type="button"
                        className="product-series-legend-class"
                        aria-label={`切换北斗 ${group.label}`}
                        onClick={() => toggle(group.members)}
                      >
                        {group.label}
                      </button>
                    )}
                    {group.members.map((sat) => (
                      <button
                        key={sat}
                        type="button"
                        className="product-series-legend-satellite"
                        aria-pressed={!hidden.includes(sat)}
                        aria-label={`${sat} 曲线`}
                        title={`${hidden.includes(sat) ? '显示' : '隐藏'} ${sat} 曲线`}
                        style={{ color: satelliteColor(sat) }}
                        onClick={() => toggle([sat])}
                      >
                        <span aria-hidden="true">━</span> {sat}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      <ProductTimeSeries
        results={results}
        satellites={satellites.filter((s) => !hidden.includes(s))}
        metric={metric}
        all={all}
        label={`${result.name} 多星时间序列`}
      />
    </>
  );
}
