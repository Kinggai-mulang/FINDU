import { useCallback, useEffect, useMemo, useState } from 'react';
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
  const [overview, setOverview] = useState<HubStorageOverview | null>(null);
  const [rawDays, setRawDays] = useState<number>(7);
  const [solDays, setSolDays] = useState<number>(30);

  // History log filters & selection
  const [search, setSearch] = useState('');
  const [dateFilter, setDateFilter] = useState<string>('ALL');
  const [groupFilter, setGroupFilter] = useState<string>('ALL');
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);

  const loadOverview = useCallback(async () => {
    if (!isDesktop()) return;
    setLoading(true);
    try {
      const data = await engine.getHubStorageOverview();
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

  const filteredLogs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (overview?.historyLogs ?? []).filter((l) => {
      if (dateFilter !== 'ALL' && l.date !== dateFilter) return false;
      if (groupFilter !== 'ALL' && l.groupId !== groupFilter) return false;
      if (!q) return true;
      return (
        l.station.toLowerCase().includes(q) ||
        l.groupName.toLowerCase().includes(q) ||
        l.fileName.toLowerCase().includes(q) ||
        l.date.includes(q)
      );
    });
  }, [dateFilter, groupFilter, overview?.historyLogs, search]);

  const selectedEntries = useMemo(() => {
    const set = new Set(selectedPaths);
    return (overview?.historyLogs ?? []).filter((l) => set.has(l.path));
  }, [overview?.historyLogs, selectedPaths]);

  const selectedStations = useMemo(() => [...new Set(selectedEntries.map((e) => e.station))], [selectedEntries]);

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
    if (!mergeIntoOne && selectedEntries.length > 6) {
      message.warning('单次直接对比建议不超过 6 个日志，或勾选同一测站的多天日志使用「合并多天」');
    }
    setImporting(true);
    try {
      const mergedName = selectedStations.length === 1 ? selectedStations[0] : 'MULTIDAY';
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
      message.success(
        mergeIntoOne
          ? `已合并 ${selectedEntries.length} 天日志（${mergedName}）并跳转至后处理分析`
          : `已加载 ${ids.length} 份历史解算日志至后处理分析`,
      );
      onClose();
      onResults?.(ids);
    } catch (err) {
      message.error(String(err));
    } finally {
      setImporting(false);
    }
  };

  const totalUsed = (overview?.rawBytes ?? 0) + (overview?.solBytes ?? 0);

  return (
    <Drawer
      title={
        <Space size={8}>
          <DatabaseOutlined />
          <span>多天数据归档与历史日志分析</span>
        </Space>
      }
      width={780}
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
              loading={loading}
              pagination={{ pageSize: 8, hideOnSinglePage: true }}
              locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无多天记录文件" /> }}
              dataSource={overview?.days ?? []}
              columns={[
                { title: 'UTC 日期', dataIndex: 'date', width: 120, render: (v: string) => <strong>{v}</strong> },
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
                style={{ width: 200 }}
                placeholder="搜测站名 / 分组 / 文件..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <Select style={{ width: 175 }} value={dateFilter} onChange={setDateFilter} options={dateOptions} />
              <Select style={{ width: 210 }} value={groupFilter} onChange={setGroupFilter} options={groupOptions} />
              <span style={{ marginLeft: 'auto', fontSize: 12.5, color: 'var(--muted)' }}>
                已选 {selectedEntries.length} 份
              </span>
            </div>

            <div className="hub-archive-actions">
              <Space wrap size={8}>
                <Tooltip title="把同一测站连续多天的 SOL_*.log 按时间顺序拼接为一个完整结果并进入后处理分析">
                  <Button
                    type="primary"
                    icon={<MergeCellsOutlined />}
                    loading={importing}
                    disabled={selectedEntries.length < 2}
                    onClick={() => void handleSendToAnalysis(true)}
                  >
                    合并所选 {selectedEntries.length} 天 → 进入分析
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
              {selectedStations.length > 1 && (
                <span style={{ fontSize: 12, color: 'var(--accent-amber)' }}>
                  当前跨 {selectedStations.length} 个不同测站，建议用「直接送入对比」
                </span>
              )}
            </div>

            <Table<HubHistoryLogEntry>
              size="small"
              rowKey="path"
              loading={loading}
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
                  width: 108,
                  render: (v: string) => <Tag style={{ margin: 0 }}>{v}</Tag>,
                },
                {
                  title: '测站 / 分组',
                  key: 'station',
                  render: (_, r) => (
                    <div>
                      <strong>{r.station}</strong>
                      <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{r.groupName}</div>
                    </div>
                  ),
                },
                {
                  title: '日志文件',
                  dataIndex: 'fileName',
                  ellipsis: true,
                  render: (v: string) => <span style={{ fontSize: 12 }}>{v}</span>,
                },
                {
                  title: '大小',
                  dataIndex: 'sizeBytes',
                  width: 88,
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
