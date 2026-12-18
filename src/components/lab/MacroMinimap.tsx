/**
 * Compact Full-Run Macro Minimap & Anchor Slicer (36px).
 *
 * Ergonomic NLE-style timeline controls:
 *  - Grab hand cursor (`grab`/`grabbing`) inside viewport to pan smoothly without jump
 *  - Left/right 7px border handles (`ew-resize`) to stretch/shrink window freely (30..1200 epochs)
 *  - Mouse wheel zoom centered on cursor epoch
 *  - Vertical amber anchor slice cuts: double-click any anchor-bounded segment (or use `< 锚段 >`)
 *    to snap the surgical viewport cleanly between Anchor A and Anchor B, alongside quick `180/300/600` presets.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Tooltip } from 'antd';
import { LeftOutlined, RightOutlined } from '@ant-design/icons';
import type { LabAnchor, LabBranchOverview } from '../../../contracts';
import { solMeta } from '../../lab/registry';
import { TIMELINE_LEFT_GUTTER } from './SurgicalTimeline';

export const MIN_WINDOW_EPOCHS = 30;
export const MAX_WINDOW_EPOCHS = 1200;

export interface AnchorSegment {
  idx: number;
  start: number;
  end: number; // exclusive epoch index
}

/** Partition `[0, totalEpochs)` into contiguous video-editor-style segments split by anchor positions. */
export function buildAnchorSegments(totalEpochs: number, anchorIndices: number[]): AnchorSegment[] {
  if (totalEpochs <= 0) return [];
  const cuts = [...new Set(anchorIndices.map((i) => Math.round(i)).filter((i) => i > 0 && i < totalEpochs))].sort(
    (a, b) => a - b,
  );
  const bounds = [0, ...cuts, totalEpochs];
  const segments: AnchorSegment[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    if (bounds[i + 1] > bounds[i]) {
      segments.push({ idx: i, start: bounds[i], end: bounds[i + 1] });
    }
  }
  return segments;
}

export interface SolvedSliceOverlay {
  /** Inclusive start epoch index in `overview` (0-based). */
  startIdx: number;
  /** Exclusive end epoch index in `overview`. */
  endIdx: number;
  overview: LabBranchOverview;
}

interface MacroMinimapProps {
  overview: LabBranchOverview;
  /** When viewing a partial A→B trial branch, `overview` stays on full Baseline while `solvedSlice`
   *  highlights the computed surgical segment in place without collapsing anchors or full-run navigation. */
  solvedSlice?: SolvedSliceOverlay | null;
  anchors: LabAnchor[];
  windowStartIdx: number;
  windowSize: number;
  loading?: boolean;
  onWindowChange: (nextStartIdx: number, nextSize?: number) => void;
  onExpandFull?: () => void;
  onNotice?: (text: string) => void;
}

const WINDOW_PRESETS = [180, 300, 600] as const;

type DragState =
  | { kind: 'move'; grabOffsetEpochs: number }
  | { kind: 'left'; fixedEnd: number }
  | { kind: 'right'; fixedStart: number };

export default function MacroMinimap({
  overview,
  solvedSlice,
  anchors,
  windowStartIdx,
  windowSize,
  loading,
  onWindowChange,
  onExpandFull,
  onNotice,
}: MacroMinimapProps) {
  const canvasWrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [plotW, setPlotW] = useState(540);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [dragPreview, setDragPreview] = useState<{ start: number; size: number } | null>(null);
  const dragPreviewRef = useRef<{ start: number; size: number } | null>(null);
  const [cursorStyle, setCursorStyle] = useState<'grab' | 'grabbing' | 'ew-resize' | 'pointer'>('pointer');
  const [hoverSeg, setHoverSeg] = useState<AnchorSegment | null>(null);

  useEffect(() => {
    const el = canvasWrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = Math.floor(entries[0]?.contentRect.width ?? 540);
      if (w > 80) setPlotW(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const total = Math.max(1, overview.totalEpochs);
  const displayStartIdx = dragPreview ? dragPreview.start : windowStartIdx;
  const effectiveWinSize = Math.min(total, Math.max(1, dragPreview ? dragPreview.size : windowSize));

  // Map anchors to global epoch indices using GPST TOW when available so resumed branches align accurately.
  const mappedAnchors = useMemo(() => {
    const pts = overview.points;
    const firstPt = pts[0];
    const lastPt = pts[pts.length - 1];
    const towSpan = firstPt && lastPt ? (lastPt.week - firstPt.week) * 604800 + (lastPt.tow - firstPt.tow) : 0;
    const list: { anchor: LabAnchor; frac: number; epochIdx: number }[] = [];
    for (const anc of anchors) {
      let frac: number;
      if (firstPt && towSpan > 0) {
        const dt = (anc.week - firstPt.week) * 604800 + (anc.tow - firstPt.tow);
        if (dt < -1 || dt > towSpan + 1) continue;
        frac = Math.max(0, Math.min(1, dt / towSpan));
      } else {
        if (anc.ep < 1 || anc.ep > total) continue;
        frac = Math.max(0, anc.ep - 1) / total;
      }
      list.push({ anchor: anc, frac, epochIdx: Math.round(frac * total) });
    }
    return list;
  }, [overview.points, anchors, total]);

  const segments = useMemo(
    () =>
      buildAnchorSegments(
        total,
        mappedAnchors.map((a) => a.epochIdx),
      ),
    [total, mappedAnchors],
  );

  // Locate which anchor segment currently contains the center of the viewport
  const currentSegIdx = useMemo(() => {
    if (segments.length <= 1) return 0;
    const mid = windowStartIdx + effectiveWinSize / 2;
    const idx = segments.findIndex((s) => mid >= s.start && mid < s.end);
    return idx >= 0 ? idx : segments.length - 1;
  }, [segments, windowStartIdx, effectiveWinSize]);

  const focusSegment = useCallback(
    (seg: AnchorSegment) => {
      const span = seg.end - seg.start;
      if (span > MAX_WINDOW_EPOCHS) {
        onWindowChange(seg.start, MAX_WINDOW_EPOCHS);
        onNotice?.(
          `锚段 #${seg.start + 1}..${seg.end} 共 ${span} 历元，已定位至起点精看前 ${MAX_WINDOW_EPOCHS} 历元（可按 S 打新锚点继续切分）`,
        );
      } else {
        onWindowChange(seg.start, Math.max(10, span));
      }
    },
    [onWindowChange, onNotice],
  );

  const clientXToEpoch = useCallback(
    (clientX: number) => {
      const el = canvasRef.current;
      if (!el) return 0;
      const rect = el.getBoundingClientRect();
      const rel = clientX - rect.left;
      const frac = Math.max(0, Math.min(1, rel / Math.max(1, plotW)));
      return frac * total;
    },
    [plotW, total],
  );

  const getBrushBoundsPx = useCallback(() => {
    const bx = (displayStartIdx / total) * plotW;
    const bw = Math.max(12, (effectiveWinSize / total) * plotW);
    return { left: bx, right: bx + bw, width: bw };
  }, [displayStartIdx, effectiveWinSize, total, plotW]);

  const hitZone = useCallback(
    (clientX: number): 'left' | 'right' | 'body' | 'outside' => {
      const el = canvasRef.current;
      if (!el) return 'outside';
      const rel = clientX - el.getBoundingClientRect().left;
      const { left, right, width } = getBrushBoundsPx();
      const edgeTol = Math.min(7, Math.max(4, width * 0.22));
      if (Math.abs(rel - left) <= edgeTol) return 'left';
      if (Math.abs(rel - right) <= edgeTol) return 'right';
      if (rel > left && rel < right) return 'body';
      return 'outside';
    },
    [getBrushBoundsPx],
  );

  // Canvas draw
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const h = 28;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = plotW * dpr;
    canvas.height = h * dpr;
    canvas.style.width = `${plotW}px`;
    canvas.style.height = `${h}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, plotW, h);

    ctx.fillStyle = 'rgba(8, 12, 20, 0.72)';
    ctx.fillRect(0, 0, plotW, h);

    const pts = overview.points;
    if (pts.length > 0) {
      const segW = Math.max(1, plotW / pts.length);
      let maxVal = 10;
      for (const p of pts) {
        if (p.metricVal !== null && p.metricVal > maxVal) maxVal = Math.min(200, p.metricVal);
      }
      ctx.save();
      if (solvedSlice) ctx.globalAlpha = 0.5;
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const x = (i / pts.length) * plotW;
        // Bottom 6px solution status macro strip
        ctx.fillStyle = solMeta(p.sol).color;
        ctx.fillRect(x, h - 7, segW + 0.5, 6);

        // Upper spike bar
        if (p.metricVal !== null && p.metricVal > 0.5) {
          const barH = Math.min(16, (Math.min(p.metricVal, maxVal) / maxVal) * 16);
          ctx.fillStyle = p.anomaly ? 'rgba(242, 116, 136, 0.82)' : 'rgba(91, 157, 255, 0.35)';
          ctx.fillRect(x, h - 8 - barH, Math.max(1.2, segW), barH);
        }
      }
      ctx.restore();

      // Overlay the partial surgical branch's solved slice at full contrast + crisp emerald cap
      if (solvedSlice && solvedSlice.endIdx > solvedSlice.startIdx) {
        const sx = (solvedSlice.startIdx / total) * plotW;
        const sw = Math.max(4, ((solvedSlice.endIdx - solvedSlice.startIdx) / total) * plotW);
        ctx.fillStyle = 'rgba(8, 12, 20, 0.86)';
        ctx.fillRect(sx, 0, sw, h);
        const sPts = solvedSlice.overview.points;
        if (sPts.length > 0) {
          const sSegW = Math.max(1, sw / sPts.length);
          for (let i = 0; i < sPts.length; i++) {
            const p = sPts[i];
            const x = sx + (i / sPts.length) * sw;
            ctx.fillStyle = solMeta(p.sol).color;
            ctx.fillRect(x, h - 7, sSegW + 0.5, 6);
            if (p.metricVal !== null && p.metricVal > 0.5) {
              const barH = Math.min(16, (Math.min(p.metricVal, maxVal) / maxVal) * 16);
              ctx.fillStyle = p.anomaly ? 'rgba(242, 116, 136, 0.92)' : 'rgba(63, 211, 148, 0.52)';
              ctx.fillRect(x, h - 8 - barH, Math.max(1.2, sSegW), barH);
            }
          }
        }
        ctx.fillStyle = '#3fd394';
        ctx.fillRect(sx, 0, sw, 2);
      }
    }

    // Subtle hovered anchor-segment highlight so double-click slicing feels tangible
    if (hoverSeg && segments.length > 1 && !drag) {
      const sx = (hoverSeg.start / total) * plotW;
      const sw = ((hoverSeg.end - hoverSeg.start) / total) * plotW;
      ctx.fillStyle = 'rgba(242, 184, 87, 0.09)';
      ctx.fillRect(sx, 0, sw, h);
    }

    // Saved snapshot anchor diamonds + subtle vertical video-editor slice cut hairlines
    for (const { frac } of mappedAnchors) {
      const x = frac * plotW;
      ctx.strokeStyle = 'rgba(242, 184, 87, 0.42)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x + 0.5, 8);
      ctx.lineTo(x + 0.5, h);
      ctx.stroke();

      ctx.fillStyle = '#f2b857';
      ctx.beginPath();
      ctx.moveTo(x, 1);
      ctx.lineTo(x + 3.5, 4.5);
      ctx.lineTo(x, 8);
      ctx.lineTo(x - 3.5, 4.5);
      ctx.closePath();
      ctx.fill();
    }

    // Draggable & edge-resizable active viewport brush
    const { left: bx, width: bw } = getBrushBoundsPx();
    ctx.fillStyle = 'rgba(91, 157, 255, 0.24)';
    ctx.fillRect(bx, 1, bw, h - 2);
    ctx.strokeStyle = '#7eb2ff';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(bx + 0.5, 1, bw - 1, h - 2);
    // Crisp left/right grip ticks on the brush borders
    ctx.fillStyle = '#b9d6ff';
    ctx.fillRect(bx + 1, 8, 2, h - 16);
    ctx.fillRect(bx + bw - 3, 8, 2, h - 16);
  }, [plotW, overview, solvedSlice, mappedAnchors, segments.length, hoverSeg, drag, total, getBrushBoundsPx]);

  // Native non-passive wheel zoom centered on cursor epoch
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      if (total <= MIN_WINDOW_EPOCHS) return;
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, plotW)));
      const anchorEp = frac * total;
      const factor = e.deltaY < 0 ? 0.78 : 1.28;
      const maxCap = Math.min(total, MAX_WINDOW_EPOCHS);
      const nextSize = Math.max(MIN_WINDOW_EPOCHS, Math.min(maxCap, Math.round(effectiveWinSize * factor)));
      if (nextSize === effectiveWinSize) return;
      // Preserve relative position of anchorEp within viewport when inside, else center on anchorEp
      const relInWin =
        anchorEp >= windowStartIdx && anchorEp <= windowStartIdx + effectiveWinSize
          ? (anchorEp - windowStartIdx) / Math.max(1, effectiveWinSize)
          : 0.5;
      const nextStart = Math.max(0, Math.min(total - nextSize, Math.round(anchorEp - relInWin * nextSize)));
      onWindowChange(nextStart, nextSize);
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [total, plotW, effectiveWinSize, windowStartIdx, onWindowChange]);

  // Active pointer drag (pan / left-resize / right-resize). When `solvedSlice` is active, preview at 60fps
  // and commit on pointerup so dragging past the partial slice never spawns repeated IPSPOS runs per pixel.
  useEffect(() => {
    if (!drag) return;
    const stopDrag = () => {
      const pending = dragPreviewRef.current;
      dragPreviewRef.current = null;
      setDragPreview(null);
      setDrag(null);
      setCursorStyle('grab');
      if (pending) {
        onWindowChange(pending.start, pending.size);
      }
    };
    const emitOrPreview = (nextStart: number, nextSize?: number) => {
      if (solvedSlice) {
        const preview = { start: nextStart, size: nextSize ?? effectiveWinSize };
        dragPreviewRef.current = preview;
        setDragPreview(preview);
      } else {
        onWindowChange(nextStart, nextSize);
      }
    };
    const onMove = (e: PointerEvent) => {
      if ((e.buttons & 1) === 0) {
        stopDrag();
        return;
      }
      const ep = clientXToEpoch(e.clientX);
      const maxCap = Math.min(total, MAX_WINDOW_EPOCHS);
      if (drag.kind === 'move') {
        const nextStart = Math.max(0, Math.min(total - effectiveWinSize, Math.round(ep - drag.grabOffsetEpochs)));
        emitOrPreview(nextStart);
      } else if (drag.kind === 'left') {
        const minStart = Math.max(0, drag.fixedEnd - maxCap);
        const maxStart = Math.max(0, drag.fixedEnd - Math.min(MIN_WINDOW_EPOCHS, total));
        const nextStart = Math.max(minStart, Math.min(maxStart, Math.round(ep)));
        emitOrPreview(nextStart, Math.max(1, drag.fixedEnd - nextStart));
      } else if (drag.kind === 'right') {
        const minEnd = Math.min(total, drag.fixedStart + Math.min(MIN_WINDOW_EPOCHS, total));
        const maxEnd = Math.min(total, drag.fixedStart + maxCap);
        const nextEnd = Math.max(minEnd, Math.min(maxEnd, Math.round(ep)));
        emitOrPreview(drag.fixedStart, Math.max(1, nextEnd - drag.fixedStart));
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', stopDrag);
    window.addEventListener('pointercancel', stopDrag);
    window.addEventListener('blur', stopDrag);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', stopDrag);
      window.removeEventListener('pointercancel', stopDrag);
      window.removeEventListener('blur', stopDrag);
    };
  }, [drag, solvedSlice, clientXToEpoch, total, effectiveWinSize, onWindowChange]);

  const endIdx = Math.min(total - 1, displayStartIdx + effectiveWinSize - 1);
  const currentSeg = segments[currentSegIdx];

  return (
    <div className="lab-minimap-card">
      <div
        className="lab-minimap-gutter"
        style={{ width: TIMELINE_LEFT_GUTTER }}
        title={
          solvedSlice
            ? `当前分支局部已算 #${solvedSlice.startIdx + 1}..${solvedSlice.endIdx}（共 ${solvedSlice.endIdx - solvedSlice.startIdx} 历元）；总览保持基线全段 ${total} 历元与全部锚段，点击其它锚段可立即跳转浏览`
            : `全时段共 ${total} 历元`
        }
      >
        <div className="lab-minimap-title">
          <span>全时段总览</span>
          {loading && <em className="lab-minimap-load">载入中</em>}
        </div>
        <small>
          #{displayStartIdx + 1}..{endIdx + 1} / {total}
        </small>
      </div>

      <div className="lab-minimap-track">
        <div
          className="lab-minimap-canvas-wrap"
          ref={canvasWrapRef}
          style={{ cursor: drag ? (drag.kind === 'move' ? 'grabbing' : 'ew-resize') : cursorStyle }}
          title={
            hoverSeg && segments.length > 1
              ? `锚段 ${hoverSeg.idx + 1}/${segments.length} (#${hoverSeg.start + 1}..${hoverSeg.end}) · 双击聚焦此锚段 · 拖动平移 / 拖边缘缩放 / 滚轮缩放`
              : '拖动视窗平移 · 拖拽左右边缘拉伸 · 滚轮缩放视窗跨度'
          }
        >
          <canvas
            ref={canvasRef}
            className="lab-minimap-canvas"
            onPointerMove={(e) => {
              if (drag) return;
              const z = hitZone(e.clientX);
              setCursorStyle(z === 'body' ? 'grab' : z === 'left' || z === 'right' ? 'ew-resize' : 'pointer');
              if (segments.length > 1) {
                const ep = clientXToEpoch(e.clientX);
                const seg = segments.find((s) => ep >= s.start && ep < s.end) ?? segments[segments.length - 1];
                setHoverSeg(seg ?? null);
              }
            }}
            onPointerLeave={() => {
              if (!drag) setHoverSeg(null);
            }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              const ep = clientXToEpoch(e.clientX);
              const z = hitZone(e.clientX);
              if (z === 'left') {
                setDrag({ kind: 'left', fixedEnd: Math.min(total, windowStartIdx + effectiveWinSize) });
              } else if (z === 'right') {
                setDrag({ kind: 'right', fixedStart: windowStartIdx });
              } else if (z === 'body') {
                setDrag({ kind: 'move', grabOffsetEpochs: ep - windowStartIdx });
              } else {
                const nextStart = Math.max(
                  0,
                  Math.min(total - effectiveWinSize, Math.round(ep - effectiveWinSize / 2)),
                );
                onWindowChange(nextStart);
                setDrag({ kind: 'move', grabOffsetEpochs: effectiveWinSize / 2 });
              }
            }}
            onDoubleClick={(e) => {
              if (segments.length <= 1) return;
              const ep = clientXToEpoch(e.clientX);
              const seg = segments.find((s) => ep >= s.start && ep < s.end) ?? segments[segments.length - 1];
              if (seg) focusSegment(seg);
            }}
          />
        </div>

        <div className="lab-minimap-controls">
          {solvedSlice && onExpandFull && (
            <>
              <Tooltip
                title={`当前实验分支仅算了局部 #${solvedSlice.startIdx + 1}..${solvedSlice.endIdx}，点击立即贯通解算全部 ${total} 历元`}
              >
                <button type="button" className="expand-full" onClick={onExpandFull}>
                  算全段
                </button>
              </Tooltip>
              <span className="lab-minimap-sep" aria-hidden="true" />
            </>
          )}
          {segments.length > 1 && (
            <>
              <Tooltip title="切到上一个锚点分段">
                <button
                  type="button"
                  disabled={currentSegIdx <= 0}
                  onClick={() => focusSegment(segments[Math.max(0, currentSegIdx - 1)])}
                >
                  <LeftOutlined />
                </button>
              </Tooltip>
              <Tooltip
                title={
                  currentSeg
                    ? `聚焦当前锚段 ${currentSeg.idx + 1}/${segments.length} (#${currentSeg.start + 1}..${currentSeg.end}，双击总览条任意锚段亦可聚焦)`
                    : '按锚点分段浏览'
                }
              >
                <button
                  type="button"
                  className={
                    currentSeg &&
                    windowStartIdx === currentSeg.start &&
                    effectiveWinSize === Math.min(MAX_WINDOW_EPOCHS, currentSeg.end - currentSeg.start)
                      ? 'active seg'
                      : 'seg'
                  }
                  onClick={() => currentSeg && focusSegment(currentSeg)}
                >
                  锚段 {currentSegIdx + 1}/{segments.length}
                </button>
              </Tooltip>
              <Tooltip title="切到下一个锚点分段">
                <button
                  type="button"
                  disabled={currentSegIdx >= segments.length - 1}
                  onClick={() => focusSegment(segments[Math.min(segments.length - 1, currentSegIdx + 1)])}
                >
                  <RightOutlined />
                </button>
              </Tooltip>
              <span className="lab-minimap-sep" aria-hidden="true" />
            </>
          )}
          <Tooltip title="向前滑动一个分析窗">
            <button
              type="button"
              disabled={windowStartIdx <= 0}
              onClick={() => onWindowChange(Math.max(0, windowStartIdx - Math.floor(effectiveWinSize * 0.8)))}
            >
              <LeftOutlined />
            </button>
          </Tooltip>
          {WINDOW_PRESETS.map((sz) => (
            <button
              key={sz}
              type="button"
              className={windowSize === sz ? 'active' : ''}
              title={`每窗精看 ${sz} 历元`}
              onClick={() => onWindowChange(windowStartIdx, sz)}
            >
              {sz}
            </button>
          ))}
          <Tooltip title="向后滑动一个分析窗">
            <button
              type="button"
              disabled={endIdx >= total - 1}
              onClick={() =>
                onWindowChange(
                  Math.min(Math.max(0, total - effectiveWinSize), windowStartIdx + Math.floor(effectiveWinSize * 0.8)),
                )
              }
            >
              <RightOutlined />
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  );
}
