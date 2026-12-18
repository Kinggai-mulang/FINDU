/**
 * Unified Satellite Workbench — combines Spatio-Temporal Matrix (cross-epoch), merged AR Gate & PAR view,
 * Single-Epoch CT Anatomy, and an optional 60fps Companion Polar Skyplot (`G`) into ONE spacious stage.
 *
 * Continuous mode-adaptive shortcut numbering (`1..N`):
 *  - RTK:      1 诊察 · 2 残差 · 3 AR  |  4 历元观测 · 5 原始
 *  - PPP:      1 诊察 · 2 残差 · 3 AR  |  4 历元观测 · 5 产品大气 · 6 原始
 *  - PPP-RTK:  1 诊察 · 2 残差 · 3 AR · 4 大气  |  5 历元观测 · 6 产品大气 · 7 原始
 *  - V: Diff Wavefront overlay toggle; G: Companion Skyplot sidekick; Tab: flip Matrix <-> CT.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Switch, Tooltip } from 'antd';
import {
  CloseOutlined,
  CompassOutlined,
  DownOutlined,
  FileSearchOutlined,
  MenuUnfoldOutlined,
  ThunderboltOutlined,
  UpOutlined,
} from '@ant-design/icons';
import type { LabBranchData, LabMode, LabPatchRule, LabTimelineEpoch } from '../../../contracts';
import { readTabularRows } from '../../lab/causal';
import { AR_FAIL_PIPELINE, AR_METHOD_LABELS, isPppFamily } from '../../lab/registry';
import SatelliteMatrix, {
  cycleSecondarySortMode,
  secondarySortLabel,
  type MatrixLens,
  type MatrixSortMode,
  type QuickCutTarget,
  type ResidualChannel,
} from './SatelliteMatrix';
import EpochAnatomy, { type AnatomyTab } from './EpochAnatomy';
import SatelliteSkyplot from './SatelliteSkyplot';
import TrajectoryEnuPanel from './TrajectoryEnuPanel';

export type WorkbenchMode = 'matrix' | 'ct';
export type SpatialLayoutMode = 'both' | 'sky' | 'traj';

export interface WorkbenchSlot {
  key: string;
  mode: WorkbenchMode;
  id: MatrixLens | AnatomyTab;
  label: string;
}

/** Shared source of truth for both rendered shortcut badges and global keyboard bindings (always 1..N continuous). */
export function getWorkbenchSlots(
  mode: LabMode,
  hasAtmoNet: boolean,
): {
  matrixSlots: WorkbenchSlot[];
  ctSlots: WorkbenchSlot[];
  allSlots: WorkbenchSlot[];
} {
  const isPpp = isPppFamily(mode);
  const showAtmoLens = isPpp && hasAtmoNet;
  let num = 1;
  const matrixSlots: WorkbenchSlot[] = [
    { key: String(num++), mode: 'matrix', id: 'overview', label: '总览' },
    { key: String(num++), mode: 'matrix', id: 'residual', label: '残差' },
    { key: String(num++), mode: 'matrix', id: 'ar', label: 'AR' },
  ];
  if (showAtmoLens) {
    matrixSlots.push({ key: String(num++), mode: 'matrix', id: 'atmo', label: '大气' });
  }
  const ctSlots: WorkbenchSlot[] = [{ key: String(num++), mode: 'ct', id: 'obs', label: '历元观测' }];
  if (isPpp) {
    ctSlots.push({ key: String(num), mode: 'ct', id: 'atmo', label: '产品大气' });
  }
  return { matrixSlots, ctSlots, allSlots: [...matrixSlots, ...ctSlots] };
}

function numVal(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

interface SatelliteWorkbenchProps {
  mode: LabMode;
  hasReference: boolean;
  hasAtmoNet: boolean;
  activeData?: LabBranchData | null;
  compareData?: LabBranchData | null;
  rules: LabPatchRule[];
  workbenchMode: WorkbenchMode;
  onWorkbenchModeChange: (m: WorkbenchMode) => void;
  lens: MatrixLens;
  onLensChange: (lens: MatrixLens) => void;
  diffMode: boolean;
  onDiffModeChange: (diff: boolean) => void;
  ctTab: AnatomyTab;
  onCtTabChange: (tab: AnatomyTab) => void;
  skyplotOpen: boolean;
  onSkyplotOpenChange: (open: boolean) => void;
  arParOpen?: boolean;
  onArParOpenChange?: (open: boolean) => void;
  focusSat?: string | null;
  onFocusSatChange?: (sat: string | null) => void;
  onlySignificant?: boolean;
  onOnlySignificantChange?: (v: boolean) => void;
  playheadIdx: number;
  selectionRange: [number, number] | null;
  selectedSats: string[];
  selectedTargets?: QuickCutTarget[];
  onSelectedTargetsChange?: (items: QuickCutTarget[]) => void;
  dismissCutSeq?: number;
  activeEpoch?: LabTimelineEpoch;
  compareEpoch?: LabTimelineEpoch;
  activeDetail: Record<string, unknown> | null;
  compareDetail: Record<string, unknown> | null;
  detailLoading?: boolean;
  onPlayheadChange: (idx: number) => void;
  onSelectionRangeChange: (range: [number, number] | null) => void;
  onSelectedSatsChange: (sats: string[]) => void;
  onOpenSweep?: () => void;
  onOpenUlog?: () => void;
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
  onDirectCut: (actionKey: string, value: string, note?: string) => void;
}

export default function SatelliteWorkbench(props: SatelliteWorkbenchProps) {
  const {
    mode,
    hasReference,
    hasAtmoNet,
    activeData,
    compareData,
    rules,
    workbenchMode,
    onWorkbenchModeChange,
    lens,
    onLensChange,
    diffMode,
    onDiffModeChange,
    ctTab,
    onCtTabChange,
    skyplotOpen,
    onSkyplotOpenChange,
    arParOpen: controlledArParOpen,
    onArParOpenChange,
    focusSat: controlledFocusSat,
    onFocusSatChange,
    onlySignificant: controlledOnlySig,
    onOnlySignificantChange,
    playheadIdx,
    selectionRange,
    selectedSats,
    selectedTargets,
    onSelectedTargetsChange,
    dismissCutSeq,
    activeEpoch,
    compareEpoch,
    activeDetail,
    compareDetail,
    detailLoading,
    onPlayheadChange,
    onSelectionRangeChange,
    onSelectedSatsChange,
    onOpenSweep,
    onOpenUlog,
    onQuickCut,
    onDirectCut,
  } = props;

  const [resChannel, setResChannel] = useState<ResidualChannel>('vP');
  const [sortMode, setSortMode] = useState<MatrixSortMode>('suspect');
  const [expandedSats, setExpandedSats] = useState<Record<string, boolean>>({});
  const [spatialLayout, setSpatialLayout] = useState<SpatialLayoutMode>('both');
  const [spatialDirPref, setSpatialDirPref] = useState<'auto' | 'row' | 'col'>('auto');
  const [customSpatialWidth, setCustomSpatialWidth] = useState<number | null>(null);
  const [workbenchBox, setWorkbenchBox] = useState<{ w: number; h: number }>({ w: 1000, h: 420 });
  const [resizingSpatial, setResizingSpatial] = useState(false);
  const workbenchBodyRef = useRef<HTMLDivElement>(null);
  const resizeOriginRef = useRef<{ startX: number; startW: number } | null>(null);
  const [internalArParOpen, setInternalArParOpen] = useState(false);
  const [internalOnlySig, setInternalOnlySig] = useState(false);
  const [internalFocusSat, setInternalFocusSat] = useState<string | null>(null);
  const arParOpen = controlledArParOpen ?? internalArParOpen;
  const setArParOpen = onArParOpenChange ?? setInternalArParOpen;
  const onlySignificant = controlledOnlySig ?? internalOnlySig;
  const setOnlySignificant = onOnlySignificantChange ?? setInternalOnlySig;
  const focusSat = controlledFocusSat !== undefined ? controlledFocusSat : internalFocusSat;
  const setFocusSat = onFocusSatChange ?? setInternalFocusSat;

  // Observe workbench stage height/width so Dual Spatial view auto-adapts:
  // short/standard screens -> side-by-side squares; tall screens / Zone mode -> vertical stack!
  useEffect(() => {
    const el = workbenchBodyRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r && r.width > 120 && r.height > 120) {
        setWorkbenchBox({ w: Math.floor(r.width), h: Math.floor(r.height) });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const effectiveSpatialDir: 'row' | 'col' =
    spatialDirPref === 'auto' ? (workbenchBox.h < 520 ? 'row' : 'col') : spatialDirPref;
  const autoSpatialWidth =
    spatialLayout === 'both' && effectiveSpatialDir === 'row'
      ? Math.min(540, Math.max(468, Math.floor(workbenchBox.w * 0.49)))
      : 324;
  const spatialWidth = customSpatialWidth ?? autoSpatialWidth;

  // Resizable left drag handle for the Spatial Companion Pane (clamped 260..740px with full button-up safety)
  useEffect(() => {
    if (!resizingSpatial) return;
    const stop = () => {
      setResizingSpatial(false);
      resizeOriginRef.current = null;
    };
    const onMove = (e: PointerEvent) => {
      if ((e.buttons & 1) === 0 || !resizeOriginRef.current) {
        stop();
        return;
      }
      const dx = resizeOriginRef.current.startX - e.clientX;
      setCustomSpatialWidth(Math.max(260, Math.min(740, Math.round(resizeOriginRef.current.startW + dx))));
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
  }, [resizingSpatial]);

  const isPpp = isPppFamily(mode);
  const effectiveCtTab: AnatomyTab = ctTab === 'ar' ? 'obs' : ctTab === 'atmo' && !isPpp ? 'obs' : ctTab;
  const { matrixSlots, ctSlots } = getWorkbenchSlots(mode, hasAtmoNet);

  // Track global expand/collapse state for frequency sub-rows
  const expandableSats = useMemo(
    () => (activeData?.satellites ?? []).filter((s) => s.state.some((st) => st > 0) && s.freqs.length > 0),
    [activeData],
  );
  const anyFreqExpanded = expandableSats.some((s) => Boolean(expandedSats[s.sat]));

  const toggleExpandAllFreqs = () => {
    if (anyFreqExpanded) {
      setExpandedSats({});
    } else {
      const next: Record<string, boolean> = {};
      for (const s of expandableSats) next[s.sat] = true;
      setExpandedSats(next);
    }
  };

  // Inline AR 5-gate summary + 60fps candidate fractional-cycle bullseye scatter for `3 AR`
  const arSum = (activeDetail?.ar as Record<string, unknown> | undefined)?.sum as Record<string, unknown> | undefined;
  const arDetailRows = useMemo(() => readTabularRows(activeDetail?.ar), [activeDetail]);
  const arRowCount = arDetailRows.length;
  const arBullseyeDots = useMemo(() => {
    const dots: { id: string; label: string; frac: number; fixed: boolean }[] = [];
    if (arDetailRows.length > 0) {
      for (const row of arDetailRows) {
        const flo = numVal(row.flo);
        if (flo === null) continue;
        const intVal = numVal(row.int);
        const frac = intVal !== null ? flo - intVal : flo - Math.round(flo);
        const sat = String(row.sat ?? '');
        const band = String(row.band ?? `f${row.f ?? 0}`);
        dots.push({ id: `${sat}:${band}`, label: `${sat} ${band}`, frac, fixed: Number(row.st ?? 0) >= 5 });
      }
    } else if (activeData?.satellites.length) {
      const idx = Math.max(0, Math.min(Math.max(0, activeData.epochs.length - 1), playheadIdx));
      for (const s of activeData.satellites) {
        const frac = s.arFrac[idx];
        if (frac == null || !Number.isFinite(frac)) continue;
        dots.push({ id: s.sat, label: s.sat, frac, fixed: (s.arSt[idx] ?? 0) >= 5 });
      }
    }
    return dots.sort((a, b) => Math.abs(b.frac) - Math.abs(a.frac));
  }, [arDetailRows, activeData, playheadIdx]);
  const arFailCode = Number(arSum?.fail ?? activeEpoch?.arFail ?? 0);
  const arFixedOk = arFailCode === 0 && (activeEpoch?.sol ?? 0) >= 7;
  const arRt = numVal(arSum?.rt) ?? activeEpoch?.arRatio ?? null;
  const arAdop = numVal(arSum?.adop) ?? activeEpoch?.arAdop ?? null;
  const arPdop = numVal(arSum?.pdop) ?? activeEpoch?.arPdop ?? null;
  const arPd = numVal(arSum?.pd) ?? activeEpoch?.arPosDif ?? null;
  const arHold = Number(arSum?.hold ?? activeEpoch?.arHold ?? 0) > 0;
  const arMethod = AR_METHOD_LABELS[Number(arSum?.method ?? activeEpoch?.arMethod ?? 0)] ?? 'AR';

  return (
    <div className="lab-workbench-card">
      {/* Unified 34px Satellite Lens + Single-Epoch Slice Control Strip */}
      <div className="lab-matrix-head">
        <div className="lab-lens-group">
          {/* Group A: Cross-Epoch Spatio-Temporal Matrix (continuous 1..K) */}
          {matrixSlots.map((slot) => (
            <button
              key={`m-${slot.id}`}
              type="button"
              className={`lab-lens-pill ${workbenchMode === 'matrix' && lens === slot.id && !diffMode ? 'active' : ''}`}
              onClick={() => {
                onWorkbenchModeChange('matrix');
                onDiffModeChange(false);
                onLensChange(slot.id as MatrixLens);
              }}
            >
              <kbd>{slot.key}</kbd>
              {slot.label}
            </button>
          ))}

          <span className="lab-head-divider" aria-hidden="true" />

          {/* Group B: Single-Epoch Detail Slices (continuous K+1..N) */}
          {ctSlots.map((slot) => (
            <button
              key={`c-${slot.id}`}
              type="button"
              className={`lab-lens-pill ct ${workbenchMode === 'ct' && effectiveCtTab === slot.id ? 'active' : ''}`}
              onClick={() => {
                onWorkbenchModeChange('ct');
                onCtTabChange(slot.id as AnatomyTab);
              }}
            >
              <kbd>{slot.key}</kbd>
              {slot.label}
            </button>
          ))}
        </div>

        {/* Context-sensitive Right Controls */}
        <div className="lab-matrix-right">
          {workbenchMode === 'matrix' ? (
            <>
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
              {compareData && (
                <Tooltip title="切换 分支 − 对照 差异波阵面 (快捷键 V)">
                  <button
                    type="button"
                    className={`lab-lens-pill diff ${diffMode ? 'active' : ''}`}
                    onClick={() => onDiffModeChange(!diffMode)}
                  >
                    <kbd>V</kbd> 差异
                  </button>
                </Tooltip>
              )}
              <div className="lab-sub-pills">
                <Tooltip title="按当前分析窗口内异常度稳定置顶（未入解卫星自动沉底，框选或滑动游标时保持行序不变）">
                  <button
                    type="button"
                    className={`lab-mini-pill ${sortMode === 'suspect' ? 'active' : ''}`}
                    onClick={() => setSortMode('suspect')}
                  >
                    异常优先
                  </button>
                </Tooltip>
                <Tooltip title="点击循环切换排序：按系统分组 → 全局仰角降序 ↓ → 低仰角升序 ↑">
                  <button
                    type="button"
                    className={`lab-mini-pill ${sortMode !== 'suspect' ? 'active' : ''}`}
                    onClick={() => setSortMode(cycleSecondarySortMode(sortMode))}
                  >
                    {secondarySortLabel(sortMode)}
                  </button>
                </Tooltip>
              </div>
              <Tooltip
                title={anyFreqExpanded ? '一键收起所有频点子行，回归卫星级视图' : '一键展开全部卫星的频点级明细'}
              >
                <button
                  type="button"
                  className={`lab-lens-pill compact ${anyFreqExpanded ? 'active' : ''}`}
                  disabled={expandableSats.length === 0}
                  onClick={toggleExpandAllFreqs}
                >
                  <MenuUnfoldOutlined /> {anyFreqExpanded ? '收起频点' : '展开频点'}
                </button>
              </Tooltip>
              {selectedSats.length > 0 && (
                <span className="lab-selected-badge" title={selectedSats.join('、')}>
                  已选{' '}
                  {selectedSats.length <= 2
                    ? selectedSats.join(',')
                    : `${selectedSats.slice(0, 2).join(',')}等${selectedSats.length}星`}{' '}
                  · <kbd>X</kbd>/<kbd>D</kbd>/<kbd>B</kbd>
                  <button
                    type="button"
                    onClick={() => {
                      onSelectedSatsChange([]);
                      onSelectedTargetsChange?.([]);
                    }}
                    aria-label="取消选星"
                  >
                    <CloseOutlined />
                  </button>
                </span>
              )}
            </>
          ) : (
            <>
              {compareDetail && (
                <label className="lab-diff-toggle">
                  <Switch size="small" checked={onlySignificant} onChange={setOnlySignificant} />
                  <span>仅看显著变化</span>
                </label>
              )}
              <Tooltip title="返回跨历元时空矩阵 (快捷键 Tab)">
                <button type="button" className="lab-mini-pill" onClick={() => onWorkbenchModeChange('matrix')}>
                  <kbd>Tab</kbd> 矩阵
                </button>
              </Tooltip>
            </>
          )}

          {onOpenSweep && (
            <Tooltip title="多核并行自动逐星消融排查（2~3 秒定位主要异常星）或倍率扫描 Sweep">
              <button type="button" className="lab-lens-pill sweep" onClick={onOpenSweep}>
                <ThunderboltOutlined /> 自动排查
              </button>
            </Tooltip>
          )}
          {onOpenUlog && (
            <Tooltip title="针对当前选区/游标抓取窗口级 C 内核 TRACE/DEBUG ULOG 日志">
              <button type="button" className="lab-lens-pill compact" onClick={onOpenUlog}>
                <FileSearchOutlined /> ULOG
              </button>
            </Tooltip>
          )}
          {/* Companion Spatial Pane Sidekick Toggle (Skyplot + E-N Plane + Attached U Series, hotkey G) */}
          <Tooltip title="并排开关空间伴随视图：卫星天空图 + E-N 平面轨迹 + U 高程序列 (快捷键 G)">
            <button
              type="button"
              className={`lab-lens-pill sky ${skyplotOpen ? 'active' : ''}`}
              onClick={() => onSkyplotOpenChange(!skyplotOpen)}
            >
              <CompassOutlined /> <kbd>G</kbd> 空间图
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Unified Full-Height Stage Body: Main Matrix/CT + Optional Companion Spatial Pane */}
      <div className="lab-workbench-body" ref={workbenchBodyRef}>
        <div className="lab-workbench-main">
          {/* Merged AR Gate Strip directly inside `3 AR` view */}
          {workbenchMode === 'matrix' && lens === 'ar' && (
            <div className="lab-ar-inline-bar">
              <div className="lab-ar-gates">
                {AR_FAIL_PIPELINE.map((gate) => {
                  const failedHere = !arFixedOk && arFailCode === gate.code;
                  const passed = arFixedOk || (arFailCode > gate.code && arFailCode !== 0);
                  return (
                    <Tooltip key={gate.code} title={gate.desc}>
                      <div className={`lab-ar-gate ${failedHere ? 'fail' : passed ? 'pass' : 'wait'}`}>
                        <i />
                        <span>{gate.label}</span>
                      </div>
                    </Tooltip>
                  );
                })}
                <div className={`lab-ar-gate final ${arFixedOk ? 'pass' : 'wait'}`}>
                  <i />
                  <span>{arHold ? 'HOLD' : 'FIXED'}</span>
                </div>
              </div>
              <div className="lab-ar-inline-metrics">
                <span>
                  {arMethod} · RT <b>{arRt !== null ? arRt.toFixed(2) : '—'}</b>
                </span>
                <span>
                  ADOP <b>{arAdop !== null ? arAdop.toFixed(3) : '—'}</b>
                </span>
                <span>
                  PDOP <b>{arPdop !== null ? arPdop.toFixed(2) : '—'}</b>
                </span>
                {arPd !== null && (
                  <span>
                    PosDif <b>{(arPd * 100).toFixed(1)}cm</b>
                  </span>
                )}
                {activeEpoch?.arCandEnu && (
                  <Tooltip
                    title={`候选固定解相对真值误差：E ${(activeEpoch.arCandEnu[0] * 100).toFixed(1)}cm · N ${(activeEpoch.arCandEnu[1] * 100).toFixed(1)}cm · U ${(activeEpoch.arCandEnu[2] * 100).toFixed(1)}cm`}
                  >
                    <span>
                      候选误差 <b>{(Math.hypot(...activeEpoch.arCandEnu) * 100).toFixed(1)}cm</b>
                    </span>
                  </Tooltip>
                )}
              </div>
              {arBullseyeDots.length > 0 && (
                <Tooltip
                  title={
                    <div>
                      <div>模糊度小数靶心分布（-0.5 ~ +0.5 周，绿区 ±0.15）：</div>
                      {arBullseyeDots.slice(0, 4).map((d) => (
                        <div key={d.id}>
                          {d.label}：{d.frac >= 0 ? '+' : ''}
                          {d.frac.toFixed(2)} 周{d.fixed ? ' (已固)' : ''}
                        </div>
                      ))}
                      <div>点击展开全部靶心明细</div>
                    </div>
                  }
                >
                  <button
                    type="button"
                    className="lab-ar-bullseye-mini"
                    onClick={() => setArParOpen(!arParOpen)}
                    aria-label="模糊度小数靶心分布"
                  >
                    <span className="lab-ar-mini-safe" />
                    <span className="lab-ar-mini-zero" />
                    {arBullseyeDots.slice(0, 28).map((d) => {
                      const pct = Math.max(4, Math.min(96, 50 + d.frac * 100));
                      const tone =
                        d.fixed || Math.abs(d.frac) <= 0.15 ? 'good' : Math.abs(d.frac) <= 0.25 ? 'warn' : 'bad';
                      return <i key={d.id} className={`dot-${tone}`} style={{ left: `${pct}%` }} />;
                    })}
                  </button>
                </Tooltip>
              )}
              <button
                type="button"
                className={`lab-ar-par-toggle ${arParOpen ? 'active' : ''}`}
                onClick={() => setArParOpen(!arParOpen)}
              >
                靶心明细{arRowCount > 0 ? ` (${arRowCount})` : ''} {arParOpen ? <UpOutlined /> : <DownOutlined />}
              </button>
            </div>
          )}

          {workbenchMode === 'matrix' ? (
            <div className="lab-matrix-split">
              <SatelliteMatrix
                embedded
                mode={mode}
                hasAtmoNet={hasAtmoNet}
                activeData={activeData}
                compareData={compareData}
                rules={rules}
                lens={lens}
                diffMode={diffMode}
                resChannel={resChannel}
                onResChannelChange={setResChannel}
                sortMode={sortMode}
                onSortModeChange={setSortMode}
                expandedSats={expandedSats}
                onExpandedSatsChange={setExpandedSats}
                playheadIdx={playheadIdx}
                selectionRange={selectionRange}
                selectedSats={selectedSats}
                selectedTargets={selectedTargets}
                onSelectedTargetsChange={onSelectedTargetsChange}
                dismissCutSeq={dismissCutSeq}
                onLensChange={onLensChange}
                onDiffModeChange={onDiffModeChange}
                onPlayheadChange={onPlayheadChange}
                onSelectionRangeChange={onSelectionRangeChange}
                onSelectedSatsChange={onSelectedSatsChange}
                onInspectSat={(sat) => {
                  setFocusSat(sat);
                  onCtTabChange('obs');
                  onWorkbenchModeChange('ct');
                }}
                onQuickCut={onQuickCut}
              />
              {lens === 'ar' && arParOpen && (
                <div className="lab-ar-par-drawer">
                  <EpochAnatomy
                    embedded
                    hideArPipeline
                    mode={mode}
                    hasReference={hasReference}
                    hasAtmoNet={hasAtmoNet}
                    activeEpoch={activeEpoch}
                    compareEpoch={compareEpoch}
                    activeDetail={activeDetail}
                    compareDetail={compareDetail}
                    loading={detailLoading}
                    activeTab="ar"
                    onTabChange={onCtTabChange}
                    onlySignificant={onlySignificant}
                    onOnlySignificantChange={setOnlySignificant}
                    focusSat={focusSat}
                    onClearFocusSat={() => setFocusSat(null)}
                    onSelectSat={(sat) => {
                      onSelectedSatsChange([sat]);
                      onSelectedTargetsChange?.([{ sat }]);
                    }}
                    onDirectCut={onDirectCut}
                  />
                </div>
              )}
            </div>
          ) : (
            <EpochAnatomy
              embedded
              mode={mode}
              hasReference={hasReference}
              hasAtmoNet={hasAtmoNet}
              activeEpoch={activeEpoch}
              compareEpoch={compareEpoch}
              activeDetail={activeDetail}
              compareDetail={compareDetail}
              loading={detailLoading}
              activeTab={effectiveCtTab}
              onTabChange={onCtTabChange}
              onlySignificant={onlySignificant}
              onOnlySignificantChange={setOnlySignificant}
              focusSat={focusSat}
              onClearFocusSat={() => setFocusSat(null)}
              onSelectSat={(sat) => {
                onSelectedSatsChange([sat]);
                onSelectedTargetsChange?.([{ sat }]);
              }}
              onDirectCut={onDirectCut}
            />
          )}
        </div>

        {/* Optional 60fps Resizable Spatial Companion Pane (Skyplot + E-N Plane + Attached U Series) */}
        {skyplotOpen && (
          <aside
            className={`lab-spatial-pane ${resizingSpatial ? 'resizing' : ''}`}
            style={{ width: spatialWidth }}
            aria-label="空间伴随视图"
          >
            <div
              className="lab-spatial-resizer"
              title="左右拖拽调整空间图宽度（双击恢复自动尺寸）"
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.preventDefault();
                resizeOriginRef.current = { startX: e.clientX, startW: spatialWidth };
                setResizingSpatial(true);
              }}
              onDoubleClick={() => setCustomSpatialWidth(null)}
            />
            <div className="lab-spatial-head">
              <div className="lab-spatial-head-left">
                <div className="lab-sub-pills" role="group" aria-label="空间图布局">
                  {(
                    [
                      ['both', '双图'],
                      ['sky', '天空'],
                      ['traj', '轨迹'],
                    ] as [SpatialLayoutMode, string][]
                  ).map(([id, lb]) => (
                    <button
                      key={id}
                      type="button"
                      className={`lab-mini-pill ${spatialLayout === id ? 'active' : ''}`}
                      onClick={() => {
                        setSpatialLayout(id);
                        setCustomSpatialWidth(null);
                      }}
                    >
                      {lb}
                    </button>
                  ))}
                </div>
                {spatialLayout === 'both' && (
                  <Tooltip
                    title={
                      effectiveSpatialDir === 'row'
                        ? '当前为左右并排（适配常规屏幕高度），点击切换为上下双图'
                        : '当前为上下双图（适配高屏/Zone 专注模式），点击切换为左右并排'
                    }
                  >
                    <button
                      type="button"
                      className="lab-mini-pill"
                      onClick={() => {
                        setSpatialDirPref(effectiveSpatialDir === 'row' ? 'col' : 'row');
                        setCustomSpatialWidth(null);
                      }}
                    >
                      {effectiveSpatialDir === 'row' ? '左右' : '上下'}
                    </button>
                  </Tooltip>
                )}
              </div>
              <Tooltip title="关闭空间伴随图 (快捷键 G)">
                <button
                  type="button"
                  className="lab-skyplot-close"
                  onClick={() => onSkyplotOpenChange(false)}
                  aria-label="关闭空间图"
                >
                  <CloseOutlined />
                </button>
              </Tooltip>
            </div>
            <div className={`lab-spatial-body mode-${spatialLayout} dir-${effectiveSpatialDir}`}>
              {(spatialLayout === 'both' || spatialLayout === 'sky') && (
                <div className="lab-spatial-slot sky">
                  <SatelliteSkyplot
                    embedded
                    activeData={activeData}
                    compareData={compareData}
                    lens={lens}
                    resChannel={resChannel}
                    diffMode={diffMode}
                    playheadIdx={playheadIdx}
                    selectedSats={selectedSats}
                    onSelectedSatsChange={(sats) => {
                      onSelectedSatsChange(sats);
                      onSelectedTargetsChange?.(sats.map((sat) => ({ sat })));
                    }}
                    onInspectSat={(sat) => {
                      setFocusSat(sat);
                      onCtTabChange('obs');
                      onWorkbenchModeChange('ct');
                    }}
                  />
                </div>
              )}
              {(spatialLayout === 'both' || spatialLayout === 'traj') && (
                <div className="lab-spatial-slot traj">
                  <TrajectoryEnuPanel
                    activeData={activeData}
                    compareData={compareData}
                    playheadIdx={playheadIdx}
                    onPlayheadChange={onPlayheadChange}
                  />
                </div>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
