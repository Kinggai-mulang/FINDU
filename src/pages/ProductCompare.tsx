import { memo, useMemo, useState } from 'react';
import { Alert, Button, Segmented, Select, Space, Table, Tabs, Tag, Tooltip } from 'antd';
import type { ProductComparison, ProductSatellite } from '../../contracts';
import { Chart } from '../components/Charts';
import { ProductSeriesChart } from '../components/ProductSeriesChart';
import { ProductTimeSeries } from '../components/ProductTimeSeries';
import { matchesSatelliteGroup, orbitClassNames } from '../services/satellite-select';
import { fileColors } from '../components/chart-data';
import {
  hourlyOption,
  availabilityOption,
  availabilityWindow,
  barMetrics,
  satelliteBarOption,
  type BarMetric,
  seriesNames,
  type SeriesKey,
} from '../components/product-charts';
import { cm, systemNames } from '../services/product-compare';
import '../product-compare.css';

export const ProductResults = memo(function ProductResults({ results }: { results: ProductComparison[] }) {
  const [tab, setTab] = useState('overview');
  const [product, setProduct] = useState(0);
  const [system, setSystem] = useState('all');
  const [sat, setSat] = useState<string | undefined>();
  const [seriesMode, setSeriesMode] = useState('single');
  const [detail, setDetail] = useState('auto');
  const [seriesGroup, setSeriesGroup] = useState('all');
  const [selectedSats, setSelectedSats] = useState<string[] | undefined>();
  const [metric, setMetric] = useState<SeriesKey>('r');
  const [barMetric, setBarMetric] = useState<BarMetric>('d3');
  const [allHints, setAllHints] = useState(false);
  const [availabilityKind, setAvailabilityKind] = useState('orbit');
  const [availabilityScope, setAvailabilityScope] = useState('product');
  const current = results[Math.min(product, results.length - 1)];
  const allSats = useMemo(() => [...new Set(results.flatMap((r) => r.satellites.map((s) => s.sat)))].sort(), [results]);
  const selectedSat =
    sat && allSats.includes(sat) ? sat : (current.satellites.find((s) => s.outlier)?.sat ?? allSats[0]);
  const systems = [...new Set(results.flatMap((r) => r.satellites.map((s) => s.system)))];
  const classes = Object.assign({}, ...results.map((r) => r.orbitClasses));
  const visibleSats = allSats.filter((s) => matchesSatelliteGroup(s, seriesGroup, classes));
  const multiSats = visibleSats.filter((s) => selectedSats === undefined || selectedSats.includes(s));
  const hints = results.flatMap((r) => r.hints.map((h) => (results.length > 1 ? `${r.name}：${h}` : h)));
  const overview = results.flatMap((r, i) =>
    r.systems.map((s) => ({
      key: `${i}-${s.system}`,
      product: r.name,
      color: fileColors[i % fileColors.length],
      ...s,
    })),
  );
  const rows = current.satellites.filter((s) => system === 'all' || s.system === system);
  const satelliteColumns = [
    {
      title: '卫星',
      dataIndex: 'sat',
      width: 70,
      sorter: (a: ProductSatellite, b: ProductSatellite) => (a.sat < b.sat ? -1 : 1),
    },
    {
      title: '三维 RMS / cm',
      width: 120,
      defaultSortOrder: 'descend' as const,
      sorter: (a: ProductSatellite, b: ProductSatellite) => a.d3.rms - b.d3.rms,
      render: (_: unknown, s: ProductSatellite) => (
        <span style={{ color: s.outlier ? '#f27d90' : undefined }}>{cm(s.d3.rms, 2)}</span>
      ),
    },
    {
      title: '径向 / cm',
      width: 90,
      sorter: (a: ProductSatellite, b: ProductSatellite) => a.r.rms - b.r.rms,
      render: (_: unknown, s: ProductSatellite) => cm(s.r.rms, 2),
    },
    {
      title: '切向 / cm',
      width: 90,
      sorter: (a: ProductSatellite, b: ProductSatellite) => a.a.rms - b.a.rms,
      render: (_: unknown, s: ProductSatellite) => cm(s.a.rms, 2),
    },
    {
      title: '法向 / cm',
      width: 90,
      sorter: (a: ProductSatellite, b: ProductSatellite) => a.c.rms - b.c.rms,
      render: (_: unknown, s: ProductSatellite) => cm(s.c.rms, 2),
    },
    { title: '最大 / cm', width: 90, render: (_: unknown, s: ProductSatellite) => cm(s.d3.max, 1) },
    {
      title: '钟差标准差 / cm',
      width: 130,
      sorter: (a: ProductSatellite, b: ProductSatellite) => (a.clock.std || 0) - (b.clock.std || 0),
      render: (_: unknown, s: ProductSatellite) => (s.clock.n ? cm(s.clock.std, 2) : '—'),
    },
    {
      title: '钟差阶跃',
      dataIndex: 'clockJumps',
      width: 90,
      render: (n: number) => (n ? <Tag color="orange">{n}</Tag> : '0'),
    },
    { title: 'SISRE / cm', width: 100, render: (_: unknown, s: ProductSatellite) => cm(s.sisre, 2) },
    {
      title: '参考匹配率',
      width: 100,
      render: (_: unknown, s: ProductSatellite) => `${(s.coverage * 100).toFixed(0)}%`,
    },
  ];
  return (
    <>
      <Space wrap style={{ marginBottom: 12 }} data-testid="orbit-treatments">
        {results.map((r, i) => (
          <Tooltip key={`${i}-${r.name}`} title={r.orbitDecision?.reason}>
            <Tag color={r.apc ? 'orange' : 'default'}>
              {r.name} · {r.apc ? '已去径向常量' : '保持原值'}
            </Tag>
          </Tooltip>
        ))}
      </Space>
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
              <Table
                size="small"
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
                  { title: '系统', dataIndex: 'system', width: 80, render: (v: string) => systemNames[v] ?? v },
                  { title: '卫星数', dataIndex: 'sats', width: 80 },
                  { title: '三维 / cm', width: 90, render: (_: unknown, r) => cm(r.d3Median, 1) },
                  { title: '径向 / cm', width: 90, render: (_: unknown, r) => cm(r.rMedian, 1) },
                  { title: '切向 / cm', width: 90, render: (_: unknown, r) => cm(r.aMedian, 1) },
                  { title: '法向 / cm', width: 90, render: (_: unknown, r) => cm(r.cMedian, 1) },
                  { title: '全体 RMS / cm', width: 110, render: (_: unknown, r) => cm(r.d3Rms, 1) },
                  { title: '钟差标准差 / cm', width: 120, render: (_: unknown, r) => cm(r.clockStdMedian, 1) },
                  { title: 'SISRE / cm', width: 100, render: (_: unknown, r) => cm(r.sisreMedian, 1) },
                  { title: '参考匹配率', width: 100, render: (_: unknown, r) => `${(r.coverage * 100).toFixed(0)}%` },
                ]}
                footer={() => (
                  <span className="chart-note">
                    三维、径向、切向、法向和钟差为每颗卫星 RMS（钟差为标准差）的系统内中位数；全体 RMS
                    为所有卫星历元合并。标准差使用样本标准差（n−1）。钟差已逐历元扣除同系统的公共偏移，SISRE
                    另外扣除了各星的固定偏差。
                    参考匹配率以产品已有轨道历元为分母，不代表整段连续供给；各产品分别与参考匹配，并非多组共同样本。
                  </span>
                )}
              />
            ),
          },
          {
            key: 'satellites',
            label: '各卫星',
            children: (
              <>
                <Space wrap style={{ marginBottom: 8 }}>
                  <Segmented
                    aria-label="直方图指标"
                    value={barMetric}
                    onChange={(v) => setBarMetric(v as BarMetric)}
                    options={(Object.keys(barMetrics) as BarMetric[]).map((k) => ({
                      value: k,
                      label: barMetrics[k].label,
                    }))}
                  />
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
                <Chart
                  label={`各卫星${barMetrics[barMetric].label}`}
                  height={300}
                  option={satelliteBarOption(
                    results.map((r) => ({
                      ...r,
                      satellites: r.satellites.filter((x) => system === 'all' || x.system === system),
                    })),
                    barMetric,
                  )}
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
                    <Select
                      aria-label="卫星"
                      showSearch
                      style={{ width: 120 }}
                      value={selectedSat}
                      onChange={setSat}
                      options={allSats.map((s) => ({ value: s, label: s }))}
                    />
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
                  <Segmented
                    aria-label="指标"
                    value={metric}
                    onChange={(v) => setMetric(v as SeriesKey)}
                    options={(Object.keys(seriesNames) as SeriesKey[]).map((k) => ({
                      value: k,
                      label: seriesNames[k],
                    }))}
                  />
                  <span className="chart-note">时间均为 UTC；点击“各卫星”表格中的一行可直接跳到单星对比</span>
                  <Segmented
                    aria-label="产品绘图精度"
                    value={detail}
                    onChange={setDetail}
                    options={[
                      { value: 'auto', label: '自动抽稀' },
                      { value: 'all', label: '全部历元' },
                    ]}
                  />
                </Space>
                <p className="chart-note">
                  抽稀仅用于显示，保留区间首尾、峰谷和断点；缩放后重新细化。统计与导出使用全部数据。全部历元模式在大数据窗口下需要更多时间和内存。
                </p>
                {seriesMode === 'single' ? (
                  <ProductTimeSeries
                    label="单星时间序列，时间 UTC"
                    results={results}
                    satellites={selectedSat}
                    metric={metric}
                    all={detail === 'all'}
                  />
                ) : (
                  results.map((r, i) => (
                    <section key={i}>
                      <h3>
                        {r.name} · {seriesNames[metric]}
                      </h3>
                      <ProductSeriesChart result={r} satellites={multiSats} metric={metric} all={detail === 'all'} />
                    </section>
                  ))
                )}
              </>
            ),
          },
          {
            key: 'hourly',
            label: '分时统计',
            children: <Chart label="分时轨道 RMS" height={320} option={hourlyOption(results)} />,
          },
          {
            key: 'availability',
            label: '连续性 / 可用性',
            children: (
              <>
                <Space wrap>
                  <Segmented
                    aria-label="可用性类型"
                    value={availabilityKind}
                    onChange={setAvailabilityKind}
                    options={[
                      { value: 'orbit', label: '轨道' },
                      { value: 'clock', label: '钟差' },
                    ]}
                  />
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
                </Space>
                <p className="chart-note">
                  绿色为有效样本，红色为文件时段内缺失，灰色为文件时段外（未评估），不能据此认定录制故障。
                  默认统计各产品文件与参考重叠时段；参考时段模式的百分比表示对参考窗口的覆盖率。
                  文件时段按整组产品确定，不按单星首尾裁剪；内部全星缺口和整星缺失仍保留。此图不代表实时消息时效或定位可用性。
                </p>
                {results.map((r, i) => {
                  const coverage = r.availability?.find((a) => a.kind === availabilityKind);
                  if (!coverage) return <p key={i}>{r.name}：请重新对比以生成连续性数据。</p>;
                  const rows = coverage.satellites.filter((s) => system === 'all' || s.sat[0] === system);
                  const window = availabilityWindow(coverage, availabilityScope);
                  return (
                    <section key={i}>
                      <h3>
                        {r.name} · {availabilityKind === 'orbit' ? '轨道' : '钟差'}可用性
                      </h3>
                      <p className="chart-note">
                        采样间隔 {coverage.stepSeconds} s（轨道优先用 SP3
                        头声明，否则按主采样间隔推断，无样本时使用参考间隔）；当前窗口每星应有 {window.expected}{' '}
                        个样本。UTC {new Date(window.start).toISOString().replace('T', ' ').slice(0, 19)} 至{' '}
                        {new Date(window.end).toISOString().replace('T', ' ').slice(0, 19)}
                        （右端不含）。样本延续到下一采样边界，不插值。
                      </p>
                      <Chart
                        label={`${r.name} 产品连续性`}
                        height={Math.max(280, rows.length * 23 + 110)}
                        key={availabilityScope}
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
