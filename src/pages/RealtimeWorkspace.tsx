import capacity from '../../contracts/capacity.json';
import { realtimeDisplay } from '../services/realtime-display';
import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Alert,
  App,
  Button,
  Input,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
} from 'antd';
import {
  CaretDownOutlined,
  CaretRightOutlined,
  FolderOpenOutlined,
  PlusOutlined,
  ReloadOutlined,
  SlidersOutlined,
  SwapOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import type {
  HubGroupInput,
  HubGroupView,
  HubInstanceRuntimeView,
  RealtimeDocument,
  RealtimeSnapshot,
  Solution,
} from '../../contracts';
import RealtimeMonitor, { defaultRealtimeChartView, type StationNav } from './RealtimeMonitor';
import { RealtimeComparePanel, type CompareTargetMeta } from './realtime/RealtimeComparePanel';
import { groupToDraft, instanceSubtitle } from './hub/helpers';
import { StationConfigDrawer } from './hub/StationConfigDrawer';
import { BatchHistoryCompareButton } from '../components/BatchHistoryCompareButton';
import { stationPillMeta } from '../components/DayNightGlobe';
import {
  forgetRealtimeDraft,
  manualSource,
  seedRealtimeDraft,
  realtimeDraftRequest,
  realtimeEditors,
} from '../services/realtime-drafts';
import { useEngine, workbenchEngine } from '../services/native-engine';
import { isDesktop } from '../services/files';
import { useOptDrop } from '../services/opt-drop';
import { sessionName, compactSessionName, nextOrdinal } from '../services/session-names';
import { Metric, PageHeading, Panel, SolutionTag } from '../components/common';
import { SequenceSwitcher } from '../components/SequenceSwitcher';
import { StartCancelledError, useStoppedStreamsPrompt } from '../components/StoppedStreamsModal';
import '../realtime-workspace.css';

type Pending = { key: string; label: string; station: string; sourcePath: string };
type Row = Pending & { snapshot?: RealtimeSnapshot };
type HubRow = { group: HubGroupView; inst: HubInstanceRuntimeView; running: boolean; productLabel: string };

let savedPending: Pending[] = [];
let savedFocus = '';
let lastSyncedHubPrimary = '';
let savedChecked: string[] = [];
let savedCheckedHubIds: string[] = [];
type StartAttempt = { state: 'starting' | 'failed'; previousRun?: string; error?: string };
let savedAttempts: Record<string, StartAttempt> = {};

const active = (s?: RealtimeSnapshot) => Boolean(s && ['starting', 'running', 'paused', 'stopping'].includes(s.state));
const states = {
  idle: '待启动',
  starting: '正在启动',
  running: '运行中',
  paused: '已暂停',
  stopping: '正在停止',
  stopped: '已停止',
  failed: '失败',
};

const metric = (s: RealtimeSnapshot | undefined, k: string, now: number, d = 0) => {
  const value = realtimeDisplay(s, now).metrics?.[k];
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(d) : '—';
};

export default function RealtimeWorkspace({
  onResults,
  onOpenHub,
  builtinAntenna = false,
}: {
  onResults: (ids: string[]) => void;
  onOpenHub?: () => void;
  builtinAntenna?: boolean;
}) {
  const realtimeSessions = useEngine((s) => s.realtimeSessions);
  const realtime = useEngine((s) => s.realtime);
  const liveComparison = useEngine((s) => s.liveComparison);
  const streamHub = useEngine((s) => s.streamHub);
  const { message } = App.useApp();
  const {
    confirmStoppedStreams,
    confirmStoppedStreamsChoice,
    modalElement: stoppedStreamsModal,
  } = useStoppedStreamsPrompt();

  const [pending, setPendingState] = useState(savedPending);
  const [focus, setFocusState] = useState(() => workbenchEngine.getLiveSelection() ?? savedFocus);
  const [hubChartView, setHubChartView] = useState(defaultRealtimeChartView);
  const [browsingHub, setBrowsingHub] = useState(false);
  const [checked, setCheckedState] = useState(savedChecked);
  const [checkedHubIds, setCheckedHubIdsState] = useState(savedCheckedHubIds);
  const [paths, setPaths] = useState('');
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState<{ key: string; label: string }>();
  const [renameBusy, setRenameBusy] = useState(false);
  const [attempts, setAttemptsState] = useState(savedAttempts);
  const submitting = useRef(new Set<string>());

  const [filter, setFilter] = useState('all');
  const [hubGroupFilter, setHubGroupFilter] = useState('all');
  const [hubStatusFilter, setHubStatusFilter] = useState<
    'all' | 'running' | 'fix' | 'float' | 'spp' | 'error' | 'idle'
  >('all');
  const [hubSearch, setHubSearch] = useState('');
  const [hubTablePage, setHubTablePage] = useState(1);
  const [overviewCollapsed, setOverviewCollapsed] = useState(false);

  const hubInstances = useMemo(() => (streamHub ? streamHub.groups.flatMap((g) => g.instances) : []), [streamHub]);
  const [workspaceMode, setWorkspaceMode] = useState<'cluster' | 'independent'>(() =>
    hubInstances.length > 0 ? 'cluster' : 'independent',
  );
  const effectiveWorkspaceMode: 'cluster' | 'independent' = hubInstances.length > 0 ? workspaceMode : 'independent';

  const [editingGroupDraft, setEditingGroupDraft] = useState<HubGroupInput | null>(null);
  const [editingInstIdx, setEditingInstIdx] = useState<number | null>(null);
  const [savingStationCfg, setSavingStationCfg] = useState(false);

  const setPending = (update: Pending[] | ((previous: Pending[]) => Pending[])) => {
    setPendingState((previous) => {
      const next = typeof update === 'function' ? update(previous) : update;
      savedPending = next;
      return next;
    });
  };
  const setAttempt = (key: string, attempt?: StartAttempt) =>
    setAttemptsState((previous) => {
      const next = { ...previous };
      if (attempt) next[key] = attempt;
      else delete next[key];
      savedAttempts = next;
      return next;
    });
  const setChecked = (ids: string[]) => {
    savedChecked = ids;
    setCheckedState(ids);
  };
  const setCheckedHubIds = (ids: string[]) => {
    savedCheckedHubIds = ids;
    setCheckedHubIdsState(ids);
  };

  const sessions = useMemo(() => realtimeSessions ?? [], [realtimeSessions]);
  const independentSessions = useMemo(() => sessions.filter((s) => !s.sessionKey.startsWith('hub-')), [sessions]);
  const rows: Row[] = useMemo(
    () =>
      [
        ...independentSessions.map((s) => ({
          key: s.sessionKey,
          label: s.label || s.configName,
          station: s.station || '未指定测站',
          sourcePath: s.sourcePath,
          snapshot: s,
        })),
        ...pending.filter((p) => !independentSessions.some((s) => s.sessionKey === p.key)),
      ].sort((a, b) => a.label.localeCompare(b.label, 'zh-CN', { numeric: true })),
    [independentSessions, pending],
  );

  const hubRows: HubRow[] = useMemo(() => {
    if (!streamHub) return [];
    const stmById = new Map(streamHub.streams.map((s) => [s.id, s]));
    return streamHub.groups.flatMap((g) => {
      const grpRunning = g.state === 'running';
      return g.instances.map((inst) => {
        const running = grpRunning && inst.enabled;
        let productLabel: string = inst.effectiveMode;
        if (inst.effectiveMode === 'RTK') {
          const bid = inst.baseObsStreamId ?? g.defaultBaseObsStreamId;
          const bstm = bid ? stmById.get(bid) : undefined;
          productLabel = bstm ? `基站 ${bstm.stationCode || bstm.mountpoint}` : 'RTK';
        } else if (inst.effectiveMode !== 'SPP') {
          const pid = inst.productStreamId ?? g.defaultProductStreamId;
          const pstm = pid ? stmById.get(pid) : undefined;
          productLabel = pstm ? pstm.mountpoint : 'SSR';
        }
        return { group: g, inst, running, productLabel };
      });
    });
  }, [streamHub]);

  const stationPeerCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of hubRows) {
      counts.set(r.inst.station, (counts.get(r.inst.station) ?? 0) + 1);
    }
    return counts;
  }, [hubRows]);

  const displayedHubRows = useMemo(() => {
    const q = hubSearch.trim().toLowerCase();
    return hubRows.filter(({ group, inst, running }) => {
      if (hubGroupFilter !== 'all' && group.id !== hubGroupFilter) return false;
      if (hubStatusFilter === 'running' && !running) return false;
      if (hubStatusFilter === 'idle' && running) return false;
      if (
        hubStatusFilter === 'fix' &&
        (!running || inst.state !== 'running' || (inst.solution !== 'FIX' && inst.solution !== 'HOLD'))
      ) {
        return false;
      }
      if (hubStatusFilter === 'float' && (!running || inst.state !== 'running' || inst.solution !== 'FLOAT')) {
        return false;
      }
      if (hubStatusFilter === 'spp' && (!running || inst.state !== 'running' || inst.solution !== 'SPP')) {
        return false;
      }
      if (hubStatusFilter === 'error' && inst.state !== 'error') return false;
      if (!q) return true;
      return (
        inst.station.toLowerCase().includes(q) ||
        inst.label.toLowerCase().includes(q) ||
        group.name.toLowerCase().includes(q) ||
        inst.effectiveMode.toLowerCase().includes(q)
      );
    });
  }, [hubGroupFilter, hubRows, hubSearch, hubStatusFilter]);

  const hubRunningCount = useMemo(() => hubRows.filter((r) => r.running).length, [hubRows]);

  const starting = (row: Row) =>
    attempts[row.key]?.state === 'starting' && row.snapshot?.id === attempts[row.key]?.previousRun;
  const startError = (row: Row) => (attempts[row.key]?.state === 'failed' ? attempts[row.key].error : undefined);
  const occupied = (row: Row) => active(row.snapshot) || starting(row);

  const focusKey =
    effectiveWorkspaceMode === 'cluster'
      ? hubInstances.some((instance) => instance.liveSessionKey === focus)
        ? focus
        : (hubInstances.find((i) => i.id === streamHub?.focusedInstanceIds?.[0])?.liveSessionKey ??
          hubInstances[0]?.liveSessionKey ??
          '__new__')
      : focus === '__new__' || rows.some((r) => r.key === focus)
        ? focus
        : rows[0]?.key || '__new__';

  const currentHubGroup = streamHub?.groups.find((group) =>
    group.instances.some((instance) => instance.liveSessionKey === focusKey),
  );
  const currentHubInst = currentHubGroup?.instances.find((instance) => instance.liveSessionKey === focusKey);
  const isCurrentHubRunning = Boolean(currentHubGroup?.state === 'running' && currentHubInst?.enabled);

  // Auto-paginate the cluster overview table ONLY when focusKey actively changes
  // (e.g. jumping from StreamHub or switching station via SequenceSwitcher), never on 1 Hz row refreshes.
  const lastAutoPagedFocusKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (effectiveWorkspaceMode !== 'cluster' || !focusKey.startsWith('hub-')) {
      lastAutoPagedFocusKeyRef.current = null;
      return;
    }
    if (displayedHubRows.length === 0) return;
    if (lastAutoPagedFocusKeyRef.current === focusKey) return;
    lastAutoPagedFocusKeyRef.current = focusKey;
    const idx = displayedHubRows.findIndex((r) => r.inst.liveSessionKey === focusKey);
    if (idx >= 0) {
      const targetPage = Math.floor(idx / 6) + 1;
      setHubTablePage((prev) => (prev === targetPage ? prev : targetPage));
    }
  }, [displayedHubRows, effectiveWorkspaceMode, focusKey]);

  const hubMaxPage = Math.max(1, Math.ceil(displayedHubRows.length / 6));
  useEffect(() => {
    setHubTablePage((prev) => (prev > hubMaxPage ? hubMaxPage : prev));
  }, [hubMaxPage]);

  const hubBrowseOptions = useMemo(() => {
    if (!currentHubGroup) return [];
    const runningInGroup =
      currentHubGroup.state === 'running' ? currentHubGroup.instances.filter((i) => i.enabled) : [];
    const pool =
      runningInGroup.length > 0 && runningInGroup.some((i) => i.liveSessionKey === focusKey)
        ? runningInGroup
        : currentHubGroup.instances;
    return pool.map((instance) => ({
      value: instance.liveSessionKey,
      label:
        instance.label &&
        instance.label !== instance.station &&
        instance.label !== `${instance.station} · ${instance.effectiveMode}`
          ? `${instance.station} · ${instance.label}`
          : instance.station,
    }));
  }, [currentHubGroup, focusKey]);

  const chosen = rows.find((r) => r.key === focusKey);
  const chosenSnapshot = sessions.find((s) => s.sessionKey === focusKey);
  const detail = realtime?.sessionKey === focusKey && realtime.id === chosenSnapshot?.id ? realtime : chosenSnapshot;

  const [now, setNow] = useState(() => Date.now() / 1000);
  const running = independentSessions.filter(active).length;
  useEffect(() => {
    if (!running && !hubRunningCount) return;
    setNow(Date.now() / 1000);
    const timer = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(timer);
  }, [running, hubRunningCount]);

  const selected = rows.filter((r) => checked.includes(r.key));
  const checkedHubRows = hubRows.filter((r) => checkedHubIds.includes(r.inst.id));
  const checkedIdleHubIds = checkedHubRows.filter((r) => !r.running).map((r) => r.inst.id);
  const checkedRunningHubIds = checkedHubRows.filter((r) => r.running).map((r) => r.inst.id);
  const mixedCompareKeys = useMemo(
    () => [
      ...checkedHubRows.map((r) => r.inst.liveSessionKey),
      ...selected.filter((r) => r.snapshot && r.snapshot.solutionMode !== 'RECORD').map((r) => r.key),
    ],
    [checkedHubRows, selected],
  );

  const toggleClusterInstance = async (groupId: string, instId: string, next: boolean, stationLabel?: string) => {
    if (next) {
      const stopped = await workbenchEngine.checkHubSolverStreams([], [instId]).catch(() => []);
      if (!(await confirmStoppedStreams(stopped, stationLabel))) return false;
    }
    await workbenchEngine.toggleHubInstance(groupId, instId, next, false);
    return true;
  };

  const select = (key: string) => {
    savedFocus = key;
    setFocusState(key);
    workbenchEngine.selectLive(key);
  };

  const browseHub = async (key: string) => {
    if (browsingHub || key === focusKey) return;
    const instId = key.slice(4);
    const targetRow = hubRows.find((r) => r.inst.id === instId);
    if (!targetRow?.running) {
      select(key);
      return;
    }
    setBrowsingHub(true);
    try {
      await workbenchEngine.browseHubInstance(instId);
      select(key);
    } catch (error) {
      message.error(String(error));
    } finally {
      setBrowsingHub(false);
    }
  };

  const primaryHubFocus = streamHub?.focusedInstanceIds?.[0];
  useEffect(() => {
    if (!primaryHubFocus) return;
    const hubKey = `hub-${primaryHubFocus}`;
    if (primaryHubFocus !== lastSyncedHubPrimary || !savedFocus) {
      lastSyncedHubPrimary = primaryHubFocus;
      savedFocus = hubKey;
      setFocusState(hubKey);
      if (hubInstances.length > 0) setWorkspaceMode('cluster');
      workbenchEngine.selectLive(hubKey);
    }
  }, [hubInstances.length, primaryHubFocus]);

  // Live comparison state synced with WorkbenchEngine.realtimeCompareKeys
  const compareKeys = workbenchEngine.getRealtimeCompareKeys();
  const compareTargets: CompareTargetMeta[] = useMemo(() => {
    return compareKeys.flatMap((sessionKey) => {
      if (sessionKey.startsWith('hub-')) {
        const hit = hubRows.find((r) => r.inst.liveSessionKey === sessionKey);
        if (!hit) return [];
        return [
          {
            sessionKey,
            station: hit.inst.station,
            label: hit.inst.label,
            running: hit.running,
          },
        ];
      }
      const hit = rows.find((r) => r.key === sessionKey);
      if (!hit) return [];
      return [
        {
          sessionKey,
          station: hit.station,
          label: hit.label,
          running: active(hit.snapshot),
        },
      ];
    });
  }, [compareKeys, hubRows, rows]);

  const started = (key: string) => {
    select(key);
  };
  const failed = (key: string, error: string) => setAttempt(key, { state: 'failed', error });

  const rename = async () => {
    if (!renaming || renameBusy) return;
    const label = renaming.label.trim();
    if (!label || renaming.label.length > 512 || /[\r\n]/.test(renaming.label)) {
      message.warning('方案名称不能为空、不能换行，最多 512 个字符');
      return;
    }
    setRenameBusy(true);
    try {
      const session = sessions.find((s) => s.sessionKey === renaming.key);
      if (session) await workbenchEngine.renameLive(renaming.key, label);
      const editor = realtimeEditors.get(renaming.key);
      if (editor) editor.label = label;
      else realtimeEditors.set(renaming.key, { label, output: '', station: session?.station ?? '' });
      setPending((previous) => previous.map((p) => (p.key === renaming.key ? { ...p, label } : p)));
      setRenaming(undefined);
      message.success('方案名称已更新');
    } catch (e) {
      message.error(String(e));
    } finally {
      setRenameBusy(false);
    }
  };

  const startDraft = async (key: string, skipStreamPrompt = false) => {
    if (submitting.current.has(key)) throw new Error('此方案正在提交，请等待启动结果');
    submitting.current.add(key);
    const previousRun = sessions.find((s) => s.sessionKey === key)?.id;
    setAttempt(key, { state: 'starting', previousRun });
    try {
      const request = await realtimeDraftRequest(key);
      if (!request) throw new Error('配置尚未载入，请打开此方案的数据源与配置');
      if (!skipStreamPrompt) {
        const stopped = await workbenchEngine.checkLiveRequestStreams(request).catch(() => []);
        const proceed = await confirmStoppedStreams(
          stopped,
          realtimeEditors.get(key)?.label || request.label || request.station,
        );
        if (!proceed) {
          setAttempt(key);
          throw new StartCancelledError();
        }
      }
      const actualKey = await invoke<string>('start_realtime', { sessionId: key === 'new' ? null : key, request });
      const editor = realtimeEditors.get(key)!;
      if (actualKey !== key) {
        realtimeEditors.set(actualKey, {
          ...editor,
          document: editor.document ? { ...editor.document, values: { ...editor.document.values } } : undefined,
        });
        realtimeEditors.delete(key);
        setAttempt(key);
        setAttempt(actualKey, { state: 'starting' });
      }
      // Retain the row and selection until the next overview contains the native session.
      setPending((previous) =>
        previous.some((p) => p.key === actualKey)
          ? previous
          : [
              ...previous,
              {
                key: actualKey,
                label: editor.label,
                station: editor.station,
                sourcePath: request.sourcePath,
              },
            ],
      );
      return actualKey;
    } catch (error) {
      if (error instanceof StartCancelledError) {
        setAttempt(key);
        throw error;
      }
      failed(key, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      submitting.current.delete(key);
    }
  };

  const load = async (list: string[]) => {
    if (list.length + rows.length > capacity.realtimeRecords) {
      message.warning(`最多保留 ${capacity.realtimeRecords} 路配置与会话，请先移除已结束记录`);
      return;
    }
    setWorkspaceMode('independent');
    setOverviewCollapsed(false);
    setBusy(true);
    try {
      const docs = await Promise.all(list.map((path) => invoke<RealtimeDocument>('import_realtime', { path })));
      const firstOrdinal = nextOrdinal(rows.map((r) => r.label));
      const incoming = docs.map((doc, i) => {
        const key = `plan-${crypto.randomUUID()}`;
        const label = sessionName(doc.name, firstOrdinal + i);
        seedRealtimeDraft(key, doc, label);
        return { key, label, station: doc.values.ROVE_NTRIP_Mountpoint || '未指定测站', sourcePath: doc.sourcePath };
      });
      setPending((previous) => [...previous, ...incoming]);
      setChecked([...checked, ...incoming.map((p) => p.key)]);
      if (incoming[0]) select(incoming[0].key);
      message.success(`已载入 ${incoming.length} 路配置，请核对测站分组与参数后启动`);
    } catch (e) {
      message.error(String(e));
    } finally {
      setBusy(false);
    }
  };

  const { ref: dropRef, dragging } = useOptDrop(load);

  const batchStart = async (targets = selected) => {
    const candidates = targets.filter((r) => !occupied(r));
    if (!candidates.length) return;
    setBusy(true);
    let count = 0;
    let rejected = 0;
    const startedKeys: string[] = [];
    try {
      const preflightLists = await Promise.all(
        candidates.map(async (r) => {
          const ed = realtimeEditors.get(r.key);
          if (!ed?.document || ed.document.sourcePath.startsWith(manualSource)) return [];
          const req = await realtimeDraftRequest(r.key).catch(() => undefined);
          return req ? workbenchEngine.checkLiveRequestStreams(req).catch(() => []) : [];
        }),
      );
      const combinedStopped = preflightLists.flat();
      if (combinedStopped.length > 0) {
        const proceed = await confirmStoppedStreams(
          combinedStopped,
          candidates.length === 1 ? candidates[0].label : `所选 ${candidates.length} 路方案`,
        );
        if (!proceed) return;
      }
      for (const row of candidates) {
        try {
          const skipPrompt =
            combinedStopped.length > 0 || !realtimeEditors.get(row.key)?.document?.sourcePath.startsWith(manualSource);
          await startDraft(row.key, skipPrompt);
          count++;
          startedKeys.push(row.key);
        } catch (err) {
          if (err instanceof StartCancelledError) break;
          rejected++;
        }
      }
      if (count) {
        select(startedKeys[0]);
      }
      if (rejected) message.warning(`${count} 路已提交，${rejected} 路未启动；原因见对应方案行`);
      else if (count) message.success(`已提交 ${count} 路启动请求；逐路状态见列表`);
    } finally {
      setBusy(false);
    }
  };

  const stop = async (key: string) => {
    try {
      await invoke('stop_realtime', { sessionId: key });
    } catch (e) {
      message.error(String(e));
    }
  };

  const remove = async (row: Row) => {
    try {
      if (row.snapshot) await workbenchEngine.removeLive(row.key);
      forgetRealtimeDraft(row.key);
      setAttempt(row.key);
      setPending((previous) => previous.filter((p) => p.key !== row.key));
      setChecked(checked.filter((k) => k !== row.key));
      if (focusKey === row.key) select('__new__');
    } catch (e) {
      message.error(String(e));
    }
  };

  const startInPageCompare = async (sessionKeys: string[]) => {
    const trimmed = sessionKeys.slice(0, capacity.comparisonResults);
    if (trimmed.length < 2) {
      message.info(`请先勾选 2–${capacity.comparisonResults} 路方案进行实时对比`);
      return;
    }
    const isSameActiveCompare =
      compareTargets.length >= 2 &&
      compareKeys.length === trimmed.length &&
      trimmed.every((key, i) => compareKeys[i] === key);
    if (isSameActiveCompare) {
      workbenchEngine.clearRealtimeCompare();
      return;
    }
    if (sessionKeys.length > capacity.comparisonResults) {
      message.info(`一次最多同时实时对比前 ${capacity.comparisonResults} 路方案`);
    }
    try {
      await workbenchEngine.setRealtimeCompare(trimmed);
    } catch (e) {
      message.error(String(e));
    }
  };

  const exportCompareToAnalysis = async (sessionKeys: string[]) => {
    try {
      const ids = await workbenchEngine.compareLive(sessionKeys.slice(0, capacity.comparisonResults));
      if (!ids.length) {
        message.warning('所选会话尚无有效定位历元，请稍候再试');
        return;
      }
      onResults(ids);
    } catch (e) {
      message.error(String(e));
    }
  };

  const fullAnalysis = async (row: Row) => {
    try {
      const ids = await workbenchEngine.importResults([row.snapshot!.outputDir]);
      onResults(ids);
    } catch (e) {
      message.error(String(e));
    }
  };

  const openStationConfig = (group: HubGroupView, instId: string) => {
    const draft = groupToDraft(group);
    const idx = draft.instances.findIndex((i) => i.id === instId);
    if (idx >= 0) {
      setEditingGroupDraft(draft);
      setEditingInstIdx(idx);
    }
  };

  const strip = useRef<HTMLDivElement>(null);
  const [nameBudget, setNameBudget] = useState(24);
  useEffect(() => {
    if (!strip.current) return;
    const observer = new ResizeObserver((e) =>
      setNameBudget(Math.max(10, Math.floor((e[0].contentRect.width / 5 - 42) / 7.8))),
    );
    observer.observe(strip.current);
    return () => observer.disconnect();
  }, []);

  const configured = (key: string, doc: RealtimeDocument, label: string, station: string) => {
    setPending((previous) =>
      previous.map((p) => (p.key === key ? { ...p, label, station, sourcePath: doc.sourcePath } : p)),
    );
    setAttempt(key);
  };

  const displayed = rows.filter((r) => filter === 'all' || r.station === filter);

  const sameStationRunningPeers = useMemo(() => {
    if (!currentHubInst) return [];
    return hubRows
      .filter((r) => r.inst.station === currentHubInst.station && r.running)
      .map((r) => r.inst.liveSessionKey);
  }, [currentHubInst, hubRows]);

  const isMatchingActiveCompare = (keys: string[]) => {
    const trimmed = keys.slice(0, capacity.comparisonResults);
    return (
      compareTargets.length >= 2 &&
      trimmed.length >= 2 &&
      compareKeys.length === trimmed.length &&
      trimmed.every((key, i) => compareKeys[i] === key)
    );
  };
  const checkedHubCompareKeys = checkedHubRows.map((r) => r.inst.liveSessionKey);
  const comparingCheckedHub = isMatchingActiveCompare(checkedHubCompareKeys);
  const comparingSameStation = isMatchingActiveCompare(sameStationRunningPeers);
  const independentCompareKeys = selected
    .filter((r) => r.snapshot && r.snapshot.solutionMode !== 'RECORD')
    .map((r) => r.key);
  const comparingIndependent = isMatchingActiveCompare(independentCompareKeys);

  const stationNav: StationNav | undefined = (() => {
    const hubMode = effectiveWorkspaceMode === 'cluster' && currentHubInst && currentHubGroup;
    const options = hubMode ? hubBrowseOptions : rows.map((r) => ({ value: r.key, label: r.label }));
    const idx = options.findIndex((o) => o.value === focusKey);
    if (idx < 0 || (!hubMode && focusKey === '__new__')) return undefined;
    const prev = idx > 0 ? options[idx - 1] : undefined;
    const next = idx < options.length - 1 ? options[idx + 1] : undefined;
    const go = (key: string) => (hubMode ? void browseHub(key) : select(key));
    return {
      station: hubMode ? currentHubInst.station : (chosen?.station ?? chosen?.label ?? ''),
      groupName: hubMode ? currentHubGroup.name : '独立 OPT',
      groupColor: hubMode ? currentHubGroup.color : undefined,
      position: idx + 1,
      total: options.length,
      prevLabel: prev?.label,
      nextLabel: next?.label,
      onPrev: prev ? () => go(prev.value) : undefined,
      onNext: next ? () => go(next.value) : undefined,
      busy: hubMode ? browsingHub : false,
    };
  })();

  const embeddedHeaderLeft =
    effectiveWorkspaceMode === 'cluster' && currentHubInst && currentHubGroup ? (
      <Space wrap size={12} align="center">
        <span className="rt-group-chip">
          <i style={{ background: currentHubGroup.color }} />
          {currentHubGroup.name}
        </span>
        <h2 className="rt-detail-title">实时监控与诊断 · {currentHubInst.station}</h2>
        <SolutionTag value={currentHubInst.solution as Solution} />
        {currentHubInst.label &&
          currentHubInst.label !== currentHubInst.station &&
          currentHubInst.label !== `${currentHubInst.station} · ${currentHubInst.effectiveMode}` && (
            <Tag>{currentHubInst.label}</Tag>
          )}
        {hubBrowseOptions.length > 1 && (
          <SequenceSwitcher
            prominent
            enableHotkeys
            item="测站"
            context={currentHubGroup.name}
            options={hubBrowseOptions}
            current={focusKey}
            busy={browsingHub}
            onChange={(key) => void browseHub(key)}
          />
        )}
      </Space>
    ) : (
      <Space wrap size={12} align="center">
        <h2 className="rt-detail-title">
          {chosen ? `当前方案 · ${compactSessionName(chosen.label, 28)}` : '新建独立实时方案'}
        </h2>
        {rows.length > 1 && focusKey !== '__new__' && (
          <SequenceSwitcher
            prominent
            enableHotkeys
            item="方案"
            context="独立 OPT"
            options={rows.map((r) => ({ value: r.key, label: r.label }))}
            current={focusKey}
            onChange={select}
          />
        )}
      </Space>
    );

  const embeddedHeaderRight =
    effectiveWorkspaceMode === 'cluster' && currentHubInst && currentHubGroup ? (
      <Space wrap size={8}>
        <Tooltip title={isCurrentHubRunning ? '关闭此测站解算（流池连接保持不变）' : '开启此测站解算'}>
          <Switch
            checked={isCurrentHubRunning}
            checkedChildren="解算中"
            unCheckedChildren="已关闭"
            onChange={(next) =>
              void toggleClusterInstance(currentHubGroup.id, currentHubInst.id, next, currentHubInst.station)
                .then(async (ok) => {
                  if (!ok) return;
                  if (next) {
                    await workbenchEngine.browseHubInstance(currentHubInst.id).catch(() => undefined);
                    select(currentHubInst.liveSessionKey);
                  }
                  message.success(
                    next ? `已开启 ${currentHubInst.station} 解算` : `已关闭 ${currentHubInst.station} 解算`,
                  );
                })
                .catch((e) => message.error(String(e)))
            }
          />
        </Tooltip>
        <Popconfirm
          title="确认在线重置此测站滤波？"
          description="将清空当前测站的模糊度与卡尔曼滤波重新收敛，不影响同组其他测站。"
          okText="确认重置"
          cancelText="取消"
          disabled={!isCurrentHubRunning}
          onConfirm={() =>
            void workbenchEngine
              .resetHubInstance(currentHubGroup.id, currentHubInst.id)
              .then(() => message.success(`已重置 ${currentHubInst.station} 解算滤波`))
              .catch((e) => message.error(String(e)))
          }
        >
          <Button size="small" icon={<ReloadOutlined />} disabled={!isCurrentHubRunning}>
            重置滤波
          </Button>
        </Popconfirm>
        <Button
          size="small"
          icon={<SlidersOutlined />}
          onClick={() => openStationConfig(currentHubGroup, currentHubInst.id)}
        >
          就地配置
        </Button>
      </Space>
    ) : undefined;

  return (
    <div ref={dropRef} className="page multi-live">
      {dragging && <div className="opt-drop-overlay">松开以添加独立实时方案 · 支持多个 OPT</div>}
      <PageHeading
        eyebrow="REALTIME MONITOR"
        title="实时监控"
        description={
          effectiveWorkspaceMode === 'cluster'
            ? '查看各分组测站实时解算态势，支持单站流独立启停、同组快切与最多 6 路页内实时对比。'
            : '导入或拖入独立 IPSClient .opt 方案并发运行，支持多路状态监控与页内实时对比。'
        }
        actions={
          <Space wrap>
            {hubInstances.length > 0 && (
              <Segmented
                value={effectiveWorkspaceMode}
                onChange={(v) => {
                  const mode = v as 'cluster' | 'independent';
                  setWorkspaceMode(mode);
                  if (mode === 'independent' && focusKey.startsWith('hub-')) {
                    select(rows[0]?.key || '__new__');
                  } else if (mode === 'cluster' && !focusKey.startsWith('hub-') && hubInstances[0]) {
                    const target =
                      hubInstances.find((i) => i.id === streamHub?.focusedInstanceIds?.[0]) ?? hubInstances[0];
                    void browseHub(target.liveSessionKey);
                  }
                }}
                options={[
                  { value: 'cluster', label: `集群测站 (${hubRunningCount}/${hubInstances.length})` },
                  { value: 'independent', label: `独立 OPT (${running}/${rows.length})` },
                ]}
              />
            )}
            {effectiveWorkspaceMode === 'independent' && (
              <>
                <Button icon={<PlusOutlined />} onClick={() => select('__new__')}>
                  新建方案
                </Button>
                <Button
                  icon={<UploadOutlined />}
                  disabled={!isDesktop() || busy}
                  onClick={async () => {
                    try {
                      const { open } = await import('@tauri-apps/plugin-dialog');
                      const p = await open({
                        multiple: true,
                        filters: [{ name: 'IPSClient OPT', extensions: ['opt'] }],
                      });
                      if (p) await load(Array.isArray(p) ? p : [p]);
                    } catch (e) {
                      message.error(String(e));
                    }
                  }}
                >
                  导入 OPT
                </Button>
              </>
            )}
          </Space>
        }
      />

      {effectiveWorkspaceMode === 'cluster' && hubInstances.length > 0 && (
        <Panel
          title={`集群测站总览 (${displayedHubRows.length}/${hubRows.length})`}
          extra={
            <Space wrap size={8}>
              {(() => {
                const displayedIds = displayedHubRows.map((r) => r.inst.id);
                const allDisplayedSelected =
                  displayedIds.length > 0 && displayedIds.every((id) => checkedHubIds.includes(id));
                return (
                  <Tooltip
                    title={
                      allDisplayedSelected
                        ? '取消勾选当前筛选下的全部测站'
                        : `勾选当前筛选条件下的全部 ${displayedIds.length} 个测站（可配合历史对比/实时对比批量发送）`
                    }
                  >
                    <Button
                      size="small"
                      type={allDisplayedSelected ? 'primary' : 'default'}
                      ghost={allDisplayedSelected}
                      disabled={!displayedIds.length}
                      onClick={() => setCheckedHubIds(allDisplayedSelected ? [] : displayedIds)}
                    >
                      {allDisplayedSelected ? `取消全选 (${displayedIds.length})` : `全选 (${displayedIds.length})`}
                    </Button>
                  </Tooltip>
                );
              })()}
              <Select
                size="small"
                style={{ minWidth: 165 }}
                value={hubGroupFilter}
                onChange={(gid) => {
                  setHubGroupFilter(gid);
                  if (gid !== 'all') {
                    const grp = streamHub?.groups.find((g) => g.id === gid);
                    const first =
                      (grp?.state === 'running' ? grp.instances.find((i) => i.enabled) : undefined) ??
                      grp?.instances[0];
                    if (first && currentHubGroup?.id !== gid) {
                      void browseHub(first.liveSessionKey);
                    }
                  }
                }}
                options={[
                  { value: 'all', label: `全部分组 (${hubRows.length})` },
                  ...(streamHub?.groups ?? []).map((g) => {
                    const rCnt = g.state === 'running' ? g.instances.filter((i) => i.enabled).length : 0;
                    return {
                      value: g.id,
                      label: `${g.name} (${rCnt}/${g.instances.length})`,
                    };
                  }),
                ]}
              />
              <Select
                size="small"
                style={{ width: 112 }}
                value={hubStatusFilter}
                onChange={setHubStatusFilter}
                options={[
                  { value: 'all', label: '全部状态' },
                  { value: 'running', label: '运行中' },
                  { value: 'fix', label: '固定解' },
                  { value: 'float', label: '浮点解' },
                  { value: 'spp', label: 'SPP 单点' },
                  { value: 'error', label: '异常' },
                  { value: 'idle', label: '已关闭' },
                ]}
              />
              <Input
                size="small"
                allowClear
                style={{ width: 165 }}
                placeholder="搜测站 / 方案..."
                value={hubSearch}
                onChange={(e) => setHubSearch(e.target.value)}
              />
              <Button
                size="small"
                type="text"
                icon={overviewCollapsed ? <CaretRightOutlined /> : <CaretDownOutlined />}
                onClick={() => setOverviewCollapsed((v) => !v)}
              >
                {overviewCollapsed ? '展开总览' : '收起总览'}
              </Button>
            </Space>
          }
        >
          {!overviewCollapsed && (
            <>
              <Table<HubRow>
                size="small"
                rowKey={(r) => r.inst.id}
                dataSource={displayedHubRows}
                pagination={{
                  pageSize: 6,
                  current: hubTablePage,
                  onChange: (page) => setHubTablePage(page),
                  hideOnSinglePage: true,
                  showSizeChanger: false,
                }}
                scroll={{ x: 1120 }}
                rowClassName={(r) => (r.inst.liveSessionKey === focusKey ? 'selected-live-row' : '')}
                rowSelection={{
                  selectedRowKeys: checkedHubIds,
                  onChange: (keys) => setCheckedHubIds(keys.map(String)),
                }}
                onRow={(r) => ({
                  onClick: (e) => {
                    if ((e.target as HTMLElement).closest('.ant-table-selection-column, .ant-checkbox-wrapper')) {
                      return;
                    }
                    void browseHub(r.inst.liveSessionKey);
                  },
                  style: { cursor: 'pointer' },
                })}
                columns={[
                  {
                    title: '测站 / 分组方案',
                    fixed: 'left',
                    width: 215,
                    render: (_, { group, inst }) => {
                      const sub = instanceSubtitle(inst, stationPeerCounts.get(inst.station) ?? 1);
                      return (
                        <div className="live-row-name">
                          <Space size={6}>
                            <span className="rt-compare-dot" style={{ background: group.color }} />
                            <strong>{inst.station}</strong>
                          </Space>
                          <small>
                            {group.name}
                            {sub !== inst.effectiveMode ? ` · ${inst.label}` : ''}
                          </small>
                        </div>
                      );
                    },
                  },
                  {
                    title: '算法 · 产品',
                    width: 155,
                    render: (_, { inst, productLabel }) => (
                      <Space size={6}>
                        <Tag style={{ marginRight: 0 }}>{inst.effectiveMode}</Tag>
                        <span>{productLabel}</span>
                      </Space>
                    ),
                  },
                  {
                    title: '流与运行',
                    width: 165,
                    render: (_, { group, inst, running: instRunning }) => {
                      const pill = stationPillMeta(inst);
                      return (
                        <Space size={8} onClick={(e) => e.stopPropagation()}>
                          <Switch
                            size="small"
                            checked={instRunning}
                            onChange={(next) =>
                              void toggleClusterInstance(group.id, inst.id, next, inst.station)
                                .then(async (ok) => {
                                  if (ok && next && inst.liveSessionKey === focusKey) {
                                    await workbenchEngine.browseHubInstance(inst.id).catch(() => undefined);
                                  }
                                })
                                .catch((e) => message.error(String(e)))
                            }
                          />
                          <Tooltip title={instRunning && inst.waitReason ? `等待：${inst.waitReason}` : undefined}>
                            <Tag
                              color={
                                !instRunning
                                  ? 'default'
                                  : inst.state === 'error'
                                    ? 'error'
                                    : inst.state === 'starting'
                                      ? 'warning'
                                      : 'processing'
                              }
                              style={{ marginRight: 0 }}
                            >
                              {!instRunning
                                ? '已关闭'
                                : inst.state === 'starting'
                                  ? pill.text
                                  : inst.state === 'error'
                                    ? pill.text
                                    : '运行中'}
                            </Tag>
                          </Tooltip>
                        </Space>
                      );
                    },
                  },
                  {
                    title: '解状态',
                    width: 90,
                    render: (_, { inst, running: instRunning }) =>
                      instRunning && inst.epochs > 0 ? <SolutionTag value={inst.solution as Solution} /> : '—',
                  },
                  {
                    title: '观测 / 使用 / 固定',
                    width: 135,
                    render: (_, { inst, running: instRunning }) =>
                      instRunning && inst.epochs > 0 ? `${inst.obsSats} / ${inst.usedSats} / ${inst.fixedSats}` : '—',
                  },
                  {
                    title: 'HDOP / Ratio',
                    width: 120,
                    render: (_, { inst, running: instRunning }) =>
                      instRunning && inst.epochs > 0
                        ? `${inst.hdop != null ? inst.hdop.toFixed(2) : '—'} / ${inst.ratio != null ? inst.ratio.toFixed(1) : '—'}`
                        : '—',
                  },
                  {
                    title: '更新 / 历元',
                    width: 145,
                    render: (_, { inst, running: instRunning }) =>
                      instRunning && inst.lastSolvedUnix > 0
                        ? `${new Date(inst.lastSolvedUnix * 1000).toISOString().slice(11, 19)} / ${inst.epochs}`
                        : '—',
                  },
                  {
                    title: '操作',
                    width: 175,
                    render: (_, { group, inst, running: instRunning }) => (
                      <Space size={4} onClick={(e) => e.stopPropagation()}>
                        <Button size="small" type="link" onClick={() => void browseHub(inst.liveSessionKey)}>
                          监控
                        </Button>
                        <Button size="small" type="link" onClick={() => openStationConfig(group, inst.id)}>
                          配置
                        </Button>
                        {instRunning && (
                          <Popconfirm
                            title="确认重置此测站滤波？"
                            okText="重置"
                            cancelText="取消"
                            onConfirm={() =>
                              void workbenchEngine
                                .resetHubInstance(group.id, inst.id)
                                .then(() => message.success(`已重置 ${inst.station} 滤波`))
                                .catch((e) => message.error(String(e)))
                            }
                          >
                            <Button size="small" type="link">
                              重置
                            </Button>
                          </Popconfirm>
                        )}
                      </Space>
                    ),
                  },
                ]}
              />
              <div className="multi-live-actions">
                <Space wrap>
                  <Button
                    type="primary"
                    disabled={!isDesktop() || !checkedIdleHubIds.length}
                    onClick={() =>
                      void (async () => {
                        const stopped = await workbenchEngine
                          .checkHubSolverStreams([], checkedIdleHubIds)
                          .catch(() => []);
                        const choice = await confirmStoppedStreamsChoice(
                          stopped,
                          `所选 ${checkedIdleHubIds.length} 个测站`,
                        );
                        if (choice.action === 'cancel') return;
                        const res = await workbenchEngine.launchHubBulk({
                          label: `开启所选 ${checkedIdleHubIds.length} 站`,
                          mode: 'instances',
                          instanceIds: checkedIdleHubIds,
                          streamIds: choice.action === 'start-with-streams' ? choice.streamIds : [],
                        });
                        if (res.accepted) {
                          message.success(`已在后台高速拉起 ${checkedIdleHubIds.length} 个测站解算`);
                        } else {
                          message.info(res.message);
                        }
                      })().catch((e) => message.error(String(e)))
                    }
                  >
                    开启所选 · {checkedIdleHubIds.length} 站
                  </Button>
                  <Button
                    danger
                    disabled={!isDesktop() || !checkedRunningHubIds.length}
                    onClick={() =>
                      void workbenchEngine
                        .batchToggleHubInstances(checkedRunningHubIds, false)
                        .then((n) => message.success(`已关闭 ${n} 个测站解算（流池连接保持不断连）`))
                        .catch((e) => message.error(String(e)))
                    }
                  >
                    关闭所选 · {checkedRunningHubIds.length} 站
                  </Button>
                  <Button
                    icon={<SwapOutlined />}
                    type={comparingCheckedHub ? 'primary' : 'default'}
                    ghost={comparingCheckedHub}
                    disabled={checkedHubRows.length < 2}
                    onClick={() => void startInPageCompare(checkedHubCompareKeys)}
                  >
                    {comparingCheckedHub
                      ? `收起实时对比 · ${Math.min(checkedHubRows.length, capacity.comparisonResults)} 路`
                      : `实时对比所选 · ${Math.min(checkedHubRows.length, capacity.comparisonResults)} 路`}
                  </Button>
                  <BatchHistoryCompareButton
                    items={checkedHubRows.map((r) => ({
                      groupId: r.group.id,
                      instanceId: r.inst.id,
                      label: r.inst.label || r.inst.station,
                    }))}
                    onResults={onResults}
                  />
                  {selected.length > 0 && checkedHubRows.length > 0 && mixedCompareKeys.length >= 2 && (
                    <Button
                      icon={<SwapOutlined />}
                      type={isMatchingActiveCompare(mixedCompareKeys) ? 'primary' : 'default'}
                      ghost={isMatchingActiveCompare(mixedCompareKeys)}
                      onClick={() => void startInPageCompare(mixedCompareKeys)}
                    >
                      {isMatchingActiveCompare(mixedCompareKeys)
                        ? '收起跨模式对比'
                        : `跨模式联合对比 (${Math.min(mixedCompareKeys.length, capacity.comparisonResults)} 路)`}
                    </Button>
                  )}
                  {sameStationRunningPeers.length >= 2 && (
                    <Button
                      icon={<SwapOutlined />}
                      type={comparingSameStation ? 'primary' : 'default'}
                      ghost={comparingSameStation}
                      onClick={() => void startInPageCompare(sameStationRunningPeers)}
                    >
                      {comparingSameStation
                        ? `收起同站对比 (${sameStationRunningPeers.length})`
                        : `当前同站对比 (${sameStationRunningPeers.length})`}
                    </Button>
                  )}
                </Space>
                <span>
                  勾选 2–{capacity.comparisonResults}{' '}
                  个测站可在下方同屏实时对比；单站开关仅控制解算池，流池共享连接保持不断连。
                </span>
              </div>
            </>
          )}
        </Panel>
      )}

      {effectiveWorkspaceMode === 'independent' && !overviewCollapsed && rows.length > 0 && (
        <div className="metrics metrics-four">
          <Metric label="正在运行" value={running} detail={`最多 ${capacity.realtimeRuns} 路同时运行`} />
          <Metric label="配置与会话" value={rows.length} detail={`最多保留 ${capacity.realtimeRecords} 路记录`} />
          <Metric label="测站分组" value={new Set(rows.map((r) => r.station)).size} detail="同一物理站点使用相同组名" />
          <Metric
            label="已有定位"
            value={independentSessions.filter((s) => s.bufferedEpochs > 0).length}
            detail="各路最多缓存最近 3600 历元"
          />
        </div>
      )}

      {effectiveWorkspaceMode === 'independent' && rows.length > 0 && (
        <div className="live-session-selector" ref={strip} role="group" aria-label="实时方案切换">
          {rows.map((r) => (
            <Tooltip key={r.key} title={`${r.label} · ${r.sourcePath}`}>
              <button
                className={r.key === focusKey ? 'active' : ''}
                aria-label={`切换 ${r.label}`}
                aria-pressed={r.key === focusKey}
                onClick={() => select(r.key)}
              >
                <i className={active(r.snapshot) ? 'mint-dot' : 'blue-dot'} />
                <span>{compactSessionName(r.label, nameBudget)}</span>
              </button>
            </Tooltip>
          ))}
        </div>
      )}

      {effectiveWorkspaceMode === 'independent' && (
        <Panel
          title={`实时会话总览 (${rows.length})`}
          extra={
            <Space>
              <Select
                aria-label="实时测站筛选"
                size="small"
                value={filter}
                onChange={setFilter}
                style={{ minWidth: 140 }}
                options={[
                  { value: 'all', label: '全部测站' },
                  ...[...new Set(rows.map((r) => r.station))].map((value) => ({ value, label: value })),
                ]}
              />
              <Button
                size="small"
                disabled={!independentSessions.some(active)}
                danger
                onClick={() => void invoke('stop_all_realtime').catch((e) => message.error(String(e)))}
              >
                停止全部
              </Button>
              {rows.length > 0 && (
                <Button
                  size="small"
                  type="text"
                  icon={overviewCollapsed ? <CaretRightOutlined /> : <CaretDownOutlined />}
                  onClick={() => setOverviewCollapsed((v) => !v)}
                >
                  {overviewCollapsed ? '展开总览' : '收起总览'}
                </Button>
              )}
            </Space>
          }
        >
          {!overviewCollapsed && (
            <>
              <div className="multi-live-import">
                <Input
                  aria-label="多路实时 OPT 路径"
                  value={paths}
                  onChange={(e) => setPaths(e.target.value)}
                  placeholder="拖入多个 OPT，或粘贴路径，多个用 | 分隔"
                />
                <Button
                  disabled={!isDesktop() || !paths.trim() || busy}
                  loading={busy}
                  onClick={() =>
                    load(
                      paths
                        .split('|')
                        .map((p) => p.trim())
                        .filter(Boolean),
                    )
                  }
                >
                  载入方案
                </Button>
              </div>
              <Table<Row>
                size="small"
                rowKey="key"
                dataSource={displayed}
                pagination={{ pageSize: 6, hideOnSinglePage: true }}
                scroll={{ x: 1350 }}
                rowClassName={(r) => (r.key === focusKey ? 'selected-live-row' : '')}
                rowSelection={{ selectedRowKeys: checked, onChange: (keys) => setChecked(keys.map(String)) }}
                columns={[
                  {
                    title: '方案 / 测站',
                    fixed: 'left',
                    width: 200,
                    render: (_, r) => (
                      <div className="live-row-name">
                        <Tooltip title={`${r.label} · ${r.sourcePath}`}>
                          <strong>{compactSessionName(r.label, nameBudget)}</strong>
                        </Tooltip>
                        <small>{r.station}</small>
                      </div>
                    ),
                  },
                  {
                    title: '运行状态',
                    width: 180,
                    render: (_, r) => (
                      <div className="live-start-state">
                        <Tag
                          color={
                            startError(r) || r.snapshot?.state === 'failed'
                              ? 'error'
                              : occupied(r)
                                ? 'processing'
                                : 'default'
                          }
                        >
                          {starting(r) ? '正在启动' : startError(r) ? '启动失败' : states[r.snapshot?.state ?? 'idle']}
                        </Tag>
                        {(startError(r) || r.snapshot?.error) && (
                          <span role="alert">{startError(r) || r.snapshot?.error}</span>
                        )}
                      </div>
                    ),
                  },
                  {
                    title: '解状态',
                    width: 90,
                    render: (_, r) =>
                      r.snapshot?.solutionMode === 'RECORD' ? (
                        <Tag color="cyan">仅录制</Tag>
                      ) : (
                        <Tooltip title={realtimeDisplay(r.snapshot, now).epochDetail}>
                          <span>
                            <SolutionTag value={realtimeDisplay(r.snapshot, now).solution} />
                          </span>
                        </Tooltip>
                      ),
                  },
                  {
                    title: '观测 / 支持 / 使用',
                    width: 155,
                    render: (_, r) =>
                      `${metric(r.snapshot, 'Obs', now)} / ${metric(r.snapshot, r.snapshot?.solutionMode === 'RTK' ? 'Com' : 'OC', now)} / ${metric(r.snapshot, 'FloUse', now)}`,
                  },
                  {
                    title: 'HDOP / 搜索 Ratio',
                    width: 130,
                    render: (_, r) => `${metric(r.snapshot, 'HDOP', now, 2)} / ${metric(r.snapshot, 'Ratio', now, 2)}`,
                  },
                  {
                    title: '产品 / 连接',
                    width: 140,
                    render: (_, r) => {
                      const streams = r.snapshot?.heartbeat?.streams ?? [];
                      return (
                        <span>
                          {(r.snapshot?.productType === 'RECORD' ? '原始数据' : r.snapshot?.productType) ||
                            realtimeEditors.get(r.key)?.document?.values.PRODUCT_NTRIP_Type ||
                            '—'}{' '}
                          ·{' '}
                          {!r.snapshot
                            ? '尚未启动'
                            : !active(r.snapshot)
                              ? '已停止接收'
                              : !realtimeDisplay(r.snapshot, now).statusFresh
                                ? '等待状态更新'
                                : `${streams.filter((s) => s.state === 2).length}/${streams.length} 已连接`}
                        </span>
                      );
                    },
                  },
                  {
                    title: '更新 / 已读历元',
                    width: 155,
                    render: (_, r) => (
                      <Tooltip title={r.snapshot?.error || r.snapshot?.parseError || r.sourcePath}>
                        <span>
                          {r.snapshot?.solutionMode === 'RECORD'
                            ? `${((r.snapshot.heartbeat?.streams ?? []).reduce((n, s) => n + s.bytes, 0) / 1048576).toFixed(2)} MiB / ${r.snapshot.recordingFiles?.length ?? 0} 文件`
                            : `${r.snapshot?.logUpdatedAt?.slice(11, 19) || '—'} / ${r.snapshot?.receivedEpochs ?? 0}`}
                        </span>
                      </Tooltip>
                    ),
                  },
                  {
                    title: '操作',
                    width: 320,
                    render: (_, r) => (
                      <Space wrap>
                        <Button size="small" type="link" onClick={() => select(r.key)}>
                          详情 / 配置
                        </Button>
                        <Button
                          size="small"
                          type="link"
                          disabled={busy || starting(r) || r.snapshot?.state === 'starting'}
                          onClick={() => setRenaming({ key: r.key, label: r.label })}
                        >
                          改名
                        </Button>
                        {!active(r.snapshot) && (
                          <Button
                            size="small"
                            type="link"
                            disabled={busy || starting(r)}
                            loading={starting(r)}
                            onClick={() => batchStart([r])}
                          >
                            {startError(r) || r.snapshot?.state === 'failed' ? '重试启动' : '启动此路'}
                          </Button>
                        )}
                        {active(r.snapshot) ? (
                          <Button size="small" type="link" danger onClick={() => stop(r.key)}>
                            停止
                          </Button>
                        ) : (
                          <Button type="link" size="small" disabled={busy || starting(r)} onClick={() => remove(r)}>
                            移除
                          </Button>
                        )}
                        {r.snapshot?.outputDir && (
                          <Button
                            type="link"
                            size="small"
                            icon={<FolderOpenOutlined />}
                            onClick={() =>
                              void invoke('open_live_folder', { sessionId: r.key }).catch((e) =>
                                message.error(String(e)),
                              )
                            }
                          >
                            目录
                          </Button>
                        )}
                        {!active(r.snapshot) && r.snapshot?.solutionMode !== 'RECORD' && r.snapshot?.logPath && (
                          <Button type="link" size="small" onClick={() => fullAnalysis(r)}>
                            完整结果分析
                          </Button>
                        )}
                      </Space>
                    ),
                  },
                ]}
              />
              <div className="multi-live-actions">
                <Space wrap>
                  <Button
                    aria-label="启动所选方案"
                    type="primary"
                    disabled={!isDesktop() || busy || !selected.some((r) => !occupied(r))}
                    loading={busy}
                    onClick={() => batchStart()}
                  >
                    启动所选方案 · {selected.filter((r) => !occupied(r)).length} 路
                  </Button>
                  <Button
                    disabled={!selected.some((r) => active(r.snapshot))}
                    onClick={async () => {
                      for (const row of selected.filter((r) => active(r.snapshot))) await stop(row.key);
                    }}
                  >
                    停止所选
                  </Button>
                  <Button
                    icon={<SwapOutlined />}
                    type={comparingIndependent ? 'primary' : 'default'}
                    ghost={comparingIndependent}
                    disabled={independentCompareKeys.length < 2}
                    onClick={() => void startInPageCompare(independentCompareKeys)}
                  >
                    {comparingIndependent ? '收起实时对比' : '实时对比所选'}
                  </Button>
                  {checkedHubRows.length > 0 && mixedCompareKeys.length >= 2 && (
                    <Button
                      icon={<SwapOutlined />}
                      type={isMatchingActiveCompare(mixedCompareKeys) ? 'primary' : 'default'}
                      ghost={isMatchingActiveCompare(mixedCompareKeys)}
                      onClick={() => void startInPageCompare(mixedCompareKeys)}
                    >
                      {isMatchingActiveCompare(mixedCompareKeys)
                        ? '收起跨模式对比'
                        : `跨模式联合对比 (${Math.min(mixedCompareKeys.length, capacity.comparisonResults)} 路)`}
                    </Button>
                  )}
                </Space>
                <span>已勾选 {selected.length} 路；单路停止仅关闭对应解算器，不影响流池与其它会话。</span>
              </div>
            </>
          )}
        </Panel>
      )}

      {effectiveWorkspaceMode === 'independent' && rows.some((row) => startError(row)) && (
        <Alert
          showIcon
          type="error"
          title="部分方案未能启动"
          description="失败原因已保留在对应行；修改配置后可单路重试，其他方案继续运行。"
        />
      )}

      {compareTargets.length >= 2 && (
        <RealtimeComparePanel
          targets={compareTargets}
          results={liveComparison ?? []}
          activeSessionKey={focusKey}
          onSelectSession={(sessionKey) => {
            if (sessionKey.startsWith('hub-')) {
              void browseHub(sessionKey);
            } else {
              select(sessionKey);
            }
          }}
          onRemoveSession={(sessionKey) => {
            const next = compareKeys.filter((k) => k !== sessionKey);
            if (next.length < 2) {
              workbenchEngine.clearRealtimeCompare();
            } else {
              void workbenchEngine.setRealtimeCompare(next);
            }
          }}
          onClose={() => workbenchEngine.clearRealtimeCompare()}
          onExportToAnalysis={() => void exportCompareToAnalysis(compareKeys)}
          historyAction={(() => {
            const hubCompareItems = compareKeys
              .map((k) => hubRows.find((r) => r.inst.liveSessionKey === k))
              .filter((r): r is HubRow => Boolean(r))
              .map((r) => ({
                groupId: r.group.id,
                instanceId: r.inst.id,
                label: r.inst.label || r.inst.station,
              }));
            return hubCompareItems.length > 0 ? (
              <BatchHistoryCompareButton
                size="small"
                label={`完整历史对比 (${hubCompareItems.length})`}
                items={hubCompareItems}
                onResults={onResults}
              />
            ) : null;
          })()}
        />
      )}

      <RealtimeMonitor
        embedded
        embeddedHeaderLeft={embeddedHeaderLeft}
        embeddedHeaderRight={embeddedHeaderRight}
        stationNav={stationNav}
        builtinAntenna={builtinAntenna}
        onOpenHub={onOpenHub}
        onResults={onResults}
        key={focusKey}
        chartView={focusKey !== '__new__' ? hubChartView : undefined}
        onChartViewChange={focusKey !== '__new__' ? setHubChartView : undefined}
        sessionKey={focusKey === '__new__' ? undefined : focusKey}
        nameOrdinal={Number(chosen?.label.match(/^([0-9]+)_/)?.[1]) || nextOrdinal(rows.map((r) => r.label))}
        onConfigured={configured}
        onRename={(key, label) => setRenaming({ key, label })}
        snapshot={detail}
        onStarted={started}
        onStartRequest={startDraft}
        onStartFailed={failed}
        startError={
          attempts[focusKey === '__new__' ? 'new' : focusKey]?.state === 'failed'
            ? attempts[focusKey === '__new__' ? 'new' : focusKey]?.error
            : undefined
        }
        submitting={chosen ? starting(chosen) : false}
        handleDrop={false}
      />

      <Modal
        title="修改方案名称"
        open={!!renaming}
        confirmLoading={renameBusy}
        okText="保存"
        cancelText="取消"
        cancelButtonProps={{ disabled: renameBusy }}
        closable={!renameBusy}
        maskClosable={!renameBusy}
        onCancel={() => !renameBusy && setRenaming(undefined)}
        onOk={() => void rename()}
      >
        <Input
          aria-label="新的方案名称"
          value={renaming?.label ?? ''}
          maxLength={512}
          disabled={renameBusy}
          onChange={(e) => setRenaming((r) => (r ? { ...r, label: e.target.value } : r))}
          onPressEnter={() => void rename()}
        />
        <div className="chart-note">名称用于方案列表与实时对比，运行中的方案可直接改名。</div>
      </Modal>

      <StationConfigDrawer
        open={editingInstIdx != null}
        hub={streamHub}
        group={editingGroupDraft}
        instanceIndex={editingInstIdx}
        groupRunning={streamHub?.groups.find((g) => g.id === editingGroupDraft?.id)?.state === 'running'}
        busy={savingStationCfg}
        onUpdateInstance={(idx, patch) => {
          if (!editingGroupDraft) return;
          const next = [...editingGroupDraft.instances];
          if (!next[idx]) return;
          next[idx] = { ...next[idx], ...patch };
          setEditingGroupDraft({ ...editingGroupDraft, instances: next });
        }}
        onResetToGroupDefault={(idx) => {
          if (!editingGroupDraft) return;
          const next = [...editingGroupDraft.instances];
          const cur = next[idx];
          if (!cur) return;
          next[idx] = {
            ...cur,
            profileOverride: null,
            productStreamId: null,
            biasStreamId: null,
            atmoStreamId: null,
            baseObsStreamId: null,
            storageLevelOverride: null,
          };
          setEditingGroupDraft({ ...editingGroupDraft, instances: next });
        }}
        onSave={async (patchedGroup) => {
          setSavingStationCfg(true);
          try {
            await workbenchEngine.upsertHubGroup(patchedGroup);
            message.success('已保存测站配置并生效');
            setEditingInstIdx(null);
          } catch (e) {
            message.error(String(e));
          } finally {
            setSavingStationCfg(false);
          }
        }}
        onClose={() => setEditingInstIdx(null)}
      />
      {stoppedStreamsModal}
    </div>
  );
}
