/**
 * Single Matrix × 4 Medical Lenses Spatio-Temporal Filmstrip (High-DPI Canvas).
 *
 * Keeps massive 300-epoch × 35-sat × 5-freq probe telemetry visually calm and legible:
 *  - Lens 1 (诊察): Health triage + gold base-sat top rail + slip/reset markers + scalpel hatch
 *  - Lens 2 (残差/多路径): Diverging blue↔red heatmap exposing persistent multipath bands
 *  - Lens 3 (AR模糊度): HOLD/FIXED/INSTF/FLO/PAR-excluded lifecycle
 *  - Lens 4 (大气, PPP-RTK): External STEC innovation + 3σ screening + mask_atmo state
 *  - Supports Diff Wavefront (V), Suspect-First sorting, in-place frequency accordion,
 *    hover inline sparkline, and drag-to-select floating scalpel bar.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Tooltip } from 'antd';
import { CaretDownOutlined, CaretRightOutlined, CloseOutlined, ScissorOutlined } from '@ant-design/icons';
import type { LabBranchData, LabMode, LabPatchRule, LabSatFreqSeries, LabSatSummary } from '../../../contracts';
import { extractRuleScale, ruleEpochSpan, ruleMatchesEpoch, ruleShortCaption, ruleTargetsSat } from '../../lab/patch';
import {
  AMB_STATUS_META,
  ATM_STATUS_META,
  SCALE_PRESETS,
  actionByKey,
  decodeCycleSlips,
  decodeObsEvents,
  isPppFamily,
} from '../../lab/registry';
import { palette } from '../../theme';
import { TIMELINE_LEFT_GUTTER, TIMELINE_RIGHT_GUTTER } from './SurgicalTimeline';
import SatelliteMicroProfile from './SatelliteMicroProfile';

export type MatrixLens = 'overview' | 'residual' | 'ar' | 'atmo';
export type ResidualChannel = 'vP' | 'innoP' | 'vL' | 'innoL';
export type MatrixSortMode = 'suspect' | 'sys' | 'el_desc' | 'el_asc';

/** Exact satellite or satellite+frequency selection unit for surgical cuts. */
export interface QuickCutTarget {
  sat: string;
  freq?: number;
  band?: string;
}

export function cycleSecondarySortMode(cur: MatrixSortMode): MatrixSortMode {
  if (cur === 'sys') return 'el_desc';
  if (cur === 'el_desc') return 'el_asc';
  return 'sys';
}

export function secondarySortLabel(cur: MatrixSortMode): string {
  if (cur === 'el_desc') return '仰角 ↓';
  if (cur === 'el_asc') return '仰角 ↑';
  return '按系统';
}

const STATE_NAMES: Record<number, string> = {
  0: '无观测',
  1: '未入解/门控',
  2: '参与浮点',
  3: '抗差降权',
  4: '质控剔除',
  5: '手动屏蔽',
};

const RES_CH_META: Record<ResidualChannel, { label: string; isPhase: boolean; unit: 'm' | 'mm' }> = {
  vP: { label: '码验后 vP', isPhase: false, unit: 'm' },
  innoP: { label: '码验前 innoP', isPhase: false, unit: 'm' },
  vL: { label: '相验后 vL', isPhase: true, unit: 'mm' },
  innoL: { label: '相验前 innoL', isPhase: true, unit: 'mm' },
};

export function extractDragTargets(
  rows: RowDescriptor[],
  rMin: number,
  rMax: number,
  selectedSats: string[],
): QuickCutTarget[] {
  if (!rows.length) return [];
  const lo = Math.max(0, Math.min(rows.length - 1, rMin));
  const hi = Math.max(lo, Math.min(rows.length - 1, rMax));
  if (lo === hi) {
    const single = rows[lo];
    if (!single.freq && selectedSats.includes(single.sat.sat) && selectedSats.length > 1) {
      return selectedSats.map((sat) => ({ sat }));
    }
    return single.freq
      ? [{ sat: single.sat.sat, freq: single.freq.f, band: single.freq.band }]
      : [{ sat: single.sat.sat }];
  }
  const slice = rows.slice(lo, hi + 1);
  const wholeSats = new Set(slice.filter((r) => !r.freq).map((r) => r.sat.sat));
  const seen = new Set<string>();
  const out: QuickCutTarget[] = [];
  for (const r of slice) {
    if (!r.freq) {
      const k = `${r.sat.sat}:*`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push({ sat: r.sat.sat });
      }
    } else if (!wholeSats.has(r.sat.sat)) {
      const k = `${r.sat.sat}:${r.freq.f}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push({ sat: r.sat.sat, freq: r.freq.f, band: r.freq.band });
      }
    }
  }
  return out;
}

function formatTargetsCaption(targets: QuickCutTarget[]): string {
  const uniqueSats = [...new Set(targets.map((t) => t.sat))];
  if (uniqueSats.length === 1) {
    const freqs = targets.filter((t) => t.freq !== undefined);
    if (freqs.length === 1) {
      return `${uniqueSats[0]}:f${freqs[0].freq}${freqs[0].band ? `(${freqs[0].band})` : ''}`;
    }
    if (freqs.length > 1) {
      return `${uniqueSats[0]} · ${freqs.map((t) => `f${t.freq}`).join(',')}`;
    }
    return uniqueSats[0];
  }
  const labels = targets.map((t) => (t.freq !== undefined ? `${t.sat}:f${t.freq}` : t.sat));
  if (labels.length <= 2) return labels.join(', ');
  const allWhole = targets.every((t) => t.freq === undefined);
  return `${labels.slice(0, 2).join(', ')} 等 ${labels.length} ${allWhole ? '星' : '项'}`;
}

export interface RowDescriptor {
  key: string;
  sat: LabSatSummary;
  freq?: LabSatFreqSeries;
  y: number;
  h: number;
}

interface SatelliteMatrixProps {
  mode: LabMode;
  hasAtmoNet: boolean;
  activeData?: LabBranchData | null;
  compareData?: LabBranchData | null;
  rules: LabPatchRule[];
  lens: MatrixLens;
  diffMode: boolean;
  playheadIdx: number;
  selectionRange: [number, number] | null;
  selectedSats: string[];
  selectedTargets?: QuickCutTarget[];
  onSelectedTargetsChange?: (items: QuickCutTarget[]) => void;
  dismissCutSeq?: number;
  /** When embedded inside the unified Satellite Workbench, header controls are hosted in the workbench bar. */
  embedded?: boolean;
  resChannel?: ResidualChannel;
  onResChannelChange?: (ch: ResidualChannel) => void;
  sortMode?: MatrixSortMode;
  onSortModeChange?: (m: MatrixSortMode) => void;
  expandedSats?: Record<string, boolean>;
  onExpandedSatsChange?: (next: Record<string, boolean>) => void;
  onInspectSat?: (sat: string) => void;
  onLensChange: (lens: MatrixLens) => void;
  onDiffModeChange: (diff: boolean) => void;
  onPlayheadChange: (idx: number) => void;
  onSelectionRangeChange: (range: [number, number] | null) => void;
  onSelectedSatsChange: (sats: string[]) => void;
  onQuickCut: (params: {
    actionKey: string;
    targets: string[];
    targetItems?: QuickCutTarget[];
    freq?: number;
    obsPart?: 'P' | 'L';
    scale?: number;
    startIdx: number;
    endIdx: number;
  }) => void;
}

const SAT_ROW_H = 22;
const FREQ_ROW_H = 17;

/** Diverging blue (negative) <- dark neutral -> coral red (positive) color for multipath/residual detection. */
function divergingColor(val: number | null, scale: number): string {
  if (val === null || !Number.isFinite(val)) return 'rgba(18, 25, 38, 0.45)';
  const norm = Math.max(-1, Math.min(1, val / scale));
  const mag = Math.abs(norm);
  if (mag < 0.08) return 'rgba(30, 41, 59, 0.72)';
  if (norm < 0) {
    // Deep cyan-blue for negative bias (classic negative code multipath)
    const r = Math.round(28 + (1 - mag) * 18);
    const g = Math.round(118 + mag * 72);
    const b = Math.round(190 + mag * 65);
    return `rgba(${r}, ${g}, ${b}, ${(0.28 + mag * 0.72).toFixed(2)})`;
  }
  // Warm amber-coral for positive bias
  const r = Math.round(212 + mag * 38);
  const g = Math.round(115 - mag * 32);
  const b = Math.round(86 + (1 - mag) * 32);
  return `rgba(${r}, ${g}, ${b}, ${(0.28 + mag * 0.72).toFixed(2)})`;
}

function stateFill(state: number): string {
  switch (state) {
    case 2:
      return 'rgba(52, 114, 178, 0.42)'; // healthy used
    case 3:
      return 'rgba(242, 184, 87, 0.72)'; // downweighted
    case 4:
      return 'rgba(242, 116, 136, 0.85)'; // rejected outlier
    case 5:
      return 'rgba(104, 118, 140, 0.35)'; // excluded
    case 1:
      return 'rgba(54, 68, 88, 0.35)'; // observed but unused
    default:
      return 'rgba(12, 17, 26, 0.32)'; // absent
  }
}

export default function SatelliteMatrix(props: SatelliteMatrixProps) {
  const {
    mode,
    hasAtmoNet,
    activeData,
    compareData,
    rules,
    lens,
    diffMode,
    playheadIdx,
    selectionRange,
    selectedSats,
    selectedTargets,
    onSelectedTargetsChange,
    dismissCutSeq = 0,
    embedded = false,
    resChannel: controlledResChannel,
    onResChannelChange,
    sortMode: controlledSortMode,
    onSortModeChange,
    expandedSats: controlledExpandedSats,
    onExpandedSatsChange,
    onInspectSat,
    onLensChange,
    onDiffModeChange,
    onPlayheadChange,
    onSelectionRangeChange,
    onSelectedSatsChange,
    onQuickCut,
  } = props;

  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(860);
  const [internalSortMode, setInternalSortMode] = useState<MatrixSortMode>('suspect');
  const [internalResChannel, setInternalResChannel] = useState<ResidualChannel>('vP');
  const sortMode = controlledSortMode ?? internalSortMode;
  const setSortMode = onSortModeChange ?? setInternalSortMode;
  const resChannel = controlledResChannel ?? internalResChannel;
  const setResChannel = onResChannelChange ?? setInternalResChannel;
  const [internalExpandedSats, setInternalExpandedSats] = useState<Record<string, boolean>>({});
  const expandedSats = controlledExpandedSats ?? internalExpandedSats;
  const setExpandedSats = useCallback(
    (updater: Record<string, boolean> | ((prev: Record<string, boolean>) => Record<string, boolean>)) => {
      if (onExpandedSatsChange) {
        const next = typeof updater === 'function' ? updater(expandedSats) : updater;
        onExpandedSatsChange(next);
      } else {
        setInternalExpandedSats(updater);
      }
    },
    [onExpandedSatsChange, expandedSats],
  );
  const [hoverInfo, setHoverInfo] = useState<{
    sat: LabSatSummary;
    freq?: LabSatFreqSeries;
    epIdx: number;
    x: number;
    y: number;
  } | null>(null);
  const [dragBox, setDragBox] = useState<{
    startRowIdx: number;
    endRowIdx: number;
    startIdx: number;
    endIdx: number;
  } | null>(null);
  const [floatingCut, setFloatingCut] = useState<{
    targets: QuickCutTarget[];
    startIdx: number;
    endIdx: number;
    x: number;
    y: number;
    scale: number;
  } | null>(null);
  const [dismissedProfileSat, setDismissedProfileSat] = useState<string | null>(null);

  const epochs = useMemo(() => activeData?.epochs ?? [], [activeData]);
  const n = epochs.length;

  const singleSelectedSat = selectedSats.length === 1 ? selectedSats[0] : null;
  useEffect(() => {
    // Re-open profile automatically when the user picks a different satellite or clears selection
    if (singleSelectedSat !== dismissedProfileSat) {
      setDismissedProfileSat(null);
    }
  }, [singleSelectedSat, dismissedProfileSat]);

  const microProfileSat = useMemo(() => {
    if (!singleSelectedSat || dismissedProfileSat === singleSelectedSat) return null;
    return activeData?.satellites.find((s) => s.sat === singleSelectedSat) ?? null;
  }, [activeData, singleSelectedSat, dismissedProfileSat]);

  const microPreferredFreq = useMemo(() => {
    if (!singleSelectedSat || !selectedTargets?.length) return null;
    const match = selectedTargets.filter((t) => t.sat === singleSelectedSat && t.freq !== undefined);
    return match.length === 1 ? (match[0].freq ?? null) : null;
  }, [singleSelectedSat, selectedTargets]);

  useEffect(() => {
    if (dismissCutSeq > 0) setFloatingCut(null);
  }, [dismissCutSeq]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = Math.floor(entries[0]?.contentRect.width ?? 860);
      if (w > 240) setWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Align compare branch once per compareData identity (used by both Diff Wavefront and Micro-Profile baseline ghosts)
  const compareAlign = useMemo(() => {
    if (!compareData?.epochs.length) return null;
    const satMap = new Map(compareData.satellites.map((s) => [s.sat, s]));
    const towMap = new Map<number, number>();
    compareData.epochs.forEach((e, i) => towMap.set(e.week * 6048000 + Math.round(e.tow * 10), i));
    const idxMap = new Int32Array(epochs.length);
    for (let i = 0; i < epochs.length; i++) {
      const e = epochs[i];
      idxMap[i] = towMap.get(e.week * 6048000 + Math.round(e.tow * 10)) ?? -1;
    }
    return { satMap, idxMap };
  }, [compareData, epochs]);
  const compareIndexMap = diffMode ? compareAlign : null;

  // Count per-satellite actual diff hits when `差异波阵面 (V)` is active so changed sats float to top
  const diffStats = useMemo(() => {
    if (!diffMode || !compareIndexMap || !activeData?.satellites.length) {
      return { perSat: new Map<string, number>(), totalHits: 0 };
    }
    const perSat = new Map<string, number>();
    let totalHits = 0;
    for (const sat of activeData.satellites) {
      const cmpSat = compareIndexMap.satMap.get(sat.sat);
      let hits = 0;
      for (let i = 0; i < n; i++) {
        const ci = compareIndexMap.idxMap[i];
        if (ci < 0) continue;
        const stA = sat.state[i] ?? 0;
        const stB = cmpSat?.state[ci] ?? 0;
        const arA = sat.arSt[i] ?? 0;
        const arB = cmpSat?.arSt[ci] ?? 0;
        const vpA = sat.vP[i];
        const vpB = cmpSat?.vP[ci] ?? null;
        const vlA = sat.vL[i];
        const vlB = cmpSat?.vL[ci] ?? null;
        if (
          stA !== stB ||
          arA >= 5 !== arB >= 5 ||
          (vpA !== null && vpB !== null && Math.abs(vpA - vpB) > 0.35) ||
          (vlA !== null && vlB !== null && Math.abs(vlA - vlB) > 0.004)
        ) {
          hits++;
        }
      }
      if (hits > 0) {
        perSat.set(sat.sat, hits);
        totalHits += hits;
      }
    }
    return { perSat, totalHits };
  }, [diffMode, compareIndexMap, activeData, n]);

  // Build context-aware, zero-ghost sorted satellite list:
  //  - Drops completely empty satellites (`state.every(s => s === 0)`)
  //  - In `suspect` mode: sorts by stable window-level anomaly score (and diff hits in diffMode) WITHOUT depending
  //    on `selectionRange` or `playheadIdx`, so rows NEVER jump or re-shuffle while scrubbing or marquee-selecting!
  const sortedSats = useMemo(() => {
    const raw = (activeData?.satellites ?? []).filter((s) => s.state.some((st) => st > 0));
    if (sortMode === 'sys') {
      return [...raw].sort((a, b) => a.sys.localeCompare(b.sys) || b.meanEl - a.meanEl || a.sat.localeCompare(b.sat));
    }
    if (sortMode === 'el_desc') {
      return [...raw].sort((a, b) => b.meanEl - a.meanEl || a.sat.localeCompare(b.sat));
    }
    if (sortMode === 'el_asc') {
      return [...raw].sort((a, b) => a.meanEl - b.meanEl || a.sat.localeCompare(b.sat));
    }

    const scoreSat = (s: LabSatSummary) => {
      const participatedGlobal =
        s.baseCount > 0 ||
        s.arFixPct > 0 ||
        s.state.some((st) => st === 2 || st === 3) ||
        s.vP.some((v) => v !== null) ||
        s.vL.some((v) => v !== null);
      const diffHits = diffMode ? (diffStats.perSat.get(s.sat) ?? 0) : 0;
      // Tier: 2 = has diff hits (in diffMode), 1 = participated in solver, 0 = gated/unused
      const tier = diffMode && diffHits > 0 ? 2 : participatedGlobal ? 1 : 0;
      return { tier, diffHits, effectiveScore: s.suspectScore };
    };

    const meta = new Map(raw.map((s) => [s.sat, scoreSat(s)]));
    return [...raw].sort((a, b) => {
      const ma = meta.get(a.sat)!;
      const mb = meta.get(b.sat)!;
      return (
        mb.tier - ma.tier ||
        mb.diffHits - ma.diffHits ||
        mb.effectiveScore - ma.effectiveScore ||
        b.meanEl - a.meanEl ||
        a.sat.localeCompare(b.sat)
      );
    });
  }, [activeData, sortMode, diffMode, diffStats]);

  // Build visible flattened row descriptors (including accordion-expanded frequency rows)
  const rows = useMemo<RowDescriptor[]>(() => {
    const out: RowDescriptor[] = [];
    let y = 0;
    for (const sat of sortedSats) {
      out.push({ key: sat.sat, sat, y, h: SAT_ROW_H });
      y += SAT_ROW_H;
      if (expandedSats[sat.sat]) {
        for (const freq of sat.freqs) {
          out.push({ key: `${sat.sat}:${freq.f}`, sat, freq, y, h: FREQ_ROW_H });
          y += FREQ_ROW_H;
        }
      }
    }
    return out;
  }, [sortedSats, expandedSats]);

  const totalH = Math.max(
    90,
    rows.reduce((acc, r) => acc + r.h, 0),
  );
  const plotW = Math.max(120, width - TIMELINE_LEFT_GUTTER - TIMELINE_RIGHT_GUTTER);
  const cellW = n > 0 ? plotW / n : 4;

  const clientXToIdx = useCallback(
    (clientX: number) => {
      const el = canvasRef.current;
      if (!el || n <= 0) return 0;
      const rect = el.getBoundingClientRect();
      const rel = clientX - rect.left - TIMELINE_LEFT_GUTTER;
      const frac = Math.max(0, Math.min(1, rel / Math.max(1, plotW)));
      return Math.min(n - 1, Math.max(0, Math.floor(frac * n)));
    },
    [n, plotW],
  );

  const clientYToRowIdx = useCallback(
    (clientY: number) => {
      const el = canvasRef.current;
      if (!el || rows.length === 0) return 0;
      const rect = el.getBoundingClientRect();
      const relY = clientY - rect.top;
      for (let i = 0; i < rows.length; i++) {
        if (relY >= rows[i].y && relY < rows[i].y + rows[i].h) return i;
      }
      return relY < 0 ? 0 : rows.length - 1;
    },
    [rows],
  );

  // Render high-DPI Canvas Matrix
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = totalH * dpr;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${totalH}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, totalH);

    // Subtle alternating row backing
    rows.forEach((row, rIdx) => {
      const isSelected = !row.freq && selectedSats.includes(row.sat.sat);
      if (isSelected) {
        ctx.fillStyle = 'rgba(91, 157, 255, 0.13)';
        ctx.fillRect(0, row.y, width, row.h);
      } else if (row.freq) {
        ctx.fillStyle = 'rgba(12, 18, 28, 0.72)';
        ctx.fillRect(0, row.y, width, row.h);
      } else if (rIdx % 2 === 1) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.014)';
        ctx.fillRect(0, row.y, width, row.h);
      }
      ctx.fillStyle = 'rgba(148, 174, 212, 0.06)';
      ctx.fillRect(0, row.y + row.h - 1, width, 1);
    });

    if (n === 0) return;

    const resScale = resChannel === 'vL' || resChannel === 'innoL' ? 0.025 : 2.5;

    for (const row of rows) {
      const { sat, freq, y, h } = row;
      const cmpSat = compareIndexMap?.satMap.get(sat.sat);
      const cmpFreq = freq && cmpSat ? cmpSat.freqs.find((ff) => ff.f === freq.f) : undefined;

      const padY = freq ? 2 : 3;
      const cellH = h - padY * 2;

      for (let i = 0; i < n; i++) {
        const x = TIMELINE_LEFT_GUTTER + i * cellW;
        const cw = Math.max(1.2, cellW - (cellW > 4 ? 0.6 : 0));

        // Diff Wavefront Mode (V): highlight ONLY meaningful divergence vs baseline!
        if (diffMode && compareIndexMap) {
          const ci = compareIndexMap.idxMap[i];
          if (ci < 0 || !cmpSat) {
            ctx.fillStyle = 'rgba(22, 31, 46, 0.35)';
            ctx.fillRect(x, y + padY, cw, cellH);
            continue;
          }
          const curSt = freq ? freq.state[i] : sat.state[i];
          const oldSt = cmpFreq ? cmpFreq.state[ci] : cmpSat.state[ci];
          const curAr = freq ? freq.arSt[i] : sat.arSt[i];
          const oldAr = cmpFreq ? cmpFreq.arSt[ci] : cmpSat.arSt[ci];
          const curBase = freq ? freq.isBase[i] : sat.isBase[i];
          const oldBase = cmpFreq ? cmpFreq.isBase[ci] : cmpSat.isBase[ci];
          const curVp = freq ? freq.vP[i] : sat.vP[i];
          const oldVp = cmpFreq ? cmpFreq.vP[ci] : cmpSat.vP[ci];
          const curVl = freq ? freq.vL[i] : sat.vL[i];
          const oldVl = cmpFreq ? cmpFreq.vL[ci] : cmpSat.vL[ci];

          let color = 'rgba(18, 25, 38, 0.38)'; // quiet below noise floor
          if (curBase !== oldBase) {
            color = 'rgba(91, 157, 255, 0.85)'; // ref sat structural switch
          } else if (curAr >= 5 && oldAr < 5) {
            color = 'rgba(56, 217, 169, 0.85)'; // rescued to fixed!
          } else if (curAr < 5 && oldAr >= 5) {
            color = 'rgba(242, 116, 136, 0.85)'; // lost fix
          } else if (curSt !== oldSt) {
            const better = (oldSt === 4 && curSt === 2) || (oldSt === 3 && curSt === 2);
            color = better ? 'rgba(56, 217, 169, 0.72)' : 'rgba(242, 184, 87, 0.78)';
          } else if (curVl !== null && oldVl !== null && Math.abs(Math.abs(curVl) - Math.abs(oldVl)) > 0.004) {
            color = Math.abs(curVl) < Math.abs(oldVl) ? 'rgba(56, 217, 169, 0.52)' : 'rgba(242, 116, 136, 0.58)';
          } else if (curVp !== null && oldVp !== null && Math.abs(Math.abs(curVp) - Math.abs(oldVp)) > 0.4) {
            color = Math.abs(curVp) < Math.abs(oldVp) ? 'rgba(56, 217, 169, 0.45)' : 'rgba(242, 116, 136, 0.52)';
          }
          ctx.fillStyle = color;
          ctx.fillRect(x, y + padY, cw, cellH);
          continue;
        }

        // Standard 4 Medical Lenses
        if (lens === 'overview') {
          const st = freq ? freq.state[i] : sat.state[i];
          ctx.fillStyle = stateFill(st);
          ctx.fillRect(x, y + padY, cw, cellH);

          // Gold top hairline for Reference Satellite (P/L/AR)
          const isBase = freq ? freq.isBase[i] : sat.isBase[i];
          if (isBase > 0) {
            ctx.fillStyle = '#ffd27a';
            ctx.fillRect(x, y + 1, cw, 2.5);
          }
          // Violet vertical tick for Cycle Slip
          const cs = freq ? freq.cs[i] : sat.cs[i];
          if (cs > 0) {
            ctx.fillStyle = '#c8a8ff';
            ctx.fillRect(x + cw * 0.25, y + padY, Math.max(1.8, cw * 0.5), cellH);
          }
          // Coral center dot for Ambiguity Reset
          const rst = freq ? freq.rst[i] : sat.rst[i];
          if (rst > 0) {
            ctx.fillStyle = '#ff6b81';
            ctx.fillRect(x + cw * 0.2, y + h / 2 - 2, Math.max(2.2, cw * 0.6), 4);
          }
        } else if (lens === 'residual') {
          const val = freq
            ? resChannel === 'vP'
              ? freq.vP[i]
              : resChannel === 'innoP'
                ? freq.innoP[i]
                : resChannel === 'vL'
                  ? freq.vL[i]
                  : freq.innoL[i]
            : resChannel === 'vP'
              ? sat.vP[i]
              : resChannel === 'innoP'
                ? sat.innoP[i]
                : resChannel === 'vL'
                  ? sat.vL[i]
                  : sat.innoL[i];
          ctx.fillStyle = divergingColor(val, resScale);
          ctx.fillRect(x, y + padY, cw, cellH);
          const isBase = freq ? freq.isBase[i] : sat.isBase[i];
          if (isBase > 0) {
            ctx.fillStyle = 'rgba(255, 210, 122, 0.75)';
            ctx.fillRect(x, y + 1, cw, 2);
          }
        } else if (lens === 'ar') {
          const st = freq ? freq.arSt[i] : sat.arSt[i];
          const inSub = freq ? freq.arInSub[i] : sat.arInSub[i];
          const isBase = freq ? freq.isBase[i] : sat.isBase[i];
          if (isBase & 4) {
            ctx.fillStyle = 'rgba(255, 210, 122, 0.42)';
            ctx.fillRect(x, y + padY, cw, cellH);
          } else if (st > 0) {
            ctx.fillStyle = AMB_STATUS_META[st]?.color ?? '#52627b';
            ctx.globalAlpha = st >= 5 ? 0.82 : inSub === 0 ? 0.85 : 0.42;
            ctx.fillRect(x, y + padY, cw, cellH);
            ctx.globalAlpha = 1;
            // Coral underline when excluded from best PAR subset while trying to fix
            if (st < 5 && inSub === 0) {
              ctx.fillStyle = '#f27488';
              ctx.fillRect(x, y + h - 3.5, cw, 2);
            }
          } else {
            ctx.fillStyle = 'rgba(15, 21, 32, 0.35)';
            ctx.fillRect(x, y + padY, cw, cellH);
          }
        } else if (lens === 'atmo') {
          const ast = sat.atmSt[i];
          const role = sat.atmRole[i];
          if (role === 2) {
            ctx.fillStyle = 'rgba(255, 210, 122, 0.45)';
            ctx.fillRect(x, y + padY, cw, cellH);
          } else if (ast === 4) {
            ctx.fillStyle = 'rgba(180, 154, 245, 0.65)';
            ctx.fillRect(x, y + padY, cw, cellH);
          } else if (ast === 2) {
            ctx.fillStyle = 'rgba(242, 116, 136, 0.88)';
            ctx.fillRect(x, y + padY, cw, cellH);
          } else if (ast === 1) {
            ctx.fillStyle = divergingColor(sat.atmInno[i], 0.35);
            ctx.fillRect(x, y + padY, cw, cellH);
          } else {
            ctx.fillStyle = 'rgba(20, 28, 42, 0.4)';
            ctx.fillRect(x, y + padY, cw, cellH);
          }
        }
      }

      // Action-colored dashed surgical cut-zone frames directly inside targeted (sat/freq × time-window) rows
      const rowRules = rules.filter((r) => ruleTargetsSat(r, sat.sat, freq?.f));
      for (const rule of rowRules) {
        const span = ruleEpochSpan(rule, epochs);
        if (!span) continue;
        const def = actionByKey(rule.actionKey);
        const x1 = TIMELINE_LEFT_GUTTER + span.startIdx * cellW;
        const x2 = TIMELINE_LEFT_GUTTER + (span.endIdx + 1) * cellW;
        const bw = Math.max(4, x2 - x1);
        ctx.save();
        ctx.globalAlpha = rule.enabled ? 0.95 : 0.34;
        if (def.timing === 'impulse') {
          const cx = TIMELINE_LEFT_GUTTER + (span.startIdx + 0.5) * cellW;
          ctx.strokeStyle = def.color;
          ctx.lineWidth = 1.6;
          ctx.setLineDash([2, 2]);
          ctx.beginPath();
          ctx.moveTo(cx, y + 1);
          ctx.lineTo(cx, y + h - 1);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = def.color;
          ctx.beginPath();
          ctx.moveTo(cx, y + 1);
          ctx.lineTo(cx + 3.5, y + 4.5);
          ctx.lineTo(cx, y + 8);
          ctx.lineTo(cx - 3.5, y + 4.5);
          ctx.closePath();
          ctx.fill();
        } else {
          ctx.fillStyle = `${def.color}1c`;
          ctx.fillRect(x1, y + 1.5, bw, h - 3);
          ctx.strokeStyle = def.color;
          ctx.lineWidth = 1.25;
          ctx.setLineDash(rule.enabled ? [4, 2.5] : [2, 3]);
          ctx.strokeRect(x1 + 0.5, y + 1.5, Math.max(3, bw - 1), h - 3);
          ctx.setLineDash([]);
          if (bw >= 30 && rule.enabled) {
            const sc = extractRuleScale(rule);
            const tag = sc !== null ? `×${sc}` : def.shortLabel;
            ctx.font = '600 9px "Cascadia Mono", Consolas, sans-serif';
            const tw = ctx.measureText(tag).width + 6;
            if (tw < bw - 2) {
              ctx.fillStyle = 'rgba(10, 15, 24, 0.84)';
              ctx.fillRect(x1 + 2, y + 2.5, tw, 11);
              ctx.fillStyle = def.color;
              ctx.textAlign = 'left';
              ctx.textBaseline = 'middle';
              ctx.fillText(tag, x1 + 5, y + 8);
            }
          }
        }
        ctx.restore();
      }
    }

    // Selection highlight:
    //  - When specific satellite(s) are selected, highlight ONLY those satellite rows (with faint vertical guides)
    //    so unselected satellites NEVER look mistakenly selected!
    //  - Only when no specific satellite is selected (global I/O time range) highlight the full-height column.
    if (selectionRange && !dragBox) {
      const x1 = TIMELINE_LEFT_GUTTER + Math.min(...selectionRange) * cellW;
      const x2 = TIMELINE_LEFT_GUTTER + (Math.max(...selectionRange) + 1) * cellW;
      const bw = Math.max(4, x2 - x1);
      if (selectedSats.length > 0) {
        // Faint vertical time alignment hairlines across unselected rows
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = 'rgba(94, 200, 229, 0.25)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x1 + 0.5, 0);
        ctx.lineTo(x1 + 0.5, totalH);
        ctx.moveTo(x1 + bw - 0.5, 0);
        ctx.lineTo(x1 + bw - 0.5, totalH);
        ctx.stroke();
        ctx.restore();

        // Crisp cyan targeted boxes ONLY on the selected satellite / exact frequency sub-row(s)
        const exactTargets =
          floatingCut?.targets ?? (selectedTargets && selectedTargets.length > 0 ? selectedTargets : undefined);
        const exactWhole = exactTargets
          ? new Set(exactTargets.filter((t) => t.freq === undefined).map((t) => t.sat))
          : null;
        const exactFreqs = exactTargets
          ? new Set(exactTargets.filter((t) => t.freq !== undefined).map((t) => `${t.sat}:${t.freq}`))
          : null;
        const selSet = new Set(selectedSats);
        for (const r of rows) {
          const hit = exactTargets
            ? r.freq
              ? Boolean(exactFreqs?.has(`${r.sat.sat}:${r.freq.f}`))
              : Boolean(exactWhole?.has(r.sat.sat))
            : !r.freq && selSet.has(r.sat.sat);
          if (!hit) continue;
          ctx.fillStyle = 'rgba(94, 200, 229, 0.22)';
          ctx.fillRect(x1, r.y + 1, bw, r.h - 2);
          ctx.strokeStyle = '#5ec8e5';
          ctx.lineWidth = 1.6;
          ctx.strokeRect(x1 + 0.5, r.y + 1.5, Math.max(3, bw - 1), r.h - 3);
        }
      } else {
        ctx.fillStyle = 'rgba(91, 157, 255, 0.10)';
        ctx.fillRect(x1, 0, bw, totalH);
        ctx.strokeStyle = 'rgba(91, 157, 255, 0.45)';
        ctx.lineWidth = 1;
        ctx.strokeRect(x1 + 0.5, 0.5, Math.max(3, bw - 1), totalH - 1);
      }
    }

    // Active 2D marquee drag highlight spanning [minRow..maxRow] x [startIdx..endIdx]
    if (dragBox && rows.length > 0) {
      const rMin = Math.max(0, Math.min(rows.length - 1, Math.min(dragBox.startRowIdx, dragBox.endRowIdx)));
      const rMax = Math.max(0, Math.min(rows.length - 1, Math.max(dragBox.startRowIdx, dragBox.endRowIdx)));
      const yTop = rows[rMin].y + 1;
      const yBot = rows[rMax].y + rows[rMax].h - 1;
      const x1 = TIMELINE_LEFT_GUTTER + Math.min(dragBox.startIdx, dragBox.endIdx) * cellW;
      const x2 = TIMELINE_LEFT_GUTTER + (Math.max(dragBox.startIdx, dragBox.endIdx) + 1) * cellW;
      ctx.fillStyle = 'rgba(94, 200, 229, 0.24)';
      ctx.fillRect(x1, yTop, Math.max(4, x2 - x1), Math.max(4, yBot - yTop));
      ctx.strokeStyle = '#6fe3ff';
      ctx.lineWidth = 1.6;
      ctx.strokeRect(x1 + 0.5, yTop + 0.5, Math.max(3, x2 - x1 - 1), Math.max(3, yBot - yTop - 1));
    }

    // Playhead laser line
    const px = TIMELINE_LEFT_GUTTER + (Math.max(0, Math.min(n - 1, playheadIdx)) + 0.5) * cellW;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, totalH);
    ctx.stroke();
  }, [
    width,
    totalH,
    plotW,
    cellW,
    n,
    rows,
    epochs,
    rules,
    lens,
    resChannel,
    diffMode,
    compareIndexMap,
    playheadIdx,
    selectionRange,
    selectedSats,
    selectedTargets,
    dragBox,
    floatingCut,
  ]);

  // Finish 2D drag-to-select (1 or multiple satellites x epoch range) -> open compact Floating Scalpel Bar!
  useEffect(() => {
    if (!dragBox) return;
    const cancelBox = () => setDragBox(null);
    const onMove = (e: PointerEvent) => {
      if ((e.buttons & 1) === 0) {
        cancelBox();
        return;
      }
      const idx = clientXToIdx(e.clientX);
      const rIdx = clientYToRowIdx(e.clientY);
      setDragBox((prev) => (prev ? { ...prev, endIdx: idx, endRowIdx: rIdx } : null));
    };
    const onUp = (e: PointerEvent) => {
      const endIdx = clientXToIdx(e.clientX);
      const endRowIdx = clientYToRowIdx(e.clientY);
      const s = Math.min(dragBox.startIdx, endIdx);
      const en = Math.max(dragBox.startIdx, endIdx);
      const rMin = Math.max(0, Math.min(rows.length - 1, Math.min(dragBox.startRowIdx, endRowIdx)));
      const rMax = Math.max(0, Math.min(rows.length - 1, Math.max(dragBox.startRowIdx, endRowIdx)));
      onPlayheadChange(endIdx);
      if ((en - s >= 1 || rMax > rMin || e.shiftKey) && rows.length > 0) {
        onSelectionRangeChange([s, en]);
        const targetItems = extractDragTargets(rows, rMin, rMax, selectedSats);
        const uniqueSats = [...new Set(targetItems.map((t) => t.sat))];
        onSelectedSatsChange(uniqueSats);
        onSelectedTargetsChange?.(targetItems);
        const rect = wrapRef.current?.getBoundingClientRect();
        const relX = rect ? e.clientX - rect.left : TIMELINE_LEFT_GUTTER + 120;
        const botY = rows[rMax].y + rows[rMax].h;
        const topY = rows[rMin].y;
        const popY = botY + 96 > totalH && topY > 92 ? topY - 88 : botY + 6;
        setFloatingCut({
          targets: targetItems,
          startIdx: s,
          endIdx: en,
          x: Math.min(width - 410, Math.max(TIMELINE_LEFT_GUTTER + 8, relX - 120)),
          y: Math.max(8, popY),
          scale: 25,
        });
      }
      setDragBox(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancelBox();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', cancelBox);
    window.addEventListener('blur', cancelBox);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', cancelBox);
      window.removeEventListener('blur', cancelBox);
      window.removeEventListener('keydown', onKey);
    };
  }, [
    dragBox,
    rows,
    totalH,
    clientXToIdx,
    clientYToRowIdx,
    onPlayheadChange,
    onSelectionRangeChange,
    onSelectedSatsChange,
    onSelectedTargetsChange,
    selectedSats,
    width,
  ]);

  const toggleSatSelect = (sat: string, e: React.MouseEvent) => {
    let next: string[];
    if (e.ctrlKey || e.metaKey) {
      next = selectedSats.includes(sat) ? selectedSats.filter((s) => s !== sat) : [...selectedSats, sat];
    } else if (e.shiftKey && selectedSats.length > 0) {
      const all = sortedSats.map((s) => s.sat);
      const a = all.indexOf(selectedSats[selectedSats.length - 1]);
      const b = all.indexOf(sat);
      if (a >= 0 && b >= 0) {
        const slice = all.slice(Math.min(a, b), Math.max(a, b) + 1);
        next = [...new Set([...selectedSats, ...slice])];
      } else {
        next = [sat];
      }
    } else {
      next = selectedSats.length === 1 && selectedSats[0] === sat ? [] : [sat];
    }
    onSelectedSatsChange(next);
    onSelectedTargetsChange?.(next.map((s) => ({ sat: s })));
  };

  // Lens-matched inline hover sparkline SVG
  const sparklineSvg = useMemo(() => {
    if (!hoverInfo || n < 2) return null;
    const { sat, freq } = hoverInfo;
    const series: (number | null)[] =
      lens === 'atmo'
        ? sat.atmInno
        : lens === 'ar'
          ? freq
            ? freq.arFrac
            : sat.arFrac
          : lens === 'residual'
            ? resChannel === 'vL'
              ? freq
                ? freq.vL
                : sat.vL
              : resChannel === 'innoL'
                ? freq
                  ? freq.innoL
                  : sat.innoL
                : resChannel === 'innoP'
                  ? freq
                    ? freq.innoP
                    : sat.innoP
                  : freq
                    ? freq.vP
                    : sat.vP
            : freq
              ? freq.vP
              : sat.vP;
    const w = 236;
    const h = 30;
    const valid = series.filter((v): v is number => v !== null && Number.isFinite(v));
    if (!valid.length) return null;
    const maxAbs = Math.max(lens === 'ar' ? 0.5 : 0.005, ...valid.map((v) => Math.abs(v)));
    const pts: string[] = [];
    for (let i = 0; i < series.length; i++) {
      const v = series[i];
      if (v === null) continue;
      const x = (i / Math.max(1, series.length - 1)) * w;
      const y = h / 2 - (v / maxAbs) * (h / 2 - 2);
      pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    }
    const hx = (hoverInfo.epIdx / Math.max(1, series.length - 1)) * w;
    const stroke = lens === 'ar' ? '#38d9a9' : lens === 'atmo' ? '#5ec8e5' : palette.primary;
    return (
      <svg width={w} height={h} className="lab-sparkline">
        <line x1={0} y1={h / 2} x2={w} y2={h / 2} stroke="rgba(148,174,212,0.22)" strokeDasharray="2 2" />
        <polyline fill="none" stroke={stroke} strokeWidth={1.4} points={pts.join(' ')} />
        <line x1={hx} y1={0} x2={hx} y2={h} stroke="#ffffff" strokeWidth={1.2} strokeOpacity={0.75} />
      </svg>
    );
  }, [hoverInfo, n, lens, resChannel]);

  const showAtmoLens = isPppFamily(mode) && hasAtmoNet;

  return (
    <div className={embedded ? 'lab-matrix-embedded' : 'lab-matrix-card'} ref={wrapRef}>
      {/* Standalone header only when not hosted inside unified SatelliteWorkbench */}
      {!embedded && (
        <div className="lab-matrix-head">
          <div className="lab-lens-group">
            {(
              [
                ['overview', '1', '总览'],
                ['residual', '2', '残差/多路径'],
                ['ar', '3', 'AR模糊度'],
                ...(showAtmoLens ? [['atmo', '4', '大气约束']] : []),
              ] as [MatrixLens, string, string][]
            ).map(([id, key, label]) => (
              <button
                key={id}
                type="button"
                className={`lab-lens-pill ${lens === id && !diffMode ? 'active' : ''}`}
                onClick={() => {
                  onDiffModeChange(false);
                  onLensChange(id);
                }}
              >
                <kbd>{key}</kbd>
                {label}
              </button>
            ))}

            {lens === 'residual' && !diffMode && (
              <div className="lab-sub-pills">
                {(
                  [
                    ['vP', '码验后'],
                    ['innoP', '码验前'],
                    ['vL', '相验后'],
                    ['innoL', '相验前'],
                  ] as [ResidualChannel, string][]
                ).map(([ch, lb]) => (
                  <button
                    key={ch}
                    type="button"
                    className={`lab-mini-pill ${resChannel === ch ? 'active' : ''}`}
                    onClick={() => setResChannel(ch)}
                  >
                    {lb}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="lab-matrix-right">
            {compareData && (
              <Tooltip title="切换 分支 − 基线 差异波阵面 (快捷键 V)">
                <button
                  type="button"
                  className={`lab-lens-pill diff ${diffMode ? 'active' : ''}`}
                  onClick={() => onDiffModeChange(!diffMode)}
                >
                  <kbd>V</kbd> 差异波阵面
                </button>
              </Tooltip>
            )}
            <div className="lab-sub-pills">
              <button
                type="button"
                className={`lab-mini-pill ${sortMode === 'suspect' ? 'active' : ''}`}
                onClick={() => setSortMode('suspect')}
              >
                异常优先
              </button>
              <button
                type="button"
                className={`lab-mini-pill ${sortMode !== 'suspect' ? 'active' : ''}`}
                onClick={() => setSortMode(cycleSecondarySortMode(sortMode))}
              >
                {secondarySortLabel(sortMode)}
              </button>
            </div>
            {selectedSats.length > 0 && (
              <span className="lab-selected-badge">
                已选 {selectedSats.join(',')} · 按 <kbd>X</kbd>屏蔽 <kbd>D</kbd>降权 <kbd>B</kbd>禁参
                <button type="button" onClick={() => onSelectedSatsChange([])}>
                  <CloseOutlined />
                </button>
              </span>
            )}
          </div>
        </div>
      )}

      {/* Scrollable Satellite Filmstrip */}
      <div className="lab-matrix-scroll">
        {diffMode && compareData && diffStats.totalHits === 0 && n > 0 && (
          <div className="lab-diff-empty-banner">
            <span>当前窗口与对照分支无卫星级差异</span>
            <button type="button" onClick={() => onDiffModeChange(false)}>
              切回常规视图 (V)
            </button>
          </div>
        )}
        <div className="lab-matrix-stage" style={{ height: totalH }}>
          {/* Left Interactive Gutter (Satellite labels + accordion expand + suspect pill) */}
          <div className="lab-matrix-gutter" style={{ width: TIMELINE_LEFT_GUTTER }}>
            {rows.map((row) => {
              if (row.freq) {
                return (
                  <div
                    key={row.key}
                    className="lab-gutter-freq"
                    style={{ height: row.h }}
                    title={`${row.sat.sat} 频点 f${row.freq.f} (${row.freq.band})`}
                  >
                    <span className="lab-freq-tag">
                      f{row.freq.f} {row.freq.band}
                    </span>
                  </div>
                );
              }
              const expanded = Boolean(expandedSats[row.sat.sat]);
              const isSelected = selectedSats.includes(row.sat.sat);
              const curPlayIdx = Math.min(n - 1, Math.max(0, playheadIdx));
              const isBaseNow = (row.sat.isBase[curPlayIdx] ?? 0) > 0;
              const curElRaw = row.sat.el[curPlayIdx];
              const displayEl =
                curElRaw != null && curElRaw > 0
                  ? Math.round(curElRaw)
                  : row.sat.meanEl > 0
                    ? Math.round(row.sat.meanEl)
                    : null;
              const elTitle =
                curElRaw != null && curElRaw > 0
                  ? `当前仰角 ${Math.round(curElRaw)}°${row.sat.meanEl > 0 ? `（窗均 ${Math.round(row.sat.meanEl)}°）` : ''}`
                  : row.sat.meanEl > 0
                    ? `窗均仰角 ${Math.round(row.sat.meanEl)}°（当前历元无有效几何）`
                    : '仰角未解算';
              return (
                <div
                  key={row.key}
                  className={`lab-gutter-sat ${isSelected ? 'selected' : ''}`}
                  style={{ height: row.h }}
                  onClick={(e) => toggleSatSelect(row.sat.sat, e)}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    onInspectSat?.(row.sat.sat);
                  }}
                  title={`${row.sat.sat} · ${elTitle}${onInspectSat ? ' · 双击进入当历元切片精检' : ''}`}
                >
                  <button
                    type="button"
                    className="lab-expand-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      setExpandedSats((prev) => ({ ...prev, [row.sat.sat]: !prev[row.sat.sat] }));
                    }}
                    title="原地展开/收起频点子行"
                  >
                    {expanded ? <CaretDownOutlined /> : <CaretRightOutlined />}
                  </button>
                  <span className={`lab-sat-prn sys-${row.sat.sys.toLowerCase()}`}>{row.sat.sat}</span>
                  {isBaseNow && (
                    <span className="lab-base-star" title="当前历元担任参考星">
                      ★
                    </span>
                  )}
                  <span className="lab-sat-el">{displayEl != null ? `${displayEl}°` : '—'}</span>
                  {row.sat.suspectScore >= 12 && (
                    <span
                      className="lab-suspect-dot"
                      title={`异常度 ${row.sat.suspectScore.toFixed(0)} · 剔${row.sat.rejCount} 降${row.sat.downCount} 跳${row.sat.slipCount}`}
                    />
                  )}
                </div>
              );
            })}
          </div>

          {/* High-DPI Matrix Canvas */}
          <canvas
            ref={canvasRef}
            className="lab-matrix-canvas"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              const rect = canvasRef.current?.getBoundingClientRect();
              if (!rect || n === 0) return;
              const relX = e.clientX - rect.left;
              if (relX < TIMELINE_LEFT_GUTTER) return;
              const relY = e.clientY - rect.top;
              const rowIdx = rows.findIndex((r) => relY >= r.y && relY < r.y + r.h);
              if (rowIdx < 0) return;
              const idx = clientXToIdx(e.clientX);
              setFloatingCut(null);
              setDragBox({
                startRowIdx: rowIdx,
                endRowIdx: rowIdx,
                startIdx: idx,
                endIdx: idx,
              });
            }}
            onPointerMove={(e) => {
              const rect = canvasRef.current?.getBoundingClientRect();
              if (!rect || n === 0) return;
              const relX = e.clientX - rect.left;
              if (relX < TIMELINE_LEFT_GUTTER) {
                setHoverInfo(null);
                return;
              }
              const relY = e.clientY - rect.top;
              const row = rows.find((r) => relY >= r.y && relY < r.y + r.h);
              if (!row) {
                setHoverInfo(null);
                return;
              }
              setHoverInfo({
                sat: row.sat,
                freq: row.freq,
                epIdx: clientXToIdx(e.clientX),
                x: Math.min(width - 282, Math.max(TIMELINE_LEFT_GUTTER + 10, relX + 14)),
                y: Math.max(4, Math.min(totalH - 116, row.y - 8)),
              });
            }}
            onPointerLeave={() => setHoverInfo(null)}
          />

          {/* Lens-Aware Hover Lens with Crisp Typography & Matching Sparkline */}
          {hoverInfo && !dragBox && !floatingCut && (
            <div className="lab-matrix-hover" style={{ left: hoverInfo.x, top: hoverInfo.y }}>
              {(() => {
                const { sat, freq, epIdx: hi } = hoverInfo;
                const el = sat.el[hi];
                const az = sat.az?.[hi];
                const snr = freq ? freq.snr[hi] : sat.snr[hi];
                const st = freq ? freq.state[hi] : sat.state[hi];
                const isBaseMask = freq ? (freq.isBase[hi] ?? 0) : (sat.isBase[hi] ?? 0);
                const isBase = isBaseMask > 0;
                const isArDiffBase = (isBaseMask & 8) !== 0 && (isBaseMask & 7) === 0;
                const isArEx = (freq ? freq.arEx?.[hi] : sat.arEx?.[hi]) ?? 0;
                const qsc = (freq ? freq.histQsc?.[hi] : sat.histQsc?.[hi]) ?? null;
                const vp = freq ? freq.vP[hi] : sat.vP[hi];
                const innoP = freq ? freq.innoP[hi] : sat.innoP[hi];
                const sig0P = freq ? freq.sig0P[hi] : sat.sig0P[hi];
                const vl = freq ? freq.vL[hi] : sat.vL[hi];
                const innoL = freq ? freq.innoL[hi] : sat.innoL[hi];
                const sig0L = freq ? freq.sig0L[hi] : sat.sig0L[hi];
                const rf = freq ? Math.max(freq.rfP[hi] ?? 1, freq.rfL[hi] ?? 1) : (sat.rfMax[hi] ?? 1);
                const evtMask = freq ? (freq.evtP[hi] ?? 0) | (freq.evtL[hi] ?? 0) : (sat.evt[hi] ?? 0);
                const csMask = freq ? (freq.cs[hi] ?? 0) : (sat.cs[hi] ?? 0);
                const rstFlag = freq ? (freq.rst[hi] ?? 0) : (sat.rst[hi] ?? 0);
                const arSt = freq ? (freq.arSt[hi] ?? 0) : (sat.arSt[hi] ?? 0);
                const arInSub = freq ? (freq.arInSub[hi] ?? 0) : (sat.arInSub[hi] ?? 0);
                const arFrac = freq ? freq.arFrac[hi] : sat.arFrac[hi];
                const evts = decodeObsEvents(evtMask);
                const slips = decodeCycleSlips(csMask);
                const cmpSat = diffMode && compareIndexMap ? compareIndexMap.satMap.get(sat.sat) : undefined;
                const cmpIdx = diffMode && compareIndexMap ? compareIndexMap.idxMap[hi] : -1;
                const cellRules = epochs[hi]
                  ? rules.filter((r) => ruleTargetsSat(r, sat.sat, freq?.f) && ruleMatchesEpoch(r, epochs[hi]))
                  : [];

                return (
                  <>
                    <div className="lab-hover-top">
                      <strong>
                        {sat.sat}
                        {freq ? ` · f${freq.f} ${freq.band}` : ''}
                        {isBase ? ' ★' : ''}
                      </strong>
                      <span>
                        ep {epochs[hi]?.ep ?? '—'} · el {el ?? '—'}°{az != null ? ` / az ${az}°` : ''}
                      </span>
                    </div>

                    {diffMode && cmpSat && cmpIdx >= 0 ? (
                      <div className="lab-hover-body">
                        <div className="lab-hover-vals">
                          <span>
                            状态：{STATE_NAMES[cmpSat.state[cmpIdx] ?? 0]} → <b>{STATE_NAMES[st ?? 0]}</b>
                          </span>
                        </div>
                        <div className="lab-hover-vals">
                          <span>
                            AR：{AMB_STATUS_META[cmpSat.arSt[cmpIdx] ?? 0]?.label ?? '—'} →{' '}
                            <b>{AMB_STATUS_META[arSt]?.label ?? '—'}</b>
                          </span>
                        </div>
                        <div className="lab-hover-vals">
                          <span>
                            vP {cmpSat.vP[cmpIdx]?.toFixed(2) ?? '—'} → {vp?.toFixed(2) ?? '—'}m
                          </span>
                          <span>
                            vL {cmpSat.vL[cmpIdx] != null ? (cmpSat.vL[cmpIdx]! * 1000).toFixed(1) : '—'} →{' '}
                            {vl != null ? (vl * 1000).toFixed(1) : '—'}mm
                          </span>
                        </div>
                      </div>
                    ) : lens === 'residual' ? (
                      <div className="lab-hover-body">
                        {(() => {
                          const meta = RES_CH_META[resChannel];
                          const pre = meta.isPhase ? innoL : innoP;
                          const post = meta.isPhase ? vl : vp;
                          const sig0 = meta.isPhase ? sig0L : sig0P;
                          const rfCh = freq ? (meta.isPhase ? (freq.rfL[hi] ?? 1) : (freq.rfP[hi] ?? 1)) : rf;
                          const fmt = (v: number | null | undefined) =>
                            v == null ? '—' : meta.isPhase ? `${(v * 1000).toFixed(1)}mm` : `${v.toFixed(2)}m`;
                          const normSig = post != null && sig0 && sig0 > 0 ? Math.abs(post) / sig0 : null;
                          return (
                            <>
                              <div className="lab-hover-vals">
                                <span className="accent">{meta.label}</span>
                                <span>
                                  验前 {fmt(pre)} → <b>验后 {fmt(post)}</b>
                                </span>
                              </div>
                              <div className="lab-hover-vals">
                                <span>
                                  |v|/σ₀ <b>{normSig != null ? `${normSig.toFixed(1)}σ` : '—'}</b>
                                </span>
                                <span>σ₀ {fmt(sig0)}</span>
                                <span>
                                  抗差 rf <b>×{rfCh.toFixed(1)}</b>
                                </span>
                              </div>
                            </>
                          );
                        })()}
                      </div>
                    ) : lens === 'ar' ? (
                      <div className="lab-hover-body">
                        <div className="lab-hover-vals">
                          <span>
                            模糊度：
                            <b style={{ color: AMB_STATUS_META[arSt]?.color }}>{AMB_STATUS_META[arSt]?.label ?? '—'}</b>
                          </span>
                          <span>{arInSub > 0 ? '入 PAR 子集' : arSt > 0 ? 'PAR 未入子集' : '非 AR 目标'}</span>
                        </div>
                        <div className="lab-hover-vals">
                          <span>
                            小数残差 <b>{arFrac != null ? `${arFrac >= 0 ? '+' : ''}${arFrac.toFixed(3)} 周` : '—'}</b>
                          </span>
                          <span>全窗固定 {sat.arFixPct.toFixed(0)}%</span>
                        </div>
                      </div>
                    ) : lens === 'atmo' ? (
                      <div className="lab-hover-body">
                        <div className="lab-hover-vals">
                          <span>
                            STEC 约束：<b>{ATM_STATUS_META[sat.atmSt[hi]]?.label ?? '—'}</b>
                          </span>
                          <span>
                            {sat.atmRole[hi] === 2 ? '单差参考星' : sat.atmRole[hi] === 1 ? '单差目标星' : '未参与'}
                          </span>
                        </div>
                        <div className="lab-hover-vals">
                          <span>
                            STEC 新息{' '}
                            <b>
                              {sat.atmInno[hi] != null
                                ? `${sat.atmInno[hi]! >= 0 ? '+' : ''}${(sat.atmInno[hi]! * 100).toFixed(1)}cm`
                                : '—'}
                            </b>
                          </span>
                          <span>SNR {snr ?? '—'}</span>
                        </div>
                      </div>
                    ) : (
                      /* Lens 1: 诊察 (Health Triage + QC Events + Cycle Slips) */
                      <div className="lab-hover-body">
                        <div className="lab-hover-vals">
                          <span>
                            角色：
                            <b>
                              {isArDiffBase ? 'AR 独立参考星 ★' : isBase ? '参考星 ★' : (STATE_NAMES[st ?? 0] ?? '—')}
                            </b>
                          </span>
                          <span>SNR {snr ?? '—'} dB-Hz</span>
                          {rf > 1.15 && <span>rf ×{rf.toFixed(1)}</span>}
                          {qsc != null && <span>qsc {qsc.toFixed(2)}</span>}
                        </div>
                        <div className="lab-hover-vals">
                          <span>vP {vp != null ? `${vp.toFixed(2)}m` : '—'}</span>
                          <span>vL {vl != null ? `${(vl * 1000).toFixed(1)}mm` : '—'}</span>
                          <span>AR {isArEx > 0 ? '已踢AR' : (AMB_STATUS_META[arSt]?.label ?? '—')}</span>
                        </div>
                        {(evts.length > 0 || slips.length > 0 || rstFlag > 0) && (
                          <div className="lab-hover-tags">
                            {evts.map((ev) => (
                              <em key={ev.short}>{ev.short}</em>
                            ))}
                            {slips.map((cs) => (
                              <em key={cs.short} className="slip">
                                周跳:{cs.short}
                              </em>
                            ))}
                            {rstFlag > 0 && <em className="rst">断弧重置</em>}
                          </div>
                        )}
                      </div>
                    )}

                    {cellRules.length > 0 && (
                      <div className="lab-hover-cut-badge">
                        已落刀：
                        {cellRules.map((r) => `${ruleShortCaption(r)}${r.enabled ? '' : '(静音)'}`).join(' · ')}
                      </div>
                    )}

                    {sparklineSvg}
                  </>
                );
              })()}
            </div>
          )}

          {/* Direct-Manipulation Floating Scalpel Bar after Drag-Select (supports multi-sat & multi-freq!) */}
          {floatingCut && (
            <div className="lab-floating-scalpel" style={{ left: floatingCut.x, top: floatingCut.y }}>
              {(() => {
                const uniqueSats = [...new Set(floatingCut.targets.map((t) => t.sat))];
                const caption = formatTargetsCaption(floatingCut.targets);
                const fullList = floatingCut.targets
                  .map((t) => (t.freq !== undefined ? `${t.sat}:f${t.freq}${t.band ? `(${t.band})` : ''}` : t.sat))
                  .join('、');
                return (
                  <>
                    <div className="lab-fs-head">
                      <span title={fullList}>
                        <ScissorOutlined /> {caption} · ep {epochs[floatingCut.startIdx]?.ep}..
                        {epochs[floatingCut.endIdx]?.ep}
                      </span>
                      <button type="button" onClick={() => setFloatingCut(null)}>
                        <CloseOutlined />
                      </button>
                    </div>
                    <div className="lab-fs-actions">
                      <button
                        type="button"
                        className="cut-obs"
                        onClick={() => {
                          onQuickCut({
                            actionKey: 'mask_obs',
                            targets: uniqueSats,
                            targetItems: floatingCut.targets,
                            obsPart: 'P',
                            startIdx: floatingCut.startIdx,
                            endIdx: floatingCut.endIdx,
                          });
                          setFloatingCut(null);
                        }}
                      >
                        屏蔽伪距 P
                      </button>
                      <button
                        type="button"
                        className="cut-obs"
                        onClick={() => {
                          onQuickCut({
                            actionKey: 'mask_obs',
                            targets: uniqueSats,
                            targetItems: floatingCut.targets,
                            startIdx: floatingCut.startIdx,
                            endIdx: floatingCut.endIdx,
                          });
                          setFloatingCut(null);
                        }}
                      >
                        屏蔽整星/频
                      </button>
                      <button
                        type="button"
                        className="cut-stoch"
                        onClick={() => {
                          onQuickCut({
                            actionKey: 'r_code',
                            targets: uniqueSats,
                            targetItems: floatingCut.targets,
                            scale: floatingCut.scale,
                            startIdx: floatingCut.startIdx,
                            endIdx: floatingCut.endIdx,
                          });
                          setFloatingCut(null);
                        }}
                      >
                        码降权 ×{floatingCut.scale}
                      </button>
                      <button
                        type="button"
                        className="cut-obs"
                        title="保留浮点参与，仅将该星/频点从 AR 排除 (ar_excl)"
                        onClick={() => {
                          onQuickCut({
                            actionKey: 'ar_excl',
                            targets: uniqueSats,
                            targetItems: floatingCut.targets,
                            startIdx: floatingCut.startIdx,
                            endIdx: floatingCut.endIdx,
                          });
                          setFloatingCut(null);
                        }}
                      >
                        仅踢 AR
                      </button>
                      <button
                        type="button"
                        className="cut-ref"
                        onClick={() => {
                          onQuickCut({
                            actionKey: 'forbid_base',
                            targets: uniqueSats,
                            targetItems: floatingCut.targets,
                            startIdx: floatingCut.startIdx,
                            endIdx: floatingCut.endIdx,
                          });
                          setFloatingCut(null);
                        }}
                      >
                        禁参考星
                      </button>
                      <button
                        type="button"
                        className="cut-cont"
                        onClick={() => {
                          onQuickCut({
                            actionKey: 'clear_slip',
                            targets: uniqueSats,
                            targetItems: floatingCut.targets,
                            startIdx: floatingCut.startIdx,
                            endIdx: floatingCut.endIdx,
                          });
                          setFloatingCut(null);
                        }}
                      >
                        清周跳
                      </button>
                      <button
                        type="button"
                        className="cut-cont"
                        onClick={() => {
                          onQuickCut({
                            actionKey: 'reset_amb',
                            targets: uniqueSats,
                            targetItems: floatingCut.targets,
                            startIdx: floatingCut.startIdx,
                            endIdx: floatingCut.endIdx,
                          });
                          setFloatingCut(null);
                        }}
                      >
                        断弧重置
                      </button>
                      {showAtmoLens && (
                        <>
                          <button
                            type="button"
                            className="cut-atmo"
                            onClick={() => {
                              onQuickCut({
                                actionKey: 'mask_atmo',
                                targets: uniqueSats,
                                startIdx: floatingCut.startIdx,
                                endIdx: floatingCut.endIdx,
                              });
                              setFloatingCut(null);
                            }}
                          >
                            屏大气
                          </button>
                          <button
                            type="button"
                            className="cut-atmo"
                            onClick={() => {
                              onQuickCut({
                                actionKey: 'r_ion',
                                targets: uniqueSats,
                                scale: floatingCut.scale,
                                startIdx: floatingCut.startIdx,
                                endIdx: floatingCut.endIdx,
                              });
                              setFloatingCut(null);
                            }}
                          >
                            电离权 ×{floatingCut.scale}
                          </button>
                        </>
                      )}
                    </div>
                    <div className="lab-fs-scale">
                      <span>倍率档位：</span>
                      {SCALE_PRESETS.filter((v) => v !== 1).map((s) => (
                        <button
                          key={s}
                          type="button"
                          className={floatingCut.scale === s ? 'active' : ''}
                          onClick={() => setFloatingCut((prev) => (prev ? { ...prev, scale: s } : null))}
                        >
                          ×{s}
                        </button>
                      ))}
                    </div>
                  </>
                );
              })()}
            </div>
          )}
        </div>
      </div>

      {/* Single-Satellite 4-Track Diagnostic Micro-Profile (auto-docks on single sat selection, zero extra IPC) */}
      {microProfileSat && n > 0 && (
        <SatelliteMicroProfile
          sat={microProfileSat}
          compareSat={compareAlign?.satMap.get(microProfileSat.sat) ?? null}
          compareIdxMap={compareAlign?.idxMap ?? null}
          epochs={epochs}
          mode={mode}
          hasAtmoNet={hasAtmoNet}
          preferredFreq={microPreferredFreq}
          playheadIdx={playheadIdx}
          selectionRange={selectionRange}
          width={width}
          onPlayheadChange={onPlayheadChange}
          onQuickAction={(actionKey, satPrn, freq) => {
            const sIdx = selectionRange ? Math.min(...selectionRange) : Math.max(0, Math.min(n - 1, playheadIdx));
            const eIdx = selectionRange
              ? Math.max(...selectionRange)
              : actionKey === 'clear_slip' || actionKey === 'reset_amb'
                ? sIdx
                : Math.min(n - 1, sIdx + 20);
            onQuickCut({
              actionKey,
              targets: [satPrn],
              targetItems: [{ sat: satPrn, freq }],
              freq,
              scale: actionKey === 'r_code' ? 25 : undefined,
              startIdx: sIdx,
              endIdx: eIdx,
            });
          }}
          onClose={() => setDismissedProfileSat(microProfileSat.sat)}
        />
      )}
    </div>
  );
}
