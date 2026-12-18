/**
 * Single-Satellite 4-Track Diagnostic Micro-Profile — docks seamlessly beneath the Satellite Matrix
 * whenever a satellite is selected, pixel-aligned with the Timeline & Matrix horizontal axis.
 *
 * Zero extra IPC: renders directly from in-memory `LabSatSummary` & `LabSatFreqSeries` arrays:
 *  1. Code residual `vP` (diverging blue/coral area) + prefit `innoP` dashed curve
 *  2. Phase residual `vL` (mm) + violet Cycle-Slip vertical spikes + coral Ambiguity-Reset ticks
 *  3. Signal & Geometry: `SNR` (dB-Hz) + `Elevation` (deg) dual overlay
 *  4. PPP-RTK STEC Innovation `atmInno` (cm) OR AR Fractional-Cycle Offset `arFrac` (-0.5..+0.5 cyc)
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Tooltip } from 'antd';
import { CloseOutlined } from '@ant-design/icons';
import type { LabMode, LabSatFreqSeries, LabSatSummary, LabTimelineEpoch } from '../../../contracts';
import { AMB_STATUS_META, isPppFamily } from '../../lab/registry';
import { TIMELINE_LEFT_GUTTER, TIMELINE_RIGHT_GUTTER } from './SurgicalTimeline';

export interface SatPatternHint {
  label: string;
  tone: 'bad' | 'warn' | 'info';
}

/** Auto-detect dominant physical fault signature on the visible window for instant GNSS triage. */
export function diagnoseSatellitePattern(sat: LabSatSummary, freq: LabSatFreqSeries | null): SatPatternHint | null {
  const vpArr = freq ? freq.vP : sat.vP;
  const vlArr = freq ? freq.vL : sat.vL;
  const snrArr = freq ? freq.snr : sat.snr;
  const stArr = freq ? freq.state : sat.state;
  const csArr = freq ? freq.cs : sat.cs;
  const elArr = sat.el;
  const n = stArr.length;
  if (n === 0) return null;

  let active = 0;
  let negVpCount = 0;
  let negVpSum = 0;
  let rejCount = 0;
  let lowElWeak = 0;
  let slipCount = 0;
  let smoothSlipCount = 0;
  let ionoBiasCount = 0;

  for (let i = 0; i < n; i++) {
    const st = stArr[i] ?? 0;
    if (st > 0) active++;
    if (st === 4) rejCount++;

    const vp = vpArr[i];
    const el = elArr[i];
    if (vp !== null && vp !== undefined && vp <= -1.2 && (el == null || el >= 12)) {
      negVpCount++;
      negVpSum += vp;
    }
    const snr = snrArr[i];
    if (st > 0 && ((el != null && el < 15) || (snr != null && snr < 28))) {
      lowElWeak++;
    }
    if ((csArr[i] ?? 0) > 0) {
      slipCount++;
      const vl = vlArr[i];
      if (vl !== null && vl !== undefined && Math.abs(vl) < 0.008) {
        smoothSlipCount++;
      }
    }
    if (sat.atmSt[i] === 2 || (sat.atmInno[i] != null && Math.abs(sat.atmInno[i]!) >= 0.2)) {
      ionoBiasCount++;
    }
  }

  if (negVpCount >= 5 && negVpSum / negVpCount <= -1.2) {
    return { label: '疑似多路径 (持续负码残差)', tone: 'bad' };
  }
  if (ionoBiasCount >= 3) {
    return { label: '区域电离层约束偏置', tone: 'bad' };
  }
  if (slipCount > 0 && smoothSlipCount > 0) {
    return { label: '疑似误周跳 (相残差平稳)', tone: 'warn' };
  }
  if (active >= 4 && lowElWeak / active >= 0.4) {
    return { label: '低仰角 / 弱信号衰减', tone: 'warn' };
  }
  if (active >= 4 && rejCount / active >= 0.2) {
    return { label: '高频质控剔除', tone: 'bad' };
  }
  return null;
}

interface SatelliteMicroProfileProps {
  sat: LabSatSummary;
  compareSat?: LabSatSummary | null;
  compareIdxMap?: Int32Array | null;
  epochs: LabTimelineEpoch[];
  mode: LabMode;
  hasAtmoNet: boolean;
  preferredFreq?: number | null;
  playheadIdx: number;
  selectionRange: [number, number] | null;
  width: number;
  onPlayheadChange: (idx: number) => void;
  onQuickAction?: (
    actionKey: 'mask_obs' | 'ar_excl' | 'r_code' | 'clear_slip' | 'reset_amb',
    sat: string,
    freq?: number,
  ) => void;
  onClose: () => void;
}

const CANVAS_H = 106;

export default function SatelliteMicroProfile({
  sat,
  compareSat,
  compareIdxMap,
  epochs,
  mode,
  hasAtmoNet,
  preferredFreq = null,
  playheadIdx,
  selectionRange,
  width,
  onPlayheadChange,
  onQuickAction,
  onClose,
}: SatelliteMicroProfileProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [freqIdx, setFreqIdx] = useState<number | null>(preferredFreq);
  const [scrubbing, setScrubbing] = useState(false);

  // Sync preferred frequency when the user switches selected satellite or freq sub-row
  useEffect(() => {
    setFreqIdx(preferredFreq ?? null);
  }, [sat.sat, preferredFreq]);

  const activeFreqs = useMemo(() => (sat.freqs ?? []).filter((fr) => fr.state.some((st) => st > 0)), [sat.freqs]);
  const selectedFreq: LabSatFreqSeries | null = useMemo(
    () => (freqIdx !== null ? (activeFreqs.find((f) => f.f === freqIdx) ?? null) : null),
    [activeFreqs, freqIdx],
  );
  const compareFreq: LabSatFreqSeries | null = useMemo(() => {
    if (!compareSat || !selectedFreq) return null;
    return compareSat.freqs.find((f) => f.f === selectedFreq.f) ?? null;
  }, [compareSat, selectedFreq]);

  const n = epochs.length;
  const epIdx = n > 0 ? Math.max(0, Math.min(n - 1, playheadIdx)) : 0;
  const plotW = Math.max(120, width - TIMELINE_LEFT_GUTTER - TIMELINE_RIGHT_GUTTER);
  const cellW = n > 0 ? plotW / n : 1;

  const useAtmoTrack4 = useMemo(
    () => isPppFamily(mode) && hasAtmoNet && sat.atmInno.some((v) => v !== null && v !== undefined),
    [mode, hasAtmoNet, sat.atmInno],
  );

  const patternHint = useMemo(() => diagnoseSatellitePattern(sat, selectedFreq), [sat, selectedFreq]);

  const hasSlipsNow = useMemo(() => {
    const arr = selectedFreq ? selectedFreq.cs : sat.cs;
    return arr.some((c) => c > 0);
  }, [selectedFreq, sat.cs]);

  const clientXToIdx = useCallback(
    (clientX: number) => {
      const el = canvasRef.current;
      if (!el || n <= 0) return 0;
      const rect = el.getBoundingClientRect();
      const rel = clientX - rect.left - TIMELINE_LEFT_GUTTER;
      return Math.max(0, Math.min(n - 1, Math.floor((rel / Math.max(1, plotW)) * n)));
    },
    [n, plotW],
  );

  useEffect(() => {
    if (!scrubbing) return;
    const stop = () => setScrubbing(false);
    const onMove = (e: PointerEvent) => {
      if ((e.buttons & 1) === 0) {
        stop();
        return;
      }
      onPlayheadChange(clientXToIdx(e.clientX));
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
  }, [scrubbing, clientXToIdx, onPlayheadChange]);

  // 60fps High-DPI 4-track synchronized Canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = CANVAS_H * dpr;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${CANVAS_H}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, CANVAS_H);

    // Subtle dark backdrop for plot area + left gutter divider
    ctx.fillStyle = '#0a101a';
    ctx.fillRect(0, 0, width, CANVAS_H);
    ctx.fillStyle = 'rgba(13, 20, 32, 0.9)';
    ctx.fillRect(0, 0, TIMELINE_LEFT_GUTTER, CANVAS_H);
    ctx.strokeStyle = '#1c283b';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(TIMELINE_LEFT_GUTTER - 0.5, 0);
    ctx.lineTo(TIMELINE_LEFT_GUTTER - 0.5, CANVAS_H);
    ctx.stroke();

    const idxToX = (i: number) => TIMELINE_LEFT_GUTTER + (i + 0.5) * cellW;

    // Track geometries: [top, height]
    const t1 = { y: 2, h: 26 }; // vP / innoP
    const t2 = { y: 30, h: 26 }; // vL + CS / RST
    const t3 = { y: 58, h: 22 }; // SNR + El
    const t4 = { y: 82, h: 22 }; // atmInno or arFrac

    // Horizontal track separators
    ctx.strokeStyle = 'rgba(126, 162, 214, 0.14)';
    for (const sepY of [29, 57, 81]) {
      ctx.beginPath();
      ctx.moveTo(0, sepY + 0.5);
      ctx.lineTo(width, sepY + 0.5);
      ctx.stroke();
    }

    // Selection range highlight across all 4 tracks
    if (selectionRange && n > 0) {
      const x1 = TIMELINE_LEFT_GUTTER + Math.min(...selectionRange) * cellW;
      const x2 = TIMELINE_LEFT_GUTTER + (Math.max(...selectionRange) + 1) * cellW;
      ctx.fillStyle = 'rgba(94, 200, 229, 0.13)';
      ctx.fillRect(x1, 0, Math.max(3, x2 - x1), CANVAS_H);
    }

    const vpArr = selectedFreq ? selectedFreq.vP : sat.vP;
    const innoPArr = selectedFreq ? selectedFreq.innoP : sat.innoP;
    const vlArr = selectedFreq ? selectedFreq.vL : sat.vL;
    const csArr = selectedFreq ? selectedFreq.cs : sat.cs;
    const rstArr = selectedFreq ? selectedFreq.rst : sat.rst;
    const snrArr = selectedFreq ? selectedFreq.snr : sat.snr;
    const arFracArr = selectedFreq ? selectedFreq.arFrac : sat.arFrac;
    const arStArr = selectedFreq ? selectedFreq.arSt : sat.arSt;

    const cmpVpArr = compareFreq ? compareFreq.vP : compareSat?.vP;
    const cmpVlArr = compareFreq ? compareFreq.vL : compareSat?.vL;

    // Helper: robust P95 half-bound
    const niceBound = (vals: (number | null | undefined)[], floor: number): number => {
      const abs = vals
        .filter((v): v is number => v !== null && v !== undefined && Number.isFinite(v))
        .map((v) => Math.abs(v));
      if (!abs.length) return floor;
      abs.sort((a, b) => a - b);
      const p95 = abs[Math.floor((abs.length - 1) * 0.95)];
      return Math.max(floor, p95 * 1.25);
    };

    // === TRACK 1: Code Residual vP (diverging area fill) + innoP dashed ===
    const vpBound = niceBound(vpArr, 1.5);
    const vpMid = t1.y + t1.h / 2;
    const vpToY = (v: number) => vpMid - Math.max(-1, Math.min(1, v / vpBound)) * (t1.h / 2 - 2);
    ctx.strokeStyle = 'rgba(148, 174, 212, 0.2)';
    ctx.beginPath();
    ctx.moveTo(TIMELINE_LEFT_GUTTER, vpMid);
    ctx.lineTo(TIMELINE_LEFT_GUTTER + plotW, vpMid);
    ctx.stroke();

    if (n > 0) {
      // Filled vertical bars per epoch for instant diverging negative(blue) / positive(coral) visibility
      const barW = Math.max(1.4, cellW - 0.5);
      for (let i = 0; i < n; i++) {
        const v = vpArr[i];
        if (v === null || v === undefined || !Number.isFinite(v)) continue;
        const yv = vpToY(v);
        const x = TIMELINE_LEFT_GUTTER + i * cellW;
        ctx.fillStyle = v < 0 ? 'rgba(64, 152, 245, 0.72)' : 'rgba(242, 116, 136, 0.75)';
        ctx.fillRect(x, Math.min(vpMid, yv), barW, Math.max(1.2, Math.abs(yv - vpMid)));
      }
      // Optional baseline ghost dashed line
      if (cmpVpArr && compareIdxMap) {
        ctx.save();
        ctx.setLineDash([2.5, 2.5]);
        ctx.strokeStyle = 'rgba(170, 190, 218, 0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        let st = false;
        for (let i = 0; i < n; i++) {
          const ci = compareIdxMap[i];
          const v = ci >= 0 ? cmpVpArr[ci] : null;
          if (v == null || !Number.isFinite(v)) {
            st = false;
            continue;
          }
          const x = idxToX(i);
          const y = vpToY(v);
          if (!st) {
            ctx.moveTo(x, y);
            st = true;
          } else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      }
      // Subtle prefit innoP hairline
      ctx.save();
      ctx.setLineDash([2, 2]);
      ctx.strokeStyle = 'rgba(255, 218, 148, 0.42)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      let st = false;
      for (let i = 0; i < n; i++) {
        const v = innoPArr[i];
        if (v == null || !Number.isFinite(v)) {
          st = false;
          continue;
        }
        const x = idxToX(i);
        const y = vpToY(v);
        if (!st) {
          ctx.moveTo(x, y);
          st = true;
        } else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
    }

    // === TRACK 2: Phase Residual vL (mm) + Violet CS spikes + Coral RST ticks ===
    const vlBoundMm = niceBound(
      vlArr.map((v) => (v != null ? v * 1000 : null)),
      15,
    );
    const vlMid = t2.y + t2.h / 2;
    const vlToY = (mm: number) => vlMid - Math.max(-1, Math.min(1, mm / vlBoundMm)) * (t2.h / 2 - 2);
    ctx.strokeStyle = 'rgba(148, 174, 212, 0.2)';
    ctx.beginPath();
    ctx.moveTo(TIMELINE_LEFT_GUTTER, vlMid);
    ctx.lineTo(TIMELINE_LEFT_GUTTER + plotW, vlMid);
    ctx.stroke();

    if (n > 0) {
      // Cycle slip vertical violet spikes & reset coral bars behind vL curve
      for (let i = 0; i < n; i++) {
        const x = idxToX(i);
        if ((csArr[i] ?? 0) > 0) {
          ctx.fillStyle = 'rgba(196, 158, 255, 0.72)';
          ctx.fillRect(x - 1, t2.y + 1, 2, t2.h - 2);
        }
        if ((rstArr[i] ?? 0) > 0) {
          ctx.fillStyle = '#ff6b81';
          ctx.beginPath();
          ctx.moveTo(x, t2.y + 2);
          ctx.lineTo(x + 3, t2.y + 5.5);
          ctx.lineTo(x, t2.y + 9);
          ctx.lineTo(x - 3, t2.y + 5.5);
          ctx.closePath();
          ctx.fill();
        }
      }
      if (cmpVlArr && compareIdxMap) {
        ctx.save();
        ctx.setLineDash([2.5, 2.5]);
        ctx.strokeStyle = 'rgba(170, 190, 218, 0.5)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        let st = false;
        for (let i = 0; i < n; i++) {
          const ci = compareIdxMap[i];
          const v = ci >= 0 ? cmpVlArr[ci] : null;
          if (v == null || !Number.isFinite(v)) {
            st = false;
            continue;
          }
          const x = idxToX(i);
          const y = vlToY(v * 1000);
          if (!st) {
            ctx.moveTo(x, y);
            st = true;
          } else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      }
      ctx.strokeStyle = '#5ec8e5';
      ctx.lineWidth = 1.45;
      ctx.beginPath();
      let st = false;
      for (let i = 0; i < n; i++) {
        const v = vlArr[i];
        if (v == null || !Number.isFinite(v)) {
          st = false;
          continue;
        }
        const x = idxToX(i);
        const y = vlToY(v * 1000);
        if (!st) {
          ctx.moveTo(x, y);
          st = true;
        } else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }

    // === TRACK 3: SNR (20..55 dB-Hz) + Elevation (0..90 deg) ===
    const snrToY = (s: number) => t3.y + t3.h - 2 - Math.max(0, Math.min(1, (s - 18) / 38)) * (t3.h - 4);
    const elToY = (e: number) => t3.y + t3.h - 2 - Math.max(0, Math.min(1, e / 90)) * (t3.h - 4);
    if (n > 0) {
      // Elevation dashed gold
      ctx.save();
      ctx.setLineDash([3, 2.5]);
      ctx.strokeStyle = 'rgba(255, 210, 122, 0.58)';
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      let stEl = false;
      for (let i = 0; i < n; i++) {
        const el = sat.el[i];
        if (el == null || !Number.isFinite(el)) {
          stEl = false;
          continue;
        }
        const x = idxToX(i);
        const y = elToY(el);
        if (!stEl) {
          ctx.moveTo(x, y);
          stEl = true;
        } else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();

      // SNR emerald line
      ctx.strokeStyle = '#38d9a9';
      ctx.lineWidth = 1.35;
      ctx.beginPath();
      let stSnr = false;
      for (let i = 0; i < n; i++) {
        const sn = snrArr[i];
        if (sn == null || !Number.isFinite(sn)) {
          stSnr = false;
          continue;
        }
        const x = idxToX(i);
        const y = snrToY(sn);
        if (!stSnr) {
          ctx.moveTo(x, y);
          stSnr = true;
        } else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }

    // === TRACK 4: PPP-RTK STEC Innovation (cm) OR AR Fractional Cycle (-0.5..+0.5) ===
    const t4Mid = t4.y + t4.h / 2;
    if (useAtmoTrack4) {
      const ionBoundCm = niceBound(
        sat.atmInno.map((v) => (v != null ? v * 100 : null)),
        15,
      );
      const ionToY = (cm: number) => t4Mid - Math.max(-1, Math.min(1, cm / ionBoundCm)) * (t4.h / 2 - 2);
      ctx.strokeStyle = 'rgba(148, 174, 212, 0.2)';
      ctx.beginPath();
      ctx.moveTo(TIMELINE_LEFT_GUTTER, t4Mid);
      ctx.lineTo(TIMELINE_LEFT_GUTTER + plotW, t4Mid);
      ctx.stroke();

      ctx.strokeStyle = '#45d6b0';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      let stIon = false;
      for (let i = 0; i < n; i++) {
        const v = sat.atmInno[i];
        if (v == null || !Number.isFinite(v)) {
          stIon = false;
          continue;
        }
        const x = idxToX(i);
        const y = ionToY(v * 100);
        if (!stIon) {
          ctx.moveTo(x, y);
          stIon = true;
        } else ctx.lineTo(x, y);
      }
      ctx.stroke();
      for (let i = 0; i < n; i++) {
        if (sat.atmSt[i] === 2 && sat.atmInno[i] != null) {
          ctx.fillStyle = '#f27488';
          ctx.beginPath();
          ctx.arc(idxToX(i), ionToY(sat.atmInno[i]! * 100), 2.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    } else {
      // AR Fractional-cycle target band (-0.15..+0.15 green safe zone)
      const safeH = (0.15 / 0.5) * (t4.h - 4);
      ctx.fillStyle = 'rgba(56, 217, 169, 0.09)';
      ctx.fillRect(TIMELINE_LEFT_GUTTER, t4Mid - safeH, plotW, safeH * 2);
      ctx.strokeStyle = 'rgba(56, 217, 169, 0.3)';
      ctx.beginPath();
      ctx.moveTo(TIMELINE_LEFT_GUTTER, t4Mid);
      ctx.lineTo(TIMELINE_LEFT_GUTTER + plotW, t4Mid);
      ctx.stroke();

      const fracToY = (f: number) => t4Mid - Math.max(-0.5, Math.min(0.5, f)) * ((t4.h - 4) / 1.0);
      const rDot = cellW > 4 ? 2.1 : 1.5;
      for (let i = 0; i < n; i++) {
        const fr = arFracArr[i];
        if (fr == null || !Number.isFinite(fr)) continue;
        const st = arStArr[i] ?? 0;
        ctx.fillStyle =
          st >= 5 ? '#38d9a9' : Math.abs(fr) >= 0.22 ? '#f27488' : (AMB_STATUS_META[st]?.color ?? '#f2b857');
        ctx.beginPath();
        ctx.arc(idxToX(i), fracToY(fr), rDot, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Playhead vertical laser
    if (n > 0) {
      const px = idxToX(epIdx);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.88)';
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, CANVAS_H);
      ctx.stroke();
    }

    // Crisp Left Gutter Track Labels & Live Playhead Readouts
    const curVp = vpArr[epIdx];
    const curVl = vlArr[epIdx];
    const curSnr = snrArr[epIdx];
    const curEl = sat.el[epIdx];
    const curIon = sat.atmInno[epIdx];
    const curFrac = arFracArr[epIdx];

    const drawGutter = (label: string, valText: string, midY: number, valColor: string) => {
      ctx.font = '600 9.5px "Segoe UI", sans-serif';
      ctx.fillStyle = '#7e93b0';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, 8, midY);

      ctx.font = '600 10px "Cascadia Mono", Consolas, monospace';
      ctx.fillStyle = valColor;
      ctx.textAlign = 'right';
      ctx.fillText(valText, TIMELINE_LEFT_GUTTER - 8, midY);
    };

    drawGutter(
      '码 vP',
      curVp != null ? `${curVp >= 0 ? '+' : ''}${curVp.toFixed(2)}m` : '—',
      vpMid,
      curVp != null && Math.abs(curVp) >= 1.5 ? '#ff98a8' : '#9ec5ff',
    );
    drawGutter(
      '相 vL',
      curVl != null ? `${curVl >= 0 ? '+' : ''}${(curVl * 1000).toFixed(1)}mm` : '—',
      vlMid,
      curVl != null && Math.abs(curVl) >= 0.015 ? '#ff98a8' : '#7ae2f8',
    );
    drawGutter(
      '信/仰',
      `${curSnr != null ? `${curSnr.toFixed(0)}dB` : '—'}·${curEl != null ? `${Math.round(curEl)}°` : '—'}`,
      t3.y + t3.h / 2,
      '#9be8cf',
    );
    if (useAtmoTrack4) {
      drawGutter(
        '电离',
        curIon != null ? `${curIon >= 0 ? '+' : ''}${(curIon * 100).toFixed(1)}cm` : '—',
        t4Mid,
        curIon != null && Math.abs(curIon) >= 0.2 ? '#ff98a8' : '#7ae8c8',
      );
    } else {
      drawGutter(
        'AR小',
        curFrac != null ? `${curFrac >= 0 ? '+' : ''}${curFrac.toFixed(2)}周` : '—',
        t4Mid,
        curFrac != null && Math.abs(curFrac) >= 0.22 ? '#ff98a8' : '#ffd891',
      );
    }
  }, [
    width,
    plotW,
    cellW,
    n,
    epIdx,
    selectionRange,
    sat,
    selectedFreq,
    compareSat,
    compareFreq,
    compareIdxMap,
    useAtmoTrack4,
  ]);

  return (
    <div className="lab-micro-profile" aria-label={`${sat.sat} 单星诊断微剖面`}>
      <div className="lab-micro-head">
        <div className="lab-micro-left">
          <span className={`lab-sat-prn sys-${sat.sys.toLowerCase()}`}>{sat.sat}</span>
          <strong className="lab-micro-title">四联诊断剖面</strong>
          {activeFreqs.length > 0 && (
            <div className="lab-sub-pills">
              <button
                type="button"
                className={`lab-mini-pill ${selectedFreq === null ? 'active' : ''}`}
                onClick={() => setFreqIdx(null)}
              >
                整星
              </button>
              {activeFreqs.map((fr) => (
                <button
                  key={fr.f}
                  type="button"
                  className={`lab-mini-pill ${selectedFreq?.f === fr.f ? 'active' : ''}`}
                  onClick={() => setFreqIdx(fr.f)}
                >
                  {fr.band || `f${fr.f}`}
                </button>
              ))}
            </div>
          )}
          {patternHint && <span className={`lab-micro-hint tone-${patternHint.tone}`}>{patternHint.label}</span>}
        </div>
        <div className="lab-micro-actions">
          {onQuickAction && (
            <>
              <button
                type="button"
                className="lab-micro-cut-btn danger"
                title={`对 ${sat.sat}${selectedFreq ? `:${selectedFreq.f}` : ''} 施加观测屏蔽 (X)`}
                onClick={() => onQuickAction('mask_obs', sat.sat, selectedFreq?.f)}
              >
                屏蔽
              </button>
              <button
                type="button"
                className="lab-micro-cut-btn"
                title={`仅将 ${sat.sat}${selectedFreq ? `:${selectedFreq.f}` : ''} 从 AR 排除（保留浮点, E）`}
                onClick={() => onQuickAction('ar_excl', sat.sat, selectedFreq?.f)}
              >
                踢AR
              </button>
              <button
                type="button"
                className="lab-micro-cut-btn warn"
                title={`对 ${sat.sat}${selectedFreq ? `:${selectedFreq.f}` : ''} 伪距降权 ×25 (D)`}
                onClick={() => onQuickAction('r_code', sat.sat, selectedFreq?.f)}
              >
                码×25
              </button>
              {hasSlipsNow ? (
                <button
                  type="button"
                  className="lab-micro-cut-btn accent"
                  title={`清除 ${sat.sat}${selectedFreq ? `:${selectedFreq.f}` : ''} 误报周跳 (C)`}
                  onClick={() => onQuickAction('clear_slip', sat.sat, selectedFreq?.f)}
                >
                  保弧
                </button>
              ) : (
                <button
                  type="button"
                  className="lab-micro-cut-btn"
                  title={`重置 ${sat.sat}${selectedFreq ? `:${selectedFreq.f}` : ''} 模糊度 (R)`}
                  onClick={() => onQuickAction('reset_amb', sat.sat, selectedFreq?.f)}
                >
                  断弧
                </button>
              )}
            </>
          )}
          <Tooltip title="收起单星诊断剖面">
            <button type="button" className="lab-skyplot-close" onClick={onClose} aria-label="收起诊断剖面">
              <CloseOutlined />
            </button>
          </Tooltip>
        </div>
      </div>

      <canvas
        ref={canvasRef}
        className="lab-micro-canvas"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          onPlayheadChange(clientXToIdx(e.clientX));
          setScrubbing(true);
        }}
      />
    </div>
  );
}
