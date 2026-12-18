import capacity from '../../contracts/capacity.json';
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Drawer,
  Empty,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Progress,
  Segmented,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
} from 'antd';
import {
  ApiOutlined,
  CaretDownOutlined,
  CaretRightOutlined,
  CloudServerOutlined,
  ClusterOutlined,
  CopyOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  EyeInvisibleOutlined,
  EyeOutlined,
  FolderOpenOutlined,
  GlobalOutlined,
  LineChartOutlined,
  NodeCollapseOutlined,
  NodeExpandOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  SlidersOutlined,
  SwapOutlined,
  ToolOutlined,
  UploadOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import type {
  HubGroupInput,
  HubGroupView,
  HubInstanceInput,
  HubInstanceRuntimeView,
  HubProductType,
  HubSolverMode,
  HubSolverProfile,
  HubStorageLevel,
  HubStreamInput,
  HubStreamKind,
  HubStreamView,
  NtripAccountInput,
  NtripMountpoint,
  StreamHubSnapshot,
} from '../../contracts';
import DayNightGlobe, { stationPillMeta, type GlobeFocusTarget } from '../components/DayNightGlobe';
import { BatchHistoryCompareButton } from '../components/BatchHistoryCompareButton';
import { ArModePicker, SatSysPicker, SolverModePicker, SolverTierSliders } from '../components/SolverControls';
import {
  arShortLabel,
  dynamicsShortLabel,
  modeMetaByHub,
  normalizeHubMode,
  type SolverTiersValue,
} from '../services/solver-meta';
import { exportText, isDesktop, pickPath, readJsonFile } from '../services/files';
import { useEngine, workbenchEngine as engine } from '../services/native-engine';
import {
  CONSTELLATION_META,
  formatCountryLabel,
  inferContinentFromGeo,
  inferHubStreamKind,
  inferHubStreamRoles,
  parseConstellations,
  ssrContents,
  streamPoolCategories,
  streamPoolCategory,
  type ConstellationCode,
  type StreamPoolCategory,
} from '../services/ntrip-meta';
import { matchStationReference, useStationReferenceStore } from '../services/station-reference';
import { groupPalette } from '../theme';
import {
  formatBps,
  formatBytes,
  formatProductStreamOptionLabel,
  groupToDraft,
  hasInstanceOverride,
  inferDataTypeForRoles,
  instanceSubtitle,
  isAtmoStreamCandidate,
  isBiasStreamCandidate,
  isEphStreamCandidate,
  isGroupDraftDirty,
  isObsStreamCandidate,
  isProductStreamCandidate,
  STREAM_ROLE_OPTIONS,
  streamGroupMemberships,
  streamRoles,
} from './hub/helpers';
import { StationConfigDrawer } from './hub/StationConfigDrawer';
import { StorageArchiveDrawer } from './hub/StorageArchiveDrawer';
import { StreamEditDrawer } from './hub/StreamEditDrawer';
import { useStoppedStreamsPrompt } from '../components/StoppedStreamsModal';
import '../stream-hub.css';

type HubTab = 'overview' | 'accounts' | 'streams' | 'groups';

function streamKindTag(kind: HubStreamKind) {
  switch (kind) {
    case 'OBS':
      return <Tag color="blue">OBS</Tag>;
    case 'EPH':
      return <Tag color="purple">EPH</Tag>;
    case 'SSR':
      return <Tag color="cyan">SSR</Tag>;
    case 'BIAS':
      return <Tag color="geekblue">OSB</Tag>;
    case 'ATMO':
      return <Tag color="gold">ATMO</Tag>;
  }
}

const REGION_CAMERA_PRESETS: readonly { id: string; label: string; lat: number; lon: number; zoom: number }[] = [
  { id: 'global', label: '全球', lat: 20, lon: 105, zoom: 1.0 },
  { id: 'east-asia', label: '东亚', lat: 33, lon: 114, zoom: 2.2 },
  { id: 'europe', label: '欧洲', lat: 50, lon: 12, zoom: 2.3 },
  { id: 'oceania', label: '大洋洲', lat: -26, lon: 142, zoom: 2.1 },
  { id: 'americas', label: '美洲', lat: 36, lon: -96, zoom: 1.9 },
  { id: 'polar', label: '极区', lat: 74, lon: 15, zoom: 1.9 },
];

const PREVIEW_HUB: StreamHubSnapshot = {
  updatedAt: new Date().toISOString(),
  retentionDays: 3,
  cleanedFilesCount: 0,
  cleanedBytesTotal: 0,
  focusedInstanceIds: ['preview-whu-ar'],
  totals: {
    totalQuota: 40,
    usedConnections: 3,
    remainingQuota: 37,
    totalBps: 48_600,
    totalBytes: 12_845_056,
    onlineStreams: 3,
    totalStreams: 3,
    totalInstances: 3,
    runningInstances: 3,
    fixedInstances: 2,
    floatInstances: 1,
    warnInstances: 0,
    errorInstances: 0,
    startingInstances: 0,
    noneInstances: 0,
    sppInstances: 0,
    loopbackPort: 0,
  },
  accounts: [
    {
      id: 'preview-acc-1',
      label: 'GNSSLab 主账号池 #1',
      casterHost: 'ntrip.gnsslab.cn',
      casterPort: 2101,
      poolTag: 'ntrip.gnsslab.cn:2101',
      user: 'demo_main',
      hasPassword: true,
      maxStreams: 30,
      enabled: true,
      activeStreams: 2,
      bps: 32_400,
      bytesTotal: 9_120_000,
      authFailures: 0,
      lastError: null,
    },
    {
      id: 'preview-acc-2',
      label: 'GNSSLab 备用账号池 #2',
      casterHost: 'ntrip.gnsslab.cn',
      casterPort: 2101,
      poolTag: 'ntrip.gnsslab.cn:2101',
      user: 'demo_backup',
      hasPassword: true,
      maxStreams: 10,
      enabled: true,
      activeStreams: 1,
      bps: 16_200,
      bytesTotal: 3_725_056,
      authFailures: 0,
      lastError: null,
    },
  ],
  streams: [
    {
      id: 'preview-ssr',
      name: 'WHU 实时 SSR 产品流',
      kind: 'SSR',
      roles: ['SSR'],
      casterHost: 'ntrip.gnsslab.cn',
      casterPort: 2101,
      mountpoint: 'SSRA00WHU0',
      accountId: null,
      activeAccountId: 'preview-acc-1',
      activeAccountLabel: 'GNSSLab 主账号池 #1',
      anonymous: false,
      dataType: 'ORB|CLK|CODE_OSB|PHASE_OSB|EPH',
      productType: 'SSR',
      stationCode: 'SSRA00WHU0',
      country: 'CHN',
      continent: '全球产品',
      latitude: null,
      longitude: null,
      enabled: true,
      state: 'streaming',
      subscribers: 1,
      solverRefCount: 3,
      bps: 16_200,
      bytesTotal: 4_120_000,
      framesTotal: 2180,
      reconnects: 0,
      lastArrivalUnix: Math.floor(Date.now() / 1000),
      observedMessages: [1057, 1058, 1059, 1265],
      lastError: null,
    },
    {
      id: 'preview-obs-whu',
      name: 'WHU_UBX_X20 流动站',
      kind: 'OBS',
      roles: ['OBS'],
      casterHost: '8.148.22.229',
      casterPort: 1002,
      mountpoint: 'WHU_UBX_X20',
      accountId: null,
      activeAccountId: null,
      activeAccountLabel: null,
      anonymous: false,
      dataType: 'OBS|EPH',
      productType: 'SSR',
      stationCode: 'WHU_UBX_X20',
      country: 'CHN',
      continent: '亚洲',
      latitude: 30.53,
      longitude: 114.36,
      enabled: true,
      state: 'streaming',
      subscribers: 1,
      solverRefCount: 2,
      bps: 18_400,
      bytesTotal: 4_900_000,
      framesTotal: 1940,
      reconnects: 0,
      lastArrivalUnix: Math.floor(Date.now() / 1000),
      observedMessages: [1077, 1087, 1097, 1127],
      lastError: null,
    },
    {
      id: 'preview-obs-brst',
      name: 'BRUX00BEL0 欧洲基准站',
      kind: 'OBS',
      roles: ['OBS'],
      casterHost: 'ntrip.gnsslab.cn',
      casterPort: 2101,
      mountpoint: 'BRUX00BEL0',
      accountId: null,
      activeAccountId: 'preview-acc-2',
      activeAccountLabel: 'GNSSLab 备用账号池 #2',
      anonymous: false,
      dataType: 'OBS|EPH',
      productType: 'SSR',
      stationCode: 'BRUX00BEL0',
      country: 'BEL',
      continent: '欧洲',
      latitude: 50.8,
      longitude: 4.36,
      enabled: true,
      state: 'streaming',
      subscribers: 1,
      solverRefCount: 1,
      bps: 14_000,
      bytesTotal: 3_825_056,
      framesTotal: 1820,
      reconnects: 0,
      lastArrivalUnix: Math.floor(Date.now() / 1000),
      observedMessages: [1077, 1087, 1097],
      lastError: null,
    },
  ],
  groups: [
    {
      id: 'group-1',
      name: '第 1 组 · 亚欧实时基准监测网',
      color: groupPalette[0],
      state: 'running',
      processId: null,
      error: null,
      defaultProductStreamId: 'preview-ssr',
      defaultBiasStreamId: null,
      defaultAtmoStreamId: null,
      defaultEphStreamId: null,
      defaultBaseObsStreamId: null,
      defaultProfile: {
        mode: 'PPP',
        arMode: '2',
        motion: 'static',
        obsQuality: 'DEFAULT',
        dynamics: 'STATIC',
        domain: 'DEFAULT',
        environment: 'DEFAULT',
        systems: 'G,E,C,J',
        elevMaskDeg: 10,
        sampleIntervalSec: 1,
        ssrCodeOsb: true,
        baseOptPath: null,
      },
      storageLevel: 1,
      retentionDays: 3,
      workerThreads: 6,
      instances: [
        {
          id: 'preview-whu-ar',
          groupId: 'group-1',
          groupName: '第 1 组 · 亚欧实时基准监测网',
          groupColor: groupPalette[0],
          liveSessionKey: 'hub-preview-whu-ar',
          station: 'WHU_UBX_X20',
          label: 'WHU_UBX_X20 · PPP-AR 固定解',
          obsStreamId: 'preview-obs-whu',
          baseObsStreamId: null,
          productStreamId: null,
          biasStreamId: null,
          atmoStreamId: null,
          effectiveMode: 'PPP-AR',
          storageLevel: 1,
          enabled: true,
          focused: true,
          state: 'running',
          q: 7,
          solution: 'FIX',
          arCode: 4,
          week: 2447,
          tow: 36000,
          epochs: 640,
          x: -2267749.1,
          y: 5009154.4,
          z: 3221290.7,
          latitude: 30.53,
          longitude: 114.36,
          country: 'CHN',
          continent: '亚洲',
          hdop: 0.68,
          vdop: 1.12,
          obsSats: 31,
          usedSats: 28,
          fixedSats: 23,
          ionoSats: 0,
          ratio: 24.6,
          atmoAge: null,
          lastArrivalUnix: Math.floor(Date.now() / 1000),
          lastSolvedUnix: Math.floor(Date.now() / 1000),
          logPath: null,
          profileOverride: null,
          referenceXyz: null,
        },
        {
          id: 'preview-whu-float',
          groupId: 'group-1',
          groupName: '第 1 组 · 亚欧实时基准监测网',
          groupColor: groupPalette[0],
          liveSessionKey: 'hub-preview-whu-float',
          station: 'WHU_UBX_X20',
          label: 'WHU_UBX_X20 · 同流 PPP 浮点对比',
          obsStreamId: 'preview-obs-whu',
          baseObsStreamId: null,
          productStreamId: null,
          biasStreamId: null,
          atmoStreamId: null,
          effectiveMode: 'PPP',
          storageLevel: 0,
          enabled: true,
          focused: false,
          state: 'running',
          q: 5,
          solution: 'FLOAT',
          arCode: 0,
          week: 2447,
          tow: 36000,
          epochs: 640,
          x: -2267749.15,
          y: 5009154.45,
          z: 3221290.75,
          latitude: 30.53,
          longitude: 114.36,
          country: 'CHN',
          continent: '亚洲',
          hdop: 0.68,
          vdop: 1.12,
          obsSats: 31,
          usedSats: 28,
          fixedSats: 0,
          ionoSats: 0,
          ratio: 1.4,
          atmoAge: null,
          lastArrivalUnix: Math.floor(Date.now() / 1000),
          lastSolvedUnix: Math.floor(Date.now() / 1000),
          logPath: null,
          profileOverride: null,
          referenceXyz: null,
        },
        {
          id: 'preview-brux',
          groupId: 'group-1',
          groupName: '第 1 组 · 亚欧实时基准监测网',
          groupColor: groupPalette[0],
          liveSessionKey: 'hub-preview-brux',
          station: 'BRUX00BEL0',
          label: 'BRUX00BEL0 · PPP-AR',
          obsStreamId: 'preview-obs-brst',
          baseObsStreamId: null,
          productStreamId: null,
          biasStreamId: null,
          atmoStreamId: null,
          effectiveMode: 'PPP-AR',
          storageLevel: 1,
          enabled: true,
          focused: false,
          state: 'running',
          q: 7,
          solution: 'FIX',
          arCode: 4,
          week: 2447,
          tow: 36000,
          epochs: 640,
          x: 4027881.4,
          y: 306998.6,
          z: 4919498.9,
          latitude: 50.8,
          longitude: 4.36,
          country: 'BEL',
          continent: '欧洲',
          hdop: 0.74,
          vdop: 1.21,
          obsSats: 29,
          usedSats: 26,
          fixedSats: 21,
          ionoSats: 0,
          ratio: 19.2,
          atmoAge: null,
          lastArrivalUnix: Math.floor(Date.now() / 1000),
          lastSolvedUnix: Math.floor(Date.now() / 1000),
          logPath: null,
          profileOverride: null,
          referenceXyz: null,
        },
      ],
    },
  ],
};

interface EnrichedMountpoint extends NtripMountpoint {
  inferredKind: HubStreamKind;
  poolCategory: StreamPoolCategory;
  continent: string;
  countryLabel: string;
  constellations: ConstellationCode[];
  alreadyAdded: boolean;
}

export interface StreamHubProps {
  active?: boolean;
  onOpenMonitor: () => void;
  onResults?: (ids: string[]) => void;
}

export default function StreamHub({ active = true, onOpenMonitor, onResults }: StreamHubProps) {
  const liveHubSnapshot = useEngine((s) => s.streamHub);
  useEffect(() => {
    if (isDesktop() && !liveHubSnapshot) {
      void engine.refreshHub().catch(() => undefined);
    }
  }, [liveHubSnapshot]);
  // Freeze the snapshot identity while hidden so the keepalive StreamHub body skips all re-renders off-page.
  const frozenHubRef = useRef<StreamHubSnapshot | undefined>(liveHubSnapshot);
  if (active || !frozenHubRef.current) {
    frozenHubRef.current = liveHubSnapshot;
  }
  const hub = isDesktop() ? frozenHubRef.current : (frozenHubRef.current ?? PREVIEW_HUB);
  return <StreamHubBody active={active} hub={hub} onOpenMonitor={onOpenMonitor} onResults={onResults} />;
}

interface StreamHubBodyProps extends StreamHubProps {
  active: boolean;
  hub?: StreamHubSnapshot;
}

const StreamHubBody = memo(function StreamHubBody({ active, hub, onOpenMonitor, onResults }: StreamHubBodyProps) {
  const { message, modal } = AntApp.useApp();
  const {
    confirmStoppedStreams,
    confirmStoppedStreamsChoice,
    modalElement: stoppedStreamsModal,
  } = useStoppedStreamsPrompt();
  const bulkLaunch = hub?.bulkLaunch ?? null;
  const bulkActive = Boolean(bulkLaunch?.active);
  const refStore = useStationReferenceStore();

  const [tab, setTab] = useState<HubTab>('overview');
  const [highlightGroupId, setHighlightGroupId] = useState<string | null>(null);
  const [selectedInstanceId, setSelectedInstanceId] = useState<string | null>(null);
  const [hudCollapsed, setHudCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveTab, setArchiveTab] = useState<'overview' | 'history'>('overview');
  const [archiveStation, setArchiveStation] = useState('');
  const [bpsHistory, setBpsHistory] = useState<number[]>([]);
  const [activeRegion, setActiveRegion] = useState<string>('global');
  const [expandedGroupIds, setExpandedGroupIds] = useState<string[]>(['group-1']);

  const openArchiveDrawer = useCallback((initialTab: 'overview' | 'history', station = '') => {
    setArchiveTab(initialTab);
    setArchiveStation(station);
    setArchiveOpen(true);
  }, []);
  const [overviewSearch, setOverviewSearch] = useState('');
  const [mountDetails, setMountDetails] = useState<NtripMountpoint | null>(null);
  const [mountGgaLatitude, setMountGgaLatitude] = useState<number | null>(null);
  const [mountGgaLongitude, setMountGgaLongitude] = useState<number | null>(null);
  const [overviewFilter, setOverviewFilter] = useState<'ALL' | 'FIX' | 'FLOAT' | 'WARN' | 'ISSUE'>('ALL');
  const [focusTarget, setFocusTarget] = useState<GlobeFocusTarget | null>(null);
  const focusTokenRef = useRef(1);

  // Account form state
  const [revealedPasswords, setRevealedPasswords] = useState<Record<string, string>>({});
  const [accDraft, setAccDraft] = useState<NtripAccountInput>({
    label: '',
    casterHost: 'ntrip.gnsslab.cn',
    casterPort: 2101,
    user: '',
    password: '',
    maxStreams: 30,
    enabled: true,
  });

  // Sourcetable & Stream Ingestion state
  const [casterHost, setCasterHost] = useState('ntrip.gnsslab.cn');
  const [casterPort, setCasterPort] = useState<number>(2101);
  const [casterAccountId, setCasterAccountId] = useState<string>('');
  const [loadingTable, setLoadingTable] = useState(false);
  const [mountpoints, setMountpoints] = useState<NtripMountpoint[]>([]);
  const sourceTableRequest = useRef(0);
  const [mountSearch, setMountSearch] = useState('');
  const [mountCatFilter, setMountCatFilter] = useState<'ALL' | StreamPoolCategory>('ALL');
  const [mountContinentFilter, setMountContinentFilter] = useState<string>('ALL');
  const [mountCountryFilter, setMountCountryFilter] = useState<string>('ALL');
  const [mountConstellationFilter, setMountConstellationFilter] = useState<ConstellationCode[]>([]);
  const [checkedMounts, setCheckedMounts] = useState<string[]>([]);
  const [connectOnAdd, setConnectOnAdd] = useState(false);
  const [ingestMode, setIngestMode] = useState<'sourcetable' | 'independent'>('sourcetable');
  const [manualAuthMode, setManualAuthMode] = useState<'pool' | 'custom' | 'anonymous'>('pool');
  const [manualUser, setManualUser] = useState('');
  const [manualPassword, setManualPassword] = useState('');
  const [manualBatchText, setManualBatchText] = useState('');
  const [testingManual, setTestingManual] = useState(false);
  const [manualTestResult, setManualTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [manualStream, setManualStream] = useState<HubStreamInput>({
    name: '',
    kind: 'OBS',
    roles: ['OBS'],
    casterHost: '',
    casterPort: 1002,
    mountpoint: '',
    accountId: null,
    anonymous: false,
    dataType: 'OBS|EPH',
    productType: 'SSR',
    latitude: null,
    longitude: null,
    enabled: false,
  });

  // Active Stream Pool categorization & batch selection state
  const [poolCatTab, setPoolCatTab] = useState<'ALL' | StreamPoolCategory>('ALL');
  const [poolStatusFilter, setPoolStatusFilter] = useState<'ALL' | 'streaming' | 'connecting' | 'error' | 'idle'>(
    'ALL',
  );
  const [poolHostFilter, setPoolHostFilter] = useState<string>('ALL');
  const [poolSearch, setPoolSearch] = useState('');
  const [checkedPoolIds, setCheckedPoolIds] = useState<string[]>([]);
  const [ingestTargetGroupIds, setIngestTargetGroupIds] = useState<string[]>([]);
  const [poolAddGroupIds, setPoolAddGroupIds] = useState<string[]>([]);
  const [editingStream, setEditingStream] = useState<HubStreamView | null>(null);

  // Group orchestrator state
  const [editingGroupId, setEditingGroupId] = useState<string>('group-1');
  const [groupDraft, setGroupDraft] = useState<HubGroupInput | null>(null);
  const [showAdvancedGroupProfile, setShowAdvancedGroupProfile] = useState(false);
  const [editingInstanceIdx, setEditingInstanceIdx] = useState<number | null>(null);
  const [groupStationSearch, setGroupStationSearch] = useState('');
  const [groupStationFilter, setGroupStationFilter] = useState<
    'ALL' | 'enabled' | 'disabled' | 'override' | 'error' | 'missing_geo'
  >('ALL');
  const [checkedInstIndices, setCheckedInstIndices] = useState<number[]>([]);
  const [transferTargetGroupId, setTransferTargetGroupId] = useState<string | undefined>(undefined);
  const [stationSortBy, setStationSortBy] = useState<'alpha' | 'continent'>('continent');
  const [obsPickerHost, setObsPickerHost] = useState<string>('ALL');
  const [obsPickerContinent, setObsPickerContinent] = useState<string>('ALL');
  const [obsPickerCountry, setObsPickerCountry] = useState<string>('ALL');
  const [obsPickerSearch, setObsPickerSearch] = useState('');
  const [checkedObsIds, setCheckedObsIds] = useState<string[]>([]);
  const [showObsPicker, setShowObsPicker] = useState(false);
  const [obsPickerLimit, setObsPickerLimit] = useState(60);
  const [startingAll, setStartingAll] = useState(false);
  const [stoppingAll, setStoppingAll] = useState(false);
  const [busyAction, setBusyAction] = useState(false);

  const deferredOverviewSearch = useDeferredValue(overviewSearch);
  const deferredMountSearch = useDeferredValue(mountSearch);
  const deferredPoolSearch = useDeferredValue(poolSearch);
  const deferredObsPickerSearch = useDeferredValue(obsPickerSearch);
  const deferredGroupStationSearch = useDeferredValue(groupStationSearch);

  const allInstances = useMemo(() => (hub ? hub.groups.flatMap((g) => g.instances) : []), [hub]);

  const stationPeerCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const inst of allInstances) {
      counts.set(inst.station, (counts.get(inst.station) ?? 0) + 1);
    }
    return counts;
  }, [allInstances]);

  const missingGeoCount = useMemo(
    () => allInstances.filter((i) => i.latitude == null || i.longitude == null).length,
    [allInstances],
  );

  const streamMemberships = useMemo(() => streamGroupMemberships(hub?.groups ?? []), [hub?.groups]);

  const selectedInstance = useMemo(
    () =>
      allInstances.find((i) => i.id === selectedInstanceId) ??
      allInstances.find((i) => i.focused) ??
      allInstances[0] ??
      null,
    [allInstances, selectedInstanceId],
  );

  const currentEditingSavedGroup = useMemo(
    () => hub?.groups.find((g) => g.id === editingGroupId) ?? hub?.groups[0],
    [editingGroupId, hub?.groups],
  );

  const groupDraftDirty = useMemo(
    () => isGroupDraftDirty(groupDraft, currentEditingSavedGroup),
    [currentEditingSavedGroup, groupDraft],
  );

  // Keep groupDraft synced on initial load, group switch, or when clean and backend updated
  useEffect(() => {
    if (!hub || !currentEditingSavedGroup) return;
    if (!groupDraft || groupDraft.id !== currentEditingSavedGroup.id) {
      setEditingGroupId(currentEditingSavedGroup.id);
      setGroupDraft(groupToDraft(currentEditingSavedGroup));
      setCheckedInstIndices([]);
      return;
    }
    if (!groupDraftDirty && JSON.stringify(groupDraft) !== JSON.stringify(groupToDraft(currentEditingSavedGroup))) {
      setGroupDraft(groupToDraft(currentEditingSavedGroup));
    }
  }, [currentEditingSavedGroup, groupDraft, groupDraftDirty, hub]);

  const initializedExpandedRef = useRef(false);
  useEffect(() => {
    if (!hub?.groups.length) return;
    if (!initializedExpandedRef.current) {
      initializedExpandedRef.current = true;
      setExpandedGroupIds([hub.groups[0].id]);
      return;
    }
    const valid = new Set(hub.groups.map((g) => g.id));
    setExpandedGroupIds((prev) => prev.filter((id) => valid.has(id)));
  }, [hub?.groups]);

  const switchEditingGroup = useCallback(
    (gid: string, afterSwitch?: (draft: HubGroupInput) => void) => {
      const target = hub?.groups.find((g) => g.id === gid);
      if (!target) return;
      const apply = () => {
        const nextDraft = groupToDraft(target);
        setEditingGroupId(target.id);
        setGroupDraft(nextDraft);
        setHighlightGroupId(target.id);
        setEditingInstanceIdx(null);
        setCheckedInstIndices([]);
        setGroupStationSearch('');
        setGroupStationFilter('ALL');
        afterSwitch?.(nextDraft);
      };
      if (groupDraftDirty && groupDraft?.id !== target.id) {
        modal.confirm({
          title: '当前分组有未保存的编排修改',
          content: `切换至「${target.name}」将放弃当前分组未保存的更改，是否继续？`,
          okText: '放弃更改并切换',
          okButtonProps: { danger: true },
          cancelText: '留在当前组',
          onOk: apply,
        });
        return;
      }
      apply();
    },
    [groupDraft?.id, groupDraftDirty, hub?.groups, modal],
  );

  const flyGlobeTo = useCallback((lat: number, lon: number, zoom?: number) => {
    focusTokenRef.current += 1;
    setFocusTarget({ lat, lon, zoom, token: focusTokenRef.current });
  }, []);

  const flyToGroup = useCallback(
    (g: HubGroupView) => {
      const pts = g.instances.filter(
        (i): i is HubInstanceRuntimeView & { latitude: number; longitude: number } =>
          typeof i.latitude === 'number' &&
          Number.isFinite(i.latitude) &&
          typeof i.longitude === 'number' &&
          Number.isFinite(i.longitude),
      );
      if (!pts.length) return;
      let sx = 0;
      let sy = 0;
      let sz = 0;
      for (const p of pts) {
        const latR = (p.latitude * Math.PI) / 180;
        const lonR = (p.longitude * Math.PI) / 180;
        sx += Math.cos(latR) * Math.cos(lonR);
        sy += Math.cos(latR) * Math.sin(lonR);
        sz += Math.sin(latR);
      }
      const lat = (Math.atan2(sz, Math.hypot(sx, sy)) * 180) / Math.PI;
      const lon = (Math.atan2(sy, sx) * 180) / Math.PI;
      flyGlobeTo(lat, lon);
    },
    [flyGlobeTo],
  );

  const jumpToStationMonitor = useCallback(
    async (inst: HubInstanceRuntimeView) => {
      try {
        const existing = (hub?.focusedInstanceIds ?? []).filter((id) => id !== inst.id);
        const nextIds = [inst.id, ...existing].slice(0, capacity.comparisonResults);
        await engine.focusHubInstances(nextIds, true);
        onOpenMonitor();
      } catch (err) {
        message.error(String(err));
      }
    },
    [hub?.focusedInstanceIds, message, onOpenMonitor],
  );

  const compareSameStationInstances = useCallback(
    async (station: string) => {
      const peers = allInstances
        .filter((i) => i.station === station && i.state !== 'idle')
        .slice(0, capacity.comparisonResults);
      if (peers.length < 2) {
        message.info('当前测站在运行中的多算法实例不足 2 路，请先在分组编排中添加同流对比实例并开启');
        return;
      }
      try {
        await engine.setRealtimeCompare(peers.map((p) => p.liveSessionKey));
        engine.selectLive(peers[0].liveSessionKey);
        onOpenMonitor();
      } catch (err) {
        message.error(String(err));
      }
    },
    [allInstances, message, onOpenMonitor],
  );

  const handleImportLegacyOpt = async () => {
    if (!isDesktop()) {
      message.info('请在桌面端导入本地实时 .opt 文件');
      return;
    }
    const file = await pickPath(false, '选择旧版 IPSClient 实时 .opt 配置文件');
    if (!file) return;
    setBusyAction(true);
    try {
      const instId = await engine.importLegacyOptToHub(file, editingGroupId);
      const latest = await engine.refreshHub();
      const updatedGrp = latest?.groups.find((g) => g.id === editingGroupId);
      if (updatedGrp) setGroupDraft(groupToDraft(updatedGrp));
      setSelectedInstanceId(instId);
      message.success('已将旧版实时 .opt 自动拆解接入账号池、数据流池与测站实例');
    } catch (err) {
      message.error(String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const missingPasswordAccounts = useMemo(
    () => (hub?.accounts ?? []).filter((a) => a.enabled && a.user.trim().length > 0 && !a.hasPassword),
    [hub?.accounts],
  );

  // Pool aggregation by casterHost:casterPort
  const casterPools = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        count: number;
        active: number;
        max: number;
        missingPwCount: number;
        missingPwQuota: number;
        bps: number;
        bytes: number;
      }
    >();
    for (const acc of hub?.accounts ?? []) {
      const key = `${acc.casterHost}:${acc.casterPort === 0 ? '全部端口' : acc.casterPort}`;
      const cur = map.get(key) ?? {
        key,
        count: 0,
        active: 0,
        max: 0,
        missingPwCount: 0,
        missingPwQuota: 0,
        bps: 0,
        bytes: 0,
      };
      cur.count += 1;
      if (acc.enabled) {
        cur.active += acc.activeStreams;
        if (!acc.user.trim() || acc.hasPassword) {
          cur.max += acc.maxStreams;
        } else {
          cur.missingPwCount += 1;
          cur.missingPwQuota += acc.maxStreams;
        }
      }
      cur.bps += acc.bps;
      cur.bytes += acc.bytesTotal;
      map.set(key, cur);
    }
    return [...map.values()];
  }, [hub?.accounts]);

  // Categorized stream pool counts for HUD and Pool Tabs
  const streamCategoryStats = useMemo(() => {
    const stats = {
      ALL: { total: 0, online: 0, error: 0 },
      OBS: { total: 0, online: 0, error: 0 },
      PRODUCT: { total: 0, online: 0, error: 0 },
      EPH: { total: 0, online: 0, error: 0 },
      ATMO: { total: 0, online: 0, error: 0 },
    };
    for (const s of hub?.streams ?? []) {
      const cats = streamPoolCategories(streamRoles(s));
      stats.ALL.total += 1;
      for (const cat of cats) stats[cat].total += 1;
      if (s.state === 'streaming') {
        stats.ALL.online += 1;
        for (const cat of cats) stats[cat].online += 1;
      } else if (s.state === 'error') {
        stats.ALL.error += 1;
        for (const cat of cats) stats[cat].error += 1;
      }
    }
    return stats;
  }, [hub?.streams]);

  // Right-side group -> station tree filtering
  const filteredGroupsTree = useMemo(() => {
    const q = deferredOverviewSearch.trim().toLowerCase();
    return (hub?.groups ?? [])
      .map((g) => {
        const groupMatched = q ? g.name.toLowerCase().includes(q) : false;
        const stations = g.instances.filter((inst) => {
          if (
            overviewFilter === 'FIX' &&
            (inst.state !== 'running' || (inst.solution !== 'FIX' && inst.solution !== 'HOLD'))
          ) {
            return false;
          }
          if (overviewFilter === 'FLOAT' && (inst.state !== 'running' || inst.solution !== 'FLOAT')) return false;
          if (
            overviewFilter === 'WARN' &&
            !(
              inst.state === 'starting' ||
              (inst.state === 'running' && (inst.solution === 'NONE' || inst.solution === 'SPP'))
            )
          ) {
            return false;
          }
          if (overviewFilter === 'ISSUE' && inst.state !== 'error') return false;
          if (!q || groupMatched) return true;
          return (
            inst.station.toLowerCase().includes(q) ||
            inst.label.toLowerCase().includes(q) ||
            inst.country.toLowerCase().includes(q) ||
            inst.continent.toLowerCase().includes(q) ||
            formatCountryLabel(inst.country).toLowerCase().includes(q)
          );
        });
        return { group: g, stations };
      })
      .filter(({ stations }) => (overviewFilter === 'ALL' && !q ? true : stations.length > 0));
  }, [deferredOverviewSearch, hub?.groups, overviewFilter]);

  const existingStreamKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const s of hub?.streams ?? []) {
      set.add(`${s.casterHost.toLowerCase()}:${s.casterPort}/${s.mountpoint}`);
    }
    return set;
  }, [hub?.streams]);

  const enrichedMountpoints: EnrichedMountpoint[] = useMemo(() => {
    const hostLower = casterHost.trim().toLowerCase();
    return mountpoints.map((m) => {
      const inferredKind = inferHubStreamKind(m);
      const poolCategory = streamPoolCategory(inferredKind);
      const continent = inferContinentFromGeo(m.latitude, m.longitude, m.country, inferredKind);
      const countryLabel = formatCountryLabel(m.country);
      const constellations = parseConstellations(m.systems, m.details, m.messages);
      const alreadyAdded = existingStreamKeySet.has(`${hostLower}:${casterPort}/${m.mountpoint}`);
      return {
        ...m,
        inferredKind,
        poolCategory,
        continent,
        countryLabel,
        constellations,
        alreadyAdded,
      };
    });
  }, [casterHost, casterPort, existingStreamKeySet, mountpoints]);

  const sourcetableContinentOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of enrichedMountpoints) {
      if (mountCatFilter !== 'ALL' && m.poolCategory !== mountCatFilter) continue;
      counts.set(m.continent, (counts.get(m.continent) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name, cnt]) => ({ value: name, label: `${name} (${cnt})` }));
  }, [enrichedMountpoints, mountCatFilter]);

  const sourcetableCountryOptions = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const m of enrichedMountpoints) {
      if (mountCatFilter !== 'ALL' && m.poolCategory !== mountCatFilter) continue;
      if (mountContinentFilter !== 'ALL' && m.continent !== mountContinentFilter) continue;
      const code = m.country.trim().toUpperCase() || 'UNKNOWN';
      const cur = counts.get(code) ?? { label: m.countryLabel, count: 0 };
      cur.count += 1;
      counts.set(code, cur);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .map(([code, info]) => ({ value: code, label: `${info.label} (${info.count})` }));
  }, [enrichedMountpoints, mountCatFilter, mountContinentFilter]);

  const filteredMountpoints = useMemo(() => {
    const q = deferredMountSearch.trim().toLowerCase();
    return enrichedMountpoints.filter((m) => {
      if (mountCatFilter !== 'ALL' && m.poolCategory !== mountCatFilter) return false;
      if (mountContinentFilter !== 'ALL' && m.continent !== mountContinentFilter) return false;
      if (mountCountryFilter !== 'ALL') {
        const code = m.country.trim().toUpperCase() || 'UNKNOWN';
        if (code !== mountCountryFilter) return false;
      }
      if (mountConstellationFilter.length > 0) {
        if (!mountConstellationFilter.every((c) => m.constellations.includes(c))) return false;
      }
      if (!q) return true;
      return (
        m.mountpoint.toLowerCase().includes(q) ||
        m.identifier.toLowerCase().includes(q) ||
        m.countryLabel.toLowerCase().includes(q) ||
        m.continent.toLowerCase().includes(q) ||
        m.details.toLowerCase().includes(q)
      );
    });
  }, [
    deferredMountSearch,
    enrichedMountpoints,
    mountCatFilter,
    mountConstellationFilter,
    mountContinentFilter,
    mountCountryFilter,
  ]);

  const allFilteredMountsSelected = useMemo(() => {
    if (!filteredMountpoints.length) return false;
    const checkedSet = new Set(checkedMounts);
    return filteredMountpoints.every((m) => checkedSet.has(m.mountpoint));
  }, [checkedMounts, filteredMountpoints]);

  const poolHostOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of hub?.streams ?? []) {
      const host = s.casterHost.trim();
      if (!host) continue;
      counts.set(host, (counts.get(host) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([host, cnt]) => ({ value: host, label: `${host} (${cnt})` }));
  }, [hub?.streams]);

  // Filtered Active Stream Pool rows
  const filteredPoolStreams = useMemo(() => {
    const q = deferredPoolSearch.trim().toLowerCase();
    return (hub?.streams ?? []).filter((s) => {
      if (poolCatTab !== 'ALL' && !streamPoolCategories(streamRoles(s)).includes(poolCatTab)) return false;
      if (poolStatusFilter !== 'ALL' && s.state !== poolStatusFilter) return false;
      if (poolHostFilter !== 'ALL' && s.casterHost.toLowerCase() !== poolHostFilter.toLowerCase()) return false;
      if (!q) return true;
      return (
        s.mountpoint.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        s.casterHost.toLowerCase().includes(q) ||
        s.continent.toLowerCase().includes(q) ||
        formatCountryLabel(s.country).toLowerCase().includes(q) ||
        (s.lastError ?? '').toLowerCase().includes(q)
      );
    });
  }, [deferredPoolSearch, hub?.streams, poolCatTab, poolHostFilter, poolStatusFilter]);

  const allFilteredPoolSelected = useMemo(() => {
    if (!filteredPoolStreams.length) return false;
    const checkedSet = new Set(checkedPoolIds);
    return filteredPoolStreams.every((s) => checkedSet.has(s.id));
  }, [checkedPoolIds, filteredPoolStreams]);

  // OBS Picker inside Group Orchestrator
  const obsStreamsAll = useMemo(() => (hub?.streams ?? []).filter((s) => isObsStreamCandidate(s)), [hub?.streams]);

  const obsHostOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of obsStreamsAll) {
      const host = s.casterHost.trim();
      if (!host) continue;
      counts.set(host, (counts.get(host) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([host, cnt]) => ({ value: host, label: `${host} (${cnt})` }));
  }, [obsStreamsAll]);

  const obsPickerContinentOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of obsStreamsAll) {
      if (obsPickerHost !== 'ALL' && s.casterHost.toLowerCase() !== obsPickerHost.toLowerCase()) continue;
      const c = s.continent || inferContinentFromGeo(s.latitude, s.longitude, s.country, 'OBS');
      counts.set(c, (counts.get(c) ?? 0) + 1);
    }
    return [...counts.entries()].map(([c, cnt]) => ({ value: c, label: `${c} (${cnt})` }));
  }, [obsPickerHost, obsStreamsAll]);

  const obsPickerCountryOptions = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const s of obsStreamsAll) {
      if (obsPickerHost !== 'ALL' && s.casterHost.toLowerCase() !== obsPickerHost.toLowerCase()) continue;
      const cont = s.continent || inferContinentFromGeo(s.latitude, s.longitude, s.country, 'OBS');
      if (obsPickerContinent !== 'ALL' && cont !== obsPickerContinent) continue;
      const code = s.country.trim().toUpperCase() || 'UNKNOWN';
      const cur = counts.get(code) ?? { label: formatCountryLabel(s.country), count: 0 };
      cur.count += 1;
      counts.set(code, cur);
    }
    return [...counts.entries()].map(([code, info]) => ({ value: code, label: `${info.label} (${info.count})` }));
  }, [obsPickerContinent, obsPickerHost, obsStreamsAll]);

  const obsStreamsSorted = useMemo(() => {
    const q = deferredObsPickerSearch.trim().toLowerCase();
    const list = obsStreamsAll.filter((s) => {
      if (obsPickerHost !== 'ALL' && s.casterHost.toLowerCase() !== obsPickerHost.toLowerCase()) return false;
      const cont = s.continent || inferContinentFromGeo(s.latitude, s.longitude, s.country, 'OBS');
      const code = s.country.trim().toUpperCase() || 'UNKNOWN';
      if (obsPickerContinent !== 'ALL' && cont !== obsPickerContinent) return false;
      if (obsPickerCountry !== 'ALL' && code !== obsPickerCountry) return false;
      if (!q) return true;
      return (
        s.mountpoint.toLowerCase().includes(q) ||
        s.stationCode.toLowerCase().includes(q) ||
        s.casterHost.toLowerCase().includes(q) ||
        s.country.toLowerCase().includes(q) ||
        cont.toLowerCase().includes(q)
      );
    });
    return [...list].sort((a, b) => {
      if (stationSortBy === 'continent') {
        const ca = a.continent || 'zzz';
        const cb = b.continent || 'zzz';
        if (ca !== cb) return ca.localeCompare(cb, 'zh-CN');
      }
      return a.stationCode.localeCompare(b.stationCode);
    });
  }, [deferredObsPickerSearch, obsPickerContinent, obsPickerCountry, obsPickerHost, obsStreamsAll, stationSortBy]);

  const allObsPickerSelected = useMemo(() => {
    if (!obsStreamsSorted.length) return false;
    const checkedSet = new Set(checkedObsIds);
    return obsStreamsSorted.every((s) => checkedSet.has(s.id));
  }, [checkedObsIds, obsStreamsSorted]);

  const handleFetchSourcetable = async () => {
    if (!casterHost.trim()) {
      message.warning('请填写 Caster 地址');
      return;
    }
    const request = ++sourceTableRequest.current;
    setLoadingTable(true);
    try {
      const res = await engine.fetchHubSourcetable(casterHost.trim(), casterPort, casterAccountId || null);
      if (request !== sourceTableRequest.current) return;
      setMountpoints(res.mountpoints);
      setCheckedMounts([]);
      setMountContinentFilter('ALL');
      setMountCountryFilter('ALL');
      message.success(
        `已拉取 ${res.mountpoints.length} 个挂载点${res.usedAccountLabel ? `（使用账号：${res.usedAccountLabel}）` : ''}`,
      );
    } catch (err) {
      if (request === sourceTableRequest.current) message.error(String(err));
    } finally {
      if (request === sourceTableRequest.current) setLoadingTable(false);
    }
  };

  const changeSourceTableEndpoint = (host: string, port: number) => {
    sourceTableRequest.current++;
    setCasterHost(host);
    setCasterPort(port);
    setCasterAccountId('');
    setLoadingTable(false);
    setMountpoints([]);
    setCheckedMounts([]);
  };

  const handleBatchAddMounts = async () => {
    if (!checkedMounts.length) return;
    if (
      enrichedMountpoints.some((m) => m.nmea && checkedMounts.includes(m.mountpoint)) &&
      (mountGgaLatitude === null || mountGgaLongitude === null)
    ) {
      message.warning('所选挂载点要求 GGA，请填写接收位置的纬度和经度');
      return;
    }
    setBusyAction(true);
    try {
      const targetHost = casterHost.trim();
      const batch: HubStreamInput[] = [];
      for (const mpName of checkedMounts) {
        const m = enrichedMountpoints.find((item) => item.mountpoint === mpName);
        if (!m) continue;
        const roles = inferHubStreamRoles(m);
        const kind = roles[0] ?? m.inferredKind;
        const matchedRef = matchStationReference([m.mountpoint, m.identifier], refStore.igsStations, refStore.sinex);
        const ssrParts = ssrContents(m.messages, m.details);
        const baseDt = inferDataTypeForRoles(roles);
        const mergedDt = ssrParts.length ? [...new Set([...baseDt.split('|'), ...ssrParts])].join('|') : baseDt;
        batch.push({
          name: m.identifier ? `${m.mountpoint} (${m.identifier})` : m.mountpoint,
          kind,
          roles,
          casterHost: targetHost,
          casterPort,
          mountpoint: m.mountpoint,
          accountId: casterAccountId || null,
          anonymous: m.authentication === 'N',
          nmea: m.nmea,
          details: m.details,
          dataType: mergedDt,
          productType: 'SSR',
          stationCode: matchedRef?.code ?? m.mountpoint.slice(0, 9),
          country: m.country || matchedRef?.countryName || '',
          continent: m.continent,
          latitude: m.nmea ? mountGgaLatitude : m.latitude,
          longitude: m.nmea ? mountGgaLongitude : m.longitude,
          enabled: connectOnAdd,
        });
      }
      const res = await engine.batchUpsertHubStreams(batch, ingestTargetGroupIds);
      setCheckedMounts([]);
      const groupNote = res.groupInstancesAdded > 0 ? `，已同步加入分组（新增 ${res.groupInstancesAdded} 路测站）` : '';
      message.success(
        connectOnAdd
          ? `已接入并启动 ${res.addedCount} 路数据流${groupNote}`
          : `已入池 ${res.addedCount} 路数据流（待机按需连接）${groupNote}`,
      );
    } catch (err) {
      message.error(String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const ensureIndependentAccountId = async (host: string, port: number): Promise<string | null> => {
    if (manualAuthMode === 'anonymous') return null;
    if (manualAuthMode === 'pool') return manualStream.accountId ?? null;
    const u = manualUser.trim();
    if (!u) return null;
    const existing = (hub?.accounts ?? []).find(
      (a) =>
        a.casterHost.toLowerCase() === host.toLowerCase() &&
        (a.casterPort === port || a.casterPort === 0) &&
        a.user === u,
    );
    return engine.upsertHubAccount({
      id: existing?.id,
      label: existing?.label ?? `${u}@${host}`,
      casterHost: host,
      casterPort: existing?.casterPort ?? 0,
      user: u,
      password: manualPassword || undefined,
      maxStreams: existing?.maxStreams ?? 20,
      enabled: true,
    });
  };

  const handleTestIndependentStream = async () => {
    const host = manualStream.casterHost.trim();
    const mount = manualStream.mountpoint.trim();
    if (!host || !mount || !manualStream.casterPort) {
      message.warning('请先填写服务器地址、端口与挂载点');
      return;
    }
    setTestingManual(true);
    setManualTestResult(null);
    try {
      const res = await engine.testHubStreamConnection({
        casterHost: host,
        casterPort: manualStream.casterPort,
        mountpoint: mount,
        accountId: manualAuthMode === 'pool' ? manualStream.accountId : null,
        anonymous: manualAuthMode === 'anonymous',
        user: manualAuthMode === 'custom' ? manualUser.trim() : null,
        password: manualAuthMode === 'custom' ? manualPassword : null,
        nmea: manualStream.nmea,
        latitude: manualStream.latitude,
        longitude: manualStream.longitude,
        productType: manualStream.productType,
      });
      setManualTestResult({ ok: true, text: res });
    } catch (err) {
      setManualTestResult({ ok: false, text: String(err) });
    } finally {
      setTestingManual(false);
    }
  };

  const handleAddIndependentStream = async () => {
    const host = manualStream.casterHost.trim();
    const mount = manualStream.mountpoint.trim().replace(/^\/+/, '');
    if (!host || !mount || !manualStream.casterPort) {
      message.warning('请填写完整的服务器地址、端口与挂载点');
      return;
    }
    if (manualStream.nmea && (manualStream.latitude == null || manualStream.longitude == null)) {
      message.warning('发送 GGA 需要填写接收位置的纬度和经度');
      return;
    }
    setBusyAction(true);
    try {
      const accId = await ensureIndependentAccountId(host, manualStream.casterPort);
      const stationCode = (manualStream.stationCode || mount).trim();
      const matchedRef = matchStationReference([stationCode, mount], refStore.igsStations, refStore.sinex);
      let refLat: number | null = null;
      let refLon: number | null = null;
      if (matchedRef?.xyz) {
        const [rx, ry, rz] = matchedRef.xyz;
        const p = Math.hypot(rx, ry);
        if (p > 1e3) {
          refLat = (Math.atan2(rz, p * (1 - 0.00669437999)) * 180) / Math.PI;
          refLon = (Math.atan2(ry, rx) * 180) / Math.PI;
        }
      }
      const lat = manualStream.latitude ?? refLat;
      const lon = manualStream.longitude ?? refLon;
      const res = await engine.batchUpsertHubStreams(
        [
          {
            ...manualStream,
            casterHost: host,
            mountpoint: mount,
            name: manualStream.name.trim() || `${stationCode} (${host}:${manualStream.casterPort})`,
            stationCode,
            accountId: accId,
            anonymous: manualAuthMode === 'anonymous',
            latitude: lat,
            longitude: lon,
            continent: lat != null && lon != null ? inferContinentFromGeo(lat, lon, '', manualStream.kind) : '自建区域',
          },
        ],
        ingestTargetGroupIds,
      );
      // Keep host, port, and credentials for fast multi-port entry!
      setManualStream((prev) => ({ ...prev, name: '', mountpoint: '', stationCode: '' }));
      setManualTestResult(null);
      const groupNote = res.groupInstancesAdded > 0 ? `，并加入 ${res.groupInstancesAdded} 路分组实例` : '';
      message.success(`已接入独立测站流 ${mount}（${host}:${manualStream.casterPort}）${groupNote}`);
    } catch (err) {
      message.error(String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleBatchAddManualLines = async () => {
    const lines = manualBatchText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) return;
    if (manualStream.nmea && (manualStream.latitude == null || manualStream.longitude == null)) {
      message.warning('发送 GGA 需要填写接收位置的纬度和经度');
      return;
    }
    setBusyAction(true);
    try {
      const batch: HubStreamInput[] = [];
      let skipped = 0;
      for (const line of lines) {
        const m = line.match(/^([^:\s/]+):(\d+)\/([^\s]+)$/);
        if (!m) {
          skipped++;
          continue;
        }
        const [, host, portStr, mount] = m;
        const port = Number(portStr);
        if (!port || port > 65535) {
          skipped++;
          continue;
        }
        const accId = await ensureIndependentAccountId(host, port);
        batch.push({
          name: `${mount} (${host}:${port})`,
          kind: manualStream.kind,
          roles: manualStream.roles?.length ? manualStream.roles : [manualStream.kind],
          casterHost: host,
          casterPort: port,
          mountpoint: mount,
          accountId: accId,
          anonymous: manualAuthMode === 'anonymous',
          dataType: manualStream.dataType,
          productType: manualStream.productType ?? 'SSR',
          nmea: manualStream.nmea,
          stationCode: mount,
          continent: '自建区域',
          latitude: manualStream.latitude ?? null,
          longitude: manualStream.longitude ?? null,
          enabled: manualStream.enabled,
        });
      }
      if (batch.length === 0) {
        message.warning('未识别到有效行，请按「网址:端口/挂载点」格式输入，例如 8.148.22.229:1002/WHU_UBX_X20');
      } else {
        const res = await engine.batchUpsertHubStreams(batch, ingestTargetGroupIds);
        setManualBatchText('');
        const skipNote = skipped > 0 ? `（跳过 ${skipped} 行格式无效记录）` : '';
        const groupNote = res.groupInstancesAdded > 0 ? `，同步加入分组 ${res.groupInstancesAdded} 路` : '';
        message.success(`已批量导入 ${res.addedCount} 路独立测站流${groupNote}${skipNote}`);
      }
    } catch (err) {
      message.error(String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleBatchRemoveStreams = async (ids: string[]) => {
    if (!ids.length) return;
    setBusyAction(true);
    try {
      const res = await engine.batchRemoveHubStreams(ids, false);
      if (res.blockedRunningGroups.length > 0) {
        message.error(`以下运行中分组正在使用所选流，请先停止对应分组：${res.blockedRunningGroups.join('、')}`);
        return;
      }
      if (res.referencingIdleGroups.length > 0) {
        modal.confirm({
          title: '所选数据流正被已停止分组引用',
          content: `以下已停止分组绑定了所选数据流：${res.referencingIdleGroups.join('、')}。确认后将自动从这些分组解除绑定/移除对应实例，并删除所选 ${ids.length} 路数据流。`,
          okText: '解绑并一并删除',
          okButtonProps: { danger: true },
          cancelText: '取消',
          onOk: async () => {
            const done = await engine.batchRemoveHubStreams(ids, true);
            setCheckedPoolIds((prev) => prev.filter((id) => !ids.includes(id)));
            message.success(
              `已删除 ${done.removedCount} 路数据流${done.unboundInstances > 0 ? `，并自动解绑 ${done.unboundInstances} 个测站实例` : ''}`,
            );
          },
        });
        return;
      }
      setCheckedPoolIds((prev) => prev.filter((id) => !ids.includes(id)));
      message.success(`已移除 ${res.removedCount} 路数据流`);
    } catch (err) {
      message.error(String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleAddCheckedObsToGroup = () => {
    if (!groupDraft || !checkedObsIds.length) return;
    const streamMap = new Map((hub?.streams ?? []).map((s) => [s.id, s]));
    const nextInstances = [...groupDraft.instances];
    let added = 0;
    for (const sid of checkedObsIds) {
      if (nextInstances.length >= capacity.hubGroupInstances) break;
      const stm = streamMap.get(sid);
      if (!stm) continue;
      if (nextInstances.some((i) => i.obsStreamId === sid && !i.profileOverride)) continue;
      const matched = matchStationReference([stm.stationCode, stm.mountpoint], refStore.igsStations, refStore.sinex);
      nextInstances.push({
        station: stm.stationCode || stm.mountpoint,
        label: `${stm.stationCode || stm.mountpoint} · ${groupDraft.defaultProfile.mode}`,
        obsStreamId: stm.id,
        baseObsStreamId: null,
        productStreamId: null,
        biasStreamId: null,
        atmoStreamId: null,
        profileOverride: null,
        referenceXyz: matched?.xyz ?? null,
        latitude: stm.latitude ?? null,
        longitude: stm.longitude ?? null,
        country: stm.country || matched?.countryName || '',
        continent: stm.continent || inferContinentFromGeo(stm.latitude, stm.longitude, stm.country, 'OBS'),
        enabled: true,
      });
      added++;
    }
    setGroupDraft({ ...groupDraft, instances: nextInstances });
    setCheckedObsIds([]);
    if (added > 0) message.success(`已加入 ${added} 个测站到当前分组，记得点击「保存分组编排」`);
  };

  const handleCloneSameStationCompare = (inst: HubInstanceInput, afterIdx: number) => {
    if (!groupDraft) return;
    if (groupDraft.instances.length >= capacity.hubGroupInstances) {
      message.warning(`单组进程建议上限为 ${capacity.hubGroupInstances} 路，请新建分组继续编排`);
      return;
    }
    const curProfile = inst.profileOverride ?? groupDraft.defaultProfile;
    const curMode = normalizeHubMode(curProfile.mode);
    const curAr = curProfile.arMode ?? (curProfile.mode === 'PPP' ? '0' : '2');
    const nextAr = curAr === '0' ? '2' : '0';
    const clonedProfile: HubSolverProfile = {
      ...curProfile,
      mode: curMode,
      arMode: nextAr,
    };
    const nextInstances = [...groupDraft.instances];
    const insertAt = afterIdx + 1;
    nextInstances.splice(insertAt, 0, {
      ...inst,
      id: undefined,
      label: `${inst.station} · ${curMode}${nextAr === '0' ? '-浮点' : '-AR'} 对比`,
      profileOverride: clonedProfile,
    });
    setGroupDraft({ ...groupDraft, instances: nextInstances });
    setEditingInstanceIdx(insertAt);
    message.success(`已复用 ${inst.station} 观测流复制对比方案，可直接调整右侧参数`);
  };

  const handleExportHubConfig = async () => {
    setBusyAction(true);
    try {
      const json = isDesktop()
        ? await engine.exportHubConfig()
        : JSON.stringify({ schemaVersion: 1, exportedAt: new Date().toISOString(), config: PREVIEW_HUB }, null, 2);
      const saved = await exportText('findu-stream-hub.findu-hub.json', json);
      if (saved) message.success('已导出流与站点编排方案（已自动剔除全部密码）');
    } catch (err) {
      message.error(String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleImportHubConfig = async () => {
    try {
      const text = await readJsonFile();
      if (!text) return;
      if (!isDesktop()) {
        message.info('请在桌面端导入流与站点编排方案');
        return;
      }
      modal.confirm({
        title: '导入流与站点编排方案',
        content:
          '默认将合并导入文件中的账号、数据流与测站分组（保留本机已有账号密码与运行组）；也可以先停止各组后再执行覆盖导入。',
        okText: '合并导入',
        cancelText: '取消',
        onOk: async () => {
          const sum = await engine.importHubConfig(text, false);
          message.success(
            `导入完成：新增 ${sum.accountsImported} 个账号、${sum.streamsImported} 路流、${sum.groupsImported} 个分组（${sum.instancesImported} 站）`,
          );
        },
      });
    } catch (err) {
      message.error(String(err));
    }
  };

  const openStationQuickConfig = useCallback(
    (inst: HubInstanceRuntimeView) => {
      const grp = hub?.groups.find((g) => g.id === inst.groupId);
      if (!grp) return;
      const idx = grp.instances.findIndex((i) => i.id === inst.id);
      if (idx < 0) return;
      if (groupDraft?.id === grp.id) {
        const draftIdx = groupDraft.instances.findIndex((i) => i.id === inst.id);
        setEditingInstanceIdx(draftIdx >= 0 ? draftIdx : idx);
        return;
      }
      switchEditingGroup(grp.id, () => {
        setEditingInstanceIdx(idx);
      });
    },
    [groupDraft?.id, groupDraft?.instances, hub?.groups, switchEditingGroup],
  );

  const saveCurrentGroupDraft = async (draftToSave = groupDraft) => {
    if (!draftToSave) return;
    setBusyAction(true);
    try {
      const wasRunning = hub?.groups.find((g) => g.id === draftToSave.id)?.state === 'running';
      const savedId = (await engine.upsertHubGroup(draftToSave)) || draftToSave.id || editingGroupId;
      setEditingGroupId(savedId);
      const latest = await engine.refreshHub();
      const fresh = latest?.groups.find((g) => g.id === savedId);
      if (fresh) setGroupDraft(groupToDraft(fresh));
      message.success(
        wasRunning
          ? `已保存并热重载「${draftToSave.name}」配置`
          : `已保存「${draftToSave.name}」编排（共 ${draftToSave.instances.length} 路实例）`,
      );
    } catch (err) {
      message.error(String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleStartGroupWithCheck = useCallback(
    async (groupId: string, groupName?: string) => {
      if (bulkActive) {
        message.info('后台正在批量拉起中，请稍候或先取消当前批次');
        return false;
      }
      const stopped = await engine.checkHubSolverStreams([groupId], []).catch(() => []);
      const choice = await confirmStoppedStreamsChoice(stopped, groupName);
      if (choice.action === 'cancel') return false;
      const res = await engine.launchHubBulk({
        label: groupName ? `开启分组「${groupName}」` : '开启测站分组',
        mode: 'group',
        groupId,
        streamIds: choice.action === 'start-with-streams' ? choice.streamIds : [],
      });
      if (!res.accepted) {
        message.info(res.message);
        return false;
      }
      return true;
    },
    [bulkActive, confirmStoppedStreamsChoice, message],
  );

  const handleStartAllGroupsWithCheck = useCallback(async () => {
    if (bulkActive) {
      message.info('后台正在批量拉起中，请查看顶部进度条或先取消当前批次');
      return;
    }
    const allGroupIds = (hub?.groups ?? []).map((g) => g.id);
    const stopped = await engine.checkHubSolverStreams(allGroupIds, []).catch(() => []);
    const choice = await confirmStoppedStreamsChoice(stopped, '全部测站组');
    if (choice.action === 'cancel') return;
    setStartingAll(true);
    try {
      const res = await engine.launchHubBulk({
        label: '全部开启',
        mode: 'all_groups',
        streamIds: choice.action === 'start-with-streams' ? choice.streamIds : [],
      });
      if (!res.accepted) {
        message.info(res.message);
      }
    } finally {
      setStartingAll(false);
    }
  }, [bulkActive, confirmStoppedStreamsChoice, hub?.groups, message]);

  const [stopAllModalOpen, setStopAllModalOpen] = useState(false);

  const activeHubStreamIds = useMemo(
    () => (hub?.streams ?? []).filter((s) => s.state !== 'idle').map((s) => s.id),
    [hub?.streams],
  );

  const handleStopAllGroups = useCallback(
    async (alsoStopStreams: boolean) => {
      setStoppingAll(true);
      try {
        await engine.stopAllHub();
        if (alsoStopStreams && activeHubStreamIds.length > 0) {
          const stoppedCount = await engine.batchToggleHubStreams(activeHubStreamIds, false);
          message.success(`已关闭全部测站解算，并同步停用 ${stoppedCount} 路数据流`);
        } else {
          message.success('已全部关闭测站解算（流池连接保持不断连）');
        }
        setStopAllModalOpen(false);
      } catch (err) {
        message.error(String(err));
      } finally {
        setStoppingAll(false);
      }
    },
    [activeHubStreamIds, message],
  );

  const handleOpenStreamFolder = useCallback(
    async (stm: HubStreamView) => {
      if (!isDesktop()) {
        message.info('请在桌面端打开本地文件目录');
        return;
      }
      try {
        const res = await engine.openHubStreamFolder(stm.id);
        if (!res.foundFile) {
          message.info(`已打开原始流目录（${stm.mountpoint} 暂无录制文件，可在本行开启「录制」开关立即热录）`);
        }
      } catch (err) {
        message.error(String(err));
      }
    },
    [message],
  );

  const handleOpenInstanceFolder = useCallback(
    async (groupId: string, instanceId: string) => {
      if (!isDesktop()) {
        message.info('请在桌面端打开本地文件目录');
        return;
      }
      try {
        await engine.openHubInstanceFolder(groupId, instanceId);
      } catch (err) {
        message.error(String(err));
      }
    },
    [message],
  );

  const handleToggleInstanceWithCheck = useCallback(
    async (groupId: string, instanceId: string, enabled: boolean, stationLabel?: string) => {
      if (enabled) {
        const stopped = await engine.checkHubSolverStreams([], [instanceId]).catch(() => []);
        if (!(await confirmStoppedStreams(stopped, stationLabel))) return false;
      }
      await engine.toggleHubInstance(groupId, instanceId, enabled, false);
      return true;
    },
    [confirmStoppedStreams],
  );

  const handleMonitorFromOrchestrator = useCallback(
    async (rt: HubInstanceRuntimeView | undefined, inst: HubInstanceInput) => {
      if (!rt) {
        message.info('请先点击右上角「保存分组编排」后再进入实时监控');
        return;
      }
      if (rt.state === 'idle') {
        const ok = await handleToggleInstanceWithCheck(rt.groupId, rt.id, true, inst.station);
        if (!ok) return;
      }
      await jumpToStationMonitor(rt);
    },
    [handleToggleInstanceWithCheck, jumpToStationMonitor, message],
  );

  const handleCompareCheckedInGroup = useCallback(async () => {
    if (!groupDraft) return;
    const grpRuntime = hub?.groups.find((g) => g.id === editingGroupId);
    const picked = checkedInstIndices
      .map((idx) => {
        const inst = groupDraft.instances[idx];
        return inst?.id ? grpRuntime?.instances.find((r) => r.id === inst.id) : undefined;
      })
      .filter((r): r is HubInstanceRuntimeView => Boolean(r))
      .slice(0, capacity.comparisonResults);
    if (picked.length < 2) {
      message.warning('请先勾选至少 2 个已保存的测站方案（最多 6 路同屏对比）');
      return;
    }
    const idleIds = picked.filter((p) => p.state === 'idle').map((p) => p.id);
    if (idleIds.length > 0) {
      const stopped = await engine.checkHubSolverStreams([], idleIds).catch(() => []);
      if (!(await confirmStoppedStreams(stopped, `${picked.length} 路对比方案`))) return;
      await engine.batchToggleHubInstances(idleIds, true);
    }
    try {
      await engine.focusHubInstances(
        picked.map((p) => p.id),
        true,
      );
      await engine.setRealtimeCompare(picked.map((p) => p.liveSessionKey));
      engine.selectLive(picked[0].liveSessionKey);
      onOpenMonitor();
    } catch (err) {
      message.error(String(err));
    }
  }, [checkedInstIndices, confirmStoppedStreams, editingGroupId, groupDraft, hub?.groups, message, onOpenMonitor]);

  const totals = hub?.totals;
  const totalBpsNow = totals?.totalBps ?? 0;
  useEffect(() => {
    setBpsHistory((prev) => {
      const next = [...prev, totalBpsNow];
      return next.length > 60 ? next.slice(next.length - 60) : next;
    });
  }, [hub?.updatedAt, totalBpsNow]);
  const currentGroupRuntime = hub?.groups.find((g) => g.id === editingGroupId);
  const quotaPct =
    totals && totals.totalQuota > 0 ? Math.min(100, Math.round((totals.usedConnections / totals.totalQuota) * 100)) : 0;
  const fixPct =
    totals && totals.runningInstances > 0
      ? Math.min(100, Math.round((totals.fixedInstances / totals.runningInstances) * 100))
      : 0;

  return (
    <div className="stream-hub-viewport">
      {/* Layer 1: Full-Viewport 60 FPS Interactive 3D Day/Night Globe */}
      <DayNightGlobe
        active={active}
        hideBottomBadge={tab === 'overview'}
        instances={allInstances}
        selectedInstanceId={selectedInstance?.id}
        highlightGroupId={highlightGroupId}
        focusTarget={focusTarget}
        onSelectInstance={(inst) => {
          setSelectedInstanceId(inst.id);
          if (inst.latitude != null && inst.longitude != null) {
            flyGlobeTo(inst.latitude, inst.longitude);
          }
        }}
        onOpenMonitor={(inst) => void jumpToStationMonitor(inst)}
        onConfigureInstance={openStationQuickConfig}
        onToggleInstance={(inst, enabled) => {
          void handleToggleInstanceWithCheck(inst.groupId, inst.id, enabled, inst.station).catch((err) =>
            message.error(String(err)),
          );
        }}
      />

      {/* Layer 2: Persistent Top Floating Glass Control Bar */}
      <div className="hub-topbar">
        <div className="hub-view-tabs" role="tablist" aria-label="流与站点视图切换">
          <button className={`hub-tab-btn ${tab === 'overview' ? 'active' : ''}`} onClick={() => setTab('overview')}>
            <GlobalOutlined /> 首页
          </button>
          <button className={`hub-tab-btn ${tab === 'accounts' ? 'active' : ''}`} onClick={() => setTab('accounts')}>
            <ApiOutlined /> 账号与容量池 ({hub?.accounts.length ?? 0})
          </button>
          <button className={`hub-tab-btn ${tab === 'streams' ? 'active' : ''}`} onClick={() => setTab('streams')}>
            <CloudServerOutlined /> 数据流接入池 ({totals?.onlineStreams ?? 0}/{totals?.totalStreams ?? 0})
          </button>
          <button className={`hub-tab-btn ${tab === 'groups' ? 'active' : ''}`} onClick={() => setTab('groups')}>
            <ClusterOutlined /> 测站分组编排 ({hub?.groups.length ?? 0} 组 · {totals?.totalInstances ?? 0} 站)
          </button>
        </div>

        <Space size={8}>
          <Tooltip title="查看多天原始流/解算日志占盘、执行 gzip 压缩整理，或勾选历史 SOL.log 一键送入后处理分析">
            <Button icon={<DatabaseOutlined />} onClick={() => openArchiveDrawer('overview')}>
              数据归档
            </Button>
          </Tooltip>
          <Tooltip title="导出当前账号结构、数据流与测站分组编排方案（自动剔除密码，便于跨电脑迁移）">
            <Button icon={<DownloadOutlined />} loading={busyAction} onClick={handleExportHubConfig}>
              导出方案
            </Button>
          </Tooltip>
          <Tooltip title="从 .json 方案文件合并导入账号、数据流与分组编排">
            <Button icon={<UploadOutlined />} loading={busyAction} onClick={handleImportHubConfig}>
              导入方案
            </Button>
          </Tooltip>
          <Tooltip title="将原有单站 IPSClient .opt 文件一键拆解导入账号池、共享流与测站组">
            <Button icon={<FolderOpenOutlined />} loading={busyAction} onClick={handleImportLegacyOpt}>
              导入旧版 .opt
            </Button>
          </Tooltip>
          {tab !== 'overview' && (totals?.runningInstances ?? 0) > 0 && (
            <Button
              danger
              icon={<PauseCircleOutlined />}
              loading={stoppingAll}
              disabled={stoppingAll}
              onClick={() => setStopAllModalOpen(true)}
            >
              {stoppingAll ? '停止中…' : '全部停止'}
            </Button>
          )}
        </Space>
      </div>

      {bulkLaunch && (
        <div
          className={`hub-bulk-banner hub-glass-card ${
            bulkLaunch.phase === 'error'
              ? 'is-error'
              : bulkLaunch.phase === 'done'
                ? 'is-done'
                : bulkLaunch.phase === 'cancelled'
                  ? 'is-warn'
                  : 'is-active'
          }`}
        >
          <div className="hub-bulk-banner-head">
            <Space size={8} wrap>
              <strong>{bulkLaunch.label || '批量拉起'}</strong>
              <Tag
                color={
                  bulkLaunch.phase === 'done'
                    ? 'green'
                    : bulkLaunch.phase === 'error'
                      ? 'red'
                      : bulkLaunch.phase === 'cancelled'
                        ? 'gold'
                        : 'blue'
                }
                style={{ marginInlineEnd: 0 }}
              >
                {bulkLaunch.phase === 'preparing'
                  ? '准备配置'
                  : bulkLaunch.phase === 'solvers'
                    ? '高速初始化测站'
                    : bulkLaunch.phase === 'streams'
                      ? '并发拉起数据流'
                      : bulkLaunch.phase === 'done'
                        ? '已完成'
                        : bulkLaunch.phase === 'cancelled'
                          ? '已取消'
                          : '异常'}
              </Tag>
              <span className="hub-bulk-banner-meta">
                {bulkLaunch.active ? (
                  <>
                    {bulkLaunch.solversTotal > 0 && (
                      <>
                        测站 {bulkLaunch.solversDone}/{bulkLaunch.solversTotal}
                        {bulkLaunch.solversSkipped > 0 ? `（跳过 ${bulkLaunch.solversSkipped}）` : ''}
                      </>
                    )}
                    {bulkLaunch.solversTotal > 0 && bulkLaunch.streamsTotal > 0 ? ' · ' : ''}
                    {bulkLaunch.streamsTotal > 0 && (
                      <>
                        数据流 {bulkLaunch.streamsDone}/{bulkLaunch.streamsTotal}
                        {bulkLaunch.streamsSkipped > 0 ? `（已在线 ${bulkLaunch.streamsSkipped}）` : ''}
                      </>
                    )}
                    {' · '}
                    {(bulkLaunch.elapsedMs / 1000).toFixed(1)}s
                  </>
                ) : (
                  bulkLaunch.error || bulkLaunch.message || '批量任务已结束'
                )}
              </span>
            </Space>
            {bulkLaunch.active ? (
              <Button size="small" danger onClick={() => void engine.cancelHubBulkLaunch()}>
                取消
              </Button>
            ) : (
              <Button size="small" type="text" onClick={() => void engine.dismissHubBulkLaunch()}>
                关闭
              </Button>
            )}
          </div>
          {bulkLaunch.active &&
            (() => {
              const totalUnits = Math.max(1, bulkLaunch.solversTotal + bulkLaunch.streamsTotal);
              const doneUnits = Math.min(totalUnits, bulkLaunch.solversDone + bulkLaunch.streamsDone);
              const pct = Math.round((doneUnits / totalUnits) * 100);
              return (
                <Progress
                  percent={pct}
                  size="small"
                  status="active"
                  showInfo={false}
                  strokeColor={{ from: '#659fff', to: '#4cd9a0' }}
                  style={{ margin: '4px 0 0' }}
                />
              );
            })()}
        </div>
      )}

      {/* Layer 3A: View 1 — Left Telemetry HUD + Right Group-Station Tree */}
      {tab === 'overview' && (
        <>
          <div className={`hub-hud-left hub-glass-card ${hudCollapsed ? 'minimized' : ''}`}>
            <div className="hub-hud-head">
              <strong>实时运行态势</strong>
              <Button size="small" type="text" onClick={() => setHudCollapsed((c) => !c)}>
                {hudCollapsed ? '展开' : '收起'}
              </Button>
            </div>

            {!hudCollapsed && (
              <>
                <div className="hub-hud-block clickable" onClick={() => setTab('accounts')}>
                  <div className="hub-hud-label">
                    <span>本机账号并发配置</span>
                    <span style={{ color: 'var(--accent-green)' }}>余 {totals?.remainingQuota ?? 0} 路</span>
                  </div>
                  <div className="hub-hud-value" style={{ color: 'var(--accent-blue)' }}>
                    {totals?.usedConnections ?? 0}{' '}
                    <span style={{ fontSize: 15, fontWeight: 500 }}>/ {totals?.totalQuota ?? 0} 路</span>
                  </div>
                  <Progress
                    percent={quotaPct}
                    showInfo={false}
                    size="small"
                    strokeColor={quotaPct >= 95 ? '#f27d90' : quotaPct >= 80 ? '#ecb65c' : '#659fff'}
                  />
                </div>

                <div className="hub-hud-block">
                  <div className="hub-hud-label">
                    <span>总下行带宽</span>
                    <span>回环扇出 {totals?.loopbackPort || '就绪'}</span>
                  </div>
                  <div className="hub-hud-value">{formatBps(totals?.totalBps ?? 0)}</div>
                  <div className="hub-hud-sub">累计接收 {formatBytes(totals?.totalBytes ?? 0)}</div>
                </div>

                <div className="hub-hud-cats">
                  <div
                    className="hub-hud-cat-tile"
                    onClick={() => {
                      setPoolCatTab('OBS');
                      setPoolStatusFilter('ALL');
                      setTab('streams');
                    }}
                  >
                    <span>观测站流</span>
                    <strong>
                      {streamCategoryStats.OBS.online}/{streamCategoryStats.OBS.total}
                    </strong>
                  </div>
                  <div
                    className="hub-hud-cat-tile"
                    onClick={() => {
                      setPoolCatTab('PRODUCT');
                      setPoolStatusFilter('ALL');
                      setTab('streams');
                    }}
                  >
                    <span>产品流 (SSR·OSB)</span>
                    <strong>
                      {streamCategoryStats.PRODUCT.online}/{streamCategoryStats.PRODUCT.total}
                    </strong>
                  </div>
                  <div
                    className="hub-hud-cat-tile"
                    onClick={() => {
                      setPoolCatTab('EPH');
                      setPoolStatusFilter('ALL');
                      setTab('streams');
                    }}
                  >
                    <span>星历流</span>
                    <strong>
                      {streamCategoryStats.EPH.online}/{streamCategoryStats.EPH.total}
                    </strong>
                  </div>
                  <div
                    className="hub-hud-cat-tile"
                    onClick={() => {
                      setPoolCatTab('ATMO');
                      setPoolStatusFilter('ALL');
                      setTab('streams');
                    }}
                  >
                    <span>区域大气流</span>
                    <strong>
                      {streamCategoryStats.ATMO.online}/{streamCategoryStats.ATMO.total}
                    </strong>
                  </div>
                </div>

                {missingPasswordAccounts.length > 0 && (
                  <div className="hub-hud-error-banner" onClick={() => setTab('accounts')}>
                    <span>
                      <WarningOutlined /> {missingPasswordAccounts.length} 个账号未存密码（已自动跳过）
                    </span>
                    <span>点击补填 →</span>
                  </div>
                )}

                {streamCategoryStats.ALL.error > 0 && (
                  <div
                    className="hub-hud-error-banner"
                    onClick={() => {
                      setPoolCatTab('ALL');
                      setPoolStatusFilter('error');
                      setTab('streams');
                    }}
                  >
                    <span>
                      <WarningOutlined /> {streamCategoryStats.ALL.error} 路数据流异常
                    </span>
                    <span>点击排查 →</span>
                  </div>
                )}

                {missingGeoCount > 0 && (
                  <div
                    className="hub-hud-block clickable"
                    style={{ padding: '8px 11px', borderColor: 'rgba(236, 182, 92, 0.4)' }}
                    onClick={() => {
                      setGroupStationFilter('missing_geo');
                      setTab('groups');
                    }}
                  >
                    <div className="hub-hud-label" style={{ color: 'var(--accent-amber)' }}>
                      <span>{missingGeoCount} 站缺少坐标，未在球面显示</span>
                      <span>去补填 →</span>
                    </div>
                  </div>
                )}

                <div className="hub-hud-block">
                  <div className="hub-hud-label">
                    <span>全网解算固定</span>
                    <span>固定率 {fixPct}%</span>
                  </div>
                  <div className="hub-hud-value" style={{ color: 'var(--accent-green)' }}>
                    {totals?.fixedInstances ?? 0}{' '}
                    <span style={{ fontSize: 15, fontWeight: 500, color: 'var(--muted)' }}>
                      / {totals?.runningInstances ?? 0} 运行中
                    </span>
                  </div>
                  <div className="hub-hud-sub">
                    浮点 {totals?.floatInstances ?? 0} · 警告 {totals?.warnInstances ?? 0} · 异常{' '}
                    {totals?.errorInstances ?? 0} · 总实例 {totals?.totalInstances ?? 0}
                  </div>
                  <Progress percent={fixPct} showInfo={false} size="small" strokeColor="#45d6b0" />
                </div>

                {(() => {
                  const sys = hub?.system;
                  const dataBytes = (sys?.rawStorageBytes ?? 0) + (sys?.solStorageBytes ?? 0);
                  const appMemBytes = sys?.appMemBytes ?? 0;
                  const engineMemBytes = sys?.engineMemBytes ?? 0;
                  const uiMemBytes = sys?.uiMemBytes ?? 0;
                  const appCpuPct = Number((sys?.appCpuPercent ?? 0).toFixed(1));
                  const engineCpuPct = Number((sys?.engineCpuPercent ?? 0).toFixed(1));
                  const uiCpuPct = Number((sys?.uiCpuPercent ?? 0).toFixed(1));
                  const sysCpuPct = Math.round(sys?.cpuPercent ?? 0);
                  const sysMemPct = Math.round(sys?.memPercent ?? 0);
                  return (
                    <div className="hub-sys-strip" aria-label="程序资源与数据存储占用">
                      <Tooltip
                        title={
                          <div>
                            <div>
                              原始流：{formatBytes(sys?.rawStorageBytes ?? 0)} ({sys?.rawFileCount ?? 0} 份)
                            </div>
                            <div>
                              解算日志：{formatBytes(sys?.solStorageBytes ?? 0)} ({sys?.solFileCount ?? 0} 份)
                            </div>
                            <div>磁盘剩余：{formatBytes(sys?.diskFreeBytes ?? 0)}</div>
                            <div style={{ marginTop: 4, color: '#8cc2ff' }}>点击打开多天数据归档与整理</div>
                          </div>
                        }
                      >
                        <button
                          type="button"
                          className="hub-sys-tile clickable"
                          onClick={() => openArchiveDrawer('overview')}
                        >
                          <span>磁盘占用</span>
                          <strong>{formatBytes(dataBytes)}</strong>
                        </button>
                      </Tooltip>
                      <Tooltip
                        title={
                          <div>
                            <div>FINDU 合计：{formatBytes(appMemBytes)}</div>
                            <div>IPSClient 引擎：{formatBytes(engineMemBytes)}</div>
                            <div>FINDU 主进程：{formatBytes(uiMemBytes)}</div>
                            <div style={{ marginTop: 4, opacity: 0.78 }}>
                              整机参考：{formatBytes(sys?.memUsedBytes ?? 0)} / {formatBytes(sys?.memTotalBytes ?? 0)} (
                              {sysMemPct}%)
                            </div>
                          </div>
                        }
                      >
                        <div className="hub-sys-tile">
                          <span>程序内存</span>
                          <strong>{appMemBytes > 0 ? formatBytes(appMemBytes) : '—'}</strong>
                        </div>
                      </Tooltip>
                      <Tooltip
                        title={
                          <div>
                            <div>FINDU 合计：{appCpuPct.toFixed(1)}%</div>
                            <div>IPSClient 引擎：{engineCpuPct.toFixed(1)}%</div>
                            <div>FINDU 主进程：{uiCpuPct.toFixed(1)}%</div>
                            <div style={{ marginTop: 4, opacity: 0.78 }}>整机参考：{sysCpuPct}%</div>
                          </div>
                        }
                      >
                        <div className="hub-sys-tile">
                          <span>程序 CPU</span>
                          <strong style={{ color: appCpuPct >= 65 ? 'var(--accent-amber)' : undefined }}>
                            {appCpuPct.toFixed(1)}%
                          </strong>
                        </div>
                      </Tooltip>
                    </div>
                  );
                })()}
              </>
            )}
          </div>

          <div className={`hub-overview-right hub-glass-card ${rightCollapsed ? 'minimized' : ''}`}>
            <div className="hub-overview-right-head">
              <strong className="hub-overview-right-title">
                分组与测站速查 ({hub?.groups.length ?? 0} 组 · {allInstances.length} 站)
              </strong>
              <div className="hub-overview-head-actions">
                {!rightCollapsed && (
                  <Tooltip
                    title={
                      expandedGroupIds.length >= (hub?.groups.length ?? 0) && (hub?.groups.length ?? 0) > 0
                        ? '折叠全部测站分组'
                        : '展开全部测站分组'
                    }
                  >
                    <button
                      type="button"
                      className="hub-head-icon-btn"
                      aria-label={
                        expandedGroupIds.length >= (hub?.groups.length ?? 0) && (hub?.groups.length ?? 0) > 0
                          ? '折叠全部测站分组'
                          : '展开全部测站分组'
                      }
                      onClick={() => {
                        const allIds = (hub?.groups ?? []).map((g) => g.id);
                        setExpandedGroupIds((prev) => (prev.length >= allIds.length ? [] : allIds));
                      }}
                    >
                      {expandedGroupIds.length >= (hub?.groups.length ?? 0) && (hub?.groups.length ?? 0) > 0 ? (
                        <NodeCollapseOutlined />
                      ) : (
                        <NodeExpandOutlined />
                      )}
                    </button>
                  </Tooltip>
                )}
                <Tooltip title={rightCollapsed ? '展开面板' : '收起面板'}>
                  <button
                    type="button"
                    className="hub-head-icon-btn hub-head-caret-btn"
                    aria-label={rightCollapsed ? '展开面板' : '收起面板'}
                    onClick={() => setRightCollapsed((c) => !c)}
                  >
                    {rightCollapsed ? <CaretRightOutlined /> : <CaretDownOutlined />}
                  </button>
                </Tooltip>
              </div>
            </div>

            {!rightCollapsed && (
              <>
                <div className="hub-global-power-row">
                  <Button
                    type="primary"
                    icon={<PlayCircleOutlined />}
                    loading={startingAll || bulkActive}
                    disabled={allInstances.length === 0}
                    onClick={() => void handleStartAllGroupsWithCheck().catch((err) => message.error(String(err)))}
                  >
                    {startingAll || bulkActive ? '正在拉起…' : '全部开启'}
                  </Button>
                  <Button
                    danger
                    icon={<PauseCircleOutlined />}
                    loading={stoppingAll}
                    disabled={(totals?.runningInstances ?? 0) === 0 || stoppingAll}
                    onClick={() => setStopAllModalOpen(true)}
                  >
                    {stoppingAll ? '正在关闭…' : '全部关闭'}
                  </Button>
                </div>
                {selectedInstance &&
                  (() => {
                    const selPill = stationPillMeta(selectedInstance);
                    return (
                      <div className="hub-pool-card" style={{ marginTop: 10 }}>
                        <div className="hub-pool-card-head">
                          <strong>{selectedInstance.station}</strong>
                          <span className={`sol-pill sol-${selPill.cls}`}>{selPill.text}</span>
                        </div>
                        <div style={{ fontSize: 12.5, color: 'var(--muted)', marginBottom: 10 }}>
                          <div>
                            {selectedInstance.groupName} · {selectedInstance.effectiveMode}
                          </div>
                          <div>
                            {selectedInstance.continent || '自建区域'} · {formatCountryLabel(selectedInstance.country)}
                            {selectedInstance.latitude != null && selectedInstance.longitude != null
                              ? ` · (${selectedInstance.latitude.toFixed(2)}°, ${selectedInstance.longitude.toFixed(2)}°)`
                              : ''}
                          </div>
                          {selectedInstance.waitReason && (
                            <div style={{ color: '#ecb65c', marginTop: 2 }}>
                              等待原因：{selectedInstance.waitReason}
                            </div>
                          )}
                        </div>
                        <Space size={8} wrap>
                          <Button
                            type="primary"
                            size="small"
                            icon={<EyeOutlined />}
                            onClick={() => void jumpToStationMonitor(selectedInstance)}
                          >
                            进入实时监控
                          </Button>
                          <Button
                            size="small"
                            icon={<ToolOutlined />}
                            onClick={() => openStationQuickConfig(selectedInstance)}
                          >
                            修改配置
                          </Button>
                          <Button
                            size="small"
                            icon={<SwapOutlined />}
                            onClick={() => void compareSameStationInstances(selectedInstance.station)}
                          >
                            同站对比
                          </Button>
                          <Tooltip title="打开该测站 SOL.log / OPT 输出目录">
                            <Button
                              size="small"
                              icon={<FolderOpenOutlined />}
                              onClick={() =>
                                void handleOpenInstanceFolder(selectedInstance.groupId, selectedInstance.id)
                              }
                            >
                              输出目录
                            </Button>
                          </Tooltip>
                          <Tooltip title="查看并合并该测站多天历史 SOL.log，一键送入后处理分析">
                            <Button
                              size="small"
                              icon={<LineChartOutlined />}
                              onClick={() => openArchiveDrawer('history', selectedInstance.station)}
                            >
                              历史分析
                            </Button>
                          </Tooltip>
                        </Space>
                      </div>
                    );
                  })()}

                <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                  <Input
                    allowClear
                    placeholder="搜站名 / 分组 / 国家 / 大洲..."
                    value={overviewSearch}
                    onChange={(e) => {
                      const value = e.target.value;
                      if (value.trim() && !overviewSearch.trim())
                        setExpandedGroupIds(hub?.groups.map((g) => g.id) ?? []);
                      setOverviewSearch(value);
                    }}
                  />
                  <Select
                    style={{ width: 104 }}
                    value={overviewFilter}
                    onChange={setOverviewFilter}
                    options={[
                      { value: 'ALL', label: '全部' },
                      { value: 'FIX', label: '固定解' },
                      { value: 'FLOAT', label: '浮点解' },
                      { value: 'WARN', label: '警告' },
                      { value: 'ISSUE', label: '断流异常' },
                    ]}
                  />
                </div>

                {highlightGroupId && (
                  <div style={{ marginTop: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <Tag color="blue">正在球面高亮选中分组</Tag>
                    <Button size="small" type="link" style={{ padding: 0 }} onClick={() => setHighlightGroupId(null)}>
                      显示全网测站
                    </Button>
                  </div>
                )}

                <div className="hub-group-tree">
                  {filteredGroupsTree.length === 0 ? (
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无匹配分组或测站" />
                  ) : (
                    filteredGroupsTree.map(({ group: g, stations }) => {
                      const isExpanded = expandedGroupIds.includes(g.id);
                      const isHighlighted = highlightGroupId === g.id;
                      const isRunning = g.state === 'running';
                      const runningCnt = isRunning ? g.instances.filter((i) => i.enabled).length : 0;
                      const fixCnt = g.instances.filter(
                        (i) =>
                          isRunning &&
                          i.enabled &&
                          i.state === 'running' &&
                          (i.solution === 'FIX' || i.solution === 'HOLD'),
                      ).length;
                      return (
                        <div key={g.id} className={`hub-tree-group ${isHighlighted ? 'highlighted' : ''}`}>
                          <div className="hub-tree-group-head">
                            <button
                              type="button"
                              className="hub-tree-group-toggle"
                              aria-expanded={isExpanded}
                              onClick={() =>
                                setExpandedGroupIds((prev) =>
                                  prev.includes(g.id) ? prev.filter((id) => id !== g.id) : [...prev, g.id],
                                )
                              }
                            >
                              <span className="hub-tree-group-title">
                                <span aria-hidden="true">
                                  {isExpanded ? <CaretDownOutlined /> : <CaretRightOutlined />}
                                </span>
                                <span className="hub-group-dot" style={{ background: g.color }} />
                                <Tooltip title={g.name}>
                                  <strong>{g.name}</strong>
                                </Tooltip>
                              </span>
                              <span className="hub-tree-group-meta">
                                {g.instances.length} 站 · 运行 {runningCnt} · 固定 {fixCnt}
                                {g.state === 'failed' && <span style={{ color: 'var(--accent-red)' }}> · 异常</span>}
                              </span>
                            </button>
                            <Space size={4}>
                              <Tooltip title={isHighlighted ? '取消地球高亮' : '在地球上高亮分组'}>
                                <Button
                                  size="small"
                                  type={isHighlighted ? 'primary' : 'text'}
                                  aria-label={`高亮分组 ${g.name}`}
                                  aria-pressed={isHighlighted}
                                  icon={<EyeOutlined />}
                                  onClick={() => {
                                    setHighlightGroupId(isHighlighted ? null : g.id);
                                    if (!isHighlighted) flyToGroup(g);
                                  }}
                                />
                              </Tooltip>
                              {runningCnt < g.instances.length && g.instances.length > 0 && (
                                <Button
                                  size="small"
                                  type={runningCnt === 0 ? 'primary' : 'text'}
                                  icon={<PlayCircleOutlined />}
                                  onClick={() =>
                                    void handleStartGroupWithCheck(g.id, g.name).catch((err) =>
                                      message.error(String(err)),
                                    )
                                  }
                                >
                                  {runningCnt === 0 ? '启动' : '全开'}
                                </Button>
                              )}
                              {runningCnt > 0 && (
                                <Button
                                  size="small"
                                  danger
                                  icon={<PauseCircleOutlined />}
                                  onClick={() =>
                                    void engine.stopHubGroup(g.id).catch((err) => message.error(String(err)))
                                  }
                                >
                                  停止
                                </Button>
                              )}
                            </Space>
                          </div>
                          {g.error && (
                            <div
                              style={{
                                padding: '0 11px 8px',
                                fontSize: 12,
                                color: 'var(--accent-red)',
                                overflowWrap: 'anywhere',
                              }}
                            >
                              {g.error}
                            </div>
                          )}

                          {isExpanded && (
                            <div className="hub-tree-stations">
                              {stations.length === 0 ? (
                                <div style={{ fontSize: 12.5, color: 'var(--muted)', padding: '6px 8px' }}>
                                  暂无测站实例，可在「测站分组编排」添加
                                </div>
                              ) : (
                                stations.map((inst) => (
                                  <div
                                    key={inst.id}
                                    className={`hub-station-row ${selectedInstance?.id === inst.id ? 'active' : ''}`}
                                    onClick={() => {
                                      setSelectedInstanceId(inst.id);
                                      if (inst.latitude != null && inst.longitude != null) {
                                        flyGlobeTo(inst.latitude, inst.longitude);
                                      }
                                    }}
                                    onDoubleClick={() => void jumpToStationMonitor(inst)}
                                  >
                                    <div style={{ minWidth: 0 }}>
                                      <strong>{inst.station}</strong>
                                      <small>
                                        {instanceSubtitle(inst, stationPeerCounts.get(inst.station) ?? 1)} ·{' '}
                                        {[inst.continent, formatCountryLabel(inst.country)]
                                          .filter((v) => v && v !== '未标注')
                                          .join(' · ') || '自建站'}
                                      </small>
                                    </div>
                                    <Space size={5} onClick={(e) => e.stopPropagation()}>
                                      <Tooltip
                                        title={
                                          isRunning && inst.enabled
                                            ? '关闭此测站解算（流池连接保持不变）'
                                            : '开启此测站解算'
                                        }
                                      >
                                        <Switch
                                          size="small"
                                          checked={isRunning && inst.enabled}
                                          onChange={(checked) =>
                                            void handleToggleInstanceWithCheck(
                                              g.id,
                                              inst.id,
                                              checked,
                                              inst.station,
                                            ).catch((err) => message.error(String(err)))
                                          }
                                        />
                                      </Tooltip>
                                      {(() => {
                                        const pill = stationPillMeta(inst);
                                        return <span className={`sol-pill sol-${pill.cls}`}>{pill.text}</span>;
                                      })()}
                                      <Tooltip title="打开该测站解算输出文件目录">
                                        <Button
                                          size="small"
                                          type="text"
                                          aria-label={`打开 ${inst.station} 输出目录`}
                                          icon={<FolderOpenOutlined />}
                                          style={{ padding: '0 4px', color: 'var(--muted)' }}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            void handleOpenInstanceFolder(g.id, inst.id);
                                          }}
                                        />
                                      </Tooltip>
                                      <Tooltip title="修改此测站解算与数据流配置">
                                        <Button
                                          size="small"
                                          type="text"
                                          aria-label={`修改 ${inst.station} 配置`}
                                          icon={<ToolOutlined />}
                                          style={{ padding: '0 4px', color: 'var(--muted)' }}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            openStationQuickConfig(inst);
                                          }}
                                        />
                                      </Tooltip>
                                      <Button
                                        size="small"
                                        type="link"
                                        style={{ padding: 0 }}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          void jumpToStationMonitor(inst);
                                        }}
                                      >
                                        监控
                                      </Button>
                                    </Space>
                                  </div>
                                ))
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </>
            )}
          </div>

          {/* Bottom Global Telemetry & Quick-Region Dock */}
          <div className={`hub-bottom-dock hub-glass-card ${dockCollapsed ? 'minimized' : ''}`}>
            {dockCollapsed ? (
              <Button size="small" type="text" icon={<GlobalOutlined />} onClick={() => setDockCollapsed(false)}>
                展开态势条 · 固定 {fixPct}%
              </Button>
            ) : (
              <>
                <div className="hub-dock-section hub-dock-regions" role="group" aria-label="区域视角快切">
                  {REGION_CAMERA_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={`hub-region-pill ${activeRegion === preset.id ? 'active' : ''}`}
                      onClick={() => {
                        setActiveRegion(preset.id);
                        flyGlobeTo(preset.lat, preset.lon, preset.zoom);
                      }}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                <div className="hub-dock-divider" />

                <div className="hub-dock-section hub-dock-ratio">
                  <div className="hub-dock-ratio-head">
                    <span>全球解态</span>
                    <strong style={{ color: 'var(--accent-green)' }}>FIX {fixPct}%</strong>
                  </div>
                  {(() => {
                    const running = totals?.runningInstances ?? 0;
                    const denom = Math.max(1, running);
                    const fixN = totals?.fixedInstances ?? 0;
                    const floatN = totals?.floatInstances ?? 0;
                    const warnN = totals?.warnInstances ?? 0;
                    const errN = totals?.errorInstances ?? 0;
                    const fixW = (fixN / denom) * 100;
                    const floatW = (floatN / denom) * 100;
                    const warnW = (warnN / denom) * 100;
                    const errW = (errN / denom) * 100;
                    const warnParts = [
                      (totals?.startingInstances ?? 0) > 0 ? `建连 ${totals?.startingInstances}` : '',
                      (totals?.noneInstances ?? 0) > 0 ? `NONE ${totals?.noneInstances}` : '',
                      (totals?.sppInstances ?? 0) > 0 ? `SPP ${totals?.sppInstances}` : '',
                    ].filter(Boolean);
                    const warnDetail = warnParts.length ? ` (${warnParts.join(' · ')})` : '';
                    return (
                      <Tooltip
                        title={`运行 ${running} 站 · 固定 ${fixN} · 浮点 ${floatN} · 警告 ${warnN}${warnDetail} · 断流异常 ${errN}`}
                      >
                        <div className="hub-ratio-bar">
                          <i className="seg-fix" style={{ width: `${fixW}%` }} />
                          <i className="seg-float" style={{ width: `${floatW}%` }} />
                          <i className="seg-warn" style={{ width: `${warnW}%` }} />
                          <i className="seg-error" style={{ width: `${errW}%` }} />
                        </div>
                      </Tooltip>
                    );
                  })()}
                </div>

                <div className="hub-dock-divider" />

                <div className="hub-dock-section hub-dock-spark">
                  {(() => {
                    const samples = bpsHistory.length >= 2 ? bpsHistory : [totalBpsNow, totalBpsNow];
                    const maxVal = Math.max(1024, ...samples);
                    const w = 86;
                    const h = 22;
                    const pts = samples
                      .map((v, idx) => {
                        const x = (idx / Math.max(1, samples.length - 1)) * w;
                        const y = h - 2 - (Math.max(0, v) / maxVal) * (h - 5);
                        return `${x.toFixed(1)},${y.toFixed(1)}`;
                      })
                      .join(' ');
                    const areaPts = `0,${h} ${pts} ${w},${h}`;
                    return (
                      <>
                        <div className="hub-dock-spark-meta">
                          <span>吞吐 60s</span>
                          <strong>{formatBps(totalBpsNow)}</strong>
                        </div>
                        <svg
                          className="hub-sparkline"
                          viewBox={`0 0 ${w} ${h}`}
                          width={w}
                          height={h}
                          aria-hidden="true"
                        >
                          <defs>
                            <linearGradient id="hubSparkFill" x1="0" y1="0" x2="0" y2="1">
                              <stop offset="0%" stopColor="#659fff" stopOpacity="0.38" />
                              <stop offset="100%" stopColor="#659fff" stopOpacity="0.02" />
                            </linearGradient>
                          </defs>
                          <polygon points={areaPts} fill="url(#hubSparkFill)" />
                          <polyline
                            points={pts}
                            fill="none"
                            stroke="#78b1ff"
                            strokeWidth="1.6"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </>
                    );
                  })()}
                </div>

                <Button
                  size="small"
                  type="text"
                  style={{ padding: '0 6px', color: 'var(--muted)' }}
                  onClick={() => setDockCollapsed(true)}
                >
                  收起
                </Button>
              </>
            )}
          </div>
        </>
      )}

      {/* Layer 3B: View 2 — NTRIP Account & Load-Balance Pool */}
      {tab === 'accounts' && (
        <div className="hub-overlay-stage centered">
          <div className="hub-overlay-panel wide">
            <div className="hub-panel-head">
              <div>
                <h3>NTRIP 多账号与同源自动负载均衡池</h3>
                <p>
                  同一 Caster 地址与端口下的多个账号自动组成总容量池按余量均衡分配；密码通过 Windows DPAPI
                  本机系统级加密存储，绝不写入明文配置、OPT 或日志。
                </p>
              </div>
              <Tag color="blue" style={{ fontSize: 13.5, padding: '4px 10px' }}>
                全局可用余量 {totals?.remainingQuota ?? 0} / {totals?.totalQuota ?? 0} 路
              </Tag>
            </div>
            <div className="hub-panel-body">
              {missingPasswordAccounts.length > 0 && (
                <Alert
                  type="warning"
                  showIcon
                  message={`有 ${missingPasswordAccounts.length} 个已启用账号尚未保存密码（${missingPasswordAccounts
                    .map((a) => `${a.label} ${a.maxStreams}路`)
                    .join('、')}）`}
                  description="为避免触发 Caster 401 认证失败及上游限流，调度器已自动跳过未存密码的账号；请点击下方列表中的「补填密码」保存一次即可长期本机加密记住并立即恢复连接。"
                />
              )}
              {casterPools.length > 0 && (
                <div className="hub-pool-grid">
                  {casterPools.map((p) => {
                    const pct = p.max > 0 ? Math.min(100, Math.round((p.active / p.max) * 100)) : 0;
                    return (
                      <div key={p.key} className="hub-pool-card">
                        <div className="hub-pool-card-head">
                          <strong>{p.key}</strong>
                          <Tag color="cyan">{p.count} 个账号合并池</Tag>
                        </div>
                        <div style={{ fontSize: 20, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                          <span style={{ color: 'var(--accent-blue)' }}>{p.active}</span> / {p.max} 路
                          <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--accent-green)', marginLeft: 8 }}>
                            余 {Math.max(0, p.max - p.active)} 路
                          </span>
                        </div>
                        <Progress percent={pct} showInfo={false} size="small" style={{ margin: '6px 0' }} />
                        <div style={{ fontSize: 13, color: 'var(--muted)' }}>
                          实时带宽 {formatBps(p.bps)} · 累计流量 {formatBytes(p.bytes)}
                        </div>
                        {p.missingPwCount > 0 && (
                          <div style={{ fontSize: 12.5, color: '#ecb65c', marginTop: 4 }}>
                            另有 {p.missingPwCount} 个账号（{p.missingPwQuota} 路配额）待补填密码
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="hub-inline-form">
                <div className="hub-field">
                  <label>账号备注名称</label>
                  <Input
                    placeholder="如 武大主号(30路)"
                    value={accDraft.label}
                    onChange={(e) => setAccDraft({ ...accDraft, label: e.target.value })}
                  />
                </div>
                <div className="hub-field">
                  <label>Caster 主机地址</label>
                  <Input
                    placeholder="ntrip.gnsslab.cn"
                    value={accDraft.casterHost}
                    onChange={(e) => setAccDraft({ ...accDraft, casterHost: e.target.value })}
                  />
                </div>
                <div className="hub-field">
                  <label>
                    端口{' '}
                    <span style={{ fontWeight: 400, marginLeft: 4 }}>
                      <Switch
                        size="small"
                        checked={accDraft.casterPort === 0}
                        onChange={(wild) => setAccDraft({ ...accDraft, casterPort: wild ? 0 : 2101 })}
                      />{' '}
                      通配全部端口
                    </span>
                  </label>
                  <InputNumber
                    style={{ width: '100%' }}
                    min={0}
                    max={65535}
                    disabled={accDraft.casterPort === 0}
                    value={accDraft.casterPort}
                    onChange={(v) => setAccDraft({ ...accDraft, casterPort: Number(v) || 0 })}
                  />
                </div>
                <div className="hub-field">
                  <label>账号 (UserID)</label>
                  <Input
                    placeholder="用户名"
                    value={accDraft.user}
                    onChange={(e) => setAccDraft({ ...accDraft, user: e.target.value })}
                  />
                </div>
                <div className="hub-field">
                  <label>密码 (本机加密记住)</label>
                  <Input.Password
                    placeholder={accDraft.id ? '留空保持原密码' : '输入密码'}
                    value={accDraft.password ?? ''}
                    onChange={(e) => setAccDraft({ ...accDraft, password: e.target.value })}
                  />
                </div>
                <div className="hub-field">
                  <label>并发上限 (路)</label>
                  <InputNumber
                    style={{ width: '100%' }}
                    min={1}
                    max={2000}
                    value={accDraft.maxStreams}
                    onChange={(v) => setAccDraft({ ...accDraft, maxStreams: Number(v) || 10 })}
                  />
                </div>
                <Space size={8}>
                  <Button
                    type="primary"
                    icon={<PlusOutlined />}
                    onClick={() => {
                      void engine
                        .upsertHubAccount(accDraft)
                        .then((savedId) => {
                          setRevealedPasswords((prev) => {
                            if (!(savedId in prev)) return prev;
                            const next = { ...prev };
                            delete next[savedId];
                            return next;
                          });
                          setAccDraft({
                            label: '',
                            casterHost: accDraft.casterHost,
                            casterPort: accDraft.casterPort,
                            user: '',
                            password: '',
                            maxStreams: 30,
                            enabled: true,
                          });
                          message.success('已保存 NTRIP 账号配额配置');
                        })
                        .catch((err) => message.error(String(err)));
                    }}
                  >
                    {accDraft.id ? '更新账号' : '加入账号池'}
                  </Button>
                  {accDraft.id && (
                    <Button
                      onClick={() =>
                        setAccDraft({
                          label: '',
                          casterHost: 'ntrip.gnsslab.cn',
                          casterPort: 2101,
                          user: '',
                          password: '',
                          maxStreams: 30,
                          enabled: true,
                        })
                      }
                    >
                      取消编辑
                    </Button>
                  )}
                </Space>
              </div>

              <Table
                rowKey="id"
                pagination={false}
                dataSource={hub?.accounts ?? []}
                columns={[
                  { title: '账号名称', dataIndex: 'label', width: 185 },
                  {
                    title: '所属 Caster 池',
                    key: 'caster',
                    width: 195,
                    render: (_, r) => `${r.casterHost}:${r.casterPort === 0 ? '全部端口' : r.casterPort}`,
                  },
                  { title: '用户名', dataIndex: 'user', width: 120 },
                  {
                    title: '密码',
                    key: 'password',
                    width: 155,
                    render: (_, r) => {
                      if (!r.user && !r.hasPassword) {
                        return <span style={{ color: 'var(--muted)' }}>免密</span>;
                      }
                      if (!r.hasPassword) {
                        return <span style={{ color: 'var(--accent-red)' }}>未配置</span>;
                      }
                      const revealed = revealedPasswords[r.id];
                      const isShown = revealed !== undefined;
                      return (
                        <Space size={4}>
                          <code style={{ fontSize: 12 }}>{isShown ? revealed || '(空)' : '••••••'}</code>
                          <Button
                            size="small"
                            type="text"
                            aria-label={isShown ? '隐藏密码' : '查看密码'}
                            icon={isShown ? <EyeInvisibleOutlined /> : <EyeOutlined />}
                            onClick={() => {
                              if (isShown) {
                                setRevealedPasswords((prev) => {
                                  const next = { ...prev };
                                  delete next[r.id];
                                  return next;
                                });
                                return;
                              }
                              void engine
                                .revealHubAccountPassword(r.id)
                                .then((pwd) => setRevealedPasswords((prev) => ({ ...prev, [r.id]: pwd })))
                                .catch((err) => message.error(String(err)));
                            }}
                          />
                        </Space>
                      );
                    },
                  },
                  {
                    title: '活跃 / 上限',
                    key: 'quota',
                    width: 120,
                    render: (_, r) => (
                      <span>
                        <strong>{r.activeStreams}</strong> / {r.maxStreams} 路
                      </span>
                    ),
                  },
                  {
                    title: '实时带宽 / 流量',
                    key: 'bw',
                    width: 185,
                    render: (_, r) => `${formatBps(r.bps)} · ${formatBytes(r.bytesTotal)}`,
                  },
                  {
                    title: '状态',
                    key: 'status',
                    width: 135,
                    render: (_, r) =>
                      !r.enabled ? (
                        <Tag>已禁用</Tag>
                      ) : r.lastError ? (
                        <Tooltip title={r.lastError}>
                          <Tag color="warning">最近连接被拒</Tag>
                        </Tooltip>
                      ) : !r.user || r.hasPassword ? (
                        <Tag color="success">凭据已配置</Tag>
                      ) : (
                        <Tag color="error">未存密码·已跳过</Tag>
                      ),
                  },
                  {
                    title: '启用',
                    key: 'enabled',
                    width: 72,
                    render: (_, r) => (
                      <Switch
                        checked={r.enabled}
                        onChange={(checked) =>
                          void engine.upsertHubAccount({
                            id: r.id,
                            label: r.label,
                            casterHost: r.casterHost,
                            casterPort: r.casterPort,
                            user: r.user,
                            maxStreams: r.maxStreams,
                            enabled: checked,
                          })
                        }
                      />
                    ),
                  },
                  {
                    title: '操作',
                    key: 'ops',
                    render: (_, r) => (
                      <Space size={8}>
                        <Button
                          size="small"
                          type="link"
                          style={{ padding: 0 }}
                          onClick={() => {
                            setCasterHost(r.casterHost);
                            setCasterPort(r.casterPort);
                            setCasterAccountId('');
                            setTab('streams');
                          }}
                        >
                          浏览源表
                        </Button>
                        <Button
                          size="small"
                          type="link"
                          danger={Boolean(r.user && !r.hasPassword)}
                          style={{ padding: 0, fontWeight: r.user && !r.hasPassword ? 600 : undefined }}
                          onClick={() => {
                            const draftBase: NtripAccountInput = {
                              id: r.id,
                              label: r.label,
                              casterHost: r.casterHost,
                              casterPort: r.casterPort,
                              user: r.user,
                              password: revealedPasswords[r.id] ?? '',
                              maxStreams: r.maxStreams,
                              enabled: r.enabled,
                            };
                            setAccDraft(draftBase);
                            if (r.hasPassword && revealedPasswords[r.id] === undefined) {
                              void engine
                                .revealHubAccountPassword(r.id)
                                .then((pwd) => {
                                  setRevealedPasswords((prev) => ({ ...prev, [r.id]: pwd }));
                                  setAccDraft((cur) => (cur.id === r.id ? { ...cur, password: pwd } : cur));
                                })
                                .catch(() => {});
                            }
                          }}
                        >
                          {r.user && !r.hasPassword ? '补填密码' : '改密/调额'}
                        </Button>
                        <Popconfirm title="移除该账号？" onConfirm={() => void engine.removeHubAccount(r.id)}>
                          <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                        </Popconfirm>
                      </Space>
                    ),
                  },
                ]}
              />
            </div>
          </div>
        </div>
      )}

      {/* Layer 3C: View 3 — Rich Sourcetable Filter + Categorized Stream Pool with Batch Actions */}
      {tab === 'streams' && (
        <div className="hub-overlay-stage">
          <div className="hub-overlay-panel half">
            <div className="hub-panel-head">
              <div>
                <h3>数据流接入（源表 / 自建独立测站）</h3>
                <p>支持带源表的 Caster 多维筛选，也支持无源表、同网址不同端口的独立自建测站快速导入。</p>
              </div>
              {ingestMode === 'sourcetable' && (
                <Button
                  type="primary"
                  loading={loadingTable}
                  icon={<ReloadOutlined />}
                  onClick={() => void handleFetchSourcetable()}
                >
                  拉取源表
                </Button>
              )}
            </div>
            <div className="hub-panel-body">
              <Segmented
                block
                value={ingestMode}
                onChange={(v) => setIngestMode(v as 'sourcetable' | 'independent')}
                options={[
                  { value: 'sourcetable', label: '源表检索接入（IGS / 公共 Caster）' },
                  { value: 'independent', label: '独立 / 自建测站接入（无源表 · 多端口）' },
                ]}
              />

              {ingestMode === 'sourcetable' ? (
                <>
                  <div className="hub-inline-form">
                    <div className="hub-field">
                      <label>Caster 地址</label>
                      <Input
                        value={casterHost}
                        onChange={(e) => changeSourceTableEndpoint(e.target.value, casterPort)}
                        placeholder="ntrip.gnsslab.cn"
                      />
                    </div>
                    <div className="hub-field" style={{ maxWidth: 115 }}>
                      <label>端口{casterPort === 443 ? ' · TLS' : ''}</label>
                      <InputNumber
                        style={{ width: '100%' }}
                        min={1}
                        max={65535}
                        value={casterPort}
                        onChange={(v) => changeSourceTableEndpoint(casterHost, Number(v) || 2101)}
                      />
                    </div>
                    <div className="hub-field">
                      <label>认证方式</label>
                      <Select
                        style={{ width: '100%' }}
                        value={casterAccountId}
                        onChange={setCasterAccountId}
                        options={[
                          { value: '', label: '同源账号池自动均衡' },
                          ...(hub?.accounts ?? [])
                            .filter(
                              (a) =>
                                a.enabled &&
                                a.casterHost.toLowerCase() === casterHost.trim().toLowerCase() &&
                                (a.casterPort === casterPort || a.casterPort === 0),
                            )
                            .map((a) => ({
                              value: a.id,
                              label: `${a.label} (${a.activeStreams}/${a.maxStreams})`,
                            })),
                        ]}
                      />
                    </div>
                  </div>

                  <Segmented
                    block
                    value={mountCatFilter}
                    onChange={(v) => {
                      setMountCatFilter(v as 'ALL' | StreamPoolCategory);
                      setMountContinentFilter('ALL');
                      setMountCountryFilter('ALL');
                    }}
                    options={[
                      { value: 'ALL', label: `全部 (${enrichedMountpoints.length})` },
                      {
                        value: 'OBS',
                        label: `观测流 (${enrichedMountpoints.filter((m) => m.poolCategory === 'OBS').length})`,
                      },
                      {
                        value: 'PRODUCT',
                        label: `产品流 (${enrichedMountpoints.filter((m) => m.poolCategory === 'PRODUCT').length})`,
                      },
                      {
                        value: 'EPH',
                        label: `星历流 (${enrichedMountpoints.filter((m) => m.poolCategory === 'EPH').length})`,
                      },
                      {
                        value: 'ATMO',
                        label: `大气流 (${enrichedMountpoints.filter((m) => m.poolCategory === 'ATMO').length})`,
                      },
                    ]}
                  />

                  <div className="hub-filter-bar">
                    <Space size={8} wrap>
                      <Select
                        style={{ width: 145 }}
                        value={mountContinentFilter}
                        onChange={(v) => {
                          setMountContinentFilter(v);
                          setMountCountryFilter('ALL');
                        }}
                        options={[{ value: 'ALL', label: '全部大洲' }, ...sourcetableContinentOptions]}
                      />
                      <Select
                        showSearch
                        optionFilterProp="label"
                        style={{ width: 165 }}
                        value={mountCountryFilter}
                        onChange={setMountCountryFilter}
                        options={[{ value: 'ALL', label: '全部国家/地区' }, ...sourcetableCountryOptions]}
                      />
                      <Input
                        allowClear
                        style={{ width: 185 }}
                        placeholder="搜挂载点 / 电文号..."
                        value={mountSearch}
                        onChange={(e) => setMountSearch(e.target.value)}
                      />
                    </Space>

                    <div className="hub-chip-row" aria-label="支持星座筛选">
                      {(Object.keys(CONSTELLATION_META) as ConstellationCode[]).map((code) => {
                        const activeChip = mountConstellationFilter.includes(code);
                        return (
                          <button
                            key={code}
                            type="button"
                            className={`hub-filter-chip ${activeChip ? 'active' : ''}`}
                            onClick={() =>
                              setMountConstellationFilter((prev) =>
                                activeChip ? prev.filter((c) => c !== code) : [...prev, code],
                              )
                            }
                          >
                            {CONSTELLATION_META[code].label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="hub-filter-bar">
                    <Space size={8} wrap>
                      <Button
                        disabled={!filteredMountpoints.length}
                        onClick={() => {
                          if (allFilteredMountsSelected) {
                            const drop = new Set(filteredMountpoints.map((m) => m.mountpoint));
                            setCheckedMounts((prev) => prev.filter((id) => !drop.has(id)));
                          } else {
                            const merged = new Set([...checkedMounts, ...filteredMountpoints.map((m) => m.mountpoint)]);
                            setCheckedMounts([...merged]);
                          }
                        }}
                      >
                        {allFilteredMountsSelected
                          ? `取消全选 (已选 ${checkedMounts.length})`
                          : `全选当前筛选 (${filteredMountpoints.length})`}
                      </Button>
                      {checkedMounts.length > 0 && <Button onClick={() => setCheckedMounts([])}>清空勾选</Button>}
                      <Tooltip title="关闭时仅加入流池待机，启动测站或分组时再按需拨号，避免突发建连被限流">
                        <Space size={4} style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                          <Switch size="small" checked={connectOnAdd} onChange={setConnectOnAdd} />
                          <span>入池即连</span>
                        </Space>
                      </Tooltip>
                    </Space>
                    <Space size={8} wrap>
                      <Select
                        mode="multiple"
                        allowClear
                        maxTagCount="responsive"
                        style={{ minWidth: 210, maxWidth: 320 }}
                        placeholder="可选：接入后加入分组（可多选）"
                        value={ingestTargetGroupIds}
                        onChange={setIngestTargetGroupIds}
                        options={(hub?.groups ?? []).map((g) => ({
                          value: g.id,
                          label: g.name,
                        }))}
                      />
                      <Button
                        type="primary"
                        disabled={!checkedMounts.length}
                        loading={busyAction}
                        onClick={() => void handleBatchAddMounts()}
                      >
                        接入勾选流 ({checkedMounts.length})
                      </Button>
                    </Space>
                  </div>

                  {enrichedMountpoints.some((m) => m.nmea && checkedMounts.includes(m.mountpoint)) && (
                    <Space wrap>
                      <span>GGA 接收位置</span>
                      <InputNumber
                        aria-label="GGA 纬度"
                        placeholder="纬度 °"
                        min={-90}
                        max={90}
                        value={mountGgaLatitude}
                        onChange={setMountGgaLatitude}
                      />
                      <InputNumber
                        aria-label="GGA 经度"
                        placeholder="经度 °"
                        min={-180}
                        max={180}
                        value={mountGgaLongitude}
                        onChange={setMountGgaLongitude}
                      />
                    </Space>
                  )}
                  <Table
                    size="small"
                    rowKey="mountpoint"
                    scroll={{ x: 720 }}
                    pagination={{ pageSize: 10, showSizeChanger: false }}
                    rowSelection={{
                      selectedRowKeys: checkedMounts,
                      onChange: (keys) => setCheckedMounts(keys as string[]),
                    }}
                    dataSource={filteredMountpoints}
                    columns={[
                      {
                        title: '挂载点 / 识别',
                        key: 'mp',
                        width: 145,
                        render: (_, m) => (
                          <div>
                            <strong>{m.mountpoint}</strong>
                            {m.nmea && <Tag>需 GGA</Tag>}
                            {m.alreadyAdded && (
                              <Tag color="success" style={{ marginLeft: 6 }}>
                                已入池
                              </Tag>
                            )}
                          </div>
                        ),
                      },
                      {
                        title: '分类',
                        key: 'kind',
                        width: 110,
                        render: (_, m) => (
                          <Space size={2} wrap>
                            {inferHubStreamRoles(m).map((role) => (
                              <span key={role}>{streamKindTag(role)}</span>
                            ))}
                          </Space>
                        ),
                      },
                      {
                        title: '大洲 / 国家',
                        key: 'geo',
                        width: 155,
                        render: (_, m) => (
                          <div>
                            <div>{m.continent}</div>
                            <div style={{ fontSize: 12, color: 'var(--muted)' }}>{m.countryLabel}</div>
                          </div>
                        ),
                      },
                      {
                        title: '支持星座',
                        key: 'sys',
                        width: 145,
                        render: (_, m) =>
                          m.constellations.length ? (
                            <Space size={3} wrap>
                              {m.constellations.map((c) => (
                                <Tag key={c} color={CONSTELLATION_META[c].color} style={{ margin: 0 }}>
                                  {c}
                                </Tag>
                              ))}
                            </Space>
                          ) : (
                            <span style={{ color: 'var(--muted)' }}>{m.systems || '—'}</span>
                          ),
                      },
                      {
                        title: '电文详情',
                        key: 'details',
                        width: 90,
                        render: (_, m) =>
                          m.details ? (
                            <Button type="link" size="small" onClick={() => setMountDetails(m)}>
                              查看电文
                            </Button>
                          ) : (
                            '—'
                          ),
                      },
                    ]}
                  />
                </>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div className="hub-pool-card">
                    <div className="hub-pool-card-head">
                      <strong>独立 NTRIP 测站直连录入（添加后保留主机与账号，方便连续录多端口）</strong>
                    </div>
                    <div className="hub-inline-form" style={{ padding: 0, border: 'none', background: 'transparent' }}>
                      <div className="hub-field">
                        <label>角色标签 (可多选)</label>
                        <Select
                          mode="multiple"
                          style={{ width: '100%' }}
                          value={manualStream.roles?.length ? manualStream.roles : [manualStream.kind]}
                          onChange={(nextRoles: HubStreamKind[]) => {
                            const roles = nextRoles.length ? nextRoles : [manualStream.kind];
                            const kind = roles.includes(manualStream.kind) ? manualStream.kind : roles[0];
                            setManualStream({
                              ...manualStream,
                              kind,
                              roles,
                              dataType: inferDataTypeForRoles(roles),
                            });
                          }}
                          options={STREAM_ROLE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                        />
                      </div>
                      <div className="hub-field">
                        <label>服务器地址 (Host / IP)</label>
                        <Input
                          placeholder="如 8.148.22.229"
                          value={manualStream.casterHost}
                          onChange={(e) => setManualStream({ ...manualStream, casterHost: e.target.value })}
                        />
                      </div>
                      <div className="hub-field">
                        <label>独立端口</label>
                        <InputNumber
                          style={{ width: '100%' }}
                          min={1}
                          max={65535}
                          value={manualStream.casterPort}
                          onChange={(v) => setManualStream({ ...manualStream, casterPort: Number(v) || 1002 })}
                        />
                      </div>
                      <div className="hub-field">
                        <label>挂载点名称</label>
                        <Input
                          placeholder="WHU_UBX_X20"
                          value={manualStream.mountpoint}
                          onChange={(e) => setManualStream({ ...manualStream, mountpoint: e.target.value })}
                        />
                      </div>
                      <div className="hub-field">
                        <label>测站名 (可选，默认同挂载点)</label>
                        <Input
                          placeholder="如 WHU_X20"
                          value={manualStream.stationCode ?? ''}
                          onChange={(e) => setManualStream({ ...manualStream, stationCode: e.target.value })}
                        />
                      </div>
                      {(manualStream.roles?.length ? manualStream.roles : [manualStream.kind]).includes('SSR') &&
                        !(manualStream.roles?.length ? manualStream.roles : [manualStream.kind]).includes('OBS') && (
                          <div className="hub-field">
                            <label>产品制式</label>
                            <Select
                              style={{ width: '100%' }}
                              value={manualStream.productType ?? 'SSR'}
                              onChange={(productType: HubProductType) =>
                                setManualStream({
                                  ...manualStream,
                                  productType,
                                })
                              }
                              options={[
                                { value: 'SSR', label: 'RTCM SSR' },
                                { value: 'HAS', label: 'Galileo HAS' },
                                { value: 'B2B', label: 'BDS PPP-B2b' },
                              ]}
                            />
                          </div>
                        )}
                      <div className="hub-field">
                        <label>认证方式</label>
                        <Select
                          style={{ width: '100%' }}
                          value={manualAuthMode}
                          onChange={(v) => setManualAuthMode(v)}
                          options={[
                            { value: 'pool', label: '复用同主机账号池' },
                            { value: 'custom', label: '填写独立账号密码 (自动记住)' },
                            { value: 'anonymous', label: '免密匿名直连' },
                          ]}
                        />
                      </div>
                      {manualAuthMode === 'custom' && (
                        <>
                          <div className="hub-field">
                            <label>账号 (UserID)</label>
                            <Input
                              placeholder="user01"
                              value={manualUser}
                              onChange={(e) => setManualUser(e.target.value)}
                            />
                          </div>
                          <div className="hub-field">
                            <label>密码 (DPAPI 加密记住)</label>
                            <Input.Password
                              placeholder="输入密码"
                              value={manualPassword}
                              onChange={(e) => setManualPassword(e.target.value)}
                            />
                          </div>
                        </>
                      )}
                      <div className="hub-field">
                        <label>纬度 ° (可选，用于地球标点)</label>
                        <InputNumber
                          style={{ width: '100%' }}
                          min={-90}
                          max={90}
                          step={0.01}
                          placeholder="如 30.53"
                          value={manualStream.latitude ?? undefined}
                          onChange={(v) => setManualStream({ ...manualStream, latitude: v == null ? null : Number(v) })}
                        />
                      </div>
                      <div className="hub-field">
                        <label>经度 ° (可选，用于地球标点)</label>
                        <InputNumber
                          style={{ width: '100%' }}
                          min={-180}
                          max={180}
                          step={0.01}
                          placeholder="如 114.36"
                          value={manualStream.longitude ?? undefined}
                          onChange={(v) =>
                            setManualStream({ ...manualStream, longitude: v == null ? null : Number(v) })
                          }
                        />
                      </div>
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        marginTop: 10,
                        flexWrap: 'wrap',
                        gap: 8,
                      }}
                    >
                      <Space size={6} style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                        <Switch
                          aria-label="发送 GGA"
                          size="small"
                          checked={manualStream.nmea ?? false}
                          onChange={(nmea) => setManualStream({ ...manualStream, nmea })}
                        />
                        <span>发送 GGA</span>
                      </Space>
                      <Space size={6} style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                        <Switch
                          size="small"
                          checked={manualStream.enabled}
                          onChange={(enabled) => setManualStream({ ...manualStream, enabled })}
                        />
                        <span>接入后立即尝试连接</span>
                      </Space>
                      <Select
                        mode="multiple"
                        allowClear
                        maxTagCount="responsive"
                        size="small"
                        style={{ minWidth: 200, maxWidth: 300 }}
                        placeholder="可选：同步加入分组（多选）"
                        value={ingestTargetGroupIds}
                        onChange={setIngestTargetGroupIds}
                        options={(hub?.groups ?? []).map((g) => ({
                          value: g.id,
                          label: g.name,
                        }))}
                      />
                      <Space size={8}>
                        <Button loading={testingManual} onClick={() => void handleTestIndependentStream()}>
                          测试连通性
                        </Button>
                        <Button
                          type="primary"
                          icon={<PlusOutlined />}
                          loading={busyAction}
                          onClick={() => void handleAddIndependentStream()}
                        >
                          添加独立测站流
                        </Button>
                      </Space>
                    </div>

                    {manualTestResult && (
                      <Alert
                        style={{ marginTop: 10 }}
                        type={manualTestResult.ok ? 'success' : 'error'}
                        showIcon
                        message={manualTestResult.text}
                      />
                    )}
                  </div>

                  <div className="hub-pool-card">
                    <div className="hub-pool-card-head">
                      <strong>多行批量导入同源不同端口测站（每行格式：网址:端口/挂载点）</strong>
                    </div>
                    <Input.TextArea
                      rows={4}
                      placeholder={'8.148.22.229:1002/WHU_UBX_X20\n8.148.22.229:8003/RTCM3'}
                      value={manualBatchText}
                      onChange={(e) => setManualBatchText(e.target.value)}
                    />
                    <div
                      style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8 }}
                    >
                      <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                        将复用上方选择的「角色类型」与「认证方式/账号密码」
                      </span>
                      <Button
                        disabled={!manualBatchText.trim()}
                        loading={busyAction}
                        onClick={() => void handleBatchAddManualLines()}
                      >
                        批量解析接入
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="hub-overlay-panel half">
            <div className="hub-panel-head">
              <div>
                <h3>全局活跃数据流池（单次收流 · 本地 127.0.0.1 扇出）</h3>
                <p>按观测站 / 产品 / 星历 / 区域大气分类管理，外部网络始终只建立 1 条 TCP 连接。</p>
              </div>
              <Tag color="green" style={{ fontSize: 13 }}>
                回环端口 {totals?.loopbackPort || '就绪'}
              </Tag>
            </div>
            <div className="hub-panel-body">
              {missingPasswordAccounts.length > 0 && (
                <Alert
                  type="warning"
                  showIcon
                  message={`仍有 ${missingPasswordAccounts.length} 个账号未保存密码（${missingPasswordAccounts
                    .map((a) => a.label)
                    .join('、')}），当前已自动跳过以防 401 限流`}
                  action={
                    <Button size="small" type="primary" onClick={() => setTab('accounts')}>
                      去补填密码
                    </Button>
                  }
                />
              )}
              <Segmented
                block
                value={poolCatTab}
                onChange={(v) => setPoolCatTab(v as 'ALL' | StreamPoolCategory)}
                options={[
                  { value: 'ALL', label: `全部 (${streamCategoryStats.ALL.online}/${streamCategoryStats.ALL.total})` },
                  {
                    value: 'OBS',
                    label: `观测流 (${streamCategoryStats.OBS.online}/${streamCategoryStats.OBS.total})`,
                  },
                  {
                    value: 'PRODUCT',
                    label: `产品流 (${streamCategoryStats.PRODUCT.online}/${streamCategoryStats.PRODUCT.total})`,
                  },
                  {
                    value: 'EPH',
                    label: `星历 (${streamCategoryStats.EPH.online}/${streamCategoryStats.EPH.total})`,
                  },
                  {
                    value: 'ATMO',
                    label: `大气 (${streamCategoryStats.ATMO.online}/${streamCategoryStats.ATMO.total})`,
                  },
                ]}
              />

              <div className="hub-filter-bar">
                <div className="hub-chip-row">
                  {(
                    [
                      ['ALL', '全部状态'],
                      ['streaming', '收流正常'],
                      ['connecting', '建连中'],
                      ['error', `异常出错 (${streamCategoryStats.ALL.error})`],
                      ['idle', '已停用'],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`hub-filter-chip ${poolStatusFilter === val ? 'active' : ''}`}
                      onClick={() => setPoolStatusFilter(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <Select
                  style={{ width: 175 }}
                  value={poolHostFilter}
                  onChange={setPoolHostFilter}
                  options={[{ value: 'ALL', label: `全部网址 (${poolHostOptions.length})` }, ...poolHostOptions]}
                />
                <Input
                  allowClear
                  style={{ width: 185 }}
                  placeholder="搜挂载点 / 地区 / 报错..."
                  value={poolSearch}
                  onChange={(e) => setPoolSearch(e.target.value)}
                />
                {(hub?.streams ?? []).some((s) => s.enabled || s.state === 'error') && (
                  <Button
                    size="small"
                    danger
                    onClick={() => {
                      const activeIds = (hub?.streams ?? [])
                        .filter((s) => s.enabled || s.state === 'error' || s.state === 'connecting')
                        .map((s) => s.id);
                      if (!activeIds.length) return;
                      void engine
                        .batchToggleHubStreams(activeIds, false)
                        .then((n) => message.success(`已停用 ${n} 路数据流`))
                        .catch((err) => message.error(String(err)));
                    }}
                  >
                    全部停用
                  </Button>
                )}
              </div>

              <div className="hub-batch-bar">
                <Space size={8} wrap>
                  <Button
                    size="small"
                    disabled={!filteredPoolStreams.length}
                    onClick={() => {
                      if (allFilteredPoolSelected) {
                        const drop = new Set(filteredPoolStreams.map((s) => s.id));
                        setCheckedPoolIds((prev) => prev.filter((id) => !drop.has(id)));
                      } else {
                        const merged = new Set([...checkedPoolIds, ...filteredPoolStreams.map((s) => s.id)]);
                        setCheckedPoolIds([...merged]);
                      }
                    }}
                  >
                    {allFilteredPoolSelected ? '取消全选' : `全选当前 (${filteredPoolStreams.length})`}
                  </Button>
                  {streamCategoryStats.ALL.error > 0 && (
                    <Button
                      size="small"
                      danger
                      onClick={() => {
                        const errIds = (hub?.streams ?? []).filter((s) => s.state === 'error').map((s) => s.id);
                        setCheckedPoolIds(errIds);
                        setPoolStatusFilter('error');
                      }}
                    >
                      勾选全部异常 ({streamCategoryStats.ALL.error})
                    </Button>
                  )}
                  <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>已选 {checkedPoolIds.length} 路</span>
                </Space>

                <Space size={6} wrap>
                  <Button
                    size="small"
                    disabled={!checkedPoolIds.length}
                    onClick={() => {
                      if (checkedPoolIds.length > 5) {
                        void engine
                          .launchHubBulk({
                            label: `批量启动 ${checkedPoolIds.length} 路数据流`,
                            mode: 'streams_only',
                            streamIds: checkedPoolIds,
                          })
                          .then((res) => {
                            if (!res.accepted) message.info(res.message);
                          })
                          .catch((err) => message.error(String(err)));
                        return;
                      }
                      void engine
                        .batchToggleHubStreams(checkedPoolIds, true)
                        .then((n) => message.success(`已批量启动 ${n} 路数据流`))
                        .catch((err) => message.error(String(err)));
                    }}
                  >
                    批量启动
                  </Button>
                  <Button
                    size="small"
                    disabled={!checkedPoolIds.length}
                    onClick={() =>
                      void engine
                        .batchToggleHubStreams(checkedPoolIds, false)
                        .then((n) => message.success(`已批量停用 ${n} 路数据流`))
                        .catch((err) => message.error(String(err)))
                    }
                  >
                    批量停用
                  </Button>
                  <Button
                    size="small"
                    disabled={!checkedPoolIds.length}
                    onClick={() =>
                      void engine
                        .batchRetryHubStreams(checkedPoolIds)
                        .then((n) => message.success(`已触发 ${n} 路数据流立即重连`))
                        .catch((err) => message.error(String(err)))
                    }
                  >
                    批量重连
                  </Button>
                  <Button
                    size="small"
                    disabled={!checkedPoolIds.length}
                    onClick={() =>
                      void engine
                        .batchToggleHubStreamRecord(checkedPoolIds, true)
                        .then((n) => message.success(`已为 ${n} 路数据流开启在线热录制（不断连）`))
                        .catch((err) => message.error(String(err)))
                    }
                  >
                    批量开启录制
                  </Button>
                  <Button
                    size="small"
                    disabled={!checkedPoolIds.length}
                    onClick={() =>
                      void engine
                        .batchToggleHubStreamRecord(checkedPoolIds, false)
                        .then((n) => message.success(`已停止 ${n} 路数据流原始录制`))
                        .catch((err) => message.error(String(err)))
                    }
                  >
                    批量停录
                  </Button>
                  <Button
                    size="small"
                    danger
                    disabled={!checkedPoolIds.length}
                    loading={busyAction}
                    onClick={() => void handleBatchRemoveStreams(checkedPoolIds)}
                  >
                    批量移除
                  </Button>
                  {checkedPoolIds.some((id) => {
                    const stm = hub?.streams.find((s) => s.id === id);
                    return Boolean(stm && isObsStreamCandidate(stm));
                  }) && (
                    <Space size={4}>
                      <Select
                        mode="multiple"
                        allowClear
                        size="small"
                        maxTagCount="responsive"
                        style={{ minWidth: 165, maxWidth: 240 }}
                        placeholder="选择目标分组..."
                        value={poolAddGroupIds}
                        onChange={setPoolAddGroupIds}
                        options={(hub?.groups ?? []).map((g) => ({ value: g.id, label: g.name }))}
                      />
                      <Button
                        size="small"
                        type="primary"
                        ghost
                        disabled={!poolAddGroupIds.length}
                        loading={busyAction}
                        onClick={async () => {
                          setBusyAction(true);
                          try {
                            const obsIds = checkedPoolIds.filter((id) => {
                              const stm = hub?.streams.find((s) => s.id === id);
                              return Boolean(stm && isObsStreamCandidate(stm));
                            });
                            const n = await engine.addHubStreamsToGroups(obsIds, poolAddGroupIds);
                            message.success(
                              n > 0 ? `已将所选观测站加入分组（新增 ${n} 路实例）` : '所选观测站已在目标分组中',
                            );
                          } catch (err) {
                            message.error(String(err));
                          } finally {
                            setBusyAction(false);
                          }
                        }}
                      >
                        加入分组
                      </Button>
                    </Space>
                  )}
                </Space>
              </div>

              <Table
                size="small"
                rowKey="id"
                pagination={{ pageSize: 10, showSizeChanger: false }}
                rowSelection={{
                  selectedRowKeys: checkedPoolIds,
                  onChange: (keys) => setCheckedPoolIds(keys as string[]),
                }}
                dataSource={filteredPoolStreams}
                columns={[
                  {
                    title: '挂载点 / 分类 / 区域',
                    key: 'mp',
                    width: 175,
                    render: (_, s) => (
                      <div>
                        <div>
                          <strong>{s.mountpoint}</strong>{' '}
                          {(() => {
                            const roles = streamRoles(s);
                            return roles.map((role) => (
                              <span key={role} style={{ marginRight: 2 }}>
                                {streamKindTag(role)}
                              </span>
                            ));
                          })()}
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                          {s.casterHost}:{s.casterPort}
                          {s.continent ? ` · ${s.continent}` : ''}
                          {s.antenna ? ` · ${s.antenna}` : ''}
                        </div>
                      </div>
                    ),
                  },
                  {
                    title: '状态 / 承载账号',
                    key: 'state',
                    width: 170,
                    render: (_, s) => {
                      const tone =
                        s.state === 'streaming'
                          ? 'is-ok'
                          : s.state === 'error'
                            ? 'is-err'
                            : s.state === 'connecting'
                              ? s.lastArrivalUnix > 0
                                ? 'is-warn'
                                : 'is-wait'
                              : 'is-idle';
                      const statusText =
                        s.state === 'streaming'
                          ? s.reconnects > 0
                            ? `收流正常 · 快连 ${s.reconnects} 次`
                            : '收流正常'
                          : s.state === 'connecting'
                            ? s.lastArrivalUnix > 0
                              ? '快连重连中'
                              : '建连中'
                            : s.state === 'error'
                              ? '连接异常'
                              : '已停用';
                      return (
                        <div>
                          <span className={`hub-status-inline ${tone}`}>
                            <i />
                            {statusText}
                          </span>
                          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                            {s.anonymous ? '匿名直连' : (s.activeAccountLabel ?? '等待配额')}
                          </div>
                          {s.lastError && (
                            <Tooltip title={s.lastError}>
                              <div
                                style={{
                                  fontSize: 11.5,
                                  color: s.state === 'error' ? 'var(--accent-red)' : 'var(--accent-amber, #f2b95b)',
                                  maxWidth: 185,
                                  whiteSpace: 'normal',
                                  wordBreak: 'break-word',
                                  lineHeight: 1.35,
                                  marginTop: 2,
                                }}
                              >
                                {s.lastError}
                              </div>
                            </Tooltip>
                          )}
                        </div>
                      );
                    },
                  },
                  {
                    title: '共享引用',
                    key: 'refs',
                    width: 100,
                    render: (_, s) => {
                      const usedIn = streamMemberships.get(s.id) ?? [];
                      return (
                        <Tooltip
                          title={
                            usedIn.length
                              ? `所属分组：${usedIn.map((u) => `${u.groupName}(${u.count}路)`).join('、')}`
                              : '暂未被任何已启用测站引用'
                          }
                        >
                          <Tag color={s.solverRefCount > 1 ? 'cyan' : 'default'}>供 {s.solverRefCount} 路</Tag>
                        </Tooltip>
                      );
                    },
                  },
                  {
                    title: '实时速率 / 帧',
                    key: 'rate',
                    width: 150,
                    render: (_, s) => (
                      <div>
                        <div>{formatBps(s.bps)}</div>
                        <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                          {s.framesTotal} 帧 · {s.observedMessages.slice(0, 4).join(',')}
                        </div>
                      </div>
                    ),
                  },
                  {
                    title: '原始录制',
                    key: 'record',
                    width: 82,
                    render: (_, s) => (
                      <Tooltip
                        title={
                          s.recordRaw
                            ? '正在按日录制原始流（YYYY-MM-DD/分类/*.rtcm3），关闭不影响当前连接'
                            : '点击在线热开启该流原始电文录制（不中断当前 TCP 连接）'
                        }
                      >
                        <Space size={4}>
                          <Switch
                            size="small"
                            checked={Boolean(s.recordRaw)}
                            onChange={(checked) =>
                              void engine
                                .toggleHubStreamRecord(s.id, checked)
                                .then(() =>
                                  message.success(
                                    checked
                                      ? `已为 ${s.mountpoint} 开启在线热录制`
                                      : `已关闭 ${s.mountpoint} 原始流录制`,
                                  ),
                                )
                                .catch((err) => message.error(String(err)))
                            }
                          />
                          {s.recordRaw && <span className="hub-rec-dot" title="REC 录制中" />}
                        </Space>
                      </Tooltip>
                    ),
                  },
                  {
                    title: '开关 / 操作',
                    key: 'ops',
                    width: 155,
                    render: (_, s) => (
                      <Space size={4}>
                        {s.enabled && s.solverRefCount > 0 ? (
                          <Popconfirm
                            title={`确认停用数据流「${s.mountpoint}」？`}
                            description={`当前正被 ${s.solverRefCount} 路启用测站引用，停用将导致对应测站断流等待。`}
                            okText="确认停用"
                            okButtonProps={{ danger: true }}
                            cancelText="取消"
                            onConfirm={() => void engine.toggleHubStream(s.id, false)}
                          >
                            <Switch size="small" checked={s.enabled} />
                          </Popconfirm>
                        ) : (
                          <Switch
                            size="small"
                            checked={s.enabled}
                            onChange={(checked) => void engine.toggleHubStream(s.id, checked)}
                          />
                        )}
                        <Tooltip title="打开原始数据流录制文件目录">
                          <Button
                            size="small"
                            type="text"
                            icon={<FolderOpenOutlined />}
                            aria-label={`打开 ${s.mountpoint} 录制目录`}
                            onClick={() => void handleOpenStreamFolder(s)}
                          />
                        </Tooltip>
                        <Tooltip title="编辑流参数、坐标或测试连通性">
                          <Button
                            size="small"
                            type="text"
                            icon={<EditOutlined />}
                            aria-label={`编辑 ${s.mountpoint}`}
                            onClick={() => setEditingStream(s)}
                          />
                        </Tooltip>
                        <Button
                          size="small"
                          type="text"
                          danger
                          icon={<DeleteOutlined />}
                          onClick={() => void handleBatchRemoveStreams([s.id])}
                        />
                      </Space>
                    ),
                  },
                ]}
              />
            </div>
          </div>
        </div>
      )}

      {/* Layer 3D: View 4 — Multi-Group Station Orchestration (Master-Detail) */}
      {tab === 'groups' &&
        groupDraft &&
        (() => {
          const curObsInGroup = new Set(groupDraft.instances.map((i) => i.obsStreamId));
          const runtimeMap = new Map((currentGroupRuntime?.instances ?? []).map((i) => [i.id, i]));
          const q = deferredGroupStationSearch.trim().toLowerCase();
          const indexedInstances = groupDraft.instances
            .map((inst, idx) => ({ inst, idx, rt: inst.id ? runtimeMap.get(inst.id) : undefined }))
            .filter(({ inst, rt }) => {
              if (groupStationFilter === 'enabled' && !inst.enabled) return false;
              if (groupStationFilter === 'disabled' && inst.enabled) return false;
              if (groupStationFilter === 'override' && !hasInstanceOverride(inst)) return false;
              if (groupStationFilter === 'error' && rt?.state !== 'error') return false;
              if (groupStationFilter === 'missing_geo' && inst.latitude != null && inst.longitude != null) return false;
              if (!q) return true;
              return (
                inst.station.toLowerCase().includes(q) ||
                inst.label.toLowerCase().includes(q) ||
                (inst.country ?? '').toLowerCase().includes(q) ||
                (inst.continent ?? '').toLowerCase().includes(q) ||
                formatCountryLabel(inst.country).toLowerCase().includes(q)
              );
            });
          const otherGroups = (hub?.groups ?? []).filter((g) => g.id !== editingGroupId);
          const checkedInstSet = new Set(checkedInstIndices);
          const allFilteredChecked =
            indexedInstances.length > 0 && indexedInstances.every((r) => checkedInstSet.has(r.idx));

          const runTransfer = async (copyOnly: boolean) => {
            if (!transferTargetGroupId || !checkedInstIndices.length) return;
            const ids = checkedInstIndices
              .map((idx) => groupDraft.instances[idx]?.id)
              .filter((id): id is string => Boolean(id));
            if (ids.length === 0) {
              message.info('请先点击「保存分组编排」生成实例后再跨组移动或复制');
              return;
            }
            if (groupDraftDirty) {
              message.warning('当前分组有未保存修改，请先保存后再执行跨组移动或复制');
              return;
            }
            setBusyAction(true);
            try {
              const res = await engine.transferHubInstances(editingGroupId, transferTargetGroupId, ids, copyOnly);
              setCheckedInstIndices([]);
              message.success(
                `${copyOnly ? '已复制' : '已移动'} ${res.transferredCount} 路实例${res.skippedDuplicates > 0 ? `（跳过 ${res.skippedDuplicates} 路重复站）` : ''}`,
              );
            } catch (err) {
              message.error(String(err));
            } finally {
              setBusyAction(false);
            }
          };

          return (
            <div className="hub-overlay-stage centered">
              <div className="hub-overlay-panel wide-orchestrator">
                <div className="hub-master-detail">
                  {/* Left Master Rail: All Groups */}
                  <aside className="hub-group-rail" aria-label="测站分组列表">
                    <div className="hub-group-rail-head">
                      <strong style={{ fontSize: 14 }}>测站分组 ({hub?.groups.length ?? 0})</strong>
                      {(hub?.groups.length ?? 0) < capacity.hubGroups && (
                        <Button
                          size="small"
                          type="primary"
                          ghost
                          icon={<PlusOutlined />}
                          onClick={() => {
                            const idx = (hub?.groups.length ?? 0) + 1;
                            const color = groupPalette[(idx - 1) % groupPalette.length];
                            const next: HubGroupInput = {
                              name: `第 ${idx} 组 · 实时监测组`,
                              color,
                              defaultProfile: {
                                mode: 'PPP',
                                arMode: '2',
                                motion: 'static',
                                obsQuality: 'DEFAULT',
                                dynamics: 'STATIC',
                                domain: 'DEFAULT',
                                environment: 'DEFAULT',
                                systems: 'G,E,C,J',
                                elevMaskDeg: 10,
                                sampleIntervalSec: 1,
                                ssrCodeOsb: false,
                              },
                              storageLevel: 1,
                              retentionDays: hub?.retentionDays ?? 3,
                              workerThreads: 6,
                              instances: [],
                            };
                            void engine.upsertHubGroup(next).then((newId) => {
                              const id = newId || editingGroupId;
                              setEditingGroupId(id);
                              setGroupDraft({ ...next, id });
                              setCheckedInstIndices([]);
                            });
                          }}
                        >
                          新建分组
                        </Button>
                      )}
                    </div>

                    <div className="hub-group-rail-list">
                      {(hub?.groups ?? []).map((g) => {
                        const isActive = g.id === editingGroupId;
                        const isRun = g.state === 'running';
                        const isStarting = g.state === 'starting';
                        const solvedCnt = g.instances.filter((i) => i.state === 'running').length;
                        const fixCnt = g.instances.filter(
                          (i) => i.state === 'running' && (i.solution === 'FIX' || i.solution === 'HOLD'),
                        ).length;
                        const errCnt = g.instances.filter((i) => i.state === 'error').length;
                        const prodStm = hub?.streams.find(
                          (s) =>
                            s.id ===
                            (g.defaultProfile.mode === 'RTK' ? g.defaultBaseObsStreamId : g.defaultProductStreamId),
                        );
                        return (
                          <div
                            key={g.id}
                            className={`hub-group-rail-item ${isActive ? 'active' : ''}`}
                            onClick={() => switchEditingGroup(g.id)}
                          >
                            <div className="hub-group-rail-item-top">
                              <span className="hub-group-rail-item-title">
                                <span className="hub-group-dot" style={{ background: g.color }} />
                                <Tooltip title={g.name}>
                                  <strong>{g.name}</strong>
                                </Tooltip>
                              </span>
                              <Space size={2} onClick={(e) => e.stopPropagation()}>
                                {(hub?.groups.length ?? 0) < capacity.hubGroups && (
                                  <Tooltip title="复制此分组（含全部测站与参数）用于算法/产品对比">
                                    <Button
                                      size="small"
                                      type="text"
                                      icon={<CopyOutlined />}
                                      onClick={() => {
                                        const nextColor = groupPalette[(hub?.groups.length ?? 0) % groupPalette.length];
                                        void engine
                                          .duplicateHubGroup(g.id, `${g.name} · 对比`, nextColor)
                                          .then((newId) => {
                                            if (newId) switchEditingGroup(newId);
                                            message.success(`已复制分组「${g.name}」`);
                                          })
                                          .catch((err) => message.error(String(err)));
                                      }}
                                    />
                                  </Tooltip>
                                )}
                                {isRun ? (
                                  <Tooltip title="停止本组">
                                    <Button
                                      size="small"
                                      type="text"
                                      danger
                                      icon={<PauseCircleOutlined />}
                                      onClick={() =>
                                        void engine.stopHubGroup(g.id).catch((err) => message.error(String(err)))
                                      }
                                    />
                                  </Tooltip>
                                ) : (
                                  <Tooltip title={!g.instances.some((i) => i.enabled) ? '组内无已启用站' : '启动本组'}>
                                    <Button
                                      size="small"
                                      type="text"
                                      disabled={!g.instances.some((i) => i.enabled)}
                                      icon={<PlayCircleOutlined />}
                                      onClick={() =>
                                        void handleStartGroupWithCheck(g.id, g.name).catch((err) =>
                                          message.error(String(err)),
                                        )
                                      }
                                    />
                                  </Tooltip>
                                )}
                              </Space>
                            </div>
                            <div className="hub-group-rail-item-meta">
                              <span>
                                {g.instances.length} 站 · {g.defaultProfile.mode}
                                {prodStm ? ` · ${prodStm.mountpoint}` : ''}
                              </span>
                              <span
                                style={{
                                  color: isRun
                                    ? errCnt > 0 && solvedCnt === 0
                                      ? 'var(--accent-red)'
                                      : 'var(--accent-green)'
                                    : isStarting
                                      ? 'var(--accent-blue)'
                                      : g.state === 'failed'
                                        ? 'var(--accent-red)'
                                        : 'var(--muted)',
                                }}
                              >
                                {isRun
                                  ? `产解 ${solvedCnt}/${g.instances.length}${fixCnt > 0 ? ` · 固 ${fixCnt}` : ''}${errCnt > 0 ? ` · 异 ${errCnt}` : ''}`
                                  : isStarting
                                    ? '启动中…'
                                    : g.state === 'failed'
                                      ? '异常'
                                      : '待机'}
                              </span>
                            </div>
                            {g.error && (
                              <div
                                style={{
                                  marginTop: 4,
                                  fontSize: 11.5,
                                  color: 'var(--accent-red)',
                                  overflowWrap: 'anywhere',
                                }}
                              >
                                {g.error}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    <div className="hub-group-rail-foot">
                      <Popconfirm
                        title="确认开启全部测站组？"
                        description="将启动所有已启用测站的解算；若存在停用流将先提示确认。"
                        okText="全部开启"
                        cancelText="取消"
                        disabled={allInstances.length === 0}
                        onConfirm={() =>
                          void handleStartAllGroupsWithCheck().catch((err) => message.error(String(err)))
                        }
                      >
                        <Button
                          size="small"
                          type="primary"
                          ghost
                          style={{ flex: 1 }}
                          icon={<PlayCircleOutlined />}
                          loading={startingAll || bulkActive}
                          disabled={allInstances.length === 0}
                        >
                          {startingAll || bulkActive ? '拉起中…' : '全部开启'}
                        </Button>
                      </Popconfirm>
                      <Button
                        size="small"
                        danger
                        style={{ flex: 1 }}
                        icon={<PauseCircleOutlined />}
                        loading={stoppingAll}
                        disabled={(totals?.runningInstances ?? 0) === 0 || stoppingAll}
                        onClick={() => setStopAllModalOpen(true)}
                      >
                        {stoppingAll ? '关闭中…' : '全部关闭'}
                      </Button>
                    </div>
                  </aside>

                  {/* Right Detail Editor: Current Group */}
                  <div className="hub-group-editor">
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 10,
                        flexWrap: 'wrap',
                        paddingBottom: 10,
                        borderBottom: '1px solid var(--line)',
                      }}
                    >
                      <Space size={10} wrap>
                        <strong style={{ fontSize: 16 }}>{groupDraft.name || '未命名分组'}</strong>
                        <div className="hub-color-dots" title="切换分组标记色">
                          {groupPalette.map((col) => (
                            <button
                              key={col}
                              type="button"
                              aria-label={`选择颜色 ${col}`}
                              className={`hub-color-dot ${groupDraft.color === col ? 'active' : ''}`}
                              style={{ background: col }}
                              onClick={() => setGroupDraft({ ...groupDraft, color: col })}
                            />
                          ))}
                        </div>
                        {groupDraftDirty && <Tag color="warning">有未保存修改</Tag>}
                      </Space>

                      <Space size={8} wrap>
                        <Button type="primary" loading={busyAction} onClick={() => void saveCurrentGroupDraft()}>
                          {currentGroupRuntime?.state === 'running' ? '保存并热重载' : '保存分组编排'}
                        </Button>
                        {currentGroupRuntime?.state === 'running' ? (
                          <Button
                            danger
                            icon={<PauseCircleOutlined />}
                            onClick={() =>
                              void engine.stopHubGroup(editingGroupId).catch((err) => message.error(String(err)))
                            }
                          >
                            停止本组集群
                          </Button>
                        ) : (
                          <Button
                            icon={<PlayCircleOutlined />}
                            loading={busyAction}
                            onClick={async () => {
                              setBusyAction(true);
                              try {
                                const savedId = (await engine.upsertHubGroup(groupDraft)) || editingGroupId;
                                setEditingGroupId(savedId);
                                const started = await handleStartGroupWithCheck(savedId, groupDraft.name);
                                const latest = await engine.refreshHub();
                                const fresh = latest?.groups.find((g) => g.id === savedId);
                                if (fresh) setGroupDraft(groupToDraft(fresh));
                                if (started) {
                                  message.success(`已启动「${groupDraft.name}」共享流解算集群`);
                                } else {
                                  message.info(`已保存「${groupDraft.name}」编排，未启动解算`);
                                }
                              } catch (err) {
                                message.error(String(err));
                              } finally {
                                setBusyAction(false);
                              }
                            }}
                          >
                            保存并启动本组
                          </Button>
                        )}
                        {(hub?.groups.length ?? 0) > 1 && (
                          <Popconfirm
                            title="确定删除该分组？"
                            onConfirm={() =>
                              void engine
                                .removeHubGroup(editingGroupId)
                                .then(() => {
                                  const fallback = hub?.groups.find((g) => g.id !== editingGroupId)?.id ?? 'group-1';
                                  setEditingGroupId(fallback);
                                  setGroupDraft(null);
                                })
                                .catch((err) => message.error(String(err)))
                            }
                          >
                            <Button danger icon={<DeleteOutlined />} />
                          </Popconfirm>
                        )}
                      </Space>
                    </div>

                    {currentGroupRuntime?.error && (
                      <Alert type="error" showIcon message="分组进程异常退出" description={currentGroupRuntime.error} />
                    )}

                    {/* Compact Group Default Header (Mode-Aware) */}
                    <div className="hub-inline-form">
                      <div className="hub-field">
                        <label>分组名称</label>
                        <Input
                          value={groupDraft.name}
                          onChange={(e) => setGroupDraft({ ...groupDraft, name: e.target.value })}
                        />
                      </div>
                      <div className="hub-field">
                        <label>默认解算模式</label>
                        <SolverModePicker
                          useHubNames
                          size="small"
                          value={normalizeHubMode(groupDraft.defaultProfile.mode)}
                          onChange={(nextMode) => {
                            const nextMeta = modeMetaByHub(nextMode);
                            const curAr =
                              groupDraft.defaultProfile.arMode ??
                              (groupDraft.defaultProfile.mode === 'PPP' ? '0' : '2');
                            setGroupDraft({
                              ...groupDraft,
                              defaultProfile: {
                                ...groupDraft.defaultProfile,
                                mode: nextMode as HubSolverMode,
                                arMode: !nextMeta.usesAr ? '0' : curAr === '0' ? '2' : curAr,
                              },
                            });
                          }}
                        />
                      </div>
                      <div className="hub-field">
                        <label>模糊度固定 (AR)</label>
                        {(() => {
                          const effMode = normalizeHubMode(groupDraft.defaultProfile.mode);
                          const meta = modeMetaByHub(effMode);
                          const effAr =
                            groupDraft.defaultProfile.arMode ??
                            (groupDraft.defaultProfile.mode === 'PPP' || !meta.usesAr ? '0' : '2');
                          return (
                            <ArModePicker
                              size="small"
                              value={effAr}
                              disabled={!meta.usesAr}
                              disabledReason={`${meta.label} 模式无需模糊度固定`}
                              onChange={(arMode) =>
                                setGroupDraft({
                                  ...groupDraft,
                                  defaultProfile: { ...groupDraft.defaultProfile, arMode },
                                })
                              }
                            />
                          );
                        })()}
                      </div>
                      {groupDraft.defaultProfile.mode === 'RTK' || groupDraft.defaultProfile.mode === 'RTD' ? (
                        <div className="hub-field">
                          <label>{groupDraft.defaultProfile.mode} 基准站流 (OBS)</label>
                          <Select
                            allowClear
                            showSearch
                            optionFilterProp="label"
                            style={{ width: '100%' }}
                            placeholder="各基线独立指定（或选组默认）"
                            value={groupDraft.defaultBaseObsStreamId ?? undefined}
                            onChange={(v) => setGroupDraft({ ...groupDraft, defaultBaseObsStreamId: v ?? null })}
                            options={(hub?.streams ?? [])
                              .filter((s) => isObsStreamCandidate(s))
                              .map((s) => ({ value: s.id, label: `${s.stationCode} (${s.mountpoint})` }))}
                          />
                        </div>
                      ) : groupDraft.defaultProfile.mode !== 'SPP' ? (
                        <div className="hub-field">
                          <label>共享 SSR 轨钟产品流</label>
                          <Select
                            allowClear
                            style={{ width: '100%' }}
                            placeholder="选择共享 SSR/HAS/B2b 产品流"
                            value={groupDraft.defaultProductStreamId ?? undefined}
                            onChange={(v) => setGroupDraft({ ...groupDraft, defaultProductStreamId: v ?? null })}
                            options={(hub?.streams ?? [])
                              .filter((s) => isProductStreamCandidate(s))
                              .map((s) => ({ value: s.id, label: formatProductStreamOptionLabel(s) }))}
                          />
                        </div>
                      ) : null}
                      {groupDraft.defaultProfile.mode === 'PPP-RTK' && (
                        <div className="hub-field">
                          <label>区域大气流 (PPP-RTK)</label>
                          <Select
                            allowClear
                            showSearch
                            optionFilterProp="label"
                            style={{ width: '100%' }}
                            placeholder="选择区域 ATMO 大气流"
                            value={groupDraft.defaultAtmoStreamId ?? undefined}
                            onChange={(v) => setGroupDraft({ ...groupDraft, defaultAtmoStreamId: v ?? null })}
                            options={(hub?.streams ?? [])
                              .filter((s) => isAtmoStreamCandidate(s))
                              .map((s) => ({ value: s.id, label: formatProductStreamOptionLabel(s) }))}
                          />
                        </div>
                      )}
                      <div className="hub-field">
                        <label>三级存储策略</label>
                        <Select
                          style={{ width: '100%' }}
                          value={groupDraft.storageLevel}
                          onChange={(lvl: HubStorageLevel) => setGroupDraft({ ...groupDraft, storageLevel: lvl })}
                          options={[
                            { value: 0, label: '0级：仅内存与1h滚动窗' },
                            { value: 1, label: '1级：长期分日保存 SOL.log' },
                            { value: 2, label: '2级：分日 SOL.log + 原始 RTCM3' },
                          ]}
                        />
                      </div>
                    </div>

                    {/* Progressive Disclosure Summary Bar + Expandable Fine-Tune Group Defaults */}
                    <div className="hub-profile-summary-bar">
                      <div>
                        <strong>组默认配置：</strong>
                        {normalizeHubMode(groupDraft.defaultProfile.mode)} ·{' '}
                        {dynamicsShortLabel(groupDraft.defaultProfile.dynamics, groupDraft.defaultProfile.motion)} ·{' '}
                        {modeMetaByHub(groupDraft.defaultProfile.mode).usesAr
                          ? `AR ${arShortLabel(groupDraft.defaultProfile.arMode ?? (groupDraft.defaultProfile.mode === 'PPP' ? '0' : '2'))} · `
                          : ''}
                        {parseConstellations(groupDraft.defaultProfile.systems).join('/') || '多系统'} · 截止角{' '}
                        {groupDraft.defaultProfile.elevMaskDeg}° · 采样 {groupDraft.defaultProfile.sampleIntervalSec}s ·
                        保留 {groupDraft.retentionDays} 天 · {groupDraft.workerThreads} 线程
                      </div>
                      <Button
                        size="small"
                        icon={<SlidersOutlined />}
                        onClick={() => setShowAdvancedGroupProfile((v) => !v)}
                      >
                        {showAdvancedGroupProfile ? '收起精细参数 ▴' : '精细参数设置 ▾'}
                      </Button>
                    </div>

                    {showAdvancedGroupProfile && (
                      <div className="hub-inline-form">
                        <div className="hub-field" style={{ gridColumn: '1 / -1' }}>
                          <label>参与卫星系统</label>
                          <SatSysPicker
                            format="letters"
                            value={groupDraft.defaultProfile.systems}
                            onChange={(systems) =>
                              setGroupDraft({
                                ...groupDraft,
                                defaultProfile: { ...groupDraft.defaultProfile, systems },
                              })
                            }
                          />
                        </div>
                        <div className="hub-field" style={{ gridColumn: '1 / -1' }}>
                          <label>四维解算档位</label>
                          <SolverTierSliders
                            value={{
                              obsQuality: groupDraft.defaultProfile.obsQuality ?? 'DEFAULT',
                              dynamics:
                                groupDraft.defaultProfile.dynamics ||
                                (groupDraft.defaultProfile.motion === 'static' ? 'STATIC' : 'DEFAULT'),
                              domain: groupDraft.defaultProfile.domain ?? 'DEFAULT',
                              environment: groupDraft.defaultProfile.environment ?? 'DEFAULT',
                            }}
                            onChange={(patch: Partial<SolverTiersValue>) => {
                              const nextProfile: HubSolverProfile = {
                                ...groupDraft.defaultProfile,
                                ...patch,
                                ...(patch.dynamics
                                  ? { motion: patch.dynamics === 'STATIC' ? 'static' : 'kinematic' }
                                  : {}),
                              };
                              setGroupDraft({ ...groupDraft, defaultProfile: nextProfile });
                            }}
                          />
                        </div>
                        <div className="hub-field">
                          <label>截止高度角 (°)</label>
                          <InputNumber
                            style={{ width: '100%' }}
                            min={0}
                            max={45}
                            step={1}
                            value={groupDraft.defaultProfile.elevMaskDeg}
                            onChange={(v) =>
                              setGroupDraft({
                                ...groupDraft,
                                defaultProfile: { ...groupDraft.defaultProfile, elevMaskDeg: Number(v) || 10 },
                              })
                            }
                          />
                        </div>
                        <div className="hub-field">
                          <label>采样间隔 (s)</label>
                          <InputNumber
                            style={{ width: '100%' }}
                            min={0.1}
                            max={30}
                            step={0.5}
                            value={groupDraft.defaultProfile.sampleIntervalSec}
                            onChange={(v) =>
                              setGroupDraft({
                                ...groupDraft,
                                defaultProfile: { ...groupDraft.defaultProfile, sampleIntervalSec: Number(v) || 1 },
                              })
                            }
                          />
                        </div>
                        <div className="hub-field">
                          <label>减性码偏差约定 (GNSS_bSSRCodeOSB)</label>
                          <Switch
                            checked={groupDraft.defaultProfile.ssrCodeOsb}
                            onChange={(ssrCodeOsb) =>
                              setGroupDraft({
                                ...groupDraft,
                                defaultProfile: { ...groupDraft.defaultProfile, ssrCodeOsb },
                              })
                            }
                          />
                        </div>
                        <div className="hub-field">
                          <label>独立 OSB 偏差流 (可选)</label>
                          <Select
                            allowClear
                            showSearch
                            optionFilterProp="label"
                            style={{ width: '100%' }}
                            placeholder="可选独立 BIAS/OSB 流"
                            value={groupDraft.defaultBiasStreamId ?? undefined}
                            onChange={(v) => setGroupDraft({ ...groupDraft, defaultBiasStreamId: v ?? null })}
                            options={(hub?.streams ?? [])
                              .filter((s) => isBiasStreamCandidate(s))
                              .map((s) => ({ value: s.id, label: formatProductStreamOptionLabel(s) }))}
                          />
                        </div>
                        <div className="hub-field">
                          <label>区域大气流 (PPP-RTK 可选)</label>
                          <Select
                            allowClear
                            showSearch
                            optionFilterProp="label"
                            style={{ width: '100%' }}
                            placeholder="可选 ATMO 大气流"
                            value={groupDraft.defaultAtmoStreamId ?? undefined}
                            onChange={(v) => setGroupDraft({ ...groupDraft, defaultAtmoStreamId: v ?? null })}
                            options={(hub?.streams ?? [])
                              .filter((s) => isAtmoStreamCandidate(s))
                              .map((s) => ({ value: s.id, label: formatProductStreamOptionLabel(s) }))}
                          />
                        </div>
                        <div className="hub-field">
                          <label>共享广播星历流 (可选)</label>
                          <Select
                            allowClear
                            showSearch
                            optionFilterProp="label"
                            style={{ width: '100%' }}
                            placeholder="可选独立 EPH 流"
                            value={groupDraft.defaultEphStreamId ?? undefined}
                            onChange={(v) => setGroupDraft({ ...groupDraft, defaultEphStreamId: v ?? null })}
                            options={(hub?.streams ?? [])
                              .filter((s) => isEphStreamCandidate(s))
                              .map((s) => ({ value: s.id, label: formatProductStreamOptionLabel(s) }))}
                          />
                        </div>
                        <div className="hub-field">
                          <label>RTD/RTK 基准站流 (可选)</label>
                          <Select
                            allowClear
                            showSearch
                            optionFilterProp="label"
                            style={{ width: '100%' }}
                            placeholder="RTD/RTK 模式基准站 OBS"
                            value={groupDraft.defaultBaseObsStreamId ?? undefined}
                            onChange={(v) => setGroupDraft({ ...groupDraft, defaultBaseObsStreamId: v ?? null })}
                            options={(hub?.streams ?? [])
                              .filter((s) => isObsStreamCandidate(s))
                              .map((s) => ({ value: s.id, label: `${s.stationCode} (${s.mountpoint})` }))}
                          />
                        </div>
                        <div className="hub-field">
                          <label>原始流保留天数</label>
                          <InputNumber
                            style={{ width: '100%' }}
                            min={1}
                            max={60}
                            value={groupDraft.retentionDays}
                            onChange={(v) => setGroupDraft({ ...groupDraft, retentionDays: Number(v) || 3 })}
                          />
                        </div>
                        <div className="hub-field">
                          <label>解算工作线程</label>
                          <InputNumber
                            style={{ width: '100%' }}
                            min={1}
                            max={16}
                            value={groupDraft.workerThreads}
                            onChange={(v) => setGroupDraft({ ...groupDraft, workerThreads: Number(v) || 6 })}
                          />
                        </div>
                        <div className="hub-field" style={{ gridColumn: '1 / -1' }}>
                          <label>默认 ANTEX 天线文件路径 (.atx，留空自动使用引擎内置天线改正表)</label>
                          <Input
                            allowClear
                            placeholder="可选，如 D:/igs20.atx"
                            value={groupDraft.defaultProfile.atxFilePath ?? ''}
                            onChange={(e) =>
                              setGroupDraft({
                                ...groupDraft,
                                defaultProfile: {
                                  ...groupDraft.defaultProfile,
                                  atxFilePath: e.target.value || null,
                                },
                              })
                            }
                          />
                        </div>
                      </div>
                    )}

                    {/* Batch OBS Picker with Collapsible Header (avoids mounting 260+ chips at 1 Hz) */}
                    <div className="hub-pool-card">
                      <div className="hub-pool-card-head">
                        <Space size={8} wrap>
                          <Button
                            size="small"
                            type="text"
                            icon={showObsPicker ? <CaretDownOutlined /> : <CaretRightOutlined />}
                            onClick={() => setShowObsPicker((v) => !v)}
                            style={{ paddingInline: 4, fontWeight: 600 }}
                          >
                            从流池挑选测站加入本组（{obsStreamsSorted.length} 路可选 · 本组已编排{' '}
                            {groupDraft.instances.length} 路）
                          </Button>
                        </Space>
                        {showObsPicker ? (
                          <Space size={6} wrap>
                            <Select
                              size="small"
                              style={{ width: 155 }}
                              value={obsPickerHost}
                              onChange={(v) => {
                                setObsPickerHost(v);
                                setObsPickerContinent('ALL');
                                setObsPickerCountry('ALL');
                                setObsPickerLimit(60);
                              }}
                              options={[
                                { value: 'ALL', label: `全部网址 (${obsHostOptions.length})` },
                                ...obsHostOptions,
                              ]}
                            />
                            <Select
                              size="small"
                              style={{ width: 115 }}
                              value={obsPickerContinent}
                              onChange={(v) => {
                                setObsPickerContinent(v);
                                setObsPickerCountry('ALL');
                                setObsPickerLimit(60);
                              }}
                              options={[{ value: 'ALL', label: '全部大洲' }, ...obsPickerContinentOptions]}
                            />
                            <Select
                              size="small"
                              showSearch
                              optionFilterProp="label"
                              style={{ width: 135 }}
                              value={obsPickerCountry}
                              onChange={(v) => {
                                setObsPickerCountry(v);
                                setObsPickerLimit(60);
                              }}
                              options={[{ value: 'ALL', label: '全部国家' }, ...obsPickerCountryOptions]}
                            />
                            <Select
                              size="small"
                              value={stationSortBy}
                              onChange={setStationSortBy}
                              options={[
                                { value: 'continent', label: '按大洲排列' },
                                { value: 'alpha', label: '按首字母 A-Z' },
                              ]}
                            />
                            <Input
                              size="small"
                              allowClear
                              style={{ width: 130 }}
                              placeholder="筛选站名..."
                              value={obsPickerSearch}
                              onChange={(e) => {
                                setObsPickerSearch(e.target.value);
                                setObsPickerLimit(60);
                              }}
                            />
                            <Button
                              size="small"
                              disabled={!obsStreamsSorted.length}
                              onClick={() => {
                                if (allObsPickerSelected) {
                                  const drop = new Set(obsStreamsSorted.map((s) => s.id));
                                  setCheckedObsIds((prev) => prev.filter((id) => !drop.has(id)));
                                } else {
                                  const merged = new Set([...checkedObsIds, ...obsStreamsSorted.map((s) => s.id)]);
                                  setCheckedObsIds([...merged]);
                                }
                              }}
                            >
                              {allObsPickerSelected ? '取消全选' : `全选 (${obsStreamsSorted.length})`}
                            </Button>
                            <Button
                              size="small"
                              type="primary"
                              disabled={!checkedObsIds.length}
                              onClick={handleAddCheckedObsToGroup}
                            >
                              批量入组 ({checkedObsIds.length})
                            </Button>
                          </Space>
                        ) : (
                          <Button size="small" icon={<PlusOutlined />} onClick={() => setShowObsPicker(true)}>
                            展开选站入组
                          </Button>
                        )}
                      </div>
                      {showObsPicker && (
                        <div
                          style={{
                            maxHeight: 138,
                            overflowY: 'auto',
                            display: 'flex',
                            flexWrap: 'wrap',
                            gap: 6,
                            marginTop: 8,
                          }}
                        >
                          {obsStreamsSorted.length === 0 ? (
                            <span style={{ fontSize: 13, color: 'var(--muted)' }}>
                              流池中尚无匹配的 OBS 测站流，请先在「数据流接入池」或通过「导入旧版 .opt」接入测站流。
                            </span>
                          ) : (
                            <>
                              {obsStreamsSorted.slice(0, obsPickerLimit).map((stm) => {
                                const checked = checkedObsIds.includes(stm.id);
                                const inCurrent = curObsInGroup.has(stm.id);
                                const otherMembership = (streamMemberships.get(stm.id) ?? []).filter(
                                  (m) => m.groupId !== editingGroupId,
                                );
                                const tip = [
                                  `${stm.casterHost}:${stm.casterPort}/${stm.mountpoint}`,
                                  inCurrent ? '已在本组' : '',
                                  otherMembership.length
                                    ? `已在：${otherMembership.map((m) => m.groupName).join('、')}`
                                    : '',
                                ]
                                  .filter(Boolean)
                                  .join(' · ');
                                return (
                                  <Tag
                                    key={stm.id}
                                    color={checked ? 'blue' : inCurrent ? 'success' : undefined}
                                    title={tip}
                                    style={{
                                      cursor: 'pointer',
                                      userSelect: 'none',
                                      fontSize: 12.5,
                                      padding: '2px 8px',
                                      opacity: inCurrent && !checked ? 0.78 : 1,
                                    }}
                                    onClick={() =>
                                      setCheckedObsIds((prev) =>
                                        checked ? prev.filter((x) => x !== stm.id) : [...prev, stm.id],
                                      )
                                    }
                                  >
                                    {checked ? '✓ ' : inCurrent ? '● ' : '+ '}
                                    {stm.stationCode}
                                    {stm.continent ? ` · ${stm.continent}` : ''}
                                    {otherMembership.length ? ` [${otherMembership.length}组]` : ''}
                                  </Tag>
                                );
                              })}
                              {obsStreamsSorted.length > obsPickerLimit && (
                                <Button size="small" type="dashed" onClick={() => setObsPickerLimit((n) => n + 100)}>
                                  展开更多（剩余 {obsStreamsSorted.length - obsPickerLimit} 路）
                                </Button>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Group Station Search, Filter & Batch Operations */}
                    <div className="hub-filter-bar">
                      <Space size={8} wrap>
                        <Input
                          size="small"
                          allowClear
                          style={{ width: 200 }}
                          placeholder="搜站名 / 标签 / 国家 / 大洲..."
                          value={groupStationSearch}
                          onChange={(e) => setGroupStationSearch(e.target.value)}
                        />
                        <Select
                          size="small"
                          style={{ width: 130 }}
                          value={groupStationFilter}
                          onChange={setGroupStationFilter}
                          options={[
                            { value: 'ALL', label: `全部站 (${groupDraft.instances.length})` },
                            { value: 'enabled', label: '已启用' },
                            { value: 'disabled', label: '已停用' },
                            { value: 'override', label: '自定义覆盖' },
                            { value: 'error', label: '运行异常' },
                            { value: 'missing_geo', label: '缺少坐标' },
                          ]}
                        />
                        <Button
                          size="small"
                          disabled={!indexedInstances.length}
                          onClick={() => {
                            if (allFilteredChecked) {
                              const drop = new Set(indexedInstances.map((r) => r.idx));
                              setCheckedInstIndices((prev) => prev.filter((idx) => !drop.has(idx)));
                            } else {
                              const merged = new Set([...checkedInstIndices, ...indexedInstances.map((r) => r.idx)]);
                              setCheckedInstIndices([...merged]);
                            }
                          }}
                        >
                          {allFilteredChecked ? '取消全选' : `全选当前 (${indexedInstances.length})`}
                        </Button>
                        {(() => {
                          const streamOverrideCount = groupDraft.instances.filter((i) =>
                            Boolean(i.productStreamId || i.biasStreamId || i.atmoStreamId || i.baseObsStreamId),
                          ).length;
                          if (!streamOverrideCount) return null;
                          return (
                            <Button
                              size="small"
                              onClick={() => {
                                setGroupDraft({
                                  ...groupDraft,
                                  instances: groupDraft.instances.map((i) => ({
                                    ...i,
                                    productStreamId: null,
                                    biasStreamId: null,
                                    atmoStreamId: null,
                                    baseObsStreamId: null,
                                  })),
                                });
                                message.success('已清除全部单站流覆盖，将全部跟随组默认流（保存后生效）');
                              }}
                            >
                              全部跟随组默认流 ({streamOverrideCount})
                            </Button>
                          );
                        })()}
                      </Space>
                      <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                        当前展示 {indexedInstances.length} / {groupDraft.instances.length} 路
                      </span>
                    </div>

                    {checkedInstIndices.length > 0 && (
                      <div className="hub-batch-bar">
                        <Space size={6} wrap>
                          <strong style={{ fontSize: 12.5 }}>已选 {checkedInstIndices.length} 路</strong>
                          {checkedInstIndices.length >= 2 && (
                            <Button
                              size="small"
                              type="primary"
                              ghost
                              icon={<SwapOutlined />}
                              onClick={() => void handleCompareCheckedInGroup()}
                            >
                              一键实时对比 ({Math.min(checkedInstIndices.length, capacity.comparisonResults)})
                            </Button>
                          )}
                          {editingGroupId && (
                            <BatchHistoryCompareButton
                              size="small"
                              items={checkedInstIndices
                                .map((idx) => groupDraft.instances[idx])
                                .filter((i): i is HubInstanceInput & { id: string } => Boolean(i?.id))
                                .map((i) => ({
                                  groupId: editingGroupId,
                                  instanceId: i.id,
                                  label: i.label || i.station,
                                }))}
                              onResults={onResults}
                            />
                          )}
                          <Button
                            size="small"
                            onClick={() => {
                              const set = new Set(checkedInstIndices);
                              setGroupDraft({
                                ...groupDraft,
                                instances: groupDraft.instances.map((i, idx) =>
                                  set.has(idx) ? { ...i, enabled: true } : i,
                                ),
                              });
                            }}
                          >
                            批量启用
                          </Button>
                          <Button
                            size="small"
                            onClick={() => {
                              const set = new Set(checkedInstIndices);
                              setGroupDraft({
                                ...groupDraft,
                                instances: groupDraft.instances.map((i, idx) =>
                                  set.has(idx) ? { ...i, enabled: false } : i,
                                ),
                              });
                            }}
                          >
                            批量停用
                          </Button>
                          <Button
                            size="small"
                            onClick={() => {
                              const set = new Set(checkedInstIndices);
                              setGroupDraft({
                                ...groupDraft,
                                instances: groupDraft.instances.map((i, idx) =>
                                  set.has(idx)
                                    ? {
                                        ...i,
                                        profileOverride: null,
                                        productStreamId: null,
                                        biasStreamId: null,
                                        atmoStreamId: null,
                                        baseObsStreamId: null,
                                        storageLevelOverride: null,
                                      }
                                    : i,
                                ),
                              });
                              message.success('所选测站已恢复继承组默认（保存后生效）');
                            }}
                          >
                            恢复组默认
                          </Button>
                          <Button
                            size="small"
                            danger
                            onClick={() => {
                              const set = new Set(checkedInstIndices);
                              setGroupDraft({
                                ...groupDraft,
                                instances: groupDraft.instances.filter((_, idx) => !set.has(idx)),
                              });
                              setCheckedInstIndices([]);
                              setEditingInstanceIdx(null);
                            }}
                          >
                            批量移除
                          </Button>
                        </Space>

                        {otherGroups.length > 0 && (
                          <Space size={6} wrap>
                            <Select
                              size="small"
                              style={{ width: 175 }}
                              placeholder="选择目标分组..."
                              value={transferTargetGroupId}
                              onChange={setTransferTargetGroupId}
                              options={otherGroups.map((g) => ({ value: g.id, label: g.name }))}
                            />
                            <Button
                              size="small"
                              disabled={!transferTargetGroupId}
                              loading={busyAction}
                              onClick={() => void runTransfer(false)}
                            >
                              移至分组
                            </Button>
                            <Button
                              size="small"
                              disabled={!transferTargetGroupId}
                              loading={busyAction}
                              onClick={() => void runTransfer(true)}
                            >
                              复制到分组
                            </Button>
                          </Space>
                        )}
                      </div>
                    )}

                    <Table
                      size="small"
                      rowKey={(r) => String(r.idx)}
                      pagination={{
                        pageSize: 15,
                        showSizeChanger: true,
                        pageSizeOptions: [15, 30, 50, 100],
                        showTotal: (total) => `共 ${total} 站`,
                      }}
                      rowSelection={{
                        selectedRowKeys: checkedInstIndices.map(String),
                        onChange: (keys) => setCheckedInstIndices(keys.map(Number)),
                      }}
                      dataSource={indexedInstances}
                      columns={[
                        {
                          title: '测站名 / 区域',
                          key: 'station',
                          width: 205,
                          render: (_, { inst, rt }) => {
                            const pill = rt ? stationPillMeta(rt) : null;
                            return (
                              <div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                  <strong>{inst.station}</strong>
                                  {pill && <span className={`sol-pill sol-${pill.cls}`}>{pill.text}</span>}
                                </div>
                                <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                                  {[inst.continent, formatCountryLabel(inst.country)]
                                    .filter((v) => v && v !== '未标注')
                                    .join(' · ') || '自建站'}
                                  {rt && rt.epochs > 0 ? ` · ${rt.epochs} 历元` : ''}
                                </div>
                              </div>
                            );
                          },
                        },
                        {
                          title: '方案名称',
                          key: 'label',
                          render: (_, { inst }) => {
                            const eff = inst.profileOverride ?? groupDraft.defaultProfile;
                            const streams = hub?.streams ?? [];
                            const obsStm = streams.find((s) => s.id === inst.obsStreamId);
                            const baseId = inst.baseObsStreamId ?? groupDraft.defaultBaseObsStreamId;
                            const baseStm = eff.mode === 'RTK' && baseId ? streams.find((s) => s.id === baseId) : null;
                            return (
                              <div>
                                <div style={{ fontWeight: 500, color: 'var(--ink)' }}>{inst.label || inst.station}</div>
                                {eff.mode === 'RTK' && obsStm && baseStm && (
                                  <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                                    {obsStm.stationCode || obsStm.mountpoint} ↔{' '}
                                    {baseStm.stationCode || baseStm.mountpoint}
                                  </div>
                                )}
                              </div>
                            );
                          },
                        },
                        {
                          title: '算法与流配置',
                          key: 'cfg',
                          width: 235,
                          render: (_, { inst }) => {
                            const eff = inst.profileOverride ?? groupDraft.defaultProfile;
                            const streamOverrides = [
                              inst.productStreamId,
                              inst.biasStreamId,
                              inst.atmoStreamId,
                              inst.baseObsStreamId,
                            ].filter((id): id is string => Boolean(id));
                            const streams = hub?.streams ?? [];
                            return (
                              <Space size={4} wrap>
                                {hasInstanceOverride(inst) ? (
                                  <>
                                    <Tag color="blue" style={{ marginRight: 0 }}>
                                      自定义
                                    </Tag>
                                    <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                                      {normalizeHubMode(eff.mode)} · {dynamicsShortLabel(eff.dynamics, eff.motion)} ·{' '}
                                      {eff.elevMaskDeg}°
                                    </span>
                                  </>
                                ) : (
                                  <Tag style={{ marginRight: 0 }}>
                                    继承组默认 ({normalizeHubMode(groupDraft.defaultProfile.mode)})
                                  </Tag>
                                )}
                                {streamOverrides.map((sid) => {
                                  const stm = streams.find((s) => s.id === sid);
                                  return stm ? (
                                    <Tag key={sid} color="cyan" style={{ marginRight: 0 }}>
                                      {eff.mode === 'RTK' && sid === inst.baseObsStreamId ? '基站: ' : '覆盖流: '}
                                      {stm.mountpoint}
                                    </Tag>
                                  ) : (
                                    <Tag key={sid} color="error" style={{ marginRight: 0 }}>
                                      ⚠ 失效流 {sid}
                                    </Tag>
                                  );
                                })}
                              </Space>
                            );
                          },
                        },
                        {
                          title: '启停',
                          key: 'enabled',
                          width: 66,
                          render: (_, { inst, idx, rt }) => {
                            const liveEditable = Boolean(inst.id && rt && !groupDraftDirty);
                            const checked = liveEditable
                              ? Boolean(currentGroupRuntime?.state === 'running' && rt?.enabled)
                              : Boolean(currentGroupRuntime?.state === 'running' && inst.enabled);
                            return (
                              <Tooltip
                                title={
                                  liveEditable
                                    ? '即时开启/关闭此测站解算（流池连接保持不变）'
                                    : '点击上方「保存并启动本组」后开启'
                                }
                              >
                                <Switch
                                  size="small"
                                  checked={checked}
                                  onChange={(nextChecked) => {
                                    if (liveEditable && inst.id) {
                                      void handleToggleInstanceWithCheck(
                                        editingGroupId,
                                        inst.id,
                                        nextChecked,
                                        inst.station,
                                      ).catch((err) => message.error(String(err)));
                                      return;
                                    }
                                    const next = [...groupDraft.instances];
                                    next[idx] = { ...inst, enabled: nextChecked };
                                    setGroupDraft({ ...groupDraft, instances: next });
                                  }}
                                />
                              </Tooltip>
                            );
                          },
                        },
                        {
                          title: '操作',
                          key: 'ops',
                          width: 248,
                          render: (_, { inst, idx, rt }) => (
                            <Space size={8}>
                              <Tooltip
                                title={
                                  rt && rt.state !== 'idle'
                                    ? '进入实时监控查看该测站曲线与诊断'
                                    : '开启该测站解算并进入实时监控'
                                }
                              >
                                <Button
                                  size="small"
                                  type="link"
                                  icon={<EyeOutlined />}
                                  style={{ padding: 0 }}
                                  onClick={() => void handleMonitorFromOrchestrator(rt, inst)}
                                >
                                  监控
                                </Button>
                              </Tooltip>
                              <Button
                                size="small"
                                type="link"
                                icon={<SlidersOutlined />}
                                style={{ padding: 0 }}
                                onClick={() => setEditingInstanceIdx(idx)}
                              >
                                配置
                              </Button>
                              <Tooltip
                                title={
                                  inst.id && editingGroupId
                                    ? '打开该测站解算输出文件夹（直接定位最新 SOL.log）'
                                    : '保存并启动解算后可查看解算文件'
                                }
                              >
                                <Button
                                  size="small"
                                  type="link"
                                  icon={<FolderOpenOutlined />}
                                  style={{ padding: 0 }}
                                  disabled={!inst.id || !editingGroupId}
                                  onClick={() => {
                                    if (inst.id && editingGroupId) {
                                      void handleOpenInstanceFolder(editingGroupId, inst.id);
                                    }
                                  }}
                                >
                                  文件
                                </Button>
                              </Tooltip>
                              <Tooltip title="复用同一路观测流复制为新方案，可配置不同算法或不同产品流对比">
                                <Button
                                  size="small"
                                  type="link"
                                  icon={<CopyOutlined />}
                                  style={{ padding: 0 }}
                                  onClick={() => handleCloneSameStationCompare(inst, idx)}
                                >
                                  复制对比
                                </Button>
                              </Tooltip>
                              <Button
                                size="small"
                                type="text"
                                danger
                                icon={<DeleteOutlined />}
                                onClick={() => {
                                  const next = groupDraft.instances.filter((_, j) => j !== idx);
                                  setGroupDraft({ ...groupDraft, instances: next });
                                  setCheckedInstIndices((prev) =>
                                    prev.filter((i) => i !== idx).map((i) => (i > idx ? i - 1 : i)),
                                  );
                                  if (editingInstanceIdx === idx) setEditingInstanceIdx(null);
                                }}
                              />
                            </Space>
                          ),
                        },
                      ]}
                    />
                  </div>
                </div>
              </div>
            </div>
          );
        })()}

      <Drawer
        title={mountDetails ? `${mountDetails.mountpoint} 电文详情` : '电文详情'}
        open={mountDetails !== null}
        onClose={() => setMountDetails(null)}
      >
        {mountDetails && (
          <>
            <p>{mountDetails.format}</p>
            <p style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{mountDetails.details}</p>
          </>
        )}
      </Drawer>

      {/* Single-Station Fine-Tune Drawer */}
      <StationConfigDrawer
        open={editingInstanceIdx != null}
        hub={hub}
        group={groupDraft}
        instanceIndex={editingInstanceIdx}
        groupRunning={currentGroupRuntime?.state === 'running'}
        busy={busyAction}
        onUpdateInstance={(idx, patch) => {
          if (!groupDraft) return;
          const next = [...groupDraft.instances];
          if (!next[idx]) return;
          next[idx] = { ...next[idx], ...patch };
          setGroupDraft({ ...groupDraft, instances: next });
        }}
        onResetToGroupDefault={(idx) => {
          if (!groupDraft) return;
          const next = [...groupDraft.instances];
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
          setGroupDraft({ ...groupDraft, instances: next });
        }}
        onCloneCompare={handleCloneSameStationCompare}
        onSave={async (patchedGroup) => {
          await saveCurrentGroupDraft(patchedGroup);
          setEditingInstanceIdx(null);
        }}
        onClose={() => setEditingInstanceIdx(null)}
      />

      <StreamEditDrawer stream={editingStream} accounts={hub?.accounts ?? []} onClose={() => setEditingStream(null)} />
      <StorageArchiveDrawer
        open={archiveOpen}
        initialTab={archiveTab}
        initialStationFilter={archiveStation}
        onClose={() => setArchiveOpen(false)}
        onResults={onResults}
      />
      <Modal
        open={stopAllModalOpen}
        title="关闭全部测站解算"
        onCancel={() => {
          if (!stoppingAll) setStopAllModalOpen(false);
        }}
        maskClosable={!stoppingAll}
        closable={!stoppingAll}
        footer={
          <Space wrap style={{ justifyContent: 'flex-end', width: '100%' }}>
            <Button disabled={stoppingAll} onClick={() => setStopAllModalOpen(false)}>
              取消
            </Button>
            <Button loading={stoppingAll} onClick={() => void handleStopAllGroups(false)}>
              仅关闭测站（保留流）
            </Button>
            {activeHubStreamIds.length > 0 && (
              <Button type="primary" danger loading={stoppingAll} onClick={() => void handleStopAllGroups(true)}>
                关闭测站并停用全部流 ({activeHubStreamIds.length})
              </Button>
            )}
          </Space>
        }
      >
        <p style={{ marginTop: 4, marginBottom: 8 }}>
          当前有 <strong>{totals?.runningInstances ?? 0}</strong> 路测站正在解算，流池中有{' '}
          <strong>{activeHubStreamIds.length}</strong> 路活跃数据流。
        </p>
        <p style={{ margin: 0, color: 'var(--muted)', fontSize: 13 }}>
          「仅关闭测站」会保持底层数据流连接不断开，方便稍后秒级重启；若需同时释放全部 NTRIP
          连接与原始录制，请选择同步停用全部数据流。
        </p>
      </Modal>

      {stoppedStreamsModal}
    </div>
  );
});
