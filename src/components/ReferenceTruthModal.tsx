/**
 * Unified Dynamic Kinematic Reference Truth Configurator Modal.
 *
 * Shared cleanly between Post-Processing Analysis/Compare (`Analysis.tsx`) and Surgical Lab (`SurgicalLab.tsx`).
 * Supports HW_TRJ (.ref), RTKLIB (.pos), NMEA-0183 (GGA), IPSPOS/FINDU (SOL.log), and Custom Text/CSV
 * with interactive column mapping, saved presets, sampling-rate mismatch alignment controls, and leap-second hints.
 */
import { useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, Checkbox, Input, InputNumber, Modal, Select, Space, Spin, Tag, Tooltip } from 'antd';
import {
  AimOutlined,
  CheckCircleOutlined,
  DeleteOutlined,
  FolderOpenOutlined,
  SaveOutlined,
  ThunderboltOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import {
  DEFAULT_TRUTH_ALIGN,
  TRUTH_FORMAT_LABELS,
  type CustomCoordKind,
  type CustomDelimiter,
  type CustomTimeKind,
  type CustomTruthMapping,
  type TruthAlignOptions,
  type TruthAlignStats,
  type TruthFilePreview,
  type TruthFormat,
  type TruthSourceConfig,
  type TruthTrajectorySummary,
} from '../../contracts';
import { isDesktop } from '../services/files';
import {
  deleteCustomTruthPreset,
  listCustomTruthPresets,
  referenceTruthClient,
  saveCustomTruthPreset,
  type SavedCustomTruthPreset,
} from '../services/reference-truth';
import '../reference-truth.css';

interface ReferenceTruthModalProps {
  open: boolean;
  title?: string;
  initialConfig?: TruthSourceConfig | null;
  /** Optional default UTC date (`YYYY-MM-DD`) derived from the active rover result (for GGA-only NMEA). */
  defaultFallbackDateUtc?: string | null;
  /** Latest alignment statistics from evaluating the bound truth against current rover epochs. */
  alignStats?: TruthAlignStats | null;
  onCancel: () => void;
  onApply: (config: TruthSourceConfig, summary: TruthTrajectorySummary) => void;
  onClear?: () => void;
}

const DEFAULT_CUSTOM_MAPPING: CustomTruthMapping = {
  delimiter: 'auto',
  skipLines: 1,
  timeKind: 'gpst_week_tow',
  timeCols: [0, 1],
  coordKind: 'ecef_xyz',
  coordCols: [2, 3, 4],
  velCols: null,
  qualityCol: null,
  fixedQualityValues: ['1', 'Fixed', '4', '7', '8'],
  sigmaCols: null,
  sigmaIsVariance: false,
};

function guessCustomMapping(preview: TruthFilePreview): CustomTruthMapping {
  const cols = preview.suggestedColumns.map((c) => c.toLowerCase());
  const firstRow = preview.sampleRows[0] ?? [];
  const findIdx = (patterns: string[]) => cols.findIndex((c) => patterns.some((p) => c.includes(p)));

  let timeKind: CustomTimeKind = 'gpst_week_tow';
  let timeCols: number[] = [0, 1];
  const weekIdx = findIdx(['week']);
  const towIdx = findIdx(['gpstime', 'tow', 'sow']);
  if (weekIdx >= 0 && towIdx >= 0) {
    timeKind = 'gpst_week_tow';
    timeCols = [weekIdx, towIdx];
  } else if (firstRow[0]?.includes('/') || firstRow[0]?.includes('-')) {
    timeKind = 'gpst_date_time';
    timeCols = firstRow[1]?.includes(':') ? [0, 1] : [0];
  } else if (firstRow[0] && Number(firstRow[0]) > 1e9) {
    timeKind = 'unix_sec';
    timeCols = [0];
  }

  let coordKind: CustomCoordKind = 'ecef_xyz';
  let coordCols: [number, number, number] = [2, 3, 4];
  const xIdx = findIdx(['x-ecef', 'ecef_x', 'x_ecef', 'x(m)']);
  const yIdx = findIdx(['y-ecef', 'ecef_y', 'y_ecef', 'y(m)']);
  const zIdx = findIdx(['z-ecef', 'ecef_z', 'z_ecef', 'z(m)']);
  const latIdx = findIdx(['lat']);
  const lonIdx = findIdx(['lon']);
  const hIdx = findIdx(['h-ell', 'height', 'alt', 'ell']);
  if (xIdx >= 0 && yIdx >= 0 && zIdx >= 0) {
    coordKind = 'ecef_xyz';
    coordCols = [xIdx, yIdx, zIdx];
  } else if (latIdx >= 0 && lonIdx >= 0 && hIdx >= 0) {
    coordKind = 'blh_deg';
    coordCols = [latIdx, lonIdx, hIdx];
  } else {
    // Check magnitude of cols 2..4 to distinguish ECEF vs BLH
    const c0 = Number(firstRow[2]);
    const c1 = Number(firstRow[3]);
    const c2 = Number(firstRow[4]);
    if (Number.isFinite(c0) && Number.isFinite(c1) && Number.isFinite(c2)) {
      if (Math.hypot(c0, c1, c2) < 1e6 && Math.abs(c0) <= 90 && Math.abs(c1) <= 360) {
        coordKind = 'blh_deg';
      }
    }
  }

  const vxIdx = findIdx(['vx-ecef', 'vx']);
  const vyIdx = findIdx(['vy-ecef', 'vy']);
  const vzIdx = findIdx(['vz-ecef', 'vz']);
  const velCols: [number, number, number] | null =
    vxIdx >= 0 && vyIdx >= 0 && vzIdx >= 0 ? [vxIdx, vyIdx, vzIdx] : null;
  const qIdx = cols.findIndex((c) => c === 'q' || c === 'quality' || c === 'ambstatus' || c === 'stat');

  return {
    delimiter: preview.suggestedDelimiter,
    skipLines: preview.suggestedSkipLines,
    timeKind,
    timeCols,
    coordKind,
    coordCols,
    velCols,
    qualityCol: qIdx >= 0 ? qIdx : null,
    fixedQualityValues: ['1', 'Fixed', '4', '7', '8'],
    sigmaCols: null,
    sigmaIsVariance: false,
  };
}

export function TruthAlignStatsBar({
  stats,
  onApplyLeapOffset,
}: {
  stats: TruthAlignStats;
  onApplyLeapOffset?: (offsetSec: number) => void;
}) {
  const total = Math.max(1, stats.totalEpochs);
  const exactPct = (stats.exactMatched / total) * 100;
  const interpCount = stats.interpolatedHermite + stats.interpolatedLinear;
  const interpPct = (interpCount / total) * 100;

  return (
    <div className="rt-align-bar">
      <div className="rt-align-track" role="img" aria-label={`真值对齐覆盖率 ${stats.coveragePct.toFixed(1)}%`}>
        <div className="rt-align-seg-exact" style={{ width: `${Math.min(100, exactPct)}%` }} />
        <div className="rt-align-seg-interp" style={{ width: `${Math.min(100 - exactPct, interpPct)}%` }} />
      </div>
      <div className="rt-align-meta">
        <Space size={10} wrap>
          <span>
            覆盖率{' '}
            <b style={{ color: stats.coveragePct >= 50 ? '#79f2cc' : '#ffd584' }}>{stats.coveragePct.toFixed(1)}%</b>
          </span>
          <span>精确 {stats.exactMatched}</span>
          {interpCount > 0 && (
            <span>
              插值 {interpCount}
              {stats.interpolatedHermite > 0 ? ' (Hermite)' : ' (线性)'}
            </span>
          )}
          <span>未覆盖 {stats.unmatched}</span>
        </Space>
        <Space size={8}>
          {stats.truthRateHz != null && stats.roverRateHz != null && (
            <span className={Math.abs(stats.truthRateHz - stats.roverRateHz) > 0.15 ? 'rt-pill warn' : 'rt-pill'}>
              真值 {stats.truthRateHz} Hz vs 实测 {stats.roverRateHz} Hz
            </span>
          )}
        </Space>
      </div>
      {stats.suspectedLeapSecOffset !== null && (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 4 }}
          message={`检测到疑似 GPST / UTC 闰秒偏差（${stats.suspectedLeapSecOffset > 0 ? '+' : ''}${stats.suspectedLeapSecOffset}s）`}
          description={
            <Space size={8} wrap>
              <span>当前历元几乎无匹配，但补偿 {stats.suspectedLeapSecOffset} 秒后可大幅命中真值。</span>
              {onApplyLeapOffset && (
                <Button size="small" type="primary" onClick={() => onApplyLeapOffset(stats.suspectedLeapSecOffset!)}>
                  一键应用 {stats.suspectedLeapSecOffset > 0 ? '+' : ''}
                  {stats.suspectedLeapSecOffset}s 补偿
                </Button>
              )}
            </Space>
          }
        />
      )}
    </div>
  );
}

export default function ReferenceTruthModal({
  open,
  title = '动态轨迹参考真值配置',
  initialConfig,
  defaultFallbackDateUtc,
  alignStats,
  onCancel,
  onApply,
  onClear,
}: ReferenceTruthModalProps) {
  const { message } = App.useApp();
  const desktop = isDesktop();

  const [path, setPath] = useState(initialConfig?.path ?? '');
  const [format, setFormat] = useState<TruthFormat>(initialConfig?.format ?? 'auto');
  const [fallbackDateUtc, setFallbackDateUtc] = useState(
    initialConfig?.fallbackDateUtc ?? defaultFallbackDateUtc ?? '',
  );
  const [customMapping, setCustomMapping] = useState<CustomTruthMapping>(
    initialConfig?.customMapping ?? DEFAULT_CUSTOM_MAPPING,
  );
  const [align, setAlign] = useState<TruthAlignOptions>(initialConfig?.align ?? { ...DEFAULT_TRUTH_ALIGN });

  const [preview, setPreview] = useState<TruthFilePreview | null>(null);
  const [summary, setSummary] = useState<TruthTrajectorySummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [presets, setPresets] = useState<SavedCustomTruthPreset[]>(() => listCustomTruthPresets());
  const [presetName, setPresetName] = useState('');

  useEffect(() => {
    if (!open) return;
    setPath(initialConfig?.path ?? '');
    setFormat(initialConfig?.format ?? 'auto');
    setFallbackDateUtc(initialConfig?.fallbackDateUtc ?? defaultFallbackDateUtc ?? '');
    setCustomMapping(initialConfig?.customMapping ?? DEFAULT_CUSTOM_MAPPING);
    setAlign(initialConfig?.align ?? { ...DEFAULT_TRUTH_ALIGN });
    setError(null);
    if (initialConfig?.path && desktop) {
      void inspectAndLoad(initialConfig.path, initialConfig.format, initialConfig.customMapping ?? null);
    } else {
      setPreview(null);
      setSummary(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const effectiveFormat: TruthFormat = format === 'auto' ? (preview?.detectedFormat ?? 'auto') : format;

  const buildConfig = (
    overridePath?: string,
    overrideFormat?: TruthFormat,
    overrideMap?: CustomTruthMapping | null,
  ): TruthSourceConfig => {
    const f = overrideFormat ?? format;
    const eff = f === 'auto' ? (preview?.detectedFormat ?? 'auto') : f;
    return {
      path: (overridePath ?? path).trim(),
      format: f,
      customMapping: eff === 'custom_text' ? (overrideMap ?? customMapping) : null,
      fallbackDateUtc: fallbackDateUtc.trim() || null,
      align,
    };
  };

  const inspectAndLoad = async (
    targetPath: string,
    targetFormat: TruthFormat = 'auto',
    existingMap: CustomTruthMapping | null = null,
  ) => {
    const clean = targetPath.trim();
    if (!clean || !desktop) return;
    setLoading(true);
    setError(null);
    try {
      const pv = await referenceTruthClient.preview(clean);
      setPreview(pv);
      const nextMap = existingMap ?? guessCustomMapping(pv);
      if (!existingMap) setCustomMapping(nextMap);

      const resolved = targetFormat === 'auto' ? pv.detectedFormat : targetFormat;
      const cfg: TruthSourceConfig = {
        path: clean,
        format: targetFormat,
        customMapping: resolved === 'custom_text' ? nextMap : null,
        fallbackDateUtc: (fallbackDateUtc || defaultFallbackDateUtc || '').trim() || null,
        align,
      };
      const sum = await referenceTruthClient.load(cfg);
      setSummary(sum);
    } catch (e) {
      setSummary(null);
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  const pickTruthFile = async () => {
    try {
      const { open: openDialog } = await import('@tauri-apps/plugin-dialog');
      const picked = await openDialog({
        multiple: false,
        filters: [
          {
            name: '动态参考真值 (HW_TRJ / POS / NMEA / LOG / CSV)',
            extensions: ['ref', 'pos', 'nmea', 'gga', 'log', 'csv', 'txt'],
          },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      const file = Array.isArray(picked) ? picked[0] : picked;
      if (!file) return;
      setPath(file);
      setFormat('auto');
      await inspectAndLoad(file, 'auto', null);
    } catch (e) {
      message.error(String(e));
    }
  };

  const handleReload = async () => {
    if (!path.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const cfg = buildConfig();
      const sum = await referenceTruthClient.load(cfg);
      setSummary(sum);
    } catch (e) {
      setSummary(null);
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  const handleConfirm = async () => {
    if (!path.trim()) {
      message.warning('请先选择参考真值文件');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const cfg = buildConfig();
      const sum = await referenceTruthClient.load(cfg);
      setSummary(sum);
      onApply(cfg, sum);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  const colRoleClass = useMemo(() => {
    const map = new Map<number, string>();
    for (const c of customMapping.timeCols) map.set(c, 'col-time');
    for (const c of customMapping.coordCols) map.set(c, 'col-pos');
    if (customMapping.velCols) for (const c of customMapping.velCols) map.set(c, 'col-vel');
    if (customMapping.qualityCol != null) map.set(customMapping.qualityCol, 'col-q');
    return map;
  }, [customMapping]);

  const maxPreviewCols = useMemo(() => {
    const rowMax = preview?.sampleRows.reduce((m, r) => Math.max(m, r.length), 0) ?? 0;
    return Math.min(24, Math.max(rowMax, preview?.suggestedColumns.length ?? 0));
  }, [preview]);

  return (
    <Modal
      open={open}
      onCancel={onCancel}
      width={780}
      title={
        <Space size={8}>
          <AimOutlined style={{ color: '#38d9a9' }} />
          <span>{title}</span>
          <Tag color="cyan" style={{ margin: 0 }}>
            仅后处理 / 实验台 · 忽略姿态角
          </Tag>
        </Space>
      }
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
          <div>
            {initialConfig && onClear && (
              <Button danger onClick={onClear}>
                解除动态真值
              </Button>
            )}
          </div>
          <Space>
            <Button onClick={onCancel}>取消</Button>
            <Button
              type="primary"
              icon={<CheckCircleOutlined />}
              loading={loading}
              disabled={!path.trim() || !desktop}
              onClick={() => void handleConfirm()}
            >
              应用动态真值并重算误差
            </Button>
          </Space>
        </div>
      }
    >
      <div className="rt-modal-body">
        {/* 1. File Selection & Format Detection */}
        <div className="rt-drop-card">
          <div className="rt-file-row">
            <Input
              value={path}
              onChange={(e) => setPath(e.target.value)}
              onPressEnter={() => void inspectAndLoad(path, format, format === 'custom_text' ? customMapping : null)}
              placeholder="选择或粘贴动态参考真值文件（HW_TRJ .ref / RTKLIB .pos / NMEA / IPSPOS .log / CSV）"
            />
            <Button icon={<FolderOpenOutlined />} disabled={!desktop || loading} onClick={() => void pickTruthFile()}>
              浏览文件
            </Button>
            <Button disabled={!path.trim() || !desktop || loading} onClick={() => void handleReload()}>
              解析验证
            </Button>
          </div>
          <div className="rt-format-chips">
            <span>解析格式：</span>
            <Select
              size="small"
              style={{ width: 220 }}
              value={format}
              onChange={(v: TruthFormat) => {
                setFormat(v);
                if (path.trim() && v !== 'custom_text') {
                  void inspectAndLoad(path, v, null);
                }
              }}
              options={(Object.keys(TRUTH_FORMAT_LABELS) as TruthFormat[]).map((k) => ({
                value: k,
                label:
                  k === 'auto' && preview
                    ? `自动识别 (${TRUTH_FORMAT_LABELS[preview.detectedFormat]})`
                    : TRUTH_FORMAT_LABELS[k],
              }))}
            />
            {preview && <span style={{ opacity: 0.85 }}>{preview.detectedReason}</span>}
          </div>

          {effectiveFormat === 'nmea_gga' && (
            <div className="rt-format-chips">
              <span>NMEA 兜底 UTC 日期（仅 GGA 无 RMC/ZDA 时生效）：</span>
              <Input
                size="small"
                style={{ width: 145 }}
                value={fallbackDateUtc}
                onChange={(e) => setFallbackDateUtc(e.target.value)}
                placeholder="YYYY-MM-DD"
              />
              <span style={{ opacity: 0.72 }}>自动将海拔高 + 大地水准面异常换算为椭球高，并执行 UTC→GPST 闰秒换算</span>
            </div>
          )}
        </div>

        {loading && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 4px', color: '#9cb3d4' }}>
            <Spin size="small" />
            <span>正在解析真值轨迹并统计采样率与质量分布…</span>
          </div>
        )}

        {error && <Alert type="error" showIcon icon={<WarningOutlined />} message="真值解析失败" description={error} />}

        {/* 2. Parsed Trajectory Hero Summary */}
        {summary && !loading && (
          <div className="rt-hero-summary">
            <div className="rt-hero-top">
              <div className="rt-hero-title">
                <CheckCircleOutlined style={{ color: '#38d9a9' }} />
                <span>{summary.name}</span>
                <Tag color="geekblue" style={{ margin: 0 }}>
                  {TRUTH_FORMAT_LABELS[summary.format]}
                </Tag>
              </div>
              <span style={{ fontSize: 11.5, color: '#9fb8d8', fontVariantNumeric: 'tabular-nums' }}>
                {summary.startUtc.slice(0, 19).replace('T', ' ')} → {summary.endUtc.slice(11, 19)} UTC
              </span>
            </div>
            <div className="rt-hero-pills">
              <span className="rt-pill good">{summary.epochCount.toLocaleString()} 有效历元</span>
              {summary.rateHz != null && <span className="rt-pill info">{summary.rateHz} Hz</span>}
              {summary.hasVelocity && (
                <Tooltip title="轨迹包含 ECEF 速度分量，开启插值时自动启用三次 Hermite 曲线插值">
                  <span className="rt-pill good">
                    <ThunderboltOutlined /> 含速度 (支持 Hermite)
                  </span>
                </Tooltip>
              )}
              {summary.hasQuality && (
                <span className="rt-pill">
                  固定 {summary.fixedCount.toLocaleString()} (
                  {((summary.fixedCount / Math.max(1, summary.epochCount)) * 100).toFixed(1)}%)
                </span>
              )}
              {summary.hasSigma && <span className="rt-pill">含 σ3D 协方差</span>}
              {summary.format === 'hw_trj' && summary.leverArmApplied && summary.leverArmRfu && (
                <Tooltip
                  title={`已依据 HW_TRJ 头部杆臂与逐历元 Heading/Pitch/Roll 自动转换至 GNSS 天线中心（RFU 右前上：${summary.leverArmRfu.map((v) => v.toFixed(3)).join(', ')} m）`}
                >
                  <span className="rt-pill good">
                    已转杆臂 ({summary.leverArmRfu.map((v) => v.toFixed(3)).join(', ')} m)
                  </span>
                </Tooltip>
              )}
              {summary.format === 'hw_trj' && !summary.leverArmApplied && summary.leverArmSource === 'already_gnss' && (
                <span className="rt-pill">已对齐 GNSS 天线中心</span>
              )}
              {summary.skippedLines > 0 && (
                <span className="rt-pill warn">跳过非数据/告警行 {summary.skippedLines}</span>
              )}
            </div>
          </div>
        )}

        {/* 3. Custom Text / CSV Interactive Column Mapping Studio */}
        {effectiveFormat === 'custom_text' && (
          <div className="rt-section">
            <div className="rt-section-head">
              <span className="rt-section-title">自定义列映射（仅读入位置/速度/质量，忽略姿态角）</span>
              <Space size={6}>
                {presets.length > 0 && (
                  <Select
                    size="small"
                    placeholder="载入已存模板"
                    style={{ width: 150 }}
                    value={undefined}
                    onChange={(id: string) => {
                      const hit = presets.find((p) => p.id === id);
                      if (hit) {
                        setCustomMapping(hit.mapping);
                        message.success(`已应用模板「${hit.name}」`);
                      }
                    }}
                    options={presets.map((p) => ({ value: p.id, label: p.name }))}
                  />
                )}
                <Input
                  size="small"
                  style={{ width: 120 }}
                  value={presetName}
                  onChange={(e) => setPresetName(e.target.value)}
                  placeholder="新模板名"
                />
                <Tooltip title="将当前列映射保存为常用模板">
                  <Button
                    size="small"
                    icon={<SaveOutlined />}
                    onClick={() => {
                      const next = saveCustomTruthPreset(presetName, customMapping);
                      setPresets(next);
                      setPresetName('');
                      message.success('已保存自定义真值模板');
                    }}
                  />
                </Tooltip>
                {presets.length > 0 && (
                  <Tooltip title="删除最新模板">
                    <Button
                      size="small"
                      danger
                      icon={<DeleteOutlined />}
                      onClick={() => {
                        const next = deleteCustomTruthPreset(presets[0].id);
                        setPresets(next);
                      }}
                    />
                  </Tooltip>
                )}
              </Space>
            </div>

            <div className="rt-custom-grid">
              <div className="rt-field">
                <span className="rt-field-label">分隔符</span>
                <Select
                  size="small"
                  value={customMapping.delimiter}
                  onChange={(delimiter: CustomDelimiter) => setCustomMapping((m) => ({ ...m, delimiter }))}
                  options={[
                    { value: 'auto', label: '自动' },
                    { value: 'whitespace', label: '空白字符' },
                    { value: 'comma', label: '逗号 (,)' },
                    { value: 'tab', label: '制表符 (Tab)' },
                    { value: 'semicolon', label: '分号 (;)' },
                  ]}
                />
              </div>
              <div className="rt-field">
                <span className="rt-field-label">跳过表头行数</span>
                <InputNumber
                  size="small"
                  min={0}
                  max={200}
                  style={{ width: '100%' }}
                  value={customMapping.skipLines}
                  onChange={(v) => setCustomMapping((m) => ({ ...m, skipLines: v ?? 0 }))}
                />
              </div>
              <div className="rt-field">
                <span className="rt-field-label">时间格式</span>
                <Select
                  size="small"
                  value={customMapping.timeKind}
                  onChange={(timeKind: CustomTimeKind) =>
                    setCustomMapping((m) => ({
                      ...m,
                      timeKind,
                      timeCols: timeKind === 'gpst_week_tow' ? [0, 1] : [0],
                    }))
                  }
                  options={[
                    { value: 'gpst_week_tow', label: 'GPST 周 + 周内秒' },
                    { value: 'gpst_date_time', label: 'GPST 日期时间' },
                    { value: 'utc_date_time', label: 'UTC 日期时间' },
                    { value: 'unix_sec', label: 'Unix 时间戳 (s)' },
                  ]}
                />
              </div>
              <div className="rt-field">
                <span className="rt-field-label">坐标体系</span>
                <Select
                  size="small"
                  value={customMapping.coordKind}
                  onChange={(coordKind: CustomCoordKind) => setCustomMapping((m) => ({ ...m, coordKind }))}
                  options={[
                    { value: 'ecef_xyz', label: 'ECEF X / Y / Z (m)' },
                    { value: 'blh_deg', label: 'WGS84 纬/经/椭球高 (度)' },
                    { value: 'blh_rad', label: 'WGS84 纬/经/椭球高 (弧度)' },
                  ]}
                />
              </div>
            </div>

            <div className="rt-param-grid">
              <div className="rt-field">
                <span className="rt-field-label">
                  时间列号 (0起，{customMapping.timeKind === 'gpst_week_tow' ? '周 / 周内秒' : '单列或日期+时间'})
                </span>
                <Space size={6}>
                  <InputNumber
                    size="small"
                    min={0}
                    max={60}
                    style={{ width: 72 }}
                    value={customMapping.timeCols[0] ?? 0}
                    onChange={(v) =>
                      setCustomMapping((m) => ({
                        ...m,
                        timeCols: m.timeCols.length >= 2 ? [v ?? 0, m.timeCols[1]] : [v ?? 0],
                      }))
                    }
                  />
                  {(customMapping.timeKind === 'gpst_week_tow' || customMapping.timeCols.length >= 2) && (
                    <InputNumber
                      size="small"
                      min={0}
                      max={60}
                      style={{ width: 72 }}
                      value={customMapping.timeCols[1] ?? 1}
                      onChange={(v) => setCustomMapping((m) => ({ ...m, timeCols: [m.timeCols[0] ?? 0, v ?? 1] }))}
                    />
                  )}
                </Space>
              </div>
              <div className="rt-field">
                <span className="rt-field-label">
                  {customMapping.coordKind === 'ecef_xyz' ? '坐标列 (X / Y / Z)' : '坐标列 (Lat / Lon / H-Ell)'}
                </span>
                <div className="rt-col-triplet">
                  {[0, 1, 2].map((k) => (
                    <InputNumber
                      key={k}
                      size="small"
                      min={0}
                      max={60}
                      style={{ width: '100%' }}
                      value={customMapping.coordCols[k]}
                      onChange={(v) =>
                        setCustomMapping((m) => {
                          const next: [number, number, number] = [...m.coordCols] as [number, number, number];
                          next[k] = v ?? 0;
                          return { ...m, coordCols: next };
                        })
                      }
                    />
                  ))}
                </div>
              </div>
              <div className="rt-field">
                <span className="rt-field-label">质量列 Q (可选，留空不筛)</span>
                <InputNumber
                  size="small"
                  min={0}
                  max={60}
                  style={{ width: '100%' }}
                  placeholder="无"
                  value={customMapping.qualityCol ?? undefined}
                  onChange={(v) => setCustomMapping((m) => ({ ...m, qualityCol: v ?? null }))}
                />
              </div>
            </div>

            {preview && preview.sampleRows.length > 0 && (
              <div className="rt-preview-wrap">
                <table className="rt-preview-table">
                  <thead>
                    <tr>
                      {Array.from({ length: maxPreviewCols }).map((_, i) => (
                        <th key={i} className={colRoleClass.get(i) ?? ''}>
                          #{i} {preview.suggestedColumns[i] ? `· ${preview.suggestedColumns[i]}` : ''}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.sampleRows.slice(0, 6).map((row, rIdx) => (
                      <tr key={rIdx}>
                        {Array.from({ length: maxPreviewCols }).map((_, cIdx) => (
                          <td key={cIdx} className={colRoleClass.get(cIdx) ?? ''}>
                            {row[cIdx] ?? ''}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* 4. Sampling-Rate Mismatch & Gated Time Alignment Policy */}
        <div className="rt-section">
          <div className="rt-section-head">
            <span className="rt-section-title">采样率对齐与质量门控策略</span>
            <span style={{ fontSize: 11.5, color: '#8aa0bf' }}>统一连续 GPST 时间轴，未覆盖历元绝不补零污染 RMS</span>
          </div>

          <div className="rt-mode-grid">
            <button
              type="button"
              className={`rt-mode-card ${align.mode === 'exact' ? 'active' : ''}`}
              onClick={() => setAlign((a) => ({ ...a, mode: 'exact' }))}
            >
              <div className="rt-mode-card-title">
                <span>精确历元对齐</span>
                <Tag color="green" style={{ margin: 0 }}>
                  默认推荐
                </Tag>
              </div>
              <div className="rt-mode-card-desc">
                仅在容差窗口内匹配真实真值历元，零插值失真。适合 1Hz↔10Hz 整倍采样与高动态转弯实测。
              </div>
            </button>

            <button
              type="button"
              className={`rt-mode-card ${align.mode === 'interpolate' ? 'active' : ''}`}
              onClick={() => setAlign((a) => ({ ...a, mode: 'interpolate' }))}
            >
              <div className="rt-mode-card-title">
                <span>门控插值对齐</span>
                <Tag color="cyan" style={{ margin: 0 }}>
                  {summary?.hasVelocity ? 'Hermite' : 'Hermite / 线性'}
                </Tag>
              </div>
              <div className="rt-mode-card-desc">
                异频或非整数时钟偏移时，在最大跨度内使用 ECEF 三次 Hermite（含速度）或线性插值；超限缺口自动留空。
              </div>
            </button>
          </div>

          <div className="rt-param-grid">
            <div className="rt-field">
              <span className="rt-field-label">精确匹配容差 (ms)</span>
              <InputNumber
                size="small"
                min={0.5}
                max={500}
                step={5}
                style={{ width: '100%' }}
                value={Math.round(align.toleranceSec * 1000 * 10) / 10}
                onChange={(v) => setAlign((a) => ({ ...a, toleranceSec: Math.max(0.0005, (v ?? 10) / 1000) }))}
              />
              <div className="rt-quick-chips">
                {[5, 10, 50, 100].map((ms) => (
                  <button
                    key={ms}
                    type="button"
                    className={`rt-quick-chip ${Math.abs(align.toleranceSec * 1000 - ms) < 0.2 ? 'active' : ''}`}
                    onClick={() => setAlign((a) => ({ ...a, toleranceSec: ms / 1000 }))}
                  >
                    {ms}ms
                  </button>
                ))}
              </div>
            </div>

            <div className="rt-field">
              <span className="rt-field-label">最大插值跨度 (s)</span>
              <InputNumber
                size="small"
                min={0.1}
                max={30}
                step={0.5}
                disabled={align.mode !== 'interpolate'}
                style={{ width: '100%' }}
                value={align.maxGapSec}
                onChange={(v) => setAlign((a) => ({ ...a, maxGapSec: Math.max(0.1, v ?? 1.0) }))}
              />
              <div className="rt-quick-chips">
                {[0.5, 1.0, 2.0].map((s) => (
                  <button
                    key={s}
                    type="button"
                    disabled={align.mode !== 'interpolate'}
                    className={`rt-quick-chip ${align.mode === 'interpolate' && Math.abs(align.maxGapSec - s) < 0.05 ? 'active' : ''}`}
                    onClick={() => setAlign((a) => ({ ...a, maxGapSec: s }))}
                  >
                    ≤{s}s
                  </button>
                ))}
              </div>
            </div>

            <div className="rt-field">
              <span className="rt-field-label">时间偏差补偿 (s，排查闰秒)</span>
              <InputNumber
                size="small"
                min={-3600}
                max={3600}
                step={1}
                style={{ width: '100%' }}
                value={align.timeOffsetSec}
                onChange={(v) => setAlign((a) => ({ ...a, timeOffsetSec: v ?? 0 }))}
              />
              <div className="rt-quick-chips">
                {[0, 18, -18].map((off) => (
                  <button
                    key={off}
                    type="button"
                    className={`rt-quick-chip ${Math.abs(align.timeOffsetSec - off) < 0.05 ? 'active' : ''}`}
                    onClick={() => setAlign((a) => ({ ...a, timeOffsetSec: off }))}
                  >
                    {off > 0 ? `+${off}s` : `${off}s`}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <Space size={16} wrap style={{ paddingTop: 2 }}>
            <Checkbox
              checked={align.fixedOnly}
              onChange={(e) => setAlign((a) => ({ ...a, fixedOnly: e.target.checked }))}
            >
              仅采用固定解真值（排除 Float / 降级历元）
            </Checkbox>
            {effectiveFormat === 'hw_trj' && (
              <Tooltip title="自动读取 HW_TRJ 文件头的 IMU→GNSS 与 IMU→Secondary 杆臂差，结合逐历元姿态角（Heading/Pitch/Roll）将轨迹转换至 GNSS 天线相位中心；文件若已在天线中心则自动跳过">
                <Checkbox
                  checked={align.applyLeverArm !== false}
                  onChange={(e) => {
                    const nextAlign = { ...align, applyLeverArm: e.target.checked };
                    setAlign(nextAlign);
                    if (path.trim() && desktop) {
                      void referenceTruthClient
                        .load({ ...buildConfig(), align: nextAlign })
                        .then(setSummary)
                        .catch(() => undefined);
                    }
                  }}
                >
                  HW_TRJ 自动转杆臂至 GNSS 天线中心
                </Checkbox>
              </Tooltip>
            )}
            <Space size={6}>
              <span className="rt-field-label">真值 σ3D 上限 (m)：</span>
              <InputNumber
                size="small"
                min={0.005}
                max={10}
                step={0.05}
                style={{ width: 92 }}
                placeholder="不限"
                value={align.maxSigma3dM ?? undefined}
                onChange={(v) => setAlign((a) => ({ ...a, maxSigma3dM: v ?? null }))}
              />
            </Space>
          </Space>
        </div>

        {/* 5. Live Alignment Diagnostic Bar (if available) */}
        {alignStats && (
          <TruthAlignStatsBar
            stats={alignStats}
            onApplyLeapOffset={(off) => setAlign((a) => ({ ...a, timeOffsetSec: off }))}
          />
        )}
      </div>
    </Modal>
  );
}
