import { describe, expect, it } from 'vitest';
import type { ProductComparison, ProductSatellite } from '../contracts';
import {
  availabilityOption,
  hourlyOption,
  satelliteBarOption,
  seriesOption,
  systemOverviewBarOption,
} from '../src/components/product-charts';
import { assignStreamFiles, convertLevel, validStartTime } from '../src/components/StreamConverter';
import {
  buildOverviewRows,
  cm,
  comparisonCsv,
  comparisonReportMarkdown,
  overviewLatex,
  overviewMarkdown,
} from '../src/services/product-compare';
import { color } from 'echarts/core';
import { satelliteColor } from '../src/components/chart-theme';
import { drawProductTrace } from '../src/components/product-series-data';

const moments = (rms: number, mean = 0) => ({ mean, rms, std: rms, max: rms * 2, n: 3 });
const sat = (id: string, d3: number, extra: Partial<ProductSatellite> = {}): ProductSatellite => ({
  sat: id,
  system: id[0],
  r: moments(d3 / 3),
  a: moments(d3 / 2),
  c: moments(d3 / 3),
  d3: moments(d3),
  clock: moments(0.02),
  clockJumps: 0,
  sisre: 0.03,
  coverage: 1,
  outlier: false,
  rSeries: [0.01, null, 0.03],
  aSeries: [0, 0, 0],
  cSeries: [0, 0, 0],
  clockSeries: [0.1, 0.2, null],
  ...extra,
});
const result = (name: string, satellites: ProductSatellite[]): ProductComparison => ({
  name,
  timeSystem: 'GPS',
  epochs: [1_000, 301_000, 601_000],
  stepSeconds: 300,
  systems: [],
  satellites,
  apc: false,
  candidates: satellites.map((s) => s.sat),
  excluded: [],
  orbitClasses: {},
  hourly: [
    { system: 'G', time: 0, d3Rms: 0.03 },
    { system: 'C', time: 0, d3Rms: 0.05 },
  ],
  hints: [],
  testOnly: [],
  referenceOnly: [],
});

describe('product numbers', () => {
  it('formats distances in centimetres and tolerates missing numbers', () => {
    expect(cm(0.0331)).toBe('3.3');
    expect(cm(0.0331, 2)).toBe('3.31');
    expect(cm(null)).toBe('—');
    expect(cm(Number.NaN)).toBe('—');
  });
});

describe('comparison export and charts', () => {
  const results = [result('WHU 实时', [sat('G01', 0.03), sat('C07', 0.16, { outlier: true, clockJumps: 2 })])];
  it('writes one CSV row per satellite with the outlier flag', () => {
    const lines = comparisonCsv(results).trim().split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('三维RMS cm');
    expect(lines[1].split(',')[1]).toBe('G01');
    expect(lines[2]).toContain('16.00');
    expect(lines[2].split(',').at(-4)).toBe('是');
  });
  it('exports the applied orbit treatment and original radial offset', () => {
    const r = result('HAS', [sat('G01', 0.03)]);
    r.apc = true;
    r.orbitDecision = { mode: 'auto', applied: true, reason: '推断参考点差异', radialOffsets: { G01: -1.3 } };
    const lines = comparisonCsv([r]).trim().split('\r\n');
    expect(lines[0]).toContain('判别依据');
    expect(lines[1]).toContain('去径向常量');
    expect(lines[1]).toContain('推断参考点差异');
    expect(lines[1].endsWith('-130.0000')).toBe(true);
  });
  it('builds a coloured, sorted satellite bar chart and marks outliers', () => {
    const option = satelliteBarOption(results, 'd3') as {
      xAxis: { data: string[] };
      series: { data: { value: number; itemStyle: { borderWidth: number } }[] }[];
    };
    expect(option.xAxis.data).toEqual(['C07', 'G01']);
    expect(option.series[0].data.map((d) => d.value)).toEqual([16, 3]);
    expect(option.series[0].data[0].itemStyle.borderWidth).toBe(2);
  });
  it('switches the bar metric: radial, along, cross, clock, SISRE and the signed radial mean', () => {
    const value = (metric: Parameters<typeof satelliteBarOption>[1]) =>
      (satelliteBarOption(results, metric) as { series: { data: { value: number | null }[] }[] }).series[0].data.map(
        (d) => d.value,
      );
    expect(value('r')).toEqual([5.333, 1]);
    expect(value('a')).toEqual([8, 1.5]);
    expect(value('c')).toEqual([5.333, 1]);
    expect(value('sisre')).toEqual([3, 3]);
    expect(value('rMean')).toEqual([0, 0]);
    // fewer than 11 clock epochs: the clock bar is left empty instead of drawing a meaningless value
    expect(value('clock')).toEqual([null, null]);
    const long = result('long', [sat('G01', 0.03, { clock: { ...moments(0.02), n: 40, std: 0.018 } })]);
    expect(
      (satelliteBarOption([long], 'clock') as { series: { data: { value: number }[] }[] }).series[0].data[0].value,
    ).toBe(1.8);
  });
  it('groups several products side by side, one colour each, and fills missing satellites with gaps', () => {
    const two = [...results, result('CHC 实时', [sat('G01', 0.05)])];
    const option = satelliteBarOption(two, 'a') as {
      series: { name: string; data: { value: number | null; itemStyle: { color: string } }[] }[];
    };
    expect(option.series.map((s) => s.name)).toEqual(['WHU 实时', 'CHC 实时']);
    expect(option.series[1].data.map((d) => d.value)).toEqual([null, 2.5]);
    expect(option.series[0].data[0].itemStyle.color).not.toBe(option.series[1].data[1].itemStyle.color);
  });
  it('keeps gaps in the series and puts every product on the same axis', () => {
    const two = [...results, result('CHC 实时', [sat('G01', 0.05)])];
    const option = seriesOption(two, 'G01', 'r') as { series: { name: string; data: (number | null)[][] }[] };
    expect(option.series.map((s) => s.name)).toEqual(['WHU 实时', 'CHC 实时']);
    expect(option.series[0].data).toEqual([
      [1_000, 1],
      [301_000, null],
      [601_000, 3],
    ]);
    expect((seriesOption(two, 'E99', 'r') as { series: unknown[] }).series).toEqual([]);
  });
  it('draws one hourly line per constellation', () => {
    const option = hourlyOption(results) as { series: { name: string }[] };
    expect(option.series.map((s) => s.name).sort()).toEqual(['GPS', '北斗']);
  });
  it('uses the same PRN colour in different product panels and preserves whole-product outages', () => {
    const a = result('A', [sat('G01', 0.03), sat('G02', 0.04)]);
    const b = result('B', [sat('G02', 0.03)]);
    a.epochs = [1_000, 301_000, 1_201_000];
    type Lines = { series: { name: string; itemStyle: { color: string }; data: (number | null)[][] }[] };
    const first = seriesOption([a], ['G01', 'G02'], 'r') as Lines;
    const second = seriesOption([b], ['G01', 'G02'], 'r') as Lines;
    expect(first.series.map((s) => s.name)).toEqual(['G01', 'G02']);
    expect(second.series.map((s) => s.name)).toEqual(['G02']);
    expect(first.series[1].itemStyle.color).toBe(second.series[0].itemStyle.color);
    expect(first.series[0].itemStyle.color).not.toBe(first.series[1].itemStyle.color);
    expect(first.series[0].data).toEqual([
      [1000, 1],
      [301000, null],
      [601000, null],
      [1201000, 3],
    ]);
  });
  it('draws missing intervals including a satellite with no samples, without joining valid spans', () => {
    const option = availabilityOption(
      {
        kind: 'orbit',
        start: 0,
        end: 900000,
        stepSeconds: 300,
        expected: 3,
        satellites: [
          {
            sat: 'G01',
            available: 2,
            spans: [
              [0, 300000],
              [600000, 900000],
            ],
          },
          { sat: 'G02', available: 0, spans: [] },
          { sat: 'C01', available: 0, spans: [] },
        ],
      },
      'G',
    ) as {
      yAxis: { data: string[] };
      series: { data: (number | null)[][] }[];
    };
    expect(option.yAxis.data).toEqual(['G01  66.7%', 'G02  0.0%']);
    expect(option.series[1].data).toEqual([
      [300000, 0],
      [600000, 0],
      [600000, null],
    ]);
    expect(option.series[2].data).toEqual([]);
    expect(option.series[3].data).toEqual([
      [0, 1],
      [900000, 1],
      [900000, null],
    ]);
  });
  it('does not invent outages when reference and product cadences differ', () => {
    const r = result('A', [sat('G01', 0.03)]);
    r.epochs = [1000, 601000, 1201000];
    r.availability = [{ kind: 'orbit', stepSeconds: 200, start: 1000, end: 1401000, expected: 7, satellites: [] }];
    const option = seriesOption([r], 'G01', 'r') as { series: { data: unknown[] }[] };
    expect(option.series[0].data).toHaveLength(3);
  });
});

describe('stream conversion input', () => {
  it('accepts an empty or complete UTC start time only', () => {
    expect(validStartTime('')).toBe(true);
    expect(validStartTime('  ')).toBe(true);
    expect(validStartTime('2026-10-18 09:58:00')).toBe(true);
    expect(validStartTime(' 2026-10-18 09:58:00 ')).toBe(true);
    expect(validStartTime('2026-10-18')).toBe(false);
    expect(validStartTime('18.10.2026 09:58:00')).toBe(false);
  });
});

describe('recorded files dropped on the converter', () => {
  const names = [
    'D:\\rec\\PROD_SSRC00WHU0_20260919T1734-20260920T0517.rtcm3',
    'D:\\rec\\BIAS_OSBC00WHU1_20260919T1734-20260920T0517.rtcm3',
    'D:\\rec\\BRDC_20260919-20_IGS.rnx',
  ];
  it('sorts a set of recordings into the inputs by name', () => {
    expect(assignStreamFiles(names, true)).toEqual({ ssr: names[0], osb: names[1], navi: names[2], unknown: [] });
  });
  it('knows that a stream called BIAS_EPH2IGS carries ephemerides', () => {
    const eph = 'D:/rec/BIAS_EPH2IGS_20261018T0958-20261019T1232.rtcm3';
    expect(assignStreamFiles([eph, 'D:/rec/PROD_SSRC00CHC1_20261018T0958-20261019T1232.rtcm3'], true)).toEqual({
      navi: eph,
      ssr: 'D:/rec/PROD_SSRC00CHC1_20261018T0958-20261019T1232.rtcm3',
      unknown: [],
    });
  });
  it('leaves the bias stream out of an orbit conversion and reports what it cannot place', () => {
    const found = assignStreamFiles([names[0], names[1], 'D:/rec/notes.txt', 'x/y.15n'], false);
    expect(found.ssr).toBe(names[0]);
    expect(found.osb).toBeUndefined();
    expect(found.navi).toBe('x/y.15n');
    expect(found.unknown).toEqual([names[1], 'D:/rec/notes.txt']);
  });
  it('keeps the first of several files for one input', () => {
    expect(assignStreamFiles(['a/PROD_1.rtcm3', 'a/PROD_2.rtcm3'], true).ssr).toBe('a/PROD_1.rtcm3');
  });
});

describe('HAS and B2b recordings', () => {
  it('sorts a HAS recording with its ephemerides and a B2b log with the receiver log beside it', () => {
    expect(assignStreamFiles(['D:/d/HAS.has', 'D:/d/COMMON_ROVE.rtcm3'], false)).toEqual({
      ssr: 'D:/d/HAS.has',
      navi: 'D:/d/COMMON_ROVE.rtcm3',
      unknown: [],
    });
    const b2b = assignStreamFiles(
      ['D:/d/ROVE_HX10_20261012T1321-20261013T0212.oem', 'D:/d/PROD_WHU-HX10_20261012T1321-20261013T0212.oem'],
      true,
    );
    expect(b2b.ssr).toContain('PROD_WHU-HX10');
    expect(b2b.navi).toContain('ROVE_HX10');
    expect(b2b.unknown).toEqual([]);
  });
  it('asks for the capability level each conversion needs', () => {
    expect(convertLevel('orbit', 'ssr')).toBe(1);
    expect(convertLevel('bias', 'ssr')).toBe(2);
    expect(convertLevel('orbit', 'has')).toBe(3);
    expect(convertLevel('bias', 'b2b')).toBe(3);
  });
});

describe('product chart colours', () => {
  it('uses colours the canvas chart parser can handle during hover and blur', () => {
    for (const system of ['G', 'R', 'E', 'C', 'J'])
      for (let n = 1; n <= 63; n++) {
        expect(color.parse(satelliteColor(`${system}${String(n).padStart(2, '0')}`))).toHaveLength(4);
      }
  });
  it('colours the legend entry of each product like its bars', () => {
    const results = [result('A', [sat('G01', 0.03)]), result('B', [sat('G01', 0.04)])];
    const option = satelliteBarOption(results, 'd3') as {
      series: { itemStyle: { color: string }; data: { itemStyle: { color: string } }[] }[];
    };
    for (const s of option.series) expect(s.itemStyle.color).toBe(s.data[0].itemStyle.color);
    expect(option.series[0].itemStyle.color).not.toBe(option.series[1].itemStyle.color);
  });
});

describe('long product drawings', () => {
  it('preserves month-scale spikes, null boundaries and time gaps, and draws full detail on zoom', () => {
    const times = Array.from({ length: 86400 }, (_, i) => i * 30000 + (i >= 50000 ? 90000 : 0));
    const values: (number | null)[] = times.map((_, i) => Math.sin(i / 100));
    values[12345] = 99;
    values[12346] = -88;
    for (let i = 20000; i < 20010; i++) values[i] = null;
    const trace = { id: 'G01', times, values, step: 30000 };
    const auto = drawProductTrace(trace, false);
    expect(auto.data.length / 2).toBeLessThan(6000);
    const points = Array.from({ length: auto.data.length / 2 }, (_, i) => [auto.data[i * 2], auto.data[i * 2 + 1]]);
    expect(points).toContainEqual([times[12345], 9900]);
    expect(points).toContainEqual([times[12346], -8800]);
    expect(points).toContainEqual([times[20000], NaN]);
    expect(points).toContainEqual([times[19999], values[19999]! * 100]);
    expect(points).toContainEqual([times[20010], values[20010]! * 100]);
    expect(points).toContainEqual([times[49999] + 30000, NaN]);
    const full = drawProductTrace(trace, true);
    expect(full.data.length / 2).toBe(times.length + 1);
    const zoom = drawProductTrace(trace, false, [times[12340], times[12350]]);
    expect(zoom.rawCount).toBe(13);
    expect(zoom.data.length / 2).toBe(13);
    expect(values[12345]).toBe(99);
    expect(values[20000]).toBeNull();
  });
  it('separates outside-file coverage from actual missing epochs', () => {
    const coverage = {
      kind: 'orbit' as const,
      start: 0,
      end: 120000,
      stepSeconds: 30,
      expected: 4,
      fileStart: 30000,
      fileEnd: 90000,
      satellites: [{ sat: 'G01', available: 1, spans: [[30000, 60000] as [number, number]] }],
    };
    const option = availabilityOption(coverage, 'all') as {
      xAxis: { min: number; max: number };
      yAxis: { data: string[] };
      series: { name: string; data: unknown[] }[];
    };
    expect(option.xAxis.min).toBe(30000);
    expect(option.xAxis.max).toBe(90000);
    expect(option.yAxis.data).toEqual(['G01  50.0%']);
    expect(option.series[1].data).toEqual([
      [60000, 0],
      [90000, 0],
      [90000, null],
    ]);
    expect(option.series[2].data).toEqual([]);
    const reference = availabilityOption(coverage, 'all', 'reference') as typeof option;
    expect(reference.yAxis.data).toEqual(['G01  25.0%']);
    expect(reference.series[2].data).toEqual([
      [0, 0],
      [30000, 0],
      [30000, null],
      [90000, 0],
      [120000, 0],
      [120000, null],
    ]);
  });
  it('splits BDS into GEO/IGSO/MEO in overview rows, exports Markdown/LaTeX, and supports hourly/daily clock & SISRE', () => {
    const bdsRes: ProductComparison = {
      ...result('WHU', [sat('C01', 0.25), sat('C06', 0.08), sat('C19', 0.03), sat('G01', 0.02)]),
      orbitClasses: { C01: 'GEO', C06: 'IGSO', C19: 'MEO', G01: 'MEO' },
      systems: [
        {
          system: 'G',
          sats: 1,
          orbitEpochs: 3,
          d3Median: 0.02,
          rMedian: 0.01,
          aMedian: 0.01,
          cMedian: 0.01,
          d3Rms: 0.02,
          rMean: 0,
          clockStdMedian: 0.02,
          sisreMedian: 0.03,
          coverage: 1,
        },
        {
          system: 'C',
          sats: 3,
          orbitEpochs: 9,
          d3Median: 0.08,
          rMedian: 0.02,
          aMedian: 0.04,
          cMedian: 0.02,
          d3Rms: 0.15,
          rMean: 0,
          clockStdMedian: 0.02,
          sisreMedian: 0.03,
          coverage: 1,
        },
      ],
      hourly: [
        { system: 'G', time: 0, d3Rms: 0.02, clockStd: 0.015, sisre: 0.025 },
        { system: 'G', time: 3_600_000, d3Rms: 0.04, clockStd: 0.025, sisre: 0.035 },
      ],
    };
    const split = buildOverviewRows([bdsRes], true);
    expect(split.map((r) => r.system)).toEqual(['G', 'C:GEO', 'C:IGSO', 'C:MEO']);
    expect(cm(split[1].d3Median, 1)).toBe('25.0');
    expect(cm(split[3].d3Median, 1)).toBe('3.0');
    expect(overviewMarkdown([bdsRes], true)).toContain('北斗 GEO');
    expect(overviewLatex([bdsRes], true)).toContain('\\begin{tabular}');
    expect(comparisonReportMarkdown([bdsRes], [], true)).toContain('# FINDU 产品对比质检报告');

    const bar = systemOverviewBarOption([bdsRes], 'd3', true) as { xAxis: { data: string[] } };
    expect(bar.xAxis.data).toEqual(['GPS', '北斗 GEO', '北斗 IGSO', '北斗 MEO']);

    const dailyClock = hourlyOption([bdsRes], 'clock', 'day') as { series: { data: [number, number][] }[] };
    expect(dailyClock.series[0].data).toHaveLength(1);
    expect(dailyClock.series[0].data[0][1]).toBeCloseTo(2.062, 2);
  });
});
