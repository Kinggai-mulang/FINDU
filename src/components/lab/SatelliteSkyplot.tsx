/**
 * High-DPI 60fps Companion Polar Skyplot — renders real-time satellite geometry (el/az)
 * synchronized with the playhead, Matrix Lens, and selection state without extra IPC.
 *
 * Designed as an ultra-responsive sidekick beside the Spatio-Temporal Matrix so GNSS engineers
 * can instantly spot directional multipath, low-elevation blockage, or poor DOP geometry.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Tooltip } from 'antd';
import { CloseOutlined } from '@ant-design/icons';
import type { LabBranchData, LabSatFreqSeries, LabSatSummary } from '../../../contracts';
import { AMB_STATUS_META, ATM_STATUS_META, decodeCycleSlips, decodeObsEvents } from '../../lab/registry';
import { palette } from '../../theme';
import type { MatrixLens, ResidualChannel } from './SatelliteMatrix';

export type SkyColorMode = 'follow' | 'sys' | 'residual' | 'ar';

interface SatelliteSkyplotProps {
  activeData?: LabBranchData | null;
  compareData?: LabBranchData | null;
  lens: MatrixLens;
  resChannel: ResidualChannel;
  diffMode: boolean;
  playheadIdx: number;
  selectedSats: string[];
  onSelectedSatsChange: (sats: string[]) => void;
  onInspectSat?: (sat: string) => void;
  onClose?: () => void;
  /** When embedded inside the combined Spatial Companion Pane, omit outer aside wrapper and close button. */
  embedded?: boolean;
}

interface PlottedSat {
  sat: LabSatSummary;
  x: number;
  y: number;
  el: number;
  az: number;
  fill: string;
  stroke: string;
  ink: string;
  hollow: boolean;
  isBase: boolean;
  hasSlip: boolean;
  isSelected: boolean;
}

const SYS_COLORS: Record<string, string> = {
  G: '#659fff',
  C: '#ecb65c',
  E: '#45d6b0',
  R: '#f27d90',
  J: '#b49af5',
};

const STATE_LABELS: Record<number, string> = {
  0: '无观测',
  1: '未入解/门控',
  2: '参与浮点',
  3: '抗差降权',
  4: '质控剔除',
  5: '手动屏蔽',
};

export interface SkyFreqTooltipRow {
  f: number;
  band: string;
  isBase: boolean;
  dotColor: string;
  snr: number | null;
  vp: number | null;
  vl: number | null;
  statusLabel: string;
  statusTone: 'good' | 'ok' | 'warn' | 'bad' | 'muted';
  tags: { text: string; kind: 'evt' | 'slip' | 'rst' | 'rf' }[];
}

/** Build focused per-frequency diagnostic rows at `epIdx` for the Skyplot hover/click card. */
export function extractSkyFreqRows(sat: LabSatSummary, epIdx: number): SkyFreqTooltipRow[] {
  const rows: SkyFreqTooltipRow[] = [];
  for (const fr of (sat.freqs ?? []) as LabSatFreqSeries[]) {
    const st = fr.state[epIdx] ?? 0;
    const snr = fr.snr[epIdx] ?? null;
    const vp = fr.vP[epIdx] ?? null;
    const vl = fr.vL[epIdx] ?? null;
    const arSt = fr.arSt[epIdx] ?? 0;
    const arInSub = fr.arInSub[epIdx] ?? 0;
    const arFrac = fr.arFrac[epIdx] ?? null;
    const evtMask = (fr.evtP[epIdx] ?? 0) | (fr.evtL[epIdx] ?? 0);
    const csMask = fr.cs[epIdx] ?? 0;
    const rst = (fr.rst[epIdx] ?? 0) > 0;
    if (st === 0 && snr === null && vp === null && vl === null && arSt === 0 && evtMask === 0 && csMask === 0) {
      continue;
    }

    const rfP = fr.rfP[epIdx] ?? 1;
    const rfL = fr.rfL[epIdx] ?? 1;
    const tags: { text: string; kind: 'evt' | 'slip' | 'rst' | 'rf' }[] = [];
    if (rfP > 1.05) tags.push({ text: `码权×${rfP.toFixed(1)}`, kind: 'rf' });
    if (rfL > 1.05) tags.push({ text: `相权×${rfL.toFixed(1)}`, kind: 'rf' });
    for (const ev of decodeObsEvents(evtMask)) tags.push({ text: ev.short, kind: 'evt' });
    for (const cs of decodeCycleSlips(csMask)) tags.push({ text: `周跳:${cs.short}`, kind: 'slip' });
    if (rst) tags.push({ text: '断弧', kind: 'rst' });

    let statusLabel: string;
    let statusTone: SkyFreqTooltipRow['statusTone'];
    let dotColor: string;
    if (arSt >= 5) {
      statusLabel = '固定';
      statusTone = 'good';
      dotColor = '#35cc9e';
    } else if (st === 5) {
      statusLabel = '屏蔽';
      statusTone = 'muted';
      dotColor = '#b49af5';
    } else if (st === 4) {
      statusLabel = '剔除';
      statusTone = 'bad';
      dotColor = '#e66379';
    } else if (st === 3) {
      statusLabel = '降权';
      statusTone = 'warn';
      dotColor = '#e6ae4c';
    } else if (arSt >= 3 && arInSub > 0) {
      statusLabel = arFrac != null ? `浮点(${arFrac >= 0 ? '+' : ''}${arFrac.toFixed(2)})` : '浮点';
      statusTone = 'warn';
      dotColor = '#e6ae4c';
    } else if (arSt > 0) {
      statusLabel = AMB_STATUS_META[arSt]?.label ?? 'PAR剔';
      statusTone = 'bad';
      dotColor = '#e66379';
    } else if (st === 2) {
      statusLabel = '浮点';
      statusTone = 'ok';
      dotColor = '#4e8ef5';
    } else {
      statusLabel = STATE_LABELS[st] ?? '未入解';
      statusTone = 'muted';
      dotColor = '#667b99';
    }

    rows.push({
      f: fr.f,
      band: fr.band || `f${fr.f}`,
      isBase: (fr.isBase[epIdx] ?? 0) > 0,
      dotColor,
      snr,
      vp,
      vl,
      statusLabel,
      statusTone,
      tags,
    });
  }
  return rows;
}

function divergingResidualColor(val: number | null, maxAbs: number): { fill: string; ink: string } {
  if (val === null || !Number.isFinite(val)) return { fill: '#1e2b3e', ink: '#8ea3bf' };
  const t = Math.max(-1, Math.min(1, val / maxAbs));
  const a = Math.abs(t);
  if (a < 0.14) return { fill: '#3a4b63', ink: '#e5eefb' };
  if (t < 0) {
    // Negative residual / multipath -> deep cyan-blue
    const r = Math.round(48 + (1 - a) * 26);
    const g = Math.round(135 + (1 - a) * 45);
    const b = Math.round(238 + a * 17);
    return { fill: `rgb(${r},${g},${b})`, ink: a > 0.45 ? '#061322' : '#eef5ff' };
  }
  // Positive residual -> coral-red
  const r = Math.round(220 + a * 30);
  const g = Math.round(135 - a * 68);
  const b = Math.round(112 - a * 42);
  return { fill: `rgb(${r},${g},${b})`, ink: a > 0.5 ? '#1a060a' : '#fff2f4' };
}

function stateVisual(st: number): { fill: string; stroke: string; ink: string; hollow: boolean } {
  if (st === 4) return { fill: '#e66379', stroke: '#ff96a7', ink: '#180509', hollow: false };
  if (st === 3) return { fill: '#e6ae4c', stroke: '#ffd384', ink: '#1c1203', hollow: false };
  if (st === 5) return { fill: '#221b38', stroke: '#b49af5', ink: '#d6c6ff', hollow: true };
  if (st === 2) return { fill: '#4e8ef5', stroke: '#87b7ff', ink: '#061226', hollow: false };
  return { fill: '#131c2a', stroke: '#4c5f7a', ink: '#8095b3', hollow: true };
}

function arVisual(arSt: number, inSub: number): { fill: string; stroke: string; ink: string; hollow: boolean } {
  if (arSt >= 5) return { fill: '#35cc9e', stroke: '#7ef2cd', ink: '#041d15', hollow: false };
  if (arSt >= 3 && inSub > 0) return { fill: '#e6ae4c', stroke: '#ffd384', ink: '#1c1203', hollow: false };
  if (arSt > 0) return { fill: '#e66379', stroke: '#ff96a7', ink: '#180509', hollow: false };
  return { fill: '#131c2a', stroke: '#4c5f7a', ink: '#8095b3', hollow: true };
}

function atmoVisual(atmSt: number): { fill: string; stroke: string; ink: string; hollow: boolean } {
  if (atmSt === 1) return { fill: '#35cc9e', stroke: '#7ef2cd', ink: '#041d15', hollow: false };
  if (atmSt === 2) return { fill: '#e66379', stroke: '#ff96a7', ink: '#180509', hollow: false };
  if (atmSt === 3) return { fill: '#e6ae4c', stroke: '#ffd384', ink: '#1c1203', hollow: false };
  if (atmSt === 4) return { fill: '#221b38', stroke: '#b49af5', ink: '#d6c6ff', hollow: true };
  return { fill: '#131c2a', stroke: '#4c5f7a', ink: '#8095b3', hollow: true };
}

function getResVal(sat: LabSatSummary, ch: ResidualChannel, idx: number): number | null {
  if (ch === 'vP') return sat.vP[idx] ?? null;
  if (ch === 'innoP') return sat.innoP[idx] ?? null;
  if (ch === 'vL') return sat.vL[idx] ?? null;
  return sat.innoL[idx] ?? null;
}

export default function SatelliteSkyplot({
  activeData,
  compareData,
  lens,
  resChannel,
  diffMode,
  playheadIdx,
  selectedSats,
  onSelectedSatsChange,
  onInspectSat,
  onClose,
  embedded = false,
}: SatelliteSkyplotProps) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const plottedRef = useRef<PlottedSat[]>([]);

  const [size, setSize] = useState({ w: 300, h: 280 });
  const [colorMode, setColorMode] = useState<SkyColorMode>('follow');
  const [showTrails, setShowTrails] = useState(true);
  const [hovered, setHovered] = useState<{ sat: LabSatSummary; clientX: number; clientY: number } | null>(null);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r && r.width > 60 && r.height > 60) {
        setSize({ w: Math.floor(r.width), h: Math.floor(r.height) });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const epochs = useMemo(() => activeData?.epochs ?? [], [activeData]);
  const n = epochs.length;
  const epIdx = n > 0 ? Math.max(0, Math.min(n - 1, playheadIdx)) : 0;
  const activeEp = epochs[epIdx];

  // Align compare epoch index for Diff Wavefront coloring
  const compareInfo = useMemo(() => {
    if (!compareData || !activeEp) return null;
    const cmpIdx = compareData.epochs.findIndex(
      (e) => e.week === activeEp.week && Math.abs(e.tow - activeEp.tow) < 0.15,
    );
    if (cmpIdx < 0) return null;
    const satMap = new Map(compareData.satellites.map((s) => [s.sat, s]));
    return { cmpIdx, satMap };
  }, [compareData, activeEp]);

  const effectiveMode: 'overview' | 'residual' | 'ar' | 'atmo' | 'sys' | 'diff' =
    colorMode === 'follow' ? (diffMode && compareInfo ? 'diff' : lens) : colorMode;

  const resScale = resChannel === 'vL' || resChannel === 'innoL' ? 0.025 : 2.5;

  const satCounts = useMemo(() => {
    const sats = activeData?.satellites ?? [];
    let visible = 0;
    let used = 0;
    for (const s of sats) {
      const el = s.el[epIdx];
      const az = s.az?.[epIdx];
      if (el != null && az != null && el > 0) {
        visible++;
        const st = s.state[epIdx] ?? 0;
        if (st === 2 || st === 3 || (s.isBase[epIdx] ?? 0) > 0) used++;
      }
    }
    return { visible, used };
  }, [activeData, epIdx]);

  // 60fps Canvas Render
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { w, h } = size;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const cx = w / 2;
    const cy = h / 2 + 1;
    const R = Math.max(38, Math.min(w, h) / 2 - 19);

    const project = (el: number, az: number): [number, number] => {
      const clampedEl = Math.max(0, Math.min(90, el));
      const r = R * ((90 - clampedEl) / 90);
      const rad = (az * Math.PI) / 180;
      return [cx + r * Math.sin(rad), cy - r * Math.cos(rad)];
    };

    // Subtle polar sky dome backdrop
    const grad = ctx.createRadialGradient(cx, cy, R * 0.08, cx, cy, R);
    grad.addColorStop(0, 'rgba(36, 56, 86, 0.24)');
    grad.addColorStop(0.75, 'rgba(17, 26, 40, 0.45)');
    grad.addColorStop(1, 'rgba(10, 16, 26, 0.72)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fill();

    // Concentric elevation rings: 0°, 15° (dashed cutoff hint), 30°, 60°
    for (const deg of [0, 15, 30, 60]) {
      const r = R * ((90 - deg) / 90);
      ctx.save();
      ctx.beginPath();
      if (deg === 15) ctx.setLineDash([3, 3]);
      ctx.strokeStyle =
        deg === 0 ? 'rgba(126, 162, 214, 0.34)' : deg === 15 ? 'rgba(242, 184, 87, 0.24)' : 'rgba(126, 162, 214, 0.16)';
      ctx.lineWidth = deg === 0 ? 1.2 : 1;
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();

      if (deg === 30 || deg === 60) {
        ctx.fillStyle = 'rgba(130, 152, 182, 0.65)';
        ctx.font = '9.5px "Cascadia Mono", Consolas, monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(`${deg}°`, cx + 3, cy - r + 7);
      }
    }

    // Azimuth spokes every 45°
    ctx.strokeStyle = 'rgba(126, 162, 214, 0.12)';
    ctx.lineWidth = 1;
    for (let deg = 0; deg < 360; deg += 45) {
      const rad = (deg * Math.PI) / 180;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + R * Math.sin(rad), cy - R * Math.cos(rad));
      ctx.stroke();
    }

    // Cardinal direction labels (N / E / S / W)
    ctx.fillStyle = '#9bb2d1';
    ctx.font = '600 10.5px "Cascadia Mono", Consolas, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', cx, cy - R - 11);
    ctx.fillText('S', cx, cy + R + 11);
    ctx.fillText('E', cx + R + 11, cy);
    ctx.fillText('W', cx - R - 11, cy);

    const sats = activeData?.satellites ?? [];
    if (!sats.length || n === 0) {
      plottedRef.current = [];
      ctx.fillStyle = '#6c809e';
      ctx.font = '11.5px sans-serif';
      ctx.fillText('暂无卫星几何数据', cx, cy);
      return;
    }

    const plotted: PlottedSat[] = [];

    // 1) Optional faint orbital trails (last 60 epochs up to playhead)
    if (showTrails && n > 2) {
      const trailStart = Math.max(0, epIdx - 60);
      for (const s of sats) {
        if (!s.az) continue;
        const curEl = s.el[epIdx];
        const curAz = s.az[epIdx];
        if (curEl == null || curAz == null || curEl <= 0) continue;
        const isSel = selectedSats.includes(s.sat);
        ctx.beginPath();
        let started = false;
        for (let i = trailStart; i <= epIdx; i += 2) {
          const e = s.el[i];
          const a = s.az[i];
          if (e == null || a == null || e <= 0) {
            started = false;
            continue;
          }
          const [tx, ty] = project(e, a);
          if (!started) {
            ctx.moveTo(tx, ty);
            started = true;
          } else {
            ctx.lineTo(tx, ty);
          }
        }
        const [ex, ey] = project(curEl, curAz);
        if (started) ctx.lineTo(ex, ey);
        ctx.strokeStyle = isSel ? 'rgba(111, 227, 255, 0.55)' : 'rgba(148, 178, 218, 0.16)';
        ctx.lineWidth = isSel ? 1.6 : 1;
        ctx.stroke();
      }
    }

    // 2) Compute plotted satellite styles & positions
    for (const s of sats) {
      const el = s.el[epIdx];
      const az = s.az?.[epIdx];
      if (el == null || az == null || el <= 0) continue;
      const [x, y] = project(el, az);
      const st = s.state[epIdx] ?? 0;
      const isBase = (s.isBase[epIdx] ?? 0) > 0;
      const hasSlip = (s.cs[epIdx] ?? 0) > 0;
      const isSelected = selectedSats.includes(s.sat);

      let fill: string;
      let stroke: string;
      let ink: string;
      let hollow = false;

      if (effectiveMode === 'sys') {
        const sc = SYS_COLORS[s.sys] ?? palette.primary;
        hollow = st <= 1 || st === 5;
        fill = hollow ? '#131c2a' : sc;
        stroke = sc;
        ink = hollow ? sc : '#081221';
      } else if (effectiveMode === 'residual') {
        const val = getResVal(s, resChannel, epIdx);
        const vis = divergingResidualColor(val, resScale);
        hollow = val === null;
        fill = hollow ? '#131c2a' : vis.fill;
        stroke = hollow ? '#4c5f7a' : 'rgba(255,255,255,0.45)';
        ink = hollow ? '#7f93b0' : vis.ink;
      } else if (effectiveMode === 'ar') {
        const vis = arVisual(s.arSt[epIdx] ?? 0, s.arInSub[epIdx] ?? 0);
        ({ fill, stroke, ink, hollow } = vis);
      } else if (effectiveMode === 'atmo') {
        const vis = atmoVisual(s.atmSt[epIdx] ?? -1);
        ({ fill, stroke, ink, hollow } = vis);
      } else if (effectiveMode === 'diff' && compareInfo) {
        const cmpSat = compareInfo.satMap.get(s.sat);
        const ci = compareInfo.cmpIdx;
        if (!cmpSat) {
          fill = '#182233';
          stroke = '#425570';
          ink = '#8095b3';
          hollow = true;
        } else {
          const curAr = s.arSt[epIdx] ?? 0;
          const oldAr = cmpSat.arSt[ci] ?? 0;
          const curSt = st;
          const oldSt = cmpSat.state[ci] ?? 0;
          const curBase = s.isBase[epIdx] ?? 0;
          const oldBase = cmpSat.isBase[ci] ?? 0;
          if (curBase !== oldBase) {
            fill = '#5b9dff';
            stroke = '#a8cbff';
            ink = '#071426';
          } else if (curAr >= 5 && oldAr < 5) {
            fill = '#38d9a9';
            stroke = '#98f5d8';
            ink = '#041f16';
          } else if (curAr < 5 && oldAr >= 5) {
            fill = '#f27488';
            stroke = '#ffb3bf';
            ink = '#1f0509';
          } else if (curSt !== oldSt) {
            const better = (oldSt === 4 && curSt === 2) || (oldSt === 3 && curSt === 2);
            fill = better ? '#38d9a9' : '#f2b857';
            stroke = better ? '#98f5d8' : '#ffe0a3';
            ink = '#0a141f';
          } else {
            fill = '#162030';
            stroke = '#3b4c66';
            ink = '#6e83a1';
            hollow = true;
          }
        }
      } else {
        const vis = stateVisual(st);
        ({ fill, stroke, ink, hollow } = vis);
      }

      plotted.push({ sat: s, x, y, el, az, fill, stroke, ink, hollow, isBase, hasSlip, isSelected });
    }

    // Draw unselected/hollow first, active/selected/base on top so important satellites never get buried!
    plotted.sort(
      (a, b) =>
        Number(a.isSelected) - Number(b.isSelected) ||
        Number(a.isBase) - Number(b.isBase) ||
        Number(!a.hollow) - Number(!b.hollow),
    );
    plottedRef.current = plotted;

    const rNode = R < 72 ? 8 : R < 88 ? 9.5 : 11;
    for (const p of plotted) {
      // Selected glowing cyan halo
      if (p.isSelected) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, rNode + 4.2, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(94, 200, 229, 0.22)';
        ctx.fill();
        ctx.strokeStyle = '#6fe3ff';
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }
      // Reference satellite golden ring
      if (p.isBase) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, rNode + 2.2, 0, Math.PI * 2);
        ctx.strokeStyle = '#ffd27a';
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }

      // Main satellite disc
      ctx.beginPath();
      ctx.arc(p.x, p.y, rNode, 0, Math.PI * 2);
      ctx.fillStyle = p.fill;
      ctx.fill();
      ctx.save();
      if (p.hollow) ctx.setLineDash([2.5, 2]);
      ctx.strokeStyle = p.stroke;
      ctx.lineWidth = p.hollow ? 1.4 : 1.1;
      ctx.stroke();
      ctx.restore();

      // Cycle-slip violet indicator pip at top-left
      if (p.hasSlip) {
        ctx.beginPath();
        ctx.arc(p.x - rNode * 0.72, p.y - rNode * 0.72, 3.2, 0, Math.PI * 2);
        ctx.fillStyle = '#c8a8ff';
        ctx.fill();
      }

      // PRN label centered inside marker
      ctx.fillStyle = p.ink;
      ctx.font = `700 ${R < 72 ? 7.5 : R < 88 ? 8.5 : 9.5}px "Cascadia Mono", Consolas, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(p.sat.sat, p.x, p.y + 0.5);
    }
  }, [size, activeData, compareInfo, effectiveMode, resChannel, resScale, epIdx, n, selectedSats, showTrails]);

  const hitTest = (clientX: number, clientY: number): PlottedSat | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const mx = clientX - rect.left;
    const my = clientY - rect.top;
    // Search top-most drawn satellite first
    const list = plottedRef.current;
    let best: PlottedSat | null = null;
    let bestDist = 15;
    for (let i = list.length - 1; i >= 0; i--) {
      const p = list[i];
      const d = Math.hypot(mx - p.x, my - p.y);
      if (d <= bestDist) {
        bestDist = d;
        best = p;
      }
    }
    return best;
  };

  const legendItems: { color: string; label: string }[] =
    effectiveMode === 'residual'
      ? [
          { color: '#3a8ff2', label: '负残差' },
          { color: '#3a4b63', label: '近零' },
          { color: '#eb5c52', label: '正残差' },
        ]
      : effectiveMode === 'ar'
        ? [
            { color: '#35cc9e', label: '固定' },
            { color: '#e6ae4c', label: '浮点' },
            { color: '#e66379', label: 'PAR剔' },
          ]
        : effectiveMode === 'atmo'
          ? [
              { color: '#35cc9e', label: '采纳' },
              { color: '#e66379', label: '3σ剔' },
              { color: '#b49af5', label: '屏蔽' },
            ]
          : effectiveMode === 'sys'
            ? [
                { color: SYS_COLORS.G, label: 'GPS' },
                { color: SYS_COLORS.C, label: 'BDS' },
                { color: SYS_COLORS.E, label: 'GAL' },
                { color: SYS_COLORS.R, label: 'GLO' },
              ]
            : effectiveMode === 'diff'
              ? [
                  { color: '#38d9a9', label: '改善' },
                  { color: '#f27488', label: '退化' },
                  { color: '#5b9dff', label: '换参' },
                ]
              : [
                  { color: '#4e8ef5', label: '参与' },
                  { color: '#e6ae4c', label: '降权' },
                  { color: '#e66379', label: '剔除' },
                  { color: '#ffd27a', label: '★参考' },
                ];

  const content = (
    <>
      <div className="lab-skyplot-head">
        <div className="lab-skyplot-title">
          <strong>{embedded ? '天空' : '天空图'}</strong>
          <span>
            {satCounts.used}/{satCounts.visible}
            {embedded ? '' : ' 星'}
          </span>
        </div>
        <div className="lab-skyplot-tools">
          <div className="lab-sub-pills">
            {(
              [
                ['follow', '跟随'],
                ['sys', '系统'],
                ['residual', '残差'],
                ['ar', 'AR'],
              ] as [SkyColorMode, string][]
            ).map(([id, lb]) => (
              <button
                key={id}
                type="button"
                className={`lab-mini-pill ${colorMode === id ? 'active' : ''}`}
                onClick={() => setColorMode(id)}
              >
                {lb}
              </button>
            ))}
          </div>
          <Tooltip title={showTrails ? '隐藏近期轨道尾迹' : '显示最近 60 历元轨道尾迹'}>
            <button
              type="button"
              className={`lab-mini-pill ${showTrails ? 'active' : ''}`}
              onClick={() => setShowTrails((v) => !v)}
            >
              轨
            </button>
          </Tooltip>
          {!embedded && onClose && (
            <Tooltip title="关闭天空图 (快捷键 G)">
              <button type="button" className="lab-skyplot-close" onClick={onClose} aria-label="关闭天空图">
                <CloseOutlined />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      <div className="lab-skyplot-body" ref={bodyRef}>
        <canvas
          ref={canvasRef}
          className="lab-skyplot-canvas"
          onPointerMove={(e) => {
            const hit = hitTest(e.clientX, e.clientY);
            if (!hit) {
              setHovered(null);
              return;
            }
            setHovered({
              sat: hit.sat,
              clientX: e.clientX,
              clientY: e.clientY,
            });
          }}
          onPointerLeave={() => setHovered(null)}
          onClick={(e) => {
            const hit = hitTest(e.clientX, e.clientY);
            if (!hit) return;
            setHovered({ sat: hit.sat, clientX: e.clientX, clientY: e.clientY });
            const prn = hit.sat.sat;
            if (e.ctrlKey || e.metaKey) {
              onSelectedSatsChange(
                selectedSats.includes(prn) ? selectedSats.filter((s) => s !== prn) : [...selectedSats, prn],
              );
            } else {
              onSelectedSatsChange(selectedSats.length === 1 && selectedSats[0] === prn ? [] : [prn]);
            }
          }}
          onDoubleClick={(e) => {
            const hit = hitTest(e.clientX, e.clientY);
            if (hit) onInspectSat?.(hit.sat.sat);
          }}
        />

        {hovered &&
          (() => {
            const s = hovered.sat;
            const st = s.state[epIdx] ?? 0;
            const isBase = (s.isBase[epIdx] ?? 0) > 0;
            const freqRows = extractSkyFreqRows(s, epIdx);
            const cardW = 304;
            const estH = 74 + Math.max(1, freqRows.length) * 32 + ((s.atmSt[epIdx] ?? -1) >= 0 ? 22 : 0);
            const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
            const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
            const left =
              hovered.clientX + 18 + cardW <= vw - 8 ? hovered.clientX + 16 : Math.max(8, hovered.clientX - cardW - 14);
            const top = Math.max(8, Math.min(hovered.clientY - 16, vh - estH - 12));

            const vp = s.vP[epIdx];
            const vl = s.vL[epIdx];
            const arSt = s.arSt[epIdx] ?? 0;
            const arFrac = s.arFrac[epIdx];
            const evts = decodeObsEvents(s.evt[epIdx] ?? 0);
            const slips = decodeCycleSlips(s.cs[epIdx] ?? 0);

            return (
              <div className="lab-skyplot-hover" style={{ left, top }}>
                <div className="lab-sky-hover-top">
                  <strong>
                    {s.sat}
                    {isBase ? ' ★参考星' : ''}
                  </strong>
                  <span>
                    el {s.el[epIdx] ?? '—'}° · az {s.az?.[epIdx] ?? '—'}°
                  </span>
                </div>

                {freqRows.length > 0 ? (
                  <div className="lab-sky-freq-list">
                    {freqRows.map((fr) => (
                      <div key={fr.f} className="lab-sky-freq-item">
                        <div className="lab-sky-freq-main">
                          <span className="lab-sky-freq-band">
                            <i style={{ background: fr.dotColor }} />
                            <b>{fr.band}</b>
                            {fr.isBase && <em className="base-star">★</em>}
                          </span>
                          <span className="lab-sky-freq-snr">{fr.snr != null ? `${fr.snr.toFixed(0)}dB` : '—'}</span>
                          <span className={`lab-sky-freq-val ${fr.vp != null && Math.abs(fr.vp) >= 1.5 ? 'hot' : ''}`}>
                            P {fr.vp != null ? `${fr.vp >= 0 ? '+' : ''}${fr.vp.toFixed(2)}m` : '—'}
                          </span>
                          <span
                            className={`lab-sky-freq-val ${fr.vl != null && Math.abs(fr.vl) >= 0.015 ? 'hot' : ''}`}
                          >
                            L {fr.vl != null ? `${fr.vl >= 0 ? '+' : ''}${(fr.vl * 1000).toFixed(1)}mm` : '—'}
                          </span>
                          <span className={`lab-sky-freq-st tone-${fr.statusTone}`}>{fr.statusLabel}</span>
                        </div>
                        {fr.tags.length > 0 && (
                          <div className="lab-sky-hover-tags freq-tags">
                            {fr.tags.map((t) => (
                              <em key={t.text} className={t.kind}>
                                {t.text}
                              </em>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <>
                    <div className="lab-sky-hover-row">
                      <span>状态：{STATE_LABELS[st] ?? '—'}</span>
                      <span>
                        AR：{AMB_STATUS_META[arSt]?.label ?? '—'}
                        {arFrac != null ? ` (${arFrac >= 0 ? '+' : ''}${arFrac.toFixed(2)}周)` : ''}
                      </span>
                    </div>
                    <div className="lab-sky-hover-row">
                      <span>vP {vp != null ? `${vp >= 0 ? '+' : ''}${vp.toFixed(2)}m` : '—'}</span>
                      <span>vL {vl != null ? `${vl >= 0 ? '+' : ''}${(vl * 1000).toFixed(1)}mm` : '—'}</span>
                      <span>SNR {s.snr[epIdx] ?? '—'}</span>
                    </div>
                    {(evts.length > 0 || slips.length > 0 || (s.rst[epIdx] ?? 0) > 0) && (
                      <div className="lab-sky-hover-tags">
                        {evts.map((ev) => (
                          <em key={ev.short}>{ev.short}</em>
                        ))}
                        {slips.map((cs) => (
                          <em key={cs.short} className="slip">
                            周跳:{cs.short}
                          </em>
                        ))}
                        {(s.rst[epIdx] ?? 0) > 0 && <em className="rst">断弧</em>}
                      </div>
                    )}
                  </>
                )}

                {(s.atmSt[epIdx] ?? -1) >= 0 && (
                  <div className="lab-sky-hover-row">
                    <span>大气：{ATM_STATUS_META[s.atmSt[epIdx]]?.label ?? '—'}</span>
                    <span>新息 {s.atmInno[epIdx] != null ? `${(s.atmInno[epIdx]! * 100).toFixed(1)}cm` : '—'}</span>
                  </div>
                )}
                <div className="lab-sky-hover-hint">单击选星联动 · 双击进观测明细</div>
              </div>
            );
          })()}
      </div>

      <div className="lab-skyplot-legend">
        {legendItems.map((it) => (
          <span key={it.label}>
            <i style={{ background: it.color }} />
            {it.label}
          </span>
        ))}
        <span className="muted">15°虚环</span>
      </div>
    </>
  );

  if (embedded) {
    return (
      <div className="lab-skyplot-section" aria-label="卫星天空几何图">
        {content}
      </div>
    );
  }
  return (
    <aside className="lab-skyplot-pane" aria-label="卫星天空几何图">
      {content}
    </aside>
  );
}
