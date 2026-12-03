import SatelliteDetails from '../components/SatelliteDetails';
import { realtimeDisplay } from '../services/realtime-display';
import { utcRangeSummary } from '../time';
import { sessionName } from '../services/session-names';
import {
  realtimeEditors as editors,
  defaults,
  manualSource,
  normalizeRealtimeBooleans,
} from '../services/realtime-drafts';
import { componentNames, definitions, formatBytes, roleNames, stateNames, streamLabel, val } from './realtime/format';
import { RecordingMonitor } from './realtime/RecordingMonitor';
import { MetricHistory } from './realtime/MetricHistory';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  App,
  Alert,
  Button,
  Checkbox,
  Collapse,
  Form,
  Input,
  Popconfirm,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Segmented,
} from 'antd';
import {
  CaretRightOutlined,
  HistoryOutlined,
  LeftOutlined,
  PauseOutlined,
  ReloadOutlined,
  RightOutlined,
  SaveOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import type { RealtimeDocument, RealtimeProduct, RealtimeSnapshot, RuntimePaths, ResultSet } from '../../contracts';
import { EnuChart, type EnuColorBy, type EnuViewMode } from '../components/Charts';
import { useEngine, workbenchEngine } from '../services/native-engine';
import { CrosshairBus, CrosshairContext } from '../components/detail-context';
import { Metric, NoData, PageHeading, Panel, SolutionTag } from '../components/common';
import { StartCancelledError } from '../components/StoppedStreamsModal';
import { exportText, isDesktop } from '../services/files';
import { readStored, writeStored } from '../services/storage';
import { useOptDrop } from '../services/opt-drop';
import { PathInput } from '../components/PathInput';
import { MountpointInput } from '../components/SourceTable';
import { defaultConfig } from '../domain';
import { timeRows, geometryDiagnostics, diagnosticsCsv } from '../diagnostics';
import { AtmosphereDiagnostics } from '../components/AtmosphereDiagnostics';
import { chartInteractionHint } from '../components/chart-theme';
import {
  ObservationDiagnostics,
  AmbiguityDiagnostics,
  BaseDiagnostics,
  VelocityDiagnostics,
  DataSources,
  EpochInspector,
  DiagnosticPanel,
} from '../components/SolverDiagnostics';

export const defaultRealtimeChartView = {
  tab: 'position',
  positionSection: 'position',
  observationSection: 'support',
  recent: 15,
  enuView: 'split-enu' as EnuViewMode,
  enuColorBy: 'direction' as EnuColorBy,
  enuShowEvents: false,
};
export type RealtimeChartView = typeof defaultRealtimeChartView;

/** Station position within the browse list, shown in the ENU toolbar so the curves stay attributable. */
export type StationNav = {
  station: string;
  groupName?: string;
  groupColor?: string;
  position: number;
  total: number;
  prevLabel?: string;
  nextLabel?: string;
  onPrev?: () => void;
  onNext?: () => void;
  busy?: boolean;
};

export default function RealtimeMonitor({
  snapshot,
  sessionKey,
  onStarted,
  handleDrop = true,
  nameOrdinal = 1,
  onConfigured,
  onRename,
  onStartRequest,
  onStartFailed,
  startError,
  submitting = false,
  builtinAntenna = false,
  onOpenHub,
  onResults,
  chartView,
  onChartViewChange,
  embedded = false,
  embeddedHeaderLeft,
  embeddedHeaderRight,
  stationNav,
}: {
  stationNav?: StationNav;
  snapshot?: RealtimeSnapshot;
  sessionKey?: string;
  onStarted?: (key: string) => void;
  handleDrop?: boolean;
  nameOrdinal?: number;
  onConfigured?: (key: string, doc: RealtimeDocument, label: string, station: string) => void;
  onRename: (key: string, label: string) => void;
  onStartRequest: (key: string) => Promise<string>;
  onStartFailed: (key: string, error: string) => void;
  startError?: string;
  submitting?: boolean;
  builtinAntenna?: boolean;
  onOpenHub?: () => void;
  onResults?: (ids: string[]) => void;
  chartView?: RealtimeChartView;
  onChartViewChange?: Dispatch<SetStateAction<RealtimeChartView>>;
  embedded?: boolean;
  embeddedHeaderLeft?: ReactNode;
  embeddedHeaderRight?: ReactNode;
}) {
  const isHubSession = Boolean(sessionKey?.startsWith('hub-'));
  const streamHub = useEngine((s) => s.streamHub);
  const editorKey = sessionKey ?? 'new';
  const editor = editors.get(editorKey) ?? {
    output: '',
    label: snapshot?.label ?? '',
    station: snapshot?.station ?? '',
  };
  if (!sessionKey && !editor.document)
    editor.document = {
      sourcePath: manualSource + crypto.randomUUID(),
      name: '手动实时配置.opt',
      values: { ...defaults, ...readStored<Record<string, string>>('realtimeSettings', {}) },
    };
  editors.set(editorKey, editor);
  let draft = editor.document;
  const label = editor.label;
  const [station, setStation] = useState(editor.station);

  const { message } = App.useApp();
  const [form] = Form.useForm<Record<string, string>>();
  const productType = Form.useWatch('PRODUCT_NTRIP_Type', { form, preserve: true });
  const quickMode = Form.useWatch('GNSS_PMode', { form, preserve: true });
  const quickAr = Form.useWatch('GNSS_ARMode', { form, preserve: true });
  const quickIono = Form.useWatch('GNSS_bUsePPPRTKIono', { form, preserve: true });
  const quickTrop = Form.useWatch('GNSS_bUsePPPRTKTrop', { form, preserve: true });
  const isRtk = ['6', '7', '8'].includes(
    quickMode ?? draft?.values.GNSS_PMode ?? snapshot?.analysisConfig?.GNSS_PMode ?? '',
  );
  const recordOnly =
    snapshot && ['starting', 'running', 'paused', 'stopping'].includes(snapshot.state)
      ? snapshot.solutionMode === 'RECORD'
      : (quickMode ?? draft?.values.GNSS_PMode ?? snapshot?.analysisConfig?.GNSS_PMode) === '0';
  const [diagnosticWindow, setDiagnosticWindow] = useState<{ start?: number; end?: number }>({});
  const [inspectAt, setInspectAt] = useState<number | null>(null);
  const [source, setSource] = useState(
    draft?.sourcePath.startsWith(manualSource) ? '' : (draft?.sourcePath ?? snapshot?.sourcePath ?? ''),
  );
  const [name, setName] = useState(draft?.name ?? snapshot?.configName ?? '未载入配置');
  const documentPath = draft?.sourcePath.startsWith(manualSource) ? draft.sourcePath : source;
  const [output, setOutput] = useState(editor.output);
  const [busy, setBusy] = useState(false);
  const [localView, setLocalView] = useState(() => ({
    ...defaultRealtimeChartView,
    tab:
      draft?.values.GNSS_PMode === '0'
        ? 'recording'
        : !isHubSession && draft?.sourcePath.startsWith(manualSource)
          ? 'settings'
          : 'position',
  }));
  const { tab, recent, positionSection, observationSection, enuView, enuColorBy, enuShowEvents } =
    chartView ?? localView;
  const setChartView = onChartViewChange ?? setLocalView;
  const setTab = useCallback((next: string) => setChartView((current) => ({ ...current, tab: next })), [setChartView]);
  const setPositionSection = (next: string) => setChartView((current) => ({ ...current, positionSection: next }));
  const setObservationSection = (next: string) => setChartView((current) => ({ ...current, observationSection: next }));
  const setEnuView = useCallback(
    (next: EnuViewMode) => setChartView((current) => ({ ...current, enuView: next })),
    [setChartView],
  );
  const setEnuColorBy = useCallback(
    (next: EnuColorBy) => setChartView((current) => ({ ...current, enuColorBy: next })),
    [setChartView],
  );
  const setEnuShowEvents = useCallback(
    (next: boolean) => setChartView((current) => ({ ...current, enuShowEvents: next })),
    [setChartView],
  );

  const hubInstanceContext = useMemo(() => {
    if (!isHubSession || !streamHub || !sessionKey) return null;
    const instId = sessionKey.slice(4);
    for (const g of streamHub.groups) {
      const inst = g.instances.find((i) => i.id === instId);
      if (inst) return { group: g, inst };
    }
    return null;
  }, [isHubSession, sessionKey, streamHub]);

  const persistHubOrigin = useCallback(
    async (xyz: [number, number, number] | null) => {
      if (!hubInstanceContext) return;
      try {
        await workbenchEngine.setHubInstanceReferenceXyz(hubInstanceContext.group.id, hubInstanceContext.inst.id, xyz);
        message.success(
          xyz
            ? `已将 ${hubInstanceContext.inst.station} ENU 原点固定并记忆`
            : `已恢复 ${hubInstanceContext.inst.station} 自动 ENU 原点`,
        );
      } catch (e) {
        message.error(String(e));
      }
    },
    [hubInstanceContext, message],
  );
  const [query, setQuery] = useState('');
  const [logMode, setLogMode] = useState('all');
  const [follow, setFollow] = useState(true);
  const [showRunConfig, setShowRunConfig] = useState(false);
  const [syncCrosshair, setSyncCrosshair] = useState(() => Boolean(readStored('syncCrosshair', false)));
  const [crosshairBus] = useState(() => new CrosshairBus(Boolean(readStored('syncCrosshair', false))));
  const toggleCrosshair = (checked: boolean) => {
    setSyncCrosshair(checked);
    crosshairBus.setEnabled(checked);
    writeStored('syncCrosshair', checked);
  };
  const logEnd = useRef<HTMLDivElement>(null);
  const previous = useRef<{ time: number; bytes: Record<string, number> }>({ time: 0, bytes: {} });
  // Telemetry belongs to the native session; drafts describe the next run.
  const candidate = !sessionKey || snapshot?.sessionKey === sessionKey ? snapshot : undefined;
  const live = candidate;
  const isPaused = live?.state === 'paused';
  const active = !!live && ['starting', 'running', 'paused', 'stopping'].includes(live.state);
  const heartbeat = live?.heartbeat;
  const [openingHistory, setOpeningHistory] = useState(false);
  const openFullHistory = async () => {
    if (!isDesktop()) {
      message.info('请使用桌面客户端查看完整历史解算日志');
      return;
    }
    const dir = live?.outputDir?.trim();
    if (!dir) {
      message.info('当前测站尚未生成解算日志目录');
      return;
    }
    setOpeningHistory(true);
    try {
      const mergedLabel = live?.station || live?.label || label || undefined;
      const prepared = await workbenchEngine.prepareLiveHistoryLog(dir, mergedLabel);
      const ids = await workbenchEngine.importResults(prepared);
      if (!ids.length) {
        message.warning('历史日志中未解析出有效定位历元');
        return;
      }
      message.success(`已载入 ${live?.label || live?.station || '当前测站'} 完整历史日志并跳转至分析对比`);
      onResults?.(ids);
    } catch (e) {
      message.error(String(e));
    } finally {
      setOpeningHistory(false);
    }
  };
  const mainStream = heartbeat?.streams?.find((s) => s.role === 'PRODUCT' || s.role === 'PROD');
  const stoppedWaitEndpoints = useMemo(
    () =>
      active && !isPaused && heartbeat?.waitReason
        ? (heartbeat.streams ?? []).filter((s) => s.state === 0 && s.endpoint).map((s) => s.endpoint!)
        : [],
    [active, heartbeat?.streams, heartbeat?.waitReason, isPaused],
  );

  const displayStreams = useMemo(() => {
    const hbStreams = heartbeat?.streams ?? [];
    const findHubByEndpoint = (ep?: string) => {
      if (!ep || !streamHub) return undefined;
      const lower = ep.toLowerCase();
      return streamHub.streams.find((s) => `${s.casterHost.toLowerCase()}:${s.casterPort}/${s.mountpoint}` === lower);
    };
    const renderStandalone = () =>
      hbStreams.map((s) => {
        const up = findHubByEndpoint(s.endpoint);
        const mp = up?.mountpoint ?? s.endpoint?.split('/')[1];
        return {
          key: s.role,
          title: mp ? `${roleNames[s.role] ?? s.role} · ${mp}` : (roleNames[s.role] ?? s.role),
          endpoint: up ? `${up.casterHost}:${up.casterPort}` : s.endpoint?.split('/')[0],
          toggleTarget: up?.id ?? s.endpoint,
          streamEnabled: up ? up.enabled : s.state === 1 || s.state === 2,
          accountLabel: up?.anonymous ? '免密匿名' : (up?.activeAccountLabel ?? undefined),
          errorText: s.lastError ?? up?.lastError ?? undefined,
          rateBytesPerSec: typeof s.bps === 'number' ? s.bps / 8 : up ? up.bps / 8 : undefined,
          raw: s,
        };
      });
    if (!isHubSession || !streamHub || !sessionKey) {
      return renderStandalone();
    }
    const instId = sessionKey.slice(4);
    let foundGrp = undefined;
    let foundInst = undefined;
    for (const g of streamHub.groups) {
      const hit = g.instances.find((i) => i.id === instId);
      if (hit) {
        foundGrp = g;
        foundInst = hit;
        break;
      }
    }
    if (!foundGrp || !foundInst) {
      return renderStandalone();
    }
    const stmById = new Map(streamHub.streams.map((s) => [s.id, s]));
    const hbByRole = new Map(hbStreams.map((s) => [s.role === 'PROD' ? 'PRODUCT' : s.role, s]));
    const effMode = foundInst.effectiveMode;
    const roles: Array<{ role: string; streamId: string | null }> = [{ role: 'ROVE', streamId: foundInst.obsStreamId }];
    if (effMode === 'RTK') {
      roles.push({ role: 'BASE', streamId: foundInst.baseObsStreamId ?? foundGrp.defaultBaseObsStreamId });
    } else if (effMode !== 'SPP') {
      roles.push({
        role: 'PRODUCT',
        streamId: foundInst.productStreamId ?? foundGrp.defaultProductStreamId,
      });
      const biasId = foundInst.biasStreamId ?? foundGrp.defaultBiasStreamId;
      if (biasId) roles.push({ role: 'BIAS', streamId: biasId });
      const atmoId = foundInst.atmoStreamId ?? foundGrp.defaultAtmoStreamId;
      if (atmoId) roles.push({ role: 'ATMO', streamId: atmoId });
    }
    if (foundGrp.defaultEphStreamId) {
      roles.push({ role: 'EPH', streamId: foundGrp.defaultEphStreamId });
    }

    return roles
      .filter((r): r is { role: string; streamId: string } => Boolean(r.streamId))
      .map(({ role, streamId }) => {
        const up = stmById.get(streamId);
        const hb = hbByRole.get(role);
        const mappedState =
          up?.state === 'streaming' ? 2 : up?.state === 'connecting' ? 1 : up?.state === 'error' ? 3 : (hb?.state ?? 0);
        const synth = {
          role,
          endpoint: hb?.endpoint,
          state: mappedState,
          errorCode: hb?.errorCode ?? (up?.state === 'error' ? 1 : 0),
          httpStatus: hb?.httpStatus ?? 0,
          attempts: hb?.attempts ?? (up ? up.reconnects + 1 : 0),
          reconnects: up?.reconnects ?? hb?.reconnects ?? 0,
          bytes: up ? Math.max(up.bytesTotal, hb?.bytes ?? 0) : (hb?.bytes ?? 0),
          bps: up?.bps ?? hb?.bps,
          frames: up ? Math.max(up.framesTotal, hb?.frames ?? 0) : (hb?.frames ?? 0),
          hasPages: hb?.hasPages ?? 0,
          lastArrival: up?.lastArrivalUnix || hb?.lastArrival || 0,
          lastError: up?.lastError ?? hb?.lastError ?? null,
          queued: hb?.queued ?? 0,
          committed: hb?.committed ?? 0,
          dropped: hb?.dropped ?? 0,
        };
        return {
          key: `${role}-${streamId}`,
          title: up ? `${roleNames[role] ?? role} · ${up.mountpoint}` : (roleNames[role] ?? role),
          endpoint: up ? `${up.casterHost}:${up.casterPort}` : hb?.endpoint?.split('/')[0],
          toggleTarget: up?.id ?? hb?.endpoint,
          streamEnabled: up ? up.enabled : mappedState === 1 || mappedState === 2,
          accountLabel: up?.anonymous ? '免密匿名' : (up?.activeAccountLabel ?? undefined),
          errorText: up?.lastError ?? hb?.lastError ?? undefined,
          rateBytesPerSec: up ? up.bps / 8 : typeof hb?.bps === 'number' ? hb.bps / 8 : undefined,
          raw: synth,
        };
      });
  }, [heartbeat?.streams, isHubSession, sessionKey, streamHub]);
  const [now, setNow] = useState(() => Date.now() / 1000);
  const metricView = realtimeDisplay(live, now);
  const metrics = metricView.metrics;
  // Stale-state labels still advance when the backend payload stops changing; curves stay memoized.
  useEffect(() => {
    if (!active) return;
    setNow(Date.now() / 1000);
    const timer = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const measuredRates = useMemo(() => {
    const time = heartbeat?.arrivalUnix ?? 0;
    const old = previous.current;
    const result: Record<string, number> = {};
    for (const s of heartbeat?.streams ?? [])
      result[s.role] =
        old.time && time > old.time ? Math.max(0, s.bytes - (old.bytes[s.role] ?? s.bytes)) / (time - old.time) : 0;
    previous.current = { time, bytes: Object.fromEntries((heartbeat?.streams ?? []).map((s) => [s.role, s.bytes])) };
    return result;
  }, [heartbeat]);
  const rates = metricView.statusFresh ? measuredRates : {};
  const mode = live?.solutionMode ?? (isRtk ? 'RTK' : 'PPP');
  const model = useMemo<ResultSet>(
    () => ({
      id: live?.id ?? 'pending',
      runId: live?.id,
      name: live?.label ?? label ?? name,
      station: live?.station ?? station,
      source: 'ipspos',
      solutionMode: mode === 'RTK' ? 'RTK' : 'PPP',
      config: { ...defaultConfig, mode: mode === 'RTK' ? 'RTK' : 'PPP' },
      epochs: live?.epochs ?? [],
      diagnostics: live?.history ?? [],
      analysisConfig: live?.analysisConfig ?? draft?.values,
      referenceXyz: live?.referenceXyz ?? undefined,
      clientStatus: live?.heartbeat,
    }),
    [live, mode, label, name, station, draft?.values],
  );
  const lastTime = live?.history.at(-1)?.time;
  const firstTime = live?.history[0]?.time;
  const domain = useMemo(
    () => ({
      start:
        diagnosticWindow.start ??
        (lastTime && recent
          ? Math.max(Date.parse(firstTime!), Date.parse(lastTime) - recent * 60000)
          : firstTime
            ? Date.parse(firstTime)
            : undefined),
      end: diagnosticWindow.end ?? (lastTime ? Date.parse(lastTime) : undefined),
    }),
    [diagnosticWindow, lastTime, firstTime, recent],
  );
  const frozen = diagnosticWindow.start !== undefined;
  const diagnosticRange = useCallback((start: number, end: number) => setDiagnosticWindow({ start, end }), []);
  const visible = useMemo(
    () => ({
      ...model,
      epochs: model.epochs.filter((e) => {
        const t = Date.parse(e.time);
        return (domain.start === undefined || t >= domain.start) && (domain.end === undefined || t <= domain.end);
      }),
      diagnostics: timeRows(model, domain),
    }),
    [model, domain],
  );
  // Keep hidden position charts mounted to preserve zoom/origin state, while freezing their input slices
  // when another tab is open so hidden ECharts instances incur zero 1 Hz redraws.
  const enuDomain = useMemo(() => {
    if (frozen || visible.epochs.length === 0) return domain;
    const firstEpochMs = Date.parse(visible.epochs[0].time);
    return {
      start: domain.start !== undefined ? Math.max(domain.start, firstEpochMs) : firstEpochMs,
      end: domain.end,
    };
  }, [domain, frozen, visible.epochs]);
  const positionCacheRef = useRef<{
    epochs: typeof visible.epochs;
    diagnostics: typeof visible.diagnostics;
    domain: typeof domain;
    enuDomain: typeof enuDomain;
  }>({ epochs: visible.epochs, diagnostics: visible.diagnostics, domain, enuDomain });
  if (tab === 'position' && positionSection === 'position') {
    positionCacheRef.current = { epochs: visible.epochs, diagnostics: visible.diagnostics, domain, enuDomain };
  }
  const positionSlice = positionCacheRef.current;
  const diagnosticResults = useMemo(() => [visible], [visible]);
  const inspecting = inspectAt !== null;
  const inspectorResults = useMemo(
    () => (inspecting ? diagnosticResults.map(geometryDiagnostics) : []),
    [diagnosticResults, inspecting],
  );
  const diagProps = {
    results: diagnosticResults,
    timeDomain: domain,
    onTimeRange: diagnosticRange,
    onInspect: setInspectAt,
  };
  useEffect(() => {
    setDiagnosticWindow({});
    setInspectAt(null);
  }, [live?.id]);
  useEffect(() => {
    if (!active) setShowRunConfig(false);
  }, [active]);
  const liveFixStats = useMemo(() => {
    const hist = live?.history ?? [];
    if (!hist.length) return { ttffSec: null as number | null, fixStreakSec: 0, isFixed: false };
    const t0 = Date.parse(hist[0].time);
    let ttffSec: number | null = null;
    for (let i = 0; i < hist.length; i++) {
      const m = hist[i];
      if (m.solution === 'FIX' || m.solution === 'HOLD' || m.Q === 7 || m.Q === 8) {
        ttffSec = Math.max(0, Math.round((Date.parse(m.time) - t0) / 1000));
        break;
      }
    }
    const last = hist.at(-1)!;
    const isFixed = last.solution === 'FIX' || last.solution === 'HOLD' || last.Q === 7 || last.Q === 8;
    let fixStreakSec = 0;
    if (isFixed) {
      let startIdx = hist.length - 1;
      while (startIdx > 0) {
        const prev = hist[startIdx - 1];
        if (prev.solution === 'FIX' || prev.solution === 'HOLD' || prev.Q === 7 || prev.Q === 8) startIdx--;
        else break;
      }
      fixStreakSec = Math.max(1, Math.round((Date.parse(last.time) - Date.parse(hist[startIdx].time)) / 1000) + 1);
    }
    return { ttffSec, fixStreakSec, isFixed };
  }, [live?.history]);
  const liveStability = useMemo(() => {
    const eps = visible.epochs.slice(-300);
    let n = 0;
    let se = 0,
      sn = 0,
      su = 0,
      se2 = 0,
      sn2 = 0,
      su2 = 0;
    for (const e of eps) {
      if (!Number.isFinite(e.e) || !Number.isFinite(e.n) || !Number.isFinite(e.u)) continue;
      n++;
      se += e.e;
      sn += e.n;
      su += e.u;
      se2 += e.e * e.e;
      sn2 += e.n * e.n;
      su2 += e.u * e.u;
    }
    if (n < 2) return null;
    const ve = Math.max(0, se2 / n - (se / n) ** 2);
    const vn = Math.max(0, sn2 / n - (sn / n) ** 2);
    const vu = Math.max(0, su2 / n - (su / n) ** 2);
    return {
      n,
      horizCm: Math.sqrt(ve + vn) * 100,
      vertCm: Math.sqrt(vu) * 100,
    };
  }, [visible.epochs]);
  useEffect(() => {
    if (recordOnly && !['recording', 'settings', 'logs'].includes(tab)) setTab('recording');
    if (!recordOnly && tab === 'recording') setTab('position');
  }, [recordOnly, setTab, tab]);
  useEffect(() => {
    if (mode === 'RTK' && tab === 'atmosphere') setTab('base');
    if (mode === 'PPP' && tab === 'base') setTab('atmosphere');
  }, [mode, setTab, tab]);
  const [localPaths, setLocalPaths] = useState<RuntimePaths>();
  useEffect(() => {
    if (isDesktop())
      void invoke<RuntimePaths>('runtime_paths')
        .then((p) => {
          setLocalPaths(p);
          setOutput((previous) => previous || p.realtime);
        })
        .catch((e) => message.error(String(e)));
  }, [message]);
  const load = async (path?: string, quiet = false) => {
    setBusy(true);
    try {
      const doc = await invoke<RealtimeDocument>('import_realtime', { path: path ?? source });
      const sourceChanged = doc.sourcePath !== editor.document?.sourcePath;
      const receiverChanged = ['CasterHost', 'Port', 'Mountpoint', 'Format'].some(
        (k) => editor.document?.values[`ROVE_NTRIP_${k}`] !== doc.values[`ROVE_NTRIP_${k}`],
      );
      const normalized = normalizeRealtimeBooleans(doc.values);
      draft = editor.document = {
        ...doc,
        values: {
          ...defaults,
          ...normalized,
          ...(normalized.GNSS_PMode === '0' ? { GNSS_bRecordRTCM3: 'ON' } : {}),
          ...(!['6', '7', '8'].includes(normalized.GNSS_PMode) && ['HAS', 'B2B'].includes(normalized.PRODUCT_NTRIP_Type)
            ? { GNSS_ARMode: '0' }
            : {}),
          ...(normalized.PRODUCT_NTRIP_Type === 'B2B' && !normalized.ROVE_NTRIP_Format
            ? { ROVE_NTRIP_Format: 'UNICORE' }
            : {}),
        },
      };
      setSource(doc.sourcePath);
      setName(doc.name);
      form.resetFields();
      form.setFieldsValue(draft.values);
      writeStored('realtimeSource', doc.sourcePath);
      if (sourceChanged || !editor.label) {
        editor.label = sessionName(doc.name, nameOrdinal);
      }
      if (!editor.station || (sourceChanged && receiverChanged)) {
        editor.station = doc.values.ROVE_NTRIP_Mountpoint || '未指定测站';
        setStation(editor.station);
      }
      onConfigured?.(editorKey, doc, editor.label, editor.station);
      if (!quiet) message.success('已载入实时配置，未展示的算法参数沿用原 OPT');
    } catch (e) {
      message.error(String(e));
    } finally {
      setBusy(false);
    }
  };
  // Load the session's OPT once when a session without a draft is opened; later edits must not re-trigger it.
  useEffect(() => {
    if (sessionKey && !editor.document && snapshot?.sourcePath) void load(snapshot.sourcePath, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey, snapshot?.sourcePath]);
  const { ref: dropRef, dragging } = useOptDrop(async (paths) => {
    if (active) {
      message.warning('请先停止当前会话，再拖入配置');
      return;
    }
    if (paths.length !== 1) {
      message.warning('实时解算每次请拖入一个 OPT');
      return;
    }
    await load(paths[0]);
    setTab('settings');
  }, handleDrop);
  const updateQuick = (key: string, value: string) => {
    const values = {
      ...(draft?.values ?? defaults),
      ...form.getFieldsValue(true),
      [key]: value,
      ...(key === 'GNSS_PMode' && value === '0' ? { GNSS_bRecordRTCM3: 'ON' } : {}),
    };
    form.setFieldsValue(values);
    draft = editor.document = { sourcePath: documentPath, name, values };
  };
  const save = () => {
    const values = form.getFieldsValue(true);
    draft = editor.document = { sourcePath: documentPath, name, values };
    writeStored(
      'realtimeSettings',
      Object.fromEntries(Object.entries(values).filter(([k]) => !k.includes('Password') && !k.includes('UserID'))),
    );
    writeStored('realtimeSource', source);
    message.success('界面配置已保存；连接凭据仅保留在本次会话内存中');
  };
  const start = async () => {
    if (busy || submitting) return;
    setBusy(true);
    try {
      if (
        !draft ||
        (!draft.sourcePath.startsWith(manualSource) && draft.sourcePath !== source) ||
        (draft.sourcePath.startsWith(manualSource) && source.trim())
      )
        throw new Error('请先载入此 IPSClient.opt 配置，或清空路径后使用手动配置');
      const values = {
        ...draft.values,
        ...(await form.validateFields()),
        ...(recordOnly ? { GNSS_bRecordRTCM3: 'ON' } : {}),
      };
      draft = editor.document = { sourcePath: documentPath, name, values };
      editor.label = label;
      editor.station = station;
      editor.output = output;
      const key = await onStartRequest(editorKey);
      setSource(editor.document!.sourcePath);
      onStarted?.(key);
      setTab(recordOnly ? 'recording' : 'position');
      message.success(recordOnly ? '已开始原始数据录制' : '已启动 IPSClient 实时会话');
    } catch (e) {
      if (e instanceof StartCancelledError) return;
      const error =
        typeof e === 'object' && e !== null && 'errorFields' in e
          ? '请检查数据源与配置中标红的字段，补全后重试'
          : e instanceof Error
            ? e.message
            : String(e);
      onStartFailed(editorKey, error);
      message.error(error);
    } finally {
      setBusy(false);
    }
  };
  const stop = async () => {
    try {
      await invoke('stop_realtime', { sessionId: sessionKey ?? null });
    } catch (e) {
      message.error(String(e));
    }
  };
  const filtered = useMemo(() => {
    if (tab !== 'logs') return [];
    const q = query.toLowerCase();
    return (live?.logs ?? [])
      .filter(
        (l) =>
          (!q || l.line.toLowerCase().includes(q)) &&
          (logMode === 'all' ||
            (logMode === 'errors'
              ? /error|fail|warning|critical|失败|异常/i.test(l.line)
              : /ratio|reset|fix|slip|重置/i.test(l.line))),
      )
      .slice(-300);
  }, [live?.logs, query, logMode, tab]);
  useEffect(() => {
    if (follow && tab === 'logs') logEnd.current?.scrollIntoView({ block: 'nearest' });
  }, [live?.logs, follow, tab]);
  const fields = (prefix: string) =>
    [
      { name: `${prefix}_NTRIP_CasterHost`, label: '服务器地址', placeholder: 'NTRIP caster 地址' },
      { name: `${prefix}_NTRIP_Port`, label: '端口', placeholder: '2101' },
      { name: `${prefix}_NTRIP_Mountpoint`, label: '挂载点', placeholder: 'Mountpoint' },
      { name: `${prefix}_NTRIP_UserID`, label: '用户名', placeholder: '可留空' },
      { name: `${prefix}_NTRIP_Password`, label: '密码', placeholder: '可留空', secret: true },
      { name: `${prefix}_NTRIP_DataType`, label: '接收内容', placeholder: 'OBS|EPH / ORB|CLK / CODE_OSB|PHASE_OSB' },
    ]
      .filter((f) => !recordOnly || !f.name.endsWith('_DataType'))
      .map((f) => (
        <Form.Item
          key={f.name}
          name={f.name}
          label={f.label}
          getValueProps={
            f.name.endsWith('_DataType')
              ? (v) => ({ value: typeof v === 'string' ? v.split('|').filter(Boolean) : [] })
              : undefined
          }
          normalize={f.name.endsWith('_DataType') ? (v: string[]) => v.join('|') : undefined}
          rules={f.name.endsWith('_Port') ? [{ pattern: /^\d{1,5}$/, message: '请输入有效端口' }] : undefined}
        >
          {f.name.endsWith('_Mountpoint') ? (
            <MountpointInput prefix={prefix} placeholder={f.placeholder} />
          ) : f.name.endsWith('_DataType') ? (
            <Select
              mode="multiple"
              options={(isRtk
                ? ['OBS', 'EPH']
                : ['OBS', 'EPH', 'ORB', 'CLK', 'CODE_OSB', 'PHASE_OSB', 'TROP', 'ION']
              ).map((value) => ({ value, label: value }))}
            />
          ) : f.secret ? (
            <Input.Password autoComplete="new-password" placeholder={f.placeholder} />
          ) : (
            <Input autoComplete="off" placeholder={f.placeholder} />
          )}
        </Form.Item>
      ));
  const config = (
    <div className="realtime-config">
      <Panel title="配置来源" extra={<Tag>{name.replace(/\.opt$/i, '')}</Tag>}>
        <div className="live-config-source">
          <Space.Compact block>
            <Input
              aria-label="实时 OPT 路径"
              disabled={active}
              value={source}
              onChange={(e) => setSource(e.target.value)}
            />
            <Button aria-label="载入配置" disabled={!isDesktop() || active} loading={busy} onClick={() => void load()}>
              载入配置
            </Button>
            <Button
              aria-label="选择实时 OPT"
              icon={<UploadOutlined />}
              disabled={!isDesktop() || active}
              onClick={async () => {
                const { open } = await import('@tauri-apps/plugin-dialog');
                const p = await open({ filters: [{ name: 'IPSClient OPT', extensions: ['opt'] }], multiple: false });
                if (typeof p === 'string') void load(p);
              }}
            />
          </Space.Compact>
          <div className="chart-note">
            编辑运行副本，原 OPT 保持不变。连接凭据不写入界面偏好；运行目录内的 live.opt 含本次连接配置。
          </div>
        </div>
      </Panel>
      <Form
        form={form}
        layout="vertical"
        initialValues={draft?.values ?? { ...defaults, ...readStored<Record<string, string>>('realtimeSettings', {}) }}
        disabled={active || submitting || busy}
        onValuesChange={(_, values) => {
          if (values.GNSS_PMode === '0') {
            values.GNSS_bRecordRTCM3 = 'ON';
            form.setFieldValue('GNSS_bRecordRTCM3', 'ON');
          }
          draft = editor.document = { sourcePath: documentPath, name, values };
        }}
      >
        <Panel
          title={recordOnly ? '原始数据录制' : isRtk ? 'RTK 定位设置' : 'PPP 定位与产品'}
          extra={<Tag color="blue">{recordOnly ? 'IPSPOS · 模式 0' : 'IPSPOS · PPP / RTK'}</Tag>}
        >
          <div className="live-form-grid">
            <Form.Item name="GNSS_PMode" label="解算模式">
              <Select
                options={[
                  { value: '0', label: '仅录制数据' },
                  { value: '2', label: 'PPP 动态' },
                  { value: '3', label: 'PPP 静态' },
                  { value: '6', label: 'RTK 动态' },
                  { value: '7', label: 'RTK 静态' },
                  { value: '8', label: 'RTK 移动基线' },
                ]}
              />
            </Form.Item>
            <Form.Item hidden={isRtk || recordOnly} name="PRODUCT_NTRIP_Type" label="主产品类型">
              <Select
                onChange={(v) => {
                  if (!isRtk && (v === 'HAS' || v === 'B2B')) form.setFieldValue('GNSS_ARMode', '0');
                  if (v === 'B2B' && !form.getFieldValue('ROVE_NTRIP_Format'))
                    form.setFieldValue('ROVE_NTRIP_Format', 'UNICORE');
                  if (draft) draft = editor.document = { ...draft, values: form.getFieldsValue(true) };
                }}
                options={[
                  { value: 'SSR', label: 'SSR · 网络实时改正' },
                  { value: 'B2B', label: 'B2b · 北斗 PPP-B2b' },
                  { value: 'HAS', label: 'HAS · Galileo 高精度服务' },
                  { value: 'MADOCA', label: 'MADOCA · 引擎尚未支持', disabled: true },
                  { value: 'CLAS', label: 'CLAS · 引擎尚未支持', disabled: true },
                ]}
              />
            </Form.Item>
            <Form.Item
              hidden={recordOnly}
              name="GNSS_ARMode"
              label="模糊度模式"
              extra={
                !recordOnly && !isRtk && ['HAS', 'B2B'].includes(productType)
                  ? '本版 IPSClient 对 HAS / B2b 关闭 AR，按浮点模式解算'
                  : undefined
              }
            >
              <Select
                disabled={!draft || active || (!isRtk && ['HAS', 'B2B'].includes(productType))}
                options={[
                  { value: '0', label: '关闭 AR' },
                  { value: '1', label: '单历元' },
                  { value: '2', label: '连续' },
                  { value: '3', label: '固定保持' },
                ]}
              />
            </Form.Item>
            <Form.Item
              hidden={recordOnly}
              name="GNSS_RoveSampleTime"
              label="采样间隔 / s"
              rules={[
                { required: !recordOnly },
                {
                  validator: (_, v) =>
                    recordOnly || (Number(v) > 0 && Number(v) <= 3600)
                      ? Promise.resolve()
                      : Promise.reject(new Error('请输入 0–3600 秒内的值')),
                },
              ]}
            >
              <Input />
            </Form.Item>
            <Form.Item hidden={!isRtk} name="GNSS_BaseSampleTime" label="基站采样间隔 / s">
              <Input placeholder="留空沿用引擎默认" />
            </Form.Item>
            <Form.Item
              hidden={!isRtk}
              name="GNSS_BasePoss"
              label="基站 ECEF XYZ / m"
              extra="沿用 OPT；未指定时由引擎使用流内基站信息"
              className="span-two"
            >
              <Input placeholder="X, Y, Z" />
            </Form.Item>
            <Form.Item hidden={recordOnly} name="ROVE_NTRIP_Format" label="流动站输入格式">
              <Select options={['RTCM3', 'UNICORE'].map((value) => ({ value, label: value }))} />
            </Form.Item>
            <Form.Item hidden={!isRtk} name="BASE_NTRIP_Format" label="基站输入格式">
              <Select options={['RTCM3', 'UNICORE'].map((value) => ({ value, label: value }))} />
            </Form.Item>
            <Form.Item name="NTRIP_RequestMode" label="NTRIP 版本">
              <Select
                options={[
                  { value: 'V1', label: 'NTRIP v1' },
                  { value: 'V2', label: 'NTRIP v2' },
                ]}
              />
            </Form.Item>
            <Form.Item
              hidden={isRtk || recordOnly}
              name="GNSS_bSSRCodeOSB"
              label="SSR 码偏差约定"
              extra="沿用提供方约定，不按产品名称自动推断"
            >
              <Select
                allowClear
                options={[
                  { value: 'OFF', label: '加性 SSR 改正' },
                  { value: 'ON', label: '减性 OSB' },
                ]}
              />
            </Form.Item>
            <Form.Item hidden={isRtk || recordOnly} name="GNSS_bUsePPPAntenna" label="天线改正">
              <Select
                options={[
                  { value: 'ON', label: builtinAntenna ? '启用内置卫星天线改正' : '启用 ANTEX' },
                  { value: 'OFF', label: '关闭' },
                ]}
              />
            </Form.Item>
            <Form.Item hidden={isRtk || recordOnly} name="GNSS_bUsePPPRTKIono" label="区域电离层增强">
              <Select
                options={[
                  { value: 'OFF', label: '关闭' },
                  { value: 'ON', label: '开启' },
                ]}
              />
            </Form.Item>
            <Form.Item hidden={isRtk || recordOnly} name="GNSS_bUsePPPRTKTrop" label="区域对流层增强">
              <Select
                options={[
                  { value: 'OFF', label: '关闭' },
                  { value: 'ON', label: '开启' },
                ]}
              />
            </Form.Item>
            <Form.Item hidden={isRtk || recordOnly} name="GNSS_DCBFile" label="DCB（可选）" className="span-two">
              <PathInput
                field="GNSS_DCBFile"
                label="DCB"
                hint="已解压卫星码 DSB 文件；留空或不可用时自动关闭"
                disabled={active}
              />
            </Form.Item>
            {builtinAntenna && !isRtk && !recordOnly && (
              <div className="chart-note span-two">
                实时卫星天线使用引擎内置标定表，旧 OPT 中的外部 ATX 路径不会用于本次实时解算。
              </div>
            )}
            <Form.Item
              hidden={builtinAntenna || isRtk || recordOnly}
              name="GNSS_ATXFile"
              label="天线模型"
              className="span-two"
            >
              <PathInput field="GNSS_ATXFile" label="天线模型" hint="ANTEX / ATX 文件，可拖入" disabled={active} />
            </Form.Item>
            <Form.Item
              hidden={recordOnly}
              name="GNSS_ShareEPHPath"
              label="初始广播星历缓存"
              extra="仅复制已有文件，会话使用自己的可写缓存目录"
              className="span-two"
            >
              <PathInput
                field="GNSS_ShareEPHPath"
                label="初始广播星历缓存"
                directory
                hint="拖入已有星历缓存文件夹"
                disabled={active}
              />
            </Form.Item>
            <Form.Item
              hidden={recordOnly}
              name="GNSS_RefPoss"
              label="参考 ECEF XYZ / m"
              extra="可留空或 0,0,0；此时以首个有效定位为 ENU 原点"
              className="span-two"
            >
              <Input placeholder="X, Y, Z" />
            </Form.Item>
          </div>
        </Panel>
        <Panel
          title="NTRIP 数据源"
          extra={<span className="subtle">可选流留空挂载点即停用；偏差 / 大气流的空地址继承主产品流</span>}
        >
          {!recordOnly && !isRtk && ['HAS', 'B2B'].includes(productType) && (
            <div className="mixed-stream-guide">
              <Alert
                showIcon
                type="info"
                title={
                  productType === 'B2B'
                    ? 'B2b 可使用 HX10 混合流，也可与独立 RTCM3 观测配对'
                    : 'HAS 产品流由引擎解析 UBX/SBF，观测仍按所选输入格式解析'
                }
                description="混合流无需手工拆分，可将同一挂载点分别配置为观测和产品源；当前使用两条独立接收连接。独立 BIAS 流若仅用于广播星历，请只启用 EPH，勿混入 SSR 码/相位改正。"
              />
              <Button
                disabled={active}
                onClick={() => {
                  for (const field of ['CasterHost', 'Port', 'Mountpoint', 'UserID', 'Password'])
                    form.setFieldValue(`PRODUCT_NTRIP_${field}`, form.getFieldValue(`ROVE_NTRIP_${field}`));
                  if (draft) draft = editor.document = { ...draft, values: form.getFieldsValue(true) };
                }}
              >
                使用观测流地址作为产品源
              </Button>
            </div>
          )}
          <div className="source-cards">
            <section className="source-card">
              <h4>
                <i className="blue-dot" />
                {isRtk ? '流动站观测流' : '观测流'} <small>ROVER</small>
              </h4>
              <div className="live-endpoint-grid">{fields('ROVE')}</div>
            </section>
            <section className="source-card">
              <h4>
                <i className="mint-dot" />
                {isRtk ? '基站观测流' : '主产品流'} <small>{isRtk ? 'BASE' : 'CORRECTIONS'}</small>
              </h4>
              <div className="live-endpoint-grid">{fields(isRtk ? 'BASE' : 'PRODUCT')}</div>
            </section>
          </div>
          <Collapse
            style={{ display: isRtk ? 'none' : undefined }}
            ghost
            items={[
              {
                key: 'extra',
                label: recordOnly ? '基站、偏差与大气流（可选）' : '独立偏差与大气流（可选）',
                children: (
                  <div className="source-cards">
                    {(recordOnly ? ['BASE', 'BIAS', 'ATMO'] : ['BIAS', 'ATMO']).map((role) => (
                      <section className="source-card" key={role}>
                        <h4>
                          {roleNames[role]} <small>{role}</small>
                        </h4>
                        <div className="live-endpoint-grid">{fields(role)}</div>
                      </section>
                    ))}
                  </div>
                ),
              },
            ]}
          />
        </Panel>
        <Panel title="本地输出">
          <div className="live-form-grid">
            {[
              ['GNSS_bOutputNMEA', 'NMEA 定位结果'],
              ['GNSS_bOutputULog', '运行日志'],
              ['GNSS_bRecordRTCM3', '原始流录制'],
            ]
              .filter(([key]) => !recordOnly || key !== 'GNSS_bOutputNMEA')
              .map(([key, label]) => (
                <Form.Item key={key} name={key} label={label}>
                  <Select
                    disabled={active || (recordOnly && key === 'GNSS_bRecordRTCM3')}
                    options={[
                      { value: 'ON', label: '开启' },
                      { value: 'OFF', label: '关闭' },
                    ]}
                  />
                </Form.Item>
              ))}
            <Form.Item name="GNSS_ULogLevel" label="运行日志级别">
              <Select
                options={['TRACE', 'DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL'].map((value) => ({
                  value,
                  label: value,
                }))}
              />
            </Form.Item>
            <Form.Item name="GNSS_ULogFileFilter" label="日志文件筛选" className="span-two">
              <Input placeholder="留空为全部；如 CPPPoint.c,CPPPIAR.c" />
            </Form.Item>
          </div>
          <div className="live-config-source">
            <label>会话输出根目录</label>
            <PathInput
              field="实时会话目录"
              label="会话输出根目录"
              directory
              compact
              disabled={active}
              value={output}
              onChange={(p) => {
                setOutput(p);
                editor.output = p;
              }}
              hint={localPaths?.realtime ?? '当前工程 runtime/realtime'}
            />
            <div className="chart-note">
              {recordOnly
                ? '原始录制与 Ntrip 状态日志固定开启，定位输出关闭。'
                : 'GNSS Log=5 与原生 Ntrip／产品状态日志固定开启。'}
              默认保存在程序目录 runtime/realtime，所有输出按会话隔离。
            </div>
          </div>
        </Panel>
        <Space className="live-form-actions">
          <Button icon={<SaveOutlined />} onClick={save}>
            保存界面配置
          </Button>
          <Button
            type="primary"
            disabled={!isDesktop() || !draft || active || submitting}
            loading={busy}
            icon={<CaretRightOutlined />}
            onClick={start}
          >
            {recordOnly ? '仅启动当前录制' : '仅启动当前方案'}
          </Button>
        </Space>
      </Form>
    </div>
  );
  const products = useMemo(() => heartbeat?.products ?? [], [heartbeat?.products]);
  const productCards = useMemo(
    () =>
      tab !== 'products'
        ? null
        : (Object.keys(componentNames) as RealtimeProduct['component'][]).map((key) => {
            const rows = products.filter((p) => p.component === key);
            const isTrop = key === 'trop';
            const freshTotal = rows.reduce((n, r) => n + r.fresh, 0);
            const decodedTotal = rows.reduce((n, r) => n + r.decoded, 0);
            const signalsTotal = rows.reduce((n, r) => n + r.signals, 0);
            const minAge = rows.length ? Math.min(...rows.map((r) => r.age)).toFixed(1) : '—';
            return (
              <div className="product-card" key={key}>
                <span>{componentNames[key]}</span>
                <strong>
                  {rows.length ? freshTotal : '—'}
                  <small>{isTrop ? '个活跃网络' : '颗时效有效'}</small>
                </strong>
                <div>
                  {rows.length
                    ? isTrop
                      ? `已解码 ${decodedTotal} 个网络 · 有效格点 ${signalsTotal} · 最新 age ${minAge} s`
                      : key === 'iono'
                        ? `已解码 ${decodedTotal} 颗（全网播发） · 覆盖 ${signalsTotal} 个网络 · 最新 age ${minAge} s`
                        : `已解码 ${decodedTotal} 颗 · 最新 age ${minAge} s`
                    : '尚无解码快照'}
                </div>
              </div>
            );
          }),
    [products, tab],
  );
  const metricRows = useMemo(
    () =>
      tab !== 'observations' || observationSection !== 'metrics'
        ? []
        : Object.entries({
            ...definitions,
            ...(mode === 'RTK'
              ? {
                  Com: '共同观测卫星',
                  UDS: '非差支持卫星',
                  SDS: '单差支持卫星',
                  DDS: '双差目标卫星（不含参考端）',
                  BRAge: '两站观测时差 / s',
                }
              : {}),
          })
            .filter(([key]) =>
              mode === 'RTK'
                ? ![
                    'OC',
                    'IFBSup',
                    'ARSup',
                    'IonSup',
                    'Disc',
                    'ZHD',
                    'ZWD',
                    'TrpSRMS',
                    'IonDRMS',
                    'IonS',
                    'TrpS',
                    'PAge',
                    'Net',
                    'NIon',
                    'NIscr',
                    'NTrp',
                    'CDPos',
                    'CVarR',
                    'ZWDUCor',
                    'IAC50',
                    'IAC95',
                  ].includes(key)
                : true,
            )
            .map(([key, itemLabel]) => ({
              key,
              label: itemLabel,
              value: val(
                metrics,
                key,
                ['ZHD', 'ZWD', 'TrpSRMS', 'IonDRMS', 'ZWDUCor', 'IAC50', 'IAC95', 'CDPos', 'CVarR'].includes(key)
                  ? 4
                  : [
                        'HDOP',
                        'VDOP',
                        'FPRMS',
                        'FLRMS',
                        'PNRMS',
                        'LNRMS',
                        'Ratio',
                        'ADOP',
                        'AHDOP',
                        'AVDOP',
                        'PCR',
                        'APRMS',
                        'ALRMS',
                        'ADR',
                      ].includes(key)
                    ? 3
                    : ['PAge', 'BRAge'].includes(key)
                      ? 1
                      : 0,
              ),
            })),
    [metrics, mode, observationSection, tab],
  );
  const exportMetrics = async () => {
    try {
      await exportText(
        'findyou-realtime-diagnostics.csv',
        diagnosticsCsv([geometryDiagnostics(visible)]),
        'text/csv;charset=utf-8',
      );
    } catch (e) {
      message.error(String(e));
    }
  };
  const standaloneActions = isHubSession ? (
    <Space>
      <Tag color="cyan">集群共享流实例</Tag>
      <Tag color={active ? 'processing' : 'default'}>{stateNames[live?.state ?? 'idle']}</Tag>
      {onOpenHub && <Button onClick={onOpenHub}>前往流与站点编排</Button>}
    </Space>
  ) : (
    <Space wrap size={6}>
      <Tag color={startError ? 'error' : isPaused ? 'warning' : active || submitting ? 'processing' : 'default'}>
        {submitting ? '正在启动' : startError ? '启动失败' : stateNames[live?.state ?? 'idle']}
      </Tag>
      {!recordOnly && (live?.state === 'running' || isPaused) && (
        <>
          <Button
            size="small"
            icon={isPaused ? <CaretRightOutlined /> : <PauseOutlined />}
            onClick={() =>
              void (isPaused ? workbenchEngine.resumeLive(sessionKey) : workbenchEngine.pauseLive(sessionKey))
                .then(() => message.success(isPaused ? '已恢复解算' : '已暂停解算（流池连接保持不变）'))
                .catch((e) => message.error(String(e)))
            }
          >
            {isPaused ? '继续解算' : '暂停解算'}
          </Button>
          <Popconfirm
            title="确认在线重置此方案滤波？"
            description="将清空当前方案模糊度与卡尔曼滤波重新收敛，不会断开共享数据流。"
            okText="确认重置"
            cancelText="取消"
            onConfirm={() =>
              void workbenchEngine
                .resetLive(sessionKey)
                .then(() => message.success('已重置当前方案滤波'))
                .catch((e) => message.error(String(e)))
            }
          >
            <Button size="small" icon={<ReloadOutlined />}>
              重置滤波
            </Button>
          </Popconfirm>
        </>
      )}
      <Button
        aria-label="停止会话"
        disabled={!active || live?.state === 'stopping'}
        danger
        icon={<PauseOutlined />}
        onClick={stop}
      >
        停止会话
      </Button>
      <Button
        aria-label={draft ? (recordOnly ? '仅启动当前录制' : '仅启动当前方案') : '配置数据源'}
        disabled={active || submitting || !isDesktop()}
        type="primary"
        loading={busy}
        icon={<CaretRightOutlined />}
        onClick={draft ? start : () => setTab('settings')}
      >
        {draft ? (recordOnly ? '仅启动当前录制' : '仅启动当前方案') : '配置数据源'}
      </Button>
    </Space>
  );

  const lastEnuEpoch = positionSlice.epochs.at(-1);
  const hudEpochText = lastEnuEpoch?.time ? lastEnuEpoch.time.slice(11, 19) : '—';
  const hudStdText = liveStability ? `${liveStability.horizCm.toFixed(1)}/${liveStability.vertCm.toFixed(1)} cm` : '—';
  const hudSatText = `${val(metrics, 'Obs')}→${val(metrics, 'FloUse')}`;
  const hudRatioText = `${val(metrics, 'Ratio', 2)} / ${val(metrics, 'FixS')}`;
  const hudStation = stationNav?.station ?? live?.station ?? label;
  // Describes everything the HUD shows so the memoised chart re-renders exactly when the HUD changes.
  const enuHudKey = [
    hudStation,
    metrics?.solution,
    hudEpochText,
    hudStdText,
    hudSatText,
    hudRatioText,
    stationNav?.position,
    stationNav?.total,
    stationNav?.busy,
    stationNav?.groupName,
  ].join('|');
  const enuHud = hudStation ? (
    <div className="enu-station-hud" aria-label="当前测站与关键指标">
      {stationNav?.groupColor && <i className="enu-hud-dot" style={{ background: stationNav.groupColor }} />}
      <strong className="enu-hud-name">{hudStation}</strong>
      {stationNav?.groupName && <small className="enu-hud-group">{stationNav.groupName}</small>}
      {stationNav && stationNav.total > 1 && (
        <span className="enu-hud-nav">
          <Tooltip title={stationNav.prevLabel ? `上一站：${stationNav.prevLabel} (Alt+←)` : '已是第一站'}>
            <Button
              size="small"
              type="text"
              aria-label="上一站"
              icon={<LeftOutlined />}
              disabled={stationNav.busy || !stationNav.onPrev}
              onClick={stationNav.onPrev}
            />
          </Tooltip>
          <span className="enu-hud-pos">
            {stationNav.position}/{stationNav.total}
          </span>
          <Tooltip title={stationNav.nextLabel ? `下一站：${stationNav.nextLabel} (Alt+→)` : '已是最后一站'}>
            <Button
              size="small"
              type="text"
              aria-label="下一站"
              icon={<RightOutlined />}
              disabled={stationNav.busy || !stationNav.onNext}
              onClick={stationNav.onNext}
            />
          </Tooltip>
        </span>
      )}
      <span className="enu-hud-divider" />
      <span className="enu-hud-chip">
        <SolutionTag value={metrics?.solution} />
      </span>
      <span className="enu-hud-chip optional">
        <em>STD</em>
        {hudStdText}
      </span>
      <span className="enu-hud-chip">
        <em>卫星</em>
        {hudSatText}
      </span>
      <span className="enu-hud-chip">
        <em>Ratio</em>
        {hudRatioText}
      </span>
      <span className="enu-hud-chip optional">
        <em>UTC</em>
        {hudEpochText}
      </span>
    </div>
  ) : undefined;

  return (
    <div ref={dropRef} className={`page live-page ${embedded ? 'is-embedded' : ''}`}>
      {dragging && <div className="opt-drop-overlay">松开即可加载实时 OPT</div>}
      {embedded ? (
        <div className="rt-detail-bar" role="region" aria-label="当前监控会话控制栏">
          <div className="rt-detail-bar-left">
            {embeddedHeaderLeft ?? (
              <h2 className="rt-detail-title">
                {isHubSession ? `实时监控与诊断 · ${live?.station || '集群测站'}` : `单路详情 · ${label || name}`}
              </h2>
            )}
          </div>
          <div className="rt-detail-bar-right">{embeddedHeaderRight ?? standaloneActions}</div>
        </div>
      ) : (
        <PageHeading
          eyebrow="REALTIME POSITIONING"
          title={
            isHubSession ? `实时监控与诊断 · ${live?.station || '集群测站'}` : recordOnly ? '实时数据录制' : '实时解算'
          }
          description={
            isHubSession
              ? `${live?.label || '集群共享流实例'} · 数据流与账号由「流与站点」统一承载，下方专注 1Hz 定位、天空图与深度诊断。`
              : recordOnly
                ? '模式 0：保存各路原始字节，接收与文件状态同步更新。'
                : '观测、产品与定位状态同步更新。解算由本机 IPSClient / IPSPOS 执行。'
          }
          actions={standaloneActions}
        />
      )}
      {startError && (
        <Alert showIcon type="error" title="当前方案未能启动" description={startError} style={{ marginBottom: 18 }} />
      )}
      {!isDesktop() && (
        <Alert
          showIcon
          type="info"
          title="浏览器为界面预览；连接与真实解算请在 桌面运行。"
          style={{ marginBottom: 18 }}
        />
      )}
      {live?.error && (
        <Alert showIcon type="error" title="实时会话失败" description={live.error} style={{ marginBottom: 18 }} />
      )}
      {stoppedWaitEndpoints.length > 0 && (
        <Alert
          showIcon
          type="info"
          title="解算器已就绪，正在等待所需数据流开启"
          description={`等待状态：${heartbeat?.waitReason}。底层解算池不会隐式拨号停用流，可一键开启所需数据流（同步至「流与站点」）。`}
          action={
            <Button
              size="small"
              type="primary"
              onClick={() =>
                void Promise.all(stoppedWaitEndpoints.map((ep) => workbenchEngine.toggleHubStream(ep, true)))
                  .then(() => message.success('已开启所需数据流'))
                  .catch((e) => message.error(String(e)))
              }
            >
              开启所需数据流 ({stoppedWaitEndpoints.length})
            </Button>
          }
          style={{ marginBottom: 18 }}
        />
      )}
      {!recordOnly && active && mainStream?.state === 3 && mainStream.httpStatus >= 400 && (
        <Alert
          showIcon
          type="warning"
          title={`主产品流响应拒绝 · HTTP ${mainStream.httpStatus}`}
          description="当前产品源未正常提供改正，不能将单点定位视为 PPP 成功。请在产品监控中检查连接，并核对挂载点。"
          style={{ marginBottom: 18 }}
        />
      )}
      {isHubSession ? null : active && !showRunConfig ? (
        <div className="live-identity-controls is-running-compact">
          <div className="live-compact-name">
            <Input
              aria-label="实时方案名称"
              size="small"
              value={label}
              readOnly
              suffix={
                <Button
                  type="link"
                  size="small"
                  disabled={submitting || live?.state === 'starting'}
                  onClick={() => onRename(editorKey, label)}
                >
                  改名
                </Button>
              }
            />
          </div>
          <Space wrap size={6} className="live-compact-tags">
            <Tag color="blue">测站 · {live?.station || station || '未指定'}</Tag>
            <Tag>
              {{
                '0': '仅录制',
                '2': 'PPP 动态',
                '3': 'PPP 静态',
                '6': 'RTK 动态',
                '7': 'RTK 静态',
                '8': 'RTK 移动基线',
              }[quickMode ?? draft?.values.GNSS_PMode ?? '3'] ?? mode}
            </Tag>
            {!recordOnly && (
              <Tag>
                {{
                  '0': 'AR 关闭',
                  '1': 'AR 单历元',
                  '2': 'AR 连续',
                  '3': 'AR 保持',
                }[quickAr ?? draft?.values.GNSS_ARMode ?? '0'] ?? 'AR'}
              </Tag>
            )}
            {!recordOnly && !isRtk && (
              <>
                <Tag color={(quickIono ?? draft?.values.GNSS_bUsePPPRTKIono ?? 'OFF') === 'ON' ? 'cyan' : 'default'}>
                  电离层 {(quickIono ?? draft?.values.GNSS_bUsePPPRTKIono ?? 'OFF') === 'ON' ? 'ON' : 'OFF'}
                </Tag>
                <Tag color={(quickTrop ?? draft?.values.GNSS_bUsePPPRTKTrop ?? 'OFF') === 'ON' ? 'gold' : 'default'}>
                  对流层 {(quickTrop ?? draft?.values.GNSS_bUsePPPRTKTrop ?? 'OFF') === 'ON' ? 'ON' : 'OFF'}
                </Tag>
              </>
            )}
          </Space>
          <Space size={6} style={{ marginLeft: 'auto' }}>
            <Button size="small" type="text" onClick={() => setShowRunConfig(true)}>
              展开配置
            </Button>
            <Button size="small" onClick={() => setTab('settings')}>
              数据源
            </Button>
          </Space>
        </div>
      ) : (
        <>
          <div className="live-identity-controls">
            <label>
              方案名称
              <Input
                aria-label="实时方案名称"
                value={label}
                readOnly
                suffix={
                  <Button
                    type="link"
                    size="small"
                    disabled={submitting || live?.state === 'starting'}
                    onClick={() => onRename(editorKey, label)}
                  >
                    改名
                  </Button>
                }
                placeholder="如 HC · 连续 AR"
              />
            </label>
            <label>
              测站 / 同站对比组
              <Input
                aria-label="实时测站分组"
                value={station}
                disabled={active}
                maxLength={80}
                onChange={(e) => {
                  setStation(e.target.value);
                  editor.station = e.target.value;
                }}
                placeholder="同一物理测站填写相同名称"
              />
            </label>
          </div>
          <div className="live-quick-controls">
            <span>下次启动配置</span>
            <Space wrap>
              <label>解算类型</label>
              <Select
                aria-label="实时快捷解算类型"
                value={quickMode ?? draft?.values.GNSS_PMode ?? '3'}
                disabled={!draft || active}
                onChange={(v) => updateQuick('GNSS_PMode', v)}
                options={[
                  { value: '0', label: '仅录制数据' },
                  { value: '2', label: 'PPP 动态' },
                  { value: '3', label: 'PPP 静态' },
                  { value: '6', label: 'RTK 动态' },
                  { value: '7', label: 'RTK 静态' },
                  { value: '8', label: 'RTK 移动基线' },
                ]}
              />
              <label style={{ display: recordOnly ? 'none' : undefined }}>GNSS_ARMode</label>
              <Select
                style={{ display: recordOnly ? 'none' : undefined }}
                aria-label="实时快捷 AR 模式"
                value={quickAr ?? draft?.values.GNSS_ARMode ?? '0'}
                disabled={
                  !draft ||
                  active ||
                  (!isRtk && ['HAS', 'B2B'].includes(productType ?? draft?.values.PRODUCT_NTRIP_Type ?? 'SSR'))
                }
                onChange={(v) => updateQuick('GNSS_ARMode', v)}
                options={[
                  { value: '0', label: '0 · 关闭 AR' },
                  { value: '1', label: '1 · 单历元' },
                  { value: '2', label: '2 · 连续' },
                  { value: '3', label: '3 · 固定保持' },
                ]}
              />
              {!recordOnly && !isRtk && (
                <>
                  <Checkbox
                    disabled={!draft || active}
                    checked={(quickIono ?? draft?.values.GNSS_bUsePPPRTKIono ?? 'OFF') === 'ON'}
                    onChange={(e) => updateQuick('GNSS_bUsePPPRTKIono', e.target.checked ? 'ON' : 'OFF')}
                  >
                    区域电离层
                  </Checkbox>
                  <Checkbox
                    disabled={!draft || active}
                    checked={(quickTrop ?? draft?.values.GNSS_bUsePPPRTKTrop ?? 'OFF') === 'ON'}
                    onChange={(e) => updateQuick('GNSS_bUsePPPRTKTrop', e.target.checked ? 'ON' : 'OFF')}
                  >
                    区域对流层
                  </Checkbox>
                </>
              )}
              <Button onClick={() => setTab('settings')}>配置 / 拖入 OPT</Button>
              {active && (
                <Button type="text" size="small" onClick={() => setShowRunConfig(false)}>
                  收起配置
                </Button>
              )}
            </Space>
          </div>
        </>
      )}
      {live?.statusError && (
        <Alert
          type="warning"
          showIcon
          title="状态日志读取异常"
          description={live.statusError}
          style={{ marginBottom: 16 }}
        />
      )}
      {live?.parseError && (
        <Alert
          type="error"
          showIcon
          title="实时日志解析异常"
          description={live.parseError}
          style={{ marginBottom: 16 }}
        />
      )}
      {live && live.receivedEpochs > 0 && !(live.bufferedEpochs ?? live.epochs.length) && (
        <Alert
          type="warning"
          showIcon
          title={`日志已读取 ${live.receivedEpochs} 个历元，尚无有效定位`}
          description="已读取历元尚无可用的位置坐标，无法生成 ENU。请检查最近历元的解状态、XYZ、广播星历、观测信号与产品支持。"
          style={{ marginBottom: 16 }}
        />
      )}
      <div className={`metrics ${recordOnly ? 'metrics-four' : 'metrics-five'}`}>
        {recordOnly ? (
          <>
            <Metric label="运行模式" value="仅录制" detail="GNSS_PMode = 0" accent="#58d8af" />
            <Metric
              label="累计接收"
              value={formatBytes((heartbeat?.streams ?? []).reduce((n, s) => n + s.bytes, 0))}
              detail={`${heartbeat?.streams?.filter((s) => s.state === 2).length ?? 0} 路已连接`}
            />
            <Metric
              label="当前接收速率"
              value={`${(Object.values(rates).reduce((n, v) => n + v, 0) / 1024).toFixed(2)}`}
              detail="KiB / s"
            />
            <Metric
              label="已写入文件"
              value={formatBytes((live?.recordingFiles ?? []).reduce((n, f) => n + f.bytes, 0))}
              detail={`${live?.recordingFiles?.length ?? 0} 个原始流文件`}
            />
          </>
        ) : (
          <>
            <Metric
              label={metricView.solutionLabel}
              value={metricView.solution}
              detail={
                liveFixStats.isFixed
                  ? `连续固定 ${liveFixStats.fixStreakSec}s · TTFF ${liveFixStats.ttffSec ?? 0}s`
                  : liveFixStats.ttffSec !== null
                    ? `曾固定 (TTFF ${liveFixStats.ttffSec}s) · ${metricView.epochDetail}`
                    : metricView.epochDetail
              }
              accent={metricView.stale ? '#ecb65c' : '#58d8af'}
            />
            <Metric
              label="近窗定位稳定度"
              value={
                liveStability ? `${liveStability.horizCm.toFixed(1)} / ${liveStability.vertCm.toFixed(1)}` : '— / —'
              }
              unit={liveStability ? 'cm' : undefined}
              detail={liveStability ? `水平 / 高程 STD · 近 ${liveStability.n} 历元` : '等待有效定位历元累积'}
            />
            <Metric
              label={live?.solutionMode === 'RTK' ? '观测 → 双差采纳' : '观测 → 产品与采纳'}
              value={`${val(metrics, 'Obs')} → ${val(metrics, 'FloUse')}`}
              unit="颗"
              detail={
                live?.solutionMode === 'RTK'
                  ? `共视 ${val(metrics, 'Com')} · 双差 ${val(metrics, 'DDS')} (进入 ${val(metrics, 'FloIn')})`
                  : `OC ${val(metrics, 'OC')} · OSB ${val(metrics, 'ARSup')} · 电离层 ${val(metrics, 'IonSup')}`
              }
            />
            <Metric
              label="模糊度 Ratio / 固定星"
              value={`${val(metrics, 'Ratio', 2)} / ${val(metrics, 'FixS')}`}
              detail={`${metricView.arLabel} · 候选 ${val(metrics, 'CanS')} · FixA ${val(metrics, 'FixA')}`}
            />
            {live?.solutionMode === 'RTK' ? (
              <Metric
                label="基站时差与几何"
                value={val(metrics, 'BRAge', 1)}
                unit="s"
                detail={`BRAge · HDOP ${val(metrics, 'HDOP', 2)} / VDOP ${val(metrics, 'VDOP', 2)}`}
              />
            ) : metrics && (metrics.IonS === 3 || metrics.TrpS === 1) ? (
              <Metric
                label="区域大气龄期与湿延"
                value={
                  typeof metrics.PAge === 'number' && metrics.PAge >= 0
                    ? metrics.PAge.toFixed(1)
                    : typeof metrics.ZWD === 'number'
                      ? (metrics.ZWD * 1000).toFixed(1)
                      : '—'
                }
                unit={
                  typeof metrics.PAge === 'number' && metrics.PAge >= 0
                    ? 's'
                    : typeof metrics.ZWD === 'number'
                      ? 'mm'
                      : undefined
                }
                detail={`子网 Net ${val(metrics, 'Net')} · ZWD ${typeof metrics.ZWD === 'number' ? (metrics.ZWD * 1000).toFixed(1) + ' mm' : '—'} · HDOP ${val(metrics, 'HDOP', 2)}`}
              />
            ) : (
              <Metric
                label="湿天顶延迟与几何"
                value={metrics && typeof metrics.ZWD === 'number' ? (metrics.ZWD * 1000).toFixed(1) : '—'}
                unit={metrics && typeof metrics.ZWD === 'number' ? 'mm' : undefined}
                detail={`ZWD 估计 · HDOP ${val(metrics, 'HDOP', 2)} / VDOP ${val(metrics, 'VDOP', 2)}`}
              />
            )}
          </>
        )}
      </div>
      {!recordOnly && (
        <div className="chart-note">
          Ratio 是本历元整数搜索的比值；未通过或确认中也可能有值。是否已固定以 FIX / HOLD 和 FixS / FixA 为准。
        </div>
      )}
      {metricView.stale && !recordOnly && (
        <Alert
          type="warning"
          showIcon
          title="解算历元停止更新"
          description={`最近 ${metricView.ageSeconds === undefined ? '未知' : Math.floor(metricView.ageSeconds)} 秒没有新的有效诊断历元；当前指标已隐藏，历史曲线保留。请检查观测流与解算日志。`}
        />
      )}
      <div className="live-session-strip">
        <span>
          <i className={active ? 'mint-dot' : 'blue-dot'} />
          {live?.label || label || name.replace(/\.opt$/i, '')} {live?.productType && <Tag>{live.productType}</Tag>}
        </span>
        <span>
          状态更新{' '}
          {heartbeat?.arrivalUnix ? new Date(heartbeat.arrivalUnix * 1000).toISOString().slice(11, 19) + ' UTC' : '—'}
        </span>
        <span>
          {heartbeat && now - heartbeat.arrivalUnix > 5 && active ? <Tag color="warning">状态输出延迟</Tag> : null}
          {recordOnly ? '原始文件保存在会话目录' : '缓存最多 3600 历元'}
        </span>
      </div>
      {!recordOnly && !['products', 'settings', 'logs'].includes(tab) && (
        <div className="diagnostic-timebar">
          <Space wrap>
            <Tag color={frozen ? 'warning' : 'success'}>{frozen ? '固定时间窗' : '跟随最新观测'}</Tag>
            <Segmented
              aria-label="实时诊断范围"
              value={recent}
              onChange={(v) => {
                setChartView((current) => ({ ...current, recent: Number(v) }));
                setDiagnosticWindow({});
              }}
              options={[
                { value: 5, label: '5 分钟' },
                { value: 15, label: '15 分钟' },
                { value: 30, label: '30 分钟' },
                { value: 0, label: '缓存全段' },
              ]}
            />
            <Button
              size="small"
              onClick={() => {
                setDiagnosticWindow({});
                setInspectAt(null);
              }}
            >
              恢复实时跟随
            </Button>
            <Tooltip title="开启后鼠标在任意时间图移动时，同页其余图表仅同步显示竖向时间准星，不弹出额外浮窗遮挡曲线">
              <label className="crosshair-toggle">
                <Switch size="small" checked={syncCrosshair} onChange={toggleCrosshair} aria-label="多图准星联动" />
                <span>多图准星</span>
              </label>
            </Tooltip>
          </Space>
          <span className="timebar-range">
            {utcRangeSummary(domain.start, domain.end) || '等待时间范围'} · {visible.diagnostics.length} 个记录
          </span>
        </div>
      )}
      <CrosshairContext.Provider value={crosshairBus}>
        <Tabs
          activeKey={tab}
          onChange={setTab}
          items={[
            {
              key: 'recording',
              destroyOnHidden: true,
              label: '数据录制',
              children: (
                <RecordingMonitor live={live} rates={rates} now={now} active={active} sessionKey={sessionKey} />
              ),
            },
            {
              key: 'position',
              label: '定位曲线',
              children: (
                <>
                  <div style={{ display: positionSection === 'position' ? undefined : 'none' }}>
                    <>
                      <Panel
                        title="ENU 位置变化"
                        extra={
                          <Space wrap>
                            <Segmented
                              size="small"
                              aria-label="实时定位分区"
                              value={positionSection}
                              onChange={setPositionSection}
                              options={[
                                { value: 'position', label: '定位与几何' },
                                { value: 'velocity', label: '独立测速' },
                              ]}
                            />
                            <Tag color={live?.receivedEpochs ? 'success' : 'default'}>
                              {live?.receivedEpochs
                                ? `日志已读取 ${live.receivedEpochs} 历元`
                                : live?.logPath
                                  ? '日志已发现，等待首个完整历元'
                                  : '尚未发现历元日志'}
                            </Tag>
                            {isDesktop() && onResults && live?.outputDir && (
                              <Tooltip title="自动合并该测站全部历史 SOL.log，一键跳转到「分析对比」查看全时段曲线与精度统计">
                                <Button
                                  size="small"
                                  icon={<HistoryOutlined />}
                                  loading={openingHistory}
                                  onClick={() => void openFullHistory()}
                                >
                                  完整历史分析
                                </Button>
                              </Tooltip>
                            )}
                            <SolutionTag value={metrics?.solution} />
                          </Space>
                        }
                      >
                        {live?.epochs.length ? (
                          <EnuChart
                            epochs={positionSlice.epochs}
                            diagnostics={positionSlice.diagnostics}
                            referenceXyz={live.referenceXyz}
                            runId={live.id}
                            timeDomain={positionSlice.enuDomain}
                            onTimeRange={diagnosticRange}
                            view={enuView}
                            onViewChange={setEnuView}
                            colorBy={enuColorBy}
                            onColorByChange={setEnuColorBy}
                            showEvents={enuShowEvents}
                            onShowEventsChange={setEnuShowEvents}
                            persistedOrigin={hubInstanceContext?.inst.referenceXyz ?? null}
                            persistedOriginLabel={
                              hubInstanceContext?.inst.referenceSource === 'manual'
                                ? '手动设置 / 曲线锁定原点'
                                : hubInstanceContext?.inst.referenceSource === 'rtcm-arp'
                                  ? 'RTCM 1005/1006 自动捕获参考坐标'
                                  : undefined
                            }
                            onPersistOrigin={hubInstanceContext ? persistHubOrigin : undefined}
                            toolbarCenter={enuHud}
                            toolbarCenterKey={enuHudKey}
                          />
                        ) : (
                          <NoData
                            text={
                              live?.receivedEpochs
                                ? `已加载 ${live.receivedEpochs} 个历元；当前无有效 XYZ 定位，无法绘制 ENU`
                                : '启动会话后读取 Log=5，收到有效定位后显示 ENU'
                            }
                          />
                        )}
                        <div className="chart-note">
                          {hubInstanceContext?.inst.referenceSource === 'manual'
                            ? '手动/锁定 ENU 原点'
                            : hubInstanceContext?.inst.referenceSource === 'rtcm-arp'
                              ? 'RTCM 1005/1006 自动捕获原点'
                              : '自动首历元 ENU 原点'}
                          ：
                          {(
                            hubInstanceContext?.inst.effectiveReferenceXyz ??
                            hubInstanceContext?.inst.referenceXyz ??
                            live?.referenceXyz
                          )
                            ?.map((n) => n.toFixed(3))
                            .join(', ') ?? '等待首个有效定位'}{' '}
                          m{hubInstanceContext?.inst.antenna ? ` · 接收机天线 ${hubInstanceContext.inst.antenna}` : ''}{' '}
                          ·{' '}
                          {hubInstanceContext?.inst.referenceSource === 'manual'
                            ? '最高优先级，切站或重启软件均保持不变。'
                            : hubInstanceContext?.inst.referenceSource === 'rtcm-arp'
                              ? '已自动采用观测流 RTCM3 标称坐标；点击曲线点可覆盖为手动锁定原点。'
                              : '点击曲线任一点或均值可固定为该站永久原点。'}
                        </div>
                      </Panel>
                      <div className="live-two-column">
                        <Panel title="解算参与卫星数">
                          <MetricHistory
                            history={positionSlice.diagnostics}
                            keys={
                              live?.solutionMode === 'SPP'
                                ? ['SPP']
                                : mode === 'RTK'
                                  ? ['SPP', 'FLO', 'AR']
                                  : ['SPP', 'FLO', 'INO', 'AR']
                            }
                            label="解算参与卫星数"
                            unit="颗"
                          />
                        </Panel>
                        <Panel title="浮点几何 DOP">
                          <MetricHistory
                            history={positionSlice.diagnostics}
                            keys={['HDOP', 'VDOP']}
                            label="实时几何 DOP"
                            unit=""
                          />
                        </Panel>
                      </div>
                    </>
                  </div>
                  {positionSection === 'velocity' && (
                    <>
                      <div className="diagnostic-subnav" style={{ marginBottom: 12 }}>
                        <Segmented
                          size="small"
                          aria-label="实时定位分区"
                          value={positionSection}
                          onChange={setPositionSection}
                          options={[
                            { value: 'position', label: '定位与几何' },
                            { value: 'velocity', label: '独立测速' },
                          ]}
                        />
                      </div>
                      <VelocityDiagnostics {...diagProps} />
                    </>
                  )}
                </>
              ),
            },
            ...(!recordOnly && live?.id
              ? [
                  {
                    key: 'satellites',
                    destroyOnHidden: true,
                    label: '卫星详情',
                    children: (
                      <SatelliteDetails
                        sessionKey={live.sessionKey}
                        runId={live.id}
                        sample={Number(draft?.values.GNSS_RoveSampleTime) || 1}
                        active={!!active}
                      />
                    ),
                  },
                ]
              : []),
            {
              key: 'products',
              destroyOnHidden: true,
              label: mode === 'RTK' ? '数据源与同步' : '产品监控',
              children:
                mode === 'RTK' ? (
                  <DataSources results={[model]} live={active} />
                ) : (
                  <>
                    <div className="stream-cards">
                      {displayStreams.length ? (
                        displayStreams.map((item) => {
                          const s = item.raw;
                          const status = streamLabel(s, now, active || isHubSession);
                          const rateBps = item.rateBytesPerSec ?? rates[s.role] ?? 0;
                          return (
                            <section className="stream-card" key={item.key}>
                              <header>
                                <strong>{item.title}</strong>
                                <Space size={6}>
                                  <Tag color={status.color} style={{ margin: 0 }}>
                                    {status.label}
                                  </Tag>
                                  {isDesktop() && item.toggleTarget && (
                                    <Tooltip title="开启或停用流池中的此路数据流（同步至流与站点）">
                                      <Switch
                                        size="small"
                                        checked={item.streamEnabled}
                                        onChange={(checked) =>
                                          void workbenchEngine
                                            .toggleHubStream(item.toggleTarget!, checked)
                                            .then(() =>
                                              message.success(
                                                checked ? `已开启 ${item.title}` : `已停用 ${item.title}`,
                                              ),
                                            )
                                            .catch((e) => message.error(String(e)))
                                        }
                                      />
                                    </Tooltip>
                                  )}
                                </Space>
                              </header>
                              {(item.endpoint || item.accountLabel) && (
                                <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 4 }}>
                                  {[item.endpoint, item.accountLabel].filter(Boolean).join(' · ')}
                                </div>
                              )}
                              {item.errorText && s.state !== 2 && (
                                <div style={{ fontSize: 12, color: '#ecb65c', marginBottom: 6 }}>{item.errorText}</div>
                              )}
                              <div className="stream-rate">
                                {(rateBps / 1024).toFixed(2)}
                                <small>KiB / s</small>
                              </div>
                              <dl>
                                <dt>累计接收</dt>
                                <dd>{(s.bytes / 1024 / 1024).toFixed(2)} MiB</dd>
                                <dt>最近到达</dt>
                                <dd>
                                  {s.lastArrival
                                    ? new Date(s.lastArrival * 1000).toISOString().slice(11, 19) + ' UTC'
                                    : '—'}
                                </dd>
                                <dt>RTCM 帧 / HAS 页</dt>
                                <dd>
                                  {s.frames} / {s.hasPages}
                                </dd>
                                <dt>重连尝试</dt>
                                <dd>{s.reconnects}</dd>
                                <dt>排队 / 已推进 / 丢弃帧</dt>
                                <dd>
                                  {s.queued} / {s.committed} / {s.dropped}
                                </dd>
                              </dl>
                            </section>
                          );
                        })
                      ) : (
                        <Panel title="数据源连接">
                          <NoData text="启动后显示各流的实际接收状态" />
                        </Panel>
                      )}
                    </div>
                    <div className="product-cards">{productCards}</div>
                    <div className="live-two-column">
                      <Panel title="产品时效有效卫星数">
                        <MetricHistory
                          history={live?.productHistory ?? []}
                          keys={['orbit', 'clock', 'code', 'phase', 'iono']}
                          label="产品时效覆盖变化"
                          unit="颗"
                        />
                      </Panel>
                      <Panel title="最新产品 age">
                        <MetricHistory
                          history={live?.productHistory ?? []}
                          keys={['orbitAge', 'clockAge', 'codeAge', 'phaseAge', 'ionoAge', 'tropAge']}
                          label="产品 age 变化"
                          unit="s"
                        />
                      </Panel>
                    </div>
                    {(live?.productHistory ?? []).some(
                      (m) => typeof m.trop === 'number' || typeof m.tropGrids === 'number',
                    ) && (
                      <Panel title="区域对流层活跃网络与有效格点数">
                        <MetricHistory
                          history={live?.productHistory ?? []}
                          keys={['trop', 'tropGrids']}
                          label="区域对流层覆盖变化"
                          unit="个"
                        />
                      </Panel>
                    )}
                    <Panel title="当前产品覆盖" extra={<Tag>卫星产品与区域大气场量纲分离</Tag>}>
                      <Table
                        size="small"
                        pagination={false}
                        rowKey={(r) => r.component + r.system}
                        dataSource={products}
                        columns={[
                          {
                            title: '产品',
                            dataIndex: 'component',
                            render: (k: RealtimeProduct['component']) => componentNames[k],
                          },
                          { title: '系统 / 区域', dataIndex: 'system' },
                          {
                            title: '已解码数量',
                            dataIndex: 'decoded',
                            render: (n: number, r) => (r.component === 'trop' ? `${n} 个网络` : `${n} 颗`),
                          },
                          {
                            title: '时效有效数量',
                            dataIndex: 'fresh',
                            render: (n: number, r) => (
                              <span className={n ? 'mint' : ''}>
                                {r.component === 'trop' ? `${n} 个网络` : `${n} 颗`}
                              </span>
                            ),
                          },
                          {
                            title: '有效偏差信号 / 子网 / 格点',
                            dataIndex: 'signals',
                            render: (n: number, r) =>
                              ['code', 'phase'].includes(r.component)
                                ? `${n} 个信号`
                                : r.component === 'iono'
                                  ? `${n} 个网络`
                                  : r.component === 'trop'
                                    ? `${n} 个格点`
                                    : '—',
                          },
                          { title: '最新历元 / GPST', render: (_, r) => `${r.week} / ${r.tow.toFixed(1)}` },
                          { title: '最新 age / s', dataIndex: 'age', render: (v: number) => v.toFixed(1) },
                        ]}
                        locale={{ emptyText: '尚无已解码产品；接收帧可能正在等待观测推进' }}
                      />
                      <div className="chart-note">
                        产品 age 与时效有效均以最新流动站观测历元 GPST（m_RefTime）为基准评估，与解算侧 OC / ARSup /
                        IonSup 时间基准一致。此处区域电离层统计产品流全网播发的 STEC
                        卫星数（代表产品流健康度），测站上空穿刺点是否落在区域格网内由解算侧 IonSup 体现。接收时间为本机
                        UTC，产品历元为 GPST。
                      </div>
                    </Panel>
                  </>
                ),
            },
            {
              key: 'observations',
              label: mode === 'RTK' ? '共视与差分' : '观测与质控',
              destroyOnHidden: true,
              children: (
                <>
                  <div className="diagnostic-subnav">
                    <Segmented
                      aria-label="实时观测分区"
                      value={observationSection}
                      onChange={setObservationSection}
                      options={[
                        { value: 'support', label: '观测支持与质控' },
                        { value: 'metrics', label: '残差与指标' },
                      ]}
                    />
                    <span>{chartInteractionHint}</span>
                  </div>
                  {observationSection === 'support' ? (
                    <ObservationDiagnostics {...diagProps} />
                  ) : (
                    <>
                      <div className="diagnostic-grid">
                        <DiagnosticPanel
                          {...diagProps}
                          title={mode === 'RTK' ? '双差伪距后验 RMS' : '非差伪距后验 RMS'}
                          fields={['FPRMS']}
                          unit="m"
                        />
                        <DiagnosticPanel
                          {...diagProps}
                          title={mode === 'RTK' ? '双差相位后验 RMS' : '非差相位后验 RMS'}
                          fields={['FLRMS']}
                          unit="mm"
                          scale={1000}
                        />
                      </div>
                      <DiagnosticPanel {...diagProps} title="重置与周跳" fields={['FltR', 'SlS', 'Disc']} unit="次" />
                      <Panel
                        title="当前历元诊断"
                        extra={
                          <Button disabled={!live?.history.length} onClick={exportMetrics}>
                            导出指标 CSV
                          </Button>
                        }
                      >
                        <Table
                          rowKey="key"
                          size="small"
                          dataSource={metricRows}
                          pagination={false}
                          columns={[
                            {
                              title: '字段',
                              dataIndex: 'key',
                              render: (k: string) => <span className="mono">{k}</span>,
                            },
                            { title: '含义', dataIndex: 'label' },
                            {
                              title: '当前值',
                              dataIndex: 'value',
                              render: (v: string) => <strong className="mono">{v}</strong>,
                            },
                          ]}
                        />
                        <div className="chart-note">
                          “—” 表示算法未提供、未执行或数值溢出；0 是实际计数。字段按当前 GNSS Log=5 读取，缺测不替换为
                          0。
                        </div>
                      </Panel>
                    </>
                  )}
                </>
              ),
            },
            {
              key: 'ambiguity',
              destroyOnHidden: true,
              label: '模糊度与固定',
              children: <AmbiguityDiagnostics {...diagProps} />,
            },
            mode === 'PPP'
              ? {
                  key: 'atmosphere',
                  destroyOnHidden: true,
                  label: '大气与状态耦合',
                  children: <AtmosphereDiagnostics {...diagProps} />,
                }
              : {
                  key: 'base',
                  destroyOnHidden: true,
                  label: '基站与同步',
                  children: <BaseDiagnostics {...diagProps} />,
                },
            {
              key: 'logs',
              destroyOnHidden: true,
              label: `实时日志 ${live?.logs.length ?? 0}`,
              children: (
                <Panel
                  title="IPSClient 运行日志"
                  extra={
                    <Space>
                      <Select
                        aria-label="实时日志类别"
                        value={logMode}
                        onChange={setLogMode}
                        options={[
                          { value: 'all', label: '全部' },
                          { value: 'errors', label: '警告与错误' },
                          { value: 'diagnostic', label: '固定 / 重置 / Ratio' },
                        ]}
                      />
                      <Checkbox checked={follow} onChange={(e) => setFollow(e.target.checked)}>
                        跟随最新
                      </Checkbox>
                    </Space>
                  }
                >
                  <div className="live-log-search">
                    <Input.Search
                      aria-label="搜索实时日志"
                      placeholder="搜索日志内容"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                    />
                  </div>
                  <div className="live-log-body">
                    {filtered.map((l, i) => (
                      <div key={`${l.time}-${i}`}>
                        <time>{l.time.slice(11, 19)}</time>
                        <span>{l.line}</span>
                      </div>
                    ))}
                    {!filtered.length && <NoData text="暂无匹配的日志" />}
                    <div ref={logEnd} />
                  </div>
                  <div className="chart-note">
                    最新 500 行缓存 · 当前显示最多 300 行 · 定位指标独立读取逐历元日志，不依赖 ULog 输出等级。
                  </div>
                </Panel>
              ),
            },
            { key: 'settings', label: '数据源与配置', children: config },
          ].filter((item) =>
            recordOnly
              ? ['recording', 'settings', 'logs'].includes(item.key)
              : isHubSession
                ? !['recording', 'settings'].includes(item.key)
                : item.key !== 'recording',
          )}
        />
      </CrosshairContext.Provider>
      {inspectAt !== null && (
        <EpochInspector results={inspectorResults} at={inspectAt} onClear={() => setInspectAt(null)} />
      )}
      {live?.outputDir && (
        <div className="live-output">
          <Button
            size="small"
            onClick={() =>
              void invoke('open_live_folder', { sessionId: sessionKey ?? null }).catch((e) => message.error(String(e)))
            }
          >
            打开会话目录
          </Button>
          <Tooltip title={live.outputDir}>
            <span>会话目录 · {live.outputDir}</span>
          </Tooltip>
          <span>
            引擎 {live.engineCommit.slice(0, 12)} · PID {live.processId}
          </span>
        </div>
      )}
    </div>
  );
}
