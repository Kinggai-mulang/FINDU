import type { BiasComparison, ProductComparison, ProductSatellite } from '../../contracts';
import { fileColors } from '../components/chart-data';

export const systemNames: Record<string, string> = {
  G: 'GPS',
  R: 'GLONASS',
  E: 'Galileo',
  C: '北斗',
  'C:GEO': '北斗 GEO',
  'C:IGSO': '北斗 IGSO',
  'C:MEO': '北斗 MEO',
  J: 'QZSS',
};
export const systemKeys: Record<string, string> = {
  G: 'GPS',
  R: 'GLO',
  E: 'GAL',
  C: 'BDS',
  'C:GEO': 'BDS',
  'C:IGSO': 'BDS',
  'C:MEO': 'BDS',
  J: 'QZSS',
};

export const cm = (metres: number | null | undefined, digits = 1) =>
  metres === null || metres === undefined || !Number.isFinite(metres) ? '—' : (metres * 100).toFixed(digits);

const csvText = (text: string) => `"${text.replaceAll('"', '""')}"`;

function medianVal(values: number[]): number {
  if (!values.length) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface OverviewRow {
  key: string;
  product: string;
  productIndex: number;
  color: string;
  system: string;
  sats: number;
  orbitEpochs: number;
  d3Median: number;
  rMedian: number;
  aMedian: number;
  cMedian: number;
  d3Rms: number;
  rMean: number;
  clockStdMedian: number | null;
  sisreMedian: number | null;
  coverage: number;
  clockOnly: boolean;
}

function summarizeGroup(
  sats: ProductSatellite[],
  product: string,
  productIndex: number,
  system: string,
  clockOnly: boolean,
): OverviewRow {
  const allSq = sats.reduce((acc, s) => acc + s.d3.rms * s.d3.rms * s.d3.n, 0);
  const n = sats.reduce((acc, s) => acc + s.d3.n, 0);
  const clks = sats.filter((s) => s.clock.n > (clockOnly ? 1 : 10)).map((s) => s.clock.std);
  const sisres = sats.map((s) => s.sisre).filter((v): v is number => v !== null);
  return {
    key: `${productIndex}-${system}`,
    product,
    productIndex,
    color: fileColors[productIndex % fileColors.length],
    system,
    sats: sats.length,
    orbitEpochs: n,
    d3Median: clockOnly ? Number.NaN : medianVal(sats.map((s) => s.d3.rms)),
    rMedian: clockOnly ? Number.NaN : medianVal(sats.map((s) => s.r.rms)),
    aMedian: clockOnly ? Number.NaN : medianVal(sats.map((s) => s.a.rms)),
    cMedian: clockOnly ? Number.NaN : medianVal(sats.map((s) => s.c.rms)),
    d3Rms: clockOnly ? Number.NaN : Math.sqrt(allSq / Math.max(1, n)),
    rMean: clockOnly ? 0 : sats.reduce((acc, s) => acc + s.r.mean, 0) / Math.max(1, sats.length),
    clockStdMedian: clks.length ? medianVal(clks) : null,
    sisreMedian: sisres.length ? medianVal(sisres) : null,
    coverage: sats.reduce((acc, s) => acc + s.coverage, 0) / Math.max(1, sats.length),
    clockOnly,
  };
}

/** Build system overview rows, optionally splitting BeiDou (`C`) into `C:GEO`, `C:IGSO`, and `C:MEO`. */
export function buildOverviewRows(results: ProductComparison[], splitBdsOrbit = false): OverviewRow[] {
  const rows: OverviewRow[] = [];
  results.forEach((r, i) => {
    for (const s of r.systems) {
      if (splitBdsOrbit && s.system === 'C' && !r.clockOnly) {
        const bdsSats = r.satellites.filter((sat) => sat.system === 'C');
        const splitRows: OverviewRow[] = [];
        for (const cls of ['GEO', 'IGSO', 'MEO'] as const) {
          const members = bdsSats.filter((sat) => r.orbitClasses[sat.sat] === cls);
          if (members.length) {
            splitRows.push(summarizeGroup(members, r.name, i, `C:${cls}`, !!r.clockOnly));
          }
        }
        if (splitRows.length > 0) {
          rows.push(...splitRows);
          continue;
        }
      }
      rows.push({
        key: `${i}-${s.system}`,
        product: r.name,
        productIndex: i,
        color: fileColors[i % fileColors.length],
        ...s,
        d3Median: r.clockOnly ? Number.NaN : s.d3Median,
        rMedian: r.clockOnly ? Number.NaN : s.rMedian,
        aMedian: r.clockOnly ? Number.NaN : s.aMedian,
        cMedian: r.clockOnly ? Number.NaN : s.cMedian,
        d3Rms: r.clockOnly ? Number.NaN : s.d3Rms,
        clockOnly: !!r.clockOnly,
      });
    }
  });
  return rows;
}

/** Headline summary metrics per compared product for KPI cards. */
export function productHeadlines(results: ProductComparison[]) {
  return results.map((r, i) => {
    const d3s = r.clockOnly ? [] : r.satellites.map((s) => s.d3.rms);
    const clks = r.satellites.filter((s) => s.clock.n > (r.clockOnly ? 1 : 10)).map((s) => s.clock.std);
    const sisres = r.satellites.map((s) => s.sisre).filter((v): v is number => v !== null);
    const coverage =
      r.satellites.length > 0 ? r.satellites.reduce((acc, s) => acc + s.coverage, 0) / r.satellites.length : 0;
    return {
      index: i,
      name: r.name,
      color: fileColors[i % fileColors.length],
      clockOnly: !!r.clockOnly,
      commonSamples: !!r.commonSamples,
      sats: r.satellites.length,
      outliers: r.satellites.filter((s) => s.outlier).length,
      clockJumps: r.satellites.reduce((acc, s) => acc + s.clockJumps, 0),
      d3Median: d3s.length ? medianVal(d3s) : null,
      clockStdMedian: clks.length ? medianVal(clks) : null,
      sisreMedian: sisres.length ? medianVal(sisres) : null,
      coverage,
    };
  });
}

/** Export the system overview table as Markdown for reports and notes. */
export function overviewMarkdown(results: ProductComparison[], splitBdsOrbit = false): string {
  const rows = buildOverviewRows(results, splitBdsOrbit);
  const header =
    '| 对比产品 | 系统 | 卫星数 | 三维 RMS (cm) | 径向 (cm) | 切向 (cm) | 法向 (cm) | 钟差 STD (cm) | SISRE (cm) | 匹配率 |';
  const sep = '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |';
  const body = rows.map(
    (r) =>
      `| ${r.product} | ${systemNames[r.system] ?? r.system} | ${r.sats} | ${cm(r.d3Median, 2)} | ${cm(r.rMedian, 2)} | ${cm(r.aMedian, 2)} | ${cm(r.cMedian, 2)} | ${cm(r.clockStdMedian, 2)} | ${cm(r.sisreMedian, 2)} | ${(r.coverage * 100).toFixed(0)}% |`,
  );
  return [header, sep, ...body].join('\n');
}

/** Export the system overview table as publication-ready LaTeX `tabular`. */
export function overviewLatex(results: ProductComparison[], splitBdsOrbit = false): string {
  const rows = buildOverviewRows(results, splitBdsOrbit);
  const esc = (s: string) => s.replaceAll('_', '\\_').replaceAll('%', '\\%').replaceAll('&', '\\&');
  const lines = [
    '\\begin{table}[htbp]',
    '  \\centering',
    '  \\caption{GNSS 精密产品轨道与钟差精度对比（单位：cm）}',
    '  \\begin{tabular}{llrrrrrrrr}',
    '    \\hline',
    '    产品 & 系统 & 卫星数 & 3D & R & A & C & 钟差 STD & SISRE & 匹配率 \\\\',
    '    \\hline',
    ...rows.map(
      (r) =>
        `    ${esc(r.product)} & ${esc(systemNames[r.system] ?? r.system)} & ${r.sats} & ${cm(r.d3Median, 2)} & ${cm(r.rMedian, 2)} & ${cm(r.aMedian, 2)} & ${cm(r.cMedian, 2)} & ${cm(r.clockStdMedian, 2)} & ${cm(r.sisreMedian, 2)} & ${(r.coverage * 100).toFixed(0)}\\% \\\\`,
    ),
    '    \\hline',
    '  \\end{tabular}',
    '\\end{table}',
  ];
  return lines.join('\n');
}

/** Combined Markdown QC report covering both orbit/clock and bias comparison results. */
export function comparisonReportMarkdown(
  orbit: ProductComparison[],
  bias: BiasComparison[],
  splitBdsOrbit = false,
): string {
  const parts: string[] = [`# FINDU 产品对比质检报告`, `生成时间（UTC）：${new Date().toISOString()}`];
  if (orbit.length) {
    parts.push('', '## 一、轨道与钟差精度汇总', '', overviewMarkdown(orbit, splitBdsOrbit));
    const notes = orbit.flatMap((r) => r.hints.map((h) => `- **${r.name}**：${h}`));
    if (notes.length) parts.push('', '### 轨道与钟差诊断提示', '', ...notes.slice(0, 20));
  }
  if (bias.length) {
    parts.push(
      '',
      '## 二、OSB 码 / 相位偏差对比汇总',
      '',
      '| 对比产品 | 类型 | 系统 | 信号 | 卫星数 | 总体 RMS | 日内稳定性 | ±0.1 周内 | 异常 |',
      '| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |',
    );
    for (const r of bias) {
      for (const row of r.rows) {
        const unit = row.unit === 'cyc' ? '周' : 'ns';
        const within = row.epochWithin === null ? '—' : `${(row.epochWithin * 100).toFixed(0)}%`;
        parts.push(
          `| ${r.name} | ${row.kind} | ${systemNames[row.system] ?? row.system} | ${row.signal} | ${row.sats} | ${row.totalRms.toFixed(3)} ${unit} | ${row.temporalStd.toFixed(3)} ${unit} | ${within} | ${row.outliers} |`,
        );
      }
    }
  }
  return parts.join('\n') + '\n';
}

/** Per-satellite table as CSV, one block per compared product. Distances are in centimetres. */
export function comparisonCsv(results: ProductComparison[]): string {
  const lines = [
    '产品,卫星,系统,轨道历元,径向均值cm,径向RMS cm,切向RMS cm,法向RMS cm,三维RMS cm,三维最大cm,钟差标准差cm,钟差阶跃,SISRE cm,参考匹配率,异常,轨道处理,判别依据,去除径向常量cm',
  ];
  for (const result of results) {
    for (const s of result.satellites) {
      lines.push(
        [
          csvText(result.name),
          s.sat,
          s.system,
          s.d3.n,
          cm(s.r.mean, 2),
          cm(s.r.rms, 2),
          cm(s.a.rms, 2),
          cm(s.c.rms, 2),
          cm(s.d3.rms, 2),
          cm(s.d3.max, 2),
          cm(s.clock.n ? s.clock.std : null, 2),
          s.clockJumps,
          cm(s.sisre, 2),
          s.coverage.toFixed(3),
          s.outlier ? '是' : '',
          result.apc ? '去径向常量' : '保持原值',
          csvText(result.orbitDecision?.reason ?? '旧版结果，未记录判别依据'),
          cm(result.orbitDecision?.radialOffsets[s.sat], 4),
        ].join(','),
      );
    }
  }
  return lines.join('\r\n') + '\r\n';
}
