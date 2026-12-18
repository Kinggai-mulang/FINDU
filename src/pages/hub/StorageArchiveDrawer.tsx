import { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import {
  App as AntApp,
  Button,
  Drawer,
  Empty,
  Input,
  InputNumber,
  Segmented,
  Select,
  Space,
  Table,
  Tag,
  Tooltip,
} from 'antd';
import {
  ClearOutlined,
  CompressOutlined,
  DatabaseOutlined,
  FolderOpenOutlined,
  LineChartOutlined,
  MergeCellsOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import type { HubHistoryLogEntry, HubStorageOverview } from '../../../contracts';
import { isDesktop } from '../../services/files';
import { workbenchEngine as engine } from '../../services/native-engine';
import { formatBytes } from './helpers';

export interface StorageArchiveDrawerProps {
  open: boolean;
  initialTab?: 'overview' | 'history';
  initialStationFilter?: string;
  onClose: () => void;
  onResults?: (ids: string[]) => void;
}

// Module-level cache lets the archive drawer open instantaneously with previous stats while refreshing silently.
let cachedStorageOverview: HubStorageOverview | null = null;

export function StorageArchiveDrawer({
  open,
  initialTab = 'overview',
  initialStationFilter = '',
  onClose,
  onResults,
}: StorageArchiveDrawerProps) {
  const { message } = AntApp.useApp();
  const [tab, setTab] = useState<'overview' | 'history'>(initialTab);
  const [loading, setLoading] = useState(false);
  const [maintaining, setMaintaining] = useState(false);
  const [importing, setImporting] = useState(false);
  const [overview, setOverview] = useState<HubStorageOverview | null>(() => cachedStorageOverview);
  const [rawDays, setRawDays] = useState<number>(() => cachedStorageOverview?.rawRetentionDays ?? 7);
  const [solDays, setSolDays] = useState<number>(() => cachedStorageOverview?.solRetentionDays ?? 30);

  // History log filters & selection
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [dateFilter, setDateFilter] = useState<string>('ALL');
  const [groupFilter, setGroupFilter] = useState<string>('ALL');
  const [instanceFilter, setInstanceFilter] = useState<string>('ALL');
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);

  const loadOverview = useCallback(async () => {
    if (!isDesktop()) return;
    setLoading(true);
    try {
      const data = await engine.getHubStorageOverview();
      cachedStorageOverview = data;
      setOverview(data);
      setRawDays(data.rawRetentionDays);
      setSolDays(data.solRetentionDays);
    } catch (err) {
      message.error(String(err));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setSearch(initialStationFilter);
    setDateFilter('ALL');
    setGroupFilter('ALL');
    setInstanceFilter('ALL');
    setSelectedPaths([]);
    void loadOverview();
  }, [initialStationFilter, initialTab, loadOverview, open]);

  const dateOptions = useMemo(() => {
    const dates = [...new Set((overview?.historyLogs ?? []).map((l) => l.date))].sort((a, b) => b.localeCompare(a));
    return [{ value: 'ALL', label: `全部日期 (${dates.length} 天)` }, ...dates.map((d) => ({ value: d, label: d }))];
  }, [overview?.historyLogs]);

  const groupOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const l of overview?.historyLogs ?? []) {
      if (!map.has(l.groupId)) map.set(l.groupId, l.groupName);
    }
    return [
      { value: 'ALL', label: '全部分组' },
      ...[...map.entries()].map(([id, name]) => ({ value: id, label: name })),
    ];
  }, [overview?.historyLogs]);

  const instanceOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const l of overview?.historyLogs ?? []) {
      if (groupFilter !== 'ALL' && l.groupId !== groupFilter) continue;
      const key = `${l.groupId}::${l.instanceId}`;
      if (!map.has(key)) {
        const base = l.label && l.label !== l.station ? l.label : l.station;
        const extra = [l.mode, l.productLabel].filter(Boolean).join(' · ');
        const tag = extra && !base.includes(extra) ? `${base} (${extra})` : base;
        map.set(key, tag);
      }
    }
    return [
      { value: 'ALL', label: `全部实例 (${map.size})` },
      ...[...map.entries()].map(([key, label]) => ({ value: key, label })),
    ];
  }, [groupFilter, overview?.historyLogs]);

  // Count how many distinct instances share the same (station, label, productLabel) to decide whether to show short ID.
  const duplicateSignatureKeys = useMemo(() => {
    const sigToInstances = new Map<string, Set<string>>();
    for (const l of overview?.historyLogs ?? []) {
      const sig = `${l.groupId}|${l.station}|${l.label}|${l.mode ?? ''}|${l.productLabel ?? ''}`;
      const set = sigToInstances.get(sig) ?? new Set<string>();
      set.add(l.instanceId);
      sigToInstances.set(sig, set);
    }
    const dups = new Set<string>();
    for (const [sig, set] of sigToInstances.entries()) {
      if (set.size > 1) dups.add(sig);
    }
    return dups;
  }, [overview?.historyLogs]);

  const filteredLogs = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return (overview?.historyLogs ?? []).filter((l) => {
      if (dateFilter !== 'ALL' && l.date !== dateFilter) return false;
      if (groupFilter !== 'ALL' && l.groupId !== groupFilter) return false;
      if (instanceFilter !== 'ALL' && `${l.groupId}::${l.instanceId}` !== instanceFilter) return false;
      if (!q) return true;
      return (
        l.station.toLowerCase().includes(q) ||
        l.label.toLowerCase().includes(q) ||
        (l.mode ?? '').toLowerCase().includes(q) ||
        (l.productLabel ?? '').toLowerCase().includes(q) ||
        l.instanceId.toLowerCase().includes(q) ||
        l.groupName.toLowerCase().includes(q) ||
        l.fileName.toLowerCase().includes(q) ||
        l.date.includes(q)
      );
    });
  }, [dateFilter, deferredSearch, groupFilter, instanceFilter, overview?.historyLogs]);

  const selectedEntries = useMemo(() => {
    const set = new Set(selectedPaths);
    return (overview?.historyLogs ?? []).filter((l) => set.has(l.path));
  }, [overview?.historyLogs, selectedPaths]);

  const selectedInstanceKeys = useMemo(
    () => [...new Set(selectedEntries.map((e) => `${e.groupId}::${e.instanceId}`))],
    [selectedEntries],
  );
  const selectedDates = useMemo(() => [...new Set(selectedEntries.map((e) => e.date))], [selectedEntries]);

  const handleMaintain = async (compressPastRaw: boolean, cleanExpired: boolean) => {
    setMaintaining(true);
    try {
      const res = await engine.maintainHubStorage({
        compressPastRaw,
        cleanExpired,
        rawRetentionDays: rawDays,
        solRetentionDays: solDays,
      });
      const notes: string[] = [];
      if (res.movedLegacyFiles > 0) notes.push(`归档旧文件 ${res.movedLegacyFiles} 个`);
      if (res.compressedFiles > 0)
        notes.push(`压缩历史原始流 ${res.compressedFiles} 个（节省 ${formatBytes(res.savedBytes)}）`);
      if (res.deletedRawFiles + res.deletedSolFiles > 0) {
        notes.push(
          `清理过期文件 ${res.deletedRawFiles + res.deletedSolFiles} 个（释放 ${formatBytes(res.deletedBytes)}）`,
        );
      }
      message.success(notes.length ? `整理完成：${notes.join('，')}` : '目录已整齐，暂无需要压缩或清理的历史文件');
      await loadOverview();
    } catch (err) {
      message.error(String(err));
    } finally {
      setMaintaining(false);
    }
  };

  const handleSendToAnalysis = async (mergeIntoOne: boolean) => {
    if (!selectedEntries.length) {
      message.info('请先勾选至少 1 个历史 SOL.log 文件');
      return;
    }
    if (mergeIntoOne && selectedEntries.length < 2) {
      message.info('请至少勾选 2 个不同日期的日志再执行多天合并');
      return;
    }
    if (mergeIntoOne && selectedInstanceKeys.length > 1) {
      message.warning(
        '当前勾选了多个不同解算实例，无法直接拼接；请使用「直接送入分析 / 对比」，或只勾选同一实例的多天日志',
      );
      return;
    }
    if (!mergeIntoOne && selectedEntries.length > 6) {
      message.warning('单次直接对比建议不超过 6 个日志，或勾选同一实例的多天日志使用「合并多天」');
    }
    setImporting(true);
    try {
      const first = selectedEntries[0];
      const mergedName =
        selectedInstanceKeys.length === 1 && first
          ? [first.label || first.station, first.productLabel].filter(Boolean).join('_')
          : 'MULTIDAY';
      const prepared = await engine.prepareHubHistoryLogs(
        selectedEntries.map((e) => e.path),
        mergeIntoOne,
        mergedName,
      );
      const ids = await engine.importResults(prepared);
      if (!ids.length) {
        message.warning('所选日志未解析出有效定位历元');
        return;
      }
      const activeIds = ids.slice(0, 6);
      message.success(
        mergeIntoOne
          ? `已合并 ${selectedDates.length} 天（${selectedEntries.length} 份）日志（${first?.label || first?.station || mergedName}）并跳转至后处理分析`
          : ids.length > 6
            ? `已导入全部 ${ids.length} 份历史日志至结果工作区，默认对比前 6 路`
            : `已加载 ${ids.length} 份历史解算日志至后处理分析`,
      );
      onClose();
      onResults?.(activeIds);
    } catch (err) {
      message.error(String(err));
    } finally {
      setImporting(false);
    }
  };

  const totalUsed = (overview?.rawBytes ?? 0) + (overview?.solBytes ?? 0);
  const todayUtc = new Date().toISOString().slice(0, 10);

  return (
    <Drawer
      title={
        <Space size={8}>
          <DatabaseOutlined />
          <span>多天数据归档与历史日志分析</span>
        </Space>
      }
      width={860}
      open={open}
      onClose={onClose}
      extra={
        <Space size={8}>
          <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void loadOverview()}>
            刷新扫描
          </Button>
          <Button
            size="small"
            icon={<FolderOpenOutlined />}
            onClick={() => void engine.openHubStorageRoot('raw').catch((e) => message.error(String(e)))}
          >
            原始流目录
          </Button>
          <Button
            size="small"
            icon={<FolderOpenOutlined />}
            onClick={() => void engine.openHubStorageRoot('hub').catch((e) => message.error(String(e)))}
          >
            解算日志目录
          </Button>
        </Space>
      }
    >
      <div className="hub-cfg-stack">
        <Segmented
          block
          value={tab}
          onChange={(v) => setTab(v as 'overview' | 'history')}
          options={[
            {
              value: 'overview',
              label: `按天归档与清理 (${overview?.days.length ?? 0} 天 · ${formatBytes(totalUsed)})`,
            },
            {
              value: 'history',
              label: `历史 SOL.log 一键分析 (${overview?.historyLogs.length ?? 0} 份)`,
            },
          ]}
        />

        {tab === 'overview' && (
          <>
            <div className="hub-archive-metrics">
              <div className="hub-archive-metric-card">
                <span>原始数据流占盘 (RTCM3 / GZ)</span>
                <strong>{formatBytes(overview?.rawBytes ?? 0)}</strong>
                <small>{overview?.rawFiles ?? 0} 个文件 · 按 YYYY-MM-DD/分类 存放</small>
              </div>
              <div className="hub-archive-metric-card">
                <span>解算日志占盘 (SOL / NMEA)</span>
                <strong>{formatBytes(overview?.solBytes ?? 0)}</strong>
                <small>{overview?.solFiles ?? 0} 个文件 · 1 级分日持续记录</small>
              </div>
              <div className="hub-archive-metric-card">
                <span>数据盘剩余可用空间</span>
                <strong style={{ color: 'var(--accent-green)' }}>{formatBytes(overview?.diskFreeBytes ?? 0)}</strong>
                <small>总容量 {formatBytes(overview?.diskTotalBytes ?? 0)}</small>
              </div>
            </div>

            <section className="hub-cfg-card">
              <div className="hub-cfg-card-head">
                <span className="hub-cfg-card-title">多天保留策略与一键整理</span>
                <Tag style={{ margin: 0 }}>当日正在写入的文件永不压缩或删除</Tag>
              </div>
              <div className="hub-cfg-row2">
                <div className="hub-field">
                  <div className="hub-cfg-field-label">
                    <span>原始流保留天数（超期清理）</span>
                  </div>
                  <InputNumber
                    min={1}
                    max={365}
                    addonAfter="天"
                    style={{ width: '100%' }}
                    value={rawDays}
                    onChange={(v) => setRawDays(Number(v) || 7)}
                  />
                </div>
                <div className="hub-field">
                  <div className="hub-cfg-field-label">
                    <span>SOL.log 保留天数（0 = 永久保留）</span>
                  </div>
                  <InputNumber
                    min={0}
                    max={3650}
                    addonAfter="天"
                    style={{ width: '100%' }}
                    value={solDays}
                    onChange={(v) => setSolDays(Math.max(0, Number(v) || 0))}
                  />
                </div>
              </div>
              <Space wrap size={10}>
                <Button
                  type="primary"
                  icon={<CompressOutlined />}
                  loading={maintaining}
                  onClick={() => void handleMaintain(true, false)}
                >
                  整理目录并 gzip 压缩历史原始流
                </Button>
                <Button
                  danger
                  icon={<ClearOutlined />}
                  loading={maintaining}
                  onClick={() => void handleMaintain(true, true)}
                >
                  保存策略并执行过期清理
                </Button>
              </Space>
            </section>

            <Table
              size="small"
              rowKey="date"
              loading={loading && !overview}
              pagination={{ pageSize: 8, hideOnSinglePage: true }}
              locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无多天记录文件" /> }}
              dataSource={overview?.days ?? []}
              columns={[
                {
                  title: 'UTC 日期',
                  dataIndex: 'date',
                  width: 168,
                  render: (v: string) => (
                    <Space size={6}>
                      <strong>{v}</strong>
                      {v > todayUtc && (
                        <Tooltip title="该目录日期晚于当前本机 UTC，通常为旧版引擎 GPS 周偏移遗留目录">
                          <Tag color="warning" style={{ margin: 0 }}>
                            未来日期
                          </Tag>
                        </Tooltip>
                      )}
                    </Space>
                  ),
                },
                {
                  title: '原始流 (RTCM3)',
                  key: 'raw',
                  render: (_, row) => (
                    <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {formatBytes(row.rawBytes)} · {row.rawFiles} 份
                      {row.compressedFiles > 0 && (
                        <Tag color="cyan" style={{ marginLeft: 6 }}>
                          已压缩 {row.compressedFiles}
                        </Tag>
                      )}
                    </span>
                  ),
                },
                {
                  title: '解算日志 (SOL)',
                  key: 'sol',
                  render: (_, row) => (
                    <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {formatBytes(row.solBytes)} · {row.solFiles} 份
                    </span>
                  ),
                },
                {
                  title: '操作',
                  width: 110,
                  render: (_, row) => (
                    <Button
                      size="small"
                      type="link"
                      onClick={() => {
                        setDateFilter(row.date);
                        setTab('history');
                      }}
                    >
                      查看当日日志
                    </Button>
                  ),
                },
              ]}
            />
          </>
        )}

        {tab === 'history' && (
          <>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <Input
                allowClear
                style={{ width: 185 }}
                placeholder="搜测站 / 产品 / 实例 / 分组..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <Select style={{ width: 155 }} value={dateFilter} onChange={setDateFilter} options={dateOptions} />
              <Select
                style={{ width: 195 }}
                value={groupFilter}
                onChange={(v) => {
                  setGroupFilter(v);
                  setInstanceFilter('ALL');
                }}
                options={groupOptions}
              />
              <Select
                style={{ width: 205 }}
                value={instanceFilter}
                onChange={setInstanceFilter}
                options={instanceOptions}
              />
              <span style={{ marginLeft: 'auto', fontSize: 12.5, color: 'var(--muted)' }}>
                已选 {selectedEntries.length} 份
              </span>
            </div>

            <div className="hub-archive-actions">
              <Space wrap size={8}>
                <Tooltip
                  title={
                    selectedInstanceKeys.length > 1
                      ? '当前勾选了多个不同实例/产品，不能直接拼接；请使用「直接送入分析 / 对比」，或只勾选同一实例的多天日志'
                      : '把同一解算实例连续多天的 SOL_*.log 按时间顺序拼接为一个完整结果并进入后处理分析'
                  }
                >
                  <Button
                    type="primary"
                    icon={<MergeCellsOutlined />}
                    loading={importing}
                    disabled={selectedEntries.length < 2 || selectedInstanceKeys.length > 1}
                    onClick={() => void handleSendToAnalysis(true)}
                  >
                    {selectedEntries.length > 0 && selectedInstanceKeys.length <= 1
                      ? `合并所选 ${selectedDates.length} 天（${selectedEntries.length} 份）→ 进入分析`
                      : '合并同一实例多天 → 进入分析'}
                  </Button>
                </Tooltip>
                <Tooltip title="直接导入所选 1 份或多份（2–6 份）SOL.log 至后处理分析 / 对比视图">
                  <Button
                    icon={<LineChartOutlined />}
                    loading={importing}
                    disabled={selectedEntries.length === 0}
                    onClick={() => void handleSendToAnalysis(false)}
                  >
                    直接送入分析 / 对比 ({selectedEntries.length})
                  </Button>
                </Tooltip>
              </Space>
              {selectedInstanceKeys.length > 1 && (
                <span style={{ fontSize: 12, color: 'var(--accent-amber)' }}>
                  当前跨 {selectedInstanceKeys.length} 个不同解算实例，请用「直接送入分析 /
                  对比」横评，或筛选单个实例再合并多天
                </span>
              )}
            </div>

            <Table<HubHistoryLogEntry>
              size="small"
              rowKey="path"
              loading={loading && !overview}
              pagination={{ pageSize: 10, showSizeChanger: false }}
              rowSelection={{
                selectedRowKeys: selectedPaths,
                onChange: (keys) => setSelectedPaths(keys.map(String)),
              }}
              dataSource={filteredLogs}
              locale={{
                emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无可分析的历史 SOL.log" />,
              }}
              columns={[
                {
                  title: '日期',
                  dataIndex: 'date',
                  width: 106,
                  render: (v: string) => <Tag style={{ margin: 0 }}>{v}</Tag>,
                },
                {
                  title: '测站 / 解算实例 / 产品',
                  key: 'station',
                  render: (_, r) => {
                    const sig = `${r.groupId}|${r.station}|${r.label}|${r.mode ?? ''}|${r.productLabel ?? ''}`;
                    const showShortId = duplicateSignatureKeys.has(sig);
                    const shortId = r.instanceId.replace(/^inst-/, '').slice(0, 8);
                    const displayTitle = r.label && r.label !== r.station ? r.label : r.station;
                    const showStationPrefix =
                      r.label && r.label !== r.station && !r.label.toLowerCase().includes(r.station.toLowerCase());
                    return (
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong>{showStationPrefix ? `${r.station} · ${displayTitle}` : displayTitle}</strong>
                          {r.mode && (
                            <Tag color="geekblue" bordered={false} style={{ margin: 0, fontSize: 11 }}>
                              {r.mode}
                            </Tag>
                          )}
                          {r.productLabel && (
                            <Tag color="cyan" bordered={false} style={{ margin: 0, fontSize: 11 }}>
                              {r.productLabel}
                            </Tag>
                          )}
                          {showShortId && shortId && (
                            <Tag bordered={false} style={{ margin: 0, fontSize: 10.5 }}>
                              #{shortId}
                            </Tag>
                          )}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2 }}>{r.groupName}</div>
                      </div>
                    );
                  },
                },
                {
                  title: '日志文件',
                  dataIndex: 'fileName',
                  ellipsis: true,
                  render: (v: string, r) => (
                    <Tooltip title={r.path}>
                      <span style={{ fontSize: 12 }}>{v}</span>
                    </Tooltip>
                  ),
                },
                {
                  title: '大小',
                  dataIndex: 'sizeBytes',
                  width: 84,
                  render: (v: number) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{formatBytes(v)}</span>,
                },
              ]}
            />
          </>
        )}
      </div>
    </Drawer>
  );
}
