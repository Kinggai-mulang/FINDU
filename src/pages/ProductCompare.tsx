import { memo, useMemo, useState } from 'react';
import { Alert, App, Button, Segmented, Select, Space, Switch, Table, Tabs, Tag, Tooltip } from 'antd';
import { CameraOutlined, CopyOutlined, QuestionCircleOutlined, StopOutlined } from '@ant-design/icons';
import type { ProductComparison, ProductSatellite } from '../../contracts';
import { Chart } from '../components/Charts';
import { ProductSeriesChart } from '../components/ProductSeriesChart';
import { ProductTimeSeries } from '../components/ProductTimeSeries';
import { matchesSatelliteGroup, orbitClassNames } from '../services/satellite-select';
import {
  hourlyOption,
  availabilityOption,
  availabilityWindow,
  barMetrics,
  renderPaperChartPng,
  satelliteBarOption,
  systemOverviewBarOption,
  type BarMetric,
  type HourlyBucket,
  type HourlyMetric,
  type OverviewChartMetric,
  seriesNames,
  type SeriesKey,
} from '../components/product-charts';
import { exportPng } from '../services/files';
import {
  buildOverviewRows,
  cm,
  overviewLatex,
  overviewMarkdown,
  productHeadlines,
  systemNames,
  type OverviewRow,
} from '../services/product-compare';
import '../product-compare.css';

export interface ProductResultsProps {
  results: ProductComparison[];
  splitBdsOrbit?: boolean;
  onSplitBdsOrbitChange?: (split: boolean) => void;
  onExcludeSat?: (sat: string) => void;
  onExcludeAllOutliers?: () => void;
}

export const ProductResults = memo(function ProductResults({
  results,
  splitBdsOrbit: splitProp,
  onSplitBdsOrbitChange,
  onExcludeSat,
  onExcludeAllOutliers,
}: ProductResultsProps) {
  const { message } = App.useApp();
  const allClockOnly = results.every((r) => r.clockOnly);
  const [tab, setTab] = useState('overview');
  const [product, setProduct] = useState(0);
  const [system, setSystem] = useState('all');
  const [sat, setSat] = useState<string | undefined>();
  const [seriesMode, setSeriesMode] = useState('single');
  const [detail, setDetail] = useState('auto');
  const [seriesGroup, setSeriesGroup] = useState('all');
  const [selectedSats, setSelectedSats] = useState<string[] | undefined>();
  const [metric, setMetric] = useState<SeriesKey>(allClockOnly ? 'clock' : 'r');
  const [barMetric, setBarMetric] = useState<BarMetric>(allClockOnly ? 'clock' : 'd3');
  const [overviewMetric, setOverviewMetric] = useState<OverviewChartMetric>(allClockOnly ? 'clock' : 'd3');
  const [hourlyMetric, setHourlyMetric] = useState<HourlyMetric>(allClockOnly ? 'clock' : 'd3');
  const [hourlyBucket, setHourlyBucket] = useState<HourlyBucket | undefined>();
  const [localSplitBds, setLocalSplitBds] = useState(true);
  const [allHints, setAllHints] = useState(false);
  const [availabilityKind, setAvailabilityKind] = useState(allClockOnly ? 'clock' : 'orbit');
  const [availabilityScope, setAvailabilityScope] = useState('product');

  const splitBds = splitProp ?? localSplitBds;
  const setSplitBds = (next: boolean) => {
    setLocalSplitBds(next);
    onSplitBdsOrbitChange?.(next);
  };

  const current = results[Math.min(product, results.length - 1)];
  const allSats = useMemo(() => [...new Set(results.flatMap((r) => r.satellites.map((s) => s.sat)))].sort(), [results]);
  const selectedSat =
    sat && allSats.includes(sat) ? sat : (current.satellites.find((s) => s.outlier)?.sat ?? allSats[0]);
  const systems = [...new Set(results.flatMap((r) => r.satellites.map((s) => s.system)))];
  const classes = Object.assign({}, ...results.map((r) => r.orbitClasses));
  const hasBdsOrbitClasses = useMemo(
    () =>
      !allClockOnly &&
      results.some((r) => r.satellites.some((s) => s.system === 'C' && Boolean(r.orbitClasses[s.sat]))),
    [allClockOnly, results],
  );
  const visibleSats = allSats.filter((s) => matchesSatelliteGroup(s, seriesGroup, classes));
  const multiSats = visibleSats.filter((s) => selectedSats === undefined || selectedSats.includes(s));
  const hints = results.flatMap((r) => r.hints.map((h) => (results.length > 1 ? `${r.name}：${h}` : h)));
  const outlierSats = useMemo(
    () => [...new Set(results.flatMap((r) => r.satellites.filter((s) => s.outlier).map((s) => s.sat)))].sort(),
    [results],
  );

  const effectiveOverviewMetric: OverviewChartMetric = allClockOnly ? 'clock' : overviewMetric;
  const effectiveBarMetric: BarMetric = allClockOnly ? 'clock' : barMetric;
  const effectiveSeriesMetric: SeriesKey = allClockOnly ? 'clock' : metric;
  const effectiveHourlyMetric: HourlyMetric = allClockOnly ? 'clock' : hourlyMetric;

  const spanHours = useMemo(() => {
    const times = results.flatMap((r) => r.hourly.map((h) => h.time));
    if (times.length < 2) return 0;
    return (Math.max(...times) - Math.min(...times)) / 3_600_000;
  }, [results]);
  const effectiveBucket: HourlyBucket = hourlyBucket ?? (spanHours > 48 ? 'day' : 'hour');

  const headlines = useMemo(() => productHeadlines(results), [results]);
  const overview = useMemo(
    () => buildOverviewRows(results, splitBds && hasBdsOrbitClasses),
    [results, splitBds, hasBdsOrbitClasses],
  );

  // Identify the best (lowest) product per system for subtle green highlight when comparing >= 2 products.
  const bestBySystem = useMemo(() => {
    const best: Record<string, { d3?: number; clock?: number; sisre?: number }> = {};
    if (results.length < 2) return best;
    for (const row of overview) {
      const slot = (best[row.system] ??= {});
      if (Number.isFinite(row.d3Median) && (slot.d3 === undefined || row.d3Median < slot.d3)) slot.d3 = row.d3Median;
      if (row.clockStdMedian !== null && (slot.clock === undefined || row.clockStdMedian < slot.clock))
        slot.clock = row.clockStdMedian;
      if (row.sisreMedian !== null && (slot.sisre === undefined || row.sisreMedian < slot.sisre))
        slot.sisre = row.sisreMedian;
    }
    return best;
  }, [overview, results.length]);

  const overviewChartOption = useMemo(
    () => systemOverviewBarOption(results, effectiveOverviewMetric, splitBds && hasBdsOrbitClasses),
    [results, effectiveOverviewMetric, splitBds, hasBdsOrbitClasses],
  );
  const satBarChartOption = useMemo(
    () =>
      satelliteBarOption(
        results.map((r) => ({
          ...r,
          satellites: r.satellites.filter((x) => system === 'all' || x.system === system),
        })),
        effectiveBarMetric,
      ),
    [results, system, effectiveBarMetric],
  );
  const hourlyChartOption = useMemo(
    () => hourlyOption(results, effectiveHourlyMetric, effectiveBucket),
    [results, effectiveHourlyMetric, effectiveBucket],
  );

  const copyTable = async (format: 'md' | 'latex') => {
    try {
      const text =
        format === 'md'
          ? overviewMarkdown(results, splitBds && hasBdsOrbitClasses)
          : overviewLatex(results, splitBds && hasBdsOrbitClasses);
      await navigator.clipboard.writeText(text);
      message.success(`已复制 ${format === 'md' ? 'Markdown' : 'LaTeX'} 汇总表`);
    } catch {
      message.error('复制失败，请检查剪贴板权限');
    }
  };

  const savePaperPng = async (option: Parameters<typeof renderPaperChartPng>[0], filename: string) => {
    try {
      const dataUrl = renderPaperChartPng(option);
      const ok = await exportPng(filename, dataUrl);
      if (ok) message.success(`已导出白底论文图：${filename}`);
    } catch (e) {
      message.error(`导出图片失败：${String(e)}`);
    }
  };

  const rows = current.satellites.filter((s) => system === 'all' || s.system === system);
  const satelliteColumns = [
    {
      title: '卫星',
      dataIndex: 'sat',
      width: 72,
      sorter: (a: ProductSatellite, b: ProductSatellite) => (a.sat < b.sat ? -1 : 1),
    },
    ...(!allClockOnly
      ? [
          {
            title: '三维 RMS / cm',
            width: 118,
            defaultSortOrder: 'descend' as const,
            sorter: (a: ProductSatellite, b: ProductSatellite) => a.d3.rms - b.d3.rms,
            render: (_: unknown, s: ProductSatellite) => (
              <span style={{ color: s.outlier ? 'var(--accent-red)' : undefined }}>{cm(s.d3.rms, 2)}</span>
            ),
          },
          {
            title: '径向 / cm',
            width: 88,
            sorter: (a: ProductSatellite, b: ProductSatellite) => a.r.rms - b.r.rms,
            render: (_: unknown, s: ProductSatellite) => (
              <Tooltip title={`均值 ${s.r.mean >= 0 ? '+' : ''}${cm(s.r.mean, 2)} cm · 波动(STD) ${cm(s.r.std, 2)} cm`}>
                <span>{cm(s.r.rms, 2)}</span>
              </Tooltip>
            ),
          },
          {
            title: '切向 / cm',
            width: 88,
            sorter: (a: ProductSatellite, b: ProductSatellite) => a.a.rms - b.a.rms,
            render: (_: unknown, s: ProductSatellite) => cm(s.a.rms, 2),
          },
          {
            title: '法向 / cm',
            width: 88,
            sorter: (a: ProductSatellite, b: ProductSatellite) => a.c.rms - b.c.rms,
            render: (_: unknown, s: ProductSatellite) => cm(s.c.rms, 2),
          },
          { title: '最大 / cm', width: 86, render: (_: unknown, s: ProductSatellite) => cm(s.d3.max, 1) },
        ]
      : []),
    {
      title: '钟差标准差 / cm',
      width: 128,
      defaultSortOrder: allClockOnly ? ('descend' as const) : undefined,
      sorter: (a: ProductSatellite, b: ProductSatellite) => (a.clock.std || 0) - (b.clock.std || 0),
      render: (_: unknown, s: ProductSatellite) => (
        <span style={{ color: allClockOnly && s.outlier ? 'var(--accent-red)' : undefined }}>
          {s.clock.n ? cm(s.clock.std, 2) : '—'}
        </span>
      ),
    },
    {
      title: '钟差阶跃',
      dataIndex: 'clockJumps',
      width: 88,
      render: (n: number) => (n ? <Tag color="orange">{n}</Tag> : '0'),
    },
    ...(!allClockOnly
      ? [{ title: 'SISRE / cm', width: 96, render: (_: unknown, s: ProductSatellite) => cm(s.sisre, 2) }]
      : []),
    {
      title: '参考匹配率',
      width: 96,
      render: (_: unknown, s: ProductSatellite) => `${(s.coverage * 100).toFixed(0)}%`,
    },
    ...(onExcludeSat
      ? [
          {
            title: '操作',
            width: 72,
            render: (_: unknown, s: ProductSatellite) => (
              <Button
                size="small"
                type="link"
                danger={s.outlier}
                onClick={(e) => {
                  e.stopPropagation();
                  onExcludeSat(s.sat);
                }}
              >
                剔除
              </Button>
            ),
          },
        ]
      : []),
  ];

  const methodologyTip =
    '三维、径向、切向、法向和钟差为每颗卫星 RMS（钟差为样本标准差 n-1）的系统内中位数；全体 RMS 为所有卫星历元合并。钟差已逐历元扣除同系统公共偏移，SISRE 另外扣除了各星固定偏差。参考匹配率以产品已有历元为分母。';

  return (
    <>
      <div className="product-kpi-grid" data-testid="product-kpis">
        {headlines.map((h) => (
          <div key={`${h.index}-${h.name}`} className="product-kpi-card">
            <div className="product-kpi-head">
              <span className="product-kpi-name">
                <span className="product-dot" style={{ background: h.color }} />
                <strong>{h.name}</strong>
              </span>
              <Space size={4}>
                {h.clockOnly && (
                  <Tag color="blue" bordered={false}>
                    纯钟差
                  </Tag>
                )}
                {h.commonSamples && (
                  <Tag color="cyan" bordered={false}>
                    共同交集
                  </Tag>
                )}
              </Space>
            </div>
            <div className="product-kpi-main">
              <span className="product-kpi-value">
                {h.clockOnly ? `${cm(h.clockStdMedian, 2)} cm` : `${cm(h.d3Median, 2)} cm`}
              </span>
              <span className="product-kpi-label">{h.clockOnly ? '全星钟差 STD 中位数' : '全星三维 RMS 中位数'}</span>
            </div>
            <div className="product-kpi-stats">
              {!h.clockOnly && (
                <span>
                  钟差 <b>{cm(h.clockStdMedian, 2)}</b> cm
                </span>
              )}
              {!h.clockOnly && (
                <span>
                  SISRE <b>{cm(h.sisreMedian, 2)}</b> cm
                </span>
              )}
              <span>
                匹配 <b>{(h.coverage * 100).toFixed(0)}%</b>
              </span>
              <span>
                卫星 <b>{h.sats}</b>
              </span>
              {h.outliers > 0 && <Tag color="red">异常 {h.outliers}</Tag>}
              {h.clockJumps > 0 && <Tag color="orange">阶跃 {h.clockJumps}</Tag>}
            </div>
          </div>
        ))}
      </div>

      {!allClockOnly && (
        <Space wrap style={{ marginBottom: 10 }} data-testid="orbit-treatments">
          {results.map((r, i) => (
            <Tooltip key={`${i}-${r.name}`} title={r.orbitDecision?.reason}>
              <Tag color={r.apc ? 'orange' : 'default'}>
                {r.name} · {r.apc ? '已去径向常量' : '保持原值'}
              </Tag>
            </Tooltip>
          ))}
        </Space>
      )}

      {hints.length > 0 && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="需要注意"
          description={
            <>
              <ul className="product-hints">
                {(allHints ? hints : hints.slice(0, 4)).map((h) => (
                  <li key={h}>{h}</li>
                ))}
              </ul>
              {hints.length > 4 && (
                <Button size="small" type="link" onClick={() => setAllHints(!allHints)}>
                  {allHints ? '收起' : `展开其余 ${hints.length - 4} 条`}
                </Button>
              )}
            </>
          }
        />
      )}

      <Tabs
        activeKey={tab}
        onChange={setTab}
        items={[
          {
            key: 'overview',
            label: '总览',
            children: (
              <>
                <div className="product-toolbar">
                  <Space wrap>
                    {!allClockOnly && (
                      <Segmented
                        size="small"
                        aria-label="总览图表指标"
                        value={effectiveOverviewMetric}
                        onChange={(v) => setOverviewMetric(v as OverviewChartMetric)}
                        options={[
                          { value: 'd3', label: '轨道三维 RMS' },
                          { value: 'clock', label: '钟差标准差' },
                          { value: 'sisre', label: 'SISRE' },
                        ]}
                      />
                    )}
                    {hasBdsOrbitClasses && (
                      <Space size={6}>
                        <Switch size="small" checked={splitBds} onChange={setSplitBds} />
                        <span className="chart-note">北斗按 GEO / IGSO / MEO 展开</span>
                      </Space>
                    )}
                  </Space>
                  <Space wrap size={6}>
                    <Button
                      size="small"
                      icon={<CameraOutlined />}
                      onClick={() => void savePaperPng(overviewChartOption, 'product-overview-paper.png')}
                    >
                      白底 PNG
                    </Button>
                    <Button size="small" icon={<CopyOutlined />} onClick={() => void copyTable('md')}>
                      复制 Markdown
                    </Button>
                    <Button size="small" icon={<CopyOutlined />} onClick={() => void copyTable('latex')}>
                      复制 LaTeX
                    </Button>
                    <Tooltip title={methodologyTip}>
                      <QuestionCircleOutlined className="product-help-icon" />
                    </Tooltip>
                  </Space>
                </div>

                <Chart label="各系统精度汇总对比" height={260} option={overviewChartOption} />

                <Table<OverviewRow>
                  size="small"
                  style={{ marginTop: 10 }}
                  pagination={false}
                  dataSource={overview}
                  columns={[
                    {
                      title: '对比产品',
                      dataIndex: 'product',
                      render: (v: string, r) => (
                        <>
                          <span className="product-dot" style={{ background: r.color }} /> {v}
                        </>
                      ),
                    },
                    { title: '系统', dataIndex: 'system', width: 92, render: (v: string) => systemNames[v] ?? v },
                    { title: '卫星数', dataIndex: 'sats', width: 72 },
                    ...(!allClockOnly
                      ? [
                          {
                            title: '三维 / cm',
                            width: 88,
                            render: (_: unknown, r: OverviewRow) => (
                              <span
                                className={
                                  bestBySystem[r.system]?.d3 !== undefined && r.d3Median === bestBySystem[r.system].d3
                                    ? 'product-best-cell'
                                    : undefined
                                }
                              >
                                {cm(r.d3Median, 1)}
                              </span>
                            ),
                          },
                          { title: '径向 / cm', width: 84, render: (_: unknown, r: OverviewRow) => cm(r.rMedian, 1) },
                          { title: '切向 / cm', width: 84, render: (_: unknown, r: OverviewRow) => cm(r.aMedian, 1) },
                          { title: '法向 / cm', width: 84, render: (_: unknown, r: OverviewRow) => cm(r.cMedian, 1) },
                          {
                            title: '全体 RMS / cm',
                            width: 104,
                            render: (_: unknown, r: OverviewRow) => cm(r.d3Rms, 1),
                          },
                        ]
                      : []),
                    {
                      title: '钟差标准差 / cm',
                      width: 118,
                      render: (_: unknown, r: OverviewRow) => (
                        <span
                          className={
                            bestBySystem[r.system]?.clock !== undefined &&
                            r.clockStdMedian === bestBySystem[r.system].clock
                              ? 'product-best-cell'
                              : undefined
                          }
                        >
                          {cm(r.clockStdMedian, 1)}
                        </span>
                      ),
                    },
                    ...(!allClockOnly
                      ? [
                          {
                            title: 'SISRE / cm',
                            width: 96,
                            render: (_: unknown, r: OverviewRow) => (
                              <span
                                className={
                                  bestBySystem[r.system]?.sisre !== undefined &&
                                  r.sisreMedian === bestBySystem[r.system].sisre
                                    ? 'product-best-cell'
                                    : undefined
                                }
                              >
                                {cm(r.sisreMedian, 1)}
                              </span>
                            ),
                          },
                        ]
                      : []),
                    {
                      title: '参考匹配率',
                      width: 94,
                      render: (_: unknown, r: OverviewRow) => `${(r.coverage * 100).toFixed(0)}%`,
                    },
                  ]}
                />
              </>
            ),
          },
          {
            key: 'satellites',
            label: '各卫星',
            children: (
              <>
                <div className="product-toolbar">
                  <Space wrap>
                    {!allClockOnly && (
                      <Segmented
                        aria-label="直方图指标"
                        value={effectiveBarMetric}
                        onChange={(v) => setBarMetric(v as BarMetric)}
                        options={(Object.keys(barMetrics) as BarMetric[]).map((k) => ({
                          value: k,
                          label: barMetrics[k].label,
                        }))}
                      />
                    )}
                    <Segmented
                      aria-label="系统筛选"
                      value={system}
                      onChange={(v) => setSystem(String(v))}
                      options={[
                        { value: 'all', label: '全部' },
                        ...systems.map((s) => ({ value: s, label: systemNames[s] ?? s })),
                      ]}
                    />
                  </Space>
                  <Space wrap size={6}>
                    {onExcludeAllOutliers && outlierSats.length > 0 && (
                      <Button size="small" danger icon={<StopOutlined />} onClick={onExcludeAllOutliers}>
                        一键剔除异常星（{outlierSats.length}）
                      </Button>
                    )}
                    <Button
                      size="small"
                      icon={<CameraOutlined />}
                      onClick={() => void savePaperPng(satBarChartOption, `satellites-${effectiveBarMetric}.png`)}
                    >
                      白底 PNG
                    </Button>
                  </Space>
                </div>
                <Chart
                  label={`各卫星${barMetrics[effectiveBarMetric].label}`}
                  height={300}
                  option={satBarChartOption}
                />
                {results.length > 1 && (
                  <Space wrap style={{ margin: '8px 0' }}>
                    <span className="chart-note">下表显示：</span>
                    <Segmented
                      aria-label="对比产品"
                      value={product}
                      onChange={(v) => setProduct(Number(v))}
                      options={results.map((r, i) => ({ value: i, label: r.name }))}
                    />
                  </Space>
                )}
                <Table
                  size="small"
                  rowKey="sat"
                  dataSource={rows}
                  locale={{ emptyText: `${current.name} 在${systemNames[system] ?? '当前筛选'}下没有可比卫星` }}
                  columns={satelliteColumns}
                  pagination={{ pageSize: 20, hideOnSinglePage: true, showSizeChanger: false }}
                  rowClassName={(s) => (s.outlier ? 'product-outlier' : '')}
                  onRow={(s) => ({
                    onClick: () => {
                      setSat(s.sat);
                      setSeriesMode('single');
                      setTab('series');
                    },
                  })}
                />
              </>
            ),
          },
          {
            key: 'series',
            label: '时间序列',
            children: (
              <>
                <Space wrap style={{ marginBottom: 8 }}>
                  <Segmented
                    aria-label="时序显示方式"
                    value={seriesMode}
                    onChange={setSeriesMode}
                    options={[
                      { value: 'single', label: '单星 · 产品对比' },
                      { value: 'multi', label: '多星 · 按产品分图' },
                    ]}
                  />
                  {seriesMode === 'single' ? (
                    <>
                      <Select
                        aria-label="卫星"
                        showSearch
                        style={{ width: 120 }}
                        value={selectedSat}
                        onChange={setSat}
                        options={allSats.map((s) => ({ value: s, label: s }))}
                      />
                      {onExcludeSat && selectedSat && (
                        <Button size="small" icon={<StopOutlined />} onClick={() => onExcludeSat(selectedSat)}>
                          剔除 {selectedSat}
                        </Button>
                      )}
                    </>
                  ) : (
                    <>
                      <Select
                        aria-label="时序系统"
                        value={seriesGroup}
                        onChange={setSeriesGroup}
                        style={{ width: 170 }}
                        options={[
                          { value: 'all', label: '全部系统' },
                          ...systems.map((s) => ({ value: s, label: systemNames[s] ?? s })),
                          ...[...orbitClassNames, 'unknown']
                            .filter((type) => allSats.some((s) => matchesSatelliteGroup(s, `C:${type}`, classes)))
                            .map((type) => ({
                              value: `C:${type}`,
                              label: `北斗 · ${type === 'unknown' ? '未分类' : type}`,
                            })),
                        ]}
                      />
                      <Select
                        aria-label="多星选择"
                        mode="multiple"
                        maxTagCount="responsive"
                        style={{ minWidth: 260 }}
                        value={multiSats}
                        onChange={setSelectedSats}
                        options={visibleSats.map((s) => ({ value: s, label: s }))}
                      />
                      <Button onClick={() => setSelectedSats(undefined)}>全部卫星</Button>
                    </>
                  )}
                  {!allClockOnly && (
                    <Segmented
                      aria-label="指标"
                      value={effectiveSeriesMetric}
                      onChange={(v) => setMetric(v as SeriesKey)}
                      options={(Object.keys(seriesNames) as SeriesKey[]).map((k) => ({
                        value: k,
                        label: seriesNames[k],
                      }))}
                    />
                  )}
                  <Segmented
                    aria-label="产品绘图精度"
                    value={detail}
                    onChange={setDetail}
                    options={[
                      { value: 'auto', label: '自动抽稀' },
                      { value: 'all', label: '全部历元' },
                    ]}
                  />
                  <Tooltip title="时间均为 UTC。自动抽稀仅用于显示，保留区间首尾、峰谷和断点并在缩放后重新细化；统计与导出始终使用全量历元。">
                    <QuestionCircleOutlined className="product-help-icon" />
                  </Tooltip>
                </Space>
                {seriesMode === 'single' ? (
                  <ProductTimeSeries
                    label="单星时间序列，时间 UTC"
                    results={results}
                    satellites={selectedSat}
                    metric={effectiveSeriesMetric}
                    all={detail === 'all'}
                  />
                ) : (
                  results.map((r, i) => (
                    <section key={i} style={{ marginTop: i > 0 ? 14 : 4 }}>
                      <ProductSeriesChart
                        result={r}
                        satellites={multiSats}
                        metric={effectiveSeriesMetric}
                        all={detail === 'all'}
                      />
                    </section>
                  ))
                )}
              </>
            ),
          },
          {
            key: 'hourly',
            label: '分时 / 分天统计',
            children: (
              <>
                <div className="product-toolbar">
                  <Space wrap>
                    {!allClockOnly && (
                      <Segmented
                        size="small"
                        aria-label="分时指标"
                        value={effectiveHourlyMetric}
                        onChange={(v) => setHourlyMetric(v as HourlyMetric)}
                        options={[
                          { value: 'd3', label: '轨道三维 RMS' },
                          { value: 'clock', label: '钟差标准差' },
                          { value: 'sisre', label: 'SISRE' },
                        ]}
                      />
                    )}
                    <Segmented
                      size="small"
                      aria-label="时间粒度"
                      value={effectiveBucket}
                      onChange={(v) => setHourlyBucket(v as HourlyBucket)}
                      options={[
                        { value: 'hour', label: '按小时' },
                        { value: 'day', label: '按天（多天推荐）' },
                      ]}
                    />
                  </Space>
                  <Button
                    size="small"
                    icon={<CameraOutlined />}
                    onClick={() =>
                      void savePaperPng(hourlyChartOption, `product-${effectiveBucket}-${effectiveHourlyMetric}.png`)
                    }
                  >
                    白底 PNG
                  </Button>
                </div>
                <Chart label="分时精度统计" height={340} option={hourlyChartOption} />
              </>
            ),
          },
          {
            key: 'availability',
            label: '连续性 / 可用性',
            children: (
              <>
                <Space wrap style={{ marginBottom: 8 }}>
                  {!allClockOnly && (
                    <Segmented
                      aria-label="可用性类型"
                      value={availabilityKind}
                      onChange={setAvailabilityKind}
                      options={[
                        { value: 'orbit', label: '轨道' },
                        { value: 'clock', label: '钟差' },
                      ]}
                    />
                  )}
                  <Segmented
                    aria-label="可用性窗口"
                    value={availabilityScope}
                    onChange={setAvailabilityScope}
                    options={[
                      { value: 'product', label: '产品时段可用率' },
                      { value: 'reference', label: '参考时段覆盖率' },
                    ]}
                  />
                  <Select
                    aria-label="可用性系统"
                    value={system}
                    onChange={setSystem}
                    style={{ width: 140 }}
                    options={[
                      { value: 'all', label: '全部系统' },
                      ...systems.map((s) => ({ value: s, label: systemNames[s] ?? s })),
                    ]}
                  />
                  <Tooltip title="绿色为有效样本，红色为文件时段内缺失，灰色为文件时段外（未评估）。样本延续到下一采样边界，不插值。">
                    <QuestionCircleOutlined className="product-help-icon" />
                  </Tooltip>
                </Space>
                {results.map((r, i) => {
                  const wantKind = allClockOnly ? 'clock' : availabilityKind;
                  const coverage = r.availability?.find((a) => a.kind === wantKind);
                  if (!coverage) return <p key={i}>{r.name}：暂无该类型连续性数据。</p>;
                  const availRows = coverage.satellites.filter((s) => system === 'all' || s.sat[0] === system);
                  const win = availabilityWindow(coverage, availabilityScope);
                  return (
                    <section key={i}>
                      <h3>
                        {r.name} · {wantKind === 'orbit' ? '轨道' : '钟差'}可用性
                      </h3>
                      <p className="chart-note">
                        采样间隔 {coverage.stepSeconds} s · 窗口应有 {win.expected} 样本 · UTC{' '}
                        {new Date(win.start).toISOString().replace('T', ' ').slice(0, 19)} 至{' '}
                        {new Date(win.end).toISOString().replace('T', ' ').slice(0, 19)}
                      </p>
                      <Chart
                        label={`${r.name} 产品连续性`}
                        height={Math.max(280, availRows.length * 23 + 110)}
                        key={`${availabilityScope}-${wantKind}`}
                        option={availabilityOption(coverage, system, availabilityScope)}
                      />
                    </section>
                  );
                })}
              </>
            ),
          },
          {
            key: 'coverage',
            label: '覆盖情况',
            children: (
              <ul className="product-coverage">
                {results.map((r) => (
                  <li key={r.name}>
                    <strong>{r.name}</strong>：共同卫星 {r.satellites.length} 颗，时间系统 {r.timeSystem || '未标注'}
                    ，参考采样间隔 {r.stepSeconds || '—'} s。
                    {r.testOnly.length > 0 && <div>只在对比产品中：{r.testOnly.join(' ')}</div>}
                    {r.referenceOnly.length > 0 && <div>参考中有、对比产品缺少：{r.referenceOnly.join(' ')}</div>}
                    {r.testOnly.length === 0 && r.referenceOnly.length === 0 && <div>两份产品的卫星完全一致。</div>}
                  </li>
                ))}
              </ul>
            ),
          },
        ]}
      />
    </>
  );
});
