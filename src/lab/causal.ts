/**
 * Three-layer Causal Diff Engine & Standard Surgical Medical Chart generator.
 *
 * Layer 1 (Causal Headline): 4-step physical chain [Cut Hit] -> [Float/QC] -> [AR/Base] -> [Position/Trajectory]
 * Layer 2 (Significance-Filtered Diff): suppresses small coupled Kalman ripple (<0.5σ / <0.05 cyc)
 * Layer 3 (Anomaly Finder & Medical Report): jumps to anomalies and prints reproducible case charts.
 */
import type {
  LabAnchor,
  LabBranchData,
  LabBranchMetrics,
  LabBranchSummary,
  LabCase,
  LabCommonComparison,
  LabPatchRule,
  LabTimelineEpoch,
} from '../../contracts';
import { AR_FAIL_LABELS, solMeta } from './registry';

export type DiffPolarity = 'improved' | 'degraded' | 'shifted' | 'neutral';

export interface CausalStep {
  stage: 'cut' | 'float' | 'ar' | 'position';
  label: string;
  headline: string;
  detail?: string;
  polarity: DiffPolarity;
}

export interface CausalHeadline {
  hasChanges: boolean;
  steps: CausalStep[];
  refSwitches: string[];
  trajDeltaM: number | null;
  enuDeltaM: number | null;
  topCulpritSat?: string | null;
}

/** Schema-aware tabular probe reader: always indexes by column name in `cols`. */
export function readTabularRows(block: unknown): Record<string, unknown>[] {
  if (!block || typeof block !== 'object') return [];
  const obj = block as { cols?: unknown; rows?: unknown };
  if (!Array.isArray(obj.cols) || !Array.isArray(obj.rows)) return [];
  const cols = obj.cols.map(String);
  return obj.rows
    .filter((r): r is unknown[] => Array.isArray(r))
    .map((row) => {
      const rec: Record<string, unknown> = {};
      for (let i = 0; i < cols.length; i++) {
        rec[cols[i]] = row[i];
      }
      return rec;
    });
}

/** Read unified BetaV635 `base.rows` (or fall back to legacy `base.l` / `base.p` / `base.ar`). */
export function readUnifiedBaseRows(baseBlock: unknown): Record<string, unknown>[] {
  if (!baseBlock || typeof baseBlock !== 'object') return [];
  const obj = baseBlock as Record<string, unknown>;
  const cols = Array.isArray(obj.cols) ? obj.cols.map(String) : ['sys', 'f', 'band', 'sat', 'sr', 'sb'];
  const rawRows = Array.isArray(obj.rows)
    ? obj.rows
    : Array.isArray(obj.l)
      ? obj.l
      : Array.isArray(obj.p)
        ? obj.p
        : Array.isArray(obj.ar)
          ? obj.ar
          : null;
  if (!rawRows) return [];
  return rawRows
    .filter((r): r is unknown[] => Array.isArray(r))
    .map((row) => {
      const rec: Record<string, unknown> = {};
      for (let i = 0; i < cols.length; i++) {
        rec[cols[i]] = row[i];
      }
      return rec;
    });
}

/** Read sparse BetaV635 `base.ar_diff` overrides (`[[sys, f, sat], ...]`) when AR differs from unified base. */
export function readBaseArDiff(baseBlock: unknown): { sys: string; f: number; sat: string }[] {
  if (!baseBlock || typeof baseBlock !== 'object') return [];
  const obj = baseBlock as Record<string, unknown>;
  if (!Array.isArray(obj.ar_diff)) return [];
  const out: { sys: string; f: number; sat: string }[] = [];
  for (const item of obj.ar_diff) {
    if (Array.isArray(item) && item.length >= 3) {
      const sys = String(item[0] ?? '');
      const f = Number(item[1] ?? -1);
      const sat = String(item[2] ?? '');
      if (sys && Number.isFinite(f) && f >= 0 && sat) {
        out.push({ sys, f, sat });
      }
    }
  }
  return out;
}

export function readBaseRows(baseBlock: unknown, key: 'p' | 'l' | 'ar'): Record<string, unknown>[] {
  if (!baseBlock || typeof baseBlock !== 'object') return [];
  const obj = baseBlock as Record<string, unknown>;
  if (Array.isArray(obj.rows)) {
    const unified = readUnifiedBaseRows(baseBlock);
    if (key !== 'ar') return unified;
    const diffs = readBaseArDiff(baseBlock);
    if (!diffs.length) return unified;
    const diffMap = new Map(diffs.map((d) => [`${d.sys}:${d.f}`, d.sat]));
    return unified.map((row) => {
      const ov = diffMap.get(`${row.sys}:${row.f}`);
      return ov ? { ...row, sat: ov } : row;
    });
  }
  const cols = Array.isArray(obj.cols) ? obj.cols.map(String) : ['sys', 'f', 'band', 'sat', 'sr', 'sb'];
  const rows = obj[key];
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is unknown[] => Array.isArray(r))
    .map((row) => {
      const rec: Record<string, unknown> = {};
      for (let i = 0; i < cols.length; i++) {
        rec[cols[i]] = row[i];
      }
      return rec;
    });
}

function fmtNum(v: number | null | undefined, digits = 2, suffix = ''): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v.toFixed(digits)}${suffix}`;
}

function fmtCm(m: number | null | undefined): string {
  if (m === null || m === undefined || !Number.isFinite(m)) return '—';
  const cm = m * 100;
  return Math.abs(cm) >= 100 ? `${m.toFixed(3)}m` : `${cm.toFixed(1)}cm`;
}

function norm3(v: [number, number, number] | null | undefined): number | null {
  if (!v) return null;
  const n = Math.hypot(v[0], v[1], v[2]);
  return Number.isFinite(n) ? n : null;
}

function dist3(
  a: [number, number, number] | null | undefined,
  b: [number, number, number] | null | undefined,
): number | null {
  if (!a || !b) return null;
  const n = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  return Number.isFinite(n) ? n : null;
}

export interface NumberedAnchor {
  anchor: LabAnchor;
  /** 1-based chronological sequence number (#1, #2, #3...) ordered by GPST (week, tow). */
  seq: number;
}

/** Sort snapshot anchors chronologically by GPST (week, tow) and assign clean 1-based `#1, #2, ...` numbers. */
export function sortAndNumberAnchors(anchors: LabAnchor[]): NumberedAnchor[] {
  const sorted = [...anchors].sort(
    (a, b) => a.week - b.week || a.tow - b.tow || a.ep - b.ep || a.id.localeCompare(b.id),
  );
  return sorted.map((anchor, i) => ({ anchor, seq: i + 1 }));
}

export interface BranchTreeNode {
  branch: LabBranchSummary;
  /** 0 for baseline / roots, 1 for direct children, 2+ for nested derivations. */
  depth: number;
  isLastChild: boolean;
  /** For each ancestor level 0..depth-2, whether a continuing vertical trunk line is needed. */
  ancestorHasMore: boolean[];
}

/** Order flat branch array into a clean depth-first parent-child lineage tree preserving sibling creation order. */
export function orderBranchesAsTree(branches: LabBranchSummary[]): BranchTreeNode[] {
  if (!branches.length) return [];
  const byId = new Map(branches.map((b) => [b.id, b]));
  const childrenMap = new Map<string, LabBranchSummary[]>();
  const roots: LabBranchSummary[] = [];

  for (const b of branches) {
    if (b.isBaseline || !b.parentId || !byId.has(b.parentId) || b.parentId === b.id) {
      roots.push(b);
    } else {
      const list = childrenMap.get(b.parentId) ?? [];
      list.push(b);
      childrenMap.set(b.parentId, list);
    }
  }

  const out: BranchTreeNode[] = [];
  const visited = new Set<string>();
  const walk = (node: LabBranchSummary, depth: number, isLastChild: boolean, ancestorHasMore: boolean[]) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    out.push({ branch: node, depth, isLastChild, ancestorHasMore });
    const kids = childrenMap.get(node.id) ?? [];
    const nextAncestors = depth === 0 ? [] : [...ancestorHasMore, !isLastChild];
    kids.forEach((child, idx) => {
      walk(child, depth + 1, idx === kids.length - 1, nextAncestors);
    });
  };

  roots.forEach((r, idx) => walk(r, 0, idx === roots.length - 1, []));
  for (const b of branches) {
    if (!visited.has(b.id)) walk(b, 0, true, []);
  }
  return out;
}

/** Find matching compare epoch by GPST (week, tow) within 0.05s tolerance. */
export function findAlignedEpoch(
  target: LabTimelineEpoch | undefined,
  epochs: LabTimelineEpoch[] | undefined,
): LabTimelineEpoch | undefined {
  if (!target || !epochs?.length) return undefined;
  let lo = 0;
  let hi = epochs.length - 1;
  const key = target.week * 604800 + target.tow;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const mk = epochs[mid].week * 604800 + epochs[mid].tow;
    if (Math.abs(mk - key) <= 0.06) return epochs[mid];
    if (mk < key) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}

export function detectRefSwitches(
  activeDetail: Record<string, unknown> | null,
  compareDetail: Record<string, unknown> | null,
): string[] {
  if (!activeDetail || !compareDetail) return [];
  const switches: string[] = [];
  const seen = new Set<string>();
  const cur = readUnifiedBaseRows(activeDetail.base);
  const prev = readUnifiedBaseRows(compareDetail.base);
  const prevMap = new Map(prev.map((r) => [`${r.sys}:${r.f}`, String(r.sat ?? '')]));
  for (const row of cur) {
    const k = `${row.sys}:${row.f}`;
    const oldSat = prevMap.get(k);
    const newSat = String(row.sat ?? '');
    if (oldSat && newSat && oldSat !== newSat) {
      const tag = `${String(row.band ?? `f${row.f}`)} ${oldSat}→${newSat}`;
      if (!seen.has(tag)) {
        seen.add(tag);
        switches.push(tag);
      }
    }
  }
  return switches;
}

/** Identify the single loudest participating culprit satellite at this epoch for baseline triage. */
export function detectEpochTopCulprit(activeDetail: Record<string, unknown> | null): {
  sat: string;
  headline: string;
  detail: string;
  severity: number;
} | null {
  if (!activeDetail) return null;
  const rows = readTabularRows(activeDetail.sats);
  let best: { sat: string; headline: string; detail: string; severity: number } | null = null;
  for (const r of rows) {
    const sat = String(r.sat ?? '');
    if (!sat) continue;
    const uP = Number(r.uP ?? 0);
    const uL = Number(r.uL ?? 0);
    const vP = typeof r.vP === 'number' && Number.isFinite(r.vP) ? r.vP : null;
    const vL = typeof r.vL === 'number' && Number.isFinite(r.vL) ? r.vL : null;
    const evtP = Number(r.evtP ?? 0);
    const evtL = Number(r.evtL ?? 0);
    const cs = Number(r.cs ?? 0);
    const rst = Number(r.rst ?? 0);
    const rfP = Number(r.rfP ?? 1);
    const rfL = Number(r.rfL ?? 1);
    const el = typeof r.el === 'number' ? r.el : 0;
    const participated = uP > 0 || uL > 0 || vP !== null || vL !== null;
    if (!participated && el <= 0) continue;

    let sev = 0;
    const tags: string[] = [];
    if (evtP >= 0x80 || evtL >= 0x80) {
      sev += participated ? 36 : 8;
      tags.push('质控剔除');
    }
    if (cs > 0) {
      sev += participated ? 28 : 6;
      tags.push('周跳');
    }
    if (rst > 0) {
      sev += participated ? 20 : 4;
      tags.push('断弧');
    }
    const rfMax = Math.max(rfP, rfL);
    if (rfMax > 1.3) {
      sev += Math.min(28, rfMax * 2.4);
      tags.push(`降权×${rfMax >= 10 ? Math.round(rfMax) : rfMax.toFixed(1)}`);
    }
    if (vL !== null && Math.abs(vL) > 0.012) {
      sev += Math.min(45, Math.abs(vL) * 1500);
      tags.push(`vL ${(vL * 1000).toFixed(1)}mm`);
    }
    if (vP !== null && Math.abs(vP) > 1.2) {
      sev += Math.min(40, Math.abs(vP) * 8);
      tags.push(`vP ${vP.toFixed(2)}m`);
    }
    if (sev < 10) continue;
    const band = String(r.band ?? `f${r.f ?? 0}`);
    const headline = `${sat} ${band} · ${tags.slice(0, 2).join(' ')}`;
    const detail = `仰角 ${el}° · ${tags.join(' / ')}`;
    if (!best || sev > best.severity) {
      best = { sat, headline, detail, severity: sev };
    }
  }
  return best;
}

/** Build the compact 4-step Causal Headline for the current playhead epoch. */
export function buildCausalHeadline(params: {
  activeEpoch?: LabTimelineEpoch;
  compareEpoch?: LabTimelineEpoch;
  activeDetail: Record<string, unknown> | null;
  compareDetail: Record<string, unknown> | null;
  hasReference: boolean;
}): CausalHeadline {
  const { activeEpoch, compareEpoch, activeDetail, compareDetail, hasReference } = params;
  if (!activeEpoch) {
    return {
      hasChanges: false,
      steps: [],
      refSwitches: [],
      trajDeltaM: null,
      enuDeltaM: null,
      topCulpritSat: null,
    };
  }

  const refSwitches = detectRefSwitches(activeDetail, compareDetail);
  const hits = activeEpoch.ctrlHits;
  const culprit = detectEpochTopCulprit(activeDetail);

  // Step 1: Cut Hit (or Top Epoch Anomaly Culprit when inspecting baseline without cuts!)
  const cutStep: CausalStep =
    hits.length > 0
      ? {
          stage: 'cut',
          label: '刀口回执',
          headline: hits.join(' · '),
          detail: 'GNSSCtrl 已在本历元执行',
          polarity: 'shifted',
        }
      : !compareEpoch && culprit
        ? {
            stage: 'cut',
            label: '主要异常源',
            headline: culprit.headline,
            detail: `${culprit.detail}（点击精检该星）`,
            polarity: 'degraded',
          }
        : !compareEpoch
          ? {
              stage: 'cut',
              label: '观测体检',
              headline:
                activeEpoch.slipSig > 0
                  ? `周跳 ${activeEpoch.slipSig} 信号 · 剔除 ${activeEpoch.nRejP + activeEpoch.nRejL}`
                  : '本历元观测平稳',
              detail: '点击查看当历元观测明细',
              polarity: activeEpoch.slipSig > 0 ? 'degraded' : 'neutral',
            }
          : {
              stage: 'cut',
              label: '刀口回执',
              headline: '本历元无直接命中',
              detail: '当前仅受前序状态演化影响',
              polarity: 'neutral',
            };

  if (!compareEpoch) {
    const sol = solMeta(activeEpoch.sol);
    return {
      hasChanges: hits.length > 0,
      refSwitches: [],
      trajDeltaM: null,
      enuDeltaM: null,
      topCulpritSat: culprit?.sat ?? null,
      steps: [
        cutStep,
        {
          stage: 'float',
          label: '浮点质控',
          headline: `RMS P ${fmtNum(activeEpoch.rmsP, 2, 'm')} · L ${fmtCm(activeEpoch.rmsL)}`,
          detail: `剔除 ${activeEpoch.nRejP}/${activeEpoch.nRejL} · 降权 ${activeEpoch.nDownP}/${activeEpoch.nDownL} · MIKF ${activeEpoch.mikf}`,
          polarity: activeEpoch.nRejP + activeEpoch.nRejL > 0 ? 'degraded' : 'neutral',
        },
        {
          stage: 'ar',
          label: 'AR 固定',
          headline:
            activeEpoch.arFail === 0 && activeEpoch.sol >= 7
              ? `FIXED · Ratio ${fmtNum(activeEpoch.arRatio, 2)} (${activeEpoch.arFixAmb}模糊度)`
              : `${AR_FAIL_LABELS[activeEpoch.arFail] ?? '未固定'} · Ratio ${fmtNum(activeEpoch.arRatio, 2)}`,
          polarity: activeEpoch.sol >= 7 ? 'improved' : 'degraded',
        },
        {
          stage: 'position',
          label: hasReference ? '定位误差' : '轨迹状态',
          headline: hasReference
            ? `${sol.label} · 3D ${fmtCm(norm3(activeEpoch.enu))}`
            : `${sol.label} · σ3D ${fmtCm(activeEpoch.posSig3d)} · 跳变 ${fmtCm(activeEpoch.stepJump)}`,
          polarity: activeEpoch.sol >= 7 ? 'improved' : 'neutral',
        },
      ],
    };
  }

  // Step 2: Float & QC delta
  const dRej = activeEpoch.nRejP + activeEpoch.nRejL - (compareEpoch.nRejP + compareEpoch.nRejL);
  const dMikf = activeEpoch.mikf - compareEpoch.mikf;
  const dRmsP = activeEpoch.rmsP !== null && compareEpoch.rmsP !== null ? activeEpoch.rmsP - compareEpoch.rmsP : null;
  const dRmsL = activeEpoch.rmsL !== null && compareEpoch.rmsL !== null ? activeEpoch.rmsL - compareEpoch.rmsL : null;
  const floatParts: string[] = [];
  if (dRej !== 0)
    floatParts.push(`剔除 ${compareEpoch.nRejP + compareEpoch.nRejL}→${activeEpoch.nRejP + activeEpoch.nRejL}`);
  if (dMikf !== 0) floatParts.push(`MIKF ${compareEpoch.mikf}→${activeEpoch.mikf}`);
  if (dRmsP !== null && Math.abs(dRmsP) >= 0.08) {
    floatParts.push(`码RMS ${fmtNum(compareEpoch.rmsP, 2)}→${fmtNum(activeEpoch.rmsP, 2, 'm')}`);
  }
  if (dRmsL !== null && Math.abs(dRmsL) >= 0.001) {
    floatParts.push(`相RMS ${fmtCm(compareEpoch.rmsL)}→${fmtCm(activeEpoch.rmsL)}`);
  }
  const floatPolarity: DiffPolarity =
    (dRmsL !== null && dRmsL < -0.001) || (dRmsP !== null && dRmsP < -0.1) || dRej < 0
      ? 'improved'
      : (dRmsL !== null && dRmsL > 0.002) || (dRmsP !== null && dRmsP > 0.15) || dRej > 0
        ? 'degraded'
        : floatParts.length > 0
          ? 'shifted'
          : 'neutral';

  const floatStep: CausalStep = {
    stage: 'float',
    label: '浮点质控',
    headline: floatParts.length ? floatParts.join(' · ') : '浮点统计基本不变',
    polarity: floatPolarity,
  };

  // Step 3: AR & Base satellite delta
  const arParts: string[] = [];
  if (refSwitches.length > 0)
    arParts.push(`★换参 ${refSwitches[0]}${refSwitches.length > 1 ? ` +${refSwitches.length - 1}` : ''}`);
  const solChanged = activeEpoch.sol !== compareEpoch.sol;
  const failChanged = activeEpoch.arFail !== compareEpoch.arFail;
  if (solChanged || failChanged) {
    arParts.push(`${solMeta(compareEpoch.sol).label}→${solMeta(activeEpoch.sol).label}`);
  }
  const dRatio =
    activeEpoch.arRatio !== null && compareEpoch.arRatio !== null ? activeEpoch.arRatio - compareEpoch.arRatio : null;
  if (dRatio !== null && Math.abs(dRatio) >= 0.25) {
    arParts.push(`Ratio ${fmtNum(compareEpoch.arRatio, 2)}→${fmtNum(activeEpoch.arRatio, 2)}`);
  }
  const dFixAmb = activeEpoch.arFixAmb - compareEpoch.arFixAmb;
  if (dFixAmb !== 0) {
    arParts.push(`固定模糊度 ${compareEpoch.arFixAmb}→${activeEpoch.arFixAmb}`);
  }
  const arPolarity: DiffPolarity =
    activeEpoch.sol > compareEpoch.sol || (dRatio !== null && dRatio >= 0.5) || dFixAmb > 0
      ? 'improved'
      : activeEpoch.sol < compareEpoch.sol || (dRatio !== null && dRatio <= -0.5) || dFixAmb < 0
        ? 'degraded'
        : refSwitches.length > 0
          ? 'shifted'
          : 'neutral';

  const arStep: CausalStep = {
    stage: 'ar',
    label: 'AR / 参考星',
    headline: arParts.length
      ? arParts.join(' · ')
      : `维持 ${solMeta(activeEpoch.sol).label} (RT ${fmtNum(activeEpoch.arRatio, 2)})`,
    polarity: arPolarity,
  };

  // Step 4: Position / Trajectory delta (handles both ground-truth ENU and truth-free kinematic runs!)
  const curEnu3 = norm3(activeEpoch.enu);
  const cmpEnu3 = norm3(compareEpoch.enu);
  const enuDeltaM = curEnu3 !== null && cmpEnu3 !== null ? curEnu3 - cmpEnu3 : null;
  const trajDeltaM = dist3(activeEpoch.xyz, compareEpoch.xyz);
  const dJump =
    activeEpoch.stepJump !== null && compareEpoch.stepJump !== null
      ? activeEpoch.stepJump - compareEpoch.stepJump
      : null;

  let posHeadline = '位置无明显变化';
  let posPolarity: DiffPolarity = 'neutral';
  if (hasReference && enuDeltaM !== null) {
    const sign = enuDeltaM > 0 ? '+' : '';
    posHeadline = `3D误差 ${fmtCm(cmpEnu3)}→${fmtCm(curEnu3)} (${sign}${fmtCm(enuDeltaM)})`;
    posPolarity = enuDeltaM <= -0.005 ? 'improved' : enuDeltaM >= 0.005 ? 'degraded' : 'neutral';
  } else if (trajDeltaM !== null && trajDeltaM >= 0.003) {
    posHeadline = `相对基线偏移 ${fmtCm(trajDeltaM)}${dJump !== null && Math.abs(dJump) >= 0.01 ? ` · 跳变 ${dJump < 0 ? '收敛' : '增大'} ${fmtCm(Math.abs(dJump))}` : ''}`;
    posPolarity =
      dJump !== null && dJump <= -0.015 ? 'improved' : dJump !== null && dJump >= 0.015 ? 'degraded' : 'shifted';
  }

  const posStep: CausalStep = {
    stage: 'position',
    label: hasReference ? '定位疗效' : '轨迹变化',
    headline: posHeadline,
    polarity: posPolarity,
  };

  const hasChanges =
    hits.length > 0 ||
    floatPolarity !== 'neutral' ||
    arPolarity !== 'neutral' ||
    posPolarity !== 'neutral' ||
    refSwitches.length > 0;

  return {
    hasChanges,
    steps: [cutStep, floatStep, arStep, posStep],
    refSwitches,
    trajDeltaM,
    enuDeltaM,
    topCulpritSat: culprit?.sat ?? null,
  };
}

/** Layer 2 significance check for one observation row vs baseline row (suppresses <0.5σ Kalman ripple). */
export function classifyObsDiff(
  cur: Record<string, unknown>,
  prev: Record<string, unknown> | undefined,
): { significant: boolean; polarity: DiffPolarity; summary: string } {
  if (!prev) return { significant: true, polarity: 'shifted', summary: '新增' };
  const uP = Number(cur.uP ?? 0);
  const puP = Number(prev.uP ?? 0);
  const uL = Number(cur.uL ?? 0);
  const puL = Number(prev.uL ?? 0);
  if (uP !== puP || uL !== puL) {
    const becameBase = uP === 2 || uL === 2 || puP === 2 || puL === 2;
    if (becameBase) return { significant: true, polarity: 'shifted', summary: '参考星角色变更' };
    const improved = uP + uL > puP + puL;
    return {
      significant: true,
      polarity: improved ? 'improved' : 'shifted',
      summary: improved ? '恢复采纳' : '退出解算',
    };
  }
  const rfP = Number(cur.rfP ?? 1);
  const prfP = Number(prev.rfP ?? 1);
  const rfL = Number(cur.rfL ?? 1);
  const prfL = Number(prev.rfL ?? 1);
  if (Math.max(rfP / Math.max(0.01, prfP), prfP / Math.max(0.01, rfP)) >= 1.8) {
    return {
      significant: true,
      polarity: rfP < prfP ? 'improved' : 'shifted',
      summary: `码降权 ${prfP.toFixed(1)}→${rfP.toFixed(1)}`,
    };
  }
  if (Math.max(rfL / Math.max(0.01, prfL), prfL / Math.max(0.01, rfL)) >= 1.8) {
    return {
      significant: true,
      polarity: rfL < prfL ? 'improved' : 'shifted',
      summary: `相降权 ${prfL.toFixed(1)}→${rfL.toFixed(1)}`,
    };
  }
  const vL = typeof cur.vL === 'number' ? cur.vL : null;
  const pvL = typeof prev.vL === 'number' ? prev.vL : null;
  const sigL = typeof cur.sig0L === 'number' && cur.sig0L > 0 ? cur.sig0L : 0.005;
  if (vL !== null && pvL !== null && Math.abs(Math.abs(vL) - Math.abs(pvL)) > 0.5 * sigL) {
    return {
      significant: true,
      polarity: Math.abs(vL) < Math.abs(pvL) ? 'improved' : 'degraded',
      summary: `Δ|vL| ${((Math.abs(vL) - Math.abs(pvL)) * 1000).toFixed(1)}mm`,
    };
  }
  const vP = typeof cur.vP === 'number' ? cur.vP : null;
  const pvP = typeof prev.vP === 'number' ? prev.vP : null;
  const sigP = typeof cur.sig0P === 'number' && cur.sig0P > 0 ? cur.sig0P : 0.4;
  if (vP !== null && pvP !== null && Math.abs(Math.abs(vP) - Math.abs(pvP)) > 0.5 * sigP) {
    return {
      significant: true,
      polarity: Math.abs(vP) < Math.abs(pvP) ? 'improved' : 'degraded',
      summary: `Δ|vP| ${(Math.abs(vP) - Math.abs(pvP)).toFixed(2)}m`,
    };
  }
  return { significant: false, polarity: 'neutral', summary: '' };
}

/** Find next notable anomaly epoch index after `currentIdx` (for the `F` shortcut). */
export function findNextAnomalyEpoch(epochs: LabTimelineEpoch[], currentIdx: number): number | null {
  if (!epochs.length) return null;
  const isAnomaly = (ep: LabTimelineEpoch, prev?: LabTimelineEpoch) => {
    if (ep.filterReset > 0) return true;
    if (prev && prev.sol >= 7 && ep.sol < 7) return true; // lost fix
    if (ep.slipSig >= 2 || ep.ambReset >= 2) return true;
    if (ep.nRejP + ep.nRejL >= 2) return true;
    if (ep.stepJump !== null && ep.stepJump > 0.12) return true;
    if (ep.enu && Math.hypot(ep.enu[0], ep.enu[1], ep.enu[2]) > 0.1) return true;
    return false;
  };
  for (let step = 1; step <= epochs.length; step++) {
    const i = (currentIdx + step) % epochs.length;
    if (isAnomaly(epochs[i], i > 0 ? epochs[i - 1] : undefined)) return i;
  }
  return null;
}

function gpstKey(week: number, tow: number): string {
  return `${week}:${Math.round(tow * 10)}`;
}

function compareGpst(aWeek: number, aTow: number, bWeek: number, bTow: number): number {
  if (aWeek > 0 && bWeek > 0 && aWeek !== bWeek) {
    return (aWeek - bWeek) * 604800 + (aTow - bTow);
  }
  return aTow - bTow;
}

/**
 * Select the latest snapshot anchor that:
 *  1) belongs to the valid ancestor lineage of `lineageOwnerBranchId` (never a sibling or self branch), and
 *  2) is STRICTLY EARLIER than the earliest enabled patch rule in GPST `(week, tow)` / `ep`
 *     (because IPSPOS `--load-snap` resumes solving at the NEXT epoch after the snapshot!).
 * Returns `null` when an `*` (`all`) rule is active or when no anchor strictly precedes the earliest rule.
 */
export function selectSafeAnchor(params: {
  anchors: LabAnchor[];
  branches: LabBranchSummary[];
  lineageOwnerBranchId: string | null | undefined;
  rules: LabPatchRule[];
  fallbackEpoch?: { week: number; tow: number; ep: number } | null;
  currentAnchorId?: string | null;
}): { anchorId: string | null; changed: boolean } {
  const { anchors, branches, lineageOwnerBranchId, rules, fallbackEpoch, currentAnchorId } = params;
  const enabled = rules.filter((r) => r.enabled);
  if (enabled.some((r) => r.windowKind === 'all')) {
    return { anchorId: null, changed: currentAnchorId != null };
  }

  // Collect allowed anchor owners along the ancestor chain up to baseline.
  const allowedOwners = new Set<string>(['baseline']);
  const byId = new Map(branches.map((b) => [b.id, b]));
  let cursor = lineageOwnerBranchId ?? null;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    allowedOwners.add(cursor);
    cursor = byId.get(cursor)?.parentId ?? null;
  }

  let earliestTowTarget: { week: number; tow: number } | null = null;
  let earliestEpTarget: number | null = null;
  const fallbackWeek = fallbackEpoch?.week ?? 0;

  for (const r of enabled) {
    if (r.windowKind === 'tow' && r.startTow != null && Number.isFinite(r.startTow)) {
      const w = r.week && r.week > 0 ? r.week : fallbackWeek;
      if (!earliestTowTarget || compareGpst(w, r.startTow, earliestTowTarget.week, earliestTowTarget.tow) < 0) {
        earliestTowTarget = { week: w, tow: r.startTow };
      }
    } else if (r.windowKind === 'ep' && r.startEp != null && r.startEp > 0) {
      if (earliestEpTarget === null || r.startEp < earliestEpTarget) {
        earliestEpTarget = r.startEp;
      }
    }
  }

  // Manual fork with zero rules yet: pick an anchor strictly earlier than current playhead.
  if (enabled.length === 0 && fallbackEpoch) {
    earliestTowTarget = { week: fallbackEpoch.week, tow: fallbackEpoch.tow };
  }

  const eligible = anchors.filter((a) => {
    const owner = a.parentBranchId ?? 'baseline';
    if (!allowedOwners.has(owner)) return false;
    if (earliestTowTarget) {
      if (compareGpst(a.week, a.tow, earliestTowTarget.week, earliestTowTarget.tow) >= -0.05) {
        return false;
      }
    }
    if (earliestEpTarget !== null && a.ep >= earliestEpTarget) {
      return false;
    }
    return true;
  });

  if (currentAnchorId && eligible.some((a) => a.id === currentAnchorId)) {
    return { anchorId: currentAnchorId, changed: false };
  }

  if (eligible.length === 0) {
    return { anchorId: null, changed: currentAnchorId != null };
  }

  let best = eligible[0];
  for (let i = 1; i < eligible.length; i++) {
    if (compareGpst(eligible[i].week, eligible[i].tow, best.week, best.tow) > 0) {
      best = eligible[i];
    }
  }
  return { anchorId: best.id, changed: best.id !== (currentAnchorId ?? null) };
}

function calcMedian(vals: number[]): number | null {
  if (!vals.length) return null;
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[m - 1] + s[m]) * 0.5 : s[m];
}

function calcRms(vals: number[]): number | null {
  if (!vals.length) return null;
  const sumSq = vals.reduce((acc, v) => acc + v * v, 0);
  return Math.sqrt(sumSq / vals.length);
}

function aggregateTimelineMetrics(epochs: LabTimelineEpoch[]): LabBranchMetrics {
  const n = epochs.length;
  let fixedEpochs = 0;
  let holdEpochs = 0;
  let flofixEpochs = 0;
  let floatEpochs = 0;
  let sppEpochs = 0;
  let totalSlipSig = 0;
  let totalRejP = 0;
  let totalRejL = 0;
  let totalDownP = 0;
  let totalDownL = 0;
  let totalAmbReset = 0;
  let atmCandTotal = 0;
  let atmUsedTotal = 0;
  let maxStepJump: number | null = null;

  const ratios: number[] = [];
  const rmsP: number[] = [];
  const rmsL: number[] = [];
  const nrmsP: number[] = [];
  const nrmsL: number[] = [];
  const posSigs: number[] = [];
  const enu3d: number[] = [];
  const enuH: number[] = [];
  const enuV: number[] = [];
  const failCounts: Record<string, number> = {};

  for (const ep of epochs) {
    if (ep.sol === 8) {
      holdEpochs++;
      fixedEpochs++;
    } else if (ep.sol === 7) fixedEpochs++;
    else if (ep.sol === 6) flofixEpochs++;
    else if (ep.sol === 5) floatEpochs++;
    else if (ep.sol === 1 || ep.sol === 2 || ep.sol === 4) sppEpochs++;

    failCounts[String(ep.arFail)] = (failCounts[String(ep.arFail)] ?? 0) + 1;
    if (ep.arRatio != null && Number.isFinite(ep.arRatio) && ep.arRatio > 0) ratios.push(ep.arRatio);
    if (ep.rmsP != null && Number.isFinite(ep.rmsP)) rmsP.push(ep.rmsP);
    if (ep.rmsL != null && Number.isFinite(ep.rmsL)) rmsL.push(ep.rmsL);
    if (ep.nrmsP != null && Number.isFinite(ep.nrmsP)) nrmsP.push(ep.nrmsP);
    if (ep.nrmsL != null && Number.isFinite(ep.nrmsL)) nrmsL.push(ep.nrmsL);
    if (ep.posSig3d != null && Number.isFinite(ep.posSig3d)) posSigs.push(ep.posSig3d);
    if (ep.enu) {
      const [e, north, u] = ep.enu;
      enu3d.push(Math.sqrt(e * e + north * north + u * u));
      enuH.push(Math.sqrt(e * e + north * north));
      enuV.push(u);
    }
    if (ep.stepJump != null && Number.isFinite(ep.stepJump)) {
      maxStepJump = maxStepJump === null ? ep.stepJump : Math.max(maxStepJump, ep.stepJump);
    }
    totalSlipSig += Math.max(0, ep.slipSig);
    totalRejP += Math.max(0, ep.nRejP);
    totalRejL += Math.max(0, ep.nRejL);
    totalDownP += Math.max(0, ep.nDownP);
    totalDownL += Math.max(0, ep.nDownL);
    totalAmbReset += Math.max(0, ep.ambReset);
    if (ep.atmIonCand != null && ep.atmIonCand > 0) {
      atmCandTotal += ep.atmIonCand;
      atmUsedTotal += Math.max(0, ep.atmIonUsed ?? 0);
    }
  }

  return {
    epochs: n,
    fixedEpochs,
    holdEpochs,
    flofixEpochs,
    floatEpochs,
    sppEpochs,
    fixedRatePct: n > 0 ? (fixedEpochs / n) * 100 : 0,
    holdRatePct: n > 0 ? (holdEpochs / n) * 100 : 0,
    medianRatio: calcMedian(ratios),
    meanRatio: ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : null,
    failCounts,
    rmsP: calcRms(rmsP),
    rmsL: calcRms(rmsL),
    nrmsP: calcRms(nrmsP),
    nrmsL: calcRms(nrmsL),
    totalSlipSig,
    totalRejP,
    totalRejL,
    totalDownP,
    totalDownL,
    totalAmbReset,
    posSigMedian: calcMedian(posSigs),
    enuRms3d: calcRms(enu3d),
    enuRmsH: calcRms(enuH),
    enuRmsV: calcRms(enuV),
    maxStepJump,
    atmAcceptPct: atmCandTotal > 0 ? (atmUsedTotal / atmCandTotal) * 100 : null,
  };
}

/** Compute exact GPST-intersection metrics between two loaded branches (used for Demo cases & local fallback). */
export function computeCommonComparison(activeData: LabBranchData, compareData: LabBranchData): LabCommonComparison {
  const cmpByKey = new Map<string, LabTimelineEpoch>();
  for (const ep of compareData.epochs) {
    cmpByKey.set(gpstKey(ep.week, ep.tow), ep);
  }
  const matchedActive: LabTimelineEpoch[] = [];
  const matchedCompare: LabTimelineEpoch[] = [];
  for (const ep of activeData.epochs) {
    const m = cmpByKey.get(gpstKey(ep.week, ep.tow));
    if (m) {
      matchedActive.push(ep);
      matchedCompare.push(m);
    }
  }
  const first = matchedActive[0];
  const last = matchedActive[matchedActive.length - 1];
  return {
    activeBranchId: activeData.branchId,
    compareBranchId: compareData.branchId,
    activeRunSeq: activeData.runSeq,
    compareRunSeq: compareData.runSeq,
    activeTotalEpochs: activeData.totalEpochs || activeData.epochs.length,
    compareTotalEpochs: compareData.totalEpochs || compareData.epochs.length,
    matchedEpochs: matchedActive.length,
    commonStartUtc: first?.utc ?? null,
    commonEndUtc: last?.utc ?? null,
    commonStartTow: first?.tow ?? null,
    commonEndTow: last?.tow ?? null,
    activeMetrics: aggregateTimelineMetrics(matchedActive),
    compareMetrics: aggregateTimelineMetrics(matchedCompare),
  };
}

/** Standard Surgical Medical Chart (Markdown) — clean, concise, reproducible, strictly same-window compared. */
export function buildMedicalReportMarkdown(params: {
  labCase: LabCase;
  activeBranch: LabBranchSummary;
  compareBranch?: LabBranchSummary | null;
  baselineBranch?: LabBranchSummary | null;
  comparison?: LabCommonComparison | null;
  activeData?: LabBranchData | null;
  baselineData?: LabBranchData | null;
  keyFindings?: string[];
}): string {
  const { labCase, activeBranch, keyFindings } = params;
  const refBranch = params.compareBranch ?? params.baselineBranch ?? activeBranch;
  const sameBranch = refBranch.id === activeBranch.id;
  const resolvedComparison =
    params.comparison ??
    (!sameBranch && params.activeData && params.baselineData
      ? computeCommonComparison(params.activeData, params.baselineData)
      : null);

  const matched = resolvedComparison ? resolvedComparison.matchedEpochs : activeBranch.metrics.epochs;
  const hasComparable = !sameBranch && resolvedComparison != null && matched > 0;
  const bm = hasComparable ? resolvedComparison.compareMetrics : refBranch.metrics;
  const am = hasComparable ? resolvedComparison.activeMetrics : activeBranch.metrics;
  const anchor = labCase.anchors.find((a) => a.id === activeBranch.anchorId);
  const deltaStr = (a: number | null, b: number | null, digits = 2, unit = '') => {
    if (!hasComparable || a === null || b === null) return '—';
    const d = a - b;
    return `${d >= 0 ? '+' : ''}${d.toFixed(digits)}${unit}`;
  };

  const lines: string[] = [
    `# FINDU 实验台 · 诊断实验报告`,
    '',
    `- **案例名称**：${labCase.name}`,
    `- **解算模式**：${labCase.mode} (\`GNSS_PMode=${labCase.pmode}\`)`,
    `- **配置文件**：\`${labCase.optPath}\``,
    `- **当前分支**：${activeBranch.name}（共 ${activeBranch.metrics.epochs} 历元，${activeBranch.windowStartUtc ?? '—'} → ${activeBranch.windowEndUtc ?? '—'}）`,
    `- **对照基准**：${refBranch.name}（共 ${refBranch.metrics.epochs} 历元，${refBranch.windowStartUtc ?? '—'} → ${refBranch.windowEndUtc ?? '—'}）`,
    `- **起跑锚点**：${anchor ? `${anchor.file} (Week ${anchor.week}, TOW ${anchor.tow.toFixed(1)}s, ep ${anchor.ep})` : '全时段起跑（无锚点）'}`,
    sameBranch
      ? `- **评估窗口**：${activeBranch.windowStartUtc ?? '—'} → ${activeBranch.windowEndUtc ?? '—'}（单分支基线，共 ${activeBranch.metrics.epochs} 历元）`
      : resolvedComparison
        ? `- **共同匹配窗口**：${resolvedComparison.commonStartUtc ?? '—'} → ${resolvedComparison.commonEndUtc ?? '—'}（同窗匹配 **${resolvedComparison.matchedEpochs}** 历元 · 当前覆盖 ${resolvedComparison.activeTotalEpochs} / 对照覆盖 ${resolvedComparison.compareTotalEpochs}）`
        : `- **共同匹配窗口**：未计算同窗交集（当前 ${activeBranch.metrics.epochs} 历元 / 对照 ${refBranch.metrics.epochs} 历元）`,
    `- **打印时间**：${new Date().toISOString()}`,
    '',
    sameBranch
      ? '## 一、核心生命体征汇总（单分支）'
      : hasComparable
        ? `## 一、核心生命体征同窗对比（${refBranch.name} → ${activeBranch.name}，严格按共同 ${matched} 个 GPST 历元计算）`
        : `## 一、核心生命体征汇总（两分支无重叠 GPST 历元，未做跨窗相减）`,
    '',
    `| 指标 | ${refBranch.name} | ${activeBranch.name} | 同窗变化 Δ |`,
    '|---|---:|---:|---:|',
    `| 固定率 (FIX+HOLD) | ${bm.fixedRatePct.toFixed(1)}% (${bm.fixedEpochs}/${bm.epochs}) | ${am.fixedRatePct.toFixed(1)}% (${am.fixedEpochs}/${am.epochs}) | ${deltaStr(am.fixedRatePct, bm.fixedRatePct, 1, '%')} |`,
    `| Hold 率 | ${bm.holdRatePct.toFixed(1)}% | ${am.holdRatePct.toFixed(1)}% | ${deltaStr(am.holdRatePct, bm.holdRatePct, 1, '%')} |`,
    `| AR Ratio 中位数 | ${fmtNum(bm.medianRatio, 2)} | ${fmtNum(am.medianRatio, 2)} | ${deltaStr(am.medianRatio, bm.medianRatio, 2)} |`,
    `| 伪距验后 RMS | ${fmtNum(bm.rmsP, 3, ' m')} | ${fmtNum(am.rmsP, 3, ' m')} | ${deltaStr(am.rmsP, bm.rmsP, 3, ' m')} |`,
    `| 相位验后 RMS | ${fmtNum(bm.rmsL !== null ? bm.rmsL * 1000 : null, 2, ' mm')} | ${fmtNum(am.rmsL !== null ? am.rmsL * 1000 : null, 2, ' mm')} | ${deltaStr(am.rmsL !== null ? am.rmsL * 1000 : null, bm.rmsL !== null ? bm.rmsL * 1000 : null, 2, ' mm')} |`,
    `| 剔除观测累计 (P / L) | ${bm.totalRejP} / ${bm.totalRejL} | ${am.totalRejP} / ${am.totalRejL} | ${hasComparable ? `${am.totalRejP - bm.totalRejP} / ${am.totalRejL - bm.totalRejL}` : '—'} |`,
    `| 周跳 / 模糊度重置 | ${bm.totalSlipSig} / ${bm.totalAmbReset} | ${am.totalSlipSig} / ${am.totalAmbReset} | ${hasComparable ? `${am.totalSlipSig - bm.totalSlipSig} / ${am.totalAmbReset - bm.totalAmbReset}` : '—'} |`,
  ];

  if (am.enuRms3d !== null || bm.enuRms3d !== null) {
    lines.push(
      `| 3D 定位误差 RMS | ${fmtCm(bm.enuRms3d)} | ${fmtCm(am.enuRms3d)} | ${deltaStr(am.enuRms3d !== null ? am.enuRms3d * 100 : null, bm.enuRms3d !== null ? bm.enuRms3d * 100 : null, 2, ' cm')} |`,
      `| 水平 / 高程 RMS | ${fmtCm(bm.enuRmsH)} / ${fmtCm(bm.enuRmsV)} | ${fmtCm(am.enuRmsH)} / ${fmtCm(am.enuRmsV)} | — |`,
    );
  } else {
    lines.push(
      `| 位置协方差 σ3D 中位数 | ${fmtCm(bm.posSigMedian)} | ${fmtCm(am.posSigMedian)} | ${deltaStr(am.posSigMedian !== null ? am.posSigMedian * 100 : null, bm.posSigMedian !== null ? bm.posSigMedian * 100 : null, 2, ' cm')} |`,
      `| 最大历元速度残差跳变 | ${fmtCm(bm.maxStepJump)} | ${fmtCm(am.maxStepJump)} | ${deltaStr(am.maxStepJump !== null ? am.maxStepJump * 100 : null, bm.maxStepJump !== null ? bm.maxStepJump * 100 : null, 2, ' cm')} |`,
    );
  }
  if (am.atmAcceptPct !== null || bm.atmAcceptPct !== null) {
    lines.push(
      `| 区域电离层采纳率 | ${fmtNum(bm.atmAcceptPct, 1, '%')} | ${fmtNum(am.atmAcceptPct, 1, '%')} | ${deltaStr(am.atmAcceptPct, bm.atmAcceptPct, 1, '%')} |`,
    );
  }

  lines.push(
    '',
    '## 二、施加的干预规则脚本（`--patch`）',
    '',
    '```text',
    activeBranch.patchText.trim() || '# (无原子干预，与基线一致)',
    '```',
  );

  let nextSection = 3;
  const cnSec = (idx: number) => (idx === 3 ? '三' : idx === 4 ? '四' : String(idx));
  if (keyFindings && keyFindings.length > 0) {
    lines.push('', `## ${cnSec(nextSection++)}、关键诊断与因果摘录`, '');
    for (const f of keyFindings) {
      lines.push(`- ${f}`);
    }
  }

  if (activeBranch.cliCommand) {
    lines.push('', `## ${cnSec(nextSection)}、一键复现命令`, '', '```powershell', activeBranch.cliCommand, '```');
  }
  return lines.join('\n') + '\n';
}

/** Generate clean printable HTML medical chart (opens cleanly in browser/print dialog). */
export function buildMedicalReportHtml(markdown: string, title: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // Convert basic markdown headings/tables/code blocks to crisp printable HTML.
  const lines = markdown.split('\n');
  const htmlParts: string[] = [];
  let inCode = false;
  let inTable = false;
  for (const raw of lines) {
    if (raw.startsWith('```')) {
      if (inTable) {
        htmlParts.push('</tbody></table>');
        inTable = false;
      }
      htmlParts.push(inCode ? '</code></pre>' : '<pre><code>');
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      htmlParts.push(`${esc(raw)}\n`);
      continue;
    }
    if (raw.startsWith('|')) {
      if (/^\|\s*---/.test(raw)) continue;
      const cells = raw
        .split('|')
        .slice(1, -1)
        .map((c) => esc(c.trim()));
      if (!inTable) {
        inTable = true;
        htmlParts.push('<table><thead><tr>' + cells.map((c) => `<th>${c}</th>`).join('') + '</tr></thead><tbody>');
      } else {
        htmlParts.push('<tr>' + cells.map((c) => `<td>${c}</td>`).join('') + '</tr>');
      }
      continue;
    }
    if (inTable) {
      htmlParts.push('</tbody></table>');
      inTable = false;
    }
    if (raw.startsWith('# ')) htmlParts.push(`<h1>${esc(raw.slice(2))}</h1>`);
    else if (raw.startsWith('## ')) htmlParts.push(`<h2>${esc(raw.slice(3))}</h2>`);
    else if (raw.startsWith('- ')) {
      const item = esc(raw.slice(2))
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/`([^`]+)`/g, '<code>$1</code>');
      htmlParts.push(`<div class="meta-item">• ${item}</div>`);
    }
  }
  if (inTable) htmlParts.push('</tbody></table>');
  if (inCode) htmlParts.push('</code></pre>');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${esc(title)}</title>
<style>
  body { font-family: "Segoe UI", "Microsoft YaHei", sans-serif; color: #1a2433; background: #fff; max-width: 880px; margin: 28px auto; padding: 0 24px 48px; line-height: 1.6; }
  h1 { font-size: 22px; border-bottom: 2px solid #2b6cb0; padding-bottom: 8px; margin-bottom: 14px; }
  h2 { font-size: 15px; color: #1e4e8c; margin-top: 22px; border-left: 3px solid #2b6cb0; padding-left: 8px; }
  .meta-item { font-size: 13px; margin: 3px 0; }
  table { width: 100%; border-collapse: collapse; margin: 10px 0; font-size: 13px; font-variant-numeric: tabular-nums; }
  th, td { border: 1px solid #d7e0ec; padding: 6px 10px; text-align: left; }
  th { background: #f2f6fb; font-weight: 600; }
  td:not(:first-child), th:not(:first-child) { text-align: right; }
  pre { background: #f6f8fb; border: 1px solid #dce3ee; border-radius: 6px; padding: 10px 12px; font-family: Consolas, monospace; font-size: 12px; overflow-x: auto; }
  code { font-family: Consolas, monospace; background: #f0f4f9; padding: 1px 4px; border-radius: 3px; font-size: 12px; }
  @media print { body { margin: 0; max-width: none; } }
</style>
</head>
<body>${htmlParts.join('\n')}</body>
</html>`;
}
