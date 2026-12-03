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
  Table,
  Tag,
  Tooltip,
  Progress,
  Segmented,
} from 'antd';
import { PlayCircleOutlined, UploadOutlined, DownloadOutlined } from '@ant-design/icons';
import type { EngineInfo, OptDocument, Task } from '../../contracts';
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
import { useOptDrop } from '../services/opt-drop';
import defaultOpt from '../../resources/templates/post-default.opt?raw';
import { PageHeading, Panel } from '../components/common';
import { PathInput } from '../components/PathInput';
import { fieldsForMode, isRtkMode } from '../services/input-schema';

const outputs = [
  ['GNSS_bOutputNMEA', 'NMEA 定位'],
  ['GNSS_bOutputLOG', 'GNSS Log=5'],
  ['GNSS_bOutputULog', 'ULog 诊断'],
  ['GNSS_bOutputAccuracy', 'Accuracy 评估'],
];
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
  documents,
  setDocuments,
}: {
  onResult: (id: string, order?: string[]) => void;
  onResults?: (ids: string[]) => void;
  documents: OptDocument[];
  setDocuments: Dispatch<SetStateAction<OptDocument[]>>;
}) {
  const [active, setActive] = useState(0);
  const [paths, setPaths] = useState('');
  const [output, setOutput] = useState('');
  const [mode, setMode] = useState<'post' | 'replay'>('post');
  const [speed, setSpeed] = useState(3600);
  const [concurrency, setConcurrency] = useState(defaultPostprocessConcurrency);
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState<EngineInfo>();
  const [error, setError] = useState('');
  const [previewId, setPreviewId] = useState('');
  const [syncAllOpts, setSyncAllOpts] = useState(false);
  const [summaryFilter, setSummaryFilter] = useState<'all' | 'attention'>('all');
  const [summaryQuery, setSummaryQuery] = useState('');
  const [summarySort, setSummarySort] = useState<{ key: keyof typeof summarySorters; direction: number }>();
  const [selectedSummaryIds, setSelectedSummaryIds] = useState<string[]>([]);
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
  const summaryRows = useMemo(
    () => buildBatchSummaryRows(tasks, results, igsStations, sinex),
    [tasks, results, igsStations, sinex],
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
  const rtk = isRtkMode(values.GNSS_PMode);
  const isSwitchKey = (key: string) => (BATCH_SYNC_SWITCH_KEYS as readonly string[]).includes(key);
  const change = (key: string, value: string) => {
    try {
      const text = patchOpt(doc.text, {
        [key]: value,
        ...(key === 'GNSS_DCBFile' ? { GNSS_bUseDCB: value.trim() ? 'ON' : 'OFF' } : {}),
      });
      commit(text, syncAllOpts && documents.length > 1 && isSwitchKey(key));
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
      message.success(`已将当前解算模式、AR 与输出开关同步至全部 ${documents.length} 个配置，各站独立观测路径保持不变`);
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
    if (onResults) onResults(limited);
    else onResult(limited[0]);
  };
  const submit = async () => {
    setBusy(true);
    try {
      const inputs = documents.length ? documents : [doc];
      const prepared: OptDocument[] = [];
      for (const item of inputs)
        prepared.push(
          item.sourcePath.startsWith('findyou-draft:')
            ? await invoke<OptDocument>('create_post_document', { text: item.text })
            : item,
        );
      setDocuments(prepared);
      await workbenchEngine.submitNative(
        prepared.map((document) => ({ document, outputDir: output, runMode: mode, playbackSpeed: speed })),
        concurrency,
      );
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
                <button
                  key={d.sourcePath}
                  className={`opt-item ${i === active ? 'selected' : ''}`}
                  onClick={() => setActive(i)}
                >
                  <strong title={d.name}>{d.name.replace(/\.opt$/i, '')}</strong>
                  <small title={d.sourcePath}>
                    {d.sourcePath.startsWith('findyou-draft:') ? '手动配置 · 运行时保存副本' : d.sourcePath}
                  </small>
                  <Tag>
                    {isRtkMode(parseOpt(d.text).GNSS_PMode)
                      ? 'RTK / 双站观测'
                      : parseOpt(d.text).GNSS_ProductFile
                        ? 'RTCM / SSR 回放'
                        : 'RINEX / 精密产品'}
                  </Tag>
                </button>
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
            <label>运行方式</label>
            <Segmented
              block
              value={mode}
              onChange={(v) => setMode(v as 'post' | 'replay')}
              options={[
                { value: 'post', label: '后处理' },
                { value: 'replay', label: '仿实时回放' },
              ]}
            />
            {mode === 'replay' && (
              <>
                <label>观测时间倍速</label>
                <Select
                  aria-label="回放倍速"
                  value={speed}
                  onChange={setSpeed}
                  options={[1, 10, 60, 600, 3600, 86400].map((v) => ({ value: v, label: `${v}×` }))}
                />
                <small>先执行同一 IPSPOS 解算，再按真实历元时间播放；不是在线 Ntrip。</small>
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
              运行全部 {documents.length || 1} 个 OPT
            </Button>
          </div>
        </Panel>
        <div ref={dropRef} className={`post-editor ${dragging ? 'drag-active' : ''}`}>
          <Panel
            title={doc ? `编辑配置 · ${doc.name}` : '文件与产品配置'}
            extra={
              doc && (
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
              )
            }
          >
            {doc ? (
              <div className="native-fields">
                <div className="config-mode-intro">
                  <span className="section-kicker">SOLVER SETUP</span>
                  <strong>{rtk ? 'RTK 双站解算' : 'PPP 精密单点定位'}</strong>
                  <span>{rtk ? '配置双站观测与广播星历' : '配置观测、精密产品与天线模型'}</span>
                </div>
                <Alert type="info" showIcon title="拖入 OPT 载入完整配置；将文件拖到对应路径卡片即可设置输入。" />
                {documents.length > 1 && (
                  <div className="batch-opt-sync-bar">
                    <Checkbox checked={syncAllOpts} onChange={(e) => setSyncAllOpts(e.target.checked)}>
                      修改模式/AR/输出开关时自动同步至全部 {documents.length} 个配置
                    </Checkbox>
                    <Space wrap size={6}>
                      <Button size="small" type="primary" ghost onClick={applySwitchesToAll}>
                        同步当前开关至全部 ({documents.length})
                      </Button>
                      <Button size="small" onClick={fillBatchStationRefs}>
                        自动填入各站参考坐标
                      </Button>
                    </Space>
                  </div>
                )}
                <div className="native-solver-controls">
                  <div>
                    <label>解算类型 · GNSS_PMode</label>
                    <Select
                      aria-label="后处理解算类型"
                      value={values.GNSS_PMode || '3'}
                      onChange={(v) => change('GNSS_PMode', v)}
                      options={[
                        { value: '2', label: 'PPP 动态' },
                        { value: '3', label: 'PPP 静态' },
                        { value: '6', label: 'RTK 动态' },
                        { value: '7', label: 'RTK 静态' },
                        { value: '8', label: 'RTK 移动基线' },
                      ]}
                    />
                  </div>
                  <div>
                    <label>模糊度模式 · GNSS_ARMode</label>
                    <Select
                      aria-label="后处理 AR 模式"
                      value={values.GNSS_ARMode || '0'}
                      onChange={(v) => change('GNSS_ARMode', v)}
                      options={[
                        { value: '0', label: '0 · 关闭 AR' },
                        { value: '1', label: '1 · 单历元' },
                        { value: '2', label: '2 · 连续' },
                        { value: '3', label: '3 · 固定保持' },
                      ]}
                    />
                  </div>
                  {!rtk && (
                    <>
                      <div>
                        <label>区域电离层增强 · GNSS_bUsePPPRTKIono</label>
                        <Select
                          aria-label="后处理区域电离层增强"
                          value={/^(ON|TRUE|1)$/i.test(values.GNSS_bUsePPPRTKIono || '') ? 'ON' : 'OFF'}
                          onChange={(v) =>
                            commit(
                              patchOpt(doc.text, {
                                GNSS_bUsePPPRTKIono: v,
                                ...(v === 'ON' ? { GNSS_PPPRTKIonoWeight: '4', GNSS_bUsePPPOSB: 'ON' } : {}),
                              }),
                              syncAllOpts && documents.length > 1,
                            )
                          }
                          options={[
                            { value: 'OFF', label: 'OFF · 关闭' },
                            { value: 'ON', label: 'ON · 开启' },
                          ]}
                        />
                      </div>
                      <div>
                        <label>区域对流层增强 · GNSS_bUsePPPRTKTrop</label>
                        <Select
                          aria-label="后处理区域对流层增强"
                          value={/^(ON|TRUE|1)$/i.test(values.GNSS_bUsePPPRTKTrop || '') ? 'ON' : 'OFF'}
                          onChange={(v) => change('GNSS_bUsePPPRTKTrop', v)}
                          options={[
                            { value: 'OFF', label: 'OFF · 关闭' },
                            { value: 'ON', label: 'ON · 开启' },
                          ]}
                        />
                      </div>
                    </>
                  )}
                </div>
                {(['observation', 'products', 'reference'] as const)
                  .filter((group) => group !== 'products' || !rtk)
                  .map((group) => (
                    <section className="input-section" key={group}>
                      <header>
                        <div>
                          <span className="section-kicker">
                            {group === 'observation'
                              ? 'OBSERVATIONS'
                              : group === 'products'
                                ? 'PRECISE PRODUCTS'
                                : 'REFERENCE'}
                          </span>
                          <h3>
                            {group === 'observation'
                              ? rtk
                                ? '流动站与基站'
                                : '观测与广播星历'
                              : group === 'products'
                                ? '精密产品与天线'
                                : '参考数据'}
                          </h3>
                        </div>
                        <Tag>
                          {group === 'observation'
                            ? rtk
                              ? 'RTK · 双站'
                              : 'PPP · 单站'
                            : group === 'products'
                              ? 'PPP'
                              : '可选'}
                        </Tag>
                      </header>
                      <div className="native-file-grid">
                        {fieldsForMode(values.GNSS_PMode)
                          .filter((f) => f.group === group)
                          .map((f) => (
                            <div key={f.key}>
                              <label>{f.label}</label>
                              <PathInput
                                field={f.key}
                                label={f.label}
                                hint={f.hint}
                                value={values[f.key]}
                                onChange={(v) => change(f.key, v)}
                              />
                            </div>
                          ))}
                      </div>
                    </section>
                  ))}
                {!rtk && (
                  <Collapse
                    size="small"
                    items={[
                      {
                        key: 'augmentation',
                        label: '产品回放 / PPP-RTK',
                        children: (
                          <div className="native-file-grid">
                            <div>
                              <label>产品类型</label>
                              <Select
                                aria-label="GNSS_ProductType"
                                value={values.GNSS_ProductType || values.GNSS_ProductFormat || 'SSR'}
                                onChange={(v) => change('GNSS_ProductType', v)}
                                options={['SSR', 'HAS', 'B2B', 'CLAS'].map((value) => ({ value, label: value }))}
                              />
                            </div>
                            {['CLAS', 'QZSS_CLAS', '4'].includes(
                              values.GNSS_ProductType || values.GNSS_ProductFormat || '',
                            ) && (
                              <>
                                <PathInput
                                  field="GNSS_ProductFile"
                                  label="CLAS L6 文件"
                                  value={values.GNSS_ProductFile || values.GNSS_SSRFile}
                                  onChange={(v) => change('GNSS_ProductFile', v)}
                                />
                                <PathInput
                                  field="GNSS_CLASGridFile"
                                  label="CLAS 格网"
                                  value={values.GNSS_CLASGridFile}
                                  onChange={(v) => change('GNSS_CLASGridFile', v)}
                                />
                                {[
                                  ['GNSS_CLASNetwork', '网络编号', 1, 31],
                                  ['GNSS_CLASWeek', 'GPS 周', 0, 9999],
                                  ['GNSS_CLASFirstTow', '首帧 TOW / 秒', 0, 604799.999],
                                ].map(([key, label, min, max]) => (
                                  <div key={String(key)}>
                                    <label>{label}</label>
                                    <InputNumber
                                      aria-label={String(key)}
                                      min={Number(min)}
                                      max={Number(max)}
                                      value={values[String(key)] ? Number(values[String(key)]) : null}
                                      onChange={(v) => change(String(key), v === null ? '' : String(v))}
                                    />
                                  </div>
                                ))}
                              </>
                            )}
                            {[
                              ['GNSS_bUsePPPRTKIono', '电离层增强'],
                              ['GNSS_bUsePPPRTKTrop', '对流层增强'],
                            ].map(([key, label]) => (
                              <Checkbox
                                key={key}
                                checked={values[key] === 'ON'}
                                onChange={(e) =>
                                  commit(
                                    patchOpt(doc.text, {
                                      [key]: e.target.checked ? 'ON' : 'OFF',
                                      ...(key === 'GNSS_bUsePPPRTKIono' && e.target.checked
                                        ? { GNSS_PPPRTKIonoWeight: '4', GNSS_bUsePPPOSB: 'ON' }
                                        : {}),
                                    }),
                                  )
                                }
                              >
                                {label}
                              </Checkbox>
                            ))}
                            <div>
                              <label>结果方案名 / CaseName</label>
                              <Input
                                value={values.GNSS_CaseName || ''}
                                onChange={(e) => change('GNSS_CaseName', e.target.value)}
                              />
                            </div>
                            <Alert
                              type="info"
                              title="CLAS 使用 L6 产品回放文件；不可同时配置外部 SP3、CLK、BIA 或独立偏差回放。配置错误会在启动前指出。"
                            />
                          </div>
                        ),
                      },
                    ]}
                  />
                )}
                {rtk && (
                  <div className="native-reference">
                    <label>基站 ECEF XYZ / m（可选）</label>
                    <Input
                      aria-label="GNSS_BasePoss"
                      value={values.GNSS_BasePoss || ''}
                      onChange={(e) => change('GNSS_BasePoss', e.target.value)}
                      placeholder="X, Y, Z；留空沿用观测文件中的基站坐标"
                    />
                  </div>
                )}
                <Collapse
                  className="input-advanced"
                  items={[
                    {
                      key: 'inputs',
                      label: '相对路径与录制流输入',
                      children: (
                        <div className="native-file-grid">
                          {fieldsForMode(values.GNSS_PMode)
                            .filter(
                              (f) =>
                                f.group === 'advanced' &&
                                (f.key !== 'GNSS_ProductFile' ||
                                  !['CLAS', 'QZSS_CLAS', '4'].includes(
                                    values.GNSS_ProductType || values.GNSS_ProductFormat || '',
                                  )),
                            )
                            .map((f) => (
                              <div key={f.key}>
                                <label>{f.label}</label>
                                <PathInput
                                  field={f.key}
                                  label={f.label}
                                  hint={f.hint}
                                  directory={f.directory}
                                  value={values[f.key]}
                                  onChange={(v) => change(f.key, v)}
                                />
                              </div>
                            ))}
                        </div>
                      ),
                    },
                  ]}
                />

                <div className="native-reference">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <label style={{ margin: 0 }}>参考 ECEF XYZ / m（GNSS_RefPoss，可选）</label>
                    {matchedActiveDocStation && (
                      <Button
                        size="small"
                        type="link"
                        onClick={() => change('GNSS_RefPoss', formatReferenceXyz(matchedActiveDocStation.xyz, 4))}
                      >
                        填入 {matchedActiveDocStation.code} 坐标（
                        {matchedActiveDocStation.source === 'sinex' ? 'SINEX 真值' : 'IGS 站表'}）
                      </Button>
                    )}
                  </div>
                  <Input
                    aria-label="GNSS_RefPoss"
                    value={values.GNSS_RefPoss || ''}
                    onChange={(e) => change('GNSS_RefPoss', e.target.value)}
                    placeholder="X, Y, Z；留空时图表相对首个有效定位，不代表绝对精度"
                  />
                </div>
                <div className="native-output-grid">
                  {outputs.map(([key, label]) => (
                    <Checkbox
                      key={key}
                      checked={/^(ON|TRUE|1)$/i.test(
                        values[key] ||
                          (
                            { GNSS_bOutputNMEA: 'ON', GNSS_bOutputLOG: 'ON', GNSS_bOutputAccuracy: 'ON' } as Record<
                              string,
                              string
                            >
                          )[key] ||
                          'OFF',
                      )}
                      onChange={(e) => change(key, e.target.checked ? 'ON' : 'OFF')}
                    >
                      {label}
                    </Checkbox>
                  ))}
                </div>
                <div className="native-log-controls">
                  <div>
                    <label>ULog 级别</label>
                    <Select
                      value={values.GNSS_ULogLevel || 'DEBUG'}
                      onChange={(v) => change('GNSS_ULogLevel', v)}
                      options={['TRACE', 'DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL'].map((value) => ({ value }))}
                    />
                  </div>
                  <div>
                    <label>ULog 文件过滤</label>
                    <Input
                      aria-label="GNSS_ULogFileFilter"
                      value={values.GNSS_ULogFileFilter || ''}
                      onChange={(e) => change('GNSS_ULogFileFilter', e.target.value)}
                    />
                  </div>
                </div>
                <div className="config-summary">
                  <div>
                    <span>模式 GNSS_PMode</span>
                    <strong>
                      {
                        (
                          {
                            '2': 'PPP 动态',
                            '3': 'PPP 静态',
                            '6': 'RTK 动态',
                            '7': 'RTK 静态',
                            '8': 'RTK 移动基线',
                          } as Record<string, string>
                        )[values.GNSS_PMode]
                      }{' '}
                      ({values.GNSS_PMode})
                    </strong>
                  </div>
                  <div>
                    <span>采样间隔</span>
                    <strong>{values.GNSS_RoveSampleTime || '引擎默认'} s</strong>
                  </div>
                  <div>
                    <span>AR 模式</span>
                    <strong>{values.GNSS_ARMode || '引擎默认'}</strong>
                  </div>
                </div>
                {!/^(ON|TRUE|1)$/i.test(values.GNSS_bOutputLOG || 'OFF') && (
                  <Alert
                    type="warning"
                    showIcon
                    title="GNSS Log 关闭时不生成本轮支持的 Log=5 曲线；原始输出开关仍按配置执行。"
                  />
                )}
                <Collapse
                  size="small"
                  items={[
                    {
                      key: 'text',
                      label: '完整 OPT / 算法参数（高级）',
                      children: (
                        <Input.TextArea
                          aria-label="完整 OPT"
                          rows={12}
                          value={doc.text}
                          onChange={(e) => commit(e.target.value)}
                        />
                      ),
                    },
                  ]}
                />
              </div>
            ) : (
              <div className="native-empty">先导入 .opt，查看和编辑对应文件、产品及输出选项。</div>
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
                  <Button type="link" size="small" onClick={() => onResult(r.resultId, orderedSummaryIds)}>
                    详情
                  </Button>
                ),
              },
            ]}
          />
          <div className="chart-note">
            已配置 GNSS_RefPoss 或自动匹配到 SINEX / IGS 测站坐标时按真实参考计算 RMS，否则按相对均值计算 STD。勾选最多{' '}
            {capacity.comparisonResults} 个测站可一键跳入「分析对比」查看定位曲线与诊断。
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
            相对首个有效定位的 ENU（m），非绝对定位误差；UTC 时间。运行中按实际计算进度更新，仿实时阶段按观测时间播放。
          </div>
        </Panel>
      )}
    </div>
  );
}
