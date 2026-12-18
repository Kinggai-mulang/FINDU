/**
 * Surgical Lab (实验台) — Post-processing atomic intervention & counterfactual workbench.
 *
 * Philosophy: "Looking minimal, feeling effortless, hiding immense power right beneath the surface."
 *  - Instant debounced recompute (never freezes UI; live progress pill + instant cancel)
 *  - Direct manipulation + NLE keyboard shortcuts (Space, ←/→, F, I/O, 1-4, V, X/D/B/R/C/A, M, S, Ctrl+Z/Y)
 *  - Multi-branch comparison + anchor snapshots + standard printable Medical Chart (病历单)
 *  - Dual entry: direct `.opt` open/drop OR seamless launch from PostProcess / Analysis
 *  - Built-in interactive RTK & PPP-RTK demo cases for browser preview or instant exploration
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  App,
  Button,
  Checkbox,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Popover,
  Select,
  Space,
  Switch,
  Tag,
  Tooltip,
} from 'antd';
import {
  AimOutlined,
  CloseOutlined,
  CompressOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownloadOutlined,
  ExpandOutlined,
  ExperimentOutlined,
  FolderOpenOutlined,
  ForkOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  PrinterOutlined,
  PushpinOutlined,
  QuestionCircleOutlined,
  RedoOutlined,
  SettingOutlined,
  StopOutlined,
  SwapOutlined,
  TableOutlined,
  ThunderboltOutlined,
  UndoOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { invoke } from '@tauri-apps/api/core';
import {
  TRUTH_FORMAT_LABELS,
  type LabAnchor,
  type LabBranchData,
  type LabBranchOverview,
  type LabCase,
  type LabCommonComparison,
  type LabFocusWindow,
  type LabLaunchIntent,
  type LabPatchRule,
  type OptDocument,
  type TruthSourceConfig,
  type TruthTrajectorySummary,
} from '../../contracts';
import { labClient } from '../services/lab-client';
import { exportText, isDesktop, pickPath } from '../services/files';
import { useFileDrop } from '../services/file-drop';
import { isOptPath } from '../services/input-schema';
import { availableActions, actionByKey, isPppFamily, LEGACY_REMOVED_ACTIONS, P_FADE_PRESETS } from '../lab/registry';
import {
  buildTowRule,
  computeLocalScopedEndTow,
  estimateEpochDtSec,
  extractRuleScale,
  newRuleId,
  parsePatchText,
  replaceRuleScale,
  ruleShortCaption,
  serializePatchRules,
} from '../lab/patch';
import {
  buildMedicalReportHtml,
  buildMedicalReportMarkdown,
  computeCommonComparison,
  findAlignedEpoch,
  findNextAnomalyEpoch,
  orderBranchesAsTree,
  selectSafeAnchor,
  sortAndNumberAnchors,
  type CausalHeadline,
  type CausalStep,
} from '../lab/causal';
import { createDemoCase, simulateDemoBranch, type DemoEvaluatedBranch, type DemoScenarioId } from '../lab/demo';
import SurgicalTimeline, { RuleScalePicker, type TimelineMetric } from '../components/lab/SurgicalTimeline';
import MacroMinimap, { type SolvedSliceOverlay } from '../components/lab/MacroMinimap';
import CausalStrip from '../components/lab/CausalStrip';
import SatelliteWorkbench, { getWorkbenchSlots, type WorkbenchMode } from '../components/lab/SatelliteWorkbench';
import type { MatrixLens, QuickCutTarget } from '../components/lab/SatelliteMatrix';
import type { AnatomyTab } from '../components/lab/EpochAnatomy';
import { LabBranchCompareModal, LabSweepModal, LabUlogModal } from '../components/lab/LabToolsModals';
import ReferenceTruthModal from '../components/ReferenceTruthModal';
import '../lab.css';

interface SurgicalLabProps {
  launchIntent?: LabLaunchIntent | null;
  onConsumeIntent?: () => void;
  zoneMode?: boolean;
  onToggleZoneMode?: () => void;
}

const PHASE_LABELS: Record<string, string> = {
  idle: '就绪',
  preparing: '准备输入',
  solving: 'IPSPOS 解算',
  indexing: '索引探针',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
};

const MAX_CACHED_WINDOWS = 12;

const SNAP_EVERY_PRESETS = [
  { sec: 60, label: '60s', hint: '< 25 分钟' },
  { sec: 300, label: '300s', hint: '~2 小时' },
  { sec: 600, label: '600s', hint: '~4 小时' },
  { sec: 1800, label: '1800s', hint: '~12 小时' },
  { sec: 3600, label: '3600s', hint: '~24 小时' },
] as const;

type QNoiseGroup = 'pos' | 'zwd' | 'ion';

const Q_GROUPS_RTK: { key: QNoiseGroup; label: string; hint: string }[] = [
  { key: 'pos', label: 'pos 位置', hint: '位置/速度状态过程噪声方差（BetaV635 RTK 仅支持 pos）' },
];

const Q_GROUPS_PPP: { key: QNoiseGroup; label: string; hint: string }[] = [
  { key: 'pos', label: 'pos 位置', hint: '位置/速度状态过程噪声方差' },
  { key: 'zwd', label: 'zwd 湿延迟', hint: '对流层湿延迟过程噪声方差' },
  { key: 'ion', label: 'ion 电离层', hint: '电离层状态过程噪声方差' },
];

const Q_SCALE_PRESETS = [0.25, 0.5, 2, 4, 10, 25, 100] as const;

function putWindowCache(
  prev: Record<string, LabBranchData>,
  key: string,
  val: LabBranchData,
): Record<string, LabBranchData> {
  const next: Record<string, LabBranchData> = { ...prev };
  delete next[key];
  next[key] = val;
  const keys = Object.keys(next);
  if (keys.length > MAX_CACHED_WINDOWS) {
    for (const oldKey of keys.slice(0, keys.length - MAX_CACHED_WINDOWS)) {
      if (!oldKey.startsWith('demo-')) delete next[oldKey];
    }
  }
  return next;
}

function isEditableElement(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
}

export default function SurgicalLab({
  launchIntent,
  onConsumeIntent,
  zoneMode = false,
  onToggleZoneMode,
}: SurgicalLabProps) {
  const { message } = App.useApp();
  const desktop = isDesktop();

  // Engine capability & case list
  const [engineSupported, setEngineSupported] = useState(false);
  const [engineVersion, setEngineVersion] = useState('');
  const [engineReason, setEngineReason] = useState<string | null>(null);
  const [cases, setCases] = useState<LabCase[]>([]);
  const [activeCaseId, setActiveCaseId] = useState<string>('');

  // In-memory demo scenarios cache (supports instant counterfactual response without IPSPOS.exe!)
  const demoStoreRef = useRef<Record<string, Record<string, DemoEvaluatedBranch>>>({});

  // Macro overview cache for long full-run datasets (<= 1,500 buckets; key = `${caseId}::${branchId}::${runSeq}`)
  const [overviewCache, setOverviewCache] = useState<Record<string, LabBranchOverview>>({});
  // Exact GPST common-window comparison cache (key = `${caseId}::${aId}:${aSeq}::${bId}:${bSeq}`)
  const [comparisonCache, setComparisonCache] = useState<Record<string, LabCommonComparison>>({});
  const [windowStartIdx, setWindowStartIdx] = useState(0);
  const [windowSize, setWindowSize] = useState(300);
  const [windowLoading, setWindowLoading] = useState(false);

  // Bounded LRU cache of windowed 1 Hz branch slices (<= 600 epochs each, < 1.5 MB IPC)
  const [branchDataCache, setBranchDataCache] = useState<Record<string, LabBranchData>>({});
  const lastActiveWindowRef = useRef<{ caseId: string; baseKey: string; data: LabBranchData } | null>(null);

  // Single-epoch 8-block CT detail cache
  const [epochDetail, setEpochDetail] = useState<{
    active: Record<string, unknown> | null;
    compare: Record<string, unknown> | null;
    loading: boolean;
  }>({ active: null, compare: null, loading: false });

  // Interactive workbench states
  const [railOpen, setRailOpen] = useState(true);
  const preZoneRailRef = useRef(true);
  const prevZoneRef = useRef(false);
  const [skyplotOpen, setSkyplotOpen] = useState(false);
  const [autoRecompute, setAutoRecompute] = useState(true);
  const [runScope, setRunScope] = useState<'local' | 'full'>('local');
  const [playheadIdx, setPlayheadIdx] = useState(0);
  const [selectionRange, setSelectionRange] = useState<[number, number] | null>(null);
  const [selectedSats, setSelectedSats] = useState<string[]>([]);
  const [selectedTargets, setSelectedTargets] = useState<QuickCutTarget[]>([]);
  const [dismissCutSeq, setDismissCutSeq] = useState(0);
  const [selectedRuleId, setSelectedRuleId] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [timelineMetric, setTimelineMetric] = useState<TimelineMetric>('position');
  const [workbenchMode, setWorkbenchMode] = useState<WorkbenchMode>('matrix');
  const [matrixLens, setMatrixLens] = useState<MatrixLens>('overview');
  const [ctTab, setCtTab] = useState<AnatomyTab>('obs');
  const [diffMode, setDiffMode] = useState(false);
  const [arParOpen, setArParOpen] = useState(false);
  const [focusSat, setFocusSat] = useState<string | null>(null);
  const [onlySignificant, setOnlySignificant] = useState(false);

  // Modals & branch rename / ref-coord / tools state
  const [showScript, setShowScript] = useState(false);
  const [demoMenuOpen, setDemoMenuOpen] = useState(false);
  const [qMenuOpen, setQMenuOpen] = useState(false);
  const [qGroup, setQGroup] = useState<QNoiseGroup>('pos');
  const [qScale, setQScale] = useState<number>(10);
  const [qScope, setQScope] = useState<'range' | 'onward' | 'all'>('range');
  const [scriptDraft, setScriptDraft] = useState('');
  const [scriptErrors, setScriptErrors] = useState<string[]>([]);
  const [reportOpen, setReportOpen] = useState(false);
  const [sweepOpen, setSweepOpen] = useState(false);
  const [compareModalOpen, setCompareModalOpen] = useState(false);
  const [ulogOpen, setUlogOpen] = useState(false);
  const [refModalOpen, setRefModalOpen] = useState(false);
  const [truthModalOpen, setTruthModalOpen] = useState(false);
  const [refDraft, setRefDraft] = useState('');
  const [renamingBranchId, setRenamingBranchId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupPurpose, setSetupPurpose] = useState<'create' | 'rebuild'>('create');
  const [pendingOpt, setPendingOpt] = useState<{
    document: OptDocument;
    referenceXyz?: [number, number, number] | null;
    referenceTruth?: TruthSourceConfig | null;
    focusWindow?: LabFocusWindow | null;
  } | null>(null);
  const [winMode, setWinMode] = useState<'window' | 'full'>('window');
  const [winMaxEpochs, setWinMaxEpochs] = useState<number>(360);
  const [winSnapEvery, setWinSnapEvery] = useState<number>(600);
  const [winStartTow, setWinStartTow] = useState<number | null>(null);
  const [winEndTow, setWinEndTow] = useState<number | null>(null);
  const [winWeek, setWinWeek] = useState<number | null>(null);

  // Undo / Redo stacks per active branch
  const [undoStack, setUndoStack] = useState<LabPatchRule[][]>([]);
  const [redoStack, setRedoStack] = useState<LabPatchRule[][]>([]);
  const debounceTimerRef = useRef<number | null>(null);
  const hydratedDetailKeyRef = useRef<string | null>(null);
  const warmedKeyRef = useRef<string | null>(null);

  const activeCase = useMemo(() => cases.find((c) => c.id === activeCaseId) ?? cases[0], [cases, activeCaseId]);
  const isDemoCase = Boolean(activeCase?.id.startsWith('demo-'));

  const activeBranch = useMemo(
    () => activeCase?.branches.find((b) => b.id === activeCase.activeBranchId) ?? activeCase?.branches[0],
    [activeCase],
  );
  const compareBranch = useMemo(() => {
    if (!activeCase) return undefined;
    const cmp = activeCase.branches.find((b) => b.id === activeCase.compareBranchId);
    if (cmp && cmp.id !== activeBranch?.id) return cmp;
    const base = activeCase.branches.find((b) => b.isBaseline);
    return base && base.id !== activeBranch?.id ? base : undefined;
  }, [activeCase, activeBranch]);

  const baselineBranch = useMemo(
    () => activeCase?.branches.find((b) => b.isBaseline) ?? activeBranch,
    [activeCase, activeBranch],
  );
  const activeBaseKey =
    activeCase && activeBranch ? `${activeCase.id}::${activeBranch.id}::${activeBranch.runSeq}` : '';
  const compareBaseKey =
    activeCase && compareBranch ? `${activeCase.id}::${compareBranch.id}::${compareBranch.runSeq}` : '';
  const baselineBaseKey =
    activeCase && baselineBranch ? `${activeCase.id}::${baselineBranch.id}::${baselineBranch.runSeq}` : '';

  const activeOverview = activeBaseKey ? (overviewCache[activeBaseKey] ?? null) : null;
  const baselineOverview = baselineBaseKey ? (overviewCache[baselineBaseKey] ?? null) : null;

  // When activeBranch is a partial A→B trial slice, keep the MacroMinimap anchored to the FULL Baseline
  // timeline so all 24+ anchor segments remain visible and clickable while highlighting the solved slice.
  const minimapSolvedSlice = useMemo<SolvedSliceOverlay | null>(() => {
    if (
      !activeBranch ||
      activeBranch.isBaseline ||
      !baselineOverview ||
      !activeOverview ||
      activeOverview.totalEpochs >= baselineOverview.totalEpochs - 2
    ) {
      return null;
    }
    let startIdx = 0;
    const firstAct = activeOverview.points[0];
    const bPts = baselineOverview.points;
    if (firstAct && bPts.length > 0) {
      const hit = bPts.find((p) => {
        if (firstAct.week > 0 && p.week > 0 && p.week !== firstAct.week) return p.week > firstAct.week;
        return p.tow >= firstAct.tow - 0.5;
      });
      if (hit) {
        startIdx = hit.startIdx;
      } else {
        const firstB = bPts[0];
        const lastB = bPts[bPts.length - 1];
        const span = (lastB.week - firstB.week) * 604800 + (lastB.tow - firstB.tow);
        if (span > 0) {
          const dt = (firstAct.week - firstB.week) * 604800 + (firstAct.tow - firstB.tow);
          startIdx = Math.max(
            0,
            Math.min(baselineOverview.totalEpochs - 1, Math.round((dt / span) * baselineOverview.totalEpochs)),
          );
        }
      }
    }
    const endIdx = Math.min(baselineOverview.totalEpochs, startIdx + activeOverview.totalEpochs);
    return { startIdx, endIdx, overview: activeOverview };
  }, [activeBranch, baselineOverview, activeOverview]);

  const minimapOverview = minimapSolvedSlice ? baselineOverview : (activeOverview ?? baselineOverview);
  const activeDataKey = activeBaseKey
    ? isDemoCase
      ? activeBaseKey
      : `${activeBaseKey}::w${windowStartIdx}:${windowSize}`
    : '';
  const exactActiveData = activeDataKey ? (branchDataCache[activeDataKey] ?? null) : null;
  if (exactActiveData && activeCase && activeBaseKey) {
    lastActiveWindowRef.current = { caseId: activeCase.id, baseKey: activeBaseKey, data: exactActiveData };
  }
  // Keep previous window of the SAME case visible while sliding the minimap OR while a new surgical branch
  // is running, so the stage never blanks out to an empty black box during 0.5s recomputes!
  const activeData =
    exactActiveData ??
    (lastActiveWindowRef.current && activeCase && lastActiveWindowRef.current.caseId === activeCase.id
      ? lastActiveWindowRef.current.data
      : null);

  const alignAnchorEp = activeData?.epochs[0];
  const compareDataKey = compareBaseKey
    ? isDemoCase
      ? compareBaseKey
      : alignAnchorEp
        ? `${compareBaseKey}::t${alignAnchorEp.week}:${alignAnchorEp.tow.toFixed(1)}:${windowSize}`
        : ''
    : '';
  const compareData = compareDataKey ? (branchDataCache[compareDataKey] ?? null) : null;

  const epochs = useMemo(() => activeData?.epochs ?? [], [activeData]);
  const clampedPlayhead = epochs.length > 0 ? Math.max(0, Math.min(epochs.length - 1, playheadIdx)) : 0;
  const activeEpoch = epochs[clampedPlayhead];
  const compareEpoch = useMemo(() => findAlignedEpoch(activeEpoch, compareData?.epochs), [activeEpoch, compareData]);

  // Auto-collapse left rail when entering Zone focus mode and restore it cleanly upon exit
  useEffect(() => {
    if (zoneMode !== prevZoneRef.current) {
      if (zoneMode) {
        preZoneRailRef.current = railOpen;
        setRailOpen(false);
      } else {
        setRailOpen(preZoneRailRef.current);
      }
      prevZoneRef.current = zoneMode;
    }
  }, [zoneMode, railOpen]);

  // Helper to update a case inside `cases` state cleanly
  const upsertCase = useCallback((updated: LabCase) => {
    setCases((prev) => {
      const exists = prev.some((c) => c.id === updated.id);
      return exists ? prev.map((c) => (c.id === updated.id ? updated : c)) : [updated, ...prev];
    });
  }, []);

  // Load built-in interactive Demo scenario
  const loadDemoScenario = useCallback(
    (scenario: DemoScenarioId) => {
      const { labCase, branchDataMap } = createDemoCase(scenario);
      demoStoreRef.current[labCase.id] = branchDataMap;
      upsertCase(labCase);
      setActiveCaseId(labCase.id);
      setWindowStartIdx(0);
      setBranchDataCache((prev) => {
        const next = { ...prev };
        for (const b of labCase.branches) {
          const ev = branchDataMap[b.id];
          if (ev) next[`${labCase.id}::${b.id}::${b.runSeq}`] = ev.data;
        }
        return next;
      });
      setPlayheadIdx(scenario === 'demo-ppprtk-iono' ? 16 : 20);
      setSelectionRange(null);
      setSelectedSats([]);
      setUndoStack([]);
      setRedoStack([]);
      setMatrixLens(scenario === 'demo-ppprtk-iono' ? 'atmo' : 'residual');
    },
    [upsertCase],
  );

  // Initial load from Rust backend (fallback to built-in RTK demo when empty!)
  useEffect(() => {
    let cancelled = false;
    void labClient
      .status()
      .then((res) => {
        if (cancelled) return;
        setEngineSupported(res.engineSupported);
        setEngineVersion(res.engineVersion);
        setEngineReason(res.engineReason ?? null);
        if (res.cases.length > 0) {
          setCases(res.cases);
          setActiveCaseId(res.cases[0].id);
        } else {
          loadDemoScenario('demo-rtk-multipath');
        }
      })
      .catch(() => {
        if (!cancelled) loadDemoScenario('demo-rtk-multipath');
      });
    return () => {
      cancelled = true;
    };
  }, [loadDemoScenario]);

  // Handle cross-page launch intent (from PostProcess or Analysis!)
  useEffect(() => {
    if (!launchIntent) return;
    onConsumeIntent?.();
    void (async () => {
      let doc = launchIntent.optDocument;
      if (!doc && launchIntent.optPath && desktop) {
        try {
          const loaded = await invoke<OptDocument[]>('import_opts', { paths: [launchIntent.optPath] });
          doc = loaded[0];
        } catch (e) {
          message.warning(`无法自动加载关联 .opt：${String(e)}，请手动选择配置文件`);
        }
      }
      if (!doc) {
        if (desktop) {
          const picked = await pickPath(false, '选择与该结果对应的 .opt 配置文件');
          if (!picked) return;
          try {
            const loaded = await invoke<OptDocument[]>('import_opts', { paths: [picked] });
            doc = loaded[0];
          } catch (e) {
            message.error(String(e));
            return;
          }
        } else {
          return;
        }
      }
      const before = launchIntent.windowBeforeSec ?? 90;
      const after = launchIntent.windowAfterSec ?? 180;
      const fw: LabFocusWindow | null =
        launchIntent.focusTow !== undefined
          ? {
              startWeek: launchIntent.focusWeek ?? null,
              startTow: Math.max(0, launchIntent.focusTow - before),
              endTow: launchIntent.focusTow + after,
              maxEpochs: null,
            }
          : null;
      setPendingOpt({
        document: doc,
        referenceXyz: launchIntent.referenceXyz ?? null,
        referenceTruth: launchIntent.referenceTruth ?? null,
        focusWindow: fw,
      });
      setWinMode('window');
      setWinStartTow(fw?.startTow ?? null);
      setWinEndTow(fw?.endTow ?? null);
      setWinWeek(fw?.startWeek ?? null);
      setWinMaxEpochs(360);
      setSetupOpen(true);
    })();
  }, [launchIntent, onConsumeIntent, desktop, message]);

  // Coalesced single-IPC hydration: pulls overview + activeWindow + compareWindow + comparison + epochDetail
  // atomically from hot in-memory Rust indexes so completed runs paint in ONE React commit without waterfall lag.
  const hydrateBranchBundle = useCallback(
    async (
      targetCase: LabCase,
      branchId: string,
      opts?: { startIdx?: number; playheadWeek?: number | null; playheadTow?: number | null },
    ) => {
      if (targetCase.id.startsWith('demo-')) return;
      const targetBr = targetCase.branches.find((b) => b.id === branchId);
      if (!targetBr || targetBr.status !== 'ready') return;
      const cmpBr =
        targetCase.branches.find((b) => b.id === targetCase.compareBranchId) ??
        targetCase.branches.find((b) => b.isBaseline) ??
        null;
      const cmpId = cmpBr && cmpBr.id !== branchId && cmpBr.status === 'ready' ? cmpBr.id : null;
      try {
        const bundle = await labClient.branchBundle({
          caseId: targetCase.id,
          activeBranchId: branchId,
          compareBranchId: cmpId,
          startIdx: opts?.startIdx ?? windowStartIdx,
          count: windowSize,
          playheadWeek: opts?.playheadWeek ?? null,
          playheadTow: opts?.playheadTow ?? null,
        });
        const ovKey = `${targetCase.id}::${branchId}::${targetBr.runSeq}`;
        const actWinKey = `${targetCase.id}::${branchId}::${targetBr.runSeq}::w${bundle.resolvedStartIdx}:${windowSize}`;
        const firstEp = bundle.activeWindow.epochs[0];
        const cmpWinKey =
          cmpBr && bundle.compareWindow && firstEp
            ? `${targetCase.id}::${cmpBr.id}::${cmpBr.runSeq}::t${firstEp.week}:${firstEp.tow.toFixed(1)}:${windowSize}`
            : null;
        const cmpKey =
          cmpBr && bundle.comparison
            ? `${targetCase.id}::${branchId}:${targetBr.runSeq}::${cmpBr.id}:${cmpBr.runSeq}`
            : null;
        if (bundle.epochDetail) {
          hydratedDetailKeyRef.current = `${targetCase.id}::${branchId}:${targetBr.runSeq}::${cmpId ?? ''}:${cmpBr?.runSeq ?? 0}::${bundle.epochDetail.epochIdx}`;
        }
        setOverviewCache((prev) => ({ ...prev, [ovKey]: bundle.overview }));
        setBranchDataCache((prev) => {
          let next = putWindowCache(prev, actWinKey, bundle.activeWindow);
          if (cmpWinKey && bundle.compareWindow) {
            next = putWindowCache(next, cmpWinKey, bundle.compareWindow);
          }
          return next;
        });
        if (cmpKey && bundle.comparison) {
          setComparisonCache((prev) => ({ ...prev, [cmpKey]: bundle.comparison! }));
        }
        if (bundle.epochDetail) {
          setEpochDetail({
            active: bundle.epochDetail.active,
            compare: bundle.epochDetail.compare,
            loading: false,
          });
        }
        setWindowStartIdx(bundle.resolvedStartIdx);
        setPlayheadIdx(bundle.resolvedPlayheadIdx);
        setWindowLoading(false);
      } catch {
        // Fallback effects remain active if bundle call fails.
      }
    },
    [windowStartIdx, windowSize],
  );

  // Background pre-warm: as soon as a real desktop case with valid anchors is opened or finishes baseline,
  // silently spin up `--lab-worker` and pre-fill the likely anchor tape in RAM so the user's VERY FIRST cut hits warm!
  const warmCaseId = activeCase?.id ?? null;
  const warmBaselineReady = Boolean(activeCase?.branches.find((b) => b.isBaseline)?.status === 'ready');
  const warmAnchorsStale = Boolean(activeCase?.anchorsStale);
  const warmCandidateAnchorId = activeBranch?.anchorId ?? activeCase?.anchors[0]?.id ?? null;
  useEffect(() => {
    if (!desktop || !warmCaseId || isDemoCase || !warmBaselineReady || warmAnchorsStale) return;
    const key = `${warmCaseId}::${warmCandidateAnchorId ?? 'NONE'}`;
    if (warmedKeyRef.current === key) return;
    warmedKeyRef.current = key;
    void labClient
      .warmWorker({
        caseId: warmCaseId,
        anchorId: warmCandidateAnchorId,
        maxEpochs: Math.min(windowSize, 180),
      })
      .catch(() => {});
  }, [desktop, warmCaseId, isDemoCase, warmBaselineReady, warmAnchorsStale, warmCandidateAnchorId, windowSize]);

  // Adaptive polling while running: 50ms initial cadence so persistent --lab-worker runs (~40-140ms)
  // paint immediately, ramping to 240ms for long baseline / cold CLI runs.
  const hasRunningBranch = Boolean(activeCase?.branches.some((b) => b.status === 'running'));
  const runningCaseId = activeCase?.id ?? null;
  useEffect(() => {
    if (!runningCaseId || isDemoCase || !hasRunningBranch) return;
    let cancelled = false;
    let ticks = 0;
    let timer = 0;
    const step = () => {
      void labClient
        .pollCase(runningCaseId)
        .then(async (fresh) => {
          if (cancelled) return;
          const actBr = fresh.branches.find((b) => b.id === fresh.activeBranchId);
          if (actBr && actBr.status === 'ready') {
            await hydrateBranchBundle(fresh, actBr.id);
          }
          if (!cancelled) upsertCase(fresh);
        })
        .catch(() => {})
        .finally(() => {
          if (cancelled) return;
          ticks += 1;
          timer = window.setTimeout(step, ticks < 12 ? 50 : 240);
        });
    };
    timer = window.setTimeout(step, 45);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [runningCaseId, isDemoCase, hasRunningBranch, upsertCase, hydrateBranchBundle]);

  // Fetch lightweight macro overview (< 200 KB) whenever active branch OR baseline reaches `ready`
  useEffect(() => {
    if (!activeCase || isDemoCase) return;
    const targets: { id: string; runSeq: number }[] = [];
    if (activeBranch && activeBranch.status === 'ready') {
      targets.push({ id: activeBranch.id, runSeq: activeBranch.runSeq });
    }
    if (baselineBranch && baselineBranch.status === 'ready' && baselineBranch.id !== activeBranch?.id) {
      targets.push({ id: baselineBranch.id, runSeq: baselineBranch.runSeq });
    }
    const missing = targets.filter((t) => !overviewCache[`${activeCase.id}::${t.id}::${t.runSeq}`]);
    if (!missing.length) return;
    let cancelled = false;
    for (const t of missing) {
      const key = `${activeCase.id}::${t.id}::${t.runSeq}`;
      void labClient
        .branchOverview(activeCase.id, t.id)
        .then((ov) => {
          if (!cancelled) {
            setOverviewCache((prev) => ({ ...prev, [key]: ov }));
          }
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [activeCase, isDemoCase, activeBranch, baselineBranch, overviewCache]);

  // Keep windowStartIdx clamped if switching to a branch with fewer epochs (e.g. anchor-resumed branch)
  useEffect(() => {
    if (!activeOverview) return;
    const maxStart = Math.max(0, activeOverview.totalEpochs - windowSize);
    if (windowStartIdx > maxStart) {
      setWindowStartIdx(maxStart);
    }
  }, [activeOverview, windowSize, windowStartIdx]);

  // Fetch bounded 1 Hz surgical window (<= 600 epochs, < 1.5 MB IPC) for active branch with light drag debounce
  useEffect(() => {
    if (!activeCase || isDemoCase || !activeBranch || activeBranch.status !== 'ready') return;
    const cacheKey = `${activeCase.id}::${activeBranch.id}::${activeBranch.runSeq}::w${windowStartIdx}:${windowSize}`;
    if (branchDataCache[cacheKey]) {
      setWindowLoading(false);
      return;
    }
    let cancelled = false;
    setWindowLoading(true);
    const delay = lastActiveWindowRef.current?.baseKey === activeBaseKey ? 65 : 0;
    const timer = window.setTimeout(() => {
      void labClient
        .branchWindow({
          caseId: activeCase.id,
          branchId: activeBranch.id,
          startIdx: windowStartIdx,
          count: windowSize,
        })
        .then((data) => {
          if (!cancelled) {
            setBranchDataCache((prev) => putWindowCache(prev, cacheKey, data));
            setWindowLoading(false);
          }
        })
        .catch(() => {
          if (!cancelled) setWindowLoading(false);
        });
    }, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeCase, isDemoCase, activeBranch, activeBaseKey, windowStartIdx, windowSize, branchDataCache]);

  // Fetch GPST-aligned surgical window for compare branch so A/B comparison stays aligned even across anchors
  useEffect(() => {
    if (!activeCase || isDemoCase || !compareBranch || compareBranch.status !== 'ready' || !alignAnchorEp) return;
    const cacheKey = `${activeCase.id}::${compareBranch.id}::${compareBranch.runSeq}::t${alignAnchorEp.week}:${alignAnchorEp.tow.toFixed(1)}:${windowSize}`;
    if (branchDataCache[cacheKey]) return;
    let cancelled = false;
    void labClient
      .branchWindow({
        caseId: activeCase.id,
        branchId: compareBranch.id,
        alignWeek: alignAnchorEp.week,
        alignTow: alignAnchorEp.tow,
        count: windowSize,
      })
      .then((data) => {
        if (!cancelled) {
          setBranchDataCache((prev) => putWindowCache(prev, cacheKey, data));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeCase, isDemoCase, compareBranch, alignAnchorEp, windowSize, branchDataCache]);

  // Fetch exact GPST common-window comparisons for active A/B pair and left-rail branch cards (< 1 ms in Rust!)
  useEffect(() => {
    if (!activeCase || isDemoCase) return;
    const pairs: { a: (typeof activeCase.branches)[number]; b: (typeof activeCase.branches)[number] }[] = [];
    if (activeBranch && compareBranch && activeBranch.status === 'ready' && compareBranch.status === 'ready') {
      pairs.push({ a: activeBranch, b: compareBranch });
    }
    const railRef = compareBranch ?? baselineBranch;
    if (railRef && railRef.status === 'ready') {
      for (const br of activeCase.branches) {
        if (br.id !== railRef.id && br.status === 'ready') {
          if (!pairs.some((p) => p.a.id === br.id && p.b.id === railRef.id)) {
            pairs.push({ a: br, b: railRef });
          }
        }
      }
    }
    const missing = pairs.filter(
      ({ a, b }) => !comparisonCache[`${activeCase.id}::${a.id}:${a.runSeq}::${b.id}:${b.runSeq}`],
    );
    if (!missing.length) return;
    let cancelled = false;
    for (const { a, b } of missing) {
      const key = `${activeCase.id}::${a.id}:${a.runSeq}::${b.id}:${b.runSeq}`;
      void labClient
        .branchCompare({ caseId: activeCase.id, activeBranchId: a.id, compareBranchId: b.id })
        .then((cmp) => {
          if (!cancelled) {
            setComparisonCache((prev) => ({ ...prev, [key]: cmp }));
          }
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [activeCase, isDemoCase, activeBranch, compareBranch, baselineBranch, comparisonCache]);

  const getPairComparison = useCallback(
    (a?: (typeof cases)[number]['branches'][number], b?: (typeof cases)[number]['branches'][number]) => {
      if (!activeCase || !a || !b || a.id === b.id || a.status !== 'ready' || b.status !== 'ready') return null;
      if (isDemoCase) {
        const store = demoStoreRef.current[activeCase.id];
        const aData = store?.[a.id]?.data;
        const bData = store?.[b.id]?.data;
        if (!aData || !bData) return null;
        return computeCommonComparison(aData, bData);
      }
      return comparisonCache[`${activeCase.id}::${a.id}:${a.runSeq}::${b.id}:${b.runSeq}`] ?? null;
    },
    [activeCase, isDemoCase, comparisonCache],
  );

  const activeComparison = useMemo(
    () => getPairComparison(activeBranch, compareBranch),
    [getPairComparison, activeBranch, compareBranch],
  );

  // O(1) fetch single-epoch 8-block CT detail when playhead moves!
  useEffect(() => {
    if (!activeCase || !activeBranch || !activeEpoch) {
      setEpochDetail({ active: null, compare: null, loading: false });
      return;
    }
    if (!isDemoCase && activeBranch.status !== 'ready') {
      // Keep last displayed CT intact while a branch is solving instead of throwing errors or blanking.
      return;
    }
    if (isDemoCase) {
      const store = demoStoreRef.current[activeCase.id];
      const actDetail = store?.[activeBranch.id]?.details[clampedPlayhead] ?? null;
      let cmpDetail: Record<string, unknown> | null = null;
      if (compareBranch && store?.[compareBranch.id]) {
        const cmpIdx = store[compareBranch.id].data.epochs.findIndex(
          (e) => e.week === activeEpoch.week && Math.abs(e.tow - activeEpoch.tow) <= 0.06,
        );
        if (cmpIdx >= 0) cmpDetail = store[compareBranch.id].details[cmpIdx] ?? null;
      }
      setEpochDetail({ active: actDetail, compare: cmpDetail, loading: false });
      return;
    }

    const detailKey = `${activeCase.id}::${activeBranch.id}:${activeBranch.runSeq}::${compareBranch && compareBranch.id !== activeBranch.id ? compareBranch.id : ''}:${compareBranch?.runSeq ?? 0}::${activeEpoch.idx}`;
    if (hydratedDetailKeyRef.current === detailKey) {
      return;
    }

    let cancelled = false;
    setEpochDetail((prev) => ({ ...prev, loading: true }));
    void labClient
      .epochDetail({
        caseId: activeCase.id,
        activeBranchId: activeBranch.id,
        compareBranchId: compareBranch?.id ?? null,
        epochIdx: activeEpoch.idx,
        week: activeEpoch.week,
        tow: activeEpoch.tow,
      })
      .then((pair) => {
        if (!cancelled) {
          hydratedDetailKeyRef.current = detailKey;
          setEpochDetail({ active: pair.active, compare: pair.compare, loading: false });
        }
      })
      .catch(() => {
        if (!cancelled) setEpochDetail((prev) => ({ ...prev, loading: false }));
      });
    return () => {
      cancelled = true;
    };
  }, [activeCase, isDemoCase, activeBranch, compareBranch, activeEpoch, clampedPlayhead]);

  // Keep raw script editor synced when switching branches
  useEffect(() => {
    setScriptDraft(activeBranch?.patchText ?? '');
    setScriptErrors([]);
  }, [activeBranch?.id, activeBranch?.patchText]);

  // Playback timer (Space)
  useEffect(() => {
    if (!playing || epochs.length < 2) return;
    const timer = window.setInterval(() => {
      setPlayheadIdx((i) => (i + 1 >= epochs.length ? 0 : i + 1));
    }, 140);
    return () => window.clearInterval(timer);
  }, [playing, epochs.length]);

  // Execute surgery on a branch (either real IPSPOS or instant Demo simulator).
  // Default `scope='local'` runs from Anchor A to next Anchor B (or current view + 60s, capped ~660s) for <1s turnaround;
  // `scope='full'` extends all the way through baseline end.
  const triggerBranchRun = useCallback(
    async (
      targetCase: LabCase,
      branchId: string,
      rules: LabPatchRule[],
      anchorId?: string | null,
      scopeOverride?: 'local' | 'full',
      endTowOverride?: number | null,
    ) => {
      const effectiveScope = scopeOverride ?? runScope;
      const patchText = serializePatchRules(rules);
      if (targetCase.id.startsWith('demo-')) {
        const scenario = targetCase.id as DemoScenarioId;
        const anc = targetCase.anchors.find((a) => a.id === anchorId);
        const startEp = anc ? Math.max(0, anc.ep - 1) : 0;
        const curBranch = targetCase.branches.find((b) => b.id === branchId);
        const nextSeq = (curBranch?.runSeq ?? 0) + 1;
        const evaluated = simulateDemoBranch(scenario, branchId, nextSeq, rules, startEp);
        demoStoreRef.current[targetCase.id] = {
          ...(demoStoreRef.current[targetCase.id] ?? {}),
          [branchId]: evaluated,
        };
        const updated: LabCase = {
          ...targetCase,
          updatedAt: new Date().toISOString(),
          branches: targetCase.branches.map((b) =>
            b.id === branchId
              ? {
                  ...b,
                  anchorId: anchorId ?? null,
                  rules,
                  patchText,
                  runSeq: nextSeq,
                  status: 'ready',
                  phase: 'completed',
                  progress: 100,
                  elapsedSec: 0.08,
                  epochCount: evaluated.data.epochs.length,
                  writtenEpochs: evaluated.data.epochs.length,
                  metrics: evaluated.metrics,
                  windowStartUtc: evaluated.data.epochs[0]?.utc,
                  windowEndUtc: evaluated.data.epochs[evaluated.data.epochs.length - 1]?.utc,
                  windowStartTow: evaluated.data.epochs[0]?.tow,
                  windowEndTow: evaluated.data.epochs[evaluated.data.epochs.length - 1]?.tow,
                  updatedAt: new Date().toISOString(),
                }
              : b,
          ),
        };
        upsertCase(updated);
        setBranchDataCache((prev) => ({
          ...prev,
          [`${targetCase.id}::${branchId}::${nextSeq}`]: evaluated.data,
        }));
        return;
      }

      if (branchId === 'baseline') {
        try {
          const fresh = await labClient.runBaseline(targetCase.id, targetCase.focusWindow ?? null);
          upsertCase(fresh);
        } catch (e) {
          message.error(String(e));
        }
        return;
      }

      try {
        const baseline = targetCase.branches.find((b) => b.isBaseline);
        let scopedEndTow: number | null = endTowOverride ?? null;
        if (scopedEndTow == null && effectiveScope === 'local' && baseline && baseline.epochCount > 120) {
          const ancA = anchorId ? targetCase.anchors.find((a) => a.id === anchorId) : undefined;
          const startTow = ancA?.tow ?? epochs[0]?.tow ?? baseline.windowStartTow ?? 0;
          const startWeek = ancA?.week ?? epochs[0]?.week ?? 0;
          const maxRuleTow = rules
            .filter((r) => r.enabled)
            .reduce((mx, r) => Math.max(mx, r.endTow ?? r.startTow ?? 0), 0);
          const viewLastTow = epochs[epochs.length - 1]?.tow ?? startTow;
          const epochDtSec = estimateEpochDtSec(epochs);
          scopedEndTow = computeLocalScopedEndTow({
            startTow,
            startWeek,
            maxRuleTow,
            viewLastTow,
            baselineEndTow: baseline.windowEndTow,
            anchors: targetCase.anchors,
            epochDtSec,
            windowSize,
          });
        }
        const fresh = await labClient.runBranch({
          caseId: targetCase.id,
          branchId,
          anchorId: anchorId ?? null,
          rules,
          patchText,
          endTow: scopedEndTow,
        });
        const freshBr = fresh.branches.find((b) => b.id === branchId);
        if (freshBr && freshBr.status === 'ready') {
          // Zero-poll fast path + coalesced 1-IPC hydration: commit case & all views together with zero flicker!
          await hydrateBranchBundle(fresh, branchId, {
            playheadWeek: activeEpoch?.week ?? null,
            playheadTow: activeEpoch?.tow ?? null,
          });
        }
        upsertCase(fresh);
      } catch (e) {
        message.error(String(e));
      }
    },
    [runScope, upsertCase, message, epochs, windowSize, hydrateBranchBundle, activeEpoch],
  );

  // Schedule debounced recompute when user edits cuts
  const commitRules = useCallback(
    async (
      nextRules: LabPatchRule[],
      options?: { pushUndo?: boolean; immediate?: boolean; autoForkIfBaseline?: boolean },
    ) => {
      if (!activeCase || !activeBranch) return;
      const pushUndo = options?.pushUndo ?? true;
      if (pushUndo) {
        setUndoStack((s) => [...s.slice(-24), activeBranch.rules]);
        setRedoStack([]);
      }

      let workingCase = activeCase;
      let targetBranchId = activeBranch.id;
      let targetAnchorId = activeBranch.anchorId ?? null;

      // Never mutate Baseline! Auto-fork a surgical branch off the latest ancestor anchor STRICTLY BEFORE
      // the earliest enabled rule in GPST (week, tow) / ep (so `--load-snap` never skips the intervened epoch!).
      if (activeBranch.isBaseline && (options?.autoForkIfBaseline ?? true)) {
        const safeAnchor = selectSafeAnchor({
          anchors: activeCase.anchors,
          branches: activeCase.branches,
          lineageOwnerBranchId: 'baseline',
          rules: nextRules,
          fallbackEpoch: activeEpoch,
        });
        targetAnchorId = safeAnchor.anchorId;
        const autoName = nextRules.length > 0 ? ruleShortCaption(nextRules[0]).slice(0, 28) : undefined;

        if (isDemoCase) {
          const newId = `try-${Math.random().toString(36).slice(2, 6)}`;
          const now = new Date().toISOString();
          workingCase = {
            ...activeCase,
            activeBranchId: newId,
            compareBranchId: 'baseline',
            branches: [
              ...activeCase.branches,
              {
                ...activeBranch,
                id: newId,
                name: autoName || `尝试 #${activeCase.branches.length}`,
                isBaseline: false,
                parentId: 'baseline',
                anchorId: targetAnchorId,
                rules: nextRules,
                patchText: serializePatchRules(nextRules),
                runSeq: 0,
                createdAt: now,
                updatedAt: now,
              },
            ],
          };
          targetBranchId = newId;
        } else {
          try {
            workingCase = await labClient.manageBranch({
              caseId: activeCase.id,
              action: 'fork',
              branchId: 'baseline',
              name: autoName,
              anchorId: targetAnchorId ?? undefined,
              rules: nextRules,
              patchText: serializePatchRules(nextRules),
            });
            targetBranchId = workingCase.activeBranchId;
          } catch (e) {
            message.error(String(e));
            return;
          }
        }
      } else {
        // If an existing trial branch's rules moved earlier than (or onto) its current anchor, step the anchor back!
        if (!activeBranch.isBaseline) {
          const safeAnchor = selectSafeAnchor({
            anchors: activeCase.anchors,
            branches: activeCase.branches,
            lineageOwnerBranchId: activeBranch.parentId ?? 'baseline',
            rules: nextRules,
            fallbackEpoch: activeEpoch,
            currentAnchorId: targetAnchorId,
          });
          if (safeAnchor.changed) {
            targetAnchorId = safeAnchor.anchorId;
            const pickedSeq = sortAndNumberAnchors(activeCase.anchors).find((x) => x.anchor.id === targetAnchorId);
            message.info(
              pickedSeq
                ? `已自动回退起跑锚点至 #${pickedSeq.seq} (${pickedSeq.anchor.tow.toFixed(0)}s) 以覆盖最早规则`
                : '最早规则早于所有可用锚点，已自动改为从窗口首历元起跑',
            );
          }
        }
        const patchText = serializePatchRules(nextRules);
        workingCase = {
          ...activeCase,
          branches: activeCase.branches.map((b) =>
            b.id === targetBranchId ? { ...b, anchorId: targetAnchorId, rules: nextRules, patchText } : b,
          ),
        };
      }

      upsertCase(workingCase);

      if (debounceTimerRef.current) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (autoRecompute || options?.immediate) {
        // Discrete clicks, hotkeys, multiplier picks, and drag-end commits dispatch immediately (0ms)
        // so warm persistent workers paint inside ~80-150ms instead of burning an artificial 280ms wait.
        const delay = isDemoCase ? 30 : 0;
        if (delay === 0) {
          void triggerBranchRun(workingCase, targetBranchId, nextRules, targetAnchorId);
        } else {
          debounceTimerRef.current = window.setTimeout(() => {
            void triggerBranchRun(workingCase, targetBranchId, nextRules, targetAnchorId);
          }, delay);
        }
      }
    },
    [activeCase, activeBranch, activeEpoch, isDemoCase, autoRecompute, upsertCase, triggerBranchRun, message],
  );

  // Add a quick surgical cut from matrix drag (supports exact multi-freq targets!), CT row button, or hotkey!
  const applyQuickCut = useCallback(
    (params: {
      actionKey: string;
      targets: string[];
      targetItems?: QuickCutTarget[];
      freq?: number;
      obsPart?: 'P' | 'L';
      scale?: number;
      startIdx?: number;
      endIdx?: number;
      rawValue?: string;
      note?: string;
    }) => {
      if (!activeCase || !activeBranch || !epochs.length) return;
      const def = actionByKey(params.actionKey);
      const sIdx = Math.max(
        0,
        Math.min(
          epochs.length - 1,
          params.startIdx ?? (selectionRange ? Math.min(...selectionRange) : clampedPlayhead),
        ),
      );
      const defaultEnd = def.timing === 'impulse' ? sIdx : Math.min(epochs.length - 1, sIdx + 20);
      const eIdx = Math.max(
        sIdx,
        Math.min(epochs.length - 1, params.endIdx ?? (selectionRange ? Math.max(...selectionRange) : defaultEnd)),
      );
      const sEp = epochs[sIdx];
      const eEp = epochs[eIdx];

      let val = params.rawValue;
      if (!val) {
        const items: QuickCutTarget[] =
          params.targetItems && params.targetItems.length > 0
            ? params.targetItems
            : params.targets.map((sat) => ({ sat, freq: params.freq }));
        const uniqueSats = [...new Set(items.map((i) => i.sat))];

        if (params.actionKey === 'mask_atmo') {
          val = uniqueSats.join(',');
        } else if (params.actionKey === 'forbid_base' || params.actionKey === 'ar_excl') {
          val = items.map((it) => (it.freq !== undefined ? `${it.sat}:${it.freq}` : it.sat)).join(',');
        } else if (params.actionKey === 'r_ion') {
          const sc = params.scale ?? def.defaultScale ?? 25;
          val = uniqueSats.map((t) => `${t}:${sc}`).join(',');
        } else {
          val = items
            .map((it) => {
              if (params.actionKey === 'mask_obs') {
                if (it.freq !== undefined && params.obsPart) return `${it.sat}:${it.freq}${params.obsPart}`;
                if (it.freq !== undefined) return `${it.sat}:${it.freq}`;
                if (params.obsPart) return `${it.sat}:${params.obsPart}`;
                return it.sat;
              }
              if (params.actionKey === 'r_code') {
                const sc = params.scale ?? def.defaultScale ?? 25;
                return it.freq !== undefined ? `${it.sat}:${it.freq}:${sc}` : `${it.sat}:${sc}`;
              }
              if (params.actionKey === 'reset_amb' || params.actionKey === 'clear_slip') {
                return it.freq !== undefined ? `${it.sat}:${it.freq}` : it.sat;
              }
              return it.sat;
            })
            .join(',');
        }
      }

      const rule = buildTowRule({
        actionKey: params.actionKey,
        value: val,
        week: sEp.week,
        startTow: sEp.tow,
        endTow: def.timing === 'impulse' ? sEp.tow : eEp.tow,
        note: params.note,
      });
      setSelectedRuleId(rule.id);
      void commitRules([...activeBranch.rules, rule]);
    },
    [activeCase, activeBranch, epochs, selectionRange, clampedPlayhead, commitRules],
  );

  // Capture a new chained `.snap` anchor at current playhead (hotkey S)
  const handleCaptureAnchor = useCallback(async () => {
    if (!activeCase || !activeBranch || !activeEpoch) return;
    if (isDemoCase) {
      const anc = {
        id: `demo-snap-${Date.now()}`,
        idx: activeCase.anchors.length + 1,
        mode: activeCase.mode.toLowerCase(),
        ep: activeEpoch.ep,
        week: activeEpoch.week,
        tow: activeEpoch.tow,
        utc: activeEpoch.utc,
        file: `chained_e${activeEpoch.ep}.snap`,
        bytes: 256_000,
        parentBranchId: activeBranch.id,
        label: `${activeBranch.name} @ ep ${activeEpoch.ep}`,
      };
      const sortedAnchors = [...activeCase.anchors, anc].sort((a, b) => a.week - b.week || a.tow - b.tow);
      const seq = sortAndNumberAnchors(sortedAnchors).find((x) => x.anchor.id === anc.id)?.seq ?? sortedAnchors.length;
      upsertCase({ ...activeCase, anchors: sortedAnchors });
      message.success(`已打下快照锚点 #${seq} (${activeEpoch.tow.toFixed(0)}s)`);
      return;
    }
    try {
      const fresh = await labClient.captureAnchor({
        caseId: activeCase.id,
        branchId: activeBranch.id,
        targetWeek: activeEpoch.week,
        targetTow: activeEpoch.tow,
      });
      upsertCase(fresh);
      message.success(`已捕获链式快照锚点 @ TOW ${activeEpoch.tow.toFixed(1)}`);
    } catch (e) {
      message.error(String(e));
    }
  }, [activeCase, activeBranch, activeEpoch, isDemoCase, upsertCase, message]);

  const handleDeleteAnchor = useCallback(
    async (anchorId: string) => {
      if (!activeCase) return;
      if (isDemoCase) {
        upsertCase({
          ...activeCase,
          anchors: activeCase.anchors.filter((a) => a.id !== anchorId),
          branches: activeCase.branches.map((b) => (b.anchorId === anchorId ? { ...b, anchorId: null } : b)),
        });
        message.success('已清除快照锚点');
        return;
      }
      try {
        const fresh = await labClient.deleteAnchor(activeCase.id, anchorId);
        upsertCase(fresh);
        message.success('已清除快照锚点');
      } catch (e) {
        message.error(String(e));
      }
    },
    [activeCase, isDemoCase, upsertCase, message],
  );

  // Window sliding helper for MacroMinimap, anchor clicks, and cross-window anomaly jumps
  const handleWindowChange = useCallback(
    (nextStartIdx: number, nextSize?: number) => {
      const sz = nextSize ?? windowSize;
      const total = activeOverview?.totalEpochs ?? activeData?.totalEpochs ?? epochs.length;
      const maxStart = Math.max(0, total - sz);
      const clampedStart = Math.max(0, Math.min(maxStart, Math.round(nextStartIdx)));
      if (nextSize !== undefined && nextSize !== windowSize) {
        setWindowSize(nextSize);
      }
      setWindowStartIdx(clampedStart);
      setSelectionRange(null);
    },
    [windowSize, activeOverview, activeData, epochs.length],
  );

  const jumpToGlobalEpoch = useCallback(
    (targetGlobalIdx: number) => {
      const total = activeOverview?.totalEpochs ?? activeData?.totalEpochs ?? epochs.length;
      if (total <= 0) return;
      const clamped = Math.max(0, Math.min(total - 1, targetGlobalIdx));
      if (epochs.length > 0 && clamped >= epochs[0].idx && clamped <= epochs[epochs.length - 1].idx) {
        const localIdx = epochs.findIndex((e) => e.idx === clamped);
        if (localIdx >= 0) {
          setPlayheadIdx(localIdx);
          return;
        }
      }
      const nextStart = Math.max(0, Math.min(Math.max(0, total - windowSize), clamped - Math.floor(windowSize / 3)));
      setWindowStartIdx(nextStart);
      setPlayheadIdx(clamped - nextStart);
      setSelectionRange(null);
    },
    [activeOverview, activeData, epochs, windowSize],
  );

  const jumpToNextAnomaly = useCallback(
    (notifyEmpty = false) => {
      if (activeOverview && activeOverview.totalEpochs > epochs.length && activeOverview.anomalyIndices.length > 0) {
        const curGlobal = activeEpoch?.idx ?? windowStartIdx + clampedPlayhead;
        const target = activeOverview.anomalyIndices.find((idx) => idx > curGlobal) ?? activeOverview.anomalyIndices[0];
        if (target !== undefined) {
          jumpToGlobalEpoch(target);
          return;
        }
      }
      const next = findNextAnomalyEpoch(epochs, clampedPlayhead);
      if (next !== null) setPlayheadIdx(next);
      else if (notifyEmpty) message.info('当前窗口未检出明显异常历元');
    },
    [activeOverview, epochs, activeEpoch, windowStartIdx, clampedPlayhead, jumpToGlobalEpoch, message],
  );

  // Undo / Redo handlers
  const handleUndo = useCallback(() => {
    if (!activeBranch || undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((s) => s.slice(0, -1));
    setRedoStack((s) => [...s, activeBranch.rules]);
    void commitRules(prev, { pushUndo: false, autoForkIfBaseline: false });
  }, [activeBranch, undoStack, commitRules]);

  const handleRedo = useCallback(() => {
    if (!activeBranch || redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack((s) => s.slice(0, -1));
    setUndoStack((s) => [...s, activeBranch.rules]);
    void commitRules(next, { pushUndo: false, autoForkIfBaseline: false });
  }, [activeBranch, redoStack, commitRules]);

  // Execute active branch: Baseline ALWAYS routes to dedicated `runBaseline` so anchors stay in sync!
  const handleExecuteActiveBranch = useCallback(async () => {
    if (!activeCase || !activeBranch) return;
    if (activeBranch.isBaseline) {
      if (isDemoCase) {
        message.info('当前为演示基线，请直接落刀或点击「派生」创建试验分支');
        return;
      }
      try {
        const fresh = await labClient.runBaseline(activeCase.id, activeCase.focusWindow ?? null);
        upsertCase(fresh);
      } catch (e) {
        message.error(String(e));
      }
      return;
    }
    await triggerBranchRun(activeCase, activeBranch.id, activeBranch.rules, activeBranch.anchorId);
  }, [activeCase, activeBranch, isDemoCase, upsertCase, triggerBranchRun, message]);

  // Global NLE + Surgical Keyboard Shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableElement(e.target)) return;
      if (!activeCase || !activeBranch) return;

      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void handleExecuteActiveBranch();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const k = e.key.toLowerCase();
      if (e.key === ' ') {
        e.preventDefault();
        setPlaying((p) => !p);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setPlayheadIdx((i) => Math.max(0, i - (e.shiftKey ? 10 : 1)));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setPlayheadIdx((i) => Math.min(Math.max(0, epochs.length - 1), i + (e.shiftKey ? 10 : 1)));
      } else if (k === 'f') {
        jumpToNextAnomaly(false);
      } else if (k === 'i') {
        setSelectionRange((r) => [clampedPlayhead, r ? Math.max(clampedPlayhead, r[1]) : clampedPlayhead]);
      } else if (k === 'o') {
        setSelectionRange((r) => [r ? Math.min(r[0], clampedPlayhead) : clampedPlayhead, clampedPlayhead]);
      } else if (e.key === 'Escape') {
        setSelectionRange(null);
        setSelectedSats([]);
        setSelectedTargets([]);
        setDismissCutSeq((n) => n + 1);
        setSelectedRuleId(null);
      } else if (e.key === 'Tab') {
        e.preventDefault();
        setWorkbenchMode((m) => (m === 'matrix' ? 'ct' : 'matrix'));
      } else if (/^[1-8]$/.test(k)) {
        const { allSlots } = getWorkbenchSlots(activeCase.mode, activeData?.hasAtmoNet ?? activeCase.hasAtmoProduct);
        const slot = allSlots.find((s) => s.key === k);
        if (slot) {
          if (slot.mode === 'matrix') {
            setWorkbenchMode('matrix');
            setDiffMode(false);
            setMatrixLens(slot.id as MatrixLens);
          } else {
            setWorkbenchMode('ct');
            setCtTab(slot.id as AnatomyTab);
          }
        }
      } else if (k === 'v' && compareData) {
        setWorkbenchMode('matrix');
        setDiffMode((d) => !d);
      } else if (k === 'g') {
        setSkyplotOpen((v) => !v);
      } else if (k === 'z' && onToggleZoneMode) {
        onToggleZoneMode();
      } else if (k === 'm' && selectedRuleId) {
        const next = activeBranch.rules.map((r) => (r.id === selectedRuleId ? { ...r, enabled: !r.enabled } : r));
        void commitRules(next);
      } else if (k === 's') {
        void handleCaptureAnchor();
      } else if (selectedSats.length > 0 && ['x', 'e', 'd', 'b', 'r', 'c', 'a'].includes(k)) {
        e.preventDefault();
        const keyMap: Record<string, string> = {
          x: 'mask_obs',
          e: 'ar_excl',
          d: 'r_code',
          b: 'forbid_base',
          r: 'reset_amb',
          c: 'clear_slip',
          a: 'mask_atmo',
        };
        const actionKey = keyMap[k];
        if (actionKey === 'mask_atmo' && !isPppFamily(activeCase.mode)) return;
        setDismissCutSeq((n) => n + 1);
        applyQuickCut({
          actionKey,
          targets: selectedSats,
          targetItems: selectedTargets.length > 0 ? selectedTargets : undefined,
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeCase,
    activeBranch,
    activeData,
    compareData,
    epochs,
    clampedPlayhead,
    selectedSats,
    selectedTargets,
    selectedRuleId,
    handleExecuteActiveBranch,
    handleUndo,
    handleRedo,
    handleCaptureAnchor,
    jumpToNextAnomaly,
    commitRules,
    applyQuickCut,
    onToggleZoneMode,
  ]);

  // Open .opt dialog or drag-drop onto Lab
  const openOptPaths = useCallback(
    async (paths: string[]) => {
      const optPath = paths.find(isOptPath);
      if (!optPath) {
        message.warning('请拖入单个后处理 .opt 配置文件');
        return;
      }
      if (!desktop) {
        message.info('浏览器预览模式暂不能直接运行本地 .opt，请使用内置交互演示案例或桌面版');
        return;
      }
      try {
        const loaded = await invoke<OptDocument[]>('import_opts', { paths: [optPath] });
        if (!loaded[0]) return;
        setPendingOpt({ document: loaded[0] });
        setSetupPurpose('create');
        setWinMode('window');
        setWinStartTow(null);
        setWinEndTow(null);
        setWinWeek(null);
        setWinMaxEpochs(360);
        setSetupOpen(true);
      } catch (e) {
        message.error(String(e));
      }
    },
    [desktop, message],
  );

  const { ref: dropRef, dragging } = useFileDrop({
    enabled: desktop,
    accepts: isOptPath,
    hint: '请拖入单个后处理 .opt 配置文件',
    onDrop: (paths) => void openOptPaths(paths),
  });

  const openRebuildWindowModal = () => {
    if (!activeCase || isDemoCase) return;
    const fw = activeCase.focusWindow;
    setSetupPurpose('rebuild');
    if (fw && fw.startTow == null && fw.endTow == null && fw.maxEpochs == null && fw.snapEvery != null) {
      setWinMode('full');
      setWinSnapEvery(fw.snapEvery);
    } else {
      setWinMode('window');
      setWinWeek(fw?.startWeek ?? null);
      setWinStartTow(fw?.startTow ?? null);
      setWinEndTow(fw?.endTow ?? null);
      setWinMaxEpochs(fw?.maxEpochs ?? 360);
      setWinSnapEvery(fw?.snapEvery ?? 600);
    }
    setSetupOpen(true);
  };

  const confirmCreateCase = async () => {
    setSetupOpen(false);
    const focusWindow: LabFocusWindow | null =
      winMode === 'full'
        ? { snapEvery: winSnapEvery }
        : {
            startWeek: winWeek,
            startTow: winStartTow,
            endTow: winEndTow,
            // Never combine a late startTow with --max-epochs (which counts from epoch 1 of the file!).
            maxEpochs: winStartTow !== null ? null : winMaxEpochs,
          };

    if (setupPurpose === 'rebuild') {
      if (!activeCase || isDemoCase) return;
      try {
        await labClient.updateCase({ caseId: activeCase.id, updateFocusWindow: true, focusWindow });
        const running = await labClient.runBaseline(activeCase.id, focusWindow);
        upsertCase(running);
        setWindowStartIdx(0);
        setPlayheadIdx(0);
        message.success('已按新窗口参数启动基线重建');
      } catch (e) {
        message.error(String(e));
      }
      return;
    }

    if (!pendingOpt) return;
    try {
      const created = await labClient.createCase({
        document: pendingOpt.document,
        referenceXyz: pendingOpt.referenceXyz ?? null,
        referenceTruth: pendingOpt.referenceTruth ?? null,
        focusWindow,
      });
      upsertCase(created);
      setActiveCaseId(created.id);
      setWindowStartIdx(0);
      setPlayheadIdx(0);
      setSelectionRange(null);
      setSelectedSats([]);
      if (!created.supported) {
        message.warning(created.unsupportedReason || '该配置模式暂不支持实验台');
        return;
      }
      if (engineSupported) {
        const running = await labClient.runBaseline(created.id, focusWindow);
        upsertCase(running);
      } else {
        message.warning(engineReason || '当前引擎版本不支持快照/探针，请先更新至 BetaV0.632+ 引擎包');
      }
    } catch (e) {
      message.error(String(e));
    }
  };

  // Switch active branch / compare branch cleanly (optionally preserving a target viewport when jumping from minimap)
  const selectBranch = useCallback(
    async (branchId: string, opts?: { startIdx?: number; windowSize?: number }) => {
      if (!activeCase) return;
      const updated = { ...activeCase, activeBranchId: branchId };
      upsertCase(updated);
      if (opts?.windowSize !== undefined) {
        setWindowSize(opts.windowSize);
      }
      setWindowStartIdx(opts?.startIdx ?? 0);
      setPlayheadIdx(0);
      setUndoStack([]);
      setRedoStack([]);
      setSelectedRuleId(null);
      if (!isDemoCase) {
        void labClient.updateCase({ caseId: activeCase.id, activeBranchId: branchId }).catch(() => {});
      }
    },
    [activeCase, isDemoCase, upsertCase],
  );

  const handleDeleteCase = async (caseId: string) => {
    try {
      if (!caseId.startsWith('demo-')) {
        await labClient.deleteCase(caseId);
      }
      const remaining = cases.filter((c) => c.id !== caseId);
      setCases(remaining);
      setOverviewCache((prev) => {
        const next = { ...prev };
        for (const k of Object.keys(next)) {
          if (k.startsWith(`${caseId}::`)) delete next[k];
        }
        return next;
      });
      setComparisonCache((prev) => {
        const next = { ...prev };
        for (const k of Object.keys(next)) {
          if (k.startsWith(`${caseId}::`)) delete next[k];
        }
        return next;
      });
      setBranchDataCache((prev) => {
        const next = { ...prev };
        for (const k of Object.keys(next)) {
          if (k.startsWith(`${caseId}::`)) delete next[k];
        }
        return next;
      });
      setWindowStartIdx(0);
      setPlayheadIdx(0);
      setSelectionRange(null);
      setSelectedSats([]);
      if (remaining.length > 0) {
        setActiveCaseId(remaining[0].id);
      } else {
        loadDemoScenario('demo-rtk-multipath');
      }
      message.success('已删除实验案例');
    } catch (e) {
      message.error(String(e));
    }
  };

  const selectCompareBranch = async (branchId: string) => {
    if (!activeCase) return;
    const updated = { ...activeCase, compareBranchId: branchId };
    upsertCase(updated);
    if (!isDemoCase) {
      void labClient.updateCase({ caseId: activeCase.id, compareBranchId: branchId }).catch(() => {});
    }
  };

  const handleForkBranch = async (sourceBranchId: string) => {
    if (!activeCase) return;
    const src = activeCase.branches.find((b) => b.id === sourceBranchId);
    if (!src) return;
    const defaultAnchor = selectSafeAnchor({
      anchors: activeCase.anchors,
      branches: activeCase.branches,
      lineageOwnerBranchId: src.id,
      rules: src.rules,
      fallbackEpoch: activeEpoch,
      currentAnchorId: src.anchorId,
    }).anchorId;
    if (isDemoCase) {
      const newId = `try-${Math.random().toString(36).slice(2, 6)}`;
      const now = new Date().toISOString();
      const forked: LabCase = {
        ...activeCase,
        activeBranchId: newId,
        branches: [
          ...activeCase.branches,
          {
            ...src,
            id: newId,
            name: `尝试 #${activeCase.branches.length}`,
            isBaseline: false,
            parentId: src.id,
            anchorId: defaultAnchor,
            runSeq: 0,
            createdAt: now,
            updatedAt: now,
          },
        ],
      };
      upsertCase(forked);
      void triggerBranchRun(forked, newId, src.rules, defaultAnchor);
      return;
    }
    try {
      const fresh = await labClient.manageBranch({
        caseId: activeCase.id,
        action: 'fork',
        branchId: src.id,
        anchorId: defaultAnchor ?? undefined,
      });
      upsertCase(fresh);
      const created = fresh.branches.find((b) => b.id === fresh.activeBranchId);
      if (created) {
        void triggerBranchRun(fresh, created.id, created.rules, created.anchorId);
      }
    } catch (e) {
      message.error(String(e));
    }
  };

  const handleRenameBranch = async (branchId: string, nextName: string) => {
    setRenamingBranchId(null);
    const trimmed = nextName.trim();
    if (!activeCase || !trimmed) return;
    const target = activeCase.branches.find((b) => b.id === branchId);
    if (!target || target.name === trimmed) return;
    if (isDemoCase) {
      upsertCase({
        ...activeCase,
        branches: activeCase.branches.map((b) => (b.id === branchId ? { ...b, name: trimmed } : b)),
      });
      return;
    }
    try {
      const fresh = await labClient.manageBranch({
        caseId: activeCase.id,
        action: 'rename',
        branchId,
        name: trimmed,
      });
      upsertCase(fresh);
    } catch (e) {
      message.error(String(e));
    }
  };

  const handleSaveReferenceXyz = async (xyz: [number, number, number] | null) => {
    if (!activeCase) return;
    setRefModalOpen(false);
    if (isDemoCase) {
      message.info('演示案例已自带仿真真值，本地真实 .opt 案例支持随时修改/清除真值坐标');
      return;
    }
    try {
      const updated = await labClient.updateCase({
        caseId: activeCase.id,
        updateReference: true,
        referenceXyz: xyz,
      });
      upsertCase(updated);
      const prefix = `${activeCase.id}::`;
      setOverviewCache((prev) => {
        const next = { ...prev };
        for (const k of Object.keys(next)) if (k.startsWith(prefix)) delete next[k];
        return next;
      });
      setComparisonCache((prev) => {
        const next = { ...prev };
        for (const k of Object.keys(next)) if (k.startsWith(prefix)) delete next[k];
        return next;
      });
      setBranchDataCache((prev) => {
        const next = { ...prev };
        for (const k of Object.keys(next)) if (k.startsWith(prefix)) delete next[k];
        return next;
      });
      message.success(xyz ? '已更新参考真值坐标，正在重新计算 ENU 误差' : '已清除参考真值，切换为动态无真值模式');
    } catch (e) {
      message.error(String(e));
    }
  };

  const handleSaveReferenceTruth = async (cfg: TruthSourceConfig | null, summary?: TruthTrajectorySummary) => {
    if (!activeCase) return;
    setTruthModalOpen(false);
    if (isDemoCase) {
      message.info('演示案例自带仿真真值，真实 .opt 案例支持绑定动态轨迹真值文件');
      return;
    }
    try {
      const updated = await labClient.updateCase({
        caseId: activeCase.id,
        updateReferenceTruth: true,
        referenceTruth: cfg,
      });
      upsertCase(updated);
      const prefix = `${activeCase.id}::`;
      setOverviewCache((prev) => {
        const next = { ...prev };
        for (const k of Object.keys(next)) if (k.startsWith(prefix)) delete next[k];
        return next;
      });
      setComparisonCache((prev) => {
        const next = { ...prev };
        for (const k of Object.keys(next)) if (k.startsWith(prefix)) delete next[k];
        return next;
      });
      setBranchDataCache((prev) => {
        const next = { ...prev };
        for (const k of Object.keys(next)) if (k.startsWith(prefix)) delete next[k];
        return next;
      });
      message.success(
        cfg
          ? `已绑定动态真值 ${summary?.name ?? cfg.path.split(/[\\/]/).pop()}，正在重算各分支动态 ENU 误差`
          : '已解除动态轨迹真值',
      );
    } catch (e) {
      message.error(String(e));
    }
  };

  const numberedAnchors = useMemo(() => sortAndNumberAnchors(activeCase?.anchors ?? []), [activeCase?.anchors]);
  const anchorSeqMap = useMemo(() => new Map(numberedAnchors.map((x) => [x.anchor.id, x.seq])), [numberedAnchors]);
  const [railScaleRuleId, setRailScaleRuleId] = useState<string | null>(null);

  const jumpToAnchor = useCallback(
    (anc: LabAnchor) => {
      const localIdx = epochs.findIndex((e) => e.week === anc.week && Math.abs(e.tow - anc.tow) <= 1.5);
      if (localIdx >= 0) {
        setPlayheadIdx(localIdx);
        return;
      }
      const pts = activeOverview?.points;
      if (pts && pts.length > 0) {
        const hit = pts.find((p) => p.week === anc.week && p.tow >= anc.tow - 1.5);
        if (hit) {
          jumpToGlobalEpoch(hit.startIdx);
          return;
        }
      }
      jumpToGlobalEpoch(Math.max(0, anc.ep - 1));
    },
    [epochs, activeOverview, jumpToGlobalEpoch],
  );

  const jumpToRule = useCallback(
    (rule: LabPatchRule) => {
      setSelectedRuleId(rule.id);
      if (rule.windowKind === 'all') return;
      if (rule.windowKind === 'ep' && rule.startEp != null) {
        jumpToGlobalEpoch(Math.max(0, rule.startEp - 1));
        return;
      }
      if (rule.windowKind === 'tow' && rule.startTow != null) {
        const localIdx = epochs.findIndex(
          (ep) => (!rule.week || ep.week === rule.week) && ep.tow >= rule.startTow! - 0.5,
        );
        if (localIdx >= 0) {
          setPlayheadIdx(localIdx);
          return;
        }
        const pts = activeOverview?.points;
        if (pts && pts.length > 0) {
          const hit = pts.find((p) => (!rule.week || p.week === rule.week) && p.tow >= rule.startTow! - 0.5);
          if (hit) {
            jumpToGlobalEpoch(hit.startIdx);
          }
        }
      }
    },
    [epochs, activeOverview, jumpToGlobalEpoch],
  );

  const handleCausalStepClick = useCallback(
    (stage: CausalStep['stage'], headline: CausalHeadline) => {
      if (stage === 'cut') {
        if (headline.topCulpritSat) {
          setSelectedSats([headline.topCulpritSat]);
          setSelectedTargets([{ sat: headline.topCulpritSat }]);
          setFocusSat(headline.topCulpritSat);
          setCtTab('obs');
          setWorkbenchMode('ct');
        } else if (activeBranch?.rules.length && activeEpoch) {
          const hitRule = activeBranch.rules.find((r) => r.enabled);
          if (hitRule) setSelectedRuleId(hitRule.id);
        } else {
          setCtTab('obs');
          setWorkbenchMode('ct');
        }
      } else if (stage === 'float') {
        setCtTab('obs');
        setWorkbenchMode('ct');
        if (compareData) setOnlySignificant(true);
      } else if (stage === 'ar') {
        setWorkbenchMode('matrix');
        setDiffMode(false);
        setMatrixLens('ar');
        setArParOpen(true);
      } else if (stage === 'position') {
        setTimelineMetric('position');
      }
    },
    [activeBranch, activeEpoch, compareData],
  );

  const handleAdoptSweepRule = async (rule: LabPatchRule, forkNewBranch: boolean) => {
    if (!activeCase || !activeBranch) return;
    const baseRules = activeBranch.isBaseline ? [] : activeBranch.rules;
    const nextRules = [...baseRules, rule];
    if (!forkNewBranch) {
      await commitRules(nextRules);
      return;
    }
    const safeAnc = selectSafeAnchor({
      anchors: activeCase.anchors,
      branches: activeCase.branches,
      lineageOwnerBranchId: activeBranch.isBaseline ? 'baseline' : activeBranch.id,
      rules: nextRules,
      fallbackEpoch: activeEpoch,
      currentAnchorId: activeBranch.anchorId,
    }).anchorId;
    const branchName = ruleShortCaption(rule).slice(0, 28);
    if (isDemoCase) {
      const newId = `try-${Math.random().toString(36).slice(2, 6)}`;
      const now = new Date().toISOString();
      const forked: LabCase = {
        ...activeCase,
        activeBranchId: newId,
        branches: [
          ...activeCase.branches,
          {
            ...activeBranch,
            id: newId,
            name: branchName,
            isBaseline: false,
            parentId: activeBranch.id,
            anchorId: safeAnc,
            rules: nextRules,
            patchText: serializePatchRules(nextRules),
            runSeq: 0,
            createdAt: now,
            updatedAt: now,
          },
        ],
      };
      upsertCase(forked);
      void triggerBranchRun(forked, newId, nextRules, safeAnc);
      return;
    }
    try {
      const fresh = await labClient.manageBranch({
        caseId: activeCase.id,
        action: 'fork',
        branchId: activeBranch.id,
        name: branchName,
        anchorId: safeAnc ?? undefined,
        rules: nextRules,
        patchText: serializePatchRules(nextRules),
      });
      upsertCase(fresh);
      const created = fresh.branches.find((b) => b.id === fresh.activeBranchId);
      if (created) {
        void triggerBranchRun(fresh, created.id, nextRules, created.anchorId);
      }
    } catch (e) {
      message.error(String(e));
    }
  };

  const handleDeleteBranch = async (branchId: string) => {
    if (!activeCase || branchId === 'baseline') return;
    if (isDemoCase) {
      upsertCase({
        ...activeCase,
        activeBranchId: activeCase.activeBranchId === branchId ? 'baseline' : activeCase.activeBranchId,
        compareBranchId: activeCase.compareBranchId === branchId ? 'baseline' : activeCase.compareBranchId,
        branches: activeCase.branches.filter((b) => b.id !== branchId),
      });
      return;
    }
    try {
      const fresh = await labClient.manageBranch({ caseId: activeCase.id, action: 'delete', branchId });
      upsertCase(fresh);
    } catch (e) {
      message.error(String(e));
    }
  };

  // Medical Chart Markdown & Print (always uses current A/B compare branch + exact GPST common window!)
  const reportCompareBranch = compareBranch ?? baselineBranch;
  const medicalMarkdown = useMemo(() => {
    if (!activeCase || !activeBranch || !reportCompareBranch) return '';
    return buildMedicalReportMarkdown({
      labCase: activeCase,
      activeBranch,
      compareBranch: reportCompareBranch,
      comparison: activeComparison,
      activeData,
      baselineData: compareData,
    });
  }, [activeCase, activeBranch, reportCompareBranch, activeComparison, activeData, compareData]);

  const printMedicalChart = () => {
    if (!activeCase || !activeBranch) return;
    const html = buildMedicalReportHtml(medicalMarkdown, `FINDU 实验台报告 · ${activeCase.name}`);
    const win = window.open('', '_blank', 'width=940,height=760');
    if (win) {
      win.document.write(html);
      win.document.close();
      win.focus();
      setTimeout(() => win.print(), 250);
    } else {
      void exportText(`lab-chart-${activeCase.name}.html`, html, 'text/html');
    }
  };

  const hasAtmoNet = activeData?.hasAtmoNet ?? activeCase?.hasAtmoProduct ?? false;
  const modeActions = useMemo(
    () => (activeCase ? availableActions(activeCase.mode, hasAtmoNet) : []),
    [activeCase, hasAtmoNet],
  );
  const workbenchSlots = useMemo(
    () => (activeCase ? getWorkbenchSlots(activeCase.mode, hasAtmoNet) : null),
    [activeCase, hasAtmoNet],
  );
  const qGroups = activeCase && isPppFamily(activeCase.mode) ? Q_GROUPS_PPP : Q_GROUPS_RTK;
  const effectiveQGroup: QNoiseGroup = qGroups.some((g) => g.key === qGroup) ? qGroup : 'pos';
  const runningBranch = activeCase?.branches.find((b) => b.status === 'running');

  const handleAddQScale = () => {
    if (!activeCase || !activeBranch || !epochs.length) return;
    const rawVal = `${effectiveQGroup}:${qScale}`;
    const note = `过程噪声 ${effectiveQGroup}×${qScale}`;
    if (qScope === 'all') {
      const rule: LabPatchRule = {
        id: newRuleId(),
        enabled: true,
        windowKind: 'all',
        actionKey: 'q_scale',
        value: rawVal,
        note,
      };
      setSelectedRuleId(rule.id);
      void commitRules([...activeBranch.rules, rule]);
    } else if (qScope === 'onward') {
      const sIdx = Math.max(
        0,
        Math.min(epochs.length - 1, selectionRange ? Math.min(...selectionRange) : clampedPlayhead),
      );
      const sEp = epochs[sIdx];
      const rule = buildTowRule({
        actionKey: 'q_scale',
        value: rawVal,
        week: sEp.week,
        startTow: sEp.tow,
        openEnded: true,
        note,
      });
      setSelectedRuleId(rule.id);
      void commitRules([...activeBranch.rules, rule]);
    } else {
      applyQuickCut({
        actionKey: 'q_scale',
        targets: [],
        rawValue: rawVal,
        note,
      });
    }
    setQMenuOpen(false);
  };

  return (
    <div ref={dropRef} className={`lab-page ${dragging ? 'drag-active' : ''}`}>
      {/* Slim Top Command Strip (46px) */}
      <header className="lab-topbar">
        <div className="lab-topbar-left">
          <Tooltip title={railOpen ? '收起谱系侧栏' : '展开谱系侧栏'}>
            <button type="button" className="lab-icon-btn" onClick={() => setRailOpen((v) => !v)}>
              {railOpen ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}
            </button>
          </Tooltip>
          <Select
            size="small"
            className="lab-case-select"
            value={activeCase?.id}
            onChange={(id) => {
              setActiveCaseId(id);
              setWindowStartIdx(0);
              setPlayheadIdx(0);
              setSelectionRange(null);
              setSelectedSats([]);
            }}
            options={cases.map((c) => ({
              value: c.id,
              label: `${c.mode} · ${c.name}`,
            }))}
            placeholder="选择实验案例"
          />
          {activeCase && !isDemoCase && (
            <Popconfirm
              title="删除当前实验案例？"
              description="将清理该案例的本地探针与快照文件，不影响原始 .opt 与观测数据。"
              okText="删除"
              cancelText="取消"
              okButtonProps={{ danger: true }}
              onConfirm={() => void handleDeleteCase(activeCase.id)}
            >
              <Tooltip title="删除当前案例">
                <button type="button" className="lab-icon-btn" aria-label="删除当前案例">
                  <DeleteOutlined />
                </button>
              </Tooltip>
            </Popconfirm>
          )}
          {activeCase && (
            <Tag variant="filled" color={isPppFamily(activeCase.mode) ? 'cyan' : 'blue'} style={{ margin: 0 }}>
              {activeCase.mode}
            </Tag>
          )}
          <Button
            size="small"
            icon={<FolderOpenOutlined />}
            onClick={async () => {
              const p = await pickPath(false, '打开后处理 .opt 进入实验台');
              if (p) void openOptPaths([p]);
            }}
          >
            .opt
          </Button>
          {activeCase && !isDemoCase && (
            <Tooltip
              title={
                activeCase.referenceTruth
                  ? `已绑定动态轨迹真值 (${TRUTH_FORMAT_LABELS[activeCase.referenceTruth.format]})：${activeCase.referenceTruth.path}，点击调整或切换`
                  : activeCase.referenceXyz
                    ? `已设静态参考真值 ECEF (${activeCase.referenceXyz.map((v) => v.toFixed(3)).join(', ')})，点击修改或切换为动态轨迹真值`
                    : '点击设置静态参考坐标或绑定动态轨迹真值（HW_TRJ / POS / NMEA / Log / CSV）以解锁 E/N/U 误差'
              }
            >
              <Button
                size="small"
                icon={<AimOutlined />}
                className={activeCase.referenceTruth || activeCase.referenceXyz ? 'lab-ref-active-btn' : ''}
                onClick={() => {
                  if (activeCase.referenceTruth) {
                    setTruthModalOpen(true);
                  } else {
                    setRefDraft(
                      activeCase.referenceXyz ? activeCase.referenceXyz.map((v) => v.toFixed(4)).join(', ') : '',
                    );
                    setRefModalOpen(true);
                  }
                }}
              >
                {activeCase.referenceTruth ? '动态真值' : activeCase.referenceXyz ? '静态真值' : '参考真值'}
              </Button>
            </Tooltip>
          )}
          <Popover
            trigger="click"
            placement="bottomLeft"
            open={demoMenuOpen}
            onOpenChange={setDemoMenuOpen}
            content={
              <Space orientation="vertical" size={6}>
                <Button
                  size="small"
                  type="text"
                  onClick={() => {
                    loadDemoScenario('demo-rtk-multipath');
                    setDemoMenuOpen(false);
                  }}
                >
                  演示 1：动态 RTK（C25 负多路径 + G04 误报周跳）
                </Button>
                <Button
                  size="small"
                  type="text"
                  onClick={() => {
                    loadDemoScenario('demo-ppprtk-iono');
                    setDemoMenuOpen(false);
                  }}
                >
                  演示 2：PPP-RTK（E11 区域电离层偏置约束）
                </Button>
              </Space>
            }
          >
            <Button size="small" icon={<ExperimentOutlined />}>
              演示
            </Button>
          </Popover>
        </div>

        {/* Non-blocking Live Progress Indicator */}
        <div className="lab-topbar-center">
          {runningBranch ? (
            <div className="lab-progress-pill">
              <span className="lab-pulse-dot" />
              <span>
                {runningBranch.name} · {PHASE_LABELS[runningBranch.phase] ?? runningBranch.phase}{' '}
                {runningBranch.progress.toFixed(0)}%
                {runningBranch.writtenEpochs > 0 ? ` (${runningBranch.writtenEpochs} 历元)` : ''}
              </span>
              <button
                type="button"
                title="取消本次解算"
                onClick={() => activeCase && void labClient.cancelRun(activeCase.id, runningBranch.id)}
              >
                <StopOutlined /> 取消
              </button>
            </div>
          ) : !engineSupported && !isDemoCase ? (
            <Tooltip title={engineReason}>
              <Tag color="warning" style={{ margin: 0 }}>
                引擎 {engineVersion || '未就绪'} 未声明快照能力
              </Tag>
            </Tooltip>
          ) : activeCase?.anchorsStale && !isDemoCase ? (
            <div className="lab-stale-pill">
              <WarningOutlined />
              <span>引擎已更新，旧快照锚点不兼容</span>
              <button
                type="button"
                onClick={() =>
                  void labClient
                    .runBaseline(activeCase.id, activeCase.focusWindow ?? null)
                    .then((fresh) => upsertCase(fresh))
                    .catch((e) => message.error(String(e)))
                }
              >
                一键重建基线
              </button>
            </div>
          ) : activeBranch?.error ? (
            <Tooltip title={activeBranch.error}>
              <Tag color="error" style={{ margin: 0 }}>
                解算失败：{activeBranch.error.slice(0, 42)}
              </Tag>
            </Tooltip>
          ) : activeBranch &&
            activeBranch.status === 'ready' &&
            !activeBranch.isBaseline &&
            !isDemoCase &&
            activeBranch.runBackend ? (
            (() => {
              const totalMs = Math.round(activeBranch.elapsedSec * 1000);
              const solveMs = activeBranch.solveMs != null ? Math.round(activeBranch.solveMs) : null;
              const backend = activeBranch.runBackend;
              const label =
                backend === 'cache'
                  ? '0ms 缓存'
                  : backend === 'worker_warm'
                    ? `${totalMs}ms`
                    : backend === 'worker_cold'
                      ? `${totalMs}ms · 建槽`
                      : `CLI ${activeBranch.elapsedSec.toFixed(2)}s`;
              const tip =
                backend === 'cache'
                  ? `命中结果缓存，零耗时复用（${activeBranch.epochCount} 历元）`
                  : backend === 'worker_warm'
                    ? `常驻内存热命中 · C求解 ${solveMs ?? totalMs}ms / 总计 ${totalMs}ms · ${activeBranch.epochCount} 历元`
                    : backend === 'worker_cold'
                      ? `常驻内存首次建槽 · C求解 ${solveMs ?? totalMs}ms / 总计 ${totalMs}ms · ${activeBranch.epochCount} 历元（下次同锚点直接热命中）`
                      : `标准进程回退（如录制流回放或超 3600 历元）· 总耗时 ${activeBranch.elapsedSec.toFixed(2)}s · ${activeBranch.epochCount} 历元`;
              return (
                <Tooltip title={tip}>
                  <span className={`lab-perf-pill is-${backend}`}>
                    <ThunderboltOutlined /> {label}
                  </span>
                </Tooltip>
              );
            })()
          ) : null}
        </div>

        <div className="lab-topbar-right">
          <Tooltip title="撤销 (Ctrl+Z)">
            <button type="button" className="lab-icon-btn" disabled={!undoStack.length} onClick={handleUndo}>
              <UndoOutlined />
            </button>
          </Tooltip>
          <Tooltip title="重做 (Ctrl+Y)">
            <button type="button" className="lab-icon-btn" disabled={!redoStack.length} onClick={handleRedo}>
              <RedoOutlined />
            </button>
          </Tooltip>
          <div className="lab-scope-pills" role="group" aria-label="重算作用域">
            <Tooltip title="快速验证：默认按采样率自适应从起跑锚点 A 算至下一锚点 B（约 60~150 历元，常驻热算约 60~180ms 出图）">
              <button
                type="button"
                className={runScope === 'local' ? 'active' : ''}
                onClick={() => setRunScope('local')}
              >
                区间 A→B
              </button>
            </Tooltip>
            <Tooltip title="贯通全段：从起跑锚点一直解算至基线末尾（若当前试验分支只算了局部区间，点击可立即向后贯通）">
              <button
                type="button"
                className={runScope === 'full' ? 'active' : ''}
                onClick={() => {
                  setRunScope('full');
                  if (
                    activeCase &&
                    activeBranch &&
                    !activeBranch.isBaseline &&
                    activeBranch.status === 'ready' &&
                    baselineBranch?.windowEndTow != null &&
                    (activeBranch.windowEndTow == null || activeBranch.windowEndTow < baselineBranch.windowEndTow - 2)
                  ) {
                    void triggerBranchRun(
                      activeCase,
                      activeBranch.id,
                      activeBranch.rules,
                      activeBranch.anchorId,
                      'full',
                    );
                  }
                }}
              >
                贯通全段
              </button>
            </Tooltip>
          </div>
          <Tooltip title="修改干预规则或拖拽边界松手后自动重算（相同规则自动命中缓存 0ms 瞬切）">
            <label className="lab-auto-toggle">
              <Switch size="small" checked={autoRecompute} onChange={setAutoRecompute} />
              <span>即时重算</span>
            </label>
          </Tooltip>
          <Tooltip
            title={
              activeBranch?.isBaseline
                ? '按当前案例窗口重新运行基线并重建快照锚点 (Ctrl+Enter)'
                : '运行当前实验分支 (Ctrl+Enter)'
            }
          >
            <Button
              size="small"
              type="primary"
              icon={<PlayCircleOutlined />}
              disabled={!activeCase || !activeBranch}
              onClick={() => void handleExecuteActiveBranch()}
            >
              {activeBranch?.isBaseline ? '重建基线' : '执行'}
            </Button>
          </Tooltip>
          {activeBranch?.isBaseline && !isDemoCase && (
            <Tooltip title="调整基线聚焦窗口（起止 TOW / 历元上限 / 锚点间隔）并重建基线">
              <button type="button" className="lab-icon-btn" aria-label="调整基线窗口" onClick={openRebuildWindowModal}>
                <SettingOutlined />
              </button>
            </Tooltip>
          )}
          <Button size="small" icon={<PrinterOutlined />} onClick={() => setReportOpen(true)}>
            实验报告
          </Button>
          <Popover
            trigger="click"
            placement="bottomRight"
            title="实验台快捷键"
            content={
              <div className="lab-shortcut-grid">
                <div>
                  <kbd>Space</kbd> 播放 / 暂停
                </div>
                <div>
                  <kbd>←</kbd>
                  <kbd>→</kbd> 步进 1 历元 (<kbd>Shift</kbd> ×10)
                </div>
                <div>
                  <kbd>F</kbd> 跳到下一异常点
                </div>
                <div>
                  <kbd>I</kbd> / <kbd>O</kbd> 设定选区入/出点
                </div>
                <div>
                  <kbd>1</kbd>~<kbd>{workbenchSlots?.allSlots.length ?? 6}</kbd> 连续切换矩阵与历元切片
                </div>
                <div>
                  <kbd>Tab</kbd> 矩阵/切片互切 · <kbd>V</kbd> 差异 · <kbd>G</kbd> 空间图 (天空+EN/U)
                </div>
                <div>
                  <kbd>Z</kbd> Zone 专注模式（全屏沉浸调算法）
                </div>
                <div>
                  <kbd>X</kbd> 屏蔽选星 · <kbd>D</kbd> 码降权
                </div>
                <div>
                  <kbd>B</kbd> 禁参考星 · <kbd>R</kbd> 断弧 · <kbd>C</kbd> 清周跳
                </div>
                <div>
                  <kbd>M</kbd> 静音当前刀 · <kbd>S</kbd> 当前历元打锚点
                </div>
                <div>
                  <kbd>Ctrl+Z/Y</kbd> 撤销/重做 · <kbd>Ctrl+Enter</kbd> 执行
                </div>
              </div>
            }
          >
            <button type="button" className="lab-icon-btn" aria-label="快捷键说明">
              <QuestionCircleOutlined />
            </button>
          </Popover>
          {onToggleZoneMode && (
            <Tooltip
              title={
                zoneMode
                  ? '退出 Zone 专注模式 (快捷键 Z)'
                  : '进入 Zone 专注模式：隐藏导航栏与侧栏全屏沉浸调试 (快捷键 Z)'
              }
            >
              <button
                type="button"
                className={`lab-zone-btn ${zoneMode ? 'active' : ''}`}
                aria-label={zoneMode ? '退出 Zone 专注模式' : '进入 Zone 专注模式'}
                onClick={onToggleZoneMode}
              >
                {zoneMode ? <CompressOutlined /> : <ExpandOutlined />}
                <span className="lab-zone-label">{zoneMode ? '退出 Zone' : 'Zone'}</span>
              </button>
            </Tooltip>
          )}
        </div>
      </header>

      {/* Main Surgical Workspace */}
      <div className="lab-body">
        {/* Collapsible Slim Left Rail: Branches, Anchors, Active Cuts & Script */}
        {railOpen && activeCase && (
          <aside className="lab-rail">
            {/* Branches */}
            <section className="lab-rail-sec">
              <div className="lab-rail-sec-head">
                <span>实验分支</span>
                <Space size={4}>
                  {activeCase.branches.length > 1 && (
                    <Tooltip title="同一公共 GPST 窗口横向对比全部分支指标">
                      <button type="button" className="lab-rail-mini-btn" onClick={() => setCompareModalOpen(true)}>
                        <TableOutlined /> 横评
                      </button>
                    </Tooltip>
                  )}
                  <Tooltip title="从当前分支克隆派生一个新对比分支">
                    <button
                      type="button"
                      className="lab-rail-mini-btn"
                      onClick={() => activeBranch && void handleForkBranch(activeBranch.id)}
                    >
                      <ForkOutlined /> 派生
                    </button>
                  </Tooltip>
                </Space>
              </div>
              <div className="lab-branch-list">
                {orderBranchesAsTree(activeCase.branches).map(({ branch: b, depth, isLastChild, ancestorHasMore }) => {
                  const isAct = b.id === activeBranch?.id;
                  const isCmp = b.id === compareBranch?.id;
                  const railRef = compareBranch ?? baselineBranch;
                  const railCmp = railRef && railRef.id !== b.id ? getPairComparison(b, railRef) : null;
                  const dFix =
                    railCmp && railCmp.matchedEpochs > 0
                      ? railCmp.activeMetrics.fixedRatePct - railCmp.compareMetrics.fixedRatePct
                      : null;
                  const visDepth = Math.min(depth, 3);
                  return (
                    <div key={b.id} className={`lab-branch-tree-row depth-${visDepth}`}>
                      {visDepth > 0 && (
                        <div className="lab-branch-guides" aria-hidden="true">
                          {ancestorHasMore.slice(0, visDepth - 1).map((hasMore, gi) => (
                            <span key={gi} className={`lab-branch-trunk ${hasMore ? 'on' : ''}`} />
                          ))}
                          <span className={`lab-branch-elbow ${isLastChild ? 'last' : ''} ${isAct ? 'active' : ''}`} />
                        </div>
                      )}
                      <div
                        className={`lab-branch-item ${isAct ? 'active' : ''}`}
                        onClick={() => {
                          if (renamingBranchId !== b.id) void selectBranch(b.id);
                        }}
                      >
                        <div className="lab-branch-top">
                          <span className={`lab-status-dot st-${b.status}`} />
                          {renamingBranchId === b.id ? (
                            <Input
                              size="small"
                              autoFocus
                              value={renameDraft}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onBlur={() => void handleRenameBranch(b.id, renameDraft)}
                              onPressEnter={() => void handleRenameBranch(b.id, renameDraft)}
                              onKeyDown={(e) => {
                                if (e.key === 'Escape') setRenamingBranchId(null);
                              }}
                              style={{ height: 20, fontSize: 11, padding: '0 4px' }}
                            />
                          ) : (
                            <strong
                              className="lab-branch-name"
                              title={b.isBaseline ? b.name : `${b.name}（双击重命名）`}
                              onDoubleClick={(e) => {
                                if (b.isBaseline) return;
                                e.stopPropagation();
                                setRenamingBranchId(b.id);
                                setRenameDraft(b.name);
                              }}
                            >
                              {b.name}
                            </strong>
                          )}
                          {isCmp && <span className="lab-cmp-badge">对比基准</span>}
                        </div>
                        <div className="lab-branch-meta">
                          <span>
                            固定 {b.metrics.fixedRatePct.toFixed(0)}% · {b.metrics.epochs}ep
                          </span>
                          {dFix !== null && railCmp && (
                            <Tooltip
                              title={`同窗对比（匹配 ${railCmp.matchedEpochs} 历元，对照 ${railRef?.name ?? '基线'}）：${railCmp.compareMetrics.fixedRatePct.toFixed(1)}% → ${railCmp.activeMetrics.fixedRatePct.toFixed(1)}%`}
                            >
                              <em className={Math.abs(dFix) < 0.05 ? 'flat' : dFix > 0 ? 'good' : 'bad'}>
                                {Math.abs(dFix) < 0.05 ? '±0%' : `${dFix > 0 ? '+' : ''}${dFix.toFixed(1)}%`}
                              </em>
                            </Tooltip>
                          )}
                          <span className="lab-branch-ops" onClick={(e) => e.stopPropagation()}>
                            {!isAct && (
                              <Tooltip title="设为 A/B 对比基准">
                                <button type="button" onClick={() => void selectCompareBranch(b.id)}>
                                  <SwapOutlined />
                                </button>
                              </Tooltip>
                            )}
                            {!b.isBaseline && (
                              <Tooltip title="删除分支">
                                <button type="button" onClick={() => void handleDeleteBranch(b.id)}>
                                  <DeleteOutlined />
                                </button>
                              </Tooltip>
                            )}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Snapshot Anchors */}
            <section className="lab-rail-sec">
              <div className="lab-rail-sec-head">
                <span>快照锚点 ({activeCase.anchors.length})</span>
                <Tooltip title="在当前游标历元捕获新 .snap (快捷键 S)">
                  <button type="button" className="lab-rail-mini-btn" onClick={() => void handleCaptureAnchor()}>
                    <PushpinOutlined /> 打锚
                  </button>
                </Tooltip>
              </div>
              <div className="lab-anchor-list">
                {numberedAnchors.length === 0 ? (
                  <div className="lab-rail-empty">尚无快照锚点</div>
                ) : (
                  numberedAnchors.map(({ anchor: a, seq }) => {
                    const isUsed = activeBranch?.anchorId === a.id;
                    const boundBranches = activeCase.branches.filter((b) => b.anchorId === a.id);
                    const isManual =
                      Boolean(a.label) || a.id.startsWith('snap-chain-') || a.id.startsWith('demo-snap-');
                    const onSelectAnchor = () => {
                      if (!activeBranch) return;
                      // Always jump timeline to inspect the anchor by exact GPST; on trial branches mark it as
                      // start anchor without forcing an immediate IPSPOS run until user cuts or clicks「执行」.
                      if (activeBranch.isBaseline) {
                        jumpToAnchor(a);
                        return;
                      }
                      const nextAnchorId = isUsed ? null : a.id;
                      upsertCase({
                        ...activeCase,
                        branches: activeCase.branches.map((b) =>
                          b.id === activeBranch.id ? { ...b, anchorId: nextAnchorId } : b,
                        ),
                      });
                      jumpToAnchor(a);
                      if (desktop && !isDemoCase && !activeCase.anchorsStale) {
                        void labClient
                          .warmWorker({
                            caseId: activeCase.id,
                            anchorId: nextAnchorId,
                            maxEpochs: Math.min(windowSize, 180),
                          })
                          .catch(() => {});
                      }
                      message.info(
                        nextAnchorId
                          ? `已预设起跑锚点 #${seq} (${a.tow.toFixed(0)}s)，落刀或按「执行」生效`
                          : '已取消起跑锚点（将从窗口首历元起跑），按「执行」生效',
                      );
                    };
                    return (
                      <div
                        key={a.id}
                        role="button"
                        tabIndex={0}
                        className={`lab-anchor-item ${isUsed ? 'active' : ''}`}
                        title={`锚点 #${seq} · TOW ${a.tow.toFixed(0)}s${a.utc ? ` · UTC ${a.utc.slice(11, 19)}` : ''}${a.label ? ` · ${a.label}` : ''} (${a.file}) · 点击定位或设为起跑锚点`}
                        onClick={onSelectAnchor}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onSelectAnchor();
                          }
                        }}
                      >
                        <span className="lab-anchor-diamond">◆</span>
                        <span className="lab-anchor-main">
                          <b className="lab-anchor-seq">#{seq}</b> · {a.tow.toFixed(0)}s
                        </span>
                        {isManual && <span className="lab-anchor-tag">自打</span>}
                        <small>{(a.bytes / 1024).toFixed(0)}KB</small>
                        <span className="lab-anchor-del-wrap" onClick={(e) => e.stopPropagation()}>
                          {boundBranches.length > 0 ? (
                            <Popconfirm
                              title="清除正在使用的锚点？"
                              description={`分支 ${boundBranches.map((b) => b.name).join('、')} 将自动解绑该起跑锚点，并清理 .snap 文件。`}
                              okText="清除"
                              cancelText="取消"
                              okButtonProps={{ danger: true }}
                              onConfirm={() => void handleDeleteAnchor(a.id)}
                            >
                              <button
                                type="button"
                                className="lab-anchor-del"
                                aria-label="清除快照锚点"
                                title="清除快照锚点"
                              >
                                <CloseOutlined />
                              </button>
                            </Popconfirm>
                          ) : (
                            <Tooltip title="清除该快照锚点">
                              <button
                                type="button"
                                className="lab-anchor-del"
                                aria-label="清除快照锚点"
                                onClick={() => void handleDeleteAnchor(a.id)}
                              >
                                <CloseOutlined />
                              </button>
                            </Tooltip>
                          )}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            </section>

            {/* Active Surgical Cuts & Bidirectional Script */}
            <section className="lab-rail-sec lab-rail-cuts">
              <div className="lab-rail-sec-head">
                <span>干预规则 ({activeBranch?.rules.length ?? 0})</span>
                <Space size={4}>
                  <Popover
                    trigger="click"
                    placement="rightTop"
                    open={qMenuOpen}
                    onOpenChange={setQMenuOpen}
                    title="过程噪声 / 状态调控 (q_scale)"
                    content={
                      <div className="lab-q-popover">
                        <div className="lab-q-row">
                          <span className="lab-q-label">状态分组</span>
                          <div className="lab-q-pills">
                            {qGroups.map((g) => (
                              <Tooltip key={g.key} title={g.hint}>
                                <button
                                  type="button"
                                  className={effectiveQGroup === g.key ? 'active' : ''}
                                  onClick={() => setQGroup(g.key)}
                                >
                                  {g.label}
                                </button>
                              </Tooltip>
                            ))}
                          </div>
                        </div>
                        <div className="lab-q-row">
                          <span className="lab-q-label">方差倍率</span>
                          <div className="lab-q-pills">
                            {Q_SCALE_PRESETS.map((sc) => (
                              <button
                                key={sc}
                                type="button"
                                className={qScale === sc ? 'active' : ''}
                                onClick={() => setQScale(sc)}
                              >
                                ×{sc}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div className="lab-q-row">
                          <span className="lab-q-label">生效时段</span>
                          <div className="lab-q-pills">
                            <button
                              type="button"
                              className={qScope === 'range' ? 'active' : ''}
                              onClick={() => setQScope('range')}
                            >
                              {selectionRange ? '当前选区' : '游标起20s'}
                            </button>
                            <button
                              type="button"
                              className={qScope === 'onward' ? 'active' : ''}
                              onClick={() => setQScope('onward')}
                            >
                              游标起持续到底
                            </button>
                            <button
                              type="button"
                              className={qScope === 'all' ? 'active' : ''}
                              onClick={() => setQScope('all')}
                            >
                              全时段 *
                            </button>
                          </div>
                        </div>
                        <Button size="small" type="primary" block disabled={!epochs.length} onClick={handleAddQScale}>
                          添加 q_scale={effectiveQGroup}:{qScale}
                        </Button>
                        <div
                          className="lab-q-row"
                          style={{ marginTop: 6, paddingTop: 8, borderTop: '1px solid rgba(148,174,212,0.14)' }}
                        >
                          <span className="lab-q-label">协方差退化 (p_fade 单发脉冲)</span>
                          <div className="lab-q-pills">
                            {P_FADE_PRESETS.map((lam) => (
                              <button
                                key={lam}
                                type="button"
                                disabled={!epochs.length}
                                title={`在当前游标单发放大状态协方差 StateP *= ${lam}`}
                                onClick={() => {
                                  applyQuickCut({
                                    actionKey: 'p_fade',
                                    targets: [],
                                    rawValue: String(lam),
                                    note: `协方差退化 ×${lam}`,
                                  });
                                  setQMenuOpen(false);
                                }}
                              >
                                ×{lam}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div className="lab-q-row">
                          <span className="lab-q-label">AR 固定否决 (ar_veto)</span>
                          <div className="lab-q-pills">
                            <button
                              type="button"
                              disabled={!epochs.length}
                              title="在当前选区（或游标起 20s）单向否决 AR 固定，强退浮点解"
                              onClick={() => {
                                applyQuickCut({
                                  actionKey: 'ar_veto',
                                  targets: [],
                                  rawValue: '1',
                                  note: '否决 AR 固定',
                                });
                                setQMenuOpen(false);
                              }}
                            >
                              {selectionRange ? '当前选区否决 AR' : '游标起 20s 否决 AR'}
                            </button>
                          </div>
                        </div>
                        {modeActions.some((a) => a.key === 'reset_zwd' || a.key === 'r_trop') && (
                          <div className="lab-q-extra">
                            {modeActions
                              .filter((a) => a.key === 'reset_zwd' || a.key === 'r_trop')
                              .map((a) => (
                                <Button
                                  key={a.key}
                                  size="small"
                                  onClick={() => {
                                    applyQuickCut({
                                      actionKey: a.key,
                                      targets: [],
                                      rawValue: a.key === 'r_trop' ? '4' : '1',
                                      note: a.label,
                                    });
                                    setQMenuOpen(false);
                                  }}
                                >
                                  {a.label}
                                </Button>
                              ))}
                          </div>
                        )}
                      </div>
                    }
                  >
                    <button type="button" className="lab-rail-mini-btn">
                      <PlusOutlined /> 状态/Q
                    </button>
                  </Popover>
                  <button
                    type="button"
                    className={`lab-rail-mini-btn ${showScript ? 'active' : ''}`}
                    onClick={() => setShowScript((s) => !s)}
                  >
                    脚本
                  </button>
                  {activeBranch?.cliCommand && (
                    <Tooltip title="一键复制完整 IPSPOS 复现命令行（含 --load-snap / --patch）">
                      <button
                        type="button"
                        className="lab-rail-mini-btn icon-only"
                        aria-label="复制复现命令"
                        onClick={() => {
                          void navigator.clipboard?.writeText(activeBranch.cliCommand);
                          message.success('已复制完整 IPSPOS 复现命令行');
                        }}
                      >
                        <CopyOutlined />
                      </button>
                    </Tooltip>
                  )}
                  {(activeBranch?.rules.length ?? 0) > 0 && (
                    <Tooltip title="导出当前分支 --patch 规则文件 (.txt)">
                      <button
                        type="button"
                        className="lab-rail-mini-btn icon-only"
                        aria-label="导出 patch"
                        onClick={() => {
                          if (!activeCase || !activeBranch) return;
                          void exportText(
                            `${activeCase.name}-${activeBranch.id}.patch.txt`,
                            serializePatchRules(activeBranch.rules),
                            'text/plain;charset=utf-8',
                          );
                          message.success('已导出 .patch 规则脚本');
                        }}
                      >
                        <DownloadOutlined />
                      </button>
                    </Tooltip>
                  )}
                </Space>
              </div>

              {showScript ? (
                <div className="lab-script-box">
                  <Input.TextArea
                    value={scriptDraft}
                    onChange={(e) => setScriptDraft(e.target.value)}
                    autoSize={{ minRows: 5, maxRows: 10 }}
                    placeholder="2440:121138..121172 mask_obs=C25:0P"
                    className="lab-script-input"
                  />
                  {scriptErrors.length > 0 && <div className="lab-script-err">{scriptErrors[0]}</div>}
                  <Button
                    size="small"
                    type="primary"
                    block
                    onClick={() => {
                      const parsed = parsePatchText(scriptDraft);
                      if (parsed.errors.length > 0) {
                        setScriptErrors(parsed.errors.map((er) => `第 ${er.line} 行：${er.message}`));
                        return;
                      }
                      setScriptErrors([]);
                      void commitRules(parsed.rules, { immediate: true });
                    }}
                  >
                    应用脚本并重算
                  </Button>
                </div>
              ) : (
                <div className="lab-cut-list">
                  {!activeBranch?.rules.length ? (
                    <div className="lab-rail-empty">在右侧矩阵拖拽或选星按快捷键落刀</div>
                  ) : (
                    activeBranch.rules.map((r) => {
                      const def = actionByKey(r.actionKey);
                      const scaleVal = extractRuleScale(r);
                      return (
                        <div
                          key={r.id}
                          className={`lab-cut-row ${!r.enabled ? 'muted' : ''} ${selectedRuleId === r.id ? 'selected' : ''}`}
                          onClick={() => jumpToRule(r)}
                        >
                          <Checkbox
                            checked={r.enabled}
                            onChange={(e) => {
                              const next = activeBranch.rules.map((it) =>
                                it.id === r.id ? { ...it, enabled: e.target.checked } : it,
                              );
                              void commitRules(next);
                            }}
                          />
                          <span className="lab-cut-dot" style={{ background: def.color }} />
                          <Tooltip
                            placement="right"
                            title={
                              LEGACY_REMOVED_ACTIONS.has(r.actionKey)
                                ? `${r.actionKey} 已在 BetaV635 移除，建议删除并改用 r_code / mask_obs / ar_excl`
                                : `${def.label}：${r.value}`
                            }
                          >
                            <div className="lab-cut-info">
                              <strong>
                                {ruleShortCaption(r)}
                                {LEGACY_REMOVED_ACTIONS.has(r.actionKey) && (
                                  <Tag color="warning" style={{ marginLeft: 4, fontSize: 10, lineHeight: '14px' }}>
                                    已移除
                                  </Tag>
                                )}
                              </strong>
                              <small>
                                {r.windowKind === 'all'
                                  ? '全时段'
                                  : r.windowKind === 'ep'
                                    ? `ep ${r.startEp}${r.endEp === undefined ? '..end' : r.endEp !== r.startEp ? `..${r.endEp}` : ''}`
                                    : `${r.startTow?.toFixed(0)}${r.endTow === undefined ? '..end' : r.endTow !== r.startTow ? `..${r.endTow.toFixed(0)}s` : 's'}`}
                              </small>
                            </div>
                          </Tooltip>
                          {scaleVal !== null && (
                            <Popover
                              trigger="click"
                              placement="right"
                              open={railScaleRuleId === r.id}
                              onOpenChange={(open) => setRailScaleRuleId(open ? r.id : null)}
                              title={`调节倍率 · ${def.label}`}
                              content={
                                <RuleScalePicker
                                  rule={r}
                                  scaleVal={scaleVal}
                                  onApply={(nextScale) => {
                                    const next = activeBranch.rules.map((it) =>
                                      it.id === r.id ? replaceRuleScale(it, nextScale) : it,
                                    );
                                    void commitRules(next);
                                  }}
                                  onClose={() => setRailScaleRuleId(null)}
                                />
                              }
                            >
                              <button
                                type="button"
                                className="lab-scale-trigger"
                                title="点击弹出倍率调节"
                                onClick={(e) => e.stopPropagation()}
                              >
                                ×{scaleVal}
                              </button>
                            </Popover>
                          )}
                          <button
                            type="button"
                            className="lab-cut-del"
                            onClick={(e) => {
                              e.stopPropagation();
                              void commitRules(activeBranch.rules.filter((it) => it.id !== r.id));
                            }}
                          >
                            <CloseOutlined />
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </section>
          </aside>
        )}

        {/* Right Main 3-Band Synchronized Surgical Stage */}
        <div className="lab-stage">
          {activeCase ? (
            <>
              {minimapOverview &&
                (minimapOverview.totalEpochs > windowSize ||
                  activeCase.anchors.length > 0 ||
                  minimapOverview.totalEpochs > 60) && (
                  <MacroMinimap
                    overview={minimapOverview}
                    solvedSlice={minimapSolvedSlice}
                    anchors={activeCase.anchors}
                    windowStartIdx={minimapSolvedSlice ? minimapSolvedSlice.startIdx + windowStartIdx : windowStartIdx}
                    windowSize={
                      minimapSolvedSlice ? Math.min(activeOverview?.totalEpochs ?? windowSize, windowSize) : windowSize
                    }
                    loading={windowLoading}
                    onExpandFull={
                      minimapSolvedSlice && activeBranch && !activeBranch.isBaseline
                        ? () => {
                            setRunScope('full');
                            void triggerBranchRun(
                              activeCase,
                              activeBranch.id,
                              activeBranch.rules,
                              activeBranch.anchorId,
                              'full',
                            );
                          }
                        : undefined
                    }
                    onWindowChange={(nextGlobalStart, nextSize) => {
                      if (!minimapSolvedSlice || !activeBranch || activeBranch.isBaseline) {
                        handleWindowChange(nextGlobalStart, nextSize);
                        return;
                      }
                      const sz = nextSize ?? windowSize;
                      const nextEnd = nextGlobalStart + sz;
                      const { startIdx: sStart, endIdx: sEnd } = minimapSolvedSlice;
                      // 1) Inside currently solved partial slice → instant 0ms pan/zoom
                      if (nextGlobalStart >= sStart && nextEnd <= sEnd) {
                        handleWindowChange(nextGlobalStart - sStart, nextSize);
                        return;
                      }
                      // 2) Stretching right from inside/at the solved slice (e.g. clicking 180/300/600) → extend this trial forward via warm worker!
                      if (
                        nextGlobalStart >= sStart &&
                        nextGlobalStart < sEnd &&
                        nextEnd > sEnd &&
                        baselineOverview &&
                        !isDemoCase
                      ) {
                        if (nextSize !== undefined) setWindowSize(nextSize);
                        setWindowStartIdx(Math.max(0, nextGlobalStart - sStart));
                        const bPts = baselineOverview.points;
                        const targetPt = bPts.find((p) => p.endIdx >= nextEnd - 1) ?? bPts[bPts.length - 1];
                        const targetTow = targetPt?.tow ?? baselineBranch?.windowEndTow ?? null;
                        void triggerBranchRun(
                          activeCase,
                          activeBranch.id,
                          activeBranch.rules,
                          activeBranch.anchorId,
                          'local',
                          targetTow,
                        );
                        return;
                      }
                      // 3) Jumping to another anchor segment or distant region outside the partial slice → switch smoothly to Baseline at that exact viewport!
                      const maxBaseStart = Math.max(0, minimapOverview.totalEpochs - sz);
                      const clampedBaseStart = Math.max(0, Math.min(maxBaseStart, Math.round(nextGlobalStart)));
                      void selectBranch('baseline', { startIdx: clampedBaseStart, windowSize: sz });
                      message.info(
                        `已切至基线浏览 #${clampedBaseStart + 1}..${Math.min(minimapOverview.totalEpochs, clampedBaseStart + sz)}（${activeBranch.name} 保留在左侧，或点「算全段」扩展）`,
                      );
                    }}
                    onNotice={(txt) => message.info(txt)}
                  />
                )}
              <SurgicalTimeline
                mode={activeCase.mode}
                hasAtmoNet={hasAtmoNet}
                activeBranch={activeBranch}
                compareBranch={compareBranch}
                activeData={activeData}
                compareData={compareData}
                comparison={activeComparison}
                anchors={activeCase.anchors}
                rules={activeBranch?.rules ?? []}
                selectedRuleId={selectedRuleId}
                playheadIdx={clampedPlayhead}
                selectionRange={selectionRange}
                playing={playing}
                metric={timelineMetric}
                onMetricChange={setTimelineMetric}
                onPlayheadChange={setPlayheadIdx}
                onSelectionRangeChange={setSelectionRange}
                onTogglePlay={() => setPlaying((p) => !p)}
                onSelectRule={setSelectedRuleId}
                onUpdateRule={(updated) => {
                  if (!activeBranch) return;
                  void commitRules(activeBranch.rules.map((r) => (r.id === updated.id ? updated : r)));
                }}
                onToggleMuteRule={(id) => {
                  if (!activeBranch) return;
                  void commitRules(activeBranch.rules.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r)));
                }}
                onDeleteRule={(id) => {
                  if (!activeBranch) return;
                  void commitRules(activeBranch.rules.filter((r) => r.id !== id));
                }}
                onSelectAnchor={(anchorId) => {
                  if (!activeBranch) return;
                  const anc = activeCase.anchors.find((a) => a.id === anchorId);
                  if (activeBranch.isBaseline) {
                    if (anc) jumpToAnchor(anc);
                    return;
                  }
                  upsertCase({
                    ...activeCase,
                    branches: activeCase.branches.map((b) => (b.id === activeBranch.id ? { ...b, anchorId } : b)),
                  });
                  if (anc) jumpToAnchor(anc);
                  const seq = anc ? (anchorSeqMap.get(anc.id) ?? anc.idx) : null;
                  message.info(
                    anc
                      ? `已预设起跑锚点 #${seq} (${anc.tow.toFixed(0)}s)，落刀或按「执行」生效`
                      : '已取消起跑锚点，按「执行」生效',
                  );
                }}
                onCaptureAnchorAtPlayhead={() => void handleCaptureAnchor()}
                onJumpAnomaly={() => jumpToNextAnomaly(true)}
              />

              {/* Band 2: Actionable 4-Step Causal Chain Directly Beneath Scalpel Track */}
              <CausalStrip
                hasReference={Boolean(activeData?.hasReference)}
                activeEpoch={activeEpoch}
                compareEpoch={compareEpoch}
                activeDetail={epochDetail.active}
                compareDetail={epochDetail.compare}
                loading={epochDetail.loading}
                onStepClick={handleCausalStepClick}
              />

              {/* Band 3: Unified Full-Height Satellite Workbench (Matrix + Merged AR + Epoch CT + Skyplot) */}
              <SatelliteWorkbench
                mode={activeCase.mode}
                hasReference={Boolean(activeData?.hasReference)}
                hasAtmoNet={hasAtmoNet}
                activeData={activeData}
                compareData={compareData}
                rules={activeBranch?.rules ?? []}
                workbenchMode={workbenchMode}
                onWorkbenchModeChange={setWorkbenchMode}
                lens={matrixLens}
                onLensChange={setMatrixLens}
                diffMode={diffMode}
                onDiffModeChange={setDiffMode}
                ctTab={ctTab}
                onCtTabChange={setCtTab}
                skyplotOpen={skyplotOpen}
                onSkyplotOpenChange={setSkyplotOpen}
                arParOpen={arParOpen}
                onArParOpenChange={setArParOpen}
                focusSat={focusSat}
                onFocusSatChange={setFocusSat}
                onlySignificant={onlySignificant}
                onOnlySignificantChange={setOnlySignificant}
                playheadIdx={clampedPlayhead}
                selectionRange={selectionRange}
                selectedSats={selectedSats}
                selectedTargets={selectedTargets}
                onSelectedTargetsChange={setSelectedTargets}
                dismissCutSeq={dismissCutSeq}
                activeEpoch={activeEpoch}
                compareEpoch={compareEpoch}
                activeDetail={epochDetail.active}
                compareDetail={epochDetail.compare}
                detailLoading={epochDetail.loading}
                onPlayheadChange={setPlayheadIdx}
                onSelectionRangeChange={setSelectionRange}
                onSelectedSatsChange={setSelectedSats}
                onOpenSweep={() => setSweepOpen(true)}
                onOpenUlog={() => setUlogOpen(true)}
                onQuickCut={(params) => applyQuickCut(params)}
                onDirectCut={(actionKey, value, note) =>
                  applyQuickCut({ actionKey, targets: [], rawValue: value, note })
                }
              />
            </>
          ) : (
            <div className="lab-empty-stage">
              <ExperimentOutlined style={{ fontSize: 32, opacity: 0.45 }} />
              <p>拖入任意后处理 .opt 或打开内置演示案例，立即开始逐历元参数干预调试</p>
            </div>
          )}
        </div>
      </div>

      {/* Quick Case Setup / Rebuild Baseline Window Modal */}
      <Modal
        open={setupOpen}
        title={
          setupPurpose === 'rebuild'
            ? `调整基线窗口并重建 · ${activeCase?.name ?? ''}`
            : `载入实验台 · ${pendingOpt?.document.name ?? ''}`
        }
        okText={setupPurpose === 'rebuild' ? '按新窗口重建基线' : '建立基线并打锚点'}
        cancelText="取消"
        onCancel={() => setSetupOpen(false)}
        onOk={() => void confirmCreateCase()}
      >
        <div className="lab-setup-form">
          <p className="muted">
            为兼顾 24
            小时大文件与几十分钟动态实测：建议优先聚焦异常时间窗（秒级生成探针与锚点），也可按均匀间隔跑全时段。
          </p>
          <Space style={{ marginBottom: 12 }}>
            <Button
              size="small"
              type={winMode === 'window' ? 'primary' : 'default'}
              onClick={() => setWinMode('window')}
            >
              聚焦分析窗口（推荐）
            </Button>
            <Button size="small" type={winMode === 'full' ? 'primary' : 'default'} onClick={() => setWinMode('full')}>
              全时段基线 + 均匀锚点
            </Button>
          </Space>
          {winMode === 'full' && (
            <div className="lab-setup-full">
              <div className="lab-setup-full-label">快照锚点间隔（--snap-every，单次最多保留 24 个锚点）</div>
              <div className="lab-snap-presets">
                {SNAP_EVERY_PRESETS.map((p) => (
                  <button
                    key={p.sec}
                    type="button"
                    className={`lab-snap-preset ${winSnapEvery === p.sec ? 'active' : ''}`}
                    onClick={() => setWinSnapEvery(p.sec)}
                  >
                    <strong>{p.label}</strong>
                    <small>{p.hint}</small>
                  </button>
                ))}
              </div>
              <p className="muted" style={{ margin: '8px 0 0', fontSize: 11.5 }}>
                长时段全解算会自动启用全时段总览滑轨，每窗 1 Hz 精看 180~600 历元，后续落刀仅重算当前窗口附近。
              </p>
            </div>
          )}
          {winMode === 'window' && (
            <>
              <div className="lab-setup-grid">
                <label>
                  从首历元起最多求解历元数 (--max-epochs)
                  <InputNumber
                    min={30}
                    max={3600}
                    disabled={winStartTow !== null}
                    value={winMaxEpochs}
                    onChange={(v) => setWinMaxEpochs(v ?? 360)}
                    style={{ width: '100%' }}
                  />
                </label>
                <label>
                  GPST 周（可选）
                  <InputNumber
                    min={1}
                    value={winWeek}
                    onChange={(v) => setWinWeek(v)}
                    placeholder="留空自动"
                    style={{ width: '100%' }}
                  />
                </label>
                <label>
                  起始 TOW / s（可选）
                  <InputNumber
                    min={0}
                    max={604800}
                    value={winStartTow}
                    onChange={(v) => setWinStartTow(v)}
                    placeholder="留空从文件首历元"
                    style={{ width: '100%' }}
                  />
                </label>
                <label>
                  结束 TOW / s（可选）
                  <InputNumber
                    min={0}
                    max={604800}
                    value={winEndTow}
                    onChange={(v) => setWinEndTow(v)}
                    placeholder={winStartTow !== null ? '留空运行至文件末尾' : '留空按首历元上限'}
                    style={{ width: '100%' }}
                  />
                </label>
              </div>
              {winStartTow !== null && (
                <div className="lab-tow-quick">
                  <span>快捷设结束 TOW：</span>
                  {[60, 180, 360, 600].map((sec) => (
                    <button key={sec} type="button" onClick={() => setWinEndTow(Math.min(604800, winStartTow + sec))}>
                      +{sec}s
                    </button>
                  ))}
                  <small>指定起始 TOW 时不传递 --max-epochs，引擎将推进至结束 TOW（或文件末尾）</small>
                </div>
              )}
            </>
          )}
        </div>
      </Modal>

      {/* On-Demand High-Power Surgical Modals */}
      {activeCase && activeBranch && (
        <>
          <LabSweepModal
            open={sweepOpen}
            onClose={() => setSweepOpen(false)}
            activeCase={activeCase}
            activeBranch={activeBranch}
            activeData={activeData}
            epochs={epochs}
            playheadIdx={clampedPlayhead}
            selectionRange={selectionRange}
            selectedSats={selectedSats}
            isDemoCase={isDemoCase}
            onAdoptRule={(rule, forkNew) => void handleAdoptSweepRule(rule, forkNew)}
          />
          <LabBranchCompareModal
            open={compareModalOpen}
            onClose={() => setCompareModalOpen(false)}
            activeCase={activeCase}
            activeBranchId={activeBranch.id}
            compareBranchId={compareBranch?.id ?? 'baseline'}
            hasReference={Boolean(activeData?.hasReference)}
            isDemoCase={isDemoCase}
            getPairComparison={getPairComparison}
            onSelectBranch={(id) => void selectBranch(id)}
            onSelectCompare={(id) => void selectCompareBranch(id)}
          />
          <LabUlogModal
            open={ulogOpen}
            onClose={() => setUlogOpen(false)}
            activeCase={activeCase}
            activeBranch={activeBranch}
            epochs={epochs}
            playheadIdx={clampedPlayhead}
            selectionRange={selectionRange}
            isDemoCase={isDemoCase}
          />
        </>
      )}

      {/* Reference Truth ECEF Coordinates Editor */}
      <Modal
        open={refModalOpen}
        title="设置 / 修改参考真值坐标 (ECEF XYZ, m)"
        width={480}
        onCancel={() => setRefModalOpen(false)}
        footer={
          <Space>
            <Button
              size="small"
              onClick={() => {
                const fixedPts = epochs.filter((e) => e.sol >= 7 && e.xyz).map((e) => e.xyz!);
                const pool = fixedPts.length > 0 ? fixedPts : epochs.filter((e) => e.xyz).map((e) => e.xyz!);
                if (!pool.length) {
                  message.warning('当前窗口暂无可用坐标');
                  return;
                }
                const mean: [number, number, number] = [0, 1, 2].map(
                  (k) => pool.reduce((s, p) => s + p[k], 0) / pool.length,
                ) as [number, number, number];
                setRefDraft(mean.map((v) => v.toFixed(4)).join(', '));
              }}
            >
              取当前{epochs.some((e) => e.sol >= 7 && e.xyz) ? '固定解' : '历元'}均值
            </Button>
            {activeCase?.referenceXyz && (
              <Button size="small" danger onClick={() => void handleSaveReferenceXyz(null)}>
                清除真值
              </Button>
            )}
            <Button
              size="small"
              type="primary"
              onClick={() => {
                const nums = refDraft
                  .trim()
                  .split(/[\s,;]+/)
                  .filter(Boolean)
                  .map(Number);
                if (nums.length !== 3 || nums.some((n) => !Number.isFinite(n))) {
                  message.warning('请输入 3 个以空格或逗号分隔的 ECEF 坐标数值 (X, Y, Z)');
                  return;
                }
                void handleSaveReferenceXyz([nums[0], nums[1], nums[2]]);
              }}
            >
              保存并重算 ENU
            </Button>
          </Space>
        }
      >
        <div className="lab-ref-form">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              padding: '9px 12px',
              marginBottom: 12,
              borderRadius: 9,
              border: '1px solid rgba(56, 217, 169, 0.28)',
              background: 'rgba(16, 40, 38, 0.35)',
            }}
          >
            <div style={{ fontSize: 12, color: '#cfe7e0' }}>
              <strong>动态车载/机载实测？</strong>
              <div style={{ fontSize: 11.5, color: '#8faac2' }}>
                支持绑定 HW_TRJ (.ref) / RTKLIB (.pos) / NMEA / IPSPOS (.log) / 自定义 CSV 真值轨迹
              </div>
            </div>
            <Button
              size="small"
              type="primary"
              ghost
              icon={<AimOutlined />}
              onClick={() => {
                setRefModalOpen(false);
                setTruthModalOpen(true);
              }}
            >
              导入动态真值
            </Button>
          </div>
          <p className="muted" style={{ marginTop: 0, fontSize: 12 }}>
            静态测站可直接输入已知 ECEF 坐标（米），实验台将立刻解锁 3D / E·N·U 三轴误差波形与同窗定位精度对比。
          </p>
          <Input
            value={refDraft}
            onChange={(e) => setRefDraft(e.target.value)}
            placeholder="例如：-2270777.0200, 5007681.5300, 3221423.5600"
          />
        </div>
      </Modal>

      <ReferenceTruthModal
        open={truthModalOpen}
        title={`实验台动态轨迹真值 · ${activeCase?.name ?? ''}`}
        initialConfig={activeCase?.referenceTruth ?? null}
        defaultFallbackDateUtc={epochs[0]?.utc ? epochs[0].utc.slice(0, 10) : null}
        onCancel={() => setTruthModalOpen(false)}
        onApply={(cfg, summary) => void handleSaveReferenceTruth(cfg, summary)}
        onClear={() => void handleSaveReferenceTruth(null)}
      />

      {/* Standard Lab Report Modal (标准实验报告打印与导出) */}
      <Modal
        open={reportOpen}
        title="标准实验报告"
        width={760}
        onCancel={() => setReportOpen(false)}
        footer={
          <Space>
            {activeBranch?.cliCommand && (
              <Button
                icon={<CopyOutlined />}
                onClick={async () => {
                  await navigator.clipboard.writeText(activeBranch.cliCommand);
                  message.success('已复制复现命令行');
                }}
              >
                复制复现 CLI
              </Button>
            )}
            <Button
              icon={<DownloadOutlined />}
              onClick={async () => {
                if (!activeCase) return;
                await exportText(`lab-report-${activeCase.name}.md`, medicalMarkdown, 'text/markdown;charset=utf-8');
                message.success('实验报告 Markdown 已导出');
              }}
            >
              导出 Markdown
            </Button>
            <Button type="primary" icon={<PrinterOutlined />} onClick={printMedicalChart}>
              打印报告
            </Button>
          </Space>
        }
      >
        <pre className="lab-report-preview">{medicalMarkdown}</pre>
      </Modal>
    </div>
  );
}
