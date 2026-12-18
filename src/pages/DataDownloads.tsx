import capacity from '../../contracts/capacity.json';
import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Alert,
  App,
  Button,
  Checkbox,
  Collapse,
  Empty,
  Input,
  InputNumber,
  Progress,
  Segmented,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
} from 'antd';
import {
  CalendarOutlined,
  CheckOutlined,
  CloudDownloadOutlined,
  FileSearchOutlined,
  FolderOpenOutlined,
  GlobalOutlined,
  ReloadOutlined,
  ThunderboltOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import type { OptDocument } from '../../contracts';
import type {
  MirrorHealth,
  ProductJobKind,
  ProductRecord,
  ProductRequest,
  ProductTransfer,
  StationCatalog,
  StationInfo,
} from '../../contracts/products';
import { PathInput } from '../components/PathInput';
import { PageHeading, Panel } from '../components/common';
import { exportText, isDesktop, pickPath } from '../services/files';
import { readStored, writeStored } from '../services/storage';
import { useOptDrop } from '../services/opt-drop';
import { productBusy, productStatus } from '../services/product-status';

const PREVIEW_STATIONS: StationInfo[] = [
  {
    id: 'ABMF00GLP',
    code: 'ABMF',
    country: 'GLP',
    countryName: '瓜德罗普',
    continent: 'NA',
    continentName: '北美洲',
    lat: 16.2623,
    lon: -61.5275,
    height: -25.75,
    systems: ['G', 'R', 'E', 'C'],
    receiver: 'SEPT POLARX5',
  },
  {
    id: 'ALIC00AUS',
    code: 'ALIC',
    country: 'AUS',
    countryName: '澳大利亚',
    continent: 'OC',
    continentName: '大洋洲',
    lat: -23.6701,
    lon: 133.8855,
    height: 603.2,
    systems: ['G', 'R', 'E', 'C', 'J'],
    receiver: 'SEPT POLARX5',
  },
  {
    id: 'ARHT00ATA',
    code: 'ARHT',
    country: 'ATA',
    countryName: '南极洲',
    continent: 'AN',
    continentName: '南极洲',
    lat: -77.8294,
    lon: 166.6637,
    height: 135.33,
    systems: ['G', 'R', 'E', 'C', 'J'],
    receiver: 'JAVAD TRE_3 DELTA',
  },
  {
    id: 'BJFS00CHN',
    code: 'BJFS',
    country: 'CHN',
    countryName: '中国',
    continent: 'AS',
    continentName: '亚洲',
    lat: 39.6086,
    lon: 115.8925,
    height: 87.46,
    systems: ['G', 'R', 'E', 'C'],
    receiver: 'TRIMBLE ALLOY',
  },
  {
    id: 'GOLD00USA',
    code: 'GOLD',
    country: 'USA',
    countryName: '美国',
    continent: 'NA',
    continentName: '北美洲',
    lat: 35.4252,
    lon: -116.8892,
    height: 986.65,
    systems: ['G', 'R', 'E', 'C'],
    receiver: 'SEPT POLARX5TR',
  },
  {
    id: 'JFNG00CHN',
    code: 'JFNG',
    country: 'CHN',
    countryName: '中国',
    continent: 'AS',
    continentName: '亚洲',
    lat: 30.5156,
    lon: 114.491,
    height: 71.32,
    systems: ['G', 'R', 'E', 'C', 'J'],
    receiver: 'TRIMBLE ALLOY',
  },
  {
    id: 'KOUR00GUF',
    code: 'KOUR',
    country: 'GUF',
    countryName: '法属圭亚那',
    continent: 'SA',
    continentName: '南美洲',
    lat: 5.2522,
    lon: -52.806,
    height: -25.7,
    systems: ['G', 'R', 'E', 'C'],
    receiver: 'SEPT POLARX5',
  },
  {
    id: 'MOBS00AUS',
    code: 'MOBS',
    country: 'AUS',
    countryName: '澳大利亚',
    continent: 'OC',
    continentName: '大洋洲',
    lat: -37.8294,
    lon: 144.9753,
    height: 40.58,
    systems: ['G', 'R', 'E', 'C', 'J'],
    receiver: 'SEPT POLARX5',
  },
  {
    id: 'NKLG00GAB',
    code: 'NKLG',
    country: 'GAB',
    countryName: '加蓬',
    continent: 'AF',
    continentName: '非洲',
    lat: 0.3539,
    lon: 9.6721,
    height: 31.5,
    systems: ['G', 'R', 'E', 'C'],
    receiver: 'SEPT POLARX5',
  },
  {
    id: 'POTS00DEU',
    code: 'POTS',
    country: 'DEU',
    countryName: '德国',
    continent: 'EU',
    continentName: '欧洲',
    lat: 52.3793,
    lon: 13.0661,
    height: 144.4,
    systems: ['G', 'R', 'E', 'C'],
    receiver: 'JAVAD TRE_3',
  },
  {
    id: 'TLSE00FRA',
    code: 'TLSE',
    country: 'FRA',
    countryName: '法国',
    continent: 'EU',
    continentName: '欧洲',
    lat: 43.5607,
    lon: 1.4809,
    height: 207.19,
    systems: ['G', 'R', 'E', 'C'],
    receiver: 'SEPT POLARX5TR',
  },
  {
    id: 'URUM00CHN',
    code: 'URUM',
    country: 'CHN',
    countryName: '中国',
    continent: 'AS',
    continentName: '亚洲',
    lat: 43.8079,
    lon: 87.6007,
    height: 858.86,
    systems: ['G', 'R', 'E', 'C'],
    receiver: 'JAVAD TRE_3',
  },
  {
    id: 'WTZR00DEU',
    code: 'WTZR',
    country: 'DEU',
    countryName: '德国',
    continent: 'EU',
    continentName: '欧洲',
    lat: 49.1442,
    lon: 12.8789,
    height: 666.03,
    systems: ['G', 'R', 'E', 'C', 'J'],
    receiver: 'LEICA GR50',
  },
  {
    id: 'WUH200CHN',
    code: 'WUH2',
    country: 'CHN',
    countryName: '中国',
    continent: 'AS',
    continentName: '亚洲',
    lat: 30.5317,
    lon: 114.3573,
    height: 25.84,
    systems: ['G', 'R', 'E', 'C', 'J'],
    receiver: 'JAVAD TRE_3',
  },
];

const CONTINENT_ORDER = ['亚洲', '欧洲', '北美洲', '南美洲', '大洋洲', '非洲', '南极洲'];
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');

function recentIsoDate(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86400_000);
  return d.toISOString().slice(0, 10);
}

function gradeAnchorMeta(grade: string, isObs = false): { lagDays: number; label: string; lagHint: string } {
  if (isObs) return { lagDays: 1, label: '观测日文件', lagHint: '通常延迟约 1 天' };
  if (grade === 'ultra') return { lagDays: 1, label: '超快速 Ultra', lagHint: '通常延迟 ≤ 1 天' };
  if (grade === 'rts') return { lagDays: 1, label: '实时归档 RTS', lagHint: '通常延迟约 1 天' };
  if (grade === 'final') return { lagDays: 14, label: '最终产品 Final', lagHint: '通常延迟约 12–14 天' };
  return {
    lagDays: 2,
    label: grade === 'best' ? '自动择优' : '快速产品 Rapid',
    lagHint: '通常延迟约 1–2 天',
  };
}

function formatLatLon(lat: number, lon: number, height: number): string {
  const ns = lat >= 0 ? `${lat.toFixed(2)}°N` : `${Math.abs(lat).toFixed(2)}°S`;
  const ew = lon >= 0 ? `${lon.toFixed(2)}°E` : `${Math.abs(lon).toFixed(2)}°W`;
  return `${ns}, ${ew} · ${height.toFixed(1)}m`;
}

const defaults: ProductRequest = {
  jobKind: 'prepare',
  observation: '',
  observationDate: '',
  startDate: recentIsoDate(2),
  endDate: recentIsoDate(2),
  centers: ['WHU'],
  grade: 'rapid',
  mode: 'ar',
  motion: 'static',
  productTypes: ['sp3', 'clk', 'bia', 'nav'],
  stations: ['WUH200CHN', 'JFNG00CHN'],
  obsRate: '30s',
  preparePost: false,
  outputRoot: '',
  downloadAntenna: false,
  antennaPath: '',
  localRoot: '',
  switchSource: true,
  offline: false,
  workers: 4,
  timeout: 45,
  attempts: 2,
};

const states: Record<string, string> = {
  needs_date: '需要观测日期',
  queued: '排队中',
  running: '竞速下载 / 校验中',
  ready: '全部就绪',
  incomplete: '部分完成',
  failed: '执行失败',
  cancelled: '已取消',
  interrupted: '上次中断',
  ok: '已校验',
  missing: '源端未发布',
  offline_miss: '本地缺项',
  network: '传输异常',
  rate_limited: '限流退避',
  authentication: '需认证跳过',
  invalid: '校验未通过',
  internal_error: '内部错误',
  no_candidate: '无配套方案',
  antenna_missing: '缺本地天线',
  unsupported: '无下载入口',
  pending: '等待中',
  unused: '候选未使用',
};

const grades: Record<string, string> = {
  rapid: '快速产品 · Rapid',
  final: '最终产品 · Final',
  ultra: '超快速 · Ultra',
  rts: '实时归档 · RTS',
  best: '自动择优 · 最终 → 快速 → 超快速',
};

const PRODUCT_TYPE_OPTIONS = [
  { value: 'sp3', code: 'SP3', label: 'SP3 精密轨道', note: '卫星精密星历', tone: 'blue' },
  { value: 'clk', code: 'CLK', label: 'CLK 精密钟差', note: '高频精密钟差', tone: 'cyan' },
  { value: 'bia', code: 'OSB', label: 'OSB 码与相位偏差', note: 'PPP-AR 固定必需', tone: 'violet' },
  { value: 'nav', code: 'BRDC', label: 'BRDC 多系统广播星历', note: '多星座导航电文', tone: 'emerald' },
  { value: 'erp', code: 'ERP', label: 'ERP 地球自转参数', note: '可选地球定向参数', tone: 'amber' },
] as const;

const ongoing = (s: string) => ['queued', 'running'].includes(s);

export default function DataDownloads({
  onPrepared,
  onSendToCompare,
}: {
  onPrepared: (docs: OptDocument[]) => void;
  onSendToCompare?: (paths: string[], label: string) => void;
}) {
  const [options, setOptions] = useState<ProductRequest>(() => {
    const stored = readStored<Partial<ProductRequest>>('productOptions', {});
    return {
      ...defaults,
      ...stored,
      jobKind: stored.jobKind ?? 'prepare',
      productTypes: stored.productTypes?.length ? stored.productTypes : defaults.productTypes,
      stations: stored.stations?.length ? stored.stations : defaults.stations,
      startDate: stored.startDate || defaults.startDate,
      endDate: stored.endDate || defaults.endDate,
      observation: '',
    };
  });
  const [auto, setAuto] = useState(() => readStored('productAutoStart', true));
  const [jobs, setJobs] = useState<ProductRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [probing, setProbing] = useState(false);
  const [mirrorHealth, setMirrorHealth] = useState<MirrorHealth | null>(null);
  const [stationCatalog, setStationCatalog] = useState<StationCatalog>({
    updatedAt: '',
    source: 'preview',
    count: PREVIEW_STATIONS.length,
    stations: PREVIEW_STATIONS,
  });
  const [refreshingStations, setRefreshingStations] = useState(false);
  const [stationGroupMode, setStationGroupMode] = useState<'alpha' | 'continent'>('continent');
  const [alphaFilter, setAlphaFilter] = useState<string>('ALL');
  const [continentFilter, setContinentFilter] = useState<string>('ALL');
  const [stationSearch, setStationSearch] = useState('');
  const [multiGnssOnly, setMultiGnssOnly] = useState(false);
  const [error, setError] = useState('');
  const [runtimeRoot, setRoot] = useState('');
  const { message } = App.useApp();
  const desktop = isDesktop();
  const currentMode: ProductJobKind = options.jobKind ?? 'prepare';

  const change = (patch: Partial<ProductRequest>) =>
    setOptions((prev) => {
      const next = { ...prev, ...patch };
      writeStored('productOptions', { ...next, observation: '' });
      return next;
    });

  useEffect(() => {
    if (!desktop) return;
    let disposed = false,
      running = false;
    const poll = async () => {
      if (running) return;
      running = true;
      try {
        const result = await invoke<ProductRecord[]>('product_jobs');
        if (!disposed) {
          setJobs(result);
          setError('');
        }
      } catch (e) {
        if (!disposed) setError(String(e));
      } finally {
        running = false;
      }
    };
    void poll();
    void invoke<{ root: string }>('runtime_paths')
      .then((p) => {
        if (!disposed) setRoot(p.root);
      })
      .catch((e: unknown) => {
        if (!disposed) setError(String(e));
      });
    void invoke<StationCatalog>('product_station_catalog')
      .then((cat) => {
        if (!disposed && cat?.stations?.length) setStationCatalog(cat);
      })
      .catch(() => {
        // Keep preview station fallback when running against mock IPC.
      });
    const timer = setInterval(() => void poll(), 1200);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [desktop]);

  const continentCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of stationCatalog.stations) {
      map.set(s.continentName, (map.get(s.continentName) ?? 0) + 1);
    }
    return map;
  }, [stationCatalog.stations]);

  const filteredStations = useMemo(() => {
    const q = stationSearch.trim().toUpperCase();
    const list = stationCatalog.stations.filter((s) => {
      if (multiGnssOnly && !(['G', 'R', 'E', 'C'] as const).every((sys) => s.systems.includes(sys))) return false;
      if (stationGroupMode === 'alpha' && alphaFilter !== 'ALL' && !s.id.startsWith(alphaFilter)) return false;
      if (stationGroupMode === 'continent' && continentFilter !== 'ALL' && s.continentName !== continentFilter)
        return false;
      if (q) {
        const hay =
          `${s.id} ${s.code} ${s.country} ${s.countryName} ${s.continentName} ${s.receiver ?? ''}`.toUpperCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    if (stationGroupMode === 'continent') {
      return [...list].sort(
        (a, b) =>
          CONTINENT_ORDER.indexOf(a.continentName) - CONTINENT_ORDER.indexOf(b.continentName) ||
          a.country.localeCompare(b.country) ||
          a.id.localeCompare(b.id),
      );
    }
    return [...list].sort((a, b) => a.id.localeCompare(b.id));
  }, [stationCatalog.stations, stationGroupMode, alphaFilter, continentFilter, stationSearch, multiGnssOnly]);

  const selectedSet = useMemo(() => new Set(options.stations ?? []), [options.stations]);

  const runMirrorProbe = async () => {
    setProbing(true);
    try {
      const res = await invoke<MirrorHealth>('probe_product_mirrors');
      setMirrorHealth(res);
      const okCount = res.mirrors.filter((m) => m.ok).length;
      message.success(`已完成多源并行测速：${okCount} / ${res.mirrors.length} 个数据源连通`);
    } catch (e) {
      message.error(String(e));
    } finally {
      setProbing(false);
    }
  };

  const refreshStations = async () => {
    setRefreshingStations(true);
    try {
      const cat = await invoke<StationCatalog>('refresh_product_stations');
      if (cat?.stations?.length) {
        setStationCatalog(cat);
        message.success(`已从 IGS 官方源同步 ${cat.stations.length} 个活跃测站`);
      }
    } catch (e) {
      message.error(String(e));
    } finally {
      setRefreshingStations(false);
    }
  };

  const startPrepare = async (paths = [options.observation]) => {
    setBusy(true);
    try {
      for (const path of paths) {
        if (!path.trim()) throw new Error('请先选择观测文件');
        const centers = options.centers.filter((c) => c !== 'IGS');
        await invoke('start_product', {
          request: {
            ...options,
            jobKind: 'prepare',
            centers: centers.length ? centers : ['WHU'],
            observation: path.trim(),
          },
        });
      }
      setJobs(await invoke<ProductRecord[]>('product_jobs'));
      message.success(`已加入 ${paths.length} 个观测配齐产品任务`);
    } catch (e) {
      message.error(String(e));
    } finally {
      setBusy(false);
    }
  };

  const startBatch = async (kind: 'batch_products' | 'batch_observations') => {
    setBusy(true);
    try {
      const centers =
        kind === 'batch_observations' && options.preparePost
          ? options.centers.filter((c) => c !== 'IGS')
          : options.centers;
      await invoke('start_product', {
        request: {
          ...options,
          jobKind: kind,
          centers: centers.length ? centers : ['WHU'],
        },
      });
      setJobs(await invoke<ProductRecord[]>('product_jobs'));
      message.success(kind === 'batch_products' ? '已启动批量产品下载任务' : '已启动批量测站观测下载任务');
    } catch (e) {
      message.error(String(e));
    } finally {
      setBusy(false);
    }
  };

  const accept = async (paths: string[]) => {
    change({ jobKind: 'prepare', observation: paths[0] });
    if (auto) await startPrepare(paths);
    else message.info('已选择观测文件，确认下方选项后点击准备产品');
  };

  const { ref: dropRef, dragging } = useOptDrop(accept, true, 'observation');

  const browse = async (key: 'observation' | 'antennaPath' | 'localRoot' | 'outputRoot') => {
    try {
      const isDir = key === 'localRoot' || key === 'outputRoot';
      const p = await pickPath(isDir);
      if (p) {
        if (key === 'observation') await accept([p]);
        else change({ [key]: p });
      }
    } catch (e) {
      message.error(String(e));
    }
  };

  const action = async (command: string, id: string) => {
    try {
      await invoke(command, { id });
      if (command !== 'open_product_folder') setJobs(await invoke<ProductRecord[]>('product_jobs'));
    } catch (e) {
      message.error(String(e));
    }
  };

  const buildBatchOpts = async (record: ProductRecord) => {
    try {
      const centers = options.centers.filter((c) => c !== 'IGS');
      await invoke('build_batch_opts', {
        id: record.job.id,
        centers: centers.length ? centers : ['WHU'],
        grade: options.grade === 'rts' ? 'rapid' : options.grade,
        mode: options.mode,
        motion: options.motion,
      });
      setJobs(await invoke<ProductRecord[]>('product_jobs'));
      message.success('正在为已下载的观测数据配齐产品并批量生成 OPT');
    } catch (e) {
      message.error(String(e));
    }
  };

  const dismiss = async (ids: string[] | null) => {
    try {
      await invoke('dismiss_products', { ids });
      setJobs(await invoke<ProductRecord[]>('product_jobs'));
      message.success('已移除队列记录，已下载文件与缓存完整保留');
    } catch (e) {
      message.error(String(e));
    }
  };

  const readyDocs = async (record: ProductRecord) => {
    const paths =
      record.manifest?.results.filter((r) => r.status === 'ready' && r.opt).map((r) => r.opt as string) ?? [];
    const docs: OptDocument[] = [];
    const batchLimit = capacity.postprocessRuns;
    for (let i = 0; i < paths.length; i += batchLimit) {
      const part = await invoke<OptDocument[]>('import_opts', { paths: paths.slice(i, i + batchLimit) });
      docs.push(...part);
    }
    return docs;
  };

  const sendReady = async (record: ProductRecord) => {
    try {
      onPrepared(await readyDocs(record));
    } catch (e) {
      message.error(String(e));
    }
  };

  const exportReady = async (record: ProductRecord) => {
    try {
      for (const doc of await readyDocs(record)) await exportText(doc.name, doc.text, 'text/plain');
    } catch (e) {
      message.error(String(e));
    }
  };

  const selectAllFilteredStations = () => {
    const merged = new Set([...(options.stations ?? []), ...filteredStations.map((s) => s.id)]);
    if (merged.size > 200) {
      const capped = [...merged].slice(0, 200);
      change({ stations: capped });
      message.warning('单次任务最多勾选 200 个测站，已自动截取前 200 项');
    } else {
      change({ stations: [...merged] });
    }
  };

  const unselectFilteredStations = () => {
    const removeIds = new Set(filteredStations.map((s) => s.id));
    change({ stations: (options.stations ?? []).filter((id) => !removeIds.has(id)) });
  };

  const todayUtc = recentIsoDate(0);
  const productAnchor = gradeAnchorMeta(options.grade, false);
  const obsAnchor = gradeAnchorMeta(options.grade, true);

  const renderDatePresets = (isObs: boolean) => {
    const anchor = isObs ? obsAnchor : productAnchor;
    const presets = [
      { key: '1d', label: '最新 1 天', span: 1 },
      { key: '3d', label: '连续 3 天', span: 3 },
      { key: '7d', label: '连续 7 天', span: 7 },
    ];
    return (
      <div className="download-preset-group">
        {presets.map((p) => {
          const start = recentIsoDate(anchor.lagDays + p.span - 1);
          const end = recentIsoDate(anchor.lagDays);
          const active = options.startDate === start && options.endDate === end;
          return (
            <Tooltip
              key={p.key}
              title={`${start} 至 ${end} GPST（${anchor.label}${anchor.lagHint}，当前 UTC ${todayUtc}）`}
            >
              <button
                type="button"
                className={`download-preset-btn ${active ? 'is-active' : ''}`}
                onClick={() => applyDatePreset(anchor.lagDays + p.span - 1, anchor.lagDays)}
              >
                {p.label}
              </button>
            </Tooltip>
          );
        })}
      </div>
    );
  };

  const renderDateAnchorBanner = (isObs: boolean) => {
    const anchor = isObs ? obsAnchor : productAnchor;
    const latest = recentIsoDate(anchor.lagDays);
    return (
      <div className="download-date-banner">
        <CalendarOutlined />
        <span>
          当前 UTC <b>{todayUtc}</b> · {anchor.label}
          {anchor.lagHint}，快捷按钮以 <b>{latest}</b> 向前推算
        </span>
      </div>
    );
  };

  const applyDatePreset = (daysBackStart: number, daysBackEnd: number) => {
    change({ startDate: recentIsoDate(daysBackStart), endDate: recentIsoDate(daysBackEnd) });
  };

  const activeMirrorHealth = mirrorHealth ?? jobs.find((j) => j.progress?.mirrorHealth)?.progress?.mirrorHealth ?? null;

  const advancedSettings = (
    <Collapse
      size="small"
      items={[
        {
          key: 'advanced',
          label: '本地缓存复用与并发限流参数',
          children: (
            <>
              <div className="download-form-grid">
                <div>
                  <label>搜索本地已有数据目录（可选）</label>
                  <Space.Compact block>
                    <Input
                      aria-label="localRoot"
                      placeholder="优先检索此目录内已有产品或观测"
                      value={options.localRoot}
                      onChange={(e) => change({ localRoot: e.target.value })}
                    />
                    <Button disabled={!desktop} icon={<FolderOpenOutlined />} onClick={() => browse('localRoot')} />
                  </Space.Compact>
                </div>
                <div>
                  <label>总并发任务数（单源自动礼貌限流）</label>
                  <InputNumber
                    aria-label="并行下载文件数"
                    min={1}
                    max={8}
                    value={options.workers}
                    onChange={(v) => change({ workers: v ?? 4 })}
                  />
                </div>
                <div>
                  <label>单文件传输超时 / 秒</label>
                  <InputNumber
                    aria-label="下载超时"
                    min={5}
                    max={300}
                    value={options.timeout}
                    onChange={(v) => change({ timeout: v ?? 45 })}
                  />
                </div>
                <div>
                  <label>单源重试次数（自动切源）</label>
                  <InputNumber
                    aria-label="下载尝试次数"
                    min={1}
                    max={4}
                    value={options.attempts}
                    onChange={(v) => change({ attempts: v ?? 2 })}
                  />
                </div>
              </div>
              <div className="download-policies">
                <Checkbox checked={options.switchSource} onChange={(e) => change({ switchSource: e.target.checked })}>
                  启用多源并行测速竞速与故障毫秒级切源（推荐）
                </Checkbox>
                <Checkbox checked={options.offline} onChange={(e) => change({ offline: e.target.checked })}>
                  仅使用本地与缓存文件（离线模式）
                </Checkbox>
              </div>
              <p className="chart-note">
                内置防封禁保护：同一服务器自动限制并发并加入微抖动间隔，跨不同镜像站并行拉取；国内源强制直连，海外 HTTPS
                源自动感知本地 VPN 代理并在受阻时回退直连。
              </p>
            </>
          ),
        },
      ]}
    />
  );

  return (
    <div ref={dropRef} className="page downloads-page">
      {dragging && <div className="opt-drop-overlay">松开即可识别观测并自动配齐配套产品</div>}
      <PageHeading
        eyebrow="MULTI-MIRROR PRODUCTS & OBSERVATIONS"
        title="数据与下载"
        description="免登录多源竞速分流，支持按观测配齐产品、按时段批量下载产品及勾选全球测站批量下载观测数据。"
        actions={
          <Space wrap>
            <Button
              size="small"
              icon={<ThunderboltOutlined />}
              loading={probing}
              disabled={!desktop}
              onClick={runMirrorProbe}
            >
              测试镜像与测速
            </Button>
            <Tag color="blue">免登录高速源池 · 防封限流</Tag>
          </Space>
        }
      />
      {!desktop && <Alert showIcon type="info" title="浏览器为界面预览，实际网络测速与文件下载在桌面版运行。" />}
      {error && <Alert showIcon type="error" title="下载服务暂不可用" description={error} />}

      {activeMirrorHealth && activeMirrorHealth.mirrors.length > 0 && (
        <div className="mirror-strip" aria-label="镜像源测速状态栏">
          <strong>当前链路测速：</strong>
          <Tag color={activeMirrorHealth.proxy ? 'cyan' : 'default'}>
            {activeMirrorHealth.proxy ? `VPN/系统代理 ${activeMirrorHealth.proxy}（国内源强制直连）` : '全链路直连'}
          </Tag>
          {activeMirrorHealth.mirrors.map((m) => (
            <span key={m.host} className={`mirror-pill ${m.ok ? 'is-ok' : 'is-down'}`}>
              <i />
              <span>{m.label}</span>
              <b>{m.ok ? `${m.route === 'proxy' ? '代理' : '直连'} ${m.latencyMs ?? 0}ms` : '不可达（自动绕开）'}</b>
            </span>
          ))}
        </div>
      )}

      <div className="download-mode-tabs" role="tablist" aria-label="数据下载功能模式">
        {(
          [
            {
              value: 'prepare',
              label: '按观测配齐产品（生成 OPT）',
              desc: '拖入观测文件，自动解析时段、下载配套产品并生成 1.0 OPT',
              icon: <FileSearchOutlined />,
              tone: 'blue',
            },
            {
              value: 'batch_products',
              label: '批量下载产品（按日期段）',
              desc: '自由选择日期区间与产品类型，按 <年>/<年积日> 归档',
              icon: <CloudDownloadOutlined />,
              tone: 'cyan',
            },
            {
              value: 'batch_observations',
              label: '批量下载观测数据（勾选测站）',
              desc: `全球 ${stationCatalog.stations.length} 个 IGS/MGEX 测站，自动解压 .crx.gz`,
              icon: <GlobalOutlined />,
              tone: 'violet',
            },
          ] as const
        ).map((tab) => {
          const active = currentMode === tab.value;
          return (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={active}
              className={`download-mode-card tone-${tab.tone} ${active ? 'is-active' : ''}`}
              onClick={() => {
                const nextKind: ProductJobKind = tab.value;
                const nextCenters =
                  nextKind !== 'batch_products' ? options.centers.filter((c) => c !== 'IGS') : options.centers;
                change({ jobKind: nextKind, centers: nextCenters.length ? nextCenters : ['WHU'] });
              }}
            >
              <span className="download-mode-icon">{tab.icon}</span>
              <span className="download-mode-copy">
                <strong>{tab.label}</strong>
                <small>{tab.desc}</small>
              </span>
            </button>
          );
        })}
      </div>

      <div className="downloads-layout">
        <div>
          {currentMode === 'prepare' && (
            <>
              <Panel
                title="观测文件"
                extra={
                  <Button icon={<UploadOutlined />} disabled={!desktop || busy} onClick={() => browse('observation')}>
                    选择观测文件
                  </Button>
                }
              >
                <div className="observation-drop">
                  <CloudDownloadOutlined />
                  <strong>拖入观测文件，自动识别时段并竞速配齐产品</strong>
                  <span>RINEX / Hatanaka (.crx.gz) / RTCM3 / Unicore · 按内容自动解析</span>
                  <small>自动解压 Compact RINEX；原始观测文件保持只读不修改。</small>
                </div>
                <Space.Compact block>
                  <Input
                    aria-label="产品下载观测路径"
                    placeholder="也可粘贴观测文件绝对路径"
                    value={options.observation}
                    onChange={(e) => change({ observation: e.target.value })}
                  />
                  <Button disabled={!desktop} icon={<FolderOpenOutlined />} onClick={() => browse('observation')} />
                </Space.Compact>
                <Checkbox
                  checked={auto}
                  onChange={(e) => {
                    setAuto(e.target.checked);
                    writeStored('productAutoStart', e.target.checked);
                  }}
                >
                  选择或拖入后，按下方选项自动开始准备
                </Checkbox>
              </Panel>

              <Panel title="产品方案与 1.0 OPT 配置" extra={<Tag color="cyan">IPSPOS BetaV0.632 标准模板</Tag>}>
                <div className="download-form-grid">
                  <div>
                    <label>产品中心</label>
                    <Select
                      aria-label="产品中心"
                      mode="multiple"
                      value={options.centers.filter((c) => c !== 'IGS')}
                      options={[
                        { value: 'WHU', label: '武汉大学 WHU' },
                        { value: 'COD', label: 'CODE', disabled: options.grade === 'rts' },
                        { value: 'GFZ', label: 'GFZ', disabled: options.grade === 'rts' },
                      ]}
                      onChange={(v) => change({ centers: v })}
                    />
                  </div>
                  <div>
                    <label>产品等级</label>
                    <Select
                      aria-label="产品等级"
                      value={options.grade}
                      options={Object.entries(grades).map(([value, label]) => ({ value, label }))}
                      onChange={(v) => change({ grade: v, ...(v === 'rts' ? { centers: ['WHU'] } : {}) })}
                    />
                  </div>
                  <div>
                    <label>模糊度固定 (GNSS_ARMode)</label>
                    <Select
                      aria-label="产品解算方案"
                      value={options.mode}
                      options={[
                        { value: 'ar', label: '连续固定 · PPP-AR（轨道 + 钟差 + OSB）' },
                        { value: 'float', label: '关闭 / 浮点解 · PPP（轨道 + 钟差）' },
                      ]}
                      onChange={(v) => change({ mode: v })}
                    />
                  </div>
                  <div>
                    <label>运动模型 (GNSS_Dynamics)</label>
                    <Select
                      aria-label="测站运动方式"
                      value={options.motion}
                      options={[
                        { value: 'static', label: '静态 (STATIC)' },
                        { value: 'kinematic', label: '动态 (DEFAULT)' },
                      ]}
                      onChange={(v) => change({ motion: v })}
                    />
                  </div>
                </div>
                <div className="download-opt-note">
                  生成的 OPT 按 FINDU 1.0 规范写入 <code>GNSS_PMode=2</code>、四维档位、<code>SYSQZS</code> 及默认{' '}
                  <code>Log=5</code> 输出，可直接送入后处理队列。
                </div>
                {options.grade === 'rts' && (
                  <Alert type="info" showIcon title="实时归档当前提供 WHU 配套系列；轨道和钟差可用即生成基础配置。" />
                )}
                {options.centers.includes('GFZ') && options.grade === 'final' && options.mode === 'ar' && (
                  <Alert
                    type="warning"
                    showIcon
                    title="GFZ 最终系列暂无配套相位 OSB 入口，通过基础检查后将生成浮点配置并明确提示。"
                  />
                )}
                <div className="download-section-box">
                  <div className="download-section-label">
                    <span>ANTEX 天线标定文件 (GNSS_ATXFile)</span>
                    <Tag
                      color={
                        options.antennaPath ? 'blue' : options.downloadAntenna && !options.offline ? 'cyan' : 'green'
                      }
                    >
                      {options.antennaPath
                        ? '本地指定 ATX'
                        : options.downloadAntenna && !options.offline
                          ? '自动下载外部 ATX'
                          : '留空 · 引擎内置天线表'}
                    </Tag>
                  </div>
                  <PathInput
                    field="GNSS_ATXFile"
                    label="ANTEX 天线"
                    hint="留空自动使用引擎内置天线改正表；如需外部 .atx（如 igs20.atx）可手动选择或勾选下方下载。"
                    value={options.antennaPath}
                    onChange={(v) => change({ antennaPath: v })}
                  />
                  <Checkbox
                    checked={options.downloadAntenna}
                    disabled={!!options.antennaPath || options.offline}
                    onChange={(e) => change({ downloadAntenna: e.target.checked })}
                  >
                    额外下载匹配参考框架的外部 ANTEX (.atx) 文件（不勾选时默认使用引擎内置表）
                  </Checkbox>
                </div>
                {advancedSettings}
                <Button
                  type="primary"
                  size="large"
                  block
                  className="download-primary-cta"
                  icon={<CloudDownloadOutlined />}
                  loading={busy}
                  disabled={!desktop || !options.observation.trim() || !options.centers.length}
                  onClick={() => startPrepare()}
                >
                  准备产品并生成 OPT
                </Button>
              </Panel>
            </>
          )}

          {currentMode === 'batch_products' && (
            <Panel title="按日期段批量下载精密产品与星历" extra={renderDatePresets(false)}>
              {renderDateAnchorBanner(false)}
              <div className="download-form-grid">
                <div>
                  <label>开始日期 (GPST)</label>
                  <Input
                    aria-label="批量产品开始日期"
                    type="date"
                    value={options.startDate || ''}
                    onChange={(e) => change({ startDate: e.target.value })}
                  />
                </div>
                <div>
                  <label>结束日期 (GPST)</label>
                  <Input
                    aria-label="批量产品结束日期"
                    type="date"
                    value={options.endDate || ''}
                    onChange={(e) => change({ endDate: e.target.value })}
                  />
                </div>
                <div>
                  <label>分析中心（支持多选）</label>
                  <Select
                    aria-label="批量产品中心"
                    mode="multiple"
                    value={options.centers}
                    options={[
                      { value: 'WHU', label: '武汉大学 WHU (WUM)' },
                      { value: 'COD', label: '瑞士 CODE (COD)', disabled: options.grade === 'rts' },
                      { value: 'GFZ', label: '德国 GFZ (GBM/GFZ)', disabled: options.grade === 'rts' },
                      { value: 'IGS', label: '国际 IGS 综合产品', disabled: options.grade === 'rts' },
                    ]}
                    onChange={(v) => change({ centers: v })}
                  />
                </div>
                <div>
                  <label>产品等级</label>
                  <Select
                    aria-label="批量产品等级"
                    value={options.grade}
                    options={Object.entries(grades).map(([value, label]) => ({ value, label }))}
                    onChange={(v) => change({ grade: v, ...(v === 'rts' ? { centers: ['WHU'] } : {}) })}
                  />
                </div>
              </div>

              <div className="download-section-box">
                <div className="download-section-label">
                  <span>勾选需要下载的产品类型</span>
                  <span className="subtle">自动解压并校验完整性</span>
                </div>
                <div className="product-type-grid" role="group" aria-label="产品类型选择">
                  {PRODUCT_TYPE_OPTIONS.map((item) => {
                    const selected = (options.productTypes ?? ['sp3', 'clk', 'bia', 'nav']).includes(item.value);
                    return (
                      <button
                        key={item.value}
                        type="button"
                        aria-pressed={selected}
                        className={`product-type-card tone-${item.tone} ${selected ? 'is-selected' : ''}`}
                        onClick={() => {
                          const cur = options.productTypes ?? ['sp3', 'clk', 'bia', 'nav'];
                          const next = selected ? cur.filter((v) => v !== item.value) : [...cur, item.value];
                          change({ productTypes: next });
                        }}
                      >
                        <div className="product-type-card-top">
                          <span className={`product-type-badge tone-${item.tone}`}>{item.code}</span>
                          <span className="product-type-check">{selected && <CheckOutlined />}</span>
                        </div>
                        <strong>{item.label}</strong>
                        <small>{item.note}</small>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="download-section-box">
                <div className="download-section-label">
                  <span>归档保存根目录（可选）</span>
                  <span className="subtle">留空默认存入任务目录下 files/&lt;年&gt;/&lt;年积日&gt;/</span>
                </div>
                <Space.Compact block>
                  <Input
                    aria-label="批量产品保存目录"
                    placeholder="选择自定义归档目录，或留空使用默认下载目录"
                    value={options.outputRoot || ''}
                    onChange={(e) => change({ outputRoot: e.target.value })}
                  />
                  <Button disabled={!desktop} icon={<FolderOpenOutlined />} onClick={() => browse('outputRoot')} />
                </Space.Compact>
              </div>

              {advancedSettings}
              <Button
                type="primary"
                size="large"
                block
                className="download-primary-cta"
                icon={<CloudDownloadOutlined />}
                loading={busy}
                disabled={
                  !desktop ||
                  !options.startDate ||
                  !options.endDate ||
                  !options.centers.length ||
                  !(options.productTypes ?? []).length
                }
                onClick={() => startBatch('batch_products')}
              >
                开始批量下载产品
              </Button>
            </Panel>
          )}

          {currentMode === 'batch_observations' && (
            <Panel
              title="按日期段与全球测站表批量下载观测数据"
              extra={
                <Space size={6} wrap>
                  {renderDatePresets(true)}
                  <Button
                    size="small"
                    icon={<ReloadOutlined />}
                    loading={refreshingStations}
                    disabled={!desktop}
                    onClick={refreshStations}
                  >
                    在线同步测站表
                  </Button>
                  <Tag color="cyan">共 {stationCatalog.stations.length} 站</Tag>
                </Space>
              }
            >
              {renderDateAnchorBanner(true)}
              <div className="download-form-grid">
                <div>
                  <label>开始日期 (GPST)</label>
                  <Input
                    aria-label="批量观测开始日期"
                    type="date"
                    value={options.startDate || ''}
                    onChange={(e) => change({ startDate: e.target.value })}
                  />
                </div>
                <div>
                  <label>结束日期 (GPST)</label>
                  <Input
                    aria-label="批量观测结束日期"
                    type="date"
                    value={options.endDate || ''}
                    onChange={(e) => change({ endDate: e.target.value })}
                  />
                </div>
                <div>
                  <label>观测采样类型</label>
                  <Select
                    aria-label="观测采样类型"
                    value={options.obsRate ?? '30s'}
                    options={[
                      { value: '30s', label: '30s 标准日文件（01D_30S，覆盖最全）' },
                      { value: '01s', label: '1s 高采样率文件（00时高频段）' },
                    ]}
                    onChange={(v) => change({ obsRate: v })}
                  />
                </div>
                <div>
                  <label>归档保存目录（可选，&lt;年&gt;/&lt;年积日&gt;）</label>
                  <Space.Compact block>
                    <Input
                      aria-label="批量观测保存目录"
                      placeholder="留空自动存入任务目录"
                      value={options.outputRoot || ''}
                      onChange={(e) => change({ outputRoot: e.target.value })}
                    />
                    <Button disabled={!desktop} icon={<FolderOpenOutlined />} onClick={() => browse('outputRoot')} />
                  </Space.Compact>
                </div>
              </div>

              <div className="station-picker-toolbar">
                <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <Space wrap>
                    <Segmented
                      size="small"
                      aria-label="测站排列方式"
                      value={stationGroupMode}
                      onChange={(v) => setStationGroupMode(v as 'alpha' | 'continent')}
                      options={[
                        { value: 'continent', label: '按大洲分区排列' },
                        { value: 'alpha', label: '按首字母 (A–Z) 排列' },
                      ]}
                    />
                    <Checkbox checked={multiGnssOnly} onChange={(e) => setMultiGnssOnly(e.target.checked)}>
                      仅四系统 (G+R+E+C)
                    </Checkbox>
                  </Space>
                  <Space size={6} wrap>
                    <Button size="small" onClick={selectAllFilteredStations} disabled={!filteredStations.length}>
                      全选当前筛选 ({filteredStations.length})
                    </Button>
                    <Button size="small" onClick={unselectFilteredStations} disabled={!filteredStations.length}>
                      取消当前筛选
                    </Button>
                    <Button
                      size="small"
                      danger
                      disabled={!(options.stations ?? []).length}
                      onClick={() => change({ stations: [] })}
                    >
                      清空已选
                    </Button>
                  </Space>
                </div>

                {stationGroupMode === 'continent' ? (
                  <div className="station-index-bar" role="group" aria-label="按大洲筛选测站">
                    <button
                      type="button"
                      className={`station-index-btn ${continentFilter === 'ALL' ? 'is-active' : ''}`}
                      onClick={() => setContinentFilter('ALL')}
                    >
                      全部大洲 ({stationCatalog.stations.length})
                    </button>
                    {CONTINENT_ORDER.map((c) => (
                      <button
                        type="button"
                        key={c}
                        className={`station-index-btn ${continentFilter === c ? 'is-active' : ''}`}
                        onClick={() => setContinentFilter(c)}
                      >
                        {c} ({continentCounts.get(c) ?? 0})
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="station-index-bar" role="group" aria-label="按首字母筛选测站">
                    <button
                      type="button"
                      className={`station-index-btn ${alphaFilter === 'ALL' ? 'is-active' : ''}`}
                      onClick={() => setAlphaFilter('ALL')}
                    >
                      全部
                    </button>
                    {ALPHABET.map((ch) => (
                      <button
                        type="button"
                        key={ch}
                        className={`station-index-btn ${alphaFilter === ch ? 'is-active' : ''}`}
                        onClick={() => setAlphaFilter(ch)}
                      >
                        {ch}
                      </button>
                    ))}
                  </div>
                )}

                <Input.Search
                  allowClear
                  aria-label="搜索测站名称或国家"
                  placeholder="输入测站名（如 WUH2、JFNG、WTZR）、国家/地区（如 中国、德国）或接收机型号快速过滤"
                  value={stationSearch}
                  onChange={(e) => setStationSearch(e.target.value)}
                />
              </div>

              <div className="station-selected-box" aria-label="已选测站汇总">
                <strong>已勾选 {(options.stations ?? []).length} 个测站：</strong>
                {(options.stations ?? []).length === 0 ? (
                  <span className="subtle">请在下方测站表中勾选需要下载的测站</span>
                ) : (
                  <>
                    {(options.stations ?? []).slice(0, 28).map((id) => (
                      <Tag
                        key={id}
                        closable
                        color="blue"
                        onClose={() => change({ stations: (options.stations ?? []).filter((s) => s !== id) })}
                      >
                        {id}
                      </Tag>
                    ))}
                    {(options.stations ?? []).length > 28 && <Tag>等共 {(options.stations ?? []).length} 个测站</Tag>}
                  </>
                )}
              </div>

              <Table<StationInfo>
                size="small"
                rowKey="id"
                pagination={{ pageSize: 8, showSizeChanger: false, showTotal: (t) => `当前筛选 ${t} 站` }}
                dataSource={filteredStations}
                rowSelection={{
                  selectedRowKeys: options.stations ?? [],
                  preserveSelectedRowKeys: true,
                  onChange: (keys) => {
                    const list = keys.map(String);
                    change({ stations: list.slice(0, 200) });
                  },
                }}
                onRow={(record) => ({
                  onClick: () => {
                    const next = selectedSet.has(record.id)
                      ? (options.stations ?? []).filter((id) => id !== record.id)
                      : [...(options.stations ?? []), record.id].slice(0, 200);
                    change({ stations: next });
                  },
                  style: { cursor: 'pointer' },
                })}
                columns={[
                  {
                    title: '测站标识',
                    dataIndex: 'id',
                    width: 118,
                    render: (id: string, r) => (
                      <span>
                        <strong className="mono">{r.code}</strong> <small className="subtle">{id.slice(4)}</small>
                      </span>
                    ),
                  },
                  {
                    title: '大洲 / 国家地区',
                    width: 145,
                    render: (_, r) => `${r.continentName} · ${r.countryName}`,
                  },
                  {
                    title: '经纬度与高程',
                    render: (_, r) => <span className="mono">{formatLatLon(r.lat, r.lon, r.height)}</span>,
                  },
                  {
                    title: '系统',
                    width: 96,
                    render: (_, r) => <span className="mono">{r.systems.join('')}</span>,
                  },
                ]}
              />

              <div style={{ marginTop: 12 }}>
                <Checkbox checked={!!options.preparePost} onChange={(e) => change({ preparePost: e.target.checked })}>
                  下载解压完成后，自动配齐精密产品并批量生成可送入后处理的 OPT 配置
                </Checkbox>
                {options.preparePost && (
                  <div className="download-form-grid" style={{ marginTop: 10 }}>
                    <div>
                      <label>配套产品中心</label>
                      <Select
                        aria-label="联动产品中心"
                        mode="multiple"
                        value={options.centers.filter((c) => c !== 'IGS')}
                        options={[
                          { value: 'WHU', label: '武汉大学 WHU' },
                          { value: 'COD', label: 'CODE' },
                          { value: 'GFZ', label: 'GFZ' },
                        ]}
                        onChange={(v) => change({ centers: v })}
                      />
                    </div>
                    <div>
                      <label>配套产品等级</label>
                      <Select
                        aria-label="联动产品等级"
                        value={options.grade}
                        options={Object.entries(grades)
                          .filter(([k]) => k !== 'rts')
                          .map(([value, label]) => ({ value, label }))}
                        onChange={(v) => change({ grade: v as ProductRequest['grade'] })}
                      />
                    </div>
                    <div>
                      <label>模糊度固定 (GNSS_ARMode)</label>
                      <Select
                        aria-label="联动解算方案"
                        value={options.mode}
                        options={[
                          { value: 'ar', label: '连续固定 · PPP-AR' },
                          { value: 'float', label: '关闭 / 浮点解' },
                        ]}
                        onChange={(v) => change({ mode: v })}
                      />
                    </div>
                    <div>
                      <label>运动模型 (GNSS_Dynamics)</label>
                      <Select
                        aria-label="联动运动方式"
                        value={options.motion}
                        options={[
                          { value: 'static', label: '静态 (STATIC)' },
                          { value: 'kinematic', label: '动态 (DEFAULT)' },
                        ]}
                        onChange={(v) => change({ motion: v })}
                      />
                    </div>
                  </div>
                )}
              </div>

              {advancedSettings}
              <Button
                type="primary"
                size="large"
                block
                className="download-primary-cta"
                icon={<CloudDownloadOutlined />}
                loading={busy}
                disabled={!desktop || !options.startDate || !options.endDate || !(options.stations ?? []).length}
                onClick={() => startBatch('batch_observations')}
              >
                开始批量下载观测数据（已选 {(options.stations ?? []).length} 站）
              </Button>
            </Panel>
          )}
        </div>

        <div>
          <Panel
            title="下载与准备队列"
            extra={
              <Space wrap>
                <Tag>{jobs.filter(productBusy).length} 项运行中</Tag>
                <Button size="small" disabled={!jobs.some((r) => !productBusy(r))} onClick={() => dismiss(null)}>
                  清除已结束
                </Button>
              </Space>
            }
          >
            {!jobs.length ? (
              <Empty description="队列为空；可在左侧选择观测文件，或发起批量产品 / 批量测站观测下载。" />
            ) : (
              jobs.map((record) => {
                const { job } = record;
                const kind = job.request.jobKind ?? record.manifest?.jobKind ?? record.plan?.jobKind ?? 'prepare';
                const completed = record.progress?.transfers ?? {};
                const transfers: ProductTransfer[] = [
                  ...Object.values(completed),
                  ...Object.keys(record.plan?.tasks ?? {})
                    .filter((id) => !completed[id])
                    .map((id) => ({ id, status: ongoing(job.status) ? 'pending' : 'unused' })),
                ];
                const ok = record.manifest?.counts?.ok ?? transfers.filter((t) => t.status === 'ok').length;
                const total = record.manifest?.counts?.total ?? Object.keys(record.plan?.tasks ?? {}).length;
                const phase = record.progress?.phase;
                const activePhase = ongoing(job.status) && phase && phase.total > 0 ? phase : undefined;
                const barDone = activePhase ? activePhase.done : ok;
                const barTotal = activePhase ? activePhase.total : total;
                const ready = record.manifest?.results.filter((r) => r.status === 'ready' && r.opt) ?? [];
                const obs = record.plan?.observation;
                const summary = productStatus(record);
                const jobMirrors = record.progress?.mirrorHealth?.mirrors?.filter((m) => m.ok).slice(0, 4) ?? [];
                const archiveRoot = record.manifest?.archiveRoot || record.plan?.archiveRoot;
                const obsRoot = record.manifest?.obsRoot || record.plan?.obsRoot;
                const sharedProductsRoot = record.manifest?.sharedProductsRoot;
                const optsRoot = record.manifest?.optsRoot;
                const uniqueCompleteWarnings = [
                  ...new Set(
                    record.manifest?.results
                      .filter((r) => r.status === 'ready' && r.preparationLevel !== 'basic')
                      .flatMap((r) => r.check?.warnings ?? []) ?? [],
                  ),
                ];
                const uniqueBasicWarnings = [
                  ...new Set(
                    record.manifest?.results
                      .filter((r) => r.preparationLevel === 'basic')
                      .flatMap((r) => r.check?.warnings ?? []) ?? [],
                  ),
                ];

                return (
                  <article
                    className={`product-job status-${job.status === 'ready' ? 'ready' : ongoing(job.status) ? 'running' : job.status === 'cancelled' ? 'muted' : 'warn'}`}
                    key={job.id}
                  >
                    <div className="product-job-heading">
                      <strong>{job.name}</strong>
                      <Tag
                        color={
                          job.status === 'ready'
                            ? 'success'
                            : ongoing(job.status)
                              ? 'processing'
                              : job.status === 'cancelled'
                                ? 'default'
                                : 'warning'
                        }
                      >
                        {states[job.status] ?? job.status}
                      </Tag>
                    </div>

                    <div className="product-job-meta">
                      {kind === 'batch_products' ? (
                        <>
                          批量产品 · {job.request.centers.join(' / ')} ·{' '}
                          {grades[job.request.grade] ?? job.request.grade} ·{' '}
                          {(job.request.productTypes ?? []).map((t) => t.toUpperCase()).join(' + ')}
                        </>
                      ) : kind === 'batch_observations' ? (
                        <>
                          批量观测 · {(job.request.stations ?? []).length} 个测站 · {job.request.obsRate ?? '30s'} ·{' '}
                          {job.request.startDate} ~ {job.request.endDate}
                        </>
                      ) : (
                        <>
                          {job.request.centers.join(' / ')} · {grades[job.request.grade] ?? job.request.grade} ·{' '}
                          {job.request.mode === 'ar' ? 'PPP-AR' : 'PPP 浮点'} ·{' '}
                          {job.request.motion === 'static' ? '静态' : '动态'}
                        </>
                      )}
                    </div>

                    {obs && (
                      <p className="product-job-meta">
                        {obs.format} · {obs.systems.join(' / ')}
                        <br />
                        {obs.start} — {obs.end} GPST
                        <br />
                        天线：{obs.antenna || '头文件未声明'}
                      </p>
                    )}

                    {archiveRoot && (
                      <div className="product-job-meta">
                        <div>归档根目录：{archiveRoot.replaceAll('\\', '/')}</div>
                        {kind === 'batch_observations' && (obsRoot || sharedProductsRoot || optsRoot) && (
                          <div style={{ marginTop: 2 }}>
                            {obsRoot && <span>测站观测：obs/</span>}
                            {sharedProductsRoot && (
                              <span>
                                {' · '}共用精密产品：products/
                                {record.manifest?.sharedProductCount
                                  ? `（共 ${record.manifest.sharedProductCount} 份只读共享文件）`
                                  : '（全天单份共享）'}
                              </span>
                            )}
                            {optsRoot && <span>{' · '}测站配置：opts/</span>}
                          </div>
                        )}
                      </div>
                    )}

                    {barTotal > 0 && (
                      <div style={{ margin: '6px 0' }}>
                        <Progress
                          size="small"
                          percent={Math.min(100, Math.round((barDone / barTotal) * 100))}
                          status={ongoing(job.status) ? 'active' : ok === total && total > 0 ? 'success' : 'normal'}
                          format={() => `${barDone} / ${barTotal}`}
                        />
                      </div>
                    )}

                    {jobMirrors.length > 0 && (
                      <div className="job-mirror-mini">
                        {jobMirrors.map((m) => (
                          <Tag key={m.host} color="default">
                            {m.label} · {m.route === 'proxy' ? '代理' : '直连'} {m.latencyMs ?? 0}ms
                          </Tag>
                        ))}
                      </div>
                    )}

                    <Alert showIcon type={summary.type} title={summary.title} description={summary.detail} />

                    {job.status === 'needs_date' && (
                      <Space.Compact>
                        <Input
                          aria-label="观测 GPST 日期"
                          type="date"
                          onChange={(e) => change({ observationDate: e.target.value })}
                        />
                        <Button
                          onClick={async () => {
                            try {
                              await invoke('set_product_date', { id: job.id, date: options.observationDate });
                            } catch (e) {
                              message.error(String(e));
                            }
                          }}
                        >
                          按此日期继续
                        </Button>
                      </Space.Compact>
                    )}

                    {job.error && job.status !== 'incomplete' && <Alert showIcon type="warning" title={job.error} />}
                    {!!record.manifest?.warnings?.length && (
                      <Alert
                        type="warning"
                        showIcon
                        title="进度记录提示"
                        description={record.manifest.warnings.join('；')}
                      />
                    )}
                    {uniqueCompleteWarnings.length > 0 && (
                      <Alert
                        showIcon
                        type="info"
                        title="产品配套检查通过 · 使用提示"
                        description={uniqueCompleteWarnings.slice(0, 4).join('；')}
                      />
                    )}
                    {uniqueBasicWarnings.length > 0 && (
                      <Alert
                        showIcon
                        type="warning"
                        title="轨道、钟差已就绪，基础 OPT 可送入解算"
                        description={uniqueBasicWarnings.slice(0, 4).join('；')}
                      />
                    )}

                    <Space wrap>
                      {ongoing(job.status) ? (
                        <Button size="small" danger onClick={() => action('cancel_product', job.id)}>
                          取消任务
                        </Button>
                      ) : (
                        <Button
                          size="small"
                          disabled={productBusy(record)}
                          onClick={() => action('retry_product', job.id)}
                        >
                          {kind === 'prepare' ? '重试 / 重新检查' : '重试未完成项'}
                        </Button>
                      )}
                      {ready.length > 0 && (
                        <>
                          <Button size="small" type="primary" onClick={() => sendReady(record)}>
                            送入后处理 · {ready.length} 个方案
                          </Button>
                          <Button size="small" onClick={() => exportReady(record)}>
                            另存 OPT
                          </Button>
                        </>
                      )}
                      {kind === 'batch_observations' && !ongoing(job.status) && ok > 0 && ready.length === 0 && (
                        <Button size="small" type="primary" ghost onClick={() => buildBatchOpts(record)}>
                          配齐产品并批量生成 OPT ({ok})
                        </Button>
                      )}
                      {onSendToCompare &&
                        !ongoing(job.status) &&
                        ok > 0 &&
                        (kind === 'batch_products' || kind === 'prepare' || Boolean(job.request?.preparePost)) && (
                          <Button
                            size="small"
                            onClick={() => {
                              const targetDir =
                                record.manifest?.sharedProductsRoot || record.manifest?.archiveRoot || job.directory;
                              if (targetDir) onSendToCompare([targetDir], job.name || '下载产品目录');
                            }}
                          >
                            送入产品对比
                          </Button>
                        )}
                      <Button size="small" onClick={() => action('open_product_folder', job.id)}>
                        打开目录
                      </Button>
                      {!productBusy(record) && (
                        <Button size="small" onClick={() => dismiss([job.id])}>
                          移除记录
                        </Button>
                      )}
                    </Space>

                    <Collapse
                      size="small"
                      items={[
                        {
                          key: 'details',
                          label: (() => {
                            const missCnt =
                              record.manifest?.counts?.missing ??
                              transfers.filter((t) => t.status === 'missing' || t.status === 'authentication').length;
                            const invCnt =
                              record.manifest?.counts?.invalid ??
                              transfers.filter((t) => t.status === 'invalid').length;
                            const netCnt =
                              record.manifest?.counts?.network ??
                              transfers.filter((t) => t.status === 'network' || t.status === 'rate_limited').length;
                            const extras: string[] = [];
                            if (missCnt > 0) extras.push(`无数据 ${missCnt}`);
                            if (invCnt > 0) extras.push(`源端无效 ${invCnt}`);
                            if (netCnt > 0) extras.push(`网络异常 ${netCnt}`);
                            return `文件状态与源诊断（${ok} / ${total}${extras.length ? ` · ${extras.join(' · ')}` : ''}）`;
                          })(),
                          children: (
                            <>
                              <Table<ProductTransfer>
                                size="small"
                                rowKey="id"
                                pagination={{ pageSize: 12, hideOnSinglePage: true }}
                                dataSource={transfers}
                                columns={[
                                  {
                                    title: '条目',
                                    dataIndex: 'id',
                                    render: (v: string) => (
                                      <span className="product-file-id" title={v}>
                                        {v.includes('_atx:')
                                          ? `${v.includes('IGS14') ? 'IGS14' : 'IGS20'} ANTEX · 按标定有效期匹配`
                                          : v}
                                      </span>
                                    ),
                                  },
                                  {
                                    title: '状态与来源',
                                    render: (_, r) => (
                                      <>
                                        <Tag
                                          color={
                                            r.status === 'ok'
                                              ? 'success'
                                              : r.status === 'pending'
                                                ? 'processing'
                                                : 'warning'
                                          }
                                        >
                                          {states[r.status] ?? r.status}
                                        </Tag>
                                        <small>
                                          {r.origin === 'local'
                                            ? '本地复用'
                                            : r.origin === 'cache'
                                              ? '缓存秒复用'
                                              : r.origin === 'download'
                                                ? '网络下载'
                                                : ''}
                                        </small>
                                      </>
                                    ),
                                  },
                                ]}
                                expandable={{
                                  expandedRowRender: (r) => (
                                    <div className="download-errors">
                                      {r.savedPath && <p>归档文件：{r.savedPath}</p>}
                                      {(r.source || r.path) && <p>来源：{r.source || r.path}</p>}
                                      {r.antenna && (
                                        <p>
                                          天线框架：{r.antenna.frame} · SHA256：{r.antenna.sha256}
                                        </p>
                                      )}
                                      {r.warnings?.map((w, i) => (
                                        <p key={`warning-${i}`}>{w}</p>
                                      ))}
                                      {r.errors?.map((e, i) => (
                                        <p key={i}>
                                          {states[e.status ?? ''] ?? e.status} · {e.message}
                                          <br />
                                          {e.source}
                                        </p>
                                      ))}
                                    </div>
                                  ),
                                }}
                              />
                              {record.manifest?.skipped?.map((s, i) => (
                                <p key={`skip-${i}`} className="subtle">
                                  {s.reason}
                                </p>
                              ))}
                              {record.manifest?.results.slice(0, 30).map((r) => (
                                <div key={r.id}>
                                  <strong>
                                    {r.bundle ?? r.id} ·{' '}
                                    {r.preparationLevel === 'basic'
                                      ? '基础配置已生成（有缺项）'
                                      : (states[r.status] ?? r.status)}
                                  </strong>
                                  {r.check?.errors.map((e, i) => (
                                    <p className="download-error" key={i}>
                                      {e}
                                    </p>
                                  ))}
                                  {r.check?.warnings.slice(0, 2).map((e, i) => (
                                    <p key={i}>{e}</p>
                                  ))}
                                  {r.skipped?.map((e, i) => (
                                    <p key={i}>{e.reason}</p>
                                  ))}
                                </div>
                              ))}
                              {(record.manifest?.results.length ?? 0) > 30 && (
                                <p className="subtle">
                                  共生成 {record.manifest?.results.length} 个测站配置，其余{' '}
                                  {(record.manifest?.results.length ?? 0) - 30} 项已保存在 opts/ 目录中。
                                </p>
                              )}
                              {record.log && <pre className="download-log">{record.log}</pre>}
                            </>
                          ),
                        },
                      ]}
                    />
                  </article>
                );
              })
            )}
          </Panel>

          <div className="download-location">
            <FolderOpenOutlined />
            <span>
              当前程序的本地存储位置
              {runtimeRoot ? (
                <>
                  <br />
                  下载与任务目录：{runtimeRoot.replaceAll('\\', '/').replace(/\/$/, '')}/downloads
                  <br />
                  全局复用缓存：{runtimeRoot.replaceAll('\\', '/').replace(/\/$/, '')}/cache/products
                </>
              ) : (
                <p>
                  {desktop
                    ? '尚未获取存储位置，请检查上方提示或稍后重新打开此页面。'
                    : '桌面版启动后显示实际本地存储位置。'}
                </p>
              )}
              <p>所有下载过并通过校验的产品与测站文件均自动进入全局复用缓存，跨任务零延迟复用。</p>
            </span>
          </div>
          <p className="chart-note">
            单任务故障隔离：批量下载中任一测站或产品缺失、超时均不会中断其他条目，重试仅补下缺项。批量观测下载自动调用内置
            Hatanaka 工具解压为标准 RINEX 观测文件，可直接联动配齐产品送入后处理队列。
          </p>
        </div>
      </div>
    </div>
  );
}
