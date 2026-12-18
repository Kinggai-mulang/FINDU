import capacity from '../../contracts/capacity.json';
import { useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type {
  BatchRemoveStreamsResult,
  BatchUpsertHubStreamsResult,
  EngineInfo,
  HubBulkLaunchRequest,
  HubBulkLaunchStartResult,
  HubGroupInput,
  HubImportSummary,
  HubSourcetableResult,
  HubStorageMaintenanceResult,
  HubStorageOverview,
  HubStreamInput,
  HubStreamTestInput,
  NativeRunRequest,
  NativeSnapshot,
  NativeTask,
  NtripAccountInput,
  OpenHubPathResult,
  RealtimeRequest,
  ResultSet,
  StoppedStreamPromptItem,
  StreamHubSnapshot,
  Task,
  TransferHubInstancesResult,
  RealtimeSnapshot,
  WorkbenchSnapshot,
} from '../../contracts';
import { defaultConfig } from '../domain';
import { isDesktop } from './files';
import { configFromOpt } from './options';
import { LiveSessionBuffer, type LiveCursor, type LiveDelta } from './live-buffers';
import { decodeResults } from './result-wire';

const sameItems = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((item, i) => item === b[i]);
const withConfig = (r: Omit<ResultSet, 'config'>): ResultSet => ({
  ...r,
  config: { ...defaultConfig, name: r.name, mode: r.solutionMode ?? defaultConfig.mode },
});
type DeltaRequest = { sessionId: string; cursor?: LiveCursor; withLogs: boolean };

/**
 * The only bridge between the UI and the Rust runtime. Polls once per second:
 * - `native_snapshot` and `realtime_overview` are small and always read;
 * - realtime buffers arrive through `realtime_deltas`, which returns only epochs the client does not hold,
 *   for the session shown in the monitor and for sessions in a live comparison;
 * - every snapshot slice keeps its identity until it changes, so `useEngine` subscribers re-render only then.
 */
export const defaultPostprocessConcurrency = () => {
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 0;
  if (Number.isFinite(cores) && cores >= 1) {
    return Math.max(1, Math.min(capacity.postprocessRuns, Math.floor(cores)));
  }
  return Math.min(capacity.postprocessRuns, 8);
};

export class WorkbenchEngine {
  private listeners = new Set<() => void>();
  private snapshot: WorkbenchSnapshot = { tasks: [], results: [], logs: [] };
  private native: NativeSnapshot = { tasks: [], logs: [], concurrency: defaultPostprocessConcurrency() };
  private results = new Map<string, ResultSet>();
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;
  private errorReported = false;
  private liveSelectionVersion = 0;
  private analysisVisible = false;
  private realtimeVisible = true;
  private hubVisible = false;
  private hubPollTick = 0;
  private realtime?: RealtimeSnapshot;
  private sessions: RealtimeSnapshot[] = [];
  private streamHub?: StreamHubSnapshot;
  private buffers = new Map<string, LiveSessionBuffer>();
  private selectedLiveId?: string;
  private comparisonKeys: string[] = [];
  private liveResults: ResultSet[] = [];
  private realtimeCompareKeys: string[] = [];
  private liveComparison: ResultSet[] = [];
  private publishedInputs: unknown[] = [];
  private nativeText?: string;
  private overviewText?: string;
  private streamHubText?: string;
  private mappedTasks = new WeakMap<NativeTask, Task>();
  private tasksFor?: NativeSnapshot;
  private visibleAnalysisIds?: Set<string>;
  getSnapshot = () => this.snapshot;

  private publish = () => {
    const incoming = [...this.results.values(), ...this.liveResults];
    const inputs = [this.native, this.realtime, this.sessions, this.streamHub, this.liveComparison, ...incoming];
    if (sameItems(inputs, this.publishedInputs)) return;
    this.publishedInputs = inputs;
    const nativeChanged = this.tasksFor !== this.native;
    this.tasksFor = this.native;
    this.snapshot = {
      realtime: this.realtime,
      realtimeSessions: this.sessions,
      liveComparison: this.liveComparison,
      streamHub: this.streamHub,
      tasks: nativeChanged ? this.native.tasks.map((t) => this.task(t)) : this.snapshot.tasks,
      results: sameItems(incoming, this.snapshot.results) ? this.snapshot.results : incoming,
      logs: nativeChanged ? this.native.logs.slice(-500) : this.snapshot.logs,
    };
    this.listeners.forEach((fn) => fn());
  };

  private task(t: NativeTask): Task {
    const cached = this.mappedTasks.get(t);
    if (cached) return cached;
    const config = configFromOpt(t.request.document.text, t.name);
    const mapped: Task = {
      ...t,
      source: 'ipspos',
      request: { input: t.request.document.sourcePath, outputDir: t.outputDir, config },
      preview: t.preview ? ({ ...t.preview, config } as ResultSet) : undefined,
    };
    this.mappedTasks.set(t, mapped);
    return mapped;
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    if (!this.timer && isDesktop()) {
      void this.poll();
      this.timer = setInterval(() => void this.poll(), 1000);
    }
    return () => {
      this.listeners.delete(fn);
      if (!this.listeners.size) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    };
  };

  private buffer(key: string) {
    let b = this.buffers.get(key);
    if (!b) this.buffers.set(key, (b = new LiveSessionBuffer()));
    return b;
  }

  /** Fetch and apply incremental buffers; the detail session also receives its log tail. */
  private async readDeltas(keys: string[], detailKey?: string) {
    const requests: DeltaRequest[] = [...new Set(keys)].map((sessionId) => ({
      sessionId,
      cursor: this.buffers.get(sessionId)?.cursor(),
      withLogs: sessionId === detailKey,
    }));
    if (!requests.length) return;
    const deltas = await invoke<LiveDelta[]>('realtime_deltas', { requests });
    for (const delta of deltas) {
      const key = delta.summary.sessionKey;
      this.buffer(key).apply(delta, key === detailKey);
    }
  }

  private refreshLiveResults() {
    const next = this.comparisonKeys.flatMap((k) => this.buffers.get(k)?.result() ?? []);
    if (!sameItems(next, this.liveResults)) this.liveResults = next;
  }

  private refreshRealtimeComparison() {
    const next = this.realtimeCompareKeys.flatMap((k) => this.buffers.get(k)?.result() ?? []);
    if (!sameItems(next, this.liveComparison)) this.liveComparison = next;
  }

  private applyHubSnapshot(hub: StreamHubSnapshot): boolean {
    const busy =
      (hub.totals?.runningInstances ?? 0) > 0 ||
      (hub.totals?.onlineStreams ?? 0) > 0 ||
      Boolean(hub.bulkLaunch?.active);
    if (busy) {
      // Active hubs tick telemetry every second; skip ~300 KB JSON.stringify main-thread churn.
      this.streamHub = hub;
      this.streamHubText = undefined;
      return true;
    }
    // Strip updatedAt when idle so untouched snapshots keep their identity and trigger zero renders.
    const idleText = JSON.stringify({ ...hub, updatedAt: '' });
    if (idleText !== this.streamHubText) {
      this.streamHub = hub;
      this.streamHubText = idleText;
      return true;
    }
    return false;
  }

  private async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const shouldPollHub =
        this.hubVisible || Boolean(this.streamHub?.bulkLaunch?.active) || !this.streamHub || this.hubPollTick % 4 === 0;
      this.hubPollTick++;
      const [native, sessions, hub] = await Promise.all([
        invoke<NativeSnapshot>('native_snapshot'),
        invoke<RealtimeSnapshot[]>('realtime_overview'),
        shouldPollHub
          ? invoke<StreamHubSnapshot>('stream_hub_snapshot').catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      // Native and overview payloads are small (no epoch histories), so a full comparison is cheap.
      const nativeText = JSON.stringify(native),
        overviewText = JSON.stringify(sessions);
      if (nativeText !== this.nativeText) {
        this.native = native;
        this.nativeText = nativeText;
      }
      if (overviewText !== this.overviewText) {
        this.sessions = sessions;
        this.overviewText = overviewText;
      }
      if (hub) this.applyHubSnapshot(hub);
      for (const key of this.buffers.keys()) if (!sessions.some((s) => s.sessionKey === key)) this.buffers.delete(key);

      let selected = this.selectedLiveId;
      if (selected === undefined && this.sessions.length) this.selectedLiveId = selected = this.sessions[0].sessionKey;
      const selectionVersion = this.liveSelectionVersion;
      const owner = this.sessions.find((s) => s.sessionKey === selected);
      const showDetail = this.realtimeVisible && !this.analysisVisible;
      const compare =
        this.comparisonKeys.length > 0 &&
        this.analysisVisible &&
        (this.visibleAnalysisIds === undefined ||
          this.comparisonKeys.some((k) => this.visibleAnalysisIds!.has(`live-${k}`)));
      if (compare)
        this.comparisonKeys = this.comparisonKeys.filter((k) => this.sessions.some((s) => s.sessionKey === k));
      const detailKey = showDetail && owner ? owner.sessionKey : undefined;
      const activeRealtimeCompare =
        showDetail && this.realtimeCompareKeys.length > 0
          ? this.realtimeCompareKeys.filter((k) => this.sessions.some((s) => s.sessionKey === k))
          : [];
      await this.readDeltas(
        [...(detailKey ? [detailKey] : []), ...(compare ? this.comparisonKeys : []), ...activeRealtimeCompare],
        detailKey,
      );

      // A selection change while the request was in flight must not show the previous station's data.
      if (this.liveSelectionVersion === selectionVersion && this.selectedLiveId === selected && showDetail) {
        const detail = detailKey ? this.buffers.get(detailKey)?.snapshot() : undefined;
        this.realtime = detail && detail.sessionKey === selected && detail.id === owner?.id ? detail : undefined;
      }
      if (compare) this.refreshLiveResults();
      if (showDetail) this.refreshRealtimeComparison();
      for (const t of this.native.tasks) {
        if (t.resultId && !this.results.has(t.resultId)) {
          const [r] = await decodeResults(await invoke<ArrayBuffer>('native_result', { id: t.resultId }));
          this.results.set(t.resultId, { ...r, config: configFromOpt(t.request.document.text, t.name) });
        }
      }
      this.errorReported = false;
      this.publish();
    } catch (error) {
      if (!this.errorReported) {
        console.error('Native engine poll failed', error);
        this.errorReported = true;
      }
    } finally {
      this.polling = false;
    }
  }

  async submitNative(requests: NativeRunRequest[], concurrency: number) {
    const ids = await invoke<string[]>('submit_native', { requests, concurrency });
    await this.poll();
    return ids;
  }
  selectLive = (id: string) => {
    this.liveSelectionVersion++;
    this.selectedLiveId = id;
    this.realtime = undefined;
    this.publish();
    if (isDesktop()) void this.poll();
  };
  getLiveSelection = () => this.selectedLiveId;
  getRealtimeCompareKeys = () => this.realtimeCompareKeys;
  setRealtimeCompare = async (ids: string[]) => {
    const unique = [...new Set(ids)].slice(0, capacity.comparisonResults);
    this.realtimeCompareKeys = unique;
    const hubIds = unique.filter((k) => k.startsWith('hub-')).map((k) => k.slice(4));
    if (isDesktop() && hubIds.length > 0) {
      await invoke<string[]>('focus_hub_instances', { instanceIds: hubIds }).catch(() => undefined);
      const sessions = await invoke<RealtimeSnapshot[]>('realtime_overview').catch(() => this.sessions);
      const overviewText = JSON.stringify(sessions);
      if (overviewText !== this.overviewText) {
        this.sessions = sessions;
        this.overviewText = overviewText;
      }
    }
    if (isDesktop()) {
      const ready = unique.filter((k) => this.sessions.some((s) => s.sessionKey === k));
      if (ready.length > 0) await this.readDeltas(ready, this.selectedLiveId);
    }
    this.refreshRealtimeComparison();
    this.publish();
  };
  clearRealtimeCompare = () => {
    this.realtimeCompareKeys = [];
    if (this.liveComparison.length > 0) {
      this.liveComparison = [];
      this.publish();
    }
  };
  async compareLive(ids: string[]) {
    if (ids.length > capacity.comparisonResults) throw new Error(`一次最多对比 ${capacity.comparisonResults} 路方案`);
    await this.readDeltas(ids);
    this.comparisonKeys = ids.filter((k) => this.buffers.has(k));
    this.refreshLiveResults();
    this.publish();
    return this.liveResults.map((r) => r.id);
  }
  setAnalysisVisible = (visible: boolean) => {
    this.analysisVisible = visible;
  };
  setRealtimeVisible = (visible: boolean) => {
    this.realtimeVisible = visible;
  };
  setHubVisible = (visible: boolean) => {
    const becameVisible = visible && !this.hubVisible;
    this.hubVisible = visible;
    if (becameVisible && isDesktop()) {
      this.hubPollTick = 0;
      void this.refreshHub().catch(() => undefined);
    }
  };
  setVisibleAnalysisResults = (ids: string[]) => {
    this.visibleAnalysisIds = new Set(ids);
  };
  removeLive = async (key: string) => {
    await invoke('remove_realtime', { sessionId: key });
    this.buffers.delete(key);
    this.comparisonKeys = this.comparisonKeys.filter((k) => k !== key);
    this.liveResults = this.liveResults.filter((r) => r.id !== `live-${key}`);
    this.realtimeCompareKeys = this.realtimeCompareKeys.filter((k) => k !== key);
    this.liveComparison = this.liveComparison.filter((r) => r.id !== `live-${key}`);
    if (this.selectedLiveId === key) {
      this.liveSelectionVersion++;
      this.selectedLiveId = undefined;
      this.realtime = undefined;
    }
    this.publish();
  };
  renameLive = async (key: string, label: string) => {
    await invoke('rename_realtime', { sessionId: key, label });
    await this.poll();
  };
  pauseLive = async (sessionId?: string) => {
    await invoke('pause_realtime', { sessionId: sessionId ?? null });
    await this.poll();
  };
  resumeLive = async (sessionId?: string) => {
    await invoke('resume_realtime', { sessionId: sessionId ?? null });
    await this.poll();
  };
  resetLive = async (sessionId?: string) => {
    await invoke('reset_realtime', { sessionId: sessionId ?? null });
    await this.poll();
  };
  checkHubSolverStreams = (groupIds: string[], instanceIds: string[]) =>
    isDesktop()
      ? invoke<StoppedStreamPromptItem[]>('check_hub_solver_streams', { groupIds, instanceIds })
      : Promise.resolve([]);
  checkLiveRequestStreams = (request: RealtimeRequest) =>
    isDesktop() ? invoke<StoppedStreamPromptItem[]>('check_live_request_streams', { request }) : Promise.resolve([]);
  clearLiveComparison = () => {
    this.comparisonKeys = [];
    this.liveResults = [];
    this.publish();
  };
  info = () => invoke<EngineInfo>('engine_info');
  dismissNative = async (ids: string[]) => {
    await invoke('dismiss_native', { ids });
    ids.forEach((id) => this.results.delete(id));
    await this.poll();
  };
  openNativeFolder = (id: string) => invoke('open_native_folder', { id });
  async importResults(paths: string[]) {
    const ids: string[] = [];
    const chunkSize = 16;
    for (let i = 0; i < paths.length; i += chunkSize) {
      const slice = paths.slice(i, i + chunkSize);
      const incoming = await decodeResults(await invoke<ArrayBuffer>('import_analysis', { paths: slice }));
      for (const r of incoming) {
        this.results.set(r.id, withConfig(r));
        ids.push(r.id);
      }
    }
    this.publish();
    return ids;
  }
  async openArchived(id: string) {
    const [r] = await decodeResults(await invoke<ArrayBuffer>('open_analysis', { id }));
    this.results.set(r.id, withConfig(r));
    this.publish();
    return r.id;
  }
  cancelTask = (id: string) => {
    if (this.native.tasks.some((t) => t.id === id)) {
      void invoke('cancel_native', { id })
        .then(() => this.poll())
        .catch(console.error);
    }
  };
  refreshHub = async () => {
    if (!isDesktop()) return undefined;
    const hub = await invoke<StreamHubSnapshot>('stream_hub_snapshot');
    if (this.applyHubSnapshot(hub)) {
      this.publish();
    }
    return hub;
  };
  upsertHubAccount = async (input: NtripAccountInput) => {
    const id = await invoke<string>('upsert_hub_account', { input });
    await this.refreshHub();
    return id;
  };
  revealHubAccountPassword = (accountId: string) => invoke<string>('reveal_hub_account_password', { accountId });
  removeHubAccount = async (accountId: string) => {
    await invoke('remove_hub_account', { accountId });
    await this.refreshHub();
  };
  upsertHubStream = async (input: HubStreamInput) => {
    const id = await invoke<string>('upsert_hub_stream', { input });
    await this.refreshHub();
    return id;
  };
  batchUpsertHubStreams = async (streams: HubStreamInput[], targetGroupIds: string[]) => {
    const res = await invoke<BatchUpsertHubStreamsResult>('batch_upsert_hub_streams', { streams, targetGroupIds });
    await this.refreshHub();
    return res;
  };
  addHubStreamsToGroups = async (streamIds: string[], targetGroupIds: string[]) => {
    const count = await invoke<number>('add_hub_streams_to_groups', { streamIds, targetGroupIds });
    await this.refreshHub();
    return count;
  };
  removeHubStream = async (streamId: string) => {
    await invoke('remove_hub_stream', { streamId });
    await this.refreshHub();
  };
  toggleHubStream = async (streamId: string, enabled: boolean) => {
    await invoke('toggle_hub_stream', { streamId, enabled });
    await this.refreshHub();
  };
  batchToggleHubStreams = async (streamIds: string[], enabled: boolean) => {
    const count = await invoke<number>('batch_toggle_hub_streams', { streamIds, enabled });
    await this.refreshHub();
    return count;
  };
  batchRetryHubStreams = async (streamIds: string[]) => {
    const count = await invoke<number>('batch_retry_hub_streams', { streamIds });
    await this.refreshHub();
    return count;
  };
  batchRemoveHubStreams = async (streamIds: string[], forceUnbind: boolean) => {
    const res = await invoke<BatchRemoveStreamsResult>('batch_remove_hub_streams', { streamIds, forceUnbind });
    await this.refreshHub();
    return res;
  };
  upsertHubGroup = async (input: HubGroupInput) => {
    const id = await invoke<string>('upsert_hub_group', { input });
    await this.refreshHub();
    return id;
  };
  duplicateHubGroup = async (sourceGroupId: string, newName: string, color: string) => {
    const id = await invoke<string>('duplicate_hub_group', { sourceGroupId, newName, color });
    await this.refreshHub();
    return id;
  };
  transferHubInstances = async (
    sourceGroupId: string,
    targetGroupId: string,
    instanceIds: string[],
    copyOnly: boolean,
  ) => {
    const res = await invoke<TransferHubInstancesResult>('transfer_hub_instances', {
      sourceGroupId,
      targetGroupId,
      instanceIds,
      copyOnly,
    });
    await this.refreshHub();
    return res;
  };
  removeHubGroup = async (groupId: string) => {
    await invoke('remove_hub_group', { groupId });
    await this.refreshHub();
  };
  startHubGroup = async (groupId: string) => {
    await invoke('start_hub_group', { groupId });
    await this.poll();
  };
  stopHubGroup = async (groupId: string) => {
    await invoke('stop_hub_group', { groupId });
    await this.poll();
  };
  stopAllHub = async () => {
    await invoke('stop_all_hub');
    await this.poll();
  };
  startAllHubGroups = async () => {
    const count = await invoke<number>('start_all_hub_groups');
    await this.poll();
    return count;
  };
  launchHubBulk = async (request: HubBulkLaunchRequest) => {
    const res = await invoke<HubBulkLaunchStartResult>('launch_hub_bulk', { request });
    void this.refreshHub();
    return res;
  };
  cancelHubBulkLaunch = async () => {
    const cancelled = await invoke<boolean>('cancel_hub_bulk_launch');
    void this.refreshHub();
    return cancelled;
  };
  dismissHubBulkLaunch = async () => {
    await invoke('dismiss_hub_bulk_launch');
    void this.refreshHub();
  };
  toggleHubInstance = async (groupId: string, instanceId: string, enabled: boolean, isolateIfStarting = false) => {
    await invoke('toggle_hub_instance', { groupId, instanceId, enabled, isolateIfStarting });
    await this.poll();
  };
  batchToggleHubInstances = async (instanceIds: string[], enabled: boolean) => {
    const count = await invoke<number>('batch_toggle_hub_instances', { instanceIds, enabled });
    await this.poll();
    return count;
  };
  resetHubInstance = async (groupId: string, instanceId: string) => {
    await invoke('reset_hub_instance', { groupId, instanceId });
    await this.poll();
  };
  setHubInstanceReferenceXyz = async (
    groupId: string,
    instanceId: string,
    referenceXyz: [number, number, number] | null,
  ) => {
    const saved = await invoke<[number, number, number] | null>('set_hub_instance_reference_xyz', {
      groupId,
      instanceId,
      referenceXyz,
    });
    await this.poll();
    return saved;
  };
  openHubStreamFolder = (streamId: string) => invoke<OpenHubPathResult>('open_hub_stream_folder', { streamId });
  openHubInstanceFolder = (groupId: string, instanceId: string) =>
    invoke<OpenHubPathResult>('open_hub_instance_folder', { groupId, instanceId });
  toggleHubStreamRecord = async (streamId: string, recordRaw: boolean) => {
    await invoke('toggle_hub_stream_record', { streamId, recordRaw });
    await this.refreshHub();
  };
  batchToggleHubStreamRecord = async (streamIds: string[], recordRaw: boolean) => {
    const count = await invoke<number>('batch_toggle_hub_stream_record', { streamIds, recordRaw });
    await this.refreshHub();
    return count;
  };
  getHubStorageOverview = () => invoke<HubStorageOverview>('hub_storage_overview');
  maintainHubStorage = async (opts: {
    compressPastRaw: boolean;
    cleanExpired: boolean;
    rawRetentionDays?: number;
    solRetentionDays?: number;
  }) => {
    const res = await invoke<HubStorageMaintenanceResult>('maintain_hub_storage', {
      compressPastRaw: opts.compressPastRaw,
      cleanExpired: opts.cleanExpired,
      rawRetentionDays: opts.rawRetentionDays ?? null,
      solRetentionDays: opts.solRetentionDays ?? null,
    });
    await this.refreshHub();
    return res;
  };
  prepareHubHistoryLogs = (paths: string[], mergeIntoOne: boolean, mergedName?: string) =>
    invoke<string[]>('prepare_hub_history_logs', {
      paths,
      mergeIntoOne,
      mergedName: mergedName ?? null,
    });
  prepareLiveHistoryLog = (outputDir: string, label?: string) =>
    invoke<string[]>('prepare_live_history_log', {
      outputDir,
      label: label ?? null,
    });
  prepareHubBatchHistoryLogs = (
    items: import('../../contracts').HubBatchHistoryItem[],
    sinceDate?: string | null,
    untilDate?: string | null,
  ) =>
    invoke<import('../../contracts').HubBatchHistoryResult>('prepare_hub_batch_history_logs', {
      items,
      sinceDate: sinceDate || null,
      untilDate: untilDate || null,
    });
  classifyPostFiles = (paths: string[], mode?: string) =>
    invoke<import('../../contracts').ClassifiedPostFiles>('classify_post_files', {
      paths,
      mode: mode ?? null,
    });
  openHubStorageRoot = (kind: 'raw' | 'hub') => invoke<OpenHubPathResult>('open_hub_storage_root', { kind });
  testHubStreamConnection = (input: HubStreamTestInput) => invoke<string>('test_hub_stream_connection', { input });
  focusHubInstances = async (instanceIds: string[], selectFirst = true) => {
    if (!isDesktop()) return instanceIds;
    const focused = await invoke<string[]>('focus_hub_instances', { instanceIds });
    if (selectFirst && focused[0]) {
      this.selectLive(`hub-${focused[0]}`);
    } else {
      await this.poll();
    }
    return focused;
  };
  browseHubInstance = async (instanceId: string) => {
    if (isDesktop()) await invoke('browse_hub_instance', { instanceId });
  };
  fetchHubSourcetable = (casterHost: string, casterPort: number, accountId?: string | null) =>
    invoke<HubSourcetableResult>('hub_sourcetable', {
      casterHost,
      casterPort,
      accountId: accountId || null,
    });
  importLegacyOptToHub = async (path: string, targetGroupId?: string | null) => {
    const instId = await invoke<string>('import_legacy_opt_to_hub', {
      path,
      targetGroupId: targetGroupId || null,
    });
    await this.refreshHub();
    return instId;
  };
  exportHubConfig = () => invoke<string>('export_hub_config');
  importHubConfig = async (jsonText: string, replace: boolean) => {
    const summary = await invoke<HubImportSummary>('import_hub_config', { jsonText, replace });
    await this.refreshHub();
    return summary;
  };
}
export const workbenchEngine = new WorkbenchEngine();

/**
 * Subscribe to one slice of the workbench snapshot. Return a property of the snapshot, never a derived array,
 * so components re-render only when that slice changes.
 */
export function useEngine<T>(select: (snapshot: WorkbenchSnapshot) => T): T {
  return useSyncExternalStore(workbenchEngine.subscribe, () => select(workbenchEngine.getSnapshot()));
}
