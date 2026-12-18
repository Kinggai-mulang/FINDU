import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { Button, Segmented, Space, Table, Tag, Tooltip } from 'antd';
import { CloseOutlined, ExportOutlined } from '@ant-design/icons';
import type { ResultSet, Solution } from '../../../contracts';
import { fixed, inWindow, sharedResults, summarize, type Window } from '../../analysis';
import { CompareChart } from '../../components/Charts';
import { fileColors } from '../../components/chart-data';
import { NoData, Panel, SolutionTag } from '../../components/common';
import { AtmosphereDiagnostics } from '../../components/AtmosphereDiagnostics';
import { AmbiguityDiagnostics, ObservationDiagnostics } from '../../components/SolverDiagnostics';
import { timeRows } from '../../diagnostics';

export interface CompareTargetMeta {
  sessionKey: string;
  label: string;
  station: string;
  running: boolean;
}

export interface RealtimeComparePanelProps {
  targets: CompareTargetMeta[];
  results: ResultSet[];
  activeSessionKey?: string;
  onSelectSession: (sessionKey: string) => void;
  onRemoveSession: (sessionKey: string) => void;
  onClose: () => void;
  onExportToAnalysis?: () => void;
  historyAction?: ReactNode;
}

const fmtPair = (rms: number | null, std: number | null) =>
  rms !== null && std !== null ? `${rms.toFixed(3)} / ${std.toFixed(3)}` : '—';

export function RealtimeComparePanel({
  targets,
  results,
  activeSessionKey,
  onSelectSession,
  onRemoveSession,
  onClose,
  onExportToAnalysis,
  historyAction,
}: RealtimeComparePanelProps) {
  const [recentMin, setRecentMin] = useState<number>(15);
  const [customWindow, setCustomWindow] = useState<Window>({});
  const [originMode, setOriginMode] = useState<'auto' | 'independent' | 'shared'>('auto');
  const [subTab, setSubTab] = useState<'position' | 'ar' | 'obs'>('position');

  const orderedResults = useMemo(() => {
    const byId = new Map(results.map((r) => [r.id, r]));
    return targets.flatMap((t) => {
      const hit = byId.get(`live-${t.sessionKey}`);
      return hit
        ? [
            {
              ...hit,
              name: t.label && t.label !== t.station ? `${t.station} · ${t.label}` : hit.name || t.station,
            },
          ]
        : [];
    });
  }, [results, targets]);

  const timeDomain = useMemo<Window>(() => {
    if (customWindow.start !== undefined || customWindow.end !== undefined) return customWindow;
    let firstMs = Infinity;
    let lastMs = -Infinity;
    for (const r of orderedResults) {
      const first = r.epochs[0]?.time ?? r.diagnostics?.[0]?.time;
      const last = r.epochs.at(-1)?.time ?? r.diagnostics?.at(-1)?.time;
      if (first) firstMs = Math.min(firstMs, Date.parse(first));
      if (last) lastMs = Math.max(lastMs, Date.parse(last));
    }
    if (!Number.isFinite(lastMs)) return {};
    const start =
      recentMin > 0 && Number.isFinite(firstMs)
        ? Math.max(firstMs, lastMs - recentMin * 60_000)
        : Number.isFinite(firstMs)
          ? firstMs
          : undefined;
    return { start, end: lastMs };
  }, [customWindow, orderedResults, recentMin]);

  const handleTimeRange = useCallback((start: number, end: number) => {
    setCustomWindow({ start, end });
  }, []);

  const samePhysicalStation = useMemo(() => {
    const stations = new Set(targets.map((t) => t.station.trim()).filter(Boolean));
    return stations.size === 1 && targets.length > 1;
  }, [targets]);

  const useSharedOrigin =
    originMode === 'shared' ||
    (originMode === 'auto' &&
      samePhysicalStation &&
      orderedResults.some((r) => !r.referenceXyz || r.referenceXyz.length !== 3));

  const visibleResults = useMemo(() => {
    const base =
      useSharedOrigin && orderedResults.length > 1
        ? sharedResults(orderedResults, orderedResults[0].id, null)
        : orderedResults;
    return base.map((r) => ({
      ...r,
      epochs: inWindow(r.epochs, timeDomain),
      diagnostics: timeRows(r, timeDomain),
    }));
  }, [orderedResults, timeDomain, useSharedOrigin]);

  const summaryRows = useMemo(() => {
    const visById = new Map(visibleResults.map((r) => [r.id, r]));
    return targets.map((t, idx) => {
      const color = fileColors[idx % fileColors.length];
      const r = visById.get(`live-${t.sessionKey}`);
      const epochs = r?.epochs ?? [];
      const lastEpoch = epochs.at(-1);
      const lastDiag = r?.diagnostics?.at(-1);
      const fixCount = epochs.filter(fixed).length;
      const fixRate = epochs.length > 0 ? ((fixCount / epochs.length) * 100).toFixed(1) : '—';
      const eStat = summarize(epochs.map((e) => e.e));
      const nStat = summarize(epochs.map((e) => e.n));
      const uStat = summarize(epochs.map((e) => e.u));
      const rms3d =
        eStat.rms !== null && nStat.rms !== null && uStat.rms !== null
          ? Math.hypot(eStat.rms, nStat.rms, uStat.rms).toFixed(3)
          : '—';
      const ratioVal = typeof lastDiag?.Ratio === 'number' && Number.isFinite(lastDiag.Ratio) ? lastDiag.Ratio : null;
      return {
        key: t.sessionKey,
        color,
        station: t.station,
        label: t.label,
        running: t.running,
        solution: (lastEpoch?.solution ?? 'NONE') as Solution,
        epochCount: epochs.length,
        fixRate,
        eRmsStd: fmtPair(eStat.rms, eStat.std),
        nRmsStd: fmtPair(nStat.rms, nStat.std),
        uRmsStd: fmtPair(uStat.rms, uStat.std),
        rms3d,
        sats: lastEpoch?.satellites ?? (typeof lastDiag?.FloUse === 'number' ? lastDiag.FloUse : null),
        ratio: ratioVal !== null ? ratioVal.toFixed(1) : '—',
        lastTime: lastEpoch?.time?.slice(11, 19) ?? '—',
      };
    });
  }, [targets, visibleResults]);

  const hasAnyEpochs = visibleResults.some((r) => r.epochs.length > 0);

  return (
    <Panel
      className="rt-live-compare-panel"
      title={`多路实时对比 (${targets.length} 路)`}
      extra={
        <Space wrap size={8}>
          <Segmented
            size="small"
            value={subTab}
            onChange={(v) => setSubTab(v as 'position' | 'ar' | 'obs')}
            options={[
              { value: 'position', label: 'ENU 定位曲线' },
              { value: 'ar', label: '模糊度与状态' },
              { value: 'obs', label: '观测与大气' },
            ]}
          />
          <Segmented
            size="small"
            value={useSharedOrigin ? 'shared' : 'independent'}
            onChange={(v) => setOriginMode(v as 'independent' | 'shared')}
            options={[
              { value: 'independent', label: '各自参考原点' },
              { value: 'shared', label: '同站共原点' },
            ]}
          />
          <Segmented
            size="small"
            value={customWindow.start !== undefined ? -1 : recentMin}
            onChange={(v) => {
              const val = Number(v);
              if (val >= 0) {
                setCustomWindow({});
                setRecentMin(val);
              }
            }}
            options={[
              { value: 5, label: '5 分钟' },
              { value: 15, label: '15 分钟' },
              { value: 30, label: '30 分钟' },
              { value: 0, label: '全部历元' },
            ]}
          />
          {customWindow.start !== undefined && (
            <Button size="small" onClick={() => setCustomWindow({})}>
              跟随最新
            </Button>
          )}
          {onExportToAnalysis && hasAnyEpochs && (
            <Tooltip title="将当前对比方案转入「分析对比」页面生成离线详细报告">
              <Button size="small" icon={<ExportOutlined />} onClick={onExportToAnalysis}>
                离线详细分析
              </Button>
            </Tooltip>
          )}
          {historyAction}
          <Button size="small" icon={<CloseOutlined />} onClick={onClose}>
            收起对比
          </Button>
        </Space>
      }
    >
      <div className="rt-compare-chips">
        {targets.map((t, idx) => {
          const color = fileColors[idx % fileColors.length];
          const isCurrent = t.sessionKey === activeSessionKey;
          return (
            <Tag
              key={t.sessionKey}
              closable
              style={{ cursor: 'pointer', margin: 0, borderColor: isCurrent ? color : undefined }}
              onClick={() => onSelectSession(t.sessionKey)}
              onClose={(e) => {
                e.preventDefault();
                onRemoveSession(t.sessionKey);
              }}
            >
              <span className="rt-compare-dot" style={{ background: color }} />
              <strong>{t.station}</strong>
              {t.label && t.label !== t.station ? ` · ${t.label}` : ''}
              {!t.running && ' (未运行)'}
            </Tag>
          );
        })}
      </div>

      <Table
        size="small"
        pagination={false}
        rowKey="key"
        dataSource={summaryRows}
        scroll={{ x: 980 }}
        rowClassName={(r) => (r.key === activeSessionKey ? 'selected-live-row' : '')}
        onRow={(r) => ({
          onClick: () => onSelectSession(r.key),
          style: { cursor: 'pointer' },
        })}
        columns={[
          {
            title: '对比方案 / 测站',
            width: 210,
            render: (_, r) => (
              <Space size={8}>
                <span className="rt-compare-dot" style={{ background: r.color }} />
                <div>
                  <strong>{r.station}</strong>
                  {r.label && r.label !== r.station && (
                    <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{r.label}</div>
                  )}
                </div>
              </Space>
            ),
          },
          {
            title: '当前解',
            width: 88,
            render: (_, r) => <SolutionTag value={r.solution} />,
          },
          {
            title: '历元 / 固定率',
            width: 120,
            render: (_, r) => `${r.epochCount} / ${r.fixRate === '—' ? '—' : `${r.fixRate}%`}`,
          },
          {
            title: 'E RMS / STD (m)',
            width: 135,
            dataIndex: 'eRmsStd',
          },
          {
            title: 'N RMS / STD (m)',
            width: 135,
            dataIndex: 'nRmsStd',
          },
          {
            title: 'U RMS / STD (m)',
            width: 135,
            dataIndex: 'uRmsStd',
          },
          {
            title: '3D RMS (m)',
            width: 95,
            dataIndex: 'rms3d',
          },
          {
            title: '卫星 / Ratio / 时间',
            width: 150,
            render: (_, r) => `${r.sats ?? '—'} 颗 / ${r.ratio} / ${r.lastTime}`,
          },
        ]}
      />

      <div className="rt-compare-charts">
        {!hasAnyEpochs ? (
          <NoData text="已选方案尚未收到有效定位历元；请确保对应测站已开启数据流，收到观测后曲线将每秒自动刷新。" />
        ) : subTab === 'position' ? (
          <CompareChart
            results={visibleResults}
            timeDomain={timeDomain}
            onTimeRange={handleTimeRange}
            allowOriginSelection
          />
        ) : subTab === 'ar' ? (
          <div className="rt-compare-diag-stack">
            <AmbiguityDiagnostics results={visibleResults} timeDomain={timeDomain} onTimeRange={handleTimeRange} />
          </div>
        ) : (
          <div className="rt-compare-diag-stack">
            <ObservationDiagnostics results={visibleResults} timeDomain={timeDomain} onTimeRange={handleTimeRange} />
            <AtmosphereDiagnostics results={visibleResults} timeDomain={timeDomain} onTimeRange={handleTimeRange} />
          </div>
        )}
      </div>
    </Panel>
  );
}
