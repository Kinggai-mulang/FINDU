/**
 * High-power on-demand modals for Surgical Lab (kept out of the main stage until invoked):
 *  1. LabSweepModal — Parallel per-satellite ablation ("find #1 culprit") + scale parameter sweep
 *  2. LabBranchCompareModal — Same-GPST-window multi-branch leaderboard
 *  3. LabUlogModal — Targeted windowed C-level ULOG capture (--trace-tow / --trace-filter) & quick search
 */
import { useEffect, useMemo, useState } from 'react';
import { App, Button, Input, Modal, Segmented, Space, Spin, Tag, Tooltip } from 'antd';
import {
  CopyOutlined,
  DownloadOutlined,
  FileSearchOutlined,
  FolderOpenOutlined,
  ForkOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import type {
  LabBranchData,
  LabBranchSummary,
  LabCaptureUlogResponse,
  LabCase,
  LabCommonComparison,
  LabPatchRule,
  LabSweepCandidate,
  LabSweepCandidateResult,
  LabTimelineEpoch,
} from '../../../contracts';
import { labClient } from '../../services/lab-client';
import { exportText } from '../../services/files';
import { buildTowRule, serializePatchRules } from '../../lab/patch';
import { computeCommonComparison, selectSafeAnchor } from '../../lab/causal';
import { isPppFamily } from '../../lab/registry';
import { simulateDemoBranch, type DemoScenarioId } from '../../lab/demo';

const SWEEP_SCALES = [0.25, 0.5, 2, 4, 10, 25, 100] as const;

interface LabSweepModalProps {
  open: boolean;
  onClose: () => void;
  activeCase: LabCase;
  activeBranch: LabBranchSummary;
  activeData: LabBranchData | null;
  epochs: LabTimelineEpoch[];
  playheadIdx: number;
  selectionRange: [number, number] | null;
  selectedSats: string[];
  isDemoCase: boolean;
  onAdoptRule: (rule: LabPatchRule, forkNewBranch: boolean) => void;
}

export function LabSweepModal({
  open,
  onClose,
  activeCase,
  activeBranch,
  activeData,
  epochs,
  playheadIdx,
  selectionRange,
  selectedSats,
  isDemoCase,
  onAdoptRule,
}: LabSweepModalProps) {
  const { message } = App.useApp();
  const [tab, setTab] = useState<'ablation' | 'scale'>('ablation');
  const [ablationAction, setAblationAction] = useState<'mask_obs' | 'mask_p' | 'ar_excl' | 'r_code'>('mask_obs');
  const [scaleAction, setScaleAction] = useState<'r_code' | 'r_ion' | 'q_scale'>('r_code');
  const [scaleQGroup, setScaleQGroup] = useState<'pos' | 'zwd' | 'ion'>('pos');
  const [running, setRunning] = useState(false);
  const [elapsedSec, setElapsedSec] = useState<number | null>(null);
  const [results, setResults] = useState<LabSweepCandidateResult[]>([]);

  const isPpp = isPppFamily(activeCase.mode);
  const hasAtmo = activeData?.hasAtmoNet ?? activeCase.hasAtmoProduct;

  const rangeInfo = useMemo(() => {
    if (!epochs.length) return null;
    const sIdx = selectionRange ? Math.max(0, Math.min(...selectionRange)) : Math.max(0, playheadIdx - 15);
    const eIdx = selectionRange
      ? Math.min(epochs.length - 1, Math.max(...selectionRange))
      : Math.min(epochs.length - 1, playheadIdx + 30);
    return {
      sIdx,
      eIdx,
      sEp: epochs[sIdx],
      eEp: epochs[eIdx],
    };
  }, [epochs, selectionRange, playheadIdx]);

  // Participating satellites inside the target window (ranked by suspect score so top 16 are covered first)
  const participatingSats = useMemo(() => {
    if (!activeData || !rangeInfo) return [];
    const { sIdx, eIdx } = rangeInfo;
    return activeData.satellites
      .filter((s) => {
        let used = 0;
        for (let i = sIdx; i <= eIdx && i < s.state.length; i++) {
          const st = s.state[i] ?? 0;
          if (st === 2 || st === 3 || st === 4 || (s.isBase[i] ?? 0) > 0) used++;
        }
        return used > 0;
      })
      .sort((a, b) => b.suspectScore - a.suspectScore || b.meanEl - a.meanEl)
      .slice(0, 16)
      .map((s) => s.sat);
  }, [activeData, rangeInfo]);

  const effectiveTargetSat = selectedSats[0] ?? participatingSats[0] ?? '';

  const runParallelSweep = async () => {
    if (!rangeInfo) {
      message.warning('当前窗口暂无探针历元');
      return;
    }
    const { sEp, eEp } = rangeInfo;
    let candidates: LabSweepCandidate[];
    if (tab === 'ablation') {
      if (!participatingSats.length) {
        message.warning('当前区间未检出参与解算的卫星');
        return;
      }
      candidates = participatingSats.map((sat) => {
        const rule =
          ablationAction === 'mask_obs'
            ? buildTowRule({ actionKey: 'mask_obs', value: sat, week: sEp.week, startTow: sEp.tow, endTow: eEp.tow })
            : ablationAction === 'mask_p'
              ? buildTowRule({
                  actionKey: 'mask_obs',
                  value: `${sat}:P`,
                  week: sEp.week,
                  startTow: sEp.tow,
                  endTow: eEp.tow,
                })
              : ablationAction === 'ar_excl'
                ? buildTowRule({
                    actionKey: 'ar_excl',
                    value: sat,
                    week: sEp.week,
                    startTow: sEp.tow,
                    endTow: eEp.tow,
                  })
                : buildTowRule({
                    actionKey: 'r_code',
                    value: `${sat}:25`,
                    week: sEp.week,
                    startTow: sEp.tow,
                    endTow: eEp.tow,
                  });
        const label =
          ablationAction === 'mask_obs'
            ? `屏蔽 ${sat}`
            : ablationAction === 'mask_p'
              ? `切伪距 ${sat}:P`
              : ablationAction === 'ar_excl'
                ? `仅踢AR ${sat}`
                : `码降权 ${sat}×25`;
        return { id: sat, label, rule };
      });
    } else {
      if (scaleAction !== 'q_scale' && !effectiveTargetSat) {
        message.warning('请先选中一颗卫星，或切换至 q_scale 过程噪声扫描');
        return;
      }
      const targetSats = selectedSats.length > 0 ? selectedSats : [effectiveTargetSat];
      candidates = SWEEP_SCALES.map((sc) => {
        const val = scaleAction === 'q_scale' ? `${scaleQGroup}:${sc}` : targetSats.map((s) => `${s}:${sc}`).join(',');
        const rule = buildTowRule({
          actionKey: scaleAction,
          value: val,
          week: sEp.week,
          startTow: sEp.tow,
          endTow: eEp.tow,
        });
        const label =
          scaleAction === 'q_scale'
            ? `q_scale ${scaleQGroup}×${sc}`
            : `${scaleAction} ${targetSats.length === 1 ? targetSats[0] : `${targetSats.length}星`}×${sc}`;
        return { id: `${scaleAction}_${sc}`, label, rule };
      });
    }

    // Choose safe ancestor anchor strictly before sEp.tow and stop shortly after eEp.tow (or next anchor B)
    const baseRules = activeBranch.isBaseline ? [] : activeBranch.rules;
    const probeRule = candidates[0]?.rule;
    const safeAnchorId = selectSafeAnchor({
      anchors: activeCase.anchors,
      branches: activeCase.branches,
      lineageOwnerBranchId: activeBranch.isBaseline ? 'baseline' : (activeBranch.parentId ?? 'baseline'),
      rules: probeRule ? [...baseRules, probeRule] : baseRules,
      fallbackEpoch: sEp,
      currentAnchorId: activeBranch.anchorId,
    }).anchorId;

    const nextAnchor = activeCase.anchors.find((a) => {
      const dt = (a.week - eEp.week) * 604800 + (a.tow - eEp.tow);
      return dt >= 5 && dt <= 180;
    });
    const baseline = activeCase.branches.find((b) => b.isBaseline);
    const evalEndTow = Math.min(baseline?.windowEndTow ?? eEp.tow + 45, nextAnchor ? nextAnchor.tow : eEp.tow + 45);

    setRunning(true);
    setResults([]);
    setElapsedSec(null);
    const t0 = performance.now();

    try {
      if (isDemoCase) {
        const scenario = activeCase.id as DemoScenarioId;
        const baseAnc = activeCase.anchors.find((a) => a.id === safeAnchorId);
        const startEp = baseAnc ? Math.max(0, baseAnc.ep - 1) : 0;
        const refEval = simulateDemoBranch(scenario, activeBranch.id, 1, baseRules, startEp);
        const items: LabSweepCandidateResult[] = candidates.map((c) => {
          const ev = simulateDemoBranch(scenario, `sw-${c.id}`, 1, [...baseRules, c.rule], startEp);
          const cmp = computeCommonComparison(ev.data, refEval.data);
          return {
            id: c.id,
            label: c.label,
            rule: c.rule,
            status: 'ok',
            elapsedSec: 0.02,
            matchedEpochs: cmp.matchedEpochs,
            baseMetrics: cmp.compareMetrics,
            candidateMetrics: cmp.activeMetrics,
            deltaFixedRatePct: cmp.activeMetrics.fixedRatePct - cmp.compareMetrics.fixedRatePct,
            deltaRatioMedian:
              cmp.activeMetrics.medianRatio != null && cmp.compareMetrics.medianRatio != null
                ? cmp.activeMetrics.medianRatio - cmp.compareMetrics.medianRatio
                : null,
            deltaRmsLMm:
              cmp.activeMetrics.rmsL != null && cmp.compareMetrics.rmsL != null
                ? (cmp.activeMetrics.rmsL - cmp.compareMetrics.rmsL) * 1000
                : null,
            deltaEnu3dCm:
              cmp.activeMetrics.enuRms3d != null && cmp.compareMetrics.enuRms3d != null
                ? (cmp.activeMetrics.enuRms3d - cmp.compareMetrics.enuRms3d) * 100
                : null,
          };
        });
        items.sort(
          (a, b) =>
            b.deltaFixedRatePct - a.deltaFixedRatePct || (b.deltaRatioMedian ?? -999) - (a.deltaRatioMedian ?? -999),
        );
        setResults(items);
        setElapsedSec((performance.now() - t0) / 1000);
        return;
      }

      const resp = await labClient.runSweep({
        caseId: activeCase.id,
        branchId: activeBranch.id,
        anchorId: safeAnchorId,
        baseRules,
        candidates,
        evalStartWeek: sEp.week,
        evalStartTow: sEp.tow,
        evalEndTow,
      });
      setResults(resp.items);
      setElapsedSec(resp.elapsedSec);
    } catch (e) {
      message.error(String(e));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      width={780}
      title={
        <Space>
          <ThunderboltOutlined style={{ color: '#f2b857' }} />
          <span>多核并行自动排查 & 参数扫描</span>
          {rangeInfo && (
            <Tag color="blue" style={{ margin: 0 }}>
              ep {rangeInfo.sEp.ep}..{rangeInfo.eEp.ep} ({rangeInfo.sEp.tow.toFixed(0)}..{rangeInfo.eEp.tow.toFixed(0)}
              s)
            </Tag>
          )}
        </Space>
      }
      footer={null}
    >
      <div className="lab-tool-bar">
        <Segmented
          size="small"
          value={tab}
          onChange={(v) => {
            setTab(v as 'ablation' | 'scale');
            setResults([]);
          }}
          options={[
            { label: `逐星消融排查异常星 (${participatingSats.length}星)`, value: 'ablation' },
            { label: '倍率参数扫描 (Sweep)', value: 'scale' },
          ]}
        />
        <Button
          type="primary"
          size="small"
          icon={<ThunderboltOutlined />}
          loading={running}
          onClick={() => void runParallelSweep()}
        >
          {running ? '多核并行解算中…' : '开始并行排查'}
        </Button>
      </div>

      {tab === 'ablation' ? (
        <div className="lab-tool-subbar">
          <span>消融方式：</span>
          <div className="lab-q-pills">
            {(
              [
                ['mask_obs', '屏蔽整星 (mask_obs)'],
                ['mask_p', '仅切伪距 (mask_obs:P)'],
                ['ar_excl', '仅踢AR (ar_excl)'],
                ['r_code', '码降权 ×25 (r_code)'],
              ] as const
            ).map(([k, lb]) => (
              <button
                key={k}
                type="button"
                className={ablationAction === k ? 'active' : ''}
                onClick={() => setAblationAction(k)}
              >
                {lb}
              </button>
            ))}
          </div>
          <small className="muted">
            自动测试区间内最活跃的前 {participatingSats.length} 颗参与星（4 核并行短窗，约 1~3 秒）
          </small>
        </div>
      ) : (
        <div className="lab-tool-subbar">
          <span>扫描维度：</span>
          <div className="lab-q-pills">
            <button
              type="button"
              className={scaleAction === 'r_code' ? 'active' : ''}
              onClick={() => setScaleAction('r_code')}
            >
              码方差 ({selectedSats.length ? selectedSats.join(',') : effectiveTargetSat || '未选星'})
            </button>
            {isPpp && hasAtmo && (
              <button
                type="button"
                className={scaleAction === 'r_ion' ? 'active' : ''}
                onClick={() => setScaleAction('r_ion')}
              >
                电离层约束方差
              </button>
            )}
            <button
              type="button"
              className={scaleAction === 'q_scale' ? 'active' : ''}
              onClick={() => setScaleAction('q_scale')}
            >
              过程噪声 q_scale
            </button>
          </div>
          {scaleAction === 'q_scale' && (
            <div className="lab-q-pills">
              {(['pos', ...(isPpp ? ['zwd', 'ion'] : [])] as ('pos' | 'zwd' | 'ion')[]).map((g) => (
                <button
                  key={g}
                  type="button"
                  className={scaleQGroup === g ? 'active' : ''}
                  onClick={() => setScaleQGroup(g)}
                >
                  {g}
                </button>
              ))}
            </div>
          )}
          <small className="muted">并行对比 7 档倍率：×0.25 / ×0.5 / ×2 / ×4 / ×10 / ×25 / ×100</small>
        </div>
      )}

      {running ? (
        <div className="lab-tool-loading">
          <Spin size="small" />
          <span>正在多核并行运行 IPSPOS 并对齐公共 GPST 窗口评分…</span>
        </div>
      ) : results.length > 0 ? (
        <div className="lab-tool-table-wrap">
          {elapsedSec !== null && (
            <div className="lab-tool-meta">
              完成 {results.length} 组反事实试算，总耗时 <b>{elapsedSec.toFixed(2)}s</b>（按同窗固定率与 Ratio
              收益排序）
            </div>
          )}
          <table className="lab-ct-table">
            <thead>
              <tr>
                <th>#</th>
                <th>候选干预规则</th>
                <th>同窗历元</th>
                <th>固定率 (Δ)</th>
                <th>Ratio (Δ)</th>
                <th>相RMS (Δ)</th>
                {activeData?.hasReference && <th>3D误差 (Δ)</th>}
                <th>采纳</th>
              </tr>
            </thead>
            <tbody>
              {results.map((r, i) => {
                const goodFix = r.deltaFixedRatePct > 0.5;
                const badFix = r.deltaFixedRatePct < -0.5;
                return (
                  <tr key={r.id} className={i === 0 && goodFix ? 'diff-improved' : ''}>
                    <td className="mono">{i + 1}</td>
                    <td>
                      <strong>{r.label}</strong>
                    </td>
                    <td className="mono">{r.matchedEpochs}</td>
                    <td className="mono">
                      {r.status === 'error' ? (
                        <span style={{ color: '#f27488' }}>{r.error?.slice(0, 24)}</span>
                      ) : (
                        <>
                          {r.candidateMetrics.fixedRatePct.toFixed(1)}%{' '}
                          <em className={goodFix ? 'lab-good' : badFix ? 'lab-bad' : 'lab-flat'}>
                            ({r.deltaFixedRatePct >= 0 ? '+' : ''}
                            {r.deltaFixedRatePct.toFixed(1)}%)
                          </em>
                        </>
                      )}
                    </td>
                    <td className="mono">
                      {r.candidateMetrics.medianRatio?.toFixed(2) ?? '—'}
                      {r.deltaRatioMedian != null && Math.abs(r.deltaRatioMedian) >= 0.05 && (
                        <em className={r.deltaRatioMedian > 0 ? 'lab-good' : 'lab-bad'}>
                          {' '}
                          ({r.deltaRatioMedian > 0 ? '+' : ''}
                          {r.deltaRatioMedian.toFixed(2)})
                        </em>
                      )}
                    </td>
                    <td className="mono">
                      {r.candidateMetrics.rmsL != null ? `${(r.candidateMetrics.rmsL * 1000).toFixed(1)}mm` : '—'}
                      {r.deltaRmsLMm != null && Math.abs(r.deltaRmsLMm) >= 0.1 && (
                        <em className={r.deltaRmsLMm < 0 ? 'lab-good' : 'lab-bad'}>
                          {' '}
                          ({r.deltaRmsLMm > 0 ? '+' : ''}
                          {r.deltaRmsLMm.toFixed(1)})
                        </em>
                      )}
                    </td>
                    {activeData?.hasReference && (
                      <td className="mono">
                        {r.candidateMetrics.enuRms3d != null
                          ? `${(r.candidateMetrics.enuRms3d * 100).toFixed(1)}cm`
                          : '—'}
                        {r.deltaEnu3dCm != null && Math.abs(r.deltaEnu3dCm) >= 0.1 && (
                          <em className={r.deltaEnu3dCm < 0 ? 'lab-good' : 'lab-bad'}>
                            {' '}
                            ({r.deltaEnu3dCm > 0 ? '+' : ''}
                            {r.deltaEnu3dCm.toFixed(1)})
                          </em>
                        )}
                      </td>
                    )}
                    <td>
                      <div className="lab-ct-ops">
                        <button
                          type="button"
                          className="accent"
                          disabled={r.status !== 'ok'}
                          onClick={() => {
                            onAdoptRule(r.rule, false);
                            onClose();
                          }}
                        >
                          采用
                        </button>
                        <Tooltip title="从当前分支派生新分支并应用此刀">
                          <button
                            type="button"
                            disabled={r.status !== 'ok'}
                            onClick={() => {
                              onAdoptRule(r.rule, true);
                              onClose();
                            }}
                          >
                            <ForkOutlined />
                          </button>
                        </Tooltip>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="lab-tool-empty">
          选择消融或倍率扫描方案后点击「开始并行排查」，系统将针对当前选区多核并行试算并排出同窗收益榜。
        </div>
      )}
    </Modal>
  );
}

interface LabBranchCompareModalProps {
  open: boolean;
  onClose: () => void;
  activeCase: LabCase;
  activeBranchId: string;
  compareBranchId: string;
  hasReference: boolean;
  isDemoCase: boolean;
  getPairComparison: (a?: LabBranchSummary, b?: LabBranchSummary) => LabCommonComparison | null;
  onSelectBranch: (id: string) => void;
  onSelectCompare: (id: string) => void;
}

export function LabBranchCompareModal({
  open,
  onClose,
  activeCase,
  activeBranchId,
  compareBranchId,
  hasReference,
  isDemoCase,
  getPairComparison,
  onSelectBranch,
  onSelectCompare,
}: LabBranchCompareModalProps) {
  const [fetched, setFetched] = useState<Record<string, LabCommonComparison>>({});
  const refBranch =
    activeCase.branches.find((b) => b.id === compareBranchId) ?? activeCase.branches.find((b) => b.isBaseline);

  useEffect(() => {
    if (!open || isDemoCase || !refBranch || refBranch.status !== 'ready') return;
    let cancelled = false;
    for (const br of activeCase.branches) {
      if (br.id === refBranch.id || br.status !== 'ready') continue;
      if (getPairComparison(br, refBranch)) continue;
      void labClient
        .branchCompare({ caseId: activeCase.id, activeBranchId: br.id, compareBranchId: refBranch.id })
        .then((cmp) => {
          if (!cancelled) setFetched((prev) => ({ ...prev, [`${br.id}:${br.runSeq}`]: cmp }));
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [open, isDemoCase, activeCase, refBranch, getPairComparison]);

  return (
    <Modal
      open={open}
      onCancel={onClose}
      width={820}
      title={`多分支同窗横评 · 基准：${refBranch?.name ?? '基线'}`}
      footer={null}
    >
      <div className="lab-tool-table-wrap">
        <table className="lab-ct-table">
          <thead>
            <tr>
              <th>实验分支</th>
              <th>刀数</th>
              <th>总/同窗历元</th>
              <th>固定率 (同窗 Δ)</th>
              <th>Ratio 中位</th>
              <th>相RMS (mm)</th>
              <th>最大跳变</th>
              {hasReference && <th>3D RMS</th>}
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {activeCase.branches.map((br) => {
              const isRef = br.id === refBranch?.id;
              const isAct = br.id === activeBranchId;
              const cmp = !isRef
                ? (getPairComparison(br, refBranch) ?? fetched[`${br.id}:${br.runSeq}`] ?? null)
                : null;
              const m = cmp && cmp.matchedEpochs > 0 ? cmp.activeMetrics : br.metrics;
              const dFix =
                cmp && cmp.matchedEpochs > 0 ? cmp.activeMetrics.fixedRatePct - cmp.compareMetrics.fixedRatePct : null;
              const d3d =
                cmp &&
                cmp.matchedEpochs > 0 &&
                cmp.activeMetrics.enuRms3d != null &&
                cmp.compareMetrics.enuRms3d != null
                  ? (cmp.activeMetrics.enuRms3d - cmp.compareMetrics.enuRms3d) * 100
                  : null;
              return (
                <tr key={br.id} className={isAct ? 'focus-sat' : ''}>
                  <td>
                    <strong>{br.name}</strong>{' '}
                    {isRef && (
                      <Tag color="blue" style={{ margin: 0, fontSize: 10 }}>
                        基准
                      </Tag>
                    )}
                    {isAct && (
                      <Tag color="cyan" style={{ margin: 0, fontSize: 10 }}>
                        当前
                      </Tag>
                    )}
                  </td>
                  <td className="mono">{br.rules.filter((r) => r.enabled).length}</td>
                  <td className="mono">
                    {br.metrics.epochs}
                    {cmp ? ` / ${cmp.matchedEpochs}` : ''}
                  </td>
                  <td className="mono">
                    {m.fixedRatePct.toFixed(1)}%
                    {dFix !== null && (
                      <em className={dFix > 0.05 ? 'lab-good' : dFix < -0.05 ? 'lab-bad' : 'lab-flat'}>
                        {' '}
                        ({dFix >= 0 ? '+' : ''}
                        {dFix.toFixed(1)}%)
                      </em>
                    )}
                  </td>
                  <td className="mono">{m.medianRatio?.toFixed(2) ?? '—'}</td>
                  <td className="mono">{m.rmsL != null ? (m.rmsL * 1000).toFixed(1) : '—'}</td>
                  <td className="mono">{m.maxStepJump != null ? `${(m.maxStepJump * 100).toFixed(1)}cm` : '—'}</td>
                  {hasReference && (
                    <td className="mono">
                      {m.enuRms3d != null ? `${(m.enuRms3d * 100).toFixed(1)}cm` : '—'}
                      {d3d !== null && Math.abs(d3d) >= 0.1 && (
                        <em className={d3d < 0 ? 'lab-good' : 'lab-bad'}>
                          {' '}
                          ({d3d > 0 ? '+' : ''}
                          {d3d.toFixed(1)})
                        </em>
                      )}
                    </td>
                  )}
                  <td>
                    <div className="lab-ct-ops">
                      {!isAct && (
                        <button
                          type="button"
                          className="accent"
                          onClick={() => {
                            onSelectBranch(br.id);
                            onClose();
                          }}
                        >
                          查看
                        </button>
                      )}
                      {!isRef && (
                        <button type="button" onClick={() => onSelectCompare(br.id)}>
                          设基准
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}

interface LabUlogModalProps {
  open: boolean;
  onClose: () => void;
  activeCase: LabCase;
  activeBranch: LabBranchSummary;
  epochs: LabTimelineEpoch[];
  playheadIdx: number;
  selectionRange: [number, number] | null;
  isDemoCase: boolean;
}

export function LabUlogModal({
  open,
  onClose,
  activeCase,
  activeBranch,
  epochs,
  playheadIdx,
  selectionRange,
  isDemoCase,
}: LabUlogModalProps) {
  const { message } = App.useApp();
  const isPpp = isPppFamily(activeCase.mode);
  const defaultFilter = isPpp ? 'CPPPPoint.c,CGNSSIAR.c' : 'CRTKPoint.c,CGNSSIAR.c';

  const [level, setLevel] = useState<'TRACE' | 'DEBUG' | 'INFO'>('TRACE');
  const [fileFilter, setFileFilter] = useState(defaultFilter);
  const [keyword, setKeyword] = useState('');
  const [capturing, setCapturing] = useState(false);
  const [resp, setResp] = useState<LabCaptureUlogResponse | null>(null);

  useEffect(() => {
    if (open) {
      setFileFilter(isPpp ? 'CPPPPoint.c,CGNSSIAR.c' : 'CRTKPoint.c,CGNSSIAR.c');
    }
  }, [open, isPpp]);

  const span = useMemo(() => {
    if (!epochs.length) return null;
    const sIdx = selectionRange ? Math.max(0, Math.min(...selectionRange)) : Math.max(0, playheadIdx - 2);
    const eIdx = selectionRange
      ? Math.min(epochs.length - 1, Math.max(...selectionRange))
      : Math.min(epochs.length - 1, playheadIdx + 3);
    return { sEp: epochs[sIdx], eEp: epochs[eIdx] };
  }, [epochs, selectionRange, playheadIdx]);

  const filteredPreview = useMemo(() => {
    if (!resp?.preview) return '';
    const kw = keyword.trim().toLowerCase();
    if (!kw) return resp.preview;
    return resp.preview
      .split('\n')
      .filter((line) => line.toLowerCase().includes(kw))
      .join('\n');
  }, [resp, keyword]);

  const handleCapture = async () => {
    if (!span) return;
    if (isDemoCase) {
      message.info('演示案例无本地 IPSPOS 进程，请载入真实 .opt 后抓取窗口 ULOG');
      return;
    }
    const rules = activeBranch.isBaseline ? [] : activeBranch.rules;
    const anchorId = selectSafeAnchor({
      anchors: activeCase.anchors,
      branches: activeCase.branches,
      lineageOwnerBranchId: activeBranch.isBaseline ? 'baseline' : (activeBranch.parentId ?? 'baseline'),
      rules,
      fallbackEpoch: span.sEp,
      currentAnchorId: activeBranch.anchorId,
    }).anchorId;

    setCapturing(true);
    setResp(null);
    try {
      const out = await labClient.captureUlog({
        caseId: activeCase.id,
        branchId: activeBranch.id,
        anchorId,
        patchText: serializePatchRules(rules),
        startWeek: span.sEp.week,
        startTow: span.sEp.tow,
        endTow: span.eEp.tow,
        level,
        filter: fileFilter.trim() || null,
      });
      setResp(out);
    } catch (e) {
      message.error(String(e));
    } finally {
      setCapturing(false);
    }
  };

  return (
    <Modal
      open={open}
      onCancel={onClose}
      width={840}
      title={
        <Space>
          <FileSearchOutlined />
          <span>窗口级 ULOG 抓包（--trace-tow）</span>
          {span && (
            <Tag color="cyan" style={{ margin: 0 }}>
              ep {span.sEp.ep}..{span.eEp.ep} ({span.sEp.tow.toFixed(0)}..{span.eEp.tow.toFixed(0)}s)
            </Tag>
          )}
        </Space>
      }
      footer={null}
    >
      <div className="lab-tool-bar">
        <Space wrap size={8}>
          <Segmented
            size="small"
            value={level}
            onChange={(v) => setLevel(v as 'TRACE' | 'DEBUG' | 'INFO')}
            options={['TRACE', 'DEBUG', 'INFO']}
          />
          <Input
            size="small"
            style={{ width: 290 }}
            value={fileFilter}
            onChange={(e) => setFileFilter(e.target.value)}
            placeholder="源文件白名单（空=全部），如 CRTKPoint.c,CGNSSIAR.c"
          />
          <button type="button" className="lab-rail-mini-btn" onClick={() => setFileFilter('')}>
            全部文件
          </button>
        </Space>
        <Button type="primary" size="small" loading={capturing} onClick={() => void handleCapture()}>
          {capturing ? '抓取中…' : '抓取此区间 ULOG'}
        </Button>
      </div>

      {resp ? (
        <div className="lab-ulog-result">
          <div className="lab-ulog-meta">
            <span>
              共 <b>{resp.totalLines}</b> 行 · {(resp.bytes / 1024).toFixed(1)} KB · 耗时 {resp.elapsedSec.toFixed(2)}s
              {resp.truncated ? '（预览仅显示前 1500 行）' : ''}
            </span>
            <Space size={6}>
              <Input
                size="small"
                style={{ width: 170 }}
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="关键词过滤（如 E12 / LAMBDA）"
                allowClear
              />
              <Button
                size="small"
                icon={<CopyOutlined />}
                onClick={() => {
                  void navigator.clipboard?.writeText(resp.cliCommand);
                  message.success('已复制完整 IPSPOS 复现命令行');
                }}
              >
                复现命令
              </Button>
              <Button
                size="small"
                icon={<FolderOpenOutlined />}
                onClick={() => void labClient.openFolder(resp.filePath).catch((e) => message.error(String(e)))}
              >
                打开目录
              </Button>
              <Button
                size="small"
                icon={<DownloadOutlined />}
                onClick={() => void exportText(`lab-ulog-${activeCase.name}.log`, filteredPreview, 'text/plain')}
              >
                导出
              </Button>
            </Space>
          </div>
          <pre className="lab-ulog-preview">{filteredPreview || '（无匹配日志行）'}</pre>
        </div>
      ) : (
        <div className="lab-tool-empty">
          将在安全前序锚点起跑，仅在所选时间窗内开启线程级 {level}{' '}
          日志，跑完立即可搜索、复制复现命令或用系统编辑器打开完整文件。
        </div>
      )}
    </Modal>
  );
}
