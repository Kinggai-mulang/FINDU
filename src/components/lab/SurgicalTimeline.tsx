/**
 * Pixel-aligned Surgical Timeline:
 *  1. Vital Signs KPI Delta Strip (clickable, adapts automatically to truth vs kinematic no-truth)
 *  2. High-DPI Canvas Waveform Monitor (Baseline vs Branch + Emerald/Coral Gain-Loss Ribbon)
 *  3. 6px Solution Status Dual-Rail (Baseline top / Active bottom)
 *  4. Interactive Scalpel Track (Anchor diamonds, draggable range capsules, impulse pins, ep.ctrl hit receipts)
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, InputNumber, Popover, Tooltip } from 'antd';
import {
  CloseOutlined,
  EyeInvisibleOutlined,
  EyeOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  PushpinOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import type {
  LabAnchor,
  LabBranchData,
  LabBranchSummary,
  LabCommonComparison,
  LabMode,
  LabPatchRule,
  LabTimelineEpoch,
} from '../../../contracts';
import {
  extractRuleScale,
  formatWindowSpec,
  parseRuleTargetTokens,
  replaceRuleScale,
  ruleEpochSpan,
  ruleShortCaption,
} from '../../lab/patch';
import { actionByKey, isPppFamily, SCALE_PRESETS, solMeta } from '../../lab/registry';
import { findAlignedEpoch, sortAndNumberAnchors } from '../../lab/causal';
import { palette } from '../../theme';

export type TimelineMetric = 'position' | 'ar' | 'qc' | 'atmo';
export type PositionSubMode = '3d' | 'enu';
export type KinematicSubMode = 'jump' | 'sig' | 'delta';
export type WaveYScaleMode = 'auto' | 'p95' | 'log';

export const TIMELINE_LEFT_GUTTER = 128;
export const TIMELINE_RIGHT_GUTTER = 18;

/** Compute smart Y-axis upper bound (P95 prevents one huge SPP spike from crushing cm-level waves). */
export function computeSmartYMax(values: (number | null)[], mode: WaveYScaleMode, floor = 10): number {
  const valid = values.filter((v): v is number => v !== null && Number.isFinite(v)).map((v) => Math.abs(v));
  if (!valid.length) return floor;
  if (mode === 'p95') {
    const sorted = [...valid].sort((a, b) => a - b);
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    return Math.max(floor, p95 * 1.25);
  }
  const mx = valid.reduce((a, b) => Math.max(a, b), 0);
  return Math.max(floor, mx * 1.12);
}

const ENU_COLORS = ['#5b9dff', '#38d9a9', '#f2b857'] as const;
const ENU_LABELS = ['E', 'N', 'U'] as const;

/** Shared click-triggered multiplier selector popover for scalable surgical rules (r_code/r_phase/q_scale/r_ion/r_trop). */
export function RuleScalePicker({
  rule,
  scaleVal,
  onApply,
  onClose,
}: {
  rule: LabPatchRule;
  scaleVal: number;
  onApply: (nextScale: number) => void;
  onClose?: () => void;
}) {
  const def = actionByKey(rule.actionKey);
  const presets = def.scalePresets ?? [...SCALE_PRESETS];
  const [customVal, setCustomVal] = useState<number>(scaleVal);

  useEffect(() => {
    setCustomVal(scaleVal);
  }, [scaleVal]);

  return (
    <div className="lab-scale-popover" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
      <div className="lab-scale-pop-presets">
        {presets.map((p) => {
          const active = Math.abs(p - scaleVal) < 1e-6;
          return (
            <button
              key={p}
              type="button"
              className={`lab-scale-preset-btn ${active ? 'active' : ''}`}
              onClick={() => {
                onApply(p);
                onClose?.();
              }}
            >
              ×{p}
            </button>
          );
        })}
      </div>
      <div className="lab-scale-pop-custom">
        <span>自定义 ×</span>
        <InputNumber
          size="small"
          min={0.01}
          max={100000}
          step={1}
          value={customVal}
          onChange={(v) => {
            if (typeof v === 'number' && Number.isFinite(v) && v > 0) setCustomVal(v);
          }}
          onPressEnter={() => {
            if (Number.isFinite(customVal) && customVal > 0) {
              onApply(customVal);
              onClose?.();
            }
          }}
          style={{ width: 82 }}
        />
        <Button
          size="small"
          type="primary"
          onClick={() => {
            if (Number.isFinite(customVal) && customVal > 0) {
              onApply(customVal);
              onClose?.();
            }
          }}
        >
          应用
        </Button>
      </div>
    </div>
  );
}

interface SurgicalTimelineProps {
  mode: LabMode;
  hasAtmoNet: boolean;
  activeBranch?: LabBranchSummary;
  compareBranch?: LabBranchSummary;
  activeData?: LabBranchData | null;
  compareData?: LabBranchData | null;
  comparison?: LabCommonComparison | null;
  anchors: LabAnchor[];
  rules: LabPatchRule[];
  selectedRuleId: string | null;
  playheadIdx: number;
  selectionRange: [number, number] | null;
  playing: boolean;
  metric: TimelineMetric;
  onMetricChange: (m: TimelineMetric) => void;
  onPlayheadChange: (idx: number) => void;
  onSelectionRangeChange: (range: [number, number] | null) => void;
  onTogglePlay: () => void;
  onSelectRule: (id: string | null) => void;
  onUpdateRule: (rule: LabPatchRule) => void;
  onToggleMuteRule: (id: string) => void;
  onDeleteRule: (id: string) => void;
  onSelectAnchor?: (anchorId: string | null) => void;
  onCaptureAnchorAtPlayhead?: () => void;
  onJumpAnomaly?: () => void;
}

function fmtUtcTime(utc: string): string {
  if (!utc) return '--:--:--';
  const t = utc.indexOf('T');
  return t >= 0 ? utc.slice(t + 1, t + 9) : utc.slice(0, 8);
}

function fmtDelta(
  a: number | null | undefined,
  b: number | null | undefined,
  digits = 1,
  unit = '',
): {
  text: string;
  polarity: 'good' | 'bad' | 'flat';
} | null {
  if (a === null || a === undefined || b === null || b === undefined) return null;
  const d = a - b;
  if (!Number.isFinite(d) || Math.abs(d) < Math.pow(10, -digits) * 0.5) return null;
  return {
    text: `${d > 0 ? '+' : ''}${d.toFixed(digits)}${unit}`,
    polarity: d > 0 ? 'good' : 'bad',
  };
}

function epochMetricValue(
  ep: LabTimelineEpoch | undefined,
  cmp: LabTimelineEpoch | undefined,
  metric: TimelineMetric,
  hasRef: boolean,
  kinSub: KinematicSubMode,
): number | null {
  if (!ep) return null;
  if (metric === 'position') {
    if (hasRef && ep.enu) return Math.hypot(ep.enu[0], ep.enu[1], ep.enu[2]) * 100; // cm
    if (kinSub === 'delta') {
      if (cmp?.xyz && ep.xyz) {
        return Math.hypot(ep.xyz[0] - cmp.xyz[0], ep.xyz[1] - cmp.xyz[1], ep.xyz[2] - cmp.xyz[2]) * 100;
      }
      return null;
    }
    if (kinSub === 'sig') {
      return ep.posSig3d !== null ? ep.posSig3d * 100 : null;
    }
    return ep.stepJump !== null ? ep.stepJump * 100 : null;
  }
  if (metric === 'ar') return ep.arRatio;
  if (metric === 'qc') return ep.rmsL !== null ? ep.rmsL * 1000 : null; // mm
  if (metric === 'atmo')
    return ep.atmDpos !== null && ep.atmDpos !== undefined ? ep.atmDpos * 100 : ep.atmZwd ? ep.atmZwd * 100 : null;
  return null;
}

export default function SurgicalTimeline(props: SurgicalTimelineProps) {
  const {
    mode,
    hasAtmoNet,
    activeBranch,
    compareBranch,
    activeData,
    compareData,
    comparison,
    anchors,
    rules,
    selectedRuleId,
    playheadIdx,
    selectionRange,
    playing,
    metric,
    onMetricChange,
    onPlayheadChange,
    onSelectionRangeChange,
    onTogglePlay,
    onSelectRule,
    onUpdateRule,
    onToggleMuteRule,
    onDeleteRule,
    onSelectAnchor,
    onCaptureAnchorAtPlayhead,
    onJumpAnomaly,
  } = props;

  const containerRef = useRef<HTMLDivElement>(null);
  const waveCanvasRef = useRef<HTMLCanvasElement>(null);
  const railCanvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(860);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [scrubMode, setScrubMode] = useState<'none' | 'playhead' | 'range'>('none');
  const [posSubMode, setPosSubMode] = useState<PositionSubMode>('3d');
  const [kinSubMode, setKinSubMode] = useState<KinematicSubMode>('jump');
  const [yScaleMode, setYScaleMode] = useState<WaveYScaleMode>('auto');
  const rangeAnchorIdxRef = useRef<number>(0);

  // Dragging rule resize handles on the Scalpel Track — preview locally at 60fps, commit ONCE on pointerup!
  const [dragRule, setDragRule] = useState<{
    rule: LabPatchRule;
    edge: 'left' | 'right' | 'move';
    startClientX: number;
    originIdx: number;
    origStartIdx: number;
    origEndIdx: number;
    activated: boolean;
  } | null>(null);
  const [dragPreview, setDragPreview] = useState<LabPatchRule | null>(null);
  const dragPreviewRef = useRef<LabPatchRule | null>(null);
  dragPreviewRef.current = dragPreview;
  const [scalePopoverRuleId, setScalePopoverRuleId] = useState<string | null>(null);
  const justDraggedRef = useRef(false);

  const numberedAnchors = useMemo(() => sortAndNumberAnchors(anchors), [anchors]);

  const epochs = useMemo(() => activeData?.epochs ?? [], [activeData]);
  const n = epochs.length;
  const hasRef = Boolean(activeData?.hasReference);
  const comparing = Boolean(compareData && compareBranch && activeBranch && compareBranch.id !== activeBranch.id);

  // Pre-align compare epochs by GPST (week, tow) once per data identity!
  const alignedCompare = useMemo(() => {
    if (!comparing || !compareData?.epochs.length) return [];
    return epochs.map((ep) => findAlignedEpoch(ep, compareData.epochs));
  }, [comparing, compareData, epochs]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = Math.floor(entries[0]?.contentRect.width ?? 860);
      if (w > 240) setWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const plotW = Math.max(120, width - TIMELINE_LEFT_GUTTER - TIMELINE_RIGHT_GUTTER);

  const idxToX = useCallback(
    (idx: number) => {
      if (n <= 1) return TIMELINE_LEFT_GUTTER;
      return TIMELINE_LEFT_GUTTER + (idx / (n - 1)) * plotW;
    },
    [n, plotW],
  );

  const clientXToIdx = useCallback(
    (clientX: number) => {
      const el = containerRef.current;
      if (!el || n <= 0) return 0;
      const rect = el.getBoundingClientRect();
      const rel = clientX - rect.left - TIMELINE_LEFT_GUTTER;
      const frac = Math.max(0, Math.min(1, rel / Math.max(1, plotW)));
      return Math.round(frac * Math.max(0, n - 1));
    },
    [n, plotW],
  );

  // Draw High-DPI Waveform Canvas (60fps playhead + baseline/branch Gain-Loss ribbon)
  useEffect(() => {
    const canvas = waveCanvasRef.current;
    if (!canvas) return;
    const h = 92;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = h * dpr;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${h}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, h);

    const padTop = 14;
    const padBot = 18;
    const innerH = h - padTop - padBot;

    // Background grid
    ctx.fillStyle = 'rgba(8, 12, 20, 0.56)';
    ctx.fillRect(TIMELINE_LEFT_GUTTER, padTop, plotW, innerH);
    ctx.strokeStyle = 'rgba(148, 174, 212, 0.08)';
    ctx.lineWidth = 1;
    for (let g = 0; g <= 3; g++) {
      const y = padTop + (innerH * g) / 3;
      ctx.beginPath();
      ctx.moveTo(TIMELINE_LEFT_GUTTER, y);
      ctx.lineTo(TIMELINE_LEFT_GUTTER + plotW, y);
      ctx.stroke();
    }

    if (n === 0) {
      ctx.fillStyle = palette.textSecondary;
      ctx.font = '12px "Segoe UI", sans-serif';
      ctx.fillText('暂无探针波形数据', TIMELINE_LEFT_GUTTER + 16, padTop + innerH / 2 + 4);
      return;
    }

    const effectiveKinSub: KinematicSubMode = !comparing && kinSubMode === 'delta' ? 'jump' : kinSubMode;
    const isEnuTriple = metric === 'position' && hasRef && posSubMode === 'enu';

    if (isEnuTriple) {
      // Three-axis E/N/U signed error curves (cm) centered symmetrically around 0
      const activeAxes: (number | null)[][] = [[], [], []];
      const baseAxes: (number | null)[][] = [[], [], []];
      const allVals: (number | null)[] = [];
      for (let i = 0; i < n; i++) {
        const ae = epochs[i].enu;
        const be = alignedCompare[i]?.enu;
        for (let k = 0; k < 3; k++) {
          const av = ae ? ae[k] * 100 : null;
          const bv = comparing && be ? be[k] * 100 : null;
          activeAxes[k].push(av);
          baseAxes[k].push(bv);
          allVals.push(av, bv);
        }
      }
      const yMax = computeSmartYMax(allVals, yScaleMode, 5);
      const midY = padTop + innerH / 2;
      const mapSigned = (v: number): number => {
        if (yScaleMode === 'log') {
          const denom = Math.log10(1 + yMax);
          const frac = (Math.sign(v) * Math.log10(1 + Math.min(Math.abs(v), yMax))) / Math.max(1e-6, denom);
          return midY - frac * (innerH / 2 - 2);
        }
        const frac = Math.max(-1, Math.min(1, v / yMax));
        return midY - frac * (innerH / 2 - 2);
      };

      // Selection range highlight [I..O]
      if (selectionRange) {
        const [s, e] = selectionRange;
        const x1 = idxToX(Math.min(s, e));
        const x2 = idxToX(Math.max(s, e));
        ctx.fillStyle = 'rgba(91, 157, 255, 0.14)';
        ctx.fillRect(x1, padTop, Math.max(3, x2 - x1), innerH);
        ctx.strokeStyle = 'rgba(91, 157, 255, 0.5)';
        ctx.strokeRect(x1, padTop, Math.max(3, x2 - x1), innerH);
      }

      // Zero centerline
      ctx.strokeStyle = 'rgba(148, 174, 212, 0.3)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(TIMELINE_LEFT_GUTTER, midY);
      ctx.lineTo(TIMELINE_LEFT_GUTTER + plotW, midY);
      ctx.stroke();

      // Compare dashed E/N/U
      if (comparing) {
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1.1;
        for (let k = 0; k < 3; k++) {
          ctx.strokeStyle = `${ENU_COLORS[k]}70`;
          ctx.beginPath();
          let st = false;
          for (let i = 0; i < n; i++) {
            const v = baseAxes[k][i];
            if (v === null) {
              st = false;
              continue;
            }
            const x = idxToX(i);
            const y = mapSigned(v);
            if (!st) {
              ctx.moveTo(x, y);
              st = true;
            } else ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
        ctx.restore();
      }

      // Active solid E/N/U + clipped outlier caps in P95 mode
      for (let k = 0; k < 3; k++) {
        ctx.strokeStyle = ENU_COLORS[k];
        ctx.lineWidth = 1.65;
        ctx.beginPath();
        let st = false;
        for (let i = 0; i < n; i++) {
          const v = activeAxes[k][i];
          if (v === null) {
            st = false;
            continue;
          }
          const x = idxToX(i);
          const y = mapSigned(v);
          if (!st) {
            ctx.moveTo(x, y);
            st = true;
          } else ctx.lineTo(x, y);
        }
        ctx.stroke();
        if (yScaleMode === 'p95') {
          ctx.fillStyle = ENU_COLORS[k];
          for (let i = 0; i < n; i++) {
            const v = activeAxes[k][i];
            if (v !== null && Math.abs(v) > yMax) {
              ctx.fillRect(idxToX(i) - 1.5, v > 0 ? padTop : padTop + innerH - 3, 3, 3);
            }
          }
        }
      }

      // Left gutter axis ticks & E/N/U inline legend
      ctx.fillStyle = palette.axisName;
      ctx.font = '600 10.5px "Segoe UI", sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText('E/N/U (cm)', TIMELINE_LEFT_GUTTER - 10, padTop + 8);
      ctx.font = '10px Consolas, monospace';
      ctx.fillStyle = palette.axisLabel;
      ctx.fillText(`+${yMax.toFixed(1)}`, TIMELINE_LEFT_GUTTER - 10, padTop + 21);
      ctx.fillText('0', TIMELINE_LEFT_GUTTER - 10, midY + 3);
      ctx.fillText(`-${yMax.toFixed(1)}`, TIMELINE_LEFT_GUTTER - 10, padTop + innerH);
      for (let k = 0; k < 3; k++) {
        ctx.fillStyle = ENU_COLORS[k];
        ctx.fillText(ENU_LABELS[k], TIMELINE_LEFT_GUTTER - 62 + k * 15, padTop + innerH);
      }
    } else {
      const activeVals: (number | null)[] = [];
      const baseVals: (number | null)[] = [];
      const allVals: (number | null)[] = [];
      const floor = metric === 'ar' ? 10 : metric === 'qc' ? 15 : 8;

      for (let i = 0; i < n; i++) {
        const cmp = alignedCompare[i];
        const av = epochMetricValue(epochs[i], cmp, metric, hasRef, effectiveKinSub);
        // Same physical quantity on both curves! For Δ轨迹 (shift between A & B), baseline is 0 reference.
        const bv =
          comparing && !(metric === 'position' && !hasRef && effectiveKinSub === 'delta')
            ? epochMetricValue(cmp, undefined, metric, hasRef, effectiveKinSub)
            : null;
        const clampedA = av !== null ? (metric === 'ar' ? Math.min(av, 25) : av) : null;
        const clampedB = bv !== null ? (metric === 'ar' ? Math.min(bv, 25) : bv) : null;
        activeVals.push(clampedA);
        baseVals.push(clampedB);
        allVals.push(clampedA, clampedB);
      }

      const yMax = computeSmartYMax(allVals, yScaleMode, floor);
      const valToY = (v: number): number => {
        if (yScaleMode === 'log') {
          const denom = Math.log10(1 + yMax);
          const frac = Math.log10(1 + Math.max(0, Math.min(v, yMax))) / Math.max(1e-6, denom);
          return padTop + innerH - frac * innerH;
        }
        return padTop + innerH - Math.max(0, Math.min(1, v / yMax)) * innerH;
      };

      // Selection range highlight [I..O]
      if (selectionRange) {
        const [s, e] = selectionRange;
        const x1 = idxToX(Math.min(s, e));
        const x2 = idxToX(Math.max(s, e));
        ctx.fillStyle = 'rgba(91, 157, 255, 0.14)';
        ctx.fillRect(x1, padTop, Math.max(3, x2 - x1), innerH);
        ctx.strokeStyle = 'rgba(91, 157, 255, 0.5)';
        ctx.strokeRect(x1, padTop, Math.max(3, x2 - x1), innerH);
      }

      // AR threshold line (Ratio = 3.0)
      if (metric === 'ar' && yMax > 3) {
        const ry = valToY(3.0);
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(56, 217, 169, 0.42)';
        ctx.beginPath();
        ctx.moveTo(TIMELINE_LEFT_GUTTER, ry);
        ctx.lineTo(TIMELINE_LEFT_GUTTER + plotW, ry);
        ctx.stroke();
        ctx.restore();
      }

      // Gain-Loss Ribbon between Baseline and Active Branch (strictly same physical quantity!)
      const higherIsBetter = metric === 'ar';
      const showRibbon = comparing && !(metric === 'position' && !hasRef && effectiveKinSub === 'delta');
      if (showRibbon) {
        for (let i = 0; i < n - 1; i++) {
          const a0 = activeVals[i];
          const a1 = activeVals[i + 1];
          const b0 = baseVals[i];
          const b1 = baseVals[i + 1];
          if (a0 === null || a1 === null || b0 === null || b1 === null) continue;
          const diff = (a0 + a1) * 0.5 - (b0 + b1) * 0.5;
          if (Math.abs(diff) < yMax * 0.01) continue;
          const improved = higherIsBetter ? diff > 0 : diff < 0;
          ctx.fillStyle = improved ? 'rgba(56, 217, 169, 0.22)' : 'rgba(242, 116, 136, 0.22)';
          ctx.beginPath();
          ctx.moveTo(idxToX(i), valToY(a0));
          ctx.lineTo(idxToX(i + 1), valToY(a1));
          ctx.lineTo(idxToX(i + 1), valToY(b1));
          ctx.lineTo(idxToX(i), valToY(b0));
          ctx.closePath();
          ctx.fill();
        }
      }

      // Baseline dashed curve
      if (showRibbon) {
        ctx.save();
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = 'rgba(155, 174, 204, 0.65)';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        let started = false;
        for (let i = 0; i < n; i++) {
          const v = baseVals[i];
          if (v === null) {
            started = false;
            continue;
          }
          const x = idxToX(i);
          const y = valToY(v);
          if (!started) {
            ctx.moveTo(x, y);
            started = true;
          } else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      }

      // Active branch bright curve
      ctx.strokeStyle = metric === 'ar' ? palette.success : metric === 'qc' ? palette.warning : palette.primary;
      ctx.lineWidth = 2;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < n; i++) {
        const v = activeVals[i];
        if (v === null) {
          started = false;
          continue;
        }
        const x = idxToX(i);
        const y = valToY(v);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // Clipped outlier caps in P95 mode so truncated spikes remain visibly marked!
      if (yScaleMode === 'p95') {
        ctx.fillStyle = '#f27488';
        for (let i = 0; i < n; i++) {
          const v = activeVals[i];
          if (v !== null && v > yMax) {
            ctx.fillRect(idxToX(i) - 1.5, padTop, 3, 3.5);
          }
        }
      }

      // Y-axis ticks & unit label in left gutter
      const unit =
        metric === 'position'
          ? hasRef
            ? '3D误差 (cm)'
            : effectiveKinSub === 'delta'
              ? 'Δ轨迹 (cm)'
              : effectiveKinSub === 'sig'
                ? 'σ3D (cm)'
                : '跳变 (cm)'
          : metric === 'ar'
            ? 'AR Ratio'
            : metric === 'qc'
              ? '相RMS (mm)'
              : '大气位移 (cm)';
      ctx.fillStyle = palette.axisName;
      ctx.font = '600 10.5px "Segoe UI", sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(unit, TIMELINE_LEFT_GUTTER - 10, padTop + 8);
      ctx.fillStyle = palette.axisLabel;
      ctx.font = '10px Consolas, monospace';
      ctx.fillText(
        `${yMax.toFixed(1)}${yScaleMode === 'p95' ? '*' : yScaleMode === 'log' ? 'L' : ''}`,
        TIMELINE_LEFT_GUTTER - 10,
        padTop + 21,
      );
      ctx.fillText(
        yScaleMode === 'log' ? Math.sqrt(yMax).toFixed(1) : (yMax / 2).toFixed(1),
        TIMELINE_LEFT_GUTTER - 10,
        padTop + innerH / 2 + 3,
      );
      ctx.fillText('0', TIMELINE_LEFT_GUTTER - 10, padTop + innerH);
    }

    // Subtle rejection/slip spike ticks along bottom for QC awareness
    for (let i = 0; i < n; i++) {
      const ep = epochs[i];
      if (ep.slipSig > 0 || ep.ambReset > 0) {
        const x = idxToX(i);
        ctx.fillStyle = 'rgba(180, 154, 245, 0.85)';
        ctx.fillRect(x - 1, padTop + innerH - 5, 2, 5);
      }
    }

    // X-axis sparse time ticks (align first left and last right so edges never clip!)
    const tickCount = Math.min(6, Math.max(2, Math.floor(plotW / 120)));
    for (let t = 0; t < tickCount; t++) {
      const ti = Math.round((t / Math.max(1, tickCount - 1)) * (n - 1));
      const x = idxToX(ti);
      ctx.textAlign = t === 0 ? 'left' : t === tickCount - 1 ? 'right' : 'center';
      ctx.fillText(fmtUtcTime(epochs[ti].utc), x, h - 4);
    }

    // Hover crosshair
    if (hoverIdx !== null && hoverIdx >= 0 && hoverIdx < n) {
      const hx = idxToX(hoverIdx);
      ctx.strokeStyle = 'rgba(226, 234, 245, 0.25)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, padTop);
      ctx.lineTo(hx, padTop + innerH);
      ctx.stroke();
    }

    // Playhead vertical laser
    const px = idxToX(Math.max(0, Math.min(n - 1, playheadIdx)));
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(px, 2);
    ctx.lineTo(px, h - 14);
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(px - 5, 2);
    ctx.lineTo(px + 5, 2);
    ctx.lineTo(px, 9);
    ctx.closePath();
    ctx.fill();
  }, [
    width,
    plotW,
    n,
    epochs,
    alignedCompare,
    comparing,
    hasRef,
    metric,
    posSubMode,
    kinSubMode,
    yScaleMode,
    playheadIdx,
    hoverIdx,
    selectionRange,
    idxToX,
  ]);

  // Draw 14px Solution Status Dual-Rail (Baseline top / Active Branch bottom)
  useEffect(() => {
    const canvas = railCanvasRef.current;
    if (!canvas) return;
    const h = 16;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = h * dpr;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${h}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, h);

    ctx.fillStyle = palette.axisLabel;
    ctx.font = '10px "Segoe UI", sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(comparing ? '解态 基线/当前' : '解算状态', TIMELINE_LEFT_GUTTER - 10, 11);

    if (n === 0) return;
    const segW = Math.max(1.5, plotW / Math.max(1, n));
    for (let i = 0; i < n; i++) {
      const x = TIMELINE_LEFT_GUTTER + (i / Math.max(1, n)) * plotW;
      if (comparing) {
        const cmp = alignedCompare[i];
        ctx.fillStyle = cmp ? solMeta(cmp.sol).color : '#1b2434';
        ctx.globalAlpha = 0.65;
        ctx.fillRect(x, 2, segW + 0.5, 5);
        ctx.globalAlpha = 1;
        ctx.fillStyle = solMeta(epochs[i].sol).color;
        ctx.fillRect(x, 8, segW + 0.5, 6);
      } else {
        ctx.fillStyle = solMeta(epochs[i].sol).color;
        ctx.fillRect(x, 4, segW + 0.5, 8);
      }
    }
    const px = idxToX(Math.max(0, Math.min(n - 1, playheadIdx)));
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(px - 0.75, 0, 1.5, h);
  }, [width, plotW, n, epochs, alignedCompare, comparing, playheadIdx, idxToX]);

  // Handle pointer dragging for waveform scrubbing / range sweep (with button-release & blur safety guards)
  useEffect(() => {
    if (scrubMode === 'none') return;
    const stopScrub = () => setScrubMode('none');
    const onMove = (e: PointerEvent) => {
      if ((e.buttons & 1) === 0) {
        stopScrub();
        return;
      }
      const idx = clientXToIdx(e.clientX);
      if (scrubMode === 'playhead') {
        onPlayheadChange(idx);
      } else {
        const a = rangeAnchorIdxRef.current;
        onSelectionRangeChange([Math.min(a, idx), Math.max(a, idx)]);
        onPlayheadChange(idx);
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', stopScrub);
    window.addEventListener('pointercancel', stopScrub);
    window.addEventListener('blur', stopScrub);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', stopScrub);
      window.removeEventListener('pointercancel', stopScrub);
      window.removeEventListener('blur', stopScrub);
    };
  }, [scrubMode, clientXToIdx, onPlayheadChange, onSelectionRangeChange]);

  // Handle pointer dragging for Scalpel Track rule resize/move:
  //  - 4px drag threshold prevents accidental clicks from dragging
  //  - (e.buttons & 1) === 0 + pointercancel + blur + Escape make stuck-drag physically impossible
  //  - Preview locally during drag; commit ONCE on pointerup so moving the mouse never loops recomputes!
  useEffect(() => {
    if (!dragRule || !n) return;
    const cancelDrag = () => {
      setDragRule(null);
      setDragPreview(null);
    };
    const computePreview = (clientX: number): LabPatchRule | null => {
      const curIdx = clientXToIdx(clientX);
      let sIdx = dragRule.origStartIdx;
      let eIdx = dragRule.origEndIdx;
      if (dragRule.edge === 'left') {
        sIdx = Math.min(curIdx, eIdx);
      } else if (dragRule.edge === 'right') {
        eIdx = Math.max(curIdx, sIdx);
      } else {
        const delta = curIdx - dragRule.originIdx;
        const span = eIdx - sIdx;
        sIdx = Math.max(0, Math.min(n - 1 - span, dragRule.origStartIdx + delta));
        eIdx = sIdx + span;
      }
      const sEp = epochs[sIdx];
      const eEp = epochs[eIdx];
      if (!sEp || !eEp) return null;
      const def = actionByKey(dragRule.rule.actionKey);
      return {
        ...dragRule.rule,
        windowKind: 'tow',
        week: sEp.week,
        startTow: sEp.tow,
        endTow: def.timing === 'impulse' ? sEp.tow : eEp.tow,
      };
    };
    const onMove = (e: PointerEvent) => {
      if ((e.buttons & 1) === 0) {
        cancelDrag();
        return;
      }
      if (!dragRule.activated && Math.abs(e.clientX - dragRule.startClientX) < 4) {
        return;
      }
      if (!dragRule.activated) {
        setDragRule((prev) => (prev ? { ...prev, activated: true } : null));
      }
      const nextRule = computePreview(e.clientX);
      if (nextRule) setDragPreview(nextRule);
    };
    const onUp = () => {
      const committed = dragPreviewRef.current;
      const wasDragged = dragRule.activated;
      setDragRule(null);
      setDragPreview(null);
      if (wasDragged) {
        justDraggedRef.current = true;
        window.setTimeout(() => {
          justDraggedRef.current = false;
        }, 160);
      }
      if (
        committed &&
        (committed.startTow !== dragRule.rule.startTow ||
          committed.endTow !== dragRule.rule.endTow ||
          committed.week !== dragRule.rule.week)
      ) {
        onUpdateRule(committed);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancelDrag();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', cancelDrag);
    window.addEventListener('blur', cancelDrag);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', cancelDrag);
      window.removeEventListener('blur', cancelDrag);
      window.removeEventListener('keydown', onKey);
    };
  }, [dragRule, n, epochs, clientXToIdx, onUpdateRule]);

  const activeAnchorIdx = useMemo(() => {
    if (!activeBranch?.anchorId || !n) return -1;
    const anc = anchors.find((a) => a.id === activeBranch.anchorId);
    if (!anc) return -1;
    return epochs.findIndex((e) => e.week === anc.week && e.tow >= anc.tow - 0.5);
  }, [activeBranch?.anchorId, anchors, epochs, n]);

  // Never subtract metrics across mismatched time spans: use exact GPST common-window metrics for all A/B deltas!
  const hasCommonDelta = Boolean(comparing && comparison && comparison.matchedEpochs > 0);
  const bm = hasCommonDelta ? comparison?.compareMetrics : undefined;
  const am = hasCommonDelta ? comparison?.activeMetrics : activeBranch?.metrics;
  const hoverEp = hoverIdx !== null ? epochs[hoverIdx] : undefined;
  const hoverCmp = hoverIdx !== null ? alignedCompare[hoverIdx] : undefined;

  const kpis = useMemo(() => {
    const list: {
      key: TimelineMetric;
      label: string;
      value: string;
      delta: { text: string; polarity: 'good' | 'bad' | 'flat' } | null;
    }[] = [
      {
        key: 'ar',
        label: '固定率',
        value: am ? `${am.fixedRatePct.toFixed(1)}%` : '—',
        delta: hasCommonDelta ? fmtDelta(am?.fixedRatePct, bm?.fixedRatePct, 1, '%') : null,
      },
      {
        key: 'ar',
        label: 'Ratio',
        value: am?.medianRatio != null ? am.medianRatio.toFixed(2) : '—',
        delta: hasCommonDelta ? fmtDelta(am?.medianRatio, bm?.medianRatio, 2) : null,
      },
      {
        key: 'position',
        label: hasRef ? '3D' : '跳变',
        value: hasRef
          ? am?.enuRms3d != null
            ? `${(am.enuRms3d * 100).toFixed(1)}cm`
            : '—'
          : am?.maxStepJump != null
            ? `${(am.maxStepJump * 100).toFixed(1)}cm`
            : '—',
        delta: hasCommonDelta
          ? (() => {
              const cur = hasRef ? am?.enuRms3d : am?.maxStepJump;
              const prev = hasRef ? bm?.enuRms3d : bm?.maxStepJump;
              const raw = fmtDelta(cur != null ? cur * 100 : null, prev != null ? prev * 100 : null, 1, 'cm');
              return raw ? { text: raw.text, polarity: raw.polarity === 'good' ? 'bad' : 'good' } : null;
            })()
          : null,
      },
      {
        key: 'qc',
        label: '相RMS',
        value: am?.rmsL != null ? `${(am.rmsL * 1000).toFixed(1)}mm` : '—',
        delta: hasCommonDelta
          ? (() => {
              const raw = fmtDelta(
                am?.rmsL != null ? am.rmsL * 1000 : null,
                bm?.rmsL != null ? bm.rmsL * 1000 : null,
                1,
                'mm',
              );
              return raw ? { text: raw.text, polarity: raw.polarity === 'good' ? 'bad' : 'good' } : null;
            })()
          : null,
      },
      {
        key: 'qc',
        label: '剔/跳',
        value: am ? `${am.totalRejP + am.totalRejL}/${am.totalSlipSig}` : '—',
        delta: hasCommonDelta
          ? (() => {
              const raw = fmtDelta(am ? am.totalRejP + am.totalRejL : null, bm ? bm.totalRejP + bm.totalRejL : null, 0);
              return raw ? { text: raw.text, polarity: raw.polarity === 'good' ? 'bad' : 'good' } : null;
            })()
          : null,
      },
    ];
    if (isPppFamily(mode) && hasAtmoNet) {
      list.push({
        key: 'atmo',
        label: '电离层',
        value: am?.atmAcceptPct != null ? `${am.atmAcceptPct.toFixed(0)}%` : '—',
        delta: hasCommonDelta ? fmtDelta(am?.atmAcceptPct, bm?.atmAcceptPct, 1, '%') : null,
      });
    }
    return list;
  }, [am, bm, hasCommonDelta, hasRef, mode, hasAtmoNet]);

  const curEp = epochs[Math.max(0, Math.min(n - 1, playheadIdx))];

  return (
    <div className="lab-timeline-card" ref={containerRef}>
      {/* Compact Vital Signs & Transport Header */}
      <div className="lab-timeline-head">
        <div className="lab-transport">
          <Tooltip title="播放 / 暂停 (Space)">
            <button type="button" className="lab-icon-btn" onClick={onTogglePlay}>
              {playing ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
            </button>
          </Tooltip>
          <Tooltip title="跳到下一个异常历元 (F)">
            <button type="button" className="lab-icon-btn" onClick={onJumpAnomaly}>
              <ThunderboltOutlined />
            </button>
          </Tooltip>
          {onCaptureAnchorAtPlayhead && (
            <Tooltip title="在当前游标处打新快照锚点 (S)">
              <button type="button" className="lab-icon-btn" onClick={onCaptureAnchorAtPlayhead}>
                <PushpinOutlined />
              </button>
            </Tooltip>
          )}
          <span
            className="lab-playhead-clock"
            title={
              curEp
                ? `UTC ${curEp.utc} · GPS Week ${curEp.week} TOW ${curEp.tow.toFixed(1)}s · 历元 #${curEp.ep}`
                : undefined
            }
          >
            {curEp ? `${fmtUtcTime(curEp.utc)} · ${curEp.tow.toFixed(0)}s · #${curEp.ep}` : '—'}
          </span>
        </div>

        <div className="lab-kpi-strip">
          {comparing && comparison && (
            <Tooltip
              title={
                comparison.matchedEpochs > 0
                  ? `同窗对比（严格按共同 GPST 历元计算）：匹配 ${comparison.matchedEpochs} 历元 · 当前分支 ${comparison.activeTotalEpochs} / 对照 ${comparison.compareTotalEpochs} · ${fmtUtcTime(comparison.commonStartUtc ?? '')} → ${fmtUtcTime(comparison.commonEndUtc ?? '')}`
                  : `当前分支（${comparison.activeTotalEpochs} 历元）与对照分支（${comparison.compareTotalEpochs} 历元）无重叠 GPST 历元，未做跨窗相减`
              }
            >
              <span className={`lab-overlap-pill ${comparison.matchedEpochs === 0 ? 'warn' : ''}`}>
                {comparison.matchedEpochs === 0 ? '无重叠' : `同窗 ${comparison.matchedEpochs}`}
              </span>
            </Tooltip>
          )}
          {kpis.map((k) => (
            <button
              key={k.label}
              type="button"
              className={`lab-kpi-chip ${metric === k.key ? 'active' : ''}`}
              onClick={() => onMetricChange(k.key)}
            >
              <span className="lab-kpi-label">{k.label}</span>
              <strong className="lab-kpi-val">{k.value}</strong>
              {k.delta && <em className={`lab-kpi-delta ${k.delta.polarity}`}>{k.delta.text}</em>}
            </button>
          ))}
        </div>

        <div className="lab-metric-pills">
          {metric === 'position' &&
            (hasRef ? (
              <div className="lab-sub-pills">
                <button
                  type="button"
                  className={`lab-mini-pill ${posSubMode === '3d' ? 'active' : ''}`}
                  onClick={() => setPosSubMode('3d')}
                >
                  3D
                </button>
                <button
                  type="button"
                  className={`lab-mini-pill ${posSubMode === 'enu' ? 'active' : ''}`}
                  onClick={() => setPosSubMode('enu')}
                >
                  E/N/U
                </button>
              </div>
            ) : (
              <div className="lab-sub-pills">
                <button
                  type="button"
                  className={`lab-mini-pill ${kinSubMode === 'jump' ? 'active' : ''}`}
                  onClick={() => setKinSubMode('jump')}
                >
                  跳变
                </button>
                <button
                  type="button"
                  className={`lab-mini-pill ${kinSubMode === 'sig' ? 'active' : ''}`}
                  onClick={() => setKinSubMode('sig')}
                >
                  σ3D
                </button>
                {comparing && (
                  <button
                    type="button"
                    className={`lab-mini-pill ${kinSubMode === 'delta' ? 'active' : ''}`}
                    onClick={() => setKinSubMode('delta')}
                  >
                    Δ轨迹
                  </button>
                )}
              </div>
            ))}
          <Tooltip title="切换波形纵轴缩放：全幅 → P95 防飞点截断（单点大跳变不压扁厘米波动）→ 对数纵轴">
            <button
              type="button"
              className={`lab-pill-btn scale ${yScaleMode !== 'auto' ? 'active' : ''}`}
              onClick={() => setYScaleMode((m) => (m === 'auto' ? 'p95' : m === 'p95' ? 'log' : 'auto'))}
            >
              {yScaleMode === 'auto' ? '全幅' : yScaleMode === 'p95' ? 'P95' : '对数'}
            </button>
          </Tooltip>
          {(
            [
              ['position', hasRef ? '误差' : '轨迹'],
              ['ar', 'AR'],
              ['qc', '残差'],
              ...(isPppFamily(mode) ? [['atmo', '大气']] : []),
            ] as [TimelineMetric, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`lab-pill-btn ${metric === id ? 'active' : ''}`}
              onClick={() => onMetricChange(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Waveform Canvas */}
      <div
        className="lab-wave-wrap"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          const idx = clientXToIdx(e.clientX);
          if (e.shiftKey) {
            rangeAnchorIdxRef.current = idx;
            onSelectionRangeChange([idx, idx]);
            setScrubMode('range');
          } else {
            onPlayheadChange(idx);
            setScrubMode('playhead');
          }
        }}
        onPointerMove={(e) => setHoverIdx(clientXToIdx(e.clientX))}
        onPointerLeave={() => setHoverIdx(null)}
      >
        <canvas ref={waveCanvasRef} className="lab-wave-canvas" />
        {hoverEp && hoverIdx !== null && (
          <div
            className="lab-wave-tooltip"
            style={{
              left: Math.min(width - 210, Math.max(TIMELINE_LEFT_GUTTER + 8, idxToX(hoverIdx) + 12)),
            }}
          >
            <div>
              <strong>{fmtUtcTime(hoverEp.utc)}</strong> · ep {hoverEp.ep} ·{' '}
              <span style={{ color: solMeta(hoverEp.sol).color }}>{solMeta(hoverEp.sol).label}</span>
            </div>
            <div>
              {hasRef && hoverEp.enu
                ? posSubMode === 'enu'
                  ? `E ${(hoverEp.enu[0] * 100).toFixed(1)} · N ${(hoverEp.enu[1] * 100).toFixed(1)} · U ${(hoverEp.enu[2] * 100).toFixed(1)}cm`
                  : `3D ${(Math.hypot(...hoverEp.enu) * 100).toFixed(1)}cm`
                : `跳变 ${((hoverEp.stepJump ?? 0) * 100).toFixed(1)}cm · σ3D ${((hoverEp.posSig3d ?? 0) * 100).toFixed(1)}cm`}
              {' · '}RT {hoverEp.arRatio?.toFixed(2) ?? '—'}
              {' · '}RMS_L {hoverEp.rmsL != null ? `${(hoverEp.rmsL * 1000).toFixed(1)}mm` : '—'}
            </div>
            {hoverCmp && (
              <div className="muted">
                基线：{solMeta(hoverCmp.sol).label} · RT {hoverCmp.arRatio?.toFixed(2) ?? '—'}
              </div>
            )}
            {hoverEp.ctrl && <div className="hit">命中：{hoverEp.ctrl}</div>}
          </div>
        )}
      </div>

      {/* 16px Solution Status Dual-Rail */}
      <div
        className="lab-rail-wrap"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          onPlayheadChange(clientXToIdx(e.clientX));
          setScrubMode('playhead');
        }}
      >
        <canvas ref={railCanvasRef} />
      </div>

      {/* Interactive Intervention Rule Track (干预规则轨) */}
      <div className="lab-scalpel-track">
        <div className="lab-scalpel-gutter" style={{ width: TIMELINE_LEFT_GUTTER }}>
          <span>干预规则轨</span>
          <small>{rules.filter((r) => r.enabled).length} 条生效</small>
        </div>
        <div className="lab-scalpel-lane" style={{ width: plotW }}>
          {/* Pre-anchor dimmed curtain */}
          {activeAnchorIdx > 0 && (
            <div
              className="lab-anchor-curtain"
              style={{ width: Math.max(0, idxToX(activeAnchorIdx) - TIMELINE_LEFT_GUTTER) }}
            />
          )}

          {/* Snapshot Anchor Diamonds (ordered #1, #2, #3... chronologically by GPST) */}
          {numberedAnchors.map(({ anchor: anc, seq }) => {
            const idx = epochs.findIndex((e) => e.week === anc.week && Math.abs(e.tow - anc.tow) <= 1.5);
            if (idx < 0) return null;
            const left = idxToX(idx) - TIMELINE_LEFT_GUTTER;
            const isActive = activeBranch?.anchorId === anc.id;
            return (
              <Tooltip
                key={anc.id}
                title={`锚点 #${seq} · TOW ${anc.tow.toFixed(0)}s (${(anc.bytes / 1024).toFixed(0)} KB)${onSelectAnchor ? ' · 点击定位并设为起跑锚点' : ''}`}
              >
                <button
                  type="button"
                  className={`lab-anchor-pin ${isActive ? 'active' : ''}`}
                  style={{ left }}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectAnchor?.(isActive ? null : anc.id);
                  }}
                />
              </Tooltip>
            );
          })}

          {/* Surgical Rule Clips */}
          {rules.length === 0 ? (
            <div className="lab-scalpel-empty">
              在下方矩阵拖拽选区或选中卫星按 <kbd>X</kbd>/<kbd>D</kbd>/<kbd>B</kbd>/<kbd>R</kbd>/<kbd>C</kbd>{' '}
              施加干预规则
            </div>
          ) : (
            <div className="lab-scalpel-rows">
              {rules.map((rawRule) => {
                const rule = dragPreview && dragPreview.id === rawRule.id ? dragPreview : rawRule;
                const def = actionByKey(rule.actionKey);
                const span = ruleEpochSpan(rule, epochs);
                const sIdx = span?.startIdx ?? 0;
                const eIdx = span?.endIdx ?? Math.max(0, n - 1);
                const left = idxToX(sIdx) - TIMELINE_LEFT_GUTTER;
                const right = idxToX(eIdx) - TIMELINE_LEFT_GUTTER;
                const clipW = def.timing === 'impulse' ? 16 : Math.max(28, right - left);
                const isSelected = selectedRuleId === rule.id;
                const isDraggingThis = dragRule?.rule.id === rule.id && dragRule.activated;
                const scaleVal = extractRuleScale(rule);
                const confirmedHits = span?.hitIndices.length ?? 0;
                const targetTokens = parseRuleTargetTokens(rule);

                const clipNode = (
                  <div
                    className={`lab-scalpel-clip ${def.timing} ${!rule.enabled ? 'muted' : ''} ${isSelected ? 'selected' : ''} ${isDraggingThis ? 'dragging' : ''} ${confirmedHits === 0 && rule.enabled ? 'unhit' : ''}`}
                    style={{
                      left: def.timing === 'impulse' ? left - 8 : left,
                      width: clipW,
                      borderColor: def.color,
                      backgroundColor: rule.enabled ? `${def.color}24` : 'transparent',
                      color: def.color,
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (justDraggedRef.current) return;
                      onSelectRule(rule.id);
                      if (scaleVal !== null) {
                        setScalePopoverRuleId((prev) => (prev === rule.id ? null : rule.id));
                      }
                    }}
                  >
                    {def.timing === 'range' && (
                      <span
                        className="lab-clip-handle left"
                        onPointerDown={(e) => {
                          if (e.button !== 0) return;
                          e.preventDefault();
                          e.stopPropagation();
                          setScalePopoverRuleId(null);
                          setDragPreview(null);
                          setDragRule({
                            rule: rawRule,
                            edge: 'left',
                            startClientX: e.clientX,
                            originIdx: clientXToIdx(e.clientX),
                            origStartIdx: sIdx,
                            origEndIdx: eIdx,
                            activated: false,
                          });
                        }}
                      />
                    )}
                    <span
                      className="lab-clip-label"
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        e.preventDefault();
                        e.stopPropagation();
                        setDragPreview(null);
                        setDragRule({
                          rule: rawRule,
                          edge: 'move',
                          startClientX: e.clientX,
                          originIdx: clientXToIdx(e.clientX),
                          origStartIdx: sIdx,
                          origEndIdx: eIdx,
                          activated: false,
                        });
                      }}
                    >
                      {def.timing === 'impulse' ? '⚡ ' : ''}
                      {ruleShortCaption(rule)}
                    </span>
                    <span className="lab-clip-actions">
                      <button
                        type="button"
                        title={rule.enabled ? '静音此刀 (M)' : '启用此刀 (M)'}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleMuteRule(rule.id);
                        }}
                      >
                        {rule.enabled ? <EyeOutlined /> : <EyeInvisibleOutlined />}
                      </button>
                      <button
                        type="button"
                        title="删除此刀"
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          setScalePopoverRuleId((prev) => (prev === rule.id ? null : prev));
                          onDeleteRule(rule.id);
                        }}
                      >
                        <CloseOutlined />
                      </button>
                    </span>
                    {def.timing === 'range' && (
                      <span
                        className="lab-clip-handle right"
                        onPointerDown={(e) => {
                          if (e.button !== 0) return;
                          e.preventDefault();
                          e.stopPropagation();
                          setScalePopoverRuleId(null);
                          setDragPreview(null);
                          setDragRule({
                            rule: rawRule,
                            edge: 'right',
                            startClientX: e.clientX,
                            originIdx: clientXToIdx(e.clientX),
                            origStartIdx: sIdx,
                            origEndIdx: eIdx,
                            activated: false,
                          });
                        }}
                      />
                    )}
                    {/* Real ep.ctrl hit-receipt glowing ticks */}
                    {span && span.hitIndices.length > 0 && def.timing === 'range' && (
                      <span className="lab-hit-bar" style={{ backgroundColor: def.color }} />
                    )}
                  </div>
                );

                return (
                  <div key={rule.id} className="lab-scalpel-row">
                    <Tooltip
                      mouseEnterDelay={0.22}
                      open={isDraggingThis || scalePopoverRuleId === rule.id ? false : undefined}
                      title={
                        <div className="lab-clip-tooltip">
                          <div>
                            <strong>{def.label}</strong>
                            {scaleVal !== null ? ` · ×${scaleVal}` : ''}
                          </div>
                          <div>
                            作用对象（共 {targetTokens.length} 项）：
                            {targetTokens.map((t) => t.stem).join('、')}
                          </div>
                          <div>时段：{formatWindowSpec(rule)}</div>
                          <div>
                            {confirmedHits > 0 ? `已确认命中 ${confirmedHits} 历元` : '尚未命中或已静音'}
                            {scaleVal !== null ? ' · 点击弹出倍率调节' : ''}
                          </div>
                        </div>
                      }
                    >
                      {scaleVal !== null ? (
                        <Popover
                          trigger="click"
                          placement="bottom"
                          open={scalePopoverRuleId === rule.id && !isDraggingThis}
                          onOpenChange={(open) => {
                            if (!open) setScalePopoverRuleId(null);
                          }}
                          title={`调节倍率 · ${def.label}`}
                          content={
                            <RuleScalePicker
                              rule={rawRule}
                              scaleVal={scaleVal}
                              onApply={(nextScale) => onUpdateRule(replaceRuleScale(rawRule, nextScale))}
                              onClose={() => setScalePopoverRuleId(null)}
                            />
                          }
                        >
                          {clipNode}
                        </Popover>
                      ) : (
                        clipNode
                      )}
                    </Tooltip>
                  </div>
                );
              })}
            </div>
          )}

          {/* Synchronized Playhead hairline through Scalpel Track */}
          {n > 0 && (
            <div
              className="lab-scalpel-playhead"
              style={{ left: idxToX(Math.max(0, Math.min(n - 1, playheadIdx))) - TIMELINE_LEFT_GUTTER }}
            />
          )}
        </div>
      </div>
    </div>
  );
}
