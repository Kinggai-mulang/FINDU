import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Alert, App, Button, Dropdown, Modal, Segmented, Space, Switch, Tag, Tooltip } from 'antd';
import {
  CloudDownloadOutlined,
  DownOutlined,
  DownloadOutlined,
  FolderOpenOutlined,
  PlusOutlined,
  UpOutlined,
} from '@ant-design/icons';
import type { BiasComparison, ComparisonOutcome, ProductComparison } from '../../contracts';
import { fileColors } from '../components/chart-data';
import { NoData, PageHeading, Panel } from '../components/common';
import { InputEditor } from '../components/InputEditor';
import { ComparisonFailures, InputNotice } from '../components/InputNotice';
import { SatellitePicker } from '../components/SatellitePicker';
import { biasCsv } from '../services/bias-compare';
import {
  autoGroupProductFiles,
  emptySet,
  inputsComputeKey,
  orbitClockProblem,
  problem,
  testName,
  toBiasSet,
  toProductSet,
  useInputs,
  type InputSet,
} from '../services/compare-inputs';
import { expandDropped, exportText, isDesktop, pickPath } from '../services/files';
import { useFileDrop } from '../services/file-drop';
import { workbenchEngine } from '../services/native-engine';
import { comparisonCsv, comparisonReportMarkdown } from '../services/product-compare';
import { setExcluded } from '../services/satellite-select';
import { palette } from '../theme';
import { BiasResults } from './BiasCompare';
import { ProductResults } from './ProductCompare';
import '../product-compare.css';

const MAX_TESTS = 8;
type Section = 'orbit' | 'bias';
type Failure = { section: string; name: string; error: string };

interface DownloadJobItem {
  id: string;
  name: string;
  status: string;
  createdAt: string;
  scanDir: string;
}

function summarizeSetCount(set: InputSet): string {
  const parts = [
    set.sp3.length ? `${set.sp3.length} SP3` : '',
    set.clk.length ? `${set.clk.length} CLK` : '',
    set.bia.length ? `${set.bia.length} BIA` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(' / ') : '空';
}

/**
 * Product comparison: one reference and up to eight products, each with whatever BIA, SP3 and CLK files it has.
 * Supports `.gz` archives, pure-CLK clock-only comparison, common-sample intersection, rename-safe updates,
 * auto-grouped folder import, and direct import from completed FINDU download jobs.
 */
interface CompareProps {
  incomingCompare?: { paths: string[]; label: string } | null;
  onConsumeIncomingCompare?: () => void;
}

export default function Compare({ incomingCompare, onConsumeIncomingCompare }: CompareProps = {}) {
  const { message } = App.useApp();
  const [inputs, update] = useInputs();
  const { reference, tests } = inputs;
  const [referenceRevision, resetReference] = useState(0);
  const [testsRevision, resetTests] = useState(0);
  const [busy, setBusy] = useState(false);
  const [orbit, setOrbit] = useState<ProductComparison[]>([]);
  const [bias, setBias] = useState<BiasComparison[]>([]);
  const [failures, setFailures] = useState<Failure[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [section, setSection] = useState<Section>('orbit');
  const [convertLevel, setConvertLevel] = useState(0);
  const [exclude, setExclude] = useState<string[]>([]);
  const [compared, setCompared] = useState(false);
  const [commonSamples, setCommonSamples] = useState(false);
  const [inputsCollapsed, setInputsCollapsed] = useState(false);
  const [splitBdsOrbit, setSplitBdsOrbit] = useState(true);
  const [downloadModalOpen, setDownloadModalOpen] = useState(false);
  const [downloadJobs, setDownloadJobs] = useState<DownloadJobItem[]>([]);
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [catalog, setCatalog] = useState<{ satellites: string[]; classes: Record<string, string> }>({
    satellites: [],
    classes: {},
  });

  // Track which test index produced each orbit/bias result so renaming a product updates labels in place.
  const orbitSourceIdxRef = useRef<number[]>([]);
  const biasSourceIdxRef = useRef<number[]>([]);

  useEffect(() => {
    if (isDesktop())
      void workbenchEngine
        .info()
        .then((info) => setConvertLevel(info.capabilities?.product_convert ?? 0))
        .catch(() => setConvertLevel(0));
  }, []);

  const noOrbit = orbitClockProblem(inputs);
  const noBias = problem(inputs, 'bia');
  const computeKey = useMemo(() => inputsComputeKey(inputs), [inputs]);
  const latest = useRef(0);

  // Reset results ONLY when files or comparison options change — renaming a product preserves results!
  useEffect(() => {
    latest.current++;
    setOrbit([]);
    setBias([]);
    setFailures([]);
    setErrors([]);
    setCompared(false);
    setBusy(false);
    setCatalog({ satellites: [], classes: {} });
    setExclude([]);
    setInputsCollapsed(false);
    orbitSourceIdxRef.current = [];
    biasSourceIdxRef.current = [];
  }, [computeKey]);

  // Sync display names in-place when the user renames a product after comparing.
  const nameKey = tests.map((t, i) => testName(t, i)).join('\0');
  useEffect(() => {
    if (!compared) return;
    setOrbit((prev) =>
      prev.map((item, k) => {
        const idx = orbitSourceIdxRef.current[k];
        if (idx === undefined || !tests[idx]) return item;
        const nextName = testName(tests[idx], idx);
        return item.name === nextName ? item : { ...item, name: nextName };
      }),
    );
    setBias((prev) =>
      prev.map((item, k) => {
        const idx = biasSourceIdxRef.current[k];
        if (idx === undefined || !tests[idx]) return item;
        const nextName = testName(tests[idx], idx);
        return item.name === nextName ? item : { ...item, name: nextName };
      }),
    );
  }, [compared, nameKey, tests]);

  const run = async (quiet = false, overrideCommon?: boolean) => {
    const useCommon = overrideCommon ?? commonSamples;
    const ticket = ++latest.current;
    setBusy(true);
    setErrors([]);
    setFailures([]);
    const refHasOrbit = reference.sp3.length > 0;
    const refHasClock = reference.clk.length > 0;
    const orbitPairs = tests.flatMap((t, i) =>
      (refHasOrbit && t.sp3.length) || (refHasClock && t.clk.length)
        ? [{ idx: i, payload: { ...toProductSet(t), name: testName(t, i) } }]
        : [],
    );
    const biasPairs = tests.flatMap((t, i) =>
      t.bia.length ? [{ idx: i, payload: { ...toBiasSet(t), name: testName(t, i) } }] : [],
    );
    const [orbitOut, biasOut] = await Promise.allSettled([
      noOrbit
        ? Promise.resolve(undefined)
        : invoke<ComparisonOutcome<ProductComparison>>('compare_products', {
            request: {
              reference: toProductSet(reference),
              tests: orbitPairs.map((p) => p.payload),
              exclude,
              commonSamples: useCommon,
            },
          }),
      noBias
        ? Promise.resolve(undefined)
        : invoke<ComparisonOutcome<BiasComparison>>('compare_biases', {
            request: { reference: toBiasSet(reference), tests: biasPairs.map((p) => p.payload), exclude },
          }),
    ]);
    if (ticket !== latest.current) return;
    const failed: Failure[] = [];
    const problems: string[] = [];
    const take = <T,>(out: PromiseSettledResult<ComparisonOutcome<T> | undefined>, label: string): T[] => {
      if (out.status === 'rejected') {
        problems.push(`${label}：${String(out.reason)}`);
        return [];
      }
      failed.push(...(out.value?.failures ?? []).map((f) => ({ section: label, ...f })));
      return out.value?.results ?? [];
    };
    const orbitResults = take(orbitOut, '轨道和钟差');
    const biasResults = take(biasOut, '偏差');

    // Record index mapping for rename-safe updates.
    const failedOrbitNames = new Set(failed.filter((f) => f.section === '轨道和钟差').map((f) => f.name));
    orbitSourceIdxRef.current = orbitPairs.filter((p) => !failedOrbitNames.has(p.payload.name)).map((p) => p.idx);
    const failedBiasNames = new Set(failed.filter((f) => f.section === '偏差').map((f) => f.name));
    biasSourceIdxRef.current = biasPairs.filter((p) => !failedBiasNames.has(p.payload.name)).map((p) => p.idx);

    const returnedSatellites = [
      ...orbitResults.flatMap((r) => r.candidates),
      ...biasResults.flatMap((r) => r.satellites),
    ];
    setCatalog((previous) => ({
      satellites: [...new Set([...previous.satellites, ...returnedSatellites])].sort(),
      classes: Object.assign(
        {},
        Object.fromEntries(Object.entries(previous.classes).filter(([sat]) => !returnedSatellites.includes(sat))),
        ...orbitResults.map((r) => r.orbitClasses),
        ...biasResults.map((r) => r.orbitClasses),
      ),
    }));
    setOrbit(orbitResults);
    setBias(biasResults);
    setFailures(failed);
    setErrors(problems);
    setCompared(true);
    setSection((current) => {
      if (!orbitResults.length && biasResults.length) return 'bias';
      if (!biasResults.length && orbitResults.length) return 'orbit';
      return current;
    });
    if (!quiet && (orbitResults.length > 0 || biasResults.length > 0)) {
      setInputsCollapsed(true);
    }
    setBusy(false);
    if (quiet) return;
    if (failed.length || problems.length) message.warning('有产品没能对比，原因见下方');
    else
      message.success(
        `已完成对比：${[
          noOrbit ? '' : `轨道钟差 ${orbitResults.length} 组`,
          noBias ? '' : `偏差 ${biasResults.length} 组`,
        ]
          .filter(Boolean)
          .join('、')}`,
      );
  };

  // Changing the satellite selection recomputes after a short pause, once a comparison has been made.
  const runLatest = useRef(run);
  runLatest.current = run;
  const done = useRef(false);
  done.current = compared;
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (!done.current) return;
    const timer = setTimeout(() => void runLatest.current(true), 500);
    return () => clearTimeout(timer);
  }, [exclude]);

  const applyAutoGroupedPaths = async (rawPaths: string[], sourceLabel: string) => {
    const expanded = await expandDropped(rawPaths);
    const { groups } = autoGroupProductFiles(expanded, MAX_TESTS + 1);
    if (groups.length === 0) {
      message.warning(`${sourceLabel}中未找到可识别的 .SP3 / .CLK / .BIA 文件（支持 .gz）`);
      return;
    }
    if (groups.length === 1) {
      const only = groups[0];
      update((all) => {
        const refEmpty = all.reference.sp3.length + all.reference.clk.length + all.reference.bia.length === 0;
        if (refEmpty) {
          return { ...all, reference: { ...only, name: only.name || '参考产品' } };
        }
        const testsTrimmed = all.tests.filter((t) => t.sp3.length + t.clk.length + t.bia.length > 0);
        return { ...all, tests: [...testsTrimmed.slice(0, MAX_TESTS - 1), only] };
      });
      message.success(`已从${sourceLabel}导入 1 组产品（${only.name}）`);
      return;
    }
    const [refGroup, ...testGroups] = groups;
    resetReference((n) => n + 1);
    resetTests((n) => n + 1);
    update(() => ({
      reference: { ...refGroup, name: refGroup.name || '参考产品' },
      tests: testGroups.slice(0, MAX_TESTS),
    }));
    setInputsCollapsed(false);
    message.success(`已自动拆分为 1 组参考（${refGroup.name}）+ ${Math.min(testGroups.length, MAX_TESTS)} 组对比产品`);
  };

  const applyAutoGroupedPathsRef = useRef(applyAutoGroupedPaths);
  applyAutoGroupedPathsRef.current = applyAutoGroupedPaths;
  useEffect(() => {
    if (!incomingCompare) return;
    onConsumeIncomingCompare?.();
    void applyAutoGroupedPathsRef.current(incomingCompare.paths, incomingCompare.label);
  }, [incomingCompare, onConsumeIncomingCompare]);

  const handleAutoGroupFolder = async () => {
    const dir = await pickPath(true, '选择包含多中心产品（SP3 / CLK / BIA）的目录');
    if (!dir) return;
    await applyAutoGroupedPaths([dir], '所选目录');
  };

  const openDownloadImport = async () => {
    setDownloadModalOpen(true);
    setLoadingJobs(true);
    try {
      const raw =
        (await invoke<
          {
            job?: { id?: string; name?: string; status?: string; createdAt?: string; directory?: string };
            manifest?: { archiveRoot?: string; sharedProductsRoot?: string };
          }[]
        >('product_jobs')) ?? [];
      const items: DownloadJobItem[] = raw
        .filter((entry) => entry.job?.id && entry.job?.directory)
        .map((entry) => ({
          id: entry.job!.id!,
          name: entry.job!.name || entry.job!.id!,
          status: entry.job!.status || '',
          createdAt: entry.job!.createdAt || '',
          scanDir: entry.manifest?.sharedProductsRoot || entry.manifest?.archiveRoot || entry.job!.directory!,
        }))
        .slice(0, 20);
      setDownloadJobs(items);
    } catch (e) {
      message.error(`读取下载任务失败：${String(e)}`);
      setDownloadJobs([]);
    } finally {
      setLoadingJobs(false);
    }
  };

  const candidates = catalog.satellites;
  const flagged = [
    ...new Set([
      ...orbit.flatMap((r) => r.satellites.filter((s) => s.outlier).map((s) => s.sat)),
      ...bias.flatMap((r) => r.items.filter((i) => i.outlier).map((i) => i.sat)),
    ]),
  ].sort();
  const classes = catalog.classes;
  const excluded = orbit[0]?.excluded ?? bias[0]?.excluded ?? [];
  const detectedSign = (index: number) => {
    const name = testName(tests[index], index);
    return tests[index].bia.length && tests.filter((t, i) => testName(t, i) === name).length === 1
      ? bias.find((r) => r.name === name)?.sign
      : undefined;
  };

  const { ref: pageRef } = useFileDrop<HTMLDivElement>({
    accepts: () => true,
    multiple: true,
    onDrop: () => void message.warning('请把文件拖到“参考产品”或某个“对比产品”的框里'),
    hint: '',
    priority: 1,
  });

  const shown: Section = section === 'orbit' && !orbit.length && bias.length ? 'bias' : section;
  const empty = (why: string) => (
    <NoData
      text={
        busy
          ? '正在对比…'
          : candidates.length > 0 && candidates.every((s) => exclude.includes(s))
            ? '已剔除全部卫星，请在上方“卫星筛选”中恢复卫星'
            : why || '选好产品后点击“开始对比”'
      }
    />
  );

  const exportMenuItems = [
    ...(orbit.length
      ? [
          {
            key: 'orbit-csv',
            label: '导出轨道与钟差 CSV',
            onClick: () => void exportText('product-comparison.csv', comparisonCsv(orbit), 'text/csv'),
          },
        ]
      : []),
    ...(bias.length
      ? [
          {
            key: 'bias-csv',
            label: '导出 OSB 偏差 CSV',
            onClick: () => void exportText('bias-comparison.csv', biasCsv(bias), 'text/csv'),
          },
        ]
      : []),
    ...(orbit.length || bias.length
      ? [
          {
            key: 'report-md',
            label: '导出综合质检报告 (Markdown)',
            onClick: () =>
              void exportText(
                'product-qc-report.md',
                comparisonReportMarkdown(orbit, bias, splitBdsOrbit),
                'text/markdown',
              ),
          },
        ]
      : []),
  ];

  const handleToggleCommon = (checked: boolean) => {
    setCommonSamples(checked);
    if (compared && !noOrbit) {
      void run(false, checked);
    }
  };

  return (
    <div ref={pageRef} className="page product-compare-page bias-compare-page">
      <PageHeading
        eyebrow="PRODUCT COMPARISON"
        title="产品对比"
        description="以一份最终产品为参考，核查轨道、钟差、SISRE 与码 / 相位偏差；支持 .gz 压缩文件、纯钟差对比及多组共同样本公平横评。"
        actions={
          <Space wrap>
            {tests.length >= 2 && (
              <Tooltip title="开启后，所有对比产品仅在共同有效卫星与共同历元交集上评估，消除缺数带来的幸存者偏差">
                <Space size={6} className="product-common-toggle">
                  <Switch size="small" checked={commonSamples} disabled={busy} onChange={handleToggleCommon} />
                  <span>共同样本交集</span>
                </Space>
              </Tooltip>
            )}
            <Dropdown menu={{ items: exportMenuItems }} disabled={busy || exportMenuItems.length === 0}>
              <Button icon={<DownloadOutlined />}>
                导出结果 <DownOutlined />
              </Button>
            </Dropdown>
            <Button
              type="primary"
              loading={busy}
              disabled={(!!noOrbit && !!noBias) || !isDesktop()}
              onClick={() => void run()}
            >
              开始对比
            </Button>
          </Space>
        }
      />

      {inputsCollapsed ? (
        <div className="product-summary-bar" data-testid="inputs-summary-bar">
          <div className="product-summary-chips">
            <Tag color="green" bordered={false}>
              参考：{reference.name || '参考产品'} ({summarizeSetCount(reference)})
            </Tag>
            <span className="chart-note">vs</span>
            {tests.map((t, i) => (
              <Tag key={i} bordered={false}>
                <span
                  className="product-dot"
                  style={{ background: fileColors[i % fileColors.length], marginRight: 5 }}
                />
                {testName(t, i)} ({summarizeSetCount(t)})
              </Tag>
            ))}
          </div>
          <Space size={6}>
            <Button size="small" icon={<DownOutlined />} onClick={() => setInputsCollapsed(false)}>
              展开编辑产品
            </Button>
          </Space>
        </div>
      ) : (
        <Panel
          title="选择产品"
          extra={
            <Space wrap>
              {isDesktop() && (
                <>
                  <Tooltip title="从「数据与下载」历史任务中一键导入已下载的多中心精密产品">
                    <Button size="small" icon={<CloudDownloadOutlined />} onClick={() => void openDownloadImport()}>
                      从下载任务导入
                    </Button>
                  </Tooltip>
                  <Tooltip title="选择一个含多分析中心产品的目录，自动按 WHU / COD / GFZ / IGS 拆分成参考与对比组">
                    <Button size="small" icon={<FolderOpenOutlined />} onClick={() => void handleAutoGroupFolder()}>
                      按目录自动拆组
                    </Button>
                  </Tooltip>
                </>
              )}
              <Button
                size="small"
                onClick={() => {
                  resetReference((n) => n + 1);
                  update((all) => ({ ...all, reference: emptySet('参考产品') }));
                }}
              >
                清空参考
              </Button>
              <Button
                size="small"
                onClick={() => {
                  resetTests((n) => n + 1);
                  update((all) => ({ ...all, tests: [emptySet('对比产品 1')] }));
                }}
              >
                清空对比
              </Button>
              {compared && (
                <Button size="small" icon={<UpOutlined />} onClick={() => setInputsCollapsed(true)}>
                  收起
                </Button>
              )}
              <Tag>最多 {MAX_TESTS} 组</Tag>
            </Space>
          }
        >
          <InputNotice inputs={inputs} />
          <div className="product-inputs">
            <InputEditor
              key={`reference-${referenceRevision}`}
              title="参考产品"
              set={reference}
              onChange={(change) => update((all) => ({ ...all, reference: change(all.reference) }))}
              accent={palette.success}
            />
            <div className="product-tests">
              {tests.map((t, i) => (
                <InputEditor
                  key={`${testsRevision}-${i}`}
                  test
                  title={`对比产品 ${i + 1}`}
                  set={t}
                  accent={fileColors[i % fileColors.length]}
                  converter={{ level: convertLevel }}
                  detected={detectedSign(i)}
                  orbitDecision={
                    tests.filter((x, k) => testName(x, k) === testName(t, i)).length === 1
                      ? orbit.find((r) => r.name === testName(t, i))?.orbitDecision
                      : undefined
                  }
                  onChange={(change) =>
                    update((all) => ({ ...all, tests: all.tests.map((x, k) => (k === i ? change(x) : x)) }))
                  }
                  onRemove={
                    tests.length > 1
                      ? () => update((all) => ({ ...all, tests: all.tests.filter((_, k) => k !== i) }))
                      : undefined
                  }
                />
              ))}
              {tests.length < MAX_TESTS && (
                <Button
                  icon={<PlusOutlined />}
                  onClick={() =>
                    update((all) => ({ ...all, tests: [...all.tests, emptySet(`对比产品 ${all.tests.length + 1}`)] }))
                  }
                >
                  添加对比产品
                </Button>
              )}
            </div>
          </div>
          <div className="chart-note" style={{ marginTop: 8 }}>
            支持直接拖入 .BIA / .SP3 / .CLK（含 .gz 压缩）或整个文件夹，支持纯 .CLK
            钟差对比及多天拼接；改名不会清空已有对比结果。
          </div>
        </Panel>
      )}

      {errors.length > 0 && (
        <Alert type="error" showIcon style={{ marginTop: 12 }} message="对比失败" description={errors.join('；')} />
      )}
      <ComparisonFailures failures={failures} />
      {candidates.length > 0 && (
        <div style={{ margin: '12px 0' }}>
          <SatellitePicker
            satellites={candidates}
            excluded={exclude}
            flagged={flagged}
            busy={busy}
            classes={classes}
            onChange={setExclude}
          />
        </div>
      )}
      <Panel
        title="对比结果"
        extra={
          orbit.length || bias.length ? (
            <Space size={6}>
              {commonSamples && orbit.length > 1 && <Tag color="cyan">共同样本交集</Tag>}
              <Tag>
                {orbit.length ? `轨道钟差 ${orbit.length} 组` : ''}
                {orbit.length && bias.length ? ' · ' : ''}
                {bias.length ? `偏差 ${bias.length} 组` : ''}
              </Tag>
            </Space>
          ) : undefined
        }
      >
        {orbit.length > 0 && bias.length > 0 && (
          <Segmented
            aria-label="对比内容"
            style={{ marginBottom: 12 }}
            value={section}
            onChange={(v) => setSection(v as Section)}
            options={[
              { value: 'orbit', label: '轨道与钟差' },
              { value: 'bias', label: '偏差' },
            ]}
          />
        )}
        {excluded.length > 0 && (orbit.length > 0 || bias.length > 0) && (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message={`下面的统计已剔除 ${excluded.length} 颗卫星：${excluded.join(' ')}`}
            action={
              <Button size="small" type="link" onClick={() => setExclude([])}>
                全部恢复
              </Button>
            }
          />
        )}
        {shown === 'orbit' ? (
          orbit.length ? (
            <ProductResults
              results={orbit}
              splitBdsOrbit={splitBdsOrbit}
              onSplitBdsOrbitChange={setSplitBdsOrbit}
              onExcludeSat={(sat) => setExclude((prev) => setExcluded(prev, [sat], true))}
              onExcludeAllOutliers={() => setExclude((prev) => setExcluded(prev, flagged, true))}
            />
          ) : (
            empty(noOrbit ? `轨道和钟差没有可比的内容：${noOrbit}` : '')
          )
        ) : bias.length ? (
          <BiasResults results={bias} />
        ) : (
          empty(noBias ? `偏差没有可比的内容：${noBias}` : '')
        )}
      </Panel>

      <Modal
        title="从「数据与下载」任务导入产品"
        open={downloadModalOpen}
        onCancel={() => setDownloadModalOpen(false)}
        footer={null}
        width={620}
      >
        {loadingJobs ? (
          <div className="chart-note">正在读取下载任务列表…</div>
        ) : downloadJobs.length === 0 ? (
          <div className="chart-note">暂无可用的历史下载任务。请先在「数据与下载」下载精密产品后再导入。</div>
        ) : (
          <div className="download-import-list">
            {downloadJobs.map((job) => (
              <div key={job.id} className="download-import-item">
                <div>
                  <strong>{job.name}</strong>
                  <div className="chart-note">
                    {job.status} · {job.scanDir}
                  </div>
                </div>
                <Button
                  size="small"
                  type="primary"
                  onClick={() => {
                    setDownloadModalOpen(false);
                    void applyAutoGroupedPaths([job.scanDir], `下载任务「${job.name}」`);
                  }}
                >
                  自动拆组导入
                </Button>
              </div>
            ))}
          </div>
        )}
      </Modal>
    </div>
  );
}
