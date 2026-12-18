/**
 * Single-Epoch CT Anatomy & 3-Layer Causal Diff Inspector.
 *
 *  - Top: 1-line 4-step Causal Headline ([Cut Hit] -> [Float/QC] -> [AR/Base] -> [Position])
 *  - Mode-adaptive tabs:
 *      1. Observations & Residual Dumbbell (Prefit |inno|/σ -> Postfit |v|/σ + OBSEVT/CS + 1-click cuts)
 *      2. AR Surgery Room (5-gate traffic pipeline + PAR exclusion ladder & fractional lollipop)
 *      3. Product & Atmosphere (PPP / PPP-RTK only: product ages, ZWD, Filter STEC vs Ref STEC)
 *      4. Schema-forward Extra Blocks (automatically renders any future unknown probe blocks!)
 */
import { useMemo, useState } from 'react';
import { Switch, Tooltip } from 'antd';
import { ArrowRightOutlined, CloseOutlined } from '@ant-design/icons';
import type { LabMode, LabTimelineEpoch } from '../../../contracts';
import {
  buildCausalHeadline,
  classifyObsDiff,
  readBaseArDiff,
  readTabularRows,
  readUnifiedBaseRows,
} from '../../lab/causal';
import {
  AMB_STATUS_META,
  AR_FAIL_PIPELINE,
  AR_METHOD_LABELS,
  ATM_STATUS_META,
  IGNORED_PROBE_BLOCKS,
  KNOWN_PROBE_BLOCKS,
  decodeCycleSlips,
  decodeObsEvents,
  isPppFamily,
} from '../../lab/registry';

export type AnatomyTab = 'obs' | 'ar' | 'atmo' | 'extra';

interface EpochAnatomyProps {
  mode: LabMode;
  hasReference: boolean;
  hasAtmoNet: boolean;
  activeEpoch?: LabTimelineEpoch;
  compareEpoch?: LabTimelineEpoch;
  activeDetail: Record<string, unknown> | null;
  compareDetail: Record<string, unknown> | null;
  loading?: boolean;
  /** When embedded inside the unified Satellite Workbench, header tabs & causal strip are hoisted above. */
  embedded?: boolean;
  /** When embedded inside unified `3 AR` view, the 5-gate pipeline is rendered inline above the matrix. */
  hideArPipeline?: boolean;
  activeTab?: AnatomyTab;
  onTabChange?: (tab: AnatomyTab) => void;
  onlySignificant?: boolean;
  onOnlySignificantChange?: (v: boolean) => void;
  focusSat?: string | null;
  onClearFocusSat?: () => void;
  onSelectSat?: (sat: string) => void;
  onDirectCut: (actionKey: string, value: string, note?: string) => void;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function DumbbellBar({
  inno,
  resi,
  sig0,
  rf,
  unit,
}: {
  inno: number | null;
  resi: number | null;
  sig0: number | null;
  rf: number;
  unit: 'm' | 'mm';
}) {
  const s = sig0 && sig0 > 0 ? sig0 : unit === 'mm' ? 0.005 : 0.45;
  const nInno = inno !== null ? Math.min(6, Math.abs(inno) / s) : null;
  const nResi = resi !== null ? Math.min(6, Math.abs(resi) / s) : null;
  const toPct = (v: number) => `${Math.min(100, (v / 6) * 100).toFixed(1)}%`;
  const fmt = (v: number | null) => (v === null ? '—' : unit === 'mm' ? `${(v * 1000).toFixed(1)}` : v.toFixed(2));
  const hot = (nResi ?? 0) >= 2.5 || (nInno ?? 0) >= 3.5 || rf > 1.5;

  return (
    <Tooltip
      title={`验前 ${fmt(inno)}${unit} (${nInno !== null ? `${nInno.toFixed(1)}σ` : '—'}) → 验后 ${fmt(resi)}${unit} (${nResi !== null ? `${nResi.toFixed(1)}σ` : '—'}) · σ₀=${fmt(sig0)}${unit} · rf=×${rf.toFixed(1)}`}
    >
      <div className={`lab-dumbbell ${hot ? 'hot' : ''}`}>
        <div className="lab-db-track">
          <span className="lab-db-3sig" style={{ left: '50%' }} />
          {nInno !== null && nResi !== null && (
            <span
              className="lab-db-wire"
              style={{
                left: toPct(Math.min(nInno, nResi)),
                width: `${(Math.abs(nInno - nResi) / 6) * 100}%`,
              }}
            />
          )}
          {nInno !== null && <span className="lab-db-inno" style={{ left: toPct(nInno) }} />}
          {nResi !== null && <span className="lab-db-resi" style={{ left: toPct(nResi) }} />}
        </div>
        <span className="lab-db-num">{fmt(resi ?? inno)}</span>
        {rf > 1.15 && <span className="lab-rf-badge">×{rf >= 10 ? Math.round(rf) : rf.toFixed(1)}</span>}
      </div>
    </Tooltip>
  );
}

export default function EpochAnatomy(props: EpochAnatomyProps) {
  const {
    mode,
    hasReference,
    hasAtmoNet,
    activeEpoch,
    compareEpoch,
    activeDetail,
    compareDetail,
    loading,
    embedded = false,
    hideArPipeline = false,
    activeTab: controlledTab,
    onTabChange,
    onlySignificant: controlledSig,
    onOnlySignificantChange,
    focusSat,
    onClearFocusSat,
    onSelectSat,
    onDirectCut,
  } = props;

  const [internalTab, setInternalTab] = useState<AnatomyTab>('obs');
  const [internalSig, setInternalSig] = useState(false);

  const tab = controlledTab ?? internalTab;
  const setTab = onTabChange ?? setInternalTab;
  const onlySignificant = controlledSig ?? internalSig;
  const setOnlySignificant = onOnlySignificantChange ?? setInternalSig;

  const isPpp = isPppFamily(mode);
  const effectiveTab: AnatomyTab = tab === 'extra' || (tab === 'atmo' && !isPpp) ? 'obs' : tab;

  const causal = useMemo(
    () =>
      embedded
        ? null
        : buildCausalHeadline({
            activeEpoch,
            compareEpoch,
            activeDetail,
            compareDetail,
            hasReference,
          }),
    [embedded, activeEpoch, compareEpoch, activeDetail, compareDetail, hasReference],
  );

  // Parsed tabular rows (schema-aware by column name; excludes base-only ghost rows!)
  const satRows = useMemo(() => {
    const raw = readTabularRows(activeDetail?.sats);
    return raw.filter(
      (r) =>
        num(r.sr) !== null ||
        Number(r.uP ?? 0) > 0 ||
        Number(r.uL ?? 0) > 0 ||
        num(r.vP) !== null ||
        num(r.vL) !== null ||
        num(r.innoP) !== null ||
        num(r.innoL) !== null ||
        Number(r.ex ?? 0) > 0 ||
        Number(r.cs ?? 0) > 0 ||
        Number(r.rst ?? 0) > 0,
    );
  }, [activeDetail]);

  const compareSatMap = useMemo(() => {
    const map = new Map<string, Record<string, unknown>>();
    for (const r of readTabularRows(compareDetail?.sats)) {
      map.set(`${r.sat}:${r.f}`, r);
    }
    return map;
  }, [compareDetail]);

  const unifiedBase = useMemo(() => readUnifiedBaseRows(activeDetail?.base), [activeDetail]);
  const arBaseDiffMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of readBaseArDiff(activeDetail?.base)) {
      map.set(`${d.sys}:${d.f}`, d.sat);
    }
    return map;
  }, [activeDetail]);
  const histMap = useMemo(() => {
    const map = new Map<string, Record<string, unknown>>();
    for (const r of readTabularRows(activeDetail?.hist)) {
      map.set(`${r.sat}:${r.f}`, r);
    }
    return map;
  }, [activeDetail]);
  const arRows = useMemo(() => readTabularRows(activeDetail?.ar), [activeDetail]);
  const compareArMap = useMemo(() => {
    const map = new Map<string, Record<string, unknown>>();
    for (const r of readTabularRows(compareDetail?.ar)) {
      map.set(`${r.sat}:${r.f}`, r);
    }
    return map;
  }, [compareDetail]);
  const atmRows = useMemo(() => readTabularRows(activeDetail?.atm), [activeDetail]);

  const extraBlocks = useMemo(() => {
    if (!activeDetail) return [];
    return Object.entries(activeDetail).filter(([k]) => !KNOWN_PROBE_BLOCKS.has(k) && !IGNORED_PROBE_BLOCKS.has(k));
  }, [activeDetail]);

  const arSum = (activeDetail?.ar as Record<string, unknown> | undefined)?.sum as Record<string, unknown> | undefined;
  const prod = activeDetail?.prod as Record<string, unknown> | null | undefined;
  const atmSum = (activeDetail?.atm as Record<string, unknown> | null | undefined)?.sum as
    Record<string, unknown> | undefined;

  const displayedSatRows = useMemo(() => {
    const enriched = satRows.map((row) => {
      const prev = compareDetail ? compareSatMap.get(`${row.sat}:${row.f}`) : undefined;
      const diff = compareDetail ? classifyObsDiff(row, prev) : null;
      const used = Number(row.uP ?? 0) > 0 || Number(row.uL ?? 0) > 0 || num(row.vP) !== null || num(row.vL) !== null;
      const baseSev =
        (Number(row.evtP ?? 0) >= 0x80 || Number(row.evtL ?? 0) >= 0x80 ? 30 : 0) +
        (Number(row.cs ?? 0) > 0 ? 20 : 0) +
        (Number(row.rst ?? 0) > 0 ? 15 : 0) +
        (Math.max(Number(row.rfP ?? 1), Number(row.rfL ?? 1)) > 1.2 ? 12 : 0) +
        (diff?.significant ? 10 : 0);
      const isFocused = Boolean(focusSat && String(row.sat) === focusSat);
      const severity = (isFocused ? 1000 : 0) + (used ? baseSev : Math.min(4, baseSev * 0.1));
      return { row, diff, severity, isFocused };
    });
    const filtered =
      onlySignificant && compareDetail ? enriched.filter((e) => e.diff?.significant || e.isFocused) : enriched;
    return filtered.sort((a, b) => b.severity - a.severity || String(a.row.sat).localeCompare(String(b.row.sat)));
  }, [satRows, compareDetail, compareSatMap, onlySignificant, focusSat]);

  const arFailCode = Number(arSum?.fail ?? activeEpoch?.arFail ?? 0);
  const arFixedOk = arFailCode === 0 && (activeEpoch?.sol ?? 0) >= 7;

  return (
    <div className={embedded ? 'lab-anatomy-embedded' : 'lab-anatomy-card'}>
      {/* Standalone mode only: Causal Headline Strip + Anatomy Tab Bar */}
      {!embedded && causal && (
        <div className="lab-causal-strip">
          {causal.steps.map((step, i) => (
            <div key={step.stage} className="lab-causal-node-wrap">
              {i > 0 && <ArrowRightOutlined className="lab-causal-arrow" />}
              <Tooltip title={`${step.label}：${step.headline}${step.detail ? `（${step.detail}）` : ''}`}>
                <div className={`lab-causal-node pol-${step.polarity}`}>
                  <span className="lab-causal-stage">{step.label}</span>
                  <strong className="lab-causal-text">{step.headline}</strong>
                </div>
              </Tooltip>
            </div>
          ))}
        </div>
      )}

      {!embedded && (
        <div className="lab-anatomy-bar">
          <div className="lab-lens-group">
            <button
              type="button"
              className={`lab-lens-pill ${effectiveTab === 'obs' ? 'active' : ''}`}
              onClick={() => setTab('obs')}
            >
              观测与残差 ({satRows.length})
            </button>
            <button
              type="button"
              className={`lab-lens-pill ${effectiveTab === 'ar' ? 'active' : ''}`}
              onClick={() => setTab('ar')}
            >
              AR 模糊度 ({arRows.length})
            </button>
            {isPpp && (
              <button
                type="button"
                className={`lab-lens-pill ${effectiveTab === 'atmo' ? 'active' : ''}`}
                onClick={() => setTab('atmo')}
              >
                产品与大气 ({atmRows.length})
              </button>
            )}
          </div>

          <div className="lab-anatomy-bar-right">
            {loading && <span className="lab-loading-tag">读取历元切片…</span>}
            {compareDetail && (
              <label className="lab-diff-toggle">
                <Switch size="small" checked={onlySignificant} onChange={setOnlySignificant} />
                <span>仅看显著变化</span>
              </label>
            )}
          </div>
        </div>
      )}

      {/* Tab Body */}
      <div className="lab-anatomy-body">
        {!activeDetail ? (
          <div className="lab-empty-hint">拖动上方时间游标或点击矩阵任意历元，查看逐历元滤波观测明细</div>
        ) : effectiveTab === 'obs' ? (
          <div className="lab-obs-view">
            {/* Compact QC Funnel + Clickable Reference Stars */}
            <div className="lab-qc-funnel">
              <div className="lab-funnel-steps">
                <span>
                  观测 <b>{activeEpoch?.obs ?? '—'}</b>
                </span>
                {!isPpp && (
                  <span>
                    共视 <b>{activeEpoch?.com ?? '—'}</b>
                  </span>
                )}
                <span>
                  浮点入/用{' '}
                  <b>
                    {activeEpoch?.inSat ?? '—'}/{activeEpoch?.useSat ?? '—'}
                  </b>
                </span>
                <span>
                  降权{' '}
                  <b>
                    {activeEpoch?.nDownP ?? 0}/{activeEpoch?.nDownL ?? 0}
                  </b>
                </span>
                <span>
                  剔除{' '}
                  <b>
                    {activeEpoch?.nRejP ?? 0}/{activeEpoch?.nRejL ?? 0}
                  </b>
                </span>
                {!isPpp && (
                  <span>
                    MIKF <b>{activeEpoch?.mikf ?? 0}</b>
                  </span>
                )}
                <span>
                  HDOP <b>{activeEpoch?.hdop?.toFixed(2) ?? '—'}</b>
                </span>
                {activeEpoch?.qcEnv != null && (
                  <span>
                    环境 <b>{activeEpoch.qcEnv > 0 ? '遮挡' : '开阔'}</b>
                  </span>
                )}
                {activeEpoch?.fltStatS != null && activeEpoch.fltStatS > 0 && (
                  <span>
                    静止 <b>{activeEpoch.fltStatS.toFixed(0)}s</b>
                  </span>
                )}
                {activeEpoch?.fltUnfixS != null && activeEpoch.fltUnfixS > 0 && (
                  <span>
                    失锁 <b>{activeEpoch.fltUnfixS.toFixed(0)}s</b>
                  </span>
                )}
                {focusSat && (
                  <span className="lab-focus-sat-chip">
                    聚焦 {focusSat}
                    {onClearFocusSat && (
                      <button type="button" onClick={onClearFocusSat} aria-label="清除聚焦卫星">
                        <CloseOutlined />
                      </button>
                    )}
                  </span>
                )}
              </div>
              {unifiedBase.length > 0 && (
                <div className="lab-base-pills">
                  <span className="muted">参考星：</span>
                  {unifiedBase.map((b) => {
                    const prn = String(b.sat ?? '');
                    const f = Number(b.f ?? 0);
                    const sys = String(b.sys ?? prn.slice(0, 1));
                    const band = String(b.band ?? `f${f}`);
                    const arDiffSat = arBaseDiffMap.get(`${sys}:${f}`);
                    const relDs = num(b.rel_ds);
                    const vlEma = num(b.vl_ema);
                    const arResi = num(b.ar_resi);
                    const tipParts = [
                      `${sys} ${band} 参考星 ${prn} (SNR ${b.sr ?? '—'}${b.sb != null ? `/${b.sb}` : ''})`,
                      relDs !== null ? `rel_ds=${relDs.toFixed(2)}` : null,
                      vlEma !== null ? `vL_ema=${(vlEma * 1000).toFixed(1)}mm` : null,
                      arResi !== null ? `ar_resi=${(arResi * 1000).toFixed(1)}mm` : null,
                      arDiffSat ? `AR 独立参考星：${arDiffSat}` : null,
                      `点击一键禁止该频点参考星 (forbid_base=${prn}:${f})`,
                    ].filter(Boolean);
                    return (
                      <Tooltip key={`${sys}:${f}`} title={tipParts.join(' · ')}>
                        <button
                          type="button"
                          className="lab-ref-chip"
                          onClick={() => onDirectCut('forbid_base', `${prn}:${f}`, `禁参 ${prn}:${band}`)}
                        >
                          ★ {prn} <small>{band}</small>
                          {arDiffSat && <em style={{ marginLeft: 4, opacity: 0.85 }}>AR:{arDiffSat}</em>}
                        </button>
                      </Tooltip>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Observation & Normalized Dumbbell Table */}
            <div className="lab-ct-table-wrap">
              <table className="lab-ct-table">
                <thead>
                  <tr>
                    <th>卫星/频点</th>
                    <th>仰角/SNR</th>
                    <th>角色</th>
                    <th>码 验前→验后 (m)</th>
                    <th>相 验前→验后 (mm)</th>
                    <th>质控事件 / 周跳</th>
                    {compareDetail && <th>相对基线</th>}
                    <th>快捷干预</th>
                  </tr>
                </thead>
                <tbody>
                  {displayedSatRows.map(({ row, diff, isFocused }) => {
                    const sat = String(row.sat ?? '');
                    const f = Number(row.f ?? 0);
                    const band = String(row.band ?? `f${f}`);
                    const uP = Number(row.uP ?? 0);
                    const uL = Number(row.uL ?? 0);
                    const isBase = uP === 2 || uL === 2;
                    const arEx = Number(row.ar_ex ?? 0) > 0;
                    const histRow = histMap.get(`${sat}:${f}`);
                    const qsc = histRow ? num(histRow.qsc) : null;
                    const evts = [...decodeObsEvents(Number(row.evtP ?? 0)), ...decodeObsEvents(Number(row.evtL ?? 0))];
                    const slips = decodeCycleSlips(Number(row.cs ?? 0));
                    const rst = Number(row.rst ?? 0) > 0;
                    const rowClass = [diff?.significant ? `diff-${diff.polarity}` : '', isFocused ? 'focus-sat' : '']
                      .filter(Boolean)
                      .join(' ');

                    return (
                      <tr key={`${sat}:${f}`} className={rowClass} onClick={() => onSelectSat?.(sat)}>
                        <td>
                          <strong>{sat}</strong> <span className="lab-band-tag">{band}</span>
                        </td>
                        <td className="mono">
                          {String(row.el ?? '—')}° / {String(row.sr ?? '—')}
                          {!isPpp && row.sb != null ? `·${String(row.sb)}` : ''}
                        </td>
                        <td>
                          {isBase ? (
                            <span className="lab-role-badge base">★ 参考</span>
                          ) : uP > 0 || uL > 0 ? (
                            <span className="lab-role-badge used">
                              {uP > 0 ? 'P' : ''}
                              {uL > 0 ? 'L' : ''}
                            </span>
                          ) : (
                            <span className="lab-role-badge off">未用</span>
                          )}
                        </td>
                        <td>
                          <DumbbellBar
                            inno={num(row.innoP)}
                            resi={num(row.vP)}
                            sig0={num(row.sig0P)}
                            rf={Number(row.rfP ?? 1)}
                            unit="m"
                          />
                        </td>
                        <td>
                          <DumbbellBar
                            inno={num(row.innoL)}
                            resi={num(row.vL)}
                            sig0={num(row.sig0L)}
                            rf={Number(row.rfL ?? 1)}
                            unit="mm"
                          />
                        </td>
                        <td>
                          <div className="lab-tag-row">
                            {arEx && (
                              <span className="lab-evt-pill" title="已通过 ar_excl 从 AR 排除（仍参与浮点）">
                                踢AR
                              </span>
                            )}
                            {qsc !== null && qsc >= 0.45 && (
                              <span
                                className={`lab-evt-pill ${qsc >= 0.7 ? 'severe' : ''}`}
                                title={`历史质量评分 qsc=${qsc.toFixed(2)} · rel_ds=${num(histRow?.rel_ds)?.toFixed(2) ?? '—'} · slip_r=${num(histRow?.slip_r)?.toFixed(2) ?? '—'}`}
                              >
                                qsc {qsc.toFixed(2)}
                              </span>
                            )}
                            {slips.map((s) => (
                              <span key={s.short} className="lab-evt-pill slip" title={s.label}>
                                跳:{s.short}
                              </span>
                            ))}
                            {rst && <span className="lab-evt-pill reset">断弧</span>}
                            {evts.slice(0, 3).map((e, idx) => (
                              <span
                                key={`${e.short}-${idx}`}
                                className={`lab-evt-pill ${e.severe ? 'severe' : ''}`}
                                title={e.label}
                              >
                                {e.short}
                              </span>
                            ))}
                          </div>
                        </td>
                        {compareDetail && (
                          <td>
                            {diff?.significant ? (
                              <span className={`lab-diff-chip pol-${diff.polarity}`}>{diff.summary}</span>
                            ) : (
                              <span className="muted">—</span>
                            )}
                          </td>
                        )}
                        <td>
                          <div className="lab-row-scalpels">
                            <button
                              type="button"
                              title={`屏蔽 ${sat}:${f}P 伪距`}
                              onClick={() => onDirectCut('mask_obs', `${sat}:${f}P`, `切 ${sat} ${band} 伪距`)}
                            >
                              切P
                            </button>
                            <button
                              type="button"
                              title={`屏蔽 ${sat} 整星`}
                              onClick={() => onDirectCut('mask_obs', sat, `屏蔽 ${sat}`)}
                            >
                              屏星
                            </button>
                            <button
                              type="button"
                              title={`伪距降权 ×25`}
                              onClick={() => onDirectCut('r_code', `${sat}:${f}:25`, `${sat} 码×25`)}
                            >
                              ×25
                            </button>
                            <button
                              type="button"
                              title={`仅从 AR 候选排除 ${sat}:${f}（保留浮点参与）`}
                              onClick={() => onDirectCut('ar_excl', `${sat}:${f}`, `踢AR ${sat}:${band}`)}
                            >
                              踢AR
                            </button>
                            {slips.length > 0 ? (
                              <button
                                type="button"
                                className="accent"
                                title="清除误报周跳 (clear_slip)"
                                onClick={() => onDirectCut('clear_slip', `${sat}:${f}`, `清 ${sat} 周跳`)}
                              >
                                保弧
                              </button>
                            ) : (
                              <button
                                type="button"
                                title="单发重置模糊度 (reset_amb)"
                                onClick={() => onDirectCut('reset_amb', `${sat}:${f}`, `断弧 ${sat}`)}
                              >
                                断弧
                              </button>
                            )}
                            {isBase && (
                              <button
                                type="button"
                                className="warn"
                                title={`禁止 ${sat}:${f} 担任参考星`}
                                onClick={() => onDirectCut('forbid_base', `${sat}:${f}`, `禁参 ${sat}:${band}`)}
                              >
                                禁参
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
          </div>
        ) : effectiveTab === 'ar' ? (
          <div className="lab-ar-view">
            {/* 5-Gate AR Traffic Light Pipeline */}
            {!hideArPipeline && (
              <div className="lab-ar-pipeline">
                <div className="lab-ar-gates">
                  {AR_FAIL_PIPELINE.map((gate) => {
                    const failedHere = !arFixedOk && arFailCode === gate.code;
                    const passed = arFixedOk || (arFailCode > gate.code && arFailCode !== 0);
                    return (
                      <Tooltip key={gate.code} title={gate.desc}>
                        <div className={`lab-ar-gate ${failedHere ? 'fail' : passed ? 'pass' : 'wait'}`}>
                          <i />
                          <span>{gate.label}</span>
                        </div>
                      </Tooltip>
                    );
                  })}
                  <div className={`lab-ar-gate final ${arFixedOk ? 'pass' : 'wait'}`}>
                    <i />
                    <span>{Number(arSum?.hold ?? 0) > 0 ? 'HOLD' : 'FIXED'}</span>
                  </div>
                </div>

                <div className="lab-ar-metrics">
                  <span>
                    方法 <b>{AR_METHOD_LABELS[Number(arSum?.method ?? 0)] ?? 'AR'}</b>
                  </span>
                  <span>
                    Ratio <b>{num(arSum?.rt)?.toFixed(2) ?? '—'}</b>
                  </span>
                  <span>
                    ADOP <b>{num(arSum?.adop)?.toFixed(3) ?? '—'}</b>
                  </span>
                  <span>
                    PDOP <b>{num(arSum?.pdop)?.toFixed(2) ?? '—'}</b>
                  </span>
                  <span>
                    PosDif <b>{num(arSum?.pd) !== null ? `${(num(arSum?.pd)! * 100).toFixed(1)}cm` : '—'}</b>
                  </span>
                  {activeEpoch?.arCandEnu && (
                    <Tooltip
                      title={`候选固定解相对真值 E ${(activeEpoch.arCandEnu[0] * 100).toFixed(1)}cm · N ${(activeEpoch.arCandEnu[1] * 100).toFixed(1)}cm · U ${(activeEpoch.arCandEnu[2] * 100).toFixed(1)}cm`}
                    >
                      <span>
                        候选真值差 <b>{(Math.hypot(...activeEpoch.arCandEnu) * 100).toFixed(1)}cm</b>
                      </span>
                    </Tooltip>
                  )}
                  {activeEpoch?.arAnchorDist != null && (
                    <span>
                      锚点{' '}
                      <b>
                        {(activeEpoch.arAnchorDist * 100).toFixed(1)}cm
                        {activeEpoch.arAnchorAge != null ? `/${activeEpoch.arAnchorAge.toFixed(0)}s` : ''}
                      </b>
                    </span>
                  )}
                  {isPpp && (
                    <span>
                      IonJmp{' '}
                      <b>{num(arSum?.ion_jmp) !== null ? `${(num(arSum?.ion_jmp)! * 100).toFixed(1)}cm` : '—'}</b>
                    </span>
                  )}
                  <button
                    type="button"
                    className="lab-rail-mini-btn"
                    title="在此区间单向否决 AR 固定，强退浮点解 (ar_veto=1)"
                    onClick={() => onDirectCut('ar_veto', '1', '否决 AR 固定')}
                  >
                    否决AR
                  </button>
                </div>
              </div>
            )}

            {/* Calibrated Fractional-Cycle Bullseye Bar Table (sorted by deviation risk; no PAR elimination rank) */}
            <div className="lab-ct-table-wrap">
              <table className="lab-ct-table">
                <thead>
                  <tr>
                    <th>模糊度</th>
                    <th>状态</th>
                    <th>
                      <div className="lab-bullseye-th">
                        <span>小数靶心偏离 (周) ± 1σ</span>
                        <div className="lab-bullseye-scale">
                          <span>-0.5</span>
                          <span>-0.25</span>
                          <b className="zero">0</b>
                          <span>+0.25</span>
                          <span>+0.5</span>
                        </div>
                      </div>
                    </th>
                    <th>锁/连固</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {[...arRows]
                    .sort((a, b) => {
                      const aFix = Number(a.st ?? 0) >= 5 ? 1 : 0;
                      const bFix = Number(b.st ?? 0) >= 5 ? 1 : 0;
                      if (aFix !== bFix) return aFix - bFix;
                      const aFlo = num(a.flo);
                      const aInt = num(a.int);
                      const bFlo = num(b.flo);
                      const bInt = num(b.int);
                      const aFrac =
                        aFlo !== null ? Math.abs(aInt !== null ? aFlo - aInt : aFlo - Math.round(aFlo)) : -1;
                      const bFrac =
                        bFlo !== null ? Math.abs(bInt !== null ? bFlo - bInt : bFlo - Math.round(bFlo)) : -1;
                      return bFrac - aFrac;
                    })
                    .map((row) => {
                      const sat = String(row.sat ?? '');
                      const f = Number(row.f ?? 0);
                      const band = String(row.band ?? `f${f}`);
                      const sub = Number(row.sub ?? 0) > 0;
                      const flo = num(row.flo);
                      const intVal = num(row.int);
                      const std = num(row.std) ?? 0;
                      const frac = flo !== null ? (intVal !== null ? flo - intVal : flo - Math.round(flo)) : null;
                      const absFrac = frac !== null ? Math.abs(frac) : 0;
                      const st = Number(row.st ?? 0);
                      const stMeta = AMB_STATUS_META[st] ?? AMB_STATUS_META[0];
                      const prev = compareArMap.get(`${sat}:${f}`);
                      const stImproved = prev && st >= 5 && Number(prev.st ?? 0) < 5;
                      const stDegraded = prev && st < 5 && Number(prev.st ?? 0) >= 5;
                      const pct = frac !== null ? Math.max(2, Math.min(98, 50 + frac * 100)) : 50;
                      const stdW = Math.min(48, std * 100);
                      const overConfident = frac !== null && absFrac >= 0.22 && std > 0 && std < 0.08 && st < 5;
                      const dotTone = st >= 5 || absFrac <= 0.15 ? 'good' : absFrac <= 0.25 ? 'warn' : 'bad';

                      return (
                        <tr
                          key={`${sat}:${f}`}
                          onClick={() => onSelectSat?.(sat)}
                          className={
                            stImproved ? 'diff-improved' : stDegraded ? 'diff-degraded' : !sub ? 'ar-excluded' : ''
                          }
                        >
                          <td>
                            <strong>{sat}</strong> <span className="lab-band-tag">{band}</span>
                          </td>
                          <td>
                            <span className="lab-role-badge" style={{ borderColor: stMeta.color, color: stMeta.color }}>
                              {stMeta.label}
                            </span>
                            {!sub && st < 5 && <span className="lab-ar-out-tag">子集外</span>}
                          </td>
                          <td>
                            <div className="lab-bullseye">
                              <div
                                className="lab-bullseye-track"
                                title={
                                  overConfident
                                    ? '高置信偏移警告：小数偏离大但标准差极小，极易把 LAMBDA 搜索带偏'
                                    : '绿色靶心区为 ±0.15 周，越靠近中心 0 越易固定'
                                }
                              >
                                <span className="lab-bullseye-safe" />
                                <span className="lab-bullseye-tick t25" />
                                <span className="lab-bullseye-tick t75" />
                                <span className="lab-bullseye-zero" />
                                <span
                                  className="lab-bullseye-whisker"
                                  style={{ left: `${Math.max(0, pct - stdW)}%`, width: `${Math.min(100, stdW * 2)}%` }}
                                />
                                <span
                                  className={`lab-bullseye-dot tone-${dotTone} ${overConfident ? 'overconfident' : ''}`}
                                  style={{ left: `${pct}%` }}
                                />
                              </div>
                              <span className={`lab-bullseye-num ${overConfident ? 'hot' : ''}`}>
                                {frac !== null ? `${frac >= 0 ? '+' : ''}${frac.toFixed(2)}` : '—'} ±{std.toFixed(2)}
                              </span>
                            </div>
                          </td>
                          <td className="mono">
                            {String(row.lock ?? 0)} / {String(row.nfix ?? 0)}
                          </td>
                          <td>
                            <div className="lab-row-scalpels">
                              <button
                                type="button"
                                title={`仅从 AR 排除 ${sat}:${f}（保留浮点）`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onDirectCut('ar_excl', `${sat}:${f}`, `踢AR ${sat}:${f}`);
                                }}
                              >
                                踢AR
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onDirectCut('reset_amb', `${sat}:${f}`, `断弧 ${sat}:${f}`);
                                }}
                              >
                                断弧
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onDirectCut('mask_obs', `${sat}:${f}`, `屏蔽 ${sat}:${f}`);
                                }}
                              >
                                屏蔽
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
          </div>
        ) : effectiveTab === 'atmo' ? (
          <div className="lab-atmo-view">
            {/* PPP / PPP-RTK Product Heartbeat & ZWD Card */}
            <div className="lab-qc-funnel">
              <div className="lab-funnel-steps">
                <span>
                  产品源 <b>{String(prod?.src ?? '—')}</b>
                </span>
                {Array.isArray(prod?.age) && (
                  <>
                    <span>
                      ORB <b>{num(prod.age[0])?.toFixed(0) ?? '—'}s</b>
                    </span>
                    <span>
                      CLK <b>{num(prod.age[1])?.toFixed(0) ?? '—'}s</b>
                    </span>
                    <span>
                      OSB <b>{num(prod.age[2])?.toFixed(0) ?? '—'}s</b>
                    </span>
                    {hasAtmoNet && (
                      <span>
                        ATM <b>{num(prod.age[3])?.toFixed(0) ?? '—'}s</b>
                      </span>
                    )}
                  </>
                )}
                <span>
                  ZWD <b>{num(atmSum?.zwd)?.toFixed(3) ?? '—'}m</b> ±{num(atmSum?.sig_zwd)?.toFixed(3) ?? '—'}
                </span>
                {hasAtmoNet && (
                  <span>
                    约束ΔPos <b>{num(atmSum?.dpos) !== null ? `${(num(atmSum?.dpos)! * 100).toFixed(1)}cm` : '—'}</b>
                  </span>
                )}
              </div>
              <div className="lab-row-scalpels">
                <button type="button" onClick={() => onDirectCut('reset_zwd', '1', '重置 ZWD')}>
                  重置ZWD
                </button>
                {hasAtmoNet && (
                  <>
                    <button type="button" onClick={() => onDirectCut('mask_atmo', 'trop', '屏蔽湿延迟约束')}>
                      屏对流层
                    </button>
                    <button type="button" onClick={() => onDirectCut('r_trop', '4', '对流层约束 ×4')}>
                      对流×4
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="lab-ct-table-wrap">
              <table className="lab-ct-table">
                <thead>
                  <tr>
                    <th>卫星</th>
                    <th>角色</th>
                    <th>状态</th>
                    <th>滤波 STEC ± σ (m)</th>
                    {hasAtmoNet && <th>区域参考 / 新息 (m)</th>}
                    <th>大气干预</th>
                  </tr>
                </thead>
                <tbody>
                  {atmRows.map((row) => {
                    const sat = String(row.sat ?? '');
                    const role = Number(row.role ?? 0);
                    const st = Number(row.st ?? 0);
                    const stMeta = ATM_STATUS_META[st] ?? ATM_STATUS_META[0];
                    const inno = num(row.inno);
                    return (
                      <tr key={sat} className={st === 2 ? 'diff-degraded' : st === 4 ? 'diff-shifted' : ''}>
                        <td>
                          <strong>{sat}</strong>
                        </td>
                        <td>
                          {role === 2 ? (
                            <span className="lab-role-badge base">★ 单差参考</span>
                          ) : role === 1 ? (
                            <span className="lab-role-badge used">目标星</span>
                          ) : (
                            <span className="lab-role-badge off">未参与</span>
                          )}
                        </td>
                        <td>
                          <span className="lab-role-badge" style={{ borderColor: stMeta.color, color: stMeta.color }}>
                            {stMeta.label}
                          </span>
                        </td>
                        <td className="mono">
                          {num(row.ion)?.toFixed(3) ?? '—'} ± {num(row.sig)?.toFixed(3) ?? '—'}
                        </td>
                        {hasAtmoNet && (
                          <td className="mono">
                            {num(row.ref)?.toFixed(3) ?? '—'} ·{' '}
                            <b className={inno !== null && Math.abs(inno) > 0.15 ? 'hot-text' : ''}>
                              {inno !== null ? `${inno >= 0 ? '+' : ''}${inno.toFixed(3)}` : '—'}
                            </b>
                          </td>
                        )}
                        <td>
                          <div className="lab-row-scalpels">
                            <button type="button" onClick={() => onDirectCut('reset_ion', sat, `重置 ${sat} 电离层`)}>
                              重电离
                            </button>
                            {hasAtmoNet && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => onDirectCut('mask_atmo', sat, `屏蔽 ${sat} 大气约束`)}
                                >
                                  屏大气
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onDirectCut('r_ion', `${sat}:25`, `${sat} 电离×25`)}
                                >
                                  ×25
                                </button>
                              </>
                            )}
                            {role === 2 && (
                              <button type="button" className="warn" onClick={() => onDirectCut('forbid_base', sat)}>
                                禁参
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
          </div>
        ) : (
          /* Schema-Forward Extra / Raw Probe Inspector */
          <div className="lab-extra-view">
            {extraBlocks.length > 0 && (
              <div className="lab-extra-notice">
                检测到引擎新增探针区块：{extraBlocks.map(([k]) => k).join(', ')}（已自动保留并展示）
              </div>
            )}
            <pre className="lab-raw-json">
              {JSON.stringify(extraBlocks.length > 0 ? Object.fromEntries(extraBlocks) : activeDetail, null, 2)}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
