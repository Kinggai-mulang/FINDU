/**
 * Shared contracts for the BNC-style 500-station Stream & Solver Hub (`stream_hub.rs`).
 * Credentials never appear in snapshot payloads; `hasPassword` indicates a stored secret.
 */
import type { DomainTier, DynamicsTier, EnvironmentTier, NtripMountpoint, ObsQualityTier } from './index';

export type HubStreamKind = 'OBS' | 'SSR' | 'EPH' | 'BIAS' | 'ATMO';
/** Wire framing protocol hint; IPSPOS BetaV0.631+ auto-detects RTCM3/Unicore/UBX/SBF under AUTO. */
export type HubStreamFormat = 'AUTO' | 'RTCM3' | 'UNICORE' | 'RAW';
export type HubProductType = 'SSR' | 'HAS' | 'B2B';
export type HubRequestMode = 'V1' | 'V2';
export type HubSolverMode = 'SPP' | 'PPP' | 'PPP-AR' | 'PPP-RTK' | 'PPP-LEO' | 'RTD' | 'RTK';
export type HubStorageLevel = 0 | 1 | 2;

export interface NtripAccountInput {
  id?: string;
  label: string;
  casterHost: string;
  casterPort: number;
  poolTag?: string;
  user: string;
  /** Leave empty when updating an existing account to keep its saved password. */
  password?: string;
  maxStreams: number;
  enabled: boolean;
}

export interface NtripAccountView {
  id: string;
  label: string;
  casterHost: string;
  casterPort: number;
  poolTag: string;
  user: string;
  hasPassword: boolean;
  maxStreams: number;
  enabled: boolean;
  activeStreams: number;
  bps: number;
  bytesTotal: number;
  authFailures: number;
  lastError: string | null;
}

export interface HubStreamInput {
  id?: string;
  name: string;
  kind: HubStreamKind;
  /** Multi-role capability tags (e.g. `['BIAS', 'ATMO']` for PLANET, `['OBS', 'SSR']` for UBX). */
  roles?: HubStreamKind[];
  casterHost: string;
  casterPort: number;
  mountpoint: string;
  /** Specific account id, or null/empty to load-balance across the caster's account pool. */
  accountId?: string | null;
  anonymous?: boolean;
  nmea?: boolean;
  details?: string;
  format?: HubStreamFormat;
  dataType: string;
  productType?: HubProductType;
  requestMode?: HubRequestMode | null;
  stationCode?: string;
  country?: string;
  continent?: string;
  latitude?: number | null;
  longitude?: number | null;
  recordRaw?: boolean;
  enabled: boolean;
}

export interface HubStreamView {
  id: string;
  name: string;
  kind: HubStreamKind;
  /** Effective capability tags for this stream; always contains at least `kind`. */
  roles: HubStreamKind[];
  casterHost: string;
  casterPort: number;
  mountpoint: string;
  accountId: string | null;
  activeAccountId: string | null;
  activeAccountLabel: string | null;
  anonymous: boolean;
  nmea?: boolean;
  format?: HubStreamFormat;
  dataType: string;
  productType: HubProductType;
  requestMode?: HubRequestMode | null;
  stationCode: string;
  country: string;
  continent: string;
  latitude: number | null;
  longitude: number | null;
  arpXyz?: [number, number, number] | null;
  antenna?: string;
  recordRaw?: boolean;
  enabled: boolean;
  state: 'idle' | 'connecting' | 'streaming' | 'error';
  subscribers: number;
  solverRefCount: number;
  bps: number;
  bytesTotal: number;
  framesTotal: number;
  reconnects: number;
  lastArrivalUnix: number;
  observedMessages: number[];
  details?: string;
  observedSsrSubtypes?: number[];
  lastError: string | null;
}

export interface HubSolverProfile {
  mode: HubSolverMode;
  arMode?: string;
  motion: 'kinematic' | 'static';
  obsQuality?: ObsQualityTier;
  dynamics?: DynamicsTier;
  domain?: DomainTier;
  environment?: EnvironmentTier;
  systems: string;
  elevMaskDeg: number;
  sampleIntervalSec: number;
  ssrCodeOsb: boolean;
  baseOptPath?: string | null;
  atxFilePath?: string | null;
}

export interface HubBatchHistoryItem {
  groupId: string;
  instanceId: string;
  label?: string;
}

export interface HubBatchHistoryResult {
  paths: string[];
  skipped: string[];
}

export interface HubInstanceInput {
  id?: string;
  station: string;
  label: string;
  obsStreamId: string;
  baseObsStreamId?: string | null;
  productStreamId?: string | null;
  biasStreamId?: string | null;
  atmoStreamId?: string | null;
  profileOverride?: HubSolverProfile | null;
  referenceXyz?: [number, number, number] | null;
  baseXyz?: [number, number, number] | null;
  latitude?: number | null;
  longitude?: number | null;
  country?: string;
  continent?: string;
  storageLevelOverride?: HubStorageLevel | null;
  enabled: boolean;
}

export interface HubGroupInput {
  id?: string;
  name: string;
  color: string;
  defaultProductStreamId?: string | null;
  defaultBiasStreamId?: string | null;
  defaultAtmoStreamId?: string | null;
  defaultEphStreamId?: string | null;
  defaultBaseObsStreamId?: string | null;
  defaultProfile: HubSolverProfile;
  storageLevel: HubStorageLevel;
  retentionDays: number;
  workerThreads: number;
  instances: HubInstanceInput[];
}

export interface HubInstanceRuntimeView {
  id: string;
  groupId: string;
  groupName: string;
  groupColor: string;
  liveSessionKey: string;
  station: string;
  label: string;
  obsStreamId: string;
  baseObsStreamId: string | null;
  productStreamId: string | null;
  biasStreamId: string | null;
  atmoStreamId: string | null;
  effectiveMode: HubSolverMode;
  storageLevel: HubStorageLevel;
  storageLevelOverride?: HubStorageLevel | null;
  enabled: boolean;
  focused: boolean;
  state: 'idle' | 'starting' | 'running' | 'error';
  waitReason?: string | null;
  q: number;
  solution: 'NONE' | 'SPP' | 'FLOAT' | 'FIX' | 'HOLD';
  arCode: number;
  week: number;
  tow: number;
  epochs: number;
  x: number | null;
  y: number | null;
  z: number | null;
  latitude: number | null;
  longitude: number | null;
  country: string;
  continent: string;
  hdop: number | null;
  vdop: number | null;
  obsSats: number;
  usedSats: number;
  fixedSats: number;
  ionoSats: number;
  ratio: number | null;
  atmoAge: number | null;
  lastArrivalUnix: number;
  lastSolvedUnix: number;
  logPath: string | null;
  profileOverride: HubSolverProfile | null;
  referenceXyz: [number, number, number] | null;
  effectiveReferenceXyz?: [number, number, number] | null;
  referenceSource?: 'manual' | 'rtcm-arp' | 'auto' | string;
  antenna?: string;
  baseXyz?: [number, number, number] | null;
}

export interface HubGroupView {
  id: string;
  name: string;
  color: string;
  state: 'stopped' | 'starting' | 'running' | 'failed';
  processId: number | null;
  error: string | null;
  defaultProductStreamId: string | null;
  defaultBiasStreamId: string | null;
  defaultAtmoStreamId: string | null;
  defaultEphStreamId: string | null;
  defaultBaseObsStreamId: string | null;
  defaultProfile: HubSolverProfile;
  storageLevel: HubStorageLevel;
  retentionDays: number;
  workerThreads: number;
  instances: HubInstanceRuntimeView[];
}

export interface StreamHubTotals {
  totalQuota: number;
  usedConnections: number;
  remainingQuota: number;
  totalBps: number;
  totalBytes: number;
  onlineStreams: number;
  totalStreams: number;
  totalInstances: number;
  runningInstances: number;
  fixedInstances: number;
  floatInstances: number;
  warnInstances: number;
  errorInstances: number;
  startingInstances: number;
  noneInstances: number;
  sppInstances: number;
  loopbackPort: number;
}

export interface HubSystemTelemetry {
  appCpuPercent: number;
  appMemBytes: number;
  engineCpuPercent: number;
  engineMemBytes: number;
  uiCpuPercent: number;
  uiMemBytes: number;
  cpuPercent: number;
  memUsedBytes: number;
  memTotalBytes: number;
  memPercent: number;
  diskFreeBytes: number;
  diskTotalBytes: number;
  rawStorageBytes: number;
  rawFileCount: number;
  solStorageBytes: number;
  solFileCount: number;
}

export interface HubStorageDaySummary {
  date: string;
  rawBytes: number;
  rawFiles: number;
  compressedFiles: number;
  solBytes: number;
  solFiles: number;
}

export interface HubHistoryLogEntry {
  path: string;
  fileName: string;
  date: string;
  groupId: string;
  groupName: string;
  instanceId: string;
  station: string;
  label: string;
  mode?: string;
  productLabel?: string;
  sizeBytes: number;
  modifiedUnix: number;
}

export interface HubStorageOverview {
  rawDir: string;
  hubDir: string;
  rawRetentionDays: number;
  solRetentionDays: number;
  rawBytes: number;
  rawFiles: number;
  solBytes: number;
  solFiles: number;
  diskFreeBytes: number;
  diskTotalBytes: number;
  days: HubStorageDaySummary[];
  historyLogs: HubHistoryLogEntry[];
}

export interface HubStorageMaintenanceResult {
  movedLegacyFiles: number;
  compressedFiles: number;
  savedBytes: number;
  deletedRawFiles: number;
  deletedSolFiles: number;
  deletedBytes: number;
}

export interface HubBulkLaunchView {
  active: boolean;
  jobId: number;
  label: string;
  phase: 'preparing' | 'solvers' | 'streams' | 'done' | 'cancelled' | 'error' | string;
  solversDone: number;
  solversTotal: number;
  solversSkipped: number;
  streamsDone: number;
  streamsTotal: number;
  streamsSkipped: number;
  elapsedMs: number;
  message?: string | null;
  error?: string | null;
}

export interface HubBulkLaunchRequest {
  label?: string;
  mode: 'all_groups' | 'group' | 'instances' | 'streams_only';
  groupId?: string | null;
  instanceIds?: string[];
  streamIds?: string[];
}

export interface HubBulkLaunchStartResult {
  accepted: boolean;
  alreadyRunning: boolean;
  jobId: number;
  message: string;
}

export interface StreamHubSnapshot {
  updatedAt: string;
  retentionDays: number;
  solRetentionDays?: number;
  cleanedFilesCount: number;
  cleanedBytesTotal: number;
  focusedInstanceIds: string[];
  totals: StreamHubTotals;
  system?: HubSystemTelemetry;
  bulkLaunch?: HubBulkLaunchView | null;
  accounts: NtripAccountView[];
  streams: HubStreamView[];
  groups: HubGroupView[];
}

export interface HubSourcetableResult {
  casterHost: string;
  casterPort: number;
  usedAccountLabel: string | null;
  mountpoints: NtripMountpoint[];
}

export interface BatchRemoveStreamsResult {
  removedCount: number;
  unboundInstances: number;
  blockedRunningGroups: string[];
  referencingIdleGroups: string[];
}

export interface HubStreamTestInput {
  casterHost: string;
  casterPort: number;
  mountpoint: string;
  accountId?: string | null;
  anonymous: boolean;
  user?: string | null;
  password?: string | null;
  nmea?: boolean;
  latitude?: number | null;
  longitude?: number | null;
  format?: HubStreamFormat;
  productType?: HubProductType;
  requestMode?: HubRequestMode | null;
}

export interface HubImportSummary {
  accountsImported: number;
  streamsImported: number;
  groupsImported: number;
  instancesImported: number;
}

export interface BatchUpsertHubStreamsResult {
  streamIds: string[];
  addedCount: number;
  groupInstancesAdded: number;
}

export interface TransferHubInstancesResult {
  transferredCount: number;
  skippedDuplicates: number;
}

export interface OpenHubPathResult {
  path: string;
  foundFile: boolean;
}

export interface StoppedStreamPromptItem {
  streamId: string;
  endpoint: string;
  role: string;
  casterHost: string;
  casterPort: number;
  mountpoint: string;
  state: string;
}
