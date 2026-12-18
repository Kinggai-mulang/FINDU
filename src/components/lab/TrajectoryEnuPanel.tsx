/**
 * 60fps High-DPI Canvas E-N Plane Trajectory/Scatter + Tightly Attached U-Axis Series.
 *
 * Dual-mode adaptation without extra IPC (uses `ep.enu` when truth exists, or local WGS-84 ENU
 * projected from `ep.xyz` for kinematic runs without truth):
 *  - E-N Plane: Baseline dashed trajectory vs Active solution-colored trajectory, truth crosshair
 *    & concentric precision rings, plus live playhead green/red shift vector (`Baseline -> Active`).
 *  - Attached U Series: Epoch-aligned vertical error / elevation strip right beneath E-N with
 *    synchronized playhead laser and click/drag reverse scrubbing.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Tooltip } from 'antd';
import type { LabBranchData } from '../../../contracts';
import { findAlignedEpoch } from '../../lab/causal';
import { solMeta } from '../../lab/registry';

export type EnuScopeMode = 'window' | 'local30';

interface TrajectoryEnuPanelProps {
  activeData?: LabBranchData | null;
  compareData?: LabBranchData | null;
  playheadIdx: number;
  onPlayheadChange: (idx: number) => void;
}

interface EnuSample {
  idx: number;
  ep: number;
  sol: number;
  e: number; // meters
  n: number; // meters
  u: number; // meters
}

/** Exact WGS-84 ECEF -> local East-North-Up (meters) relative to `origin` ECEF (meters). */
export function ecefToLocalEnu(
  xyz: [number, number, number],
  origin: [number, number, number],
): [number, number, number] {
  const [x0, y0, z0] = origin;
  const dx = xyz[0] - x0;
  const dy = xyz[1] - y0;
  const dz = xyz[2] - z0;

  const a = 6378137.0;
  const f = 1 / 298.257223563;
  const e2 = f * (2 - f);
  const p = Math.hypot(x0, y0);
  const lon = Math.atan2(y0, x0);
  let lat = Math.atan2(z0, p * (1 - e2));
  for (let i = 0; i < 4; i++) {
    const sinLat = Math.sin(lat);
    const nRad = a / Math.sqrt(1 - e2 * sinLat * sinLat);
    lat = Math.atan2(z0 + e2 * nRad * sinLat, p);
  }
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);

  const e = -sinLon * dx + cosLon * dy;
  const n = -sinLat * cosLon * dx - sinLat * sinLon * dy + cosLat * dz;
  const u = cosLat * cosLon * dx + cosLat * sinLon * dy + sinLat * dz;
  return [e, n, u];
}

/** Compute a clean human-friendly metric scale bound (meters) with optional P95 outlier clamping. */
export function computeNiceEnRadius(radiiMeters: number[], p95Clamp: boolean, floorMeters = 0.05): number {
  const valid = radiiMeters.filter((v) => Number.isFinite(v) && v >= 0);
  if (!valid.length) return floorMeters;
  let target: number;
  if (p95Clamp && valid.length >= 6) {
    const sorted = [...valid].sort((a, b) => a - b);
    const p95 = sorted[Math.floor((sorted.length - 1) * 0.95)];
    target = Math.max(floorMeters, p95 * 1.32);
  } else {
    target = Math.max(floorMeters, Math.max(...valid) * 1.18);
  }
  const niceSteps = [
    0.02, 0.03, 0.05, 0.08, 0.1, 0.15, 0.2, 0.3, 0.5, 0.8, 1, 1.5, 2, 3, 5, 8, 10, 15, 20, 30, 50, 100, 200, 500, 1000,
    2000, 5000, 10000,
  ];
  for (const s of niceSteps) {
    if (s >= target) return s;
  }
  return Math.ceil(target / 1000) * 1000;
}

function fmtMeters(m: number, signed = false): string {
  const sign = signed && m > 0 ? '+' : '';
  if (Math.abs(m) < 1.0) {
    return `${sign}${(m * 100).toFixed(1)}cm`;
  }
  if (Math.abs(m) < 100) {
    return `${sign}${m.toFixed(2)}m`;
  }
  return `${sign}${m.toFixed(1)}m`;
}

export default function TrajectoryEnuPanel({
  activeData,
  compareData,
  playheadIdx,
  onPlayheadChange,
}: TrajectoryEnuPanelProps) {
  const enWrapRef = useRef<HTMLDivElement>(null);
  const enCanvasRef = useRef<HTMLCanvasElement>(null);
  const uCanvasRef = useRef<HTMLCanvasElement>(null);
  const plottedEnRef = useRef<{ idx: number; x: number; y: number; sample: EnuSample }[]>([]);

  const [enSize, setEnSize] = useState({ w: 296, h: 170 });
  const [scopeMode, setScopeMode] = useState<EnuScopeMode>('window');
  const [p95Clamp, setP95Clamp] = useState(true);
  const [uScrubbing, setUScrubbing] = useState(false);
  const [enHover, setEnHover] = useState<{ sample: EnuSample; cmp?: EnuSample | null; x: number; y: number } | null>(
    null,
  );

  useEffect(() => {
    const el = enWrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r && r.width > 60 && r.height > 50) {
        setEnSize({ w: Math.floor(r.width), h: Math.floor(r.height) });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const epochs = useMemo(() => activeData?.epochs ?? [], [activeData]);
  const n = epochs.length;
  const epIdx = n > 0 ? Math.max(0, Math.min(n - 1, playheadIdx)) : 0;
  const hasRef = Boolean(activeData?.hasReference && epochs.some((e) => e.enu));

  // Build aligned E-N-U trajectories for both active and compare branches in one shared frame!
  const { activeSamples, compareSamples, compareMap } = useMemo(() => {
    const aList: (EnuSample | null)[] = [];
    const cList: (EnuSample | null)[] = [];
    const cMap = new Map<number, EnuSample>();
    if (!epochs.length) return { activeSamples: aList, compareSamples: cList, compareMap: cMap };

    // Shared local origin when running kinematic without reference truth
    let origin: [number, number, number] | null = null;
    if (!hasRef) {
      const firstCmp = compareData?.epochs.find((e) => e.xyz)?.xyz ?? null;
      const firstAct = epochs.find((e) => e.xyz)?.xyz ?? null;
      origin = firstCmp ?? firstAct;
    }

    for (let i = 0; i < epochs.length; i++) {
      const ep = epochs[i];
      const cmp = compareData ? findAlignedEpoch(ep, compareData.epochs) : undefined;
      let aEnu: [number, number, number] | null = null;
      let cEnu: [number, number, number] | null = null;

      if (hasRef) {
        if (ep.enu) aEnu = ep.enu;
        if (cmp?.enu) cEnu = cmp.enu;
      } else if (origin) {
        if (ep.xyz) aEnu = ecefToLocalEnu(ep.xyz, origin);
        if (cmp?.xyz) cEnu = ecefToLocalEnu(cmp.xyz, origin);
      }

      aList.push(aEnu ? { idx: i, ep: ep.ep, sol: ep.sol, e: aEnu[0], n: aEnu[1], u: aEnu[2] } : null);
      if (cEnu && cmp) {
        const cs: EnuSample = { idx: i, ep: cmp.ep, sol: cmp.sol, e: cEnu[0], n: cEnu[1], u: cEnu[2] };
        cList.push(cs);
        cMap.set(i, cs);
      } else {
        cList.push(null);
      }
    }
    return { activeSamples: aList, compareSamples: cList, compareMap: cMap };
  }, [epochs, compareData, hasRef]);

  const scopeBounds = useMemo(() => {
    if (n === 0) return { start: 0, end: -1 };
    if (scopeMode === 'local30') {
      return { start: Math.max(0, epIdx - 30), end: Math.min(n - 1, epIdx + 30) };
    }
    return { start: 0, end: n - 1 };
  }, [n, scopeMode, epIdx]);

  const curAct = activeSamples[epIdx] ?? null;
  const curCmp = compareSamples[epIdx] ?? null;

  // Live 1-line delta telemetry at current playhead
  const liveDelta = useMemo(() => {
    if (!curAct) return null;
    if (hasRef) {
      const hAct = Math.hypot(curAct.e, curAct.n);
      const uAct = Math.abs(curAct.u);
      if (!curCmp)
        return {
          hText: `H ${fmtMeters(hAct)}`,
          uText: `U ${fmtMeters(curAct.u, true)}`,
          hPol: 'flat' as const,
          uPol: 'flat' as const,
        };
      const dh = hAct - Math.hypot(curCmp.e, curCmp.n);
      const du = uAct - Math.abs(curCmp.u);
      return {
        hText: `ΔH ${fmtMeters(dh, true)}`,
        uText: `Δ|U| ${fmtMeters(du, true)}`,
        hPol: Math.abs(dh) < 0.002 ? ('flat' as const) : dh < 0 ? ('good' as const) : ('bad' as const),
        uPol: Math.abs(du) < 0.003 ? ('flat' as const) : du < 0 ? ('good' as const) : ('bad' as const),
      };
    }
    if (curCmp) {
      const shiftH = Math.hypot(curAct.e - curCmp.e, curAct.n - curCmp.n);
      const shiftU = curAct.u - curCmp.u;
      return {
        hText: `ΔH ${fmtMeters(shiftH)}`,
        uText: `ΔU ${fmtMeters(shiftU, true)}`,
        hPol: 'flat' as const,
        uPol: 'flat' as const,
      };
    }
    return {
      hText: `E ${fmtMeters(curAct.e, true)} · N ${fmtMeters(curAct.n, true)}`,
      uText: `U ${fmtMeters(curAct.u, true)}`,
      hPol: 'flat' as const,
      uPol: 'flat' as const,
    };
  }, [curAct, curCmp, hasRef]);

  // 1) Render 60fps Equal-Aspect E-N Plane Canvas
  useEffect(() => {
    const canvas = enCanvasRef.current;
    if (!canvas) return;
    const { w, h } = enSize;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    ctx.fillStyle = 'rgba(9, 14, 22, 0.72)';
    ctx.fillRect(0, 0, w, h);

    const { start, end } = scopeBounds;
    if (end < start) {
      plottedEnRef.current = [];
      ctx.fillStyle = '#6c809e';
      ctx.font = '11px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('暂无平面坐标数据', w / 2, h / 2);
      return;
    }

    // Gather points inside active scope
    const visAct: EnuSample[] = [];
    const visCmp: EnuSample[] = [];
    for (let i = start; i <= end; i++) {
      const a = activeSamples[i];
      const c = compareSamples[i];
      if (a) visAct.push(a);
      if (c) visCmp.push(c);
    }
    if (!visAct.length && !visCmp.length) {
      plottedEnRef.current = [];
      ctx.fillStyle = '#6c809e';
      ctx.font = '11px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('暂无 E-N 坐标数据', w / 2, h / 2);
      return;
    }

    // Center & half-extent (equal aspect ratio so circles stay circular!)
    let centerE = 0;
    let centerN = 0;
    let halfSpan: number;

    if (hasRef) {
      centerE = 0;
      centerN = 0;
      const radii = [...visAct, ...visCmp].map((p) => Math.hypot(p.e, p.n));
      halfSpan = computeNiceEnRadius(radii, p95Clamp, 0.05);
    } else {
      const all = [...visAct, ...visCmp];
      if (scopeMode === 'local30' && curAct) {
        centerE = curAct.e;
        centerN = curAct.n;
      } else {
        let minE = Infinity;
        let maxE = -Infinity;
        let minN = Infinity;
        let maxN = -Infinity;
        for (const p of all) {
          if (p.e < minE) minE = p.e;
          if (p.e > maxE) maxE = p.e;
          if (p.n < minN) minN = p.n;
          if (p.n > maxN) maxN = p.n;
        }
        centerE = (minE + maxE) * 0.5;
        centerN = (minN + maxN) * 0.5;
      }
      const dists = all.map((p) => Math.max(Math.abs(p.e - centerE), Math.abs(p.n - centerN)));
      halfSpan = computeNiceEnRadius(dists, p95Clamp, 0.1);
    }

    const pad = 18;
    const cx = w / 2;
    const cy = h / 2;
    const radiusPx = Math.max(28, Math.min(w, h) / 2 - pad);
    const scale = radiusPx / Math.max(1e-6, halfSpan);

    const toPx = (e: number, nVal: number): [number, number] => [
      cx + (e - centerE) * scale,
      cy - (nVal - centerN) * scale,
    ];

    // Crosshairs (E / N axes)
    ctx.strokeStyle = 'rgba(126, 162, 214, 0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - radiusPx - 6, cy);
    ctx.lineTo(cx + radiusPx + 6, cy);
    ctx.moveTo(cx, cy - radiusPx - 6);
    ctx.lineTo(cx, cy + radiusPx + 6);
    ctx.stroke();

    // Concentric precision circles (when reference truth exists) or square scale frame (kinematic)
    if (hasRef) {
      for (const frac of [0.5, 1.0]) {
        const r = radiusPx * frac;
        ctx.save();
        ctx.setLineDash(frac < 1 ? [3, 3] : []);
        ctx.strokeStyle = frac < 1 ? 'rgba(126, 162, 214, 0.18)' : 'rgba(126, 162, 214, 0.28)';
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();

        ctx.fillStyle = 'rgba(140, 162, 192, 0.72)';
        ctx.font = '9.5px "Cascadia Mono", Consolas, monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(fmtMeters(halfSpan * frac), cx + 3, cy - r + 7);
      }
      // Truth crosshair marker at center (0, 0)
      ctx.strokeStyle = '#ffd27a';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(cx - 5, cy);
      ctx.lineTo(cx + 5, cy);
      ctx.moveTo(cx, cy - 5);
      ctx.lineTo(cx, cy + 5);
      ctx.stroke();
    } else {
      // Scale bar bottom-left for kinematic plane
      const barPx = radiusPx * 0.6;
      const barMeters = halfSpan * 0.6;
      const bx = 10;
      const by = h - 9;
      ctx.strokeStyle = 'rgba(155, 178, 212, 0.65)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(bx, by - 3);
      ctx.lineTo(bx, by);
      ctx.lineTo(bx + barPx, by);
      ctx.lineTo(bx + barPx, by - 3);
      ctx.stroke();
      ctx.fillStyle = '#9bb2d1';
      ctx.font = '9.5px "Cascadia Mono", Consolas, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(fmtMeters(barMeters), bx + 2, by - 3);
    }

    // Axis compass letters N / E
    ctx.fillStyle = '#8095b3';
    ctx.font = '600 9.5px "Cascadia Mono", Consolas, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', cx, Math.max(8, cy - radiusPx - 9));
    ctx.fillText('E', Math.min(w - 8, cx + radiusPx + 10), cy);

    // 1) Baseline / Compare dashed trajectory
    if (visCmp.length > 0) {
      ctx.save();
      ctx.setLineDash([3, 2.5]);
      ctx.strokeStyle = 'rgba(155, 174, 204, 0.52)';
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      visCmp.forEach((p, i) => {
        const [px, py] = toPx(p.e, p.n);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = 'rgba(155, 174, 204, 0.34)';
      for (const p of visCmp) {
        const [px, py] = toPx(p.e, p.n);
        if (px < 0 || px > w || py < 0 || py > h) continue;
        ctx.fillRect(px - 1, py - 1, 2, 2);
      }
    }

    // 2) Active trajectory polyline + solution-colored dots
    const plotted: { idx: number; x: number; y: number; sample: EnuSample }[] = [];
    if (visAct.length > 0) {
      ctx.strokeStyle = 'rgba(91, 157, 255, 0.45)';
      ctx.lineWidth = 1.35;
      ctx.beginPath();
      visAct.forEach((p, i) => {
        const [px, py] = toPx(p.e, p.n);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();

      const dotR = visAct.length > 260 ? 1.8 : 2.4;
      for (const p of visAct) {
        const [px, py] = toPx(p.e, p.n);
        plotted.push({ idx: p.idx, x: px, y: py, sample: p });
        if (px < -4 || px > w + 4 || py < -4 || py > h + 4) continue;
        ctx.fillStyle = solMeta(p.sol).color;
        ctx.beginPath();
        ctx.arc(px, py, dotR, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    plottedEnRef.current = plotted;

    // 3) Live Playhead Highlights + Green/Red Shift Vector (`Baseline -> Active`)
    if (curCmp) {
      const [bx, by] = toPx(curCmp.e, curCmp.n);
      ctx.beginPath();
      ctx.arc(bx, by, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = '#0d1420';
      ctx.fill();
      ctx.strokeStyle = '#b4c6de';
      ctx.lineWidth = 1.6;
      ctx.stroke();

      if (curAct) {
        const [ax, ay] = toPx(curAct.e, curAct.n);
        const distPx = Math.hypot(ax - bx, ay - by);
        if (distPx > 2.5) {
          let vecColor = '#5ec8e5';
          if (hasRef) {
            const dh = Math.hypot(curAct.e, curAct.n) - Math.hypot(curCmp.e, curCmp.n);
            if (dh < -0.002) vecColor = '#38d9a9';
            else if (dh > 0.002) vecColor = '#f27488';
          }
          ctx.strokeStyle = vecColor;
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          ctx.moveTo(bx, by);
          ctx.lineTo(ax, ay);
          ctx.stroke();

          // Tiny directional arrowhead toward Active point
          const ang = Math.atan2(ay - by, ax - bx);
          const head = Math.min(7, distPx * 0.45);
          ctx.fillStyle = vecColor;
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(ax - head * Math.cos(ang - 0.45), ay - head * Math.sin(ang - 0.45));
          ctx.lineTo(ax - head * Math.cos(ang + 0.45), ay - head * Math.sin(ang + 0.45));
          ctx.closePath();
          ctx.fill();
        }
      }
    }

    if (curAct) {
      const [ax, ay] = toPx(curAct.e, curAct.n);
      const col = solMeta(curAct.sol).color;
      ctx.beginPath();
      ctx.arc(ax, ay, 8, 0, Math.PI * 2);
      ctx.fillStyle = `${col}33`;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(ax, ay, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = col;
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // Subtle bottom-right inline legend (dashed baseline vs solid active / truth crosshair)
    ctx.font = '9px "Cascadia Mono", Consolas, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = 'rgba(148, 174, 212, 0.72)';
    const legParts: string[] = [];
    if (hasRef) legParts.push('╋真值');
    if (visCmp.length > 0) legParts.push('--对照');
    legParts.push('●当前');
    ctx.fillText(legParts.join('  '), w - 7, h - 5);
  }, [enSize, scopeBounds, activeSamples, compareSamples, hasRef, p95Clamp, scopeMode, curAct, curCmp]);

  // 2) Render Tightly Attached 66px U-Axis Error / Elevation Series Canvas
  const U_H = 66;
  const U_PAD_L = 42;
  const U_PAD_R = 8;

  const clientXToUIdx = useCallback(
    (clientX: number) => {
      const el = uCanvasRef.current;
      const { start, end } = scopeBounds;
      if (!el || end <= start) return start;
      const rect = el.getBoundingClientRect();
      const plotW = Math.max(20, enSize.w - U_PAD_L - U_PAD_R);
      const frac = Math.max(0, Math.min(1, (clientX - rect.left - U_PAD_L) / plotW));
      return Math.round(start + frac * (end - start));
    },
    [enSize.w, scopeBounds],
  );

  useEffect(() => {
    const canvas = uCanvasRef.current;
    if (!canvas) return;
    const w = enSize.w;
    const h = U_H;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    ctx.fillStyle = 'rgba(8, 12, 20, 0.85)';
    ctx.fillRect(0, 0, w, h);

    const { start, end } = scopeBounds;
    const spanN = end - start + 1;
    const padTop = 9;
    const padBot = 9;
    const innerH = h - padTop - padBot;
    const plotW = Math.max(20, w - U_PAD_L - U_PAD_R);

    if (spanN <= 0) return;

    const uActVals: (number | null)[] = [];
    const uCmpVals: (number | null)[] = [];
    const finiteU: number[] = [];
    for (let i = start; i <= end; i++) {
      const au = activeSamples[i]?.u ?? null;
      const cu = compareSamples[i]?.u ?? null;
      uActVals.push(au);
      uCmpVals.push(cu);
      if (au !== null) finiteU.push(au);
      if (cu !== null) finiteU.push(cu);
    }
    if (!finiteU.length) {
      ctx.fillStyle = '#6c809e';
      ctx.font = '10.5px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('暂无 U 方向数据', w / 2, h / 2);
      return;
    }

    let midU = 0;
    let halfU: number;
    if (hasRef) {
      midU = 0;
      halfU = computeNiceEnRadius(
        finiteU.map((v) => Math.abs(v)),
        p95Clamp,
        0.05,
      );
    } else {
      const minU = Math.min(...finiteU);
      const maxU = Math.max(...finiteU);
      midU = (minU + maxU) * 0.5;
      halfU = computeNiceEnRadius(
        finiteU.map((v) => Math.abs(v - midU)),
        p95Clamp,
        0.1,
      );
    }

    const idxToX = (localI: number) => U_PAD_L + (localI / Math.max(1, spanN - 1)) * plotW;
    const uToY = (u: number) => {
      const frac = Math.max(-1, Math.min(1, (u - midU) / Math.max(1e-6, halfU)));
      return padTop + innerH / 2 - frac * (innerH / 2 - 1);
    };

    // Midline (0 when truth exists)
    const midY = padTop + innerH / 2;
    ctx.strokeStyle = 'rgba(148, 174, 212, 0.22)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(U_PAD_L, midY);
    ctx.lineTo(U_PAD_L + plotW, midY);
    ctx.stroke();

    // Gain-loss ribbon when truth exists & comparing
    if (hasRef && compareData) {
      for (let i = 0; i < spanN - 1; i++) {
        const a0 = uActVals[i];
        const a1 = uActVals[i + 1];
        const b0 = uCmpVals[i];
        const b1 = uCmpVals[i + 1];
        if (a0 === null || a1 === null || b0 === null || b1 === null) continue;
        const absA = (Math.abs(a0) + Math.abs(a1)) * 0.5;
        const absB = (Math.abs(b0) + Math.abs(b1)) * 0.5;
        if (Math.abs(absA - absB) < halfU * 0.015) continue;
        ctx.fillStyle = absA < absB ? 'rgba(56, 217, 169, 0.22)' : 'rgba(242, 116, 136, 0.22)';
        ctx.beginPath();
        ctx.moveTo(idxToX(i), uToY(a0));
        ctx.lineTo(idxToX(i + 1), uToY(a1));
        ctx.lineTo(idxToX(i + 1), uToY(b1));
        ctx.lineTo(idxToX(i), uToY(b0));
        ctx.closePath();
        ctx.fill();
      }
    }

    // Compare U dashed line
    if (uCmpVals.some((v) => v !== null)) {
      ctx.save();
      ctx.setLineDash([3, 2.5]);
      ctx.strokeStyle = 'rgba(155, 174, 204, 0.62)';
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      let st = false;
      for (let i = 0; i < spanN; i++) {
        const v = uCmpVals[i];
        if (v === null) {
          st = false;
          continue;
        }
        const x = idxToX(i);
        const y = uToY(v);
        if (!st) {
          ctx.moveTo(x, y);
          st = true;
        } else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
    }

    // Active U bright line (amber #f2b857 matching E/N/U axis convention!)
    ctx.strokeStyle = '#f2b857';
    ctx.lineWidth = 1.65;
    ctx.beginPath();
    let st = false;
    for (let i = 0; i < spanN; i++) {
      const v = uActVals[i];
      if (v === null) {
        st = false;
        continue;
      }
      const x = idxToX(i);
      const y = uToY(v);
      if (!st) {
        ctx.moveTo(x, y);
        st = true;
      } else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Synchronized playhead laser & live dot
    if (epIdx >= start && epIdx <= end) {
      const localP = epIdx - start;
      const px = idxToX(localP);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(px, 1);
      ctx.lineTo(px, h - 1);
      ctx.stroke();

      const cu = uActVals[localP];
      if (cu !== null) {
        ctx.fillStyle = '#f2b857';
        ctx.beginPath();
        ctx.arc(px, uToY(cu), 3.3, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.1;
        ctx.stroke();
      }
    }

    // Left axis labels
    ctx.fillStyle = '#f2b857';
    ctx.font = '600 9.5px "Cascadia Mono", Consolas, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(hasRef ? 'U误' : 'U高', U_PAD_L - 5, midY);

    ctx.fillStyle = '#7e93b0';
    ctx.font = '9px "Cascadia Mono", Consolas, monospace';
    ctx.fillText(fmtMeters(midU + halfU, hasRef), U_PAD_L - 5, padTop + 2);
    ctx.fillText(fmtMeters(midU - halfU, hasRef), U_PAD_L - 5, h - padBot - 1);
  }, [enSize.w, scopeBounds, activeSamples, compareSamples, compareData, hasRef, p95Clamp, epIdx]);

  // Reverse scrub on U strip
  useEffect(() => {
    if (!uScrubbing) return;
    const stop = () => setUScrubbing(false);
    const onMove = (e: PointerEvent) => {
      if ((e.buttons & 1) === 0) {
        stop();
        return;
      }
      onPlayheadChange(clientXToUIdx(e.clientX));
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      window.removeEventListener('blur', stop);
    };
  }, [uScrubbing, clientXToUIdx, onPlayheadChange]);

  const hitTestEn = (clientX: number, clientY: number) => {
    const canvas = enCanvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const mx = clientX - rect.left;
    const my = clientY - rect.top;
    let best: { idx: number; x: number; y: number; sample: EnuSample } | null = null;
    let bestD = 12;
    for (const pt of plottedEnRef.current) {
      const d = Math.hypot(mx - pt.x, my - pt.y);
      if (d <= bestD) {
        bestD = d;
        best = pt;
      }
    }
    return best;
  };

  return (
    <div className="lab-traj-section">
      {/* Compact E-N + U Control Header (live deltas sit cleanly as HUD overlays on each plot) */}
      <div className="lab-traj-head">
        <div className="lab-traj-title">
          <strong>
            {hasRef ? (activeData?.referenceKind === 'kinematic' ? '动态真值 E-N' : 'E-N 误差') : 'E-N 轨迹'}
          </strong>
          {activeData?.referenceKind === 'kinematic' && activeData.truthMatchedEpochs != null && (
            <Tooltip title={`动态轨迹真值在当前窗口成功匹配 ${activeData.truthMatchedEpochs}/${n} 历元`}>
              <span
                style={{
                  marginLeft: 6,
                  fontSize: 10.5,
                  color: '#79f2cc',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {activeData.truthMatchedEpochs}/{n}
              </span>
            </Tooltip>
          )}
        </div>
        <div className="lab-traj-tools">
          <div className="lab-sub-pills">
            <Tooltip title="显示当前窗口全部历元">
              <button
                type="button"
                className={`lab-mini-pill ${scopeMode === 'window' ? 'active' : ''}`}
                onClick={() => setScopeMode('window')}
              >
                全窗
              </button>
            </Tooltip>
            <Tooltip title="跟车放大镜：仅聚焦游标前后 ±30 历元，厘米级看清局部平滑度">
              <button
                type="button"
                className={`lab-mini-pill ${scopeMode === 'local30' ? 'active' : ''}`}
                onClick={() => setScopeMode('local30')}
              >
                ±30s
              </button>
            </Tooltip>
          </div>
          <Tooltip title={p95Clamp ? 'P95 防飞点截断已开（点击切全幅）' : '全幅缩放（点击开启 P95 防单点飞点压扁）'}>
            <button
              type="button"
              className={`lab-mini-pill ${p95Clamp ? 'active' : ''}`}
              onClick={() => setP95Clamp((v) => !v)}
            >
              P95
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Equal-Aspect E-N Plane */}
      <div className="lab-en-body" ref={enWrapRef}>
        <canvas
          ref={enCanvasRef}
          className="lab-en-canvas"
          onPointerMove={(e) => {
            const hit = hitTestEn(e.clientX, e.clientY);
            if (!hit) {
              setEnHover(null);
              return;
            }
            setEnHover({
              sample: hit.sample,
              cmp: compareMap.get(hit.idx) ?? null,
              x: Math.min(Math.max(6, hit.x + 10), Math.max(6, enSize.w - 172)),
              y: Math.min(Math.max(6, hit.y - 8), Math.max(6, enSize.h - 68)),
            });
          }}
          onPointerLeave={() => setEnHover(null)}
          onClick={(e) => {
            const hit = hitTestEn(e.clientX, e.clientY);
            if (hit) onPlayheadChange(hit.idx);
          }}
        />
        {liveDelta && (
          <div className={`lab-traj-hud top-left ${liveDelta.hPol}`} aria-label="水平误差变化">
            {liveDelta.hText}
          </div>
        )}
        {enHover && (
          <div className="lab-en-hover" style={{ left: enHover.x, top: enHover.y }}>
            <div>
              <strong>ep {enHover.sample.ep}</strong> ·{' '}
              <span style={{ color: solMeta(enHover.sample.sol).color }}>{solMeta(enHover.sample.sol).label}</span>
            </div>
            <div>
              E {fmtMeters(enHover.sample.e, true)} · N {fmtMeters(enHover.sample.n, true)}
            </div>
            <div>
              U {fmtMeters(enHover.sample.u, true)}
              {enHover.cmp && hasRef ? ` (基线 H ${fmtMeters(Math.hypot(enHover.cmp.e, enHover.cmp.n))})` : ''}
            </div>
          </div>
        )}
      </div>

      {/* Tightly Attached U-Axis Error / Elevation Sequence Strip */}
      <div
        className="lab-u-strip"
        title="U 方向高程误差/变化序列（点击或拖动可同步拖动全局游标）"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          onPlayheadChange(clientXToUIdx(e.clientX));
          setUScrubbing(true);
        }}
      >
        <canvas ref={uCanvasRef} className="lab-u-canvas" />
        {liveDelta && (
          <div className={`lab-traj-hud u-right ${liveDelta.uPol}`} aria-label="高程误差变化">
            {liveDelta.uText}
          </div>
        )}
      </div>
    </div>
  );
}
