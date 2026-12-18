import capacity from '../../contracts/capacity.json';
import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Alert,
  App,
  Button,
  Checkbox,
  Collapse,
  Input,
  InputNumber,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Progress,
  Segmented,
} from 'antd';
import {
  AimOutlined,
  CopyOutlined,
  PlayCircleOutlined,
  UploadOutlined,
  DownloadOutlined,
  FolderOpenOutlined,
  FileAddOutlined,
  CloseOutlined,
  ExperimentOutlined,
} from '@ant-design/icons';
import {
  DEFAULT_TRUTH_ALIGN,
  TRUTH_FORMAT_LABELS,
  type EngineInfo,
  type EvaluateTruthResponse,
  type LabLaunchIntent,
  type OptDocument,
  type Task,
  type TruthSourceConfig,
  type TruthTrajectorySummary,
} from '../../contracts';
import { validReference } from '../analysis';
import ReferenceTruthModal from '../components/ReferenceTruthModal';
import {
  loadSavedDocTruthMap,
  referenceTruthClient,
  saveDocTruthMap,
  tryParseBlhToEcef,
} from '../services/reference-truth';
import { defaultPostprocessConcurrency, useEngine, workbenchEngine } from '../services/native-engine';
import { BATCH_SYNC_SWITCH_KEYS, parseOpt, patchOpt, syncBatchOptSwitches } from '../services/options';
import { batchSummaryCsv, buildBatchSummaryRows, type BatchSummaryRow } from '../services/batch-summary';
import {
  clearSinexReference,
  formatReferenceXyz,
  loadSinexReferenceFile,
  matchStationReference,
  useStationReferenceStore,
} from '../services/station-reference';
import { exportText, isDesktop } from '../services/files';
import { statusColors, statusText } from '../domain';
import { EnuChart } from '../components/Charts';
import { useFileDrop } from '../services/file-drop';
import { useOptDrop } from '../services/opt-drop';
import defaultOpt from '../../resources/templates/post-default.opt?raw';
import { PageHeading, Panel } from '../components/common';
import { PathInput } from '../components/PathInput';
import { isDoubleStationMode, isPppMode, isPppRtkMode, isSppMode } from '../services/input-schema';
import { modeMetaByCode, tiersFromOpt, type SolverTiersValue } from '../services/solver-meta';
import { ArModePicker, SatSysPicker, SolverModePicker, SolverTierSliders } from '../components/SolverControls';

const phaseNames: Record<string, string> = {
  preparing: '准备输入',
  solving: 'IPSPOS 解算',
  playback: '历元播放',
  completed: '完成',
  failed: '失败',
  cancelled: '已取消',
  queued: '排队',
};
const summarySorters = {
  fixedRate: (a: BatchSummaryRow, b: BatchSummaryRow) => (a.fixedRatePct ?? -1) - (b.fixedRatePct ?? -1),
  ttff: (a: BatchSummaryRow, b: BatchSummaryRow) => (a.ttffSec ?? 1e9) - (b.ttffSec ?? 1e9),
  east: (a: BatchSummaryRow, b: BatchSummaryRow) => a.e - b.e,
  north: (a: BatchSummaryRow, b: BatchSummaryRow) => a.n - b.n,
  up: (a: BatchSummaryRow, b: BatchSummaryRow) => a.u - b.u,
  horizontal: (a: BatchSummaryRow, b: BatchSummaryRow) => a.horizontal - b.horizontal,
  spatial: (a: BatchSummaryRow, b: BatchSummaryRow) => a.spatial - b.spatial,
  coverage: (a: BatchSummaryRow, b: BatchSummaryRow) => a.coveragePct - b.coveragePct,
};

export default function NativePostProcess({
  onResult,
  onResults,
  onOpenLab,
  documents,
  setDocuments,
}: {
  onResult: (id: string, order?: string[], truth?: TruthSourceConfig | null) => void;
  onResults?: (ids: string[], truth?: TruthSourceConfig | null) => void;
  onOpenLab?: (intent: LabLaunchIntent) => void;
  documents: OptDocument[];
  setDocuments: Dispatch<SetStateAction<OptDocument[]>>;
}) {
  const [active, setActive] = useState(0);
  const [paths, setPaths] = useState('');
  const [output, setOutput] = useState('');
  const [playback, setPlayback] = useState(false);
  const [speed, setSpeed] = useState(3600);
  const [concurrency, setConcurrency] = useState(defaultPostprocessConcurrency);
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState<EngineInfo>();
  const [error, setError] = useState('');
  const [previewId, setPreviewId] = useState('');
  const [syncAllOpts, setSyncAllOpts] = useState(false);
  const [productSourceOverride, setProductSourceOverride] = useState<Record<string, 'precise' | 'replay'>>({});
  const [unmatchedFiles, setUnmatchedFiles] = useState<string[]>([]);
  const [summaryFilter, setSummaryFilter] = useState<'all' | 'attention'>('all');
  const [summaryQuery, setSummaryQuery] = useState('');
  const [summarySort, setSummarySort] = useState<{ key: keyof typeof summarySorters; direction: number }>();
  const [selectedSummaryIds, setSelectedSummaryIds] = useState<string[]>([]);
  const [docTruthMap, setDocTruthMap] = useState<Record<string, TruthSourceConfig>>(() => loadSavedDocTruthMap());
  const [truthSummaries, setTruthSummaries] = useState<Record<string, TruthTrajectorySummary>>({});
  const [truthModalOpen, setTruthModalOpen] = useState(false);
  const { message } = App.useApp();
  const [draft, setDraft] = useState<OptDocument>(() => ({
    sourcePath: 'findyou-draft:' + crypto.randomUUID(),
    name: '手动配置.opt',
    text: defaultOpt,
  }));
  const desktop = isDesktop();
  const doc = documents[active] ?? draft;
  const values = parseOpt(doc.text);
  const commit = (text: string, syncSwitches = false) => {
    if (!documents[active]) {
      const next = { ...draft, text };
      setDraft(next);
      setDocuments((ds) => [...ds, next]);
      setActive(documents.length);
    } else {
      setDocuments((ds) =>
        ds.map((d, i) =>
          i === active ? { ...d, text } : syncSwitches ? { ...d, text: syncBatchOptSwitches(d.text, text) } : d,
        ),
      );
    }
  };
  const tasks = useEngine((s) => s.tasks);
  const results = useEngine((s) => s.results);
  const { igsStations, sinex } = useStationReferenceStore();
  const matchedActiveDocStation = useMemo(
    () => matchStationReference([values.GNSS_RoveFile, doc.name, doc.sourcePath], igsStations, sinex),
    [values.GNSS_RoveFile, doc.name, doc.sourcePath, igsStations, sinex],
  );
  const activeDocTruth = docTruthMap[doc.sourcePath] ?? null;
  const activeDocTruthSummary = activeDocTruth ? (truthSummaries[activeDocTruth.path] ?? null) : null;
  const parsedBlhCandidate = useMemo(
    () => (!validReference(values.GNSS_RefPoss || '') ? tryParseBlhToEcef(values.GNSS_RefPoss || '') : null),
    [values.GNSS_RefPoss],
  );
  const updateDocTruth = (sourcePath: string, nextTruth: TruthSourceConfig | null) => {
    setDocTruthMap((prev) => {
      const next = { ...prev };
      if (nextTruth) next[sourcePath] = nextTruth;
      else delete next[sourcePath];
      saveDocTruthMap(next);
      return next;
    });
  };
  const [batchTruthEvalCache, setBatchTruthEvalCache] = useState<Record<string, EvaluateTruthResponse | null>>({});
  const resolveTruthForResult = (resultId: string): TruthSourceConfig | null => {
    const task = tasks.find((t) => t.resultId === resultId || t.id === resultId);
    if (task?.id && docTruthMap[`task:${task.id}`]) return docTruthMap[`task:${task.id}`];
    if (task?.runOpt && docTruthMap[task.runOpt]) return docTruthMap[task.runOpt];
    const res = results.find((r) => r.id === resultId);
    const refFile = res?.analysisConfig?.GNSS_RefFile?.trim();
    if (refFile && refFile.toUpperCase() !== 'NONE') {
      return {
        path: refFile,
        format: 'auto',
        customMapping: null,
        fallbackDateUtc: null,
        align: { ...DEFAULT_TRUTH_ALIGN },
      };
    }
    return activeDocTruth;
  };
  const applyUnifiedReferenceFile = async (file: string) => {
    if (!file) return;
    if (/\.(snx|snx\.gz)$/i.test(file)) {
      const cat = await loadSinexReferenceFile(file);
      const found = matchStationReference([values.GNSS_RoveFile, doc.name, doc.sourcePath], igsStations, cat);
      if (found) {
        change('GNSS_RefPoss', formatReferenceXyz(found.xyz, 4));
        message.success(`已从 SINEX (${cat.fileName}) 填入 ${found.code} 静态参考坐标`);
      } else {
        message.success(`已载入 SINEX (${cat.fileName}，共 ${cat.count} 站)`);
      }
      return;
    }
    const cfg: TruthSourceConfig = {
      path: file,
      format: 'auto',
      customMapping: null,
      fallbackDateUtc: null,
      align: { ...DEFAULT_TRUTH_ALIGN },
    };
    try {
      const sum = await referenceTruthClient.load(cfg);
      setTruthSummaries((prev) => ({ ...prev, [file]: sum }));
      updateDocTruth(doc.sourcePath, cfg);
      const leverNote =
        sum.format === 'hw_trj' && sum.leverArmApplied && sum.leverArmRfu
          ? ` · 已自动转杆臂 (${sum.leverArmRfu.map((v) => v.toFixed(3)).join(', ')} m)`
          : '';
      message.success(
        `已绑定动态真值 ${sum.name}（${TRUTH_FORMAT_LABELS[sum.format]} · ${sum.epochCount} 历元${leverNote}）`,
      );
    } catch {
      updateDocTruth(doc.sourcePath, cfg);
      setTruthModalOpen(true);
    }
  };
  const pickUnifiedReferenceFile = async () => {
    if (!desktop) return;
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const picked = await open({
        multiple: false,
        filters: [
          {
            name: '参考真值文件 (HW_TRJ / POS / NMEA / LOG / SINEX / CSV)',
            extensions: ['ref', 'pos', 'nmea', 'gga', 'log', 'snx', 'SNX', 'gz', 'csv', 'txt'],
          },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      const file = Array.isArray(picked) ? picked[0] : picked;
      if (!file) return;
      await applyUnifiedReferenceFile(file);
    } catch (e) {
      message.error(String(e));
    }
  };
  const { ref: truthDropRef, dragging: truthDragging } = useFileDrop<HTMLDivElement>({
    priority: 30,
    accepts: (p) => /\.(ref|pos|nmea|gga|log|snx|snx\.gz|csv|txt)$/i.test(p),
    hint: '请拖入参考真值文件（.ref / .pos / .nmea / .log / .snx / .csv / .txt）',
    onDrop: async ([file]) => {
      await applyUnifiedReferenceFile(file);
    },
  });
  const cloneForAbComparison = () => {
    const baseStem = doc.name.replace(/\.opt$/i, '');
    const existingCount = documents.filter((d) => d.name.startsWith(baseStem)).length;
    const suffix = String.fromCharCode(65 + Math.min(25, existingCount));
    const curCase = (values.GNSS_CaseName || '').trim();
    const nextCase = curCase ? `${curCase}_${suffix}` : `Case${suffix}`;
    const clonedPath = 'findyou-draft:' + crypto.randomUUID();
    const clonedDoc: OptDocument = {
      sourcePath: clonedPath,
      name: `${baseStem}_${suffix}.opt`,
      text: patchOpt(doc.text, { GNSS_CaseName: nextCase }),
    };
    const nextList = documents.length ? [...documents, clonedDoc] : [doc, clonedDoc];
    setDocuments(nextList);
    if (activeDocTruth) {
      updateDocTruth(clonedPath, activeDocTruth);
    }
    setActive(nextList.length - 1);
    message.success(`已派生对照方案 ${clonedDoc.name}（CaseName=${nextCase}），可微调参数后一键对比`);
  };
  const batchTruthTargets = useMemo(() => {
    if (!desktop || !tasks.length || !results.length) return [];
    const byId = new Map(results.map((r) => [r.id, r]));
    const completed = tasks.filter((t) => t.resultId && byId.has(t.resultId));
    const singleCompleted = completed.length === 1;
    const out: { result: (typeof results)[number]; source: TruthSourceConfig; cacheKey: string }[] = [];
    for (const task of completed) {
      const res = byId.get(task.resultId!)!;
      let source: TruthSourceConfig | null = null;
      if (task.id && docTruthMap[`task:${task.id}`]) source = docTruthMap[`task:${task.id}`];
      else if (task.runOpt && docTruthMap[task.runOpt]) source = docTruthMap[task.runOpt];
      else {
        const refFile = res.analysisConfig?.GNSS_RefFile?.trim();
        if (refFile && refFile.toUpperCase() !== 'NONE') {
          source = {
            path: refFile,
            format: 'auto',
            customMapping: null,
            fallbackDateUtc: null,
            align: { ...DEFAULT_TRUTH_ALIGN },
          };
        } else if (singleCompleted && activeDocTruth) {
          source = activeDocTruth;
        }
      }
      if (!source || !res.epochs.length) continue;
      out.push({
        result: res,
        source,
        cacheKey: `${res.id}::${JSON.stringify(source)}::${res.epochs.length}`,
      });
    }
    return out;
  }, [desktop, tasks, results, docTruthMap, activeDocTruth]);

  useEffect(() => {
    if (!desktop || !batchTruthTargets.length) return;
    const missing = batchTruthTargets.filter((item) => !(item.cacheKey in batchTruthEvalCache));
    if (!missing.length) return;
    let cancelled = false;
    void Promise.all(
      missing.map(async ({ result: r, source, cacheKey }) => {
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
        try {
          const resp = await referenceTruthClient.evaluate({ source, weeks, tows, xs, ys, zs });
          return [cacheKey, resp] as const;
        } catch {
          return [cacheKey, null] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      setBatchTruthEvalCache((prev) => {
        const next = { ...prev };
        for (const [k, v] of entries) next[k] = v;
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [desktop, batchTruthTargets, batchTruthEvalCache]);

  const batchTruthEvals = useMemo(() => {
    const out: Record<string, EvaluateTruthResponse> = {};
    for (const item of batchTruthTargets) {
      const hit = batchTruthEvalCache[item.cacheKey];
      if (hit) out[item.result.id] = hit;
    }
    return out;
  }, [batchTruthTargets, batchTruthEvalCache]);

  const summaryRows = useMemo(
    () => buildBatchSummaryRows(tasks, results, igsStations, sinex, batchTruthEvals),
    [tasks, results, igsStations, sinex, batchTruthEvals],
  );
  const attentionRows = useMemo(() => summaryRows.filter((r) => r.isAttention), [summaryRows]);
  const filteredSummaryRows = useMemo(() => {
    const base = summaryFilter === 'attention' ? attentionRows : summaryRows;
    const q = summaryQuery.trim().toLowerCase();
    if (!q) return base;
    return base.filter((r) => r.name.toLowerCase().includes(q) || r.stationCode.toLowerCase().includes(q));
  }, [summaryRows, attentionRows, summaryFilter, summaryQuery]);
  const orderedSummaryIds = useMemo(() => {
    const rows = summarySort
      ? [...filteredSummaryRows].sort((a, b) => summarySort.direction * summarySorters[summarySort.key](a, b))
      : filteredSummaryRows;
    return rows.map((row) => row.resultId);
  }, [filteredSummaryRows, summarySort]);
  const summaryStats = useMemo(() => {
    if (!summaryRows.length) return null;
    const fixRates = summaryRows.map((r) => r.fixedRatePct).filter((v): v is number => v !== null);
    const avgFix = fixRates.length ? fixRates.reduce((a, b) => a + b, 0) / fixRates.length : null;
    const sortedH = summaryRows.map((r) => r.horizontal).sort((a, b) => a - b);
    const sortedU = summaryRows.map((r) => r.u).sort((a, b) => a - b);
    const mid = Math.floor(summaryRows.length / 2);
    return {
      avgFix,
      medianH: sortedH[mid] ?? 0,
      medianU: sortedU[mid] ?? 0,
    };
  }, [summaryRows]);
  const previewTask =
    tasks.find((t) => t.id === previewId) ||
    tasks.find((t) => t.status === 'running' && t.preview) ||
    tasks.find((t) => t.preview);
  const preview = previewId === 'closed' ? undefined : previewTask?.preview;
  useEffect(() => {
    if (desktop)
      workbenchEngine
        .info()
        .then((i) => {
          setInfo(i);
          setOutput(i.defaultOutput);
        })
        .catch((e) => setError(String(e)));
  }, [desktop]);
  const load = async (list: string[]) => {
    setBusy(true);
    try {
      const incoming: OptDocument[] = [];
      const batchLimit = capacity.postprocessRuns;
      for (let i = 0; i < list.length; i += batchLimit) {
        const part = await invoke<OptDocument[]>('import_opts', { paths: list.slice(i, i + batchLimit) });
        incoming.push(...part);
      }
      setDocuments((previous) => [
        ...previous,
        ...incoming.filter((n) => !previous.some((p) => p.sourcePath === n.sourcePath)),
      ]);
      const existing = documents.findIndex((d) => d.sourcePath === incoming[0]?.sourcePath);
      setActive(existing >= 0 ? existing : documents.length);
      message.success(`已导入 ${incoming.length} 个 .opt，保留算法参数`);
    } catch (e) {
      message.error(String(e));
    } finally {
      setBusy(false);
    }
  };
  const { ref: dropRef, dragging } = useOptDrop(async (paths) => {
    await load(paths);
  }, !busy);
  const removeTasks = async (ids: string[]) => {
    try {
      await workbenchEngine.dismissNative(ids);
      if (ids.includes(previewId)) setPreviewId('');
      message.success('已从队列移除，磁盘结果保留');
    } catch (e) {
      message.error(String(e));
    }
  };
  const openFolder = async (id: string) => {
    try {
      await workbenchEngine.openNativeFolder(id);
    } catch (e) {
      message.error(String(e));
    }
  };
  const importFiles = async () => {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const files = await open({ multiple: true, filters: [{ name: 'IPSPOS 配置', extensions: ['opt'] }] });
      if (files) await load(Array.isArray(files) ? files : [files]);
    } catch (e) {
      message.error(String(e));
    }
  };
  const pmode = values.GNSS_PMode || '2';
  const modeMeta = modeMetaByCode(pmode);
  const isDouble = isDoubleStationMode(pmode);
  const isPpp = isPppMode(pmode);
  const isPppRtk = isPppRtkMode(pmode);
  const isSpp = isSppMode(pmode);
  const productType = (values.GNSS_ProductType || values.GNSS_ProductFormat || 'SSR').toUpperCase();
  const isClas = ['CLAS', 'QZSS_CLAS', '4'].includes(productType);
  const inferredProductSource: 'precise' | 'replay' =
    values.GNSS_ProductFile || values.GNSS_BIASFile || values.GNSS_ATMOFile || values.GNSS_CLASGridFile || isClas
      ? 'replay'
      : 'precise';
  const productSource = productSourceOverride[doc.sourcePath] ?? inferredProductSource;
  const tiers = useMemo(() => tiersFromOpt(parseOpt(doc.text)), [doc.text]);
  const arDisabled = !modeMeta.usesAr || (isPpp && productSource === 'replay' && ['HAS', 'B2B'].includes(productType));
  const arDisabledReason = !modeMeta.usesAr
    ? `${modeMeta.label} 模式无需模糊度固定`
    : `${productType} 改正产品暂不启用相位模糊度固定`;

  const isSwitchKey = (key: string) => (BATCH_SYNC_SWITCH_KEYS as readonly string[]).includes(key);
  const patchMany = (changes: Record<string, string>) => {
    try {
      const text = patchOpt(doc.text, changes);
      const shouldSync = syncAllOpts && documents.length > 1 && Object.keys(changes).some(isSwitchKey);
      commit(text, shouldSync);
    } catch (e) {
      message.error(String(e));
    }
  };
  const change = (key: string, value: string) => {
    patchMany({ [key]: value });
  };
  const handleTierChange = (patch: Partial<SolverTiersValue>) => {
    const changes: Record<string, string> = {};
    if (patch.obsQuality) changes.GNSS_ObsQuality = patch.obsQuality;
    if (patch.dynamics) changes.GNSS_Dynamics = patch.dynamics;
    if (patch.domain) changes.GNSS_Domain = patch.domain;
    if (patch.environment) changes.GNSS_Environment = patch.environment;
    if (Object.keys(changes).length) patchMany(changes);
  };
  const handleSwitchProductSource = (next: 'precise' | 'replay') => {
    setProductSourceOverride((prev) => ({ ...prev, [doc.sourcePath]: next }));
    if (next === 'precise') {
      patchMany({
        GNSS_ProductFile: '',
        GNSS_BIASFile: '',
        GNSS_ATMOFile: '',
        GNSS_CLASGridFile: '',
      });
    } else {
      patchMany({
        GNSS_SP3File: '',
        GNSS_CLKFile: '',
        GNSS_BIAFile: '',
        GNSS_PolyFile: '',
        ...(!values.GNSS_ProductType ? { GNSS_ProductType: 'SSR' } : {}),
      });
    }
  };
  const autoFillFiles = async (rawPaths: string[]) => {
    if (!desktop || !rawPaths.length) return;
    try {
      const res = await workbenchEngine.classifyPostFiles(rawPaths, pmode);
      const assignedEntries = Object.entries(res.assigned);
      if (assignedEntries.length > 0) {
        const changes: Record<string, string> = { ...res.assigned };
        if (res.detectedProductType) changes.GNSS_ProductType = res.detectedProductType;
        if (res.detectedProductSource === 'replay') {
          setProductSourceOverride((prev) => ({ ...prev, [doc.sourcePath]: 'replay' }));
        } else if (res.detectedProductSource === 'precise') {
          setProductSourceOverride((prev) => ({ ...prev, [doc.sourcePath]: 'precise' }));
        }
        patchMany(changes);
        message.success(`已自动识别并填入 ${assignedEntries.length} 项输入文件`);
      } else {
        message.info('未在所选路径中识别到匹配的 GNSS 输入文件');
      }
      setUnmatchedFiles(res.unmatched);
    } catch (e) {
      message.error(String(e));
    }
  };
  const pickAutoFill = async (directory: boolean) => {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const picked = await open({ directory, multiple: !directory });
      if (!picked) return;
      await autoFillFiles(Array.isArray(picked) ? picked : [picked]);
    } catch (e) {
      message.error(String(e));
    }
  };
  const applySwitchesToAll = () => {
    if (documents.length < 2) return;
    try {
      setDocuments((ds) =>
        ds.map((d, i) => (i === active ? d : { ...d, text: syncBatchOptSwitches(d.text, doc.text) })),
      );
      message.success(`已将当前解算模式、系统、AR、四维档位与输出开关同步至全部 ${documents.length} 个配置`);
    } catch (e) {
      message.error(String(e));
    }
  };
  const fillBatchStationRefs = () => {
    const targets = documents.length ? documents : [doc];
    let matchedCount = 0;
    const updated = targets.map((item) => {
      const parsed = parseOpt(item.text);
      const found = matchStationReference([parsed.GNSS_RoveFile, item.name, item.sourcePath], igsStations, sinex);
      if (!found) return item;
      matchedCount++;
      return { ...item, text: patchOpt(item.text, { GNSS_RefPoss: formatReferenceXyz(found.xyz, 4) }) };
    });
    if (!matchedCount) {
      message.warning('未在当前配置中识别到匹配的 IGS / SINEX 测站标识');
      return;
    }
    if (documents.length) setDocuments(updated);
    else setDraft(updated[0]);
    message.success(`已为 ${matchedCount} / ${targets.length} 个配置自动填入测站参考坐标 GNSS_RefPoss`);
  };
  const importSinexForBatch = async () => {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const picked = await open({
        multiple: false,
        filters: [{ name: 'IGS SINEX 坐标解', extensions: ['snx', 'SNX', 'gz'] }],
      });
      const file = Array.isArray(picked) ? picked[0] : picked;
      if (!file) return;
      const cat = await loadSinexReferenceFile(file);
      message.success(`已载入 SINEX 真值 ${cat.fileName}（${cat.count} 个测站），汇总表与分析对比已同步生效`);
    } catch (e) {
      message.error(String(e));
    }
  };
  const jumpToAnalysis = (ids: string[]) => {
    const limited = ids.slice(0, capacity.comparisonResults);
    if (!limited.length) return;
    const sharedTruth = limited.map(resolveTruthForResult).find(Boolean) ?? null;
    if (onResults) onResults(limited, sharedTruth);
    else onResult(limited[0]);
  };
  const submit = async () => {
    setBusy(true);
    try {
      const inputs = documents.length ? documents : [doc];
      const prepared: OptDocument[] = [];
      const preparedTruths: (TruthSourceConfig | null)[] = [];
      for (const item of inputs) {
        const boundTruth = docTruthMap[item.sourcePath] ?? null;
        const ready = item.sourcePath.startsWith('findyou-draft:')
          ? await invoke<OptDocument>('create_post_document', { text: item.text })
          : item;
        prepared.push(ready);
        preparedTruths.push(boundTruth);
      }
      setDocuments(prepared);
      const taskIds = await workbenchEngine.submitNative(
        prepared.map((document) => ({
          document,
          outputDir: output,
          runMode: playback ? 'replay' : 'post',
          playbackSpeed: speed,
        })),
        concurrency,
      );
      setDocTruthMap((prev) => {
        const next = { ...prev };
        prepared.forEach((d, idx) => {
          const t = preparedTruths[idx];
          if (!t) return;
          next[d.sourcePath] = t;
          const tid = Array.isArray(taskIds) ? taskIds[idx] : undefined;
          if (tid) next[`task:${tid}`] = t;
        });
        saveDocTruthMap(next);
        return next;
      });
      message.success(`已提交 ${prepared.length} 个真实任务，并发上限 ${concurrency}`);
    } catch (e) {
      message.error(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="page native-page">
      {dragging && <div className="opt-drop-overlay">松开即可导入 OPT · 支持多个文件</div>}
      <PageHeading
        eyebrow="IPSPOS ENGINE"
        title="后处理"
        description="直接选择观测与产品，或导入多个 .opt，由独立 IPSPOS 进程执行真实解算。"
        actions={
          <Space>
            <Button
              onClick={() => {
                const next = {
                  sourcePath: 'findyou-draft:' + crypto.randomUUID(),
                  name: '手动配置.opt',
                  text: defaultOpt,
                };
                setDocuments((ds) => [...ds, next]);
                setActive(documents.length);
              }}
            >
              新建配置
            </Button>
            <Tag color={info ? 'success' : 'warning'}>
              {info ? `${info.version} · ${info.commit.slice(0, 8)}` : '引擎未连接'}
            </Tag>
            <Button icon={<UploadOutlined />} disabled={!desktop || busy} onClick={importFiles}>
              导入多个 OPT
            </Button>
          </Space>
        }
      />
      {!desktop && (
        <Alert
          type="info"
          showIcon
          title="真实解算在 桌面版运行"
          description="浏览器可预览界面；请打开 FINDU 桌面程序 导入本地 .opt 并调用 IPSPOS。"
          style={{ marginBottom: 16 }}
        />
      )}
      {error && <Alert type="error" showIcon title="引擎准备失败" description={error} style={{ marginBottom: 16 }} />}
      <div className="native-toolbar">
        <Input
          aria-label="OPT 路径列表"
          value={paths}
          onChange={(e) => setPaths(e.target.value)}
          placeholder="也可粘贴 .opt 绝对路径，多个路径用 | 分隔"
        />
        <Button
          disabled={!desktop || busy || !paths.trim()}
          onClick={() =>
            load(
              paths
                .split('|')
                .map((s) => s.trim())
                .filter(Boolean),
            )
          }
        >
          按路径导入
        </Button>
      </div>
      <div className="native-grid">
        <Panel
          title={`配置文件 · ${documents.length}`}
          extra={
            <Button
              type="text"
              size="small"
              disabled={!documents.length || busy}
              onClick={() => {
                setDocuments([]);
                setActive(0);
                setDraft({
                  sourcePath: 'findyou-draft:' + crypto.randomUUID(),
                  name: '手动配置.opt',
                  text: defaultOpt,
                });
              }}
            >
              清空
            </Button>
          }
        >
          <div className="opt-list">
            {documents.length ? (
              documents.map((d, i) => (
                <div
                  key={d.sourcePath}
                  role="button"
                  tabIndex={0}
                  className={`opt-item ${i === active ? 'selected' : ''}`}
                  onClick={() => setActive(i)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') setActive(i);
                  }}
                >
                  <div className="opt-item-head">
                    <strong title={d.name}>{d.name.replace(/\.opt$/i, '')}</strong>
                    <Tooltip title="移除此配置">
                      <button
                        type="button"
                        className="opt-item-remove"
                        aria-label={`移除 ${d.name}`}
                        disabled={busy}
                        onClick={(e) => {
                          e.stopPropagation();
                          setDocuments((ds) => {
                            const next = ds.filter((_, idx) => idx !== i);
                            if (next.length === 0) {
                              setActive(0);
                            } else if (i < active) {
                              setActive((cur) => Math.max(0, cur - 1));
                            } else if (i === active) {
                              setActive((cur) => Math.min(cur, next.length - 1));
                            }
                            return next;
                          });
                        }}
                      >
                        <CloseOutlined />
                      </button>
                    </Tooltip>
                  </div>
                  <small title={d.sourcePath}>
                    {d.sourcePath.startsWith('findyou-draft:') ? '手动配置 · 运行时保存副本' : d.sourcePath}
                  </small>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
                    {(() => {
                      const p = parseOpt(d.text);
                      const m = modeMetaByCode(p.GNSS_PMode || '2');
                      const tCfg = tiersFromOpt(p);
                      const dynLabel =
                        tCfg.dynamics === 'STATIC'
                          ? '静态'
                          : tCfg.dynamics === 'VEHICLE'
                            ? '车载'
                            : tCfg.dynamics === 'AGILE'
                              ? '高动态'
                              : tCfg.dynamics === 'SMOOTH'
                                ? '平顺'
                                : '';
                      const hasDynTruth = Boolean(docTruthMap[d.sourcePath]);
                      const hasStaticRef = Boolean(validReference(p.GNSS_RefPoss || ''));
                      return (
                        <>
                          <Tag style={{ margin: 0 }}>
                            {isDoubleStationMode(p.GNSS_PMode)
                              ? `${m.label} · 双站`
                              : isSppMode(p.GNSS_PMode)
                                ? 'SPP · 单点'
                                : p.GNSS_ProductFile
                                  ? `${m.label} · 仿实时回放`
                                  : `${m.label} · 精密产品`}
                          </Tag>
                          {dynLabel && (
                            <Tag bordered={false} style={{ margin: 0 }}>
                              {dynLabel}
                            </Tag>
                          )}
                          {hasDynTruth ? (
                            <Tag color="cyan" bordered={false} style={{ margin: 0 }}>
                              动态真值
                            </Tag>
                          ) : hasStaticRef ? (
                            <Tag color="blue" bordered={false} style={{ margin: 0 }}>
                              静态参考
                            </Tag>
                          ) : null}
                        </>
                      );
                    })()}
                  </div>
                </div>
              ))
            ) : (
              <div className="native-empty">
                右侧可直接配置文件
                <br />
                也可拖入多个 OPT 批量运行
              </div>
            )}
          </div>
          <div className="run-settings">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <label style={{ margin: 0 }}>逐历元播放</label>
              <Switch size="small" checked={playback} onChange={setPlayback} />
            </div>
            {playback && (
              <>
                <label>观测时间播放倍速</label>
                <Select
                  aria-label="回放倍速"
                  value={speed}
                  onChange={setSpeed}
                  options={[1, 10, 60, 600, 3600, 86400].map((v) => ({ value: v, label: `${v}×` }))}
                />
                <small>解算完成后按观测时间逐历元回放定位曲线，用于演示与过程复盘。</small>
              </>
            )}
            <label>并行任务数</label>
            <Select
              aria-label="并行任务数"
              value={concurrency}
              onChange={setConcurrency}
              options={Array.from({ length: capacity.postprocessRuns }, (_, i) => ({
                value: i + 1,
                label: `${i + 1} · ${i ? '独立进程并行' : '顺序执行'}`,
              }))}
            />
            <label>结果根目录</label>
            <PathInput
              field="真实结果根目录"
              label="结果根目录"
              directory
              compact
              value={output}
              onChange={setOutput}
              hint="当前工程 runtime/postprocess"
            />
            <small>每个任务创建独立 run-ID 子目录；不覆盖原数据与原 .opt。</small>
            <Button
              type="primary"
              size="large"
              icon={<PlayCircleOutlined />}
              block
              loading={busy}
              disabled={!desktop || !info}
              onClick={submit}
            >
              运行全部 {documents.length || 1} 个任务
            </Button>
          </div>
        </Panel>
        <div ref={dropRef} className={`post-editor ${dragging ? 'drag-active' : ''}`}>
          <Panel
            title={doc ? `解算配置 · ${doc.name.replace(/\.opt$/i, '')}` : '文件与解算配置'}
            extra={
              doc && (
                <Space size={8}>
                  <Tag color="blue" style={{ marginRight: 0 }}>
                    {modeMeta.label}
                  </Tag>
                  {onOpenLab && (
                    <Tooltip title="将该配置与参考真值直接送入实验台进行快照锚点与逐历元参数干预调试">
                      <Button
                        size="small"
                        type="primary"
                        ghost
                        icon={<ExperimentOutlined />}
                        onClick={() =>
                          onOpenLab({
                            optDocument: doc,
                            referenceXyz:
                              validReference(values.GNSS_RefPoss || '') ?? matchedActiveDocStation?.xyz ?? null,
                            referenceTruth: activeDocTruth,
                            label: doc.name,
                          })
                        }
                      >
                        送入实验台
                      </Button>
                    </Tooltip>
                  )}
                  <Tooltip title="克隆当前配置并自动递增 CaseName，快速建立 A/B 对照组">
                    <Button size="small" icon={<CopyOutlined />} onClick={cloneForAbComparison}>
                      派生对照
                    </Button>
                  </Tooltip>
                  <Button
                    size="small"
                    icon={<DownloadOutlined />}
                    onClick={async () => {
                      try {
                        await exportText(doc.name, doc.text, 'text/plain');
                      } catch (e) {
                        message.error(String(e));
                      }
                    }}
                  >
                    另存 OPT
                  </Button>
                </Space>
              )
            }
          >
            {doc ? (
              <div className="native-fields">
                {documents.length > 1 && (
                  <div className="batch-opt-sync-bar">
                    <Checkbox checked={syncAllOpts} onChange={(e) => setSyncAllOpts(e.target.checked)}>
                      修改算法参数时自动同步至全部 {documents.length} 个配置
                    </Checkbox>
                    <Space wrap size={6}>
                      <Button size="small" type="primary" ghost onClick={applySwitchesToAll}>
                        同步至全部 ({documents.length})
                      </Button>
                      <Button size="small" onClick={fillBatchStationRefs}>
                        自动填入各站参考坐标
                      </Button>
                    </Space>
                  </div>
                )}

                {/* 1. Core Solver Setup: 3 options + 4 tier sliders */}
                <section className="post-card">
                  <div className="post-card-head">
                    <div className="post-card-title">
                      <span className="section-kicker">SOLVER</span>
                      <h3>解算配置</h3>
                    </div>
                    <span style={{ fontSize: 12, color: 'var(--muted)' }}>{modeMeta.shortDesc}</span>
                  </div>

                  <div className="post-field-block">
                    <label>解算模式</label>
                    <SolverModePicker
                      value={pmode}
                      onChange={(nextMode) => {
                        const nextMeta = modeMetaByCode(nextMode);
                        patchMany({
                          GNSS_PMode: nextMode,
                          ...(!nextMeta.usesAr ? { GNSS_ARMode: '0' } : {}),
                        });
                      }}
                    />
                  </div>

                  <div className="post-core-grid">
                    <div className="post-field-block">
                      <label>卫星系统</label>
                      <SatSysPicker
                        format="opt"
                        value={values.GNSS_SatSYS}
                        onChange={(v) => change('GNSS_SatSYS', v)}
                      />
                    </div>
                    <div className="post-field-block">
                      <label>模糊度固定 (AR)</label>
                      <ArModePicker
                        value={values.GNSS_ARMode || '2'}
                        disabled={arDisabled}
                        disabledReason={arDisabledReason}
                        onChange={(v) => change('GNSS_ARMode', v)}
                      />
                    </div>
                  </div>

                  <div className="post-field-block">
                    <label>四维解算档位</label>
                    <SolverTierSliders value={tiers} onChange={handleTierChange} />
                  </div>
                </section>

                {/* 2. Simplified Mode-Aware File Inputs */}
                <section className="post-card">
                  <div className="post-card-head">
                    <div className="post-card-title">
                      <span className="section-kicker">INPUTS</span>
                      <h3>输入文件</h3>
                    </div>
                    <Space size={6}>
                      <Button
                        size="small"
                        icon={<FileAddOutlined />}
                        disabled={!desktop}
                        onClick={() => void pickAutoFill(false)}
                      >
                        选文件自动识别
                      </Button>
                      <Button
                        size="small"
                        icon={<FolderOpenOutlined />}
                        disabled={!desktop}
                        onClick={() => void pickAutoFill(true)}
                      >
                        选文件夹自动识别
                      </Button>
                    </Space>
                  </div>

                  <div className="post-smart-drop">
                    <span>
                      可拖入 <strong>.opt</strong> 载入整份配置，或直接把观测 / 星历 / 精密产品拖到下方对应槽位。
                    </span>
                    <Tag style={{ marginRight: 0 }}>
                      {isDouble
                        ? '双站相对定位'
                        : isSpp
                          ? '单站单点定位'
                          : isPppRtk
                            ? '区域增强 PPP-RTK'
                            : '单站精密定位'}
                    </Tag>
                  </div>

                  {unmatchedFiles.length > 0 && (
                    <Alert
                      type="warning"
                      showIcon
                      closable
                      onClose={() => setUnmatchedFiles([])}
                      title={`有 ${unmatchedFiles.length} 个文件未能自动归类，请手动拖入对应槽位`}
                      description={unmatchedFiles.slice(0, 4).join(' · ')}
                    />
                  )}

                  <div className="post-file-cards">
                    <div className="post-file-row">
                      <label>
                        <span>流动站观测</span>
                        {values.GNSS_RoveFile && <em>已配置</em>}
                      </label>
                      <PathInput
                        field="GNSS_RoveFile"
                        label="流动站观测"
                        hint="RINEX O 或 RTCM3 / Unicore 观测流"
                        compact
                        value={values.GNSS_RoveFile}
                        onChange={(v) => change('GNSS_RoveFile', v)}
                      />
                    </div>
                    {isDouble && (
                      <div className="post-file-row">
                        <label>
                          <span>基准站观测</span>
                          {values.GNSS_BaseFile && <em>已配置</em>}
                        </label>
                        <PathInput
                          field="GNSS_BaseFile"
                          label="基准站观测"
                          hint="基站 RINEX O 或观测流（RTD / RTK 必需）"
                          compact
                          value={values.GNSS_BaseFile}
                          onChange={(v) => change('GNSS_BaseFile', v)}
                        />
                      </div>
                    )}
                    <div className="post-file-row">
                      <label>
                        <span>广播星历</span>
                        {values.GNSS_NaviFile && <em>已配置</em>}
                      </label>
                      <PathInput
                        field="GNSS_NaviFile"
                        label="广播星历"
                        hint="RINEX N 混合广播星历或 RTCM3 星历流（仿实时可选）"
                        compact
                        value={values.GNSS_NaviFile}
                        onChange={(v) => change('GNSS_NaviFile', v)}
                      />
                    </div>
                  </div>

                  {isPpp && (
                    <>
                      <div className="post-product-bar">
                        <div className="post-product-switch" role="tablist" aria-label="精密改正来源">
                          <button
                            type="button"
                            role="tab"
                            aria-selected={productSource === 'precise'}
                            className={`post-product-tab ${productSource === 'precise' ? 'active' : ''}`}
                            onClick={() => handleSwitchProductSource('precise')}
                          >
                            精密产品文件
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={productSource === 'replay'}
                            className={`post-product-tab ${productSource === 'replay' ? 'active' : ''}`}
                            onClick={() => handleSwitchProductSource('replay')}
                          >
                            仿实时产品回放
                          </button>
                        </div>
                      </div>

                      {productSource === 'precise' ? (
                        <div className="post-file-cards">
                          <div className="post-file-row">
                            <label>
                              <span>精密轨道 (SP3)</span>
                              {values.GNSS_SP3File && <em>已配置</em>}
                            </label>
                            <PathInput
                              field="GNSS_SP3File"
                              label="精密轨道"
                              hint="SP3 轨道文件"
                              compact
                              value={values.GNSS_SP3File}
                              onChange={(v) => change('GNSS_SP3File', v)}
                            />
                          </div>
                          <div className="post-file-row">
                            <label>
                              <span>精密钟差 (CLK)</span>
                              {values.GNSS_CLKFile && <em>已配置</em>}
                            </label>
                            <PathInput
                              field="GNSS_CLKFile"
                              label="精密钟差"
                              hint="CLK 钟差文件"
                              compact
                              value={values.GNSS_CLKFile}
                              onChange={(v) => change('GNSS_CLKFile', v)}
                            />
                          </div>
                          <div className="post-file-row">
                            <label>
                              <span>精密偏差 (BIA/OSB){values.GNSS_ARMode !== '0' ? ' · AR 需要' : ' · 可选'}</span>
                              {values.GNSS_BIAFile && <em>已配置</em>}
                            </label>
                            <PathInput
                              field="GNSS_BIAFile"
                              label="精密偏差"
                              hint="Bias-SINEX OSB 偏差文件"
                              compact
                              value={values.GNSS_BIAFile}
                              onChange={(v) => change('GNSS_BIAFile', v)}
                            />
                          </div>
                          {isPppRtk && (
                            <div className="post-file-row">
                              <label>
                                <span>区域大气 POLY 文件（PPP-RTK）</span>
                                {values.GNSS_PolyFile && <em>已配置</em>}
                              </label>
                              <PathInput
                                field="GNSS_PolyFile"
                                label="POLY 大气文件"
                                hint="区域电离层/对流层多项式产品（.poly / .txt）"
                                compact
                                value={values.GNSS_PolyFile}
                                onChange={(v) => change('GNSS_PolyFile', v)}
                              />
                            </div>
                          )}
                        </div>
                      ) : (
                        <>
                          <div className="post-file-cards">
                            <div className="post-file-row">
                              <label>产品协议</label>
                              <Select
                                size="small"
                                aria-label="GNSS_ProductType"
                                value={productType}
                                onChange={(v) => {
                                  patchMany({
                                    GNSS_ProductType: v,
                                    ...(['HAS', 'B2B'].includes(v) ? { GNSS_ARMode: '0' } : {}),
                                    ...(v === 'CLAS' ? { GNSS_BIASFile: '', GNSS_ATMOFile: '' } : {}),
                                  });
                                }}
                                options={[
                                  { value: 'SSR', label: 'SSR (RTCM 精密改正流)' },
                                  { value: 'HAS', label: 'Galileo HAS' },
                                  { value: 'B2B', label: '北斗 PPP-B2b' },
                                  { value: 'MADOCA', label: 'QZSS MADOCA' },
                                  { value: 'CLAS', label: 'QZSS CLAS (L6 区域增强)' },
                                ]}
                              />
                            </div>
                            <div className="post-file-row">
                              <label>
                                <span>{isClas ? 'CLAS L6 产品文件' : '主改正回放流'}</span>
                                {values.GNSS_ProductFile && <em>已配置</em>}
                              </label>
                              <PathInput
                                field="GNSS_ProductFile"
                                label={isClas ? 'CLAS L6 文件' : '主产品回放流'}
                                hint={isClas ? 'CLAS L6 录制文件' : 'SSR / HAS / B2B / MADOCA 录制文件'}
                                compact
                                value={values.GNSS_ProductFile || values.GNSS_SSRFile}
                                onChange={(v) => change('GNSS_ProductFile', v)}
                              />
                            </div>
                            {!isClas && productType === 'SSR' && (
                              <div className="post-file-row">
                                <label>
                                  <span>独立偏差流（可选）</span>
                                  {values.GNSS_BIASFile && <em>已配置</em>}
                                </label>
                                <PathInput
                                  field="GNSS_BIASFile"
                                  label="独立偏差流"
                                  hint="独立 OSB 挂载点录制文件"
                                  compact
                                  value={values.GNSS_BIASFile}
                                  onChange={(v) => change('GNSS_BIASFile', v)}
                                />
                              </div>
                            )}
                            {isPppRtk && !isClas && (
                              <div className="post-file-row">
                                <label>
                                  <span>实时大气回放流（PPP-RTK）</span>
                                  {values.GNSS_ATMOFile && <em>已配置</em>}
                                </label>
                                <PathInput
                                  field="GNSS_ATMOFile"
                                  label="实时大气回放流"
                                  hint="RTCM 区域大气流（4073 ST12 等）"
                                  compact
                                  value={values.GNSS_ATMOFile}
                                  onChange={(v) => change('GNSS_ATMOFile', v)}
                                />
                              </div>
                            )}
                            {isClas && (
                              <>
                                <div className="post-file-row">
                                  <label>
                                    <span>CLAS 格网定义文件</span>
                                    {values.GNSS_CLASGridFile && <em>已配置</em>}
                                  </label>
                                  <PathInput
                                    field="GNSS_CLASGridFile"
                                    label="CLAS 格网"
                                    hint="clas_grid.def / .txt"
                                    compact
                                    value={values.GNSS_CLASGridFile}
                                    onChange={(v) => change('GNSS_CLASGridFile', v)}
                                  />
                                </div>
                                <div className="post-adv-grid" style={{ gridColumn: '1 / -1' }}>
                                  {[
                                    ['GNSS_CLASNetwork', '网络编号', 1, 31],
                                    ['GNSS_CLASWeek', 'GPS 周', 0, 9999],
                                    ['GNSS_CLASFirstTow', '首帧 TOW (s)', 0, 604799.999],
                                  ].map(([key, label, min, max]) => (
                                    <div key={String(key)} className="post-file-row">
                                      <label>{label}</label>
                                      <InputNumber
                                        size="small"
                                        style={{ width: '100%' }}
                                        aria-label={String(key)}
                                        min={Number(min)}
                                        max={Number(max)}
                                        value={values[String(key)] ? Number(values[String(key)]) : null}
                                        onChange={(v) => change(String(key), v === null ? '' : String(v))}
                                      />
                                    </div>
                                  ))}
                                </div>
                              </>
                            )}
                          </div>
                          {isPppRtk && isClas && (
                            <div className="post-atmo-note">
                              CLAS L6 产品已内置区域电离层与对流层改正，无需额外配置 POLY 或独立大气流。
                            </div>
                          )}
                        </>
                      )}
                    </>
                  )}

                  {/* Unified Reference Truth: Static ECEF/BLH Coordinates + Dynamic/SINEX Reference File */}
                  <div
                    ref={truthDropRef}
                    className={`post-file-row ${truthDragging ? 'drag-active' : ''}`}
                    style={{
                      paddingTop: 10,
                      marginTop: 4,
                      padding: truthDragging ? '10px 10px' : '10px 0 0 0',
                      borderRadius: truthDragging ? 8 : 0,
                      borderTop: truthDragging
                        ? '1px dashed rgba(94, 234, 212, 0.7)'
                        : '1px solid rgba(130, 160, 204, 0.14)',
                      border: truthDragging ? '1px dashed rgba(94, 234, 212, 0.7)' : undefined,
                      background: truthDragging ? 'rgba(56, 217, 169, 0.08)' : undefined,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                      transition: 'border-color 0.15s ease, background 0.15s ease',
                    }}
                  >
                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 6,
                      }}
                    >
                      <Space size={6}>
                        <span>
                          {truthDragging
                            ? '松开即可载入参考真值文件 (.ref / .pos / .snx / NMEA / Log)'
                            : '参考真值（静态坐标 / 动态轨迹文件，支持直接拖入）'}
                        </span>
                        {activeDocTruth && (
                          <Tag color="cyan" style={{ margin: 0 }}>
                            动态真值 · {TRUTH_FORMAT_LABELS[activeDocTruthSummary?.format ?? activeDocTruth.format]}
                          </Tag>
                        )}
                      </Space>
                      <Space size={6} wrap>
                        {matchedActiveDocStation && (
                          <Button
                            size="small"
                            type="link"
                            style={{ padding: 0, height: 'auto' }}
                            onClick={() => change('GNSS_RefPoss', formatReferenceXyz(matchedActiveDocStation.xyz, 4))}
                          >
                            填入 {matchedActiveDocStation.code}（
                            {matchedActiveDocStation.source === 'sinex' ? 'SINEX 真值' : 'IGS 站表'}）
                          </Button>
                        )}
                        <Button
                          size="small"
                          icon={<FolderOpenOutlined />}
                          disabled={!desktop}
                          onClick={() => void pickUnifiedReferenceFile()}
                        >
                          导入参考文件 (.ref / .pos / .snx / NMEA / Log)
                        </Button>
                        <Button
                          size="small"
                          type={activeDocTruth ? 'primary' : 'default'}
                          ghost={Boolean(activeDocTruth)}
                          icon={<AimOutlined />}
                          disabled={!desktop}
                          onClick={() => setTruthModalOpen(true)}
                        >
                          {activeDocTruth ? '动态真值设置' : '高级动态真值'}
                        </Button>
                      </Space>
                    </label>
                    <Input
                      size="small"
                      aria-label="GNSS_RefPoss"
                      value={values.GNSS_RefPoss || ''}
                      onChange={(e) => change('GNSS_RefPoss', e.target.value)}
                      placeholder="静态参考：粘贴 ECEF X, Y, Z (m) 或经纬高 Lat, Lon, H (deg, m)；动态实测可直接拖入或导入 .ref / .pos / NMEA / Log 文件"
                    />
                    {parsedBlhCandidate && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: '#79f2cc' }}>
                        <span>检测到经纬高 BLH ({parsedBlhCandidate.blh.map((v) => v.toFixed(4)).join(', ')})</span>
                        <Button
                          size="small"
                          type="link"
                          style={{ padding: 0, height: 'auto' }}
                          onClick={() => {
                            change('GNSS_RefPoss', formatReferenceXyz(parsedBlhCandidate.xyz, 4));
                            message.success('已按 WGS-84 换算为 ECEF XYZ 坐标');
                          }}
                        >
                          一键转为 ECEF XYZ
                        </Button>
                      </div>
                    )}
                    {activeDocTruth && (
                      <div className="rt-inline-banner" style={{ padding: '7px 10px' }}>
                        <div className="rt-inline-left" style={{ fontSize: 12 }}>
                          <AimOutlined style={{ color: '#38d9a9' }} />
                          <strong>{activeDocTruthSummary?.name ?? activeDocTruth.path.split(/[\\/]/).pop()}</strong>
                          {activeDocTruthSummary && (
                            <span style={{ color: '#9ab2d1' }}>
                              {activeDocTruthSummary.epochCount.toLocaleString()} 历元
                              {activeDocTruthSummary.rateHz ? ` · ${activeDocTruthSummary.rateHz} Hz` : ''}
                            </span>
                          )}
                          <Tag color="blue" style={{ margin: 0 }}>
                            {activeDocTruth.align.mode === 'interpolate' ? '门控插值' : '精确对齐'}
                          </Tag>
                          {activeDocTruthSummary?.leverArmApplied && activeDocTruthSummary.leverArmRfu && (
                            <Tooltip
                              title={`HW_TRJ 自动杆臂转换至 GNSS 天线中心：RFU (${activeDocTruthSummary.leverArmRfu.map((v) => v.toFixed(3)).join(', ')}) m`}
                            >
                              <Tag color="green" style={{ margin: 0 }}>
                                已转杆臂
                              </Tag>
                            </Tooltip>
                          )}
                          <Tooltip title="默认仅由 FINDU 用于分析对比与实验台精度评估，不改变引擎解算；勾选后同时写入 OPT 的 GNSS_RefFile">
                            <Checkbox
                              checked={values.GNSS_RefFile === activeDocTruth.path}
                              onChange={(e) => change('GNSS_RefFile', e.target.checked ? activeDocTruth.path : '')}
                            >
                              <span style={{ fontSize: 11.5 }}>同步写入 GNSS_RefFile</span>
                            </Checkbox>
                          </Tooltip>
                        </div>
                        <div className="rt-inline-actions">
                          <Button size="small" onClick={() => setTruthModalOpen(true)}>
                            对齐选项
                          </Button>
                          <Button
                            size="small"
                            danger
                            onClick={() => {
                              if (values.GNSS_RefFile === activeDocTruth.path) change('GNSS_RefFile', '');
                              updateDocTruth(doc.sourcePath, null);
                            }}
                          >
                            解除
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                </section>

                {/* 3. Unified Collapsed Advanced Options */}
                <Collapse
                  size="small"
                  items={[
                    {
                      key: 'advanced',
                      label: '高级选项（额外输出 · 时间窗 · 天线 / 引擎路径 · 完整 OPT）',
                      children: (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              flexWrap: 'wrap',
                              gap: 10,
                            }}
                          >
                            <Space wrap size={16}>
                              <Tag color="success" style={{ marginRight: 0 }}>
                                默认输出 Log=5
                              </Tag>
                              <Checkbox
                                checked={/^(ON|TRUE|1)$/i.test(values.GNSS_bOutputNMEA || 'OFF')}
                                onChange={(e) => change('GNSS_bOutputNMEA', e.target.checked ? 'ON' : 'OFF')}
                              >
                                NMEA ($GNGGA)
                              </Checkbox>
                              <Checkbox
                                checked={/^(ON|TRUE|1)$/i.test(values.GNSS_bOutputULog || 'OFF')}
                                onChange={(e) =>
                                  patchMany({
                                    GNSS_bOutputULog: e.target.checked ? 'ON' : 'OFF',
                                    ...(e.target.checked ? { GNSS_ULogLevel: 'INFO', GNSS_ULogFileFilter: '' } : {}),
                                  })
                                }
                              >
                                ULog 诊断日志
                              </Checkbox>
                            </Space>
                          </div>

                          <div className="post-adv-grid">
                            <div className="post-file-row">
                              <label>采样间隔 (s)</label>
                              <Input
                                size="small"
                                value={values.GNSS_RoveSampleTime || ''}
                                onChange={(e) => change('GNSS_RoveSampleTime', e.target.value)}
                                placeholder="如 30.0 或 1.0"
                              />
                            </div>
                            <div className="post-file-row">
                              <label>算例标签 (CaseName)</label>
                              <Input
                                size="small"
                                value={values.GNSS_CaseName || ''}
                                onChange={(e) => change('GNSS_CaseName', e.target.value)}
                                placeholder="可选，仅字母数字 -_+"
                              />
                            </div>
                            <div className="post-file-row">
                              <label>剔除卫星 (PRN)</label>
                              <Input
                                size="small"
                                value={values.GNSS_ExcludedPrn || ''}
                                onChange={(e) => change('GNSS_ExcludedPrn', e.target.value)}
                                placeholder="逗号分隔，如 G01,C05"
                              />
                            </div>
                            <div className="post-file-row">
                              <label>起始 UTC 时间</label>
                              <Input
                                size="small"
                                value={values.GNSS_StartTime || ''}
                                onChange={(e) => change('GNSS_StartTime', e.target.value)}
                                placeholder="YYYY-MM-DD HH:MM:SS"
                              />
                            </div>
                            <div className="post-file-row">
                              <label>结束 UTC 时间</label>
                              <Input
                                size="small"
                                value={values.GNSS_EndTime || ''}
                                onChange={(e) => change('GNSS_EndTime', e.target.value)}
                                placeholder="YYYY-MM-DD HH:MM:SS"
                              />
                            </div>
                            {isDouble && (
                              <div className="post-file-row">
                                <label>基站 ECEF XYZ / m</label>
                                <Input
                                  size="small"
                                  aria-label="GNSS_BasePoss"
                                  value={values.GNSS_BaseXYZ || values.GNSS_BasePoss || ''}
                                  onChange={(e) => change('GNSS_BaseXYZ', e.target.value)}
                                  placeholder="留空沿用基站观测头坐标"
                                />
                              </div>
                            )}
                          </div>

                          <div className="post-file-cards">
                            {isPpp && (
                              <div className="post-file-row">
                                <label>
                                  <span>天线改正文件 (ATX)</span>
                                  <span style={{ color: 'var(--muted)', fontSize: 11 }}>留空用内置天线表</span>
                                </label>
                                <PathInput
                                  field="GNSS_ATXFile"
                                  label="天线模型"
                                  hint="可选 igs20.atx；留空自动使用引擎内置表"
                                  compact
                                  value={values.GNSS_ATXFile}
                                  onChange={(v) => change('GNSS_ATXFile', v)}
                                />
                              </div>
                            )}
                            <div className="post-file-row">
                              <label>相对路径根目录</label>
                              <PathInput
                                field="GNSS_FilePath"
                                label="相对路径根目录"
                                hint="导入 OPT 使用相对路径时的输入目录"
                                directory
                                compact
                                value={values.GNSS_FilePath}
                                onChange={(v) => change('GNSS_FilePath', v)}
                              />
                            </div>
                          </div>

                          <div className="post-file-row">
                            <label>完整 OPT 文本</label>
                            <Input.TextArea
                              aria-label="完整 OPT"
                              rows={10}
                              value={doc.text}
                              onChange={(e) => commit(e.target.value)}
                            />
                          </div>
                        </div>
                      ),
                    },
                  ]}
                />
              </div>
            ) : (
              <div className="native-empty">先导入 .opt，查看和编辑对应文件、产品及解算参数。</div>
            )}
          </Panel>
        </div>
      </div>
      <Panel
        title="真实处理队列"
        extra={
          <Space>
            <span className="subtle">并发 {concurrency}</span>
            <Button
              size="small"
              disabled={!tasks.some((t) => !['queued', 'running'].includes(t.status))}
              onClick={() =>
                removeTasks(tasks.filter((t) => !['queued', 'running'].includes(t.status)).map((t) => t.id))
              }
            >
              清除已结束
            </Button>
          </Space>
        }
      >
        <Table<Task>
          rowKey="id"
          size="small"
          pagination={{ pageSize: 6, hideOnSinglePage: true }}
          dataSource={tasks}
          locale={{ emptyText: '尚未创建真实任务' }}
          scroll={{ x: 900 }}
          columns={[
            {
              title: '配置',
              dataIndex: 'name',
              render: (n: string, t) => (
                <div className="task-cell">
                  <strong title={n}>{n.replace(/\.opt\b/gi, '')}</strong>
                  <small>
                    {t.id.slice(0, 8)} · {t.request.config.intervalSec}s · {t.elapsedSec?.toFixed(1)}s 用时
                  </small>
                </div>
              ),
            },
            {
              title: '状态',
              render: (_, t) => (
                <>
                  <Tag color={statusColors[t.status]}>{statusText[t.status]}</Tag>
                  {t.status === 'failed' && t.error ? (
                    <Tooltip title={t.error}>
                      <small
                        className="subtle"
                        style={{
                          maxWidth: 220,
                          display: 'inline-block',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          verticalAlign: 'middle',
                        }}
                      >
                        {t.error.split('\n')[0]}
                      </small>
                    </Tooltip>
                  ) : t.phase && t.phase !== t.status ? (
                    <small className="subtle">{phaseNames[t.phase]}</small>
                  ) : null}
                </>
              ),
            },
            {
              title: '进度',
              width: 140,
              render: (_, t) => (
                <Progress
                  size="small"
                  percent={Math.floor(t.progress)}
                  status={t.status === 'failed' ? 'exception' : t.status === 'succeeded' ? 'success' : 'normal'}
                />
              ),
            },
            {
              title: '操作',
              width: 330,
              render: (_, t) => (
                <Space wrap>
                  {['queued', 'running'].includes(t.status) && (
                    <Button type="link" danger size="small" onClick={() => workbenchEngine.cancelTask(t.id)}>
                      取消
                    </Button>
                  )}
                  {t.preview && (
                    <Button type="link" size="small" onClick={() => setPreviewId(t.id)}>
                      监看
                    </Button>
                  )}
                  {t.resultId && (
                    <Button
                      type="link"
                      size="small"
                      onClick={() =>
                        onResult(
                          t.resultId!,
                          tasks.flatMap((task) => (task.resultId ? [task.resultId] : [])),
                          resolveTruthForResult(t.resultId!),
                        )
                      }
                    >
                      查看结果
                    </Button>
                  )}
                  <Button type="link" size="small" onClick={() => openFolder(t.id)}>
                    打开目录
                  </Button>
                  {!['queued', 'running'].includes(t.status) && (
                    <Button type="link" size="small" onClick={() => removeTasks([t.id])}>
                      移除
                    </Button>
                  )}
                </Space>
              ),
            },
          ]}
          expandable={{
            expandedRowRender: (t) => (
              <div className="task-detail">
                <p>配置副本：{t.runOpt}</p>
                <p>结果目录：{t.request.outputDir}</p>
                <p>
                  开始：{t.startedAt || '等待'} · 结束：{t.finishedAt || '运行中'}
                </p>
                {t.error && <Alert type="error" showIcon title={t.error} />}
              </div>
            ),
          }}
        />
      </Panel>
      {summaryRows.length > 0 && (
        <Panel
          title={`批量解算结果精度汇总 · ${summaryRows.length} 项`}
          extra={
            <Space wrap>
              <Button size="small" disabled={!desktop} onClick={importSinexForBatch}>
                导入 SINEX 真值 (.snx)
              </Button>
              {sinex && (
                <Tag closable color="cyan" onClose={() => clearSinexReference()}>
                  SINEX: {sinex.fileName} ({sinex.count}站)
                </Tag>
              )}
              <Button
                size="small"
                icon={<DownloadOutlined />}
                onClick={async () => {
                  try {
                    if (
                      await exportText(
                        'findyou-batch-summary.csv',
                        batchSummaryCsv(filteredSummaryRows),
                        'text/csv;charset=utf-8',
                      )
                    ) {
                      message.success('批量汇总指标已导出');
                    }
                  } catch (e) {
                    message.error(String(e));
                  }
                }}
              >
                导出汇总 CSV
              </Button>
            </Space>
          }
        >
          {summaryStats && (
            <div className="batch-summary-kpis">
              <div>
                <span>完成测站 / 任务</span>
                <strong>{summaryRows.length}</strong>
              </div>
              <div>
                <span>平均固定率</span>
                <strong>{summaryStats.avgFix !== null ? `${summaryStats.avgFix.toFixed(1)}%` : 'AR 关闭'}</strong>
              </div>
              <div>
                <span>水平中位偏差</span>
                <strong>{summaryStats.medianH.toFixed(3)} m</strong>
              </div>
              <div>
                <span>高程中位偏差</span>
                <strong>{summaryStats.medianU.toFixed(3)} m</strong>
              </div>
              <div>
                <span>异常 / 低固定关注</span>
                <strong style={{ color: attentionRows.length ? '#f0a648' : '#58d8af' }}>
                  {attentionRows.length} 项
                </strong>
              </div>
            </div>
          )}
          <div className="batch-summary-toolbar">
            <Space wrap size={8}>
              <Segmented
                size="small"
                aria-label="汇总筛选"
                value={summaryFilter}
                onChange={(v) => setSummaryFilter(v as 'all' | 'attention')}
                options={[
                  { value: 'all', label: `全部结果 (${summaryRows.length})` },
                  { value: 'attention', label: `异常关注 (${attentionRows.length})` },
                ]}
              />
              <Input
                size="small"
                allowClear
                aria-label="搜索汇总测站"
                placeholder="搜索站名或任务名…"
                style={{ width: 180 }}
                value={summaryQuery}
                onChange={(e) => setSummaryQuery(e.target.value)}
              />
            </Space>
            <Space wrap size={6}>
              {summaryRows.length > 1 && (
                <>
                  <Button
                    size="small"
                    onClick={() => {
                      const worstFix = [...summaryRows]
                        .filter((r) => r.fixedRatePct !== null)
                        .sort((a, b) => (a.fixedRatePct ?? 100) - (b.fixedRatePct ?? 100))
                        .slice(0, capacity.comparisonResults)
                        .map((r) => r.resultId);
                      if (worstFix.length) jumpToAnalysis(worstFix);
                    }}
                  >
                    看固定率最低前 {Math.min(capacity.comparisonResults, summaryRows.length)} 站
                  </Button>
                  <Button
                    size="small"
                    onClick={() => {
                      const worstErr = [...summaryRows]
                        .sort((a, b) => b.spatial - a.spatial)
                        .slice(0, capacity.comparisonResults)
                        .map((r) => r.resultId);
                      jumpToAnalysis(worstErr);
                    }}
                  >
                    看三维偏差最大前 {Math.min(capacity.comparisonResults, summaryRows.length)} 站
                  </Button>
                </>
              )}
              <Button
                size="small"
                type="primary"
                disabled={!selectedSummaryIds.length}
                onClick={() => jumpToAnalysis(selectedSummaryIds)}
              >
                对比已勾选 ({selectedSummaryIds.length} / {capacity.comparisonResults})
              </Button>
            </Space>
          </div>
          <Table<BatchSummaryRow>
            size="small"
            rowKey="resultId"
            pagination={{ pageSize: 10, hideOnSinglePage: true, showTotal: (t) => `共 ${t} 项结果` }}
            dataSource={filteredSummaryRows}
            onChange={(_, __, sorter, extra) => {
              if (extra.action !== 'sort') return;
              const current = Array.isArray(sorter) ? sorter[0] : sorter;
              const key = current?.columnKey as keyof typeof summarySorters | undefined;
              setSummarySort(
                key && current?.order ? { key, direction: current.order === 'ascend' ? 1 : -1 } : undefined,
              );
            }}
            scroll={{ x: 1040 }}
            rowSelection={{
              selectedRowKeys: selectedSummaryIds,
              preserveSelectedRowKeys: true,
              onChange: (keys) => {
                const next = keys.map(String);
                if (next.length > capacity.comparisonResults) {
                  message.warning(`分析对比同屏最多选择 ${capacity.comparisonResults} 个结果`);
                  setSelectedSummaryIds(next.slice(0, capacity.comparisonResults));
                } else {
                  setSelectedSummaryIds(next);
                }
              },
            }}
            columns={[
              {
                title: '任务 / 测站',
                width: 210,
                render: (_, r) => (
                  <div className="task-cell">
                    <strong title={r.name}>
                      {r.name}{' '}
                      {r.isAttention && (
                        <Tag color="warning" style={{ marginInlineStart: 4 }}>
                          关注
                        </Tag>
                      )}
                    </strong>
                    <small>
                      {r.stationCode} · {r.mode}
                    </small>
                  </div>
                ),
              },
              {
                title: '参考口径',
                width: 145,
                render: (_, r) => (
                  <span>
                    <Tag color={r.metricKind === 'RMS' ? 'blue' : 'default'}>{r.metricKind}</Tag>
                    <small className="subtle">{r.refLabel}</small>
                  </span>
                ),
              },
              {
                title: '固定率',
                key: 'fixedRate',
                width: 98,
                sorter: summarySorters.fixedRate,
                render: (_, r) =>
                  r.fixedRatePct !== null ? (
                    <span style={{ color: r.fixedRatePct < 85 ? '#f0a648' : '#58d8af', fontWeight: 600 }}>
                      {r.fixedRatePct.toFixed(1)}%
                    </span>
                  ) : (
                    <span className="subtle">AR 关</span>
                  ),
              },
              {
                title: '首固 TTFF',
                key: 'ttff',
                width: 92,
                sorter: summarySorters.ttff,
                render: (_, r) => (r.ttffSec !== null ? `${r.ttffSec.toFixed(0)} s` : '—'),
              },
              {
                title: 'E / m',
                key: 'east',
                width: 84,
                sorter: summarySorters.east,
                render: (_, r) => r.e.toFixed(3),
              },
              {
                title: 'N / m',
                key: 'north',
                width: 84,
                sorter: summarySorters.north,
                render: (_, r) => r.n.toFixed(3),
              },
              {
                title: 'U / m',
                key: 'up',
                width: 84,
                sorter: summarySorters.up,
                render: (_, r) => r.u.toFixed(3),
              },
              {
                title: '水平 / m',
                key: 'horizontal',
                width: 88,
                sorter: summarySorters.horizontal,
                render: (_, r) => r.horizontal.toFixed(3),
              },
              {
                title: '三维 / m',
                key: 'spatial',
                width: 88,
                sorter: summarySorters.spatial,
                render: (_, r) => <strong>{r.spatial.toFixed(3)}</strong>,
              },
              {
                title: '有效覆盖',
                key: 'coverage',
                width: 90,
                sorter: summarySorters.coverage,
                render: (_, r) => `${r.coveragePct.toFixed(1)}%`,
              },
              {
                title: '操作',
                width: 80,
                fixed: 'right',
                render: (_, r) => (
                  <Button
                    type="link"
                    size="small"
                    onClick={() => onResult(r.resultId, orderedSummaryIds, resolveTruthForResult(r.resultId))}
                  >
                    详情
                  </Button>
                ),
              },
            ]}
          />
          <div className="chart-note">
            已绑定动态参考真值（.ref / .pos / NMEA / Log）、配置 GNSS_RefPoss 或自动匹配到 SINEX / IGS
            测站坐标时按逐历元真实参考计算 RMS，否则按相对均值计算 STD。勾选最多 {capacity.comparisonResults}{' '}
            个测站可一键跳入「分析对比」查看定位曲线与诊断。
          </div>
        </Panel>
      )}
      {preview && (
        <Panel
          title={`真实历元监看 · ${previewTask?.name}`}
          extra={
            <Space>
              <Tag color="success">
                {phaseNames[previewTask?.phase || '']} · 最近 {preview.epochs.length} 历元
              </Tag>
              <Button
                size="small"
                onClick={() => {
                  setPreviewId('closed');
                }}
              >
                关闭监看
              </Button>
            </Space>
          }
        >
          <EnuChart epochs={preview.epochs} height={240} referenceXyz={preview.referenceXyz} runId={previewTask?.id} />
          <div className="chart-note">
            相对首个有效定位的 ENU（m），非绝对定位误差；UTC
            时间。运行中按实际计算进度更新，开启逐历元播放时按观测时间展示。
          </div>
        </Panel>
      )}
      <ReferenceTruthModal
        open={truthModalOpen}
        title={`后处理动态真值 · ${doc.name.replace(/\.opt$/i, '')}`}
        initialConfig={activeDocTruth}
        onCancel={() => setTruthModalOpen(false)}
        onApply={(cfg, sum) => {
          setTruthSummaries((prev) => ({ ...prev, [cfg.path]: sum }));
          updateDocTruth(doc.sourcePath, cfg);
          setTruthModalOpen(false);
          message.success(`已绑定动态真值 ${sum.name}，分析对比与实验台将自动继承`);
        }}
        onClear={() => {
          if (activeDocTruth && values.GNSS_RefFile === activeDocTruth.path) change('GNSS_RefFile', '');
          updateDocTruth(doc.sourcePath, null);
          setTruthModalOpen(false);
          message.info('已解除当前配置的动态参考真值');
        }}
      />
    </div>
  );
}
