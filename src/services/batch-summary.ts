import type { EvaluateTruthResponse, ResultSet, Task } from '../../contracts';
import type { StationInfo } from '../../contracts/products';
import { enu } from '../analysis';
import {
  formatReferenceXyz,
  matchStationReference,
  type MatchedStationReference,
  type SinexCatalog,
} from './station-reference';

export interface BatchSummaryRow {
  taskId: string;
  resultId: string;
  name: string;
  stationCode: string;
  mode: string;
  validEpochs: number;
  totalRows: number;
  coveragePct: number;
  arEnabled: boolean;
  fixedEpochs: number;
  carrierEpochs: number;
  fixedRatePct: number | null;
  ttffSec: number | null;
  metricKind: 'RMS' | 'STD';
  refLabel: string;
  e: number;
  n: number;
  u: number;
  horizontal: number;
  spatial: number;
  rmsE: number | null;
  rmsN: number | null;
  rmsU: number | null;
  stdE: number;
  stdN: number;
  stdU: number;
  isAttention: boolean;
}

type CachedMetrics = Omit<BatchSummaryRow, 'taskId' | 'name'>;

const cache = new WeakMap<ResultSet, Map<string, CachedMetrics>>();

function isFixedSol(s: string): boolean {
  return s === 'FIX' || s === 'HOLD';
}

function isCarrierSol(s: string): boolean {
  return s === 'FLOAT' || s === 'FLOFIX' || s === 'FIX' || s === 'HOLD';
}

function computeResultSummary(
  result: ResultSet,
  matched: MatchedStationReference | null,
  dynamicEval?: EvaluateTruthResponse | null,
): CachedMetrics | null {
  const epochs = result.epochs;
  if (!epochs.length) return null;

  const hasDynamicEval = Boolean(
    dynamicEval &&
    dynamicEval.status.length === epochs.length &&
    dynamicEval.e.length === epochs.length &&
    dynamicEval.n.length === epochs.length &&
    dynamicEval.u.length === epochs.length &&
    dynamicEval.stats.exactMatched + dynamicEval.stats.interpolatedHermite + dynamicEval.stats.interpolatedLinear > 0,
  );

  const hasConfiguredRef =
    result.referenceKind === 'configured' &&
    Array.isArray(result.referenceXyz) &&
    result.referenceXyz.length === 3 &&
    result.referenceXyz.every((v) => Number.isFinite(v)) &&
    Math.hypot(result.referenceXyz[0], result.referenceXyz[1], result.referenceXyz[2]) > 5e6;

  const refOrigin: [number, number, number] | null = hasConfiguredRef
    ? (result.referenceXyz as [number, number, number])
    : (matched?.xyz ?? null);
  const refLabel = hasDynamicEval
    ? dynamicEval!.summary.name
      ? `动态真值 · ${dynamicEval!.summary.name}`
      : '动态真值'
    : hasConfiguredRef
      ? 'OPT 配置真值'
      : matched
        ? matched.sourceLabel
        : '相对均值 STD';
  const cacheKey = hasDynamicEval
    ? `dyn:${dynamicEval!.summary.id}:${dynamicEval!.stats.exactMatched}:${dynamicEval!.stats.interpolatedHermite}:${dynamicEval!.stats.interpolatedLinear}:${dynamicEval!.stats.unmatched}`
    : refOrigin
      ? `${refLabel}:${formatReferenceXyz(refOrigin, 4)}`
      : 'relative';

  let perResult = cache.get(result);
  if (!perResult) {
    perResult = new Map();
    cache.set(result, perResult);
  }
  const hit = perResult.get(cacheKey);
  if (hit) return hit;

  let count = 0;
  let statCount = 0;
  let sumE = 0,
    sumN = 0,
    sumU = 0;
  let sqE = 0,
    sqN = 0,
    sqU = 0;
  let fixedEpochs = 0;
  let carrierEpochs = 0;
  let firstTimeMs: number | null = null;
  let firstFixMs: number | null = null;

  for (let i = 0; i < epochs.length; i++) {
    const ep = epochs[i];
    const baseValid = Number.isFinite(ep.e) && Number.isFinite(ep.n) && Number.isFinite(ep.u);
    if (hasDynamicEval) {
      if (baseValid || (typeof ep.x === 'number' && Number.isFinite(ep.x))) {
        count++;
        const tMs = Date.parse(ep.time);
        if (firstTimeMs === null && Number.isFinite(tMs)) firstTimeMs = tMs;
        if (isCarrierSol(ep.solution)) carrierEpochs++;
        if (isFixedSol(ep.solution)) {
          fixedEpochs++;
          if (firstFixMs === null && Number.isFinite(tMs)) firstFixMs = tMs;
        }
      }
      if (dynamicEval!.status[i] > 0) {
        const de = dynamicEval!.e[i];
        const dn = dynamicEval!.n[i];
        const du = dynamicEval!.u[i];
        if (Number.isFinite(de) && Number.isFinite(dn) && Number.isFinite(du)) {
          statCount++;
          sumE += de;
          sumN += dn;
          sumU += du;
          sqE += de * de;
          sqN += dn * dn;
          sqU += du * du;
        }
      }
      continue;
    }

    let e = ep.e;
    let n = ep.n;
    let u = ep.u;
    if (
      !hasConfiguredRef &&
      refOrigin &&
      typeof ep.x === 'number' &&
      typeof ep.y === 'number' &&
      typeof ep.z === 'number'
    ) {
      if (Number.isFinite(ep.x) && Number.isFinite(ep.y) && Number.isFinite(ep.z)) {
        [e, n, u] = enu([ep.x, ep.y, ep.z], refOrigin);
      }
    }
    if (!Number.isFinite(e) || !Number.isFinite(n) || !Number.isFinite(u)) continue;
    count++;
    statCount++;
    sumE += e;
    sumN += n;
    sumU += u;
    sqE += e * e;
    sqN += n * n;
    sqU += u * u;

    const tMs = Date.parse(ep.time);
    if (firstTimeMs === null && Number.isFinite(tMs)) firstTimeMs = tMs;
    if (isCarrierSol(ep.solution)) carrierEpochs++;
    if (isFixedSol(ep.solution)) {
      fixedEpochs++;
      if (firstFixMs === null && Number.isFinite(tMs)) firstFixMs = tMs;
    }
  }

  if (!count || !statCount) return null;

  const meanE = sumE / statCount;
  const meanN = sumN / statCount;
  const meanU = sumU / statCount;
  const stdE = Math.sqrt(Math.max(0, sqE / statCount - meanE * meanE));
  const stdN = Math.sqrt(Math.max(0, sqN / statCount - meanN * meanN));
  const stdU = Math.sqrt(Math.max(0, sqU / statCount - meanU * meanU));

  const hasTrueRef = hasDynamicEval || Boolean(refOrigin);
  const rmsE = hasTrueRef ? Math.sqrt(sqE / statCount) : null;
  const rmsN = hasTrueRef ? Math.sqrt(sqN / statCount) : null;
  const rmsU = hasTrueRef ? Math.sqrt(sqU / statCount) : null;

  const e = rmsE ?? stdE;
  const n = rmsN ?? stdN;
  const u = rmsU ?? stdU;
  const horizontal = Math.hypot(e, n);
  const spatial = Math.hypot(e, n, u);

  const totalRows = Math.max(count, result.totalRows ?? count);
  const coveragePct = totalRows > 0 ? (count / totalRows) * 100 : 0;
  const arMode = result.analysisConfig?.GNSS_ARMode;
  const arEnabled = arMode !== '0';
  const fixedRatePct = arEnabled && carrierEpochs > 0 ? (fixedEpochs / carrierEpochs) * 100 : null;
  const ttffSec =
    firstTimeMs !== null && firstFixMs !== null && firstFixMs >= firstTimeMs ? (firstFixMs - firstTimeMs) / 1000 : null;

  const isAttention =
    (arEnabled && (fixedRatePct === null || fixedRatePct < 85)) || horizontal > 0.15 || u > 0.3 || coveragePct < 90;

  const computed: CachedMetrics = {
    resultId: result.id,
    stationCode: matched?.id ?? (result.station || '—'),
    mode: result.solutionMode || result.config.mode || 'PPP',
    validEpochs: count,
    totalRows,
    coveragePct,
    arEnabled,
    fixedEpochs,
    carrierEpochs,
    fixedRatePct,
    ttffSec,
    metricKind: hasTrueRef ? 'RMS' : 'STD',
    refLabel,
    e,
    n,
    u,
    horizontal,
    spatial,
    rmsE,
    rmsN,
    rmsU,
    stdE,
    stdN,
    stdU,
    isAttention,
  };
  perResult.set(cacheKey, computed);
  return computed;
}

export function buildBatchSummaryRows(
  tasks: Task[],
  results: ResultSet[],
  igsStations: StationInfo[],
  sinex: SinexCatalog | null,
  dynamicEvals?: Record<string, EvaluateTruthResponse>,
): BatchSummaryRow[] {
  if (!tasks.length || !results.length) return [];
  const byId = new Map<string, ResultSet>();
  for (const r of results) byId.set(r.id, r);

  const rows: BatchSummaryRow[] = [];
  for (const task of tasks) {
    if (!task.resultId) continue;
    const res = byId.get(task.resultId);
    if (!res) continue;
    const matched = matchStationReference(
      [res.station, task.name, res.name, res.logPath, res.analysisConfig?.GNSS_RoveFile],
      igsStations,
      sinex,
    );
    const metrics = computeResultSummary(res, matched, dynamicEvals?.[res.id]);
    if (!metrics) continue;
    rows.push({
      taskId: task.id,
      name: task.name.replace(/\.opt$/i, ''),
      ...metrics,
    });
  }
  return rows;
}

export function batchSummaryCsv(rows: BatchSummaryRow[]): string {
  const header =
    '\uFEFF任务名称,测站标识,模式,指标口径,参考来源,有效历元,总记录数,有效覆盖率_%,固定率_%,首固时间_s,E_m,N_m,U_m,水平_m,三维_m,E_STD_m,N_STD_m,U_STD_m,异常关注\r\n';
  const fmt = (v: number | null | undefined, d = 4) =>
    typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : '';
  const body = rows
    .map((r) =>
      [
        r.name,
        r.stationCode,
        r.mode,
        r.metricKind,
        r.refLabel,
        r.validEpochs,
        r.totalRows,
        fmt(r.coveragePct, 2),
        fmt(r.fixedRatePct, 2),
        fmt(r.ttffSec, 1),
        fmt(r.e, 4),
        fmt(r.n, 4),
        fmt(r.u, 4),
        fmt(r.horizontal, 4),
        fmt(r.spatial, 4),
        fmt(r.stdE, 4),
        fmt(r.stdN, 4),
        fmt(r.stdU, 4),
        r.isAttention ? '关注' : '正常',
      ]
        .map((cell) => `"${String(cell ?? '').replaceAll('"', '""')}"`)
        .join(','),
    )
    .join('\r\n');
  return header + body;
}
