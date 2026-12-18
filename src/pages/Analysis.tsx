import capacity from '../../contracts/capacity.json';
import { SequenceSwitcher } from '../components/SequenceSwitcher';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  App,
  Alert,
  Button,
  Checkbox,
  Collapse,
  Input,
  InputNumber,
  Modal,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Segmented,
  Tooltip,
} from 'antd';
import {
  AimOutlined,
  ClockCircleOutlined,
  DownloadOutlined,
  ExpandOutlined,
  ExperimentOutlined,
  FolderOpenOutlined,
  HistoryOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import {
  TRUTH_FORMAT_LABELS,
  type EvaluateTruthResponse,
  type LabLaunchIntent,
  type ResultEntry,
  type TruthSourceConfig,
  type TruthTrajectorySummary,
} from '../../contracts';
import {
  buildAnalysis,
  resultGroupKey,
  diagnosticEvents,
  format,
  validReference,
  xyzFromEnu,
  type Cohort,
  type Motion,
} from '../analysis';
import { exportText, exportPng, isDesktop, pickPath } from '../services/files';
import { useEngine, workbenchEngine } from '../services/native-engine';
import {
  clearSinexReference,
  formatReferenceXyz,
  loadSinexReferenceFile,
  matchStationReference,
  useStationReferenceStore,
} from '../services/station-reference';
import { readStored, writeStored } from '../services/storage';
import { useFileDrop } from '../services/file-drop';
import { isOptPath } from '../services/input-schema';
import { CompareChart } from '../components/Charts';
import { isThinned } from '../components/decimate';
import { CrosshairBus, CrosshairContext, DetailContext, type Detail } from '../components/detail-context';
import { DiagnosticChart } from '../components/DiagnosticChart';
import { ProductTimeline } from '../components/ProductTimeline';
import { Metric, NoData, PageHeading, Panel } from '../components/common';
import { analysisReport } from '../services/analysis-report';
import { solverMode, diagnosticCohort, geometryDiagnostics, diagnosticsCsv } from '../diagnostics';
import { AtmosphereDiagnostics } from '../components/AtmosphereDiagnostics';
import {
  ObservationDiagnostics,
  AmbiguityDiagnostics,
  BaseDiagnostics,
  VelocityDiagnostics,
  DataSources,
  EpochInspector,
} from '../components/SolverDiagnostics';
import { fileColors } from '../components/chart-data';
import ReferenceTruthModal, { TruthAlignStatsBar } from '../components/ReferenceTruthModal';
import { referenceTruthClient } from '../services/reference-truth';
import '../analysis.css';
import { chartInteractionHint } from '../components/chart-theme';
import { utcRangeSummary } from '../time';

type Settings = {
  referenceText: string;
  useReference: boolean;
  useDynamicTruth?: boolean;
  dynamicTruth?: TruthSourceConfig | null;
  motion: Motion;
  horizontal?: number;
  vertical?: number;
  hold?: number;
};
type Meta = { name?: string; group?: string };
const utcValue = (value: number) => (Number.isFinite(value) ? new Date(value).toISOString().slice(0, 23) : '');
const parseUtc = (s: string) => {
  if (!s) return undefined;
  const ms = Date.parse(s + 'Z');
  return Number.isFinite(ms) ? ms : undefined;
};
const time = (s: string | undefined | null) => (s ? s.replace('T', ' ').replace('Z', '') : '—');
function Analysis({
  selected,
  onSelected,
  onOpenLab,
  incomingTruth,
  onConsumeIncomingTruth,
  browseOrder,
  onBrowse,
  onExitBrowse,
}: {
  selected: string[];
  onSelected: (ids: string[]) => void;
  onOpenLab?: (intent: LabLaunchIntent) => void;
  incomingTruth?: TruthSourceConfig | null;
  onConsumeIncomingTruth?: () => void;
  browseOrder?: string[];
  onBrowse?: (id: string) => void;
  onExitBrowse?: () => void;
}) {
  const results = useEngine((s) => s.results);
  const { message } = App.useApp();
  const [paths, setPaths] = useState('');
  const [busy, setBusy] = useState(false);
  const [catalog, setCatalog] = useState<ResultEntry[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [tab, setTab] = useState(browseOrder ? 'position' : 'overview');
  const [revision, setRevision] = useState(0);
  const [meta, setMeta] = useState<Record<string, Meta>>(() => readStored('analysisMeta', {}));
  const [group, setGroup] = useState('');
  const [baseline, setBaseline] = useState('');
  const [cohort, setCohort] = useState<Cohort>('own');
  const [onlyDifferences, setOnlyDifferences] = useState(true);
  const [productComponent, setProductComponent] = useState('orbit');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [preferences, setPreferences] = useState<Record<string, Settings>>(() => readStored('analysisPreferences', {}));
  const [modeChoice, setModeChoice] = useState('PPP');
  const [detail, setDetail] = useState<Detail>('auto');
  const [inspectAt, setInspectAt] = useState<number | null>(null);
  const [positionSection, setPositionSection] = useState('position');
  const [observationSection, setObservationSection] = useState('support');
  const [showImportBar, setShowImportBar] = useState(false);
  const [truthModalOpen, setTruthModalOpen] = useState(false);
  const [truthBusy, setTruthBusy] = useState(false);
  const [truthError, setTruthError] = useState<string | null>(null);
  const [truthEvalMap, setTruthEvalMap] = useState<Record<string, EvaluateTruthResponse>>({});
  const [syncCrosshair, setSyncCrosshair] = useState(() => Boolean(readStored('syncCrosshair', false)));
  const [crosshairBus] = useState(() => new CrosshairBus(Boolean(readStored('syncCrosshair', false))));
  const toggleCrosshair = (checked: boolean) => {
    setSyncCrosshair(checked);
    crosshairBus.setEnabled(checked);
    writeStored('syncCrosshair', checked);
  };
  const browseOptions = useMemo(() => {
    if (!browseOrder) return [];
    const available = new Map(results.map((result) => [result.id, result]));
    return browseOrder.flatMap((id) => {
      const result = available.get(id);
      return result ? [{ value: id, label: meta[id]?.name || result.name }] : [];
    });
  }, [browseOrder, results, meta]);
  const navigateResults = (id: string) => {
    setStart('');
    setEnd('');
    setInspectAt(null);
    onBrowse?.(id);
  };
  const picked = useMemo(
    () => results.filter((r) => selected.slice(0, capacity.comparisonResults).includes(r.id)),
    [results, selected],
  );
  const chosen = useMemo(
    () =>
      picked.map((r) => ({
        ...r,
        name: meta[r.id]?.name || r.name,
        station: meta[r.id]?.group || r.station || '未指定测站',
      })),
    [picked, meta],
  );
  const groups = [...new Set(chosen.map(resultGroupKey))];
  const currentGroup = groups.includes(group) ? group : (groups[0] ?? '');
  const active = useMemo(() => chosen.filter((r) => resultGroupKey(r) === currentGroup), [chosen, currentGroup]);
  const baselineId = active.some((r) => r.id === baseline) ? baseline : (active[0]?.id ?? '');
  const settings: Settings = preferences[currentGroup] ?? {
    referenceText: active.find((r) => r.referenceKind === 'configured')?.referenceXyz?.join(', ') ?? '',
    useReference: false,
    motion: 'unknown',
  };
  const updateSettings = (patch: Partial<Settings>) => {
    const next = { ...preferences, [currentGroup]: { ...settings, ...patch } };
    setPreferences(next);
    writeStored('analysisPreferences', next);
  };
  useEffect(() => {
    if (!incomingTruth || !currentGroup) return;
    onConsumeIncomingTruth?.();
    setPreferences((prev) => {
      const cur = prev[currentGroup] ?? {
        referenceText: '',
        useReference: false,
        motion: 'dynamic' as Motion,
      };
      const next = {
        ...prev,
        [currentGroup]: {
          ...cur,
          useDynamicTruth: true,
          dynamicTruth: incomingTruth,
          useReference: false,
          motion: 'dynamic' as Motion,
          horizontal: cur.horizontal ?? 0.1,
          vertical: cur.vertical ?? 0.2,
          hold: cur.hold ?? 60,
        },
      };
      writeStored('analysisPreferences', next);
      return next;
    });
    message.success('已自动继承后处理绑定的动态轨迹真值');
  }, [incomingTruth, currentGroup, onConsumeIncomingTruth, message]);
  const reference = useMemo(
    () => (settings.useReference ? validReference(settings.referenceText) : null),
    [settings.useReference, settings.referenceText],
  );
  const { igsStations, sinex } = useStationReferenceStore();
  const matchedStation = useMemo(() => {
    if (!active.length) return null;
    const hints = active.flatMap((r) => [r.station, r.name, r.logPath, r.analysisConfig?.GNSS_RoveFile]);
    return matchStationReference(hints, igsStations, sinex);
  }, [active, igsStations, sinex]);
  const applyStationReference = (xyz: [number, number, number], label: string) => {
    updateSettings({
      referenceText: formatReferenceXyz(xyz, 4),
      useReference: true,
      motion: settings.motion === 'unknown' ? 'static' : settings.motion,
      horizontal: settings.horizontal ?? 0.1,
      vertical: settings.vertical ?? 0.2,
      hold: settings.hold ?? 60,
    });
    message.success(`已填入 ${label} 参考坐标并启用真实误差/收敛评估`);
  };
  const importSinexFile = async () => {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const picked = await open({
        multiple: false,
        filters: [{ name: 'IGS SINEX 坐标解', extensions: ['snx', 'SNX', 'gz'] }],
      });
      const file = Array.isArray(picked) ? picked[0] : picked;
      if (!file) return;
      const cat = await loadSinexReferenceFile(file);
      const hints = active.flatMap((r) => [r.station, r.name, r.logPath, r.analysisConfig?.GNSS_RoveFile]);
      const autoMatch = matchStationReference(hints, igsStations, cat);
      if (autoMatch && autoMatch.source === 'sinex') {
        applyStationReference(autoMatch.xyz, `${autoMatch.code} · ${autoMatch.sourceLabel}`);
      } else {
        message.success(`已载入 SINEX 真值文件 ${cat.fileName}（共 ${cat.count} 个测站）`);
      }
    } catch (e) {
      message.error(String(e));
    }
  };
  const stationPickerOptions = useMemo(() => {
    const seen = new Set<string>();
    const opts: { value: string; label: string; xyz: [number, number, number]; sourceLabel: string }[] = [];
    if (sinex) {
      for (const s of Object.values(sinex.stations)) {
        seen.add(s.code);
        opts.push({
          value: `SINEX:${s.code}`,
          label: `[SINEX] ${s.code}${s.domes ? ` (${s.domes})` : ''}`,
          xyz: s.xyz,
          sourceLabel: `${s.code} · SINEX (${sinex.fileName})`,
        });
      }
    }
    for (const s of igsStations) {
      if (!s.xyz || seen.has(s.code)) continue;
      opts.push({
        value: `IGS:${s.id}`,
        label: `[IGS] ${s.id} · ${s.countryName}`,
        xyz: s.xyz,
        sourceLabel: `${s.id} · IGS 站表`,
      });
    }
    return opts;
  }, [igsStations, sinex]);
  const live = active.some((r) => r.isLiveCache);
  const dynamicTruthActive = Boolean(!live && settings.useDynamicTruth && settings.dynamicTruth?.path);
  const dynamicTruthKey = useMemo(
    () => (dynamicTruthActive && settings.dynamicTruth ? JSON.stringify(settings.dynamicTruth) : ''),
    [dynamicTruthActive, settings.dynamicTruth],
  );

  // Evaluate bound dynamic kinematic truth against each post-processing result in Rust (cached per result+config).
  useEffect(() => {
    if (!dynamicTruthActive || !settings.dynamicTruth || !isDesktop() || active.length === 0) {
      setTruthError(null);
      return;
    }
    const source = settings.dynamicTruth;
    const missing = active.filter((r) => !truthEvalMap[`${r.id}::${dynamicTruthKey}::${r.epochs.length}`]);
    if (!missing.length) return;

    let cancelled = false;
    setTruthBusy(true);
    setTruthError(null);

    void Promise.all(
      missing.map(async (r) => {
        const n = r.epochs.length;
        const weeks = new Array<number>(n);
        const tows = new Array<number>(n);
        const xs = new Array<number>(n);
        const ys = new Array<number>(n);
        const zs = new Array<number>(n);
        for (let i = 0; i < n; i++) {
          const ep = r.epochs[i];
          weeks[i] = ep.gpsWeek ?? 0;
          tows[i] = ep.tow ?? 0;
          xs[i] = ep.x ?? Number.NaN;
          ys[i] = ep.y ?? Number.NaN;
          zs[i] = ep.z ?? Number.NaN;
        }
        const resp = await referenceTruthClient.evaluate({ source, weeks, tows, xs, ys, zs });
        return [`${r.id}::${dynamicTruthKey}::${r.epochs.length}`, resp] as const;
      }),
    )
      .then((entries) => {
        if (cancelled) return;
        setTruthEvalMap((prev) => {
          const next = { ...prev };
          for (const [k, v] of entries) next[k] = v;
          return next;
        });
      })
      .catch((e) => {
        if (!cancelled) setTruthError(String(e));
      })
      .finally(() => {
        if (!cancelled) setTruthBusy(false);
      });

    return () => {
      cancelled = true;
    };
  }, [dynamicTruthActive, settings.dynamicTruth, dynamicTruthKey, active, truthEvalMap]);

  const primaryTruthEval = useMemo(() => {
    if (!dynamicTruthActive || !dynamicTruthKey) return null;
    const base = active.find((r) => r.id === baselineId) ?? active[0];
    if (!base) return null;
    return truthEvalMap[`${base.id}::${dynamicTruthKey}::${base.epochs.length}`] ?? null;
  }, [dynamicTruthActive, dynamicTruthKey, active, baselineId, truthEvalMap]);

  // Project active results onto per-epoch dynamic truth ENU (unmatched epochs use NaN so RMS never dilutes with 0).
  // When dynamic truth is inactive, returns `active` directly to preserve WeakMap/memo identity.
  const evaluatedActive = useMemo(() => {
    if (!dynamicTruthActive || !dynamicTruthKey) return active;
    let anyApplied = false;
    const next = active.map((r) => {
      const resp = truthEvalMap[`${r.id}::${dynamicTruthKey}::${r.epochs.length}`];
      if (!resp || resp.status.length !== r.epochs.length) return r;
      anyApplied = true;
      return {
        ...r,
        epochs: r.epochs.map((ep, i) =>
          resp.status[i] > 0
            ? { ...ep, e: resp.e[i], n: resp.n[i], u: resp.u[i] }
            : { ...ep, e: Number.NaN, n: Number.NaN, u: Number.NaN },
        ),
      };
    });
    return anyApplied ? next : active;
  }, [active, dynamicTruthActive, dynamicTruthKey, truthEvalMap]);

  const dynamicTruthReady = dynamicTruthActive && evaluatedActive !== active;
  const referenceLabel = dynamicTruthReady ? '动态轨迹真值误差' : reference ? '独立参考误差' : '共用原点相对位置';
  const defaultFallbackDateUtc = useMemo(() => {
    const t = active[0]?.epochs[0]?.time;
    return t && t.length >= 10 ? t.slice(0, 10) : null;
  }, [active]);
  // Realtime buffers (≤ 3600 epochs) are always drawn in full; the switch appears only for long results.
  const long = active.some((r) => isThinned(r.epochs.length) || isThinned(r.diagnostics?.length ?? 0));
  const following = live && !start && !end;
  const bounds = useMemo(
    () =>
      active
        .flatMap((r) => {
          const diagnostics = (r.diagnostics ?? []).filter((m) => typeof m.Obs === 'number' && m.Obs > 0);
          return [
            ...(r.epochs.length ? [Date.parse(r.epochs[0].time), Date.parse(r.epochs.at(-1)!.time)] : []),
            ...(r.isLiveCache && diagnostics.length
              ? [Date.parse(diagnostics[0].time), Date.parse(diagnostics.at(-1)!.time)]
              : []),
          ];
        })
        .filter(Number.isFinite),
    [active],
  );
  const min = bounds.length ? Math.min(...bounds) : undefined,
    max = bounds.length ? Math.max(...bounds) : undefined;
  const range = useMemo(() => ({ start: parseUtc(start) ?? min, end: parseUtc(end) ?? max }), [start, end, min, max]);
  const invalidRange = range.start !== undefined && range.end !== undefined && range.start > range.end;

  const analysis = useMemo(
    () =>
      buildAnalysis(evaluatedActive, {
        window: invalidRange ? { start: 1, end: 0 } : range,
        cohort,
        baselineId,
        reference: dynamicTruthReady ? null : reference,
        dynamicReference: dynamicTruthReady,
        motion: settings.motion,
        horizontal: settings.horizontal,
        vertical: settings.vertical,
        hold: settings.hold,
      }),
    [
      evaluatedActive,
      range,
      cohort,
      baselineId,
      reference,
      dynamicTruthReady,
      settings.motion,
      settings.horizontal,
      settings.vertical,
      settings.hold,
      invalidRange,
    ],
  );
  const onTimeRange = useCallback((a: number, b: number) => {
    setStart(utcValue(a));
    setEnd(utcValue(b));
  }, []);
  const restoreFullRange = useCallback(() => {
    setStart('');
    setEnd('');
    setRevision((r) => r + 1);
  }, []);
  const isCustomRange = Boolean(start || end);
  const startInputValue = start || (min !== undefined ? utcValue(min) : '');
  const endInputValue = end || (max !== undefined ? utcValue(max) : '');
  const compactSpan = useMemo(() => {
    if (range.start === undefined || range.end === undefined || range.end < range.start) return '';
    const totalSec = Math.round((range.end - range.start) / 1000);
    const d = Math.floor(totalSec / 86400);
    const h = Math.floor((totalSec % 86400) / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (d > 0) return `${d}d ${h}h ${m}m`;
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
    if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
    return `${s}s`;
  }, [range.start, range.end]);
  const fullRangeTitle = live ? '恢复实时跟随' : '恢复全时段';
  const enuTimebarKey = `${startInputValue}|${endInputValue}|${isCustomRange}|${live}|${compactSpan}`;
  const enuTimebar = (
    <div className={`analysis-time-pill${isCustomRange ? ' is-trimmed' : ''}`} role="group" aria-label="快捷时间窗调整">
      <Tooltip title="分析时间窗 (UTC)，与上方分析条件双向联动">
        <span className="analysis-time-pill-icon">
          <ClockCircleOutlined />
        </span>
      </Tooltip>
      <Tooltip title="开始时间 (UTC)">
        <label className="analysis-time-pill-field">
          <svg className="analysis-timebar-glyph" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M3 3v10M6.5 8h6.5M10 5l3 3-3 3"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <input
            aria-label="快捷分析开始 UTC"
            type="datetime-local"
            step="0.001"
            value={startInputValue}
            onChange={(e) => setStart(e.target.value)}
          />
        </label>
      </Tooltip>
      <span className="analysis-timebar-sep" aria-hidden="true">
        →
      </span>
      <Tooltip title="结束时间 (UTC)">
        <label className="analysis-time-pill-field">
          <svg className="analysis-timebar-glyph" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M13 3v10M9.5 8H3M6 5L3 8l3 3"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <input
            aria-label="快捷分析结束 UTC"
            type="datetime-local"
            step="0.001"
            value={endInputValue}
            onChange={(e) => setEnd(e.target.value)}
          />
        </label>
      </Tooltip>
      {compactSpan && (
        <Tooltip title={utcRangeSummary(range.start, range.end)}>
          <span className={`analysis-timebar-span${isCustomRange ? ' is-trimmed' : ''}`}>{compactSpan}</span>
        </Tooltip>
      )}
    </div>
  );
  const modes = [...new Set(active.map(solverMode))].filter((m) => m === 'PPP' || m === 'RTK');
  const diagnosticMode = modes.includes(modeChoice as 'PPP' | 'RTK') ? modeChoice : modes[0];
  const diagnosticResults = useMemo(
    () =>
      diagnosticCohort(
        analysis.projected
          .map((r, i) => ({ ...r, color: fileColors[i % fileColors.length] }))
          .filter((r) => solverMode(r) === diagnosticMode),
        cohort,
      ),
    [analysis.projected, diagnosticMode, cohort],
  );
  const diagnosticProps = { results: diagnosticResults, timeDomain: range, onTimeRange, onInspect: setInspectAt };
  const selectedKey = selected.join('|');
  useEffect(() => {
    setInspectAt(null);
  }, [currentGroup, diagnosticMode, selectedKey]);
  useEffect(() => {
    if (diagnosticMode === 'RTK' && ['atmosphere', 'products'].includes(tab)) setTab('base');
    if (diagnosticMode === 'PPP' && ['base', 'sources'].includes(tab)) setTab('atmosphere');
  }, [diagnosticMode, tab]);
  const jump = (at: string, until?: string) => {
    onTimeRange(
      Math.max(min ?? -Infinity, Date.parse(at) - 30000),
      Math.min(max ?? Infinity, Date.parse(until ?? at) + 30000),
    );
    setTab('position');
    setPositionSection('position');
  };
  const importPaths = async (list: string[]) => {
    setBusy(true);
    try {
      const resolved: string[] = [];
      for (const path of list) {
        const candidates = await invoke<string[]>('analysis_candidates', { path });
        if (candidates.length < 2) {
          resolved.push(candidates[0] ?? path);
          continue;
        }
        const chosen = await new Promise<string[] | null>((resolve) => {
          let selection: string[] = [];
          Modal.confirm({
            title: '目录中有多个有效结果，请选择',
            width: 850,
            content: (
              <Select
                mode="multiple"
                style={{ width: '100%' }}
                placeholder="选择需要导入的日志"
                options={candidates.map((value) => ({ value, label: value }))}
                onChange={(v) => {
                  selection = v;
                }}
              />
            ),
            onOk: () => {
              if (!selection.length) return Promise.reject(new Error('请选择结果'));
              resolve(selection);
            },
            onCancel: () => resolve(null),
          });
        });
        if (chosen === null) return;
        resolved.push(...chosen);
      }
      const ids = await workbenchEngine.importResults([...new Set(resolved)]);
      onSelected(ids.slice(0, capacity.comparisonResults));
      setStart('');
      setEnd('');
      message.success(
        `已载入 ${ids.length} 个结果，原始文件未修改${ids.length > capacity.comparisonResults ? `；已选前 ${capacity.comparisonResults} 个，其余可切换查看` : ``}`,
      );
    } catch (e) {
      message.error(String(e));
    } finally {
      setBusy(false);
    }
  };
  // Any page area accepts result logs or session folders; non-Log=5 files get the import error text.
  const { ref: dropRef, dragging } = useFileDrop<HTMLDivElement>({
    accepts: (p) => !isOptPath(p),
    onDrop: importPaths,
    multiple: true,
    priority: 5,
    enabled: !busy,
    hint: '请拖入 IPSPOS Log=5 结果日志（.log）或会话目录',
  });
  const openHistory = async () => {
    try {
      setCatalog(await invoke<ResultEntry[]>('analysis_catalog'));
      setHistoryOpen(true);
    } catch (e) {
      message.error(String(e));
    }
  };
  const events = useMemo(
    () =>
      analysis.rows
        .flatMap((r) =>
          [...r.continuity.events, ...diagnosticEvents(r.diagnostics)].map((e) => ({
            ...e,
            id: r.id + e.id,
            name: r.name,
          })),
        )
        .sort((a, b) => a.time.localeCompare(b.time)),
    [analysis.rows],
  );
  const chartResults = useMemo(
    () =>
      analysis.projected.map((r) => {
        const row = analysis.rows.find((entry) => entry.id === r.id);
        const means = row?.axes.map((axis) => axis.mean ?? NaN);
        const ref = r.referenceXyz;
        const meanXyz =
          means?.every(Number.isFinite) && ref?.length === 3 && ref.every(Number.isFinite) && Math.hypot(...ref) > 1e6
            ? xyzFromEnu(means, ref)
            : undefined;
        return { ...r, epochs: row?.samples ?? [], meanXyz };
      }),
    [analysis.projected, analysis.rows],
  );
  const exportImage = async () => {
    try {
      const canvas = Array.from(document.querySelectorAll<HTMLCanvasElement>('.analysis-page canvas')).find(
        (c) => c.getBoundingClientRect().width > 0 && c.getBoundingClientRect().height > 0,
      );
      if (!canvas) throw new Error('请先切换到含图表的页签');
      await exportPng('findyou-chart.png', canvas.toDataURL('image/png'));
    } catch (e) {
      message.error(String(e));
    }
  };
  const metricCsv = () =>
    '\uFEFF名称,测站,坐标口径,样本数,E_RMS_m,N_RMS_m,U_RMS_m,E_STD_m,N_STD_m,U_STD_m,水平_P95_m,三维_P95_m,固定率_carrierSolution,输出覆盖率\r\n' +
    analysis.rows
      .map((r) =>
        [
          r.name,
          r.station,
          referenceLabel,
          r.n,
          ...r.axes.map((a) => a.rms),
          ...r.axes.map((a) => a.std),
          r.horizontal.p95,
          r.spatial.p95,
          r.fixedRate,
          r.coverage,
        ]
          .map((v) => `"${String(v ?? '').replaceAll('"', '""')}"`)
          .join(','),
      )
      .join('\r\n');
  const exportMetrics = async () => {
    try {
      if (await exportText('findyou-metrics.csv', metricCsv(), 'text/csv;charset=utf-8')) message.success('指标已导出');
    } catch (e) {
      message.error(String(e));
    }
  };
  const exportReport = async () => {
    try {
      await exportText(
        'findyou-analysis.html',
        analysisReport(analysis, { reference, referenceLabel, settings, cohort, range, baselineId, events }),
        'text/html',
      );
    } catch (e) {
      message.error(String(e));
    }
  };
  const exportEpochs = async () => {
    try {
      await exportText(
        'findyou-diagnostics.csv',
        diagnosticsCsv(diagnosticResults.map(geometryDiagnostics)),
        'text/csv;charset=utf-8',
      );
    } catch (e) {
      message.error(String(e));
    }
  };
  const diagnosticPanel = (title: string, fields: string[], unit = '', valueScale = 1, logarithmic = false) => (
    <Panel title={title}>
      <DiagnosticChart
        datasets={diagnosticResults}
        fields={fields}
        label={title}
        unit={unit}
        valueScale={valueScale}
        logarithmic={logarithmic}
        onTimeRange={onTimeRange}
        timeDomain={range}
        onInspect={setInspectAt}
      />
    </Panel>
  );
  const statsTable = (
    <Table
      size="small"
      rowKey="id"
      pagination={false}
      dataSource={analysis.rows}
      scroll={{ x: 1250 }}
      locale={{ emptyText: '选择结果后显示统计指标' }}
      columns={[
        { title: '方案', dataIndex: 'name', fixed: 'left', width: 170, render: (v: string) => <strong>{v}</strong> },
        { title: '样本 / 有效输出', render: (_, r) => `${r.n} / ${r.valid}` },
        ...(['E', 'N', 'U'] as const).map((k, i) => ({
          title: `${k} RMS / m`,
          render: (_: unknown, r: (typeof analysis.rows)[number]) => format(r.axes[i].rms),
        })),
        { title: '水平 P95 / m', render: (_, r) => format(r.horizontal.p95) },
        { title: '三维 P95 / m', render: (_, r) => format(r.spatial.p95) },
        {
          title: '固定 / 载波解',
          render: (_, r) =>
            `${r.arEnabled ? format(r.fixedRate === null ? null : r.fixedRate * 100, 2) + '% (' + r.fixed + '/' + r.carrier + ')' : 'AR 关闭'}`,
        },
        { title: '输出覆盖', render: (_, r) => `${format(r.coverage === null ? null : r.coverage * 100, 2)}%` },
        { title: '公共分母缺输出', dataIndex: 'missing' },
      ]}
    />
  );

  const overview = (
    <>
      <div className="metrics metrics-four">
        <Metric label="分析方案" value={analysis.rows.length} detail={active[0]?.station ?? '等待载入'} />
        <Metric label="共同有效历元" value={analysis.commonCount} detail="按 GPST 毫秒键精确对齐" />
        <Metric label="基线记录时间集合" value={analysis.universe} detail="无诊断时使用有效输出时间并集" />
        <Metric
          label="坐标口径"
          value={dynamicTruthReady ? '动态真值误差' : reference ? '参考误差' : '相对变化'}
          detail={
            dynamicTruthReady
              ? `逐历元比对 ${primaryTruthEval?.summary.name ?? '动态参考轨迹'}`
              : reference
                ? '参考坐标由用户核验'
                : '共用基线坐标原点，未启用独立参考'
          }
        />
      </div>
      <Panel title="精度、重复性与输出覆盖" extra={<Tag>统计随上方时间窗与样本集合更新</Tag>}>
        {statsTable}
        <div className="chart-note">
          RMS 保留偏差，标准差去均值；固定率分母为载波解（FLOAT/FLOFIX/FIX/HOLD），FIX 与 HOLD
          计固定。覆盖率以声明的记录时间集合为分母，不冒充墙钟可用率。没有可信参考时，RMS/P95
          仅描述相对位置，不作绝对精度排名。
        </div>
      </Panel>
      <div className="analysis-grid">
        {analysis.rows.map((r) => (
          <Panel key={r.id} title={r.name}>
            <div className="analysis-summary-list">
              <span>
                首次载波解<strong>{time(r.firstPpp)}</strong>
              </span>
              <span>
                首次固定<strong>{time(r.firstFixed)}</strong>
              </span>
              <span>
                条件收敛起点<strong>{time(r.convergence)}</strong>
              </span>
              <span>
                固定连续段<strong>{r.continuity.segments.length}</strong>
              </span>
              <span>
                输出缺口 / 状态变化
                <strong>
                  {r.continuity.gaps} / {r.continuity.switches}
                </strong>
              </span>
              <span>
                最大相邻位置步差<strong>{format(r.continuity.maxStep)} m</strong>
              </span>
            </div>
          </Panel>
        ))}
      </div>
    </>
  );
  const position = (
    <>
      <Panel
        title={dynamicTruthReady ? 'ENU 动态真值误差' : reference ? 'ENU 参考误差' : 'ENU 共用原点位置变化'}
        extra={
          <Segmented
            size="small"
            aria-label="定位分析分区"
            value={positionSection}
            onChange={setPositionSection}
            options={[
              { value: 'position', label: '位置' },
              { value: 'continuity', label: '连续性' },
              ...(diagnosticMode ? [{ value: 'velocity', label: '独立测速' }] : []),
            ]}
          />
        }
      >
        {chartResults.length ? (
          <CompareChart
            results={chartResults}
            onTimeRange={onTimeRange}
            timeDomain={range}
            coordinateExtent={analysis.extent}
            toolbarCenter={enuTimebar}
            toolbarCenterKey={enuTimebarKey}
            onRestoreFullRange={restoreFullRange}
            isCustomRange={isCustomRange}
            fullRangeTitle={fullRangeTitle}
            isDynamicError={dynamicTruthReady}
          />
        ) : (
          <NoData text="请选择结果" />
        )}
      </Panel>
      {analysis.pairs.length > 0 && (
        <Panel title="相对基线的同历元位置差">
          <CompareChart
            results={analysis.pairs}
            onTimeRange={onTimeRange}
            timeDomain={range}
            allowOriginSelection={false}
          />
          <div className="chart-note">
            按 GPST
            精确配对；不插值，不以两个方案各自归零后的曲线相减。位置差不等于任一方案的真实误差；此图为向量差，保留分析参考坐标系，不随上方显示原点改变。
          </div>
        </Panel>
      )}
      <Panel title="分方向统计">
        <Table
          size="small"
          pagination={false}
          rowKey="key"
          dataSource={analysis.rows.flatMap((r) =>
            r.axes.map((a, i) => ({ ...a, key: r.id + i, name: r.name, axis: ['E', 'N', 'U'][i] })),
          )}
          columns={[
            { title: '方案', dataIndex: 'name' },
            { title: '方向', dataIndex: 'axis' },
            ...['mean', 'rms', 'std', 'p95', 'max'].map((k, i) => ({
              title: ['均值 / m', 'RMS / m', '标准差 / m', '绝对值 P95 / m', '绝对最大值 / m'][i],
              render: (_: unknown, r: Record<string, unknown>) => format(r[k] as number | null),
            })),
          ]}
        />
      </Panel>
    </>
  );
  const continuity = (
    <>
      <Panel title="事件与定位窗口" extra={<Tag>点击定位到前后 30 秒</Tag>}>
        <Table
          size="small"
          rowKey="id"
          pagination={{ pageSize: 10 }}
          dataSource={events}
          columns={[
            { title: '方案', dataIndex: 'name' },
            { title: 'UTC', dataIndex: 'time', render: (v: string) => time(v) },
            { title: '事件', dataIndex: 'kind' },
            { title: '说明', dataIndex: 'detail' },
            { title: '数值', dataIndex: 'value', render: (v: number) => format(v) },
            {
              title: '操作',
              render: (_, r) => (
                <Button type="link" onClick={() => jump(r.time, r.endTime)}>
                  定位窗口
                </Button>
              ),
            },
          ]}
        />
      </Panel>
      <Panel title="固定连续段">
        <Table
          size="small"
          rowKey="key"
          pagination={{ pageSize: 8 }}
          dataSource={analysis.rows.flatMap((r) =>
            r.continuity.segments.map((s, i) => ({ ...s, key: r.id + i, name: r.name })),
          )}
          columns={[
            { title: '方案', dataIndex: 'name' },
            { title: '开始 UTC', dataIndex: 'start', render: (v: string) => time(v) },
            { title: '结束 UTC', dataIndex: 'end', render: (v: string) => time(v) },
            { title: '历元数', dataIndex: 'n' },
            { title: '首末跨度 / s', dataIndex: 'seconds', render: (v: number) => format(v, 3) },
          ]}
        />
        <div className="chart-note">
          跨缺口不连接连续段或位置步差；动态或运动状态未知时，步差可能是真实运动。单历元连续段跨度为 0 秒。
        </div>
      </Panel>
    </>
  );
  const provenance = (
    <>
      <Panel title="方案名称与测站分组">
        <Table
          size="small"
          rowKey="id"
          pagination={false}
          dataSource={chosen}
          columns={[
            {
              title: '方案名称',
              render: (_, r) => (
                <Input
                  aria-label={`方案名称 ${r.id}`}
                  defaultValue={r.name}
                  onBlur={(e) => {
                    const next = { ...meta, [r.id]: { ...meta[r.id], name: e.target.value.trim() } };
                    setMeta(next);
                    writeStored('analysisMeta', next);
                  }}
                />
              ),
            },
            {
              title: '同站对比组',
              render: (_, r) => (
                <Input
                  aria-label={`测站分组 ${r.id}`}
                  defaultValue={r.station}
                  onBlur={(e) => {
                    const next = { ...meta, [r.id]: { ...meta[r.id], group: e.target.value.trim() } };
                    setMeta(next);
                    writeStored('analysisMeta', next);
                  }}
                />
              ),
            },
            { title: '来源', dataIndex: 'source', render: (v: string) => (v === 'ipspos' ? '真实结果' : '演示数据') },
          ]}
        />
        <div className="chart-note">
          将同一物理站点、可比较的观测归入同组；不同测站分别查看，不混成精度排名。修改名称和组名只保存界面偏好。
        </div>
      </Panel>
      {active.map((r) => (
        <Panel key={r.id} title={`结果依据 · ${r.name}`}>
          <div className="result-provenance">
            <p>
              {r.epochs[0]?.time} → {r.epochs.at(-1)?.time}
            </p>
            <p>
              日志 {r.totalRows ?? r.epochs.length} 历元 · 有效定位 {r.epochs.length} · 已排除 {r.rejectedRows ?? 0} ·
              重复记录 {r.duplicateRows ?? 0} · 诊断 {r.diagnostics?.length ?? 0}
            </p>
            <p>
              原 ENU 原点：{r.referenceXyz?.map((v) => v.toFixed(3)).join(', ') ?? '演示坐标'} m ·{' '}
              {r.referenceKind === 'configured' ? 'OPT 提供参考，仍需核验来源' : '首个有效定位，相对变化'}
            </p>
            <p>引擎 {r.engineCommit || '未提供，不推测版本'}</p>
            <p>{r.outputDir || r.logPath || '演示数据'}</p>
            <Space wrap>
              {Object.entries(r.qualityCounts ?? {}).map(([q, n]) => (
                <Tag key={q}>
                  {q} {n}
                </Tag>
              ))}
            </Space>
          </div>
        </Panel>
      ))}
      <Panel
        title="配置差异"
        extra={
          <Checkbox checked={onlyDifferences} onChange={(e) => setOnlyDifferences(e.target.checked)}>
            仅显示差异
          </Checkbox>
        }
      >
        <Table
          size="small"
          rowKey="field"
          pagination={{ pageSize: 12, hideOnSinglePage: true }}
          scroll={{ x: 700 }}
          dataSource={[...new Set(active.flatMap((r) => Object.keys(r.analysisConfig ?? {})))]
            .filter((k) => !['GNSS_RoveFile', 'ROVE_NTRIP_Mountpoint'].includes(k))
            .filter(
              (k) =>
                !onlyDifferences ||
                active.length < 2 ||
                new Set(active.map((r) => r.analysisConfig?.[k] ?? '未记录')).size > 1,
            )
            .map((field) => ({
              field,
              ...Object.fromEntries(active.map((r) => [r.id, r.analysisConfig?.[field] ?? '未记录'])),
            }))}
          columns={[
            { title: '配置项', dataIndex: 'field' },
            ...active.map((r) => ({ title: r.name, dataIndex: r.id })),
          ]}
        />
      </Panel>
    </>
  );
  return (
    <div ref={dropRef} className="page analysis-page">
      {dragging && <div className="opt-drop-overlay">松开即可载入结果 · 支持多个 Log=5 .log 或会话目录</div>}
      <PageHeading
        eyebrow="RESULTS & COMPARISON"
        title="分析对比"
        description="从定位、连续性到卫星、残差与 AR，在同一时段核查各方案。"
        actions={
          <Space wrap>
            <Button icon={<HistoryOutlined />} disabled={!isDesktop()} onClick={openHistory}>
              历史结果
            </Button>
            <Button icon={<DownloadOutlined />} disabled={!analysis.rows.length} onClick={exportMetrics}>
              导出指标 CSV
            </Button>
            <Button disabled={!analysis.rows.length} onClick={exportReport}>
              导出分析报告
            </Button>
            <Button disabled={!analysis.rows.length} onClick={exportImage}>
              导出当前图 PNG
            </Button>
          </Space>
        }
      />
      <Panel
        title="结果工作区"
        extra={
          <Space size={8}>
            {chosen.length > 0 && (
              <Button size="small" type="link" onClick={() => setShowImportBar((v) => !v)}>
                {showImportBar ? '收起路径导入栏' : '按路径导入更多'}
              </Button>
            )}
            <Button
              size="small"
              icon={<UploadOutlined />}
              disabled={!isDesktop() || busy}
              onClick={async () => {
                try {
                  const { open } = await import('@tauri-apps/plugin-dialog');
                  const p = await open({ multiple: true, filters: [{ name: 'IPSPOS Log=5', extensions: ['log'] }] });
                  if (p) await importPaths(Array.isArray(p) ? p : [p]);
                } catch (e) {
                  message.error(String(e));
                }
              }}
            >
              导入日志
            </Button>
            <Button
              size="small"
              icon={<FolderOpenOutlined />}
              disabled={!isDesktop() || busy}
              onClick={async () => {
                const p = await pickPath(true);
                if (p) await importPaths([p]);
              }}
            >
              会话目录
            </Button>
            <Tag>{chosen.length} 个已选结果</Tag>
          </Space>
        }
      >
        {(chosen.length === 0 || showImportBar) && (
          <div className="analysis-import">
            <Input
              aria-label="分析结果路径"
              value={paths}
              onChange={(e) => setPaths(e.target.value)}
              placeholder="拖入或粘贴 Log=5 日志 / 会话目录路径，多个路径用 | 分隔"
            />
            <Button
              aria-label="按路径载入"
              disabled={!isDesktop() || busy || !paths.trim()}
              loading={busy}
              onClick={() =>
                importPaths(
                  paths
                    .split('|')
                    .map((s) => s.trim())
                    .filter(Boolean),
                )
              }
            >
              按路径载入
            </Button>
          </div>
        )}
        <div
          className="result-picker"
          style={{ padding: chosen.length > 0 && !showImportBar ? '12px 18px' : undefined }}
        >
          <Select
            aria-label="选择对比结果"
            optionFilterProp="label"
            mode="multiple"
            maxCount={capacity.comparisonResults}
            maxTagCount="responsive"
            style={{ flex: 1, minWidth: 220 }}
            value={selected.filter((id) => results.some((r) => r.id === id))}
            onChange={onSelected}
            options={results.map((r) => ({
              value: r.id,
              label: `${r.source === 'ipspos' ? '[真实]' : '[模拟]'} ${meta[r.id]?.name || r.name}`,
            }))}
            placeholder={`最多选择 ${capacity.comparisonResults} 路同站方案对比（支持直接拖入多个 .log 文件）`}
          />
        </div>
      </Panel>
      {active.some((r) => r.isLiveCache) && (
        <Alert
          type="info"
          showIcon
          title="正在分析实时缓存，最多最近 3600 个历元"
          description="会话结束后从实时总览打开完整结果，统计不将缓存长度冒充整场会话。"
        />
      )}
      {groups.length > 1 && (
        <Alert
          type="info"
          showIcon
          title="所选结果分属不同测站或来源，按组分别分析"
          description="同站结果可以在“来源与配置”中设置相同组名；不会默认跨站计算共同历元或精度排名。"
        />
      )}
      <Panel
        title="分析条件"
        extra={
          <Space wrap>
            {matchedStation &&
              (!settings.useReference ||
                settings.referenceText.trim() !== formatReferenceXyz(matchedStation.xyz, 4)) && (
                <Button
                  size="small"
                  type="primary"
                  ghost
                  onClick={() =>
                    applyStationReference(matchedStation.xyz, `${matchedStation.id}（${matchedStation.sourceLabel}）`)
                  }
                >
                  填入 {matchedStation.code} 参考坐标（{matchedStation.source === 'sinex' ? 'SINEX 真值' : 'IGS 站表'}）
                </Button>
              )}
            {matchedStation &&
              settings.useReference &&
              settings.referenceText.trim() === formatReferenceXyz(matchedStation.xyz, 4) && (
                <Tag color="success">
                  {matchedStation.code} · {matchedStation.sourceLabel}
                </Tag>
              )}
            {live && (
              <Tag color={following ? 'success' : 'warning'}>
                {following ? '实时跟随更新' : '固定时间窗 · 新数据仍在接收'}
              </Tag>
            )}
            {!live && active.length > 0 && isDesktop() && (
              <Tooltip
                title={
                  dynamicTruthActive && settings.dynamicTruth
                    ? `当前已绑定动态参考真值：${settings.dynamicTruth.path}（点击调整对齐/插值或更换）`
                    : '导入动态轨迹真值（HW_TRJ .ref / RTKLIB .pos / NMEA / IPSPOS .log / 自定义 CSV）'
                }
              >
                <Button
                  size="small"
                  type={dynamicTruthActive ? 'primary' : 'default'}
                  ghost={dynamicTruthActive}
                  loading={truthBusy}
                  icon={<AimOutlined />}
                  onClick={() => setTruthModalOpen(true)}
                >
                  {dynamicTruthActive && primaryTruthEval
                    ? `动态真值 · ${primaryTruthEval.stats.coveragePct.toFixed(1)}%`
                    : dynamicTruthActive
                      ? '动态真值已启用'
                      : '动态轨迹真值'}
                </Button>
              </Tooltip>
            )}
            {onOpenLab && active.length > 0 && !live && (
              <Tooltip title="将当前分析结果与所选时间窗送入实验台进行逐历元参数干预排查">
                <Button
                  size="small"
                  type="primary"
                  ghost
                  icon={<ExperimentOutlined />}
                  onClick={() => {
                    const primary = active.find((r) => r.id === baselineId) ?? active[0];
                    const snapTasks = workbenchEngine.getSnapshot().tasks;
                    const matchedTask = snapTasks.find((t) => t.resultId === primary.id || t.id === primary.id);
                    const focusMs =
                      inspectAt ??
                      (range.start !== undefined && range.end !== undefined
                        ? (range.start + range.end) * 0.5
                        : undefined);
                    let focusWeek: number | undefined;
                    let focusTow: number | undefined;
                    let windowBeforeSec: number | undefined;
                    let windowAfterSec: number | undefined;
                    if (focusMs !== undefined && Number.isFinite(focusMs)) {
                      const gpsSec = focusMs / 1000 - 315964800 + 18;
                      if (gpsSec > 0) {
                        focusWeek = Math.floor(gpsSec / 604800);
                        focusTow = gpsSec - focusWeek * 604800;
                        if (range.start !== undefined && range.end !== undefined && range.end > range.start) {
                          const half = Math.min(600, Math.max(45, (range.end - range.start) / 2000));
                          windowBeforeSec = Math.round(half);
                          windowAfterSec = Math.round(half);
                        }
                      }
                    }
                    const fallbackOpt = primary.outputDir ? `${primary.outputDir}/original.opt` : undefined;
                    onOpenLab({
                      optPath: matchedTask?.runOpt ?? fallbackOpt,
                      referenceXyz: reference
                        ? [reference[0], reference[1], reference[2]]
                        : primary.referenceXyz && primary.referenceXyz.length === 3
                          ? [primary.referenceXyz[0], primary.referenceXyz[1], primary.referenceXyz[2]]
                          : null,
                      referenceTruth: dynamicTruthActive ? (settings.dynamicTruth ?? null) : null,
                      focusWeek,
                      focusTow,
                      windowBeforeSec,
                      windowAfterSec,
                      label: primary.name,
                    });
                  }}
                >
                  送入实验台
                </Button>
              </Tooltip>
            )}
          </Space>
        }
      >
        <div className="analysis-controls">
          <label>
            测站 / 数据组
            <Select
              aria-label="分析测站组"
              value={currentGroup || undefined}
              onChange={(v) => {
                setGroup(v);
                setStart('');
                setEnd('');
              }}
              options={groups.map((g) => ({ value: g, label: g.slice(g.indexOf(':') + 1) }))}
            />
          </label>
          <label>
            基线方案
            <Select
              aria-label="分析基线"
              value={baselineId || undefined}
              onChange={setBaseline}
              options={active.map((r) => ({ value: r.id, label: r.name }))}
            />
          </label>
          <label>
            样本集合
            <Select
              aria-label="分析样本集合"
              value={cohort}
              onChange={setCohort}
              options={[
                { value: 'own', label: '各自有效输出' },
                { value: 'common', label: '共同有效历元' },
                { value: 'fixed', label: '各自固定历元' },
                { value: 'common-fixed', label: '共同固定历元' },
              ]}
            />
          </label>
          <label>
            开始 / UTC
            <input
              aria-label="分析开始 UTC"
              type="datetime-local"
              step="0.001"
              value={startInputValue}
              onChange={(e) => setStart(e.target.value)}
            />
          </label>
          <label>
            结束 / UTC
            <div className="analysis-end-row">
              <input
                aria-label="分析结束 UTC"
                type="datetime-local"
                step="0.001"
                value={endInputValue}
                onChange={(e) => setEnd(e.target.value)}
              />
              <Tooltip title={fullRangeTitle}>
                <Button
                  className={`analysis-fullrange-btn${isCustomRange ? ' is-active' : ''}`}
                  icon={<ExpandOutlined />}
                  aria-label={fullRangeTitle}
                  onClick={restoreFullRange}
                />
              </Tooltip>
            </div>
          </label>
        </div>
        <Collapse
          ghost
          items={[
            {
              key: 'reference',
              label: `参考、运动状态与收敛条件 · ${
                dynamicTruthReady
                  ? `动态轨迹真值已启用 (${primaryTruthEval ? `覆盖 ${primaryTruthEval.stats.coveragePct.toFixed(1)}%` : '计算中'})`
                  : reference
                    ? '静态独立参考已启用'
                    : '当前为相对位置分析'
              }`,
              children: (
                <div className="analysis-reference">
                  {!live && dynamicTruthActive && settings.dynamicTruth && (
                    <div className="rt-inline-banner" style={{ gridColumn: '1 / -1' }}>
                      <div className="rt-inline-left">
                        <AimOutlined style={{ color: '#38d9a9' }} />
                        <strong>
                          {primaryTruthEval?.summary.name ?? settings.dynamicTruth.path.split(/[\\/]/).pop()}
                        </strong>
                        <Tag color="cyan" style={{ margin: 0 }}>
                          {TRUTH_FORMAT_LABELS[primaryTruthEval?.summary.format ?? settings.dynamicTruth.format]}
                        </Tag>
                        <Tag color="blue" style={{ margin: 0 }}>
                          {settings.dynamicTruth.align.mode === 'interpolate' ? '门控插值' : '精确对齐'} · ±
                          {Math.round(settings.dynamicTruth.align.toleranceSec * 1000)}ms
                        </Tag>
                        {settings.dynamicTruth.align.fixedOnly && (
                          <Tag color="green" style={{ margin: 0 }}>
                            仅固定解真值
                          </Tag>
                        )}
                      </div>
                      <div className="rt-inline-actions">
                        <Button size="small" onClick={() => setTruthModalOpen(true)}>
                          调整配置
                        </Button>
                        <Button
                          size="small"
                          danger
                          onClick={() => updateSettings({ useDynamicTruth: false, dynamicTruth: null })}
                        >
                          解除
                        </Button>
                      </div>
                      {primaryTruthEval && (
                        <div style={{ width: '100%' }}>
                          <TruthAlignStatsBar
                            stats={primaryTruthEval.stats}
                            onApplyLeapOffset={(off) =>
                              settings.dynamicTruth &&
                              updateSettings({
                                dynamicTruth: {
                                  ...settings.dynamicTruth,
                                  align: { ...settings.dynamicTruth.align, timeOffsetSec: off },
                                },
                              })
                            }
                          />
                        </div>
                      )}
                    </div>
                  )}
                  <label>
                    接收机实际运动
                    <Select
                      aria-label="实际运动状态"
                      value={settings.motion}
                      onChange={(motion) => updateSettings({ motion })}
                      options={[
                        { value: 'unknown', label: '尚未确认' },
                        { value: 'static', label: '实际静止' },
                        { value: 'dynamic', label: '实际运动' },
                      ]}
                    />
                  </label>
                  <div className="analysis-reference-value">
                    <Space wrap size={6} style={{ marginBottom: 6 }}>
                      <Checkbox
                        checked={settings.useReference}
                        onChange={(e) => updateSettings({ useReference: e.target.checked })}
                      >
                        使用已核验的独立 ECEF 参考 / m
                      </Checkbox>
                      {matchedStation && (
                        <Button
                          size="small"
                          type="link"
                          onClick={() =>
                            applyStationReference(
                              matchedStation.xyz,
                              `${matchedStation.id}（${matchedStation.sourceLabel}）`,
                            )
                          }
                        >
                          一键填入识别测站 {matchedStation.id}
                        </Button>
                      )}
                      <Button size="small" disabled={!isDesktop()} onClick={importSinexFile}>
                        导入 SINEX 真值 (.snx)
                      </Button>
                      {!live && (
                        <Button
                          size="small"
                          type="primary"
                          ghost
                          icon={<AimOutlined />}
                          disabled={!isDesktop()}
                          onClick={() => setTruthModalOpen(true)}
                        >
                          {dynamicTruthActive ? '管理动态真值' : '导入动态真值 (HW_TRJ / POS / NMEA / Log)'}
                        </Button>
                      )}
                      {sinex && (
                        <Tag closable onClose={() => clearSinexReference()}>
                          SINEX: {sinex.fileName} ({sinex.count}站)
                        </Tag>
                      )}
                      {stationPickerOptions.length > 0 && (
                        <Select
                          size="small"
                          showSearch
                          optionFilterProp="label"
                          aria-label="从测站库选择参考坐标"
                          placeholder="搜索测站填入坐标…"
                          style={{ width: 205 }}
                          value={null}
                          options={stationPickerOptions.map(({ value, label }) => ({ value, label }))}
                          onChange={(val) => {
                            const item = stationPickerOptions.find((o) => o.value === val);
                            if (item) applyStationReference(item.xyz, item.sourceLabel);
                          }}
                        />
                      )}
                    </Space>
                    <Input
                      aria-label="分析参考坐标"
                      value={settings.referenceText}
                      onChange={(e) => updateSettings({ referenceText: e.target.value })}
                      placeholder="X, Y, Z；支持自动识别 IGS 测站或导入周解 SINEX (.snx)"
                    />
                  </div>
                  <label>
                    水平阈值 / m
                    <InputNumber
                      aria-label="收敛水平阈值"
                      min={0.0001}
                      value={settings.horizontal}
                      onChange={(v) => updateSettings({ horizontal: v ?? undefined })}
                    />
                  </label>
                  <label>
                    垂向阈值 / m
                    <InputNumber
                      aria-label="收敛垂向阈值"
                      min={0.0001}
                      value={settings.vertical}
                      onChange={(v) => updateSettings({ vertical: v ?? undefined })}
                    />
                  </label>
                  <label>
                    持续时间 / s
                    <InputNumber
                      aria-label="收敛持续时间"
                      min={1}
                      value={settings.hold}
                      onChange={(v) => updateSettings({ hold: v ?? undefined })}
                    />
                  </label>
                  <div className="chart-note">
                    阈值达标时间在已选参考、水平/垂向阈值及持续时间全部明确后计算；要求连续载波解，首次固定不替代收敛。支持静态
                    ECEF / SINEX 与动态轨迹真值（HW_TRJ / RTKLIB .pos / NMEA / IPSPOS .log / 自定义 CSV）。
                  </div>
                </div>
              ),
            },
          ]}
        />
        <div
          className="chart-note"
          aria-label="分析时间跨度"
          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
        >
          <span>{utcRangeSummary(range.start, range.end)}</span>
          {!live && min !== undefined && max !== undefined && max > min && (
            <Space size={4} wrap>
              <Button
                size="small"
                type={!isCustomRange ? 'primary' : 'default'}
                ghost={!isCustomRange}
                onClick={restoreFullRange}
              >
                全时段
              </Button>
              {max - min > 3600_000 && (
                <Button size="small" onClick={() => onTimeRange(min, Math.min(max, min + 3600_000))}>
                  前 1h
                </Button>
              )}
              {(() => {
                const baseRow = analysis.rows.find((r) => r.id === baselineId) ?? analysis.rows[0];
                const worst = baseRow?.samples.reduce<{ t: number; v: number } | null>((best, ep) => {
                  if (!Number.isFinite(ep.e) || !Number.isFinite(ep.n) || !Number.isFinite(ep.u)) return best;
                  const mag = Math.hypot(ep.e, ep.n, ep.u);
                  if (!best || mag > best.v) return { t: Date.parse(ep.time), v: mag };
                  return best;
                }, null);
                const unfixEp = baseRow?.samples.find((ep) => ep.solution !== 'FIX' && ep.solution !== 'HOLD');
                return (
                  <>
                    {worst && Number.isFinite(worst.t) && (
                      <Button
                        size="small"
                        onClick={() => onTimeRange(Math.max(min, worst.t - 60_000), Math.min(max, worst.t + 60_000))}
                      >
                        最大峰值 (±1m)
                      </Button>
                    )}
                    {unfixEp && (
                      <Button
                        size="small"
                        onClick={() => {
                          const t = Date.parse(unfixEp.time);
                          if (Number.isFinite(t)) onTimeRange(Math.max(min, t - 60_000), Math.min(max, t + 60_000));
                        }}
                      >
                        首个非固定段
                      </Button>
                    )}
                  </>
                );
              })()}
            </Space>
          )}
        </div>
      </Panel>
      {invalidRange && <Alert type="error" showIcon title="开始时间不能晚于结束时间" />}
      {truthError && <Alert type="error" showIcon title="动态参考真值计算失败" description={truthError} />}
      {settings.useReference && !reference && !dynamicTruthActive && (
        <Alert type="warning" showIcon title="参考坐标无效，当前仍按相对位置分析" />
      )}
      <div className="mode-context">
        {diagnosticMode && <Tag color="blue">{diagnosticMode} 诊断</Tag>}
        {modes.length > 1 && (
          <Segmented aria-label="诊断算法" value={diagnosticMode} onChange={setModeChoice} options={modes} />
        )}
        <span>
          {modes.length > 1
            ? '定位支持跨模式对比；专属诊断按算法分组，UD 与 DD 残差分别解读。'
            : '依据 Log=5 文件头识别模式 · 专属诊断沿用当前时间窗与样本集合'}
          <br />
          <small>{chartInteractionHint}</small>
        </span>
        {long && (
          <Tooltip title="长序列按像素列保留首、末、最高、最低点，尖峰与解状态变化不会丢失；放大到 6000 点以内自动显示全部历元。统计、事件与导出始终使用全部历元。">
            <Segmented
              size="small"
              aria-label="图表显示细节"
              value={detail}
              onChange={(v) => setDetail(v as Detail)}
              options={[
                { value: 'auto', label: '自动抽稀' },
                { value: 'all', label: '全部历元' },
              ]}
            />
          </Tooltip>
        )}
        <Tooltip title="开启后鼠标在任意时间图移动时，同页其余图表仅同步显示竖向时间准星，不弹出额外浮窗遮挡曲线">
          <label className="crosshair-toggle">
            <Switch size="small" checked={syncCrosshair} onChange={toggleCrosshair} aria-label="多图准星联动" />
            <span>多图准星</span>
          </label>
        </Tooltip>
        <Button size="small" disabled={!diagnosticResults.length} onClick={exportEpochs}>
          导出原始诊断 CSV
        </Button>
      </div>
      {browseOptions.length > 0 && onBrowse && (
        <SequenceSwitcher
          item="结果"
          context="后处理"
          options={browseOptions}
          current={selected[0]}
          onChange={navigateResults}
          extra={
            onExitBrowse && (
              <Button
                size="small"
                type="link"
                onClick={() => {
                  setStart('');
                  setEnd('');
                  onExitBrowse();
                }}
              >
                返回对比
              </Button>
            )
          }
        />
      )}
      <CrosshairContext.Provider value={crosshairBus}>
        <DetailContext.Provider value={detail}>
          <Tabs
            key={revision}
            activeKey={tab}
            onChange={setTab}
            items={[
              { key: 'overview', label: '结果总览', children: overview },
              {
                key: 'position',
                label: '定位与连续性',
                children: (
                  <>
                    {positionSection !== 'position' && (
                      <div className="diagnostic-subnav" style={{ marginBottom: 12 }}>
                        <Segmented
                          size="small"
                          aria-label="定位分析分区"
                          value={positionSection}
                          onChange={setPositionSection}
                          options={[
                            { value: 'position', label: '位置' },
                            { value: 'continuity', label: '连续性' },
                            ...(diagnosticMode ? [{ value: 'velocity', label: '独立测速' }] : []),
                          ]}
                        />
                      </div>
                    )}
                    <div style={{ display: positionSection === 'position' ? undefined : 'none' }}>{position}</div>
                    {positionSection === 'continuity' && continuity}
                    {positionSection === 'velocity' && <VelocityDiagnostics {...diagnosticProps} />}
                  </>
                ),
              },
              ...(diagnosticMode
                ? [
                    {
                      key: 'satellites',
                      label: diagnosticMode === 'RTK' ? '共视与差分' : '观测与质控',
                      destroyOnHidden: true,
                      children: (
                        <>
                          <div className="diagnostic-subnav">
                            <Segmented
                              aria-label="观测诊断分区"
                              value={observationSection}
                              onChange={setObservationSection}
                              options={[
                                { value: 'support', label: '观测支持与质控' },
                                { value: 'residuals', label: '后验残差' },
                              ]}
                            />
                          </div>
                          {observationSection === 'support' ? (
                            <ObservationDiagnostics {...diagnosticProps} />
                          ) : (
                            <>
                              <div className="diagnostic-intro">
                                <Tag>{diagnosticMode === 'RTK' ? '双差 DD 行' : '非差 UD 行'}</Tag>
                                <p>码残差使用 m，相位残差使用 mm。不同观测模型的残差不直接用于精度排名。</p>
                              </div>
                              <div className="diagnostic-grid">
                                {diagnosticPanel('伪距后验 RMS / m', ['FPRMS'], 'm')}
                                {diagnosticPanel('相位后验 RMS / mm', ['FLRMS'], 'mm', 1000)}
                                {diagnosticPanel('标准化伪距残差', ['PNRMS'])}
                                {diagnosticPanel('标准化载波残差', ['LNRMS'])}
                              </div>
                            </>
                          )}
                        </>
                      ),
                    },
                    {
                      key: 'ambiguity',
                      destroyOnHidden: true,
                      label: '模糊度与固定',
                      children: <AmbiguityDiagnostics {...diagnosticProps} />,
                    },
                    diagnosticMode === 'PPP'
                      ? {
                          key: 'atmosphere',
                          destroyOnHidden: true,
                          label: '大气与状态耦合',
                          children: <AtmosphereDiagnostics {...diagnosticProps} />,
                        }
                      : {
                          key: 'base',
                          destroyOnHidden: true,
                          label: '基站与同步',
                          children: <BaseDiagnostics {...diagnosticProps} />,
                        },
                  ]
                : []),
              ...(diagnosticMode === 'PPP'
                ? [
                    {
                      key: 'products',
                      destroyOnHidden: true,
                      label: '产品覆盖',
                      children: (
                        <>
                          <Alert
                            showIcon
                            type="info"
                            title="产品快照使用本机接收 UTC，产品 age 与时效以最新流动站观测历元 GPST（m_RefTime）评估"
                            description="轨道/钟差/偏差/区域电离层按卫星颗数统计（全网播发），区域对流层按活跃子网与有效格点统计；本站穿刺点是否落在区域电离层格网内见观测诊断的 IonSup。"
                          />
                          <Panel title="产品时效快照">
                            <ProductTimeline results={active.filter((r) => solverMode(r) === 'PPP')} />
                          </Panel>
                          <Panel
                            title="产品数量与 age"
                            extra={
                              <Select
                                aria-label="对比产品组件"
                                value={productComponent}
                                onChange={setProductComponent}
                                options={['orbit', 'clock', 'code', 'phase', 'iono', 'trop'].map((value, i) => ({
                                  value,
                                  label: ['轨道', '钟差', '码偏差', '相位偏差', '区域电离层', '区域对流层'][i],
                                }))}
                              />
                            }
                          >
                            <div className="diagnostic-grid">
                              <DiagnosticChart
                                datasets={active
                                  .filter((r) => solverMode(r) === 'PPP')
                                  .map((r) => ({ ...r, diagnostics: r.productHistory }))}
                                fields={[productComponent]}
                                label={productComponent === 'trop' ? '产品时效有效活跃网络数' : '产品时效有效卫星数'}
                                unit={productComponent === 'trop' ? '个网络' : '颗'}
                              />
                              <DiagnosticChart
                                datasets={active
                                  .filter((r) => solverMode(r) === 'PPP')
                                  .map((r) => ({ ...r, diagnostics: r.productHistory }))}
                                fields={[productComponent + 'Age']}
                                label="最新产品 age"
                                unit="s"
                              />
                            </div>
                          </Panel>
                        </>
                      ),
                    },
                  ]
                : diagnosticMode === 'RTK'
                  ? [
                      {
                        key: 'sources',
                        destroyOnHidden: true,
                        label: '数据源与同步',
                        children: <DataSources results={active.filter((r) => solverMode(r) === 'RTK')} />,
                      },
                    ]
                  : []),
              { key: 'provenance', label: '来源与配置', children: provenance },
            ]}
          />
        </DetailContext.Provider>
      </CrosshairContext.Provider>
      {inspectAt !== null && (
        <EpochInspector
          results={diagnosticResults.map(geometryDiagnostics)}
          at={inspectAt}
          onClear={() => setInspectAt(null)}
        />
      )}
      <Modal title="本地结果记录" width={900} open={historyOpen} onCancel={() => setHistoryOpen(false)} footer={null}>
        <Table
          rowKey="id"
          size="small"
          dataSource={catalog}
          pagination={{ pageSize: 8 }}
          columns={[
            { title: '结果', dataIndex: 'name' },
            { title: '测站', dataIndex: 'station' },
            { title: '保存时间', dataIndex: 'savedAt', render: (v: string) => time(v) },
            {
              title: '操作',
              render: (_, r) => (
                <Space>
                  <Button
                    type="link"
                    onClick={async () => {
                      try {
                        const id = await workbenchEngine.openArchived(r.id);
                        onSelected([id]);
                        setStart('');
                        setEnd('');
                        setHistoryOpen(false);
                      } catch (e) {
                        message.error(String(e));
                      }
                    }}
                  >
                    打开分析
                  </Button>
                  <Button
                    type="link"
                    onClick={async () => {
                      try {
                        await invoke('forget_analysis', { id: r.id });
                        setCatalog(await invoke<ResultEntry[]>('analysis_catalog'));
                      } catch (e) {
                        message.error(String(e));
                      }
                    }}
                  >
                    移除记录
                  </Button>
                </Space>
              ),
            },
          ]}
          expandable={{ expandedRowRender: (r) => <p style={{ overflowWrap: 'anywhere' }}>{r.path}</p> }}
        />
        <p className="subtle">仅保存文件索引；移除记录不会删除原始日志。程序重启后不会自动连接或重新解算。</p>
      </Modal>
      <ReferenceTruthModal
        open={truthModalOpen}
        title="后处理分析 · 动态轨迹参考真值"
        initialConfig={settings.dynamicTruth ?? null}
        defaultFallbackDateUtc={defaultFallbackDateUtc}
        alignStats={primaryTruthEval?.stats ?? null}
        onCancel={() => setTruthModalOpen(false)}
        onApply={(config: TruthSourceConfig, summary: TruthTrajectorySummary) => {
          updateSettings({
            useDynamicTruth: true,
            dynamicTruth: config,
            useReference: false,
            motion: 'dynamic',
            horizontal: settings.horizontal ?? 0.1,
            vertical: settings.vertical ?? 0.2,
            hold: settings.hold ?? 60,
          });
          setTruthModalOpen(false);
          message.success(`已绑定动态真值 ${summary.name}（${summary.epochCount} 历元），正在计算轨迹误差`);
        }}
        onClear={() => {
          updateSettings({ useDynamicTruth: false, dynamicTruth: null });
          setTruthModalOpen(false);
          message.info('已解除动态参考真值');
        }}
      />
    </div>
  );
}

export default memo(Analysis);
