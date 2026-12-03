import { useEffect, useState } from 'react';
import {
  App as AntApp,
  Button,
  Drawer,
  Input,
  InputNumber,
  Segmented,
  Select,
  Space,
  Switch,
  Tag,
  Tooltip,
} from 'antd';
import {
  ApiOutlined,
  CopyOutlined,
  DatabaseOutlined,
  EnvironmentOutlined,
  FolderOpenOutlined,
  QuestionCircleOutlined,
  SlidersOutlined,
} from '@ant-design/icons';
import type {
  HubGroupInput,
  HubInstanceInput,
  HubSolverMode,
  HubSolverProfile,
  HubStorageLevel,
  StreamHubSnapshot,
} from '../../../contracts';
import { isDesktop, pickPath } from '../../services/files';
import { CONSTELLATION_META, parseConstellations, type ConstellationCode } from '../../services/ntrip-meta';
import { matchStationReference, useStationReferenceStore } from '../../services/station-reference';
import { formatProductStreamOptionLabel, isProductStreamCandidate } from './helpers';

export interface StationConfigDrawerProps {
  open: boolean;
  hub: StreamHubSnapshot | undefined;
  group: HubGroupInput | null;
  instanceIndex: number | null;
  groupRunning?: boolean;
  busy?: boolean;
  onUpdateInstance: (index: number, patch: Partial<HubInstanceInput>) => void;
  onResetToGroupDefault: (index: number) => void;
  onCloneCompare?: (inst: HubInstanceInput, index: number) => void;
  onSave: (patchedGroup: HubGroupInput) => Promise<void>;
  onClose: () => void;
}

const STORAGE_OPTIONS: { level: HubStorageLevel; title: string; desc: string }[] = [
  { level: 0, title: '0 级 · 轻量', desc: '仅内存与 1h 滚动窗' },
  { level: 1, title: '1 级 · 标准', desc: '长期分日保存 SOL.log' },
  { level: 2, title: '2 级 · 完整', desc: 'SOL.log + 原始 RTCM3' },
];

export function StationConfigDrawer({
  open,
  hub,
  group,
  instanceIndex,
  groupRunning = false,
  busy = false,
  onUpdateInstance,
  onResetToGroupDefault,
  onCloneCompare,
  onSave,
  onClose,
}: StationConfigDrawerProps) {
  const { message } = AntApp.useApp();
  const refStore = useStationReferenceStore();
  const inst = instanceIndex != null && group ? group.instances[instanceIndex] : undefined;
  const boundObsStream = inst ? hub?.streams.find((s) => s.id === inst.obsStreamId) : undefined;
  const matchedTruth = inst
    ? matchStationReference([inst.station, boundObsStream?.mountpoint], refStore.igsStations, refStore.sinex)
    : null;
  const [xyzText, setXyzText] = useState('');
  const [baseXyzText, setBaseXyzText] = useState('');

  useEffect(() => {
    if (!open || !inst) return;
    setXyzText(inst.referenceXyz ? inst.referenceXyz.map((v) => v.toFixed(4)).join(', ') : '');
    setBaseXyzText(inst.baseXyz ? inst.baseXyz.map((v) => v.toFixed(4)).join(', ') : '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, group?.id, instanceIndex]);

  const streamLabelById = (id: string | null | undefined) => {
    if (!id) return null;
    const s = hub?.streams.find((item) => item.id === id);
    return s ? formatProductStreamOptionLabel(s) : id;
  };

  const parseXyzInput = (raw: string, title: string): [number, number, number] | null | undefined => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const nums = trimmed
      .split(/[,\s]+/)
      .filter(Boolean)
      .map(Number);
    if (nums.length !== 3 || !nums.every(Number.isFinite)) {
      message.warning(`${title}请输入 3 个有效数字（X, Y, Z）`);
      return undefined;
    }
    return [nums[0], nums[1], nums[2]];
  };

  const handleSave = async () => {
    if (!group) return;
    let nextGroup = group;
    if (instanceIndex != null && inst) {
      const nextXyz = parseXyzInput(xyzText, '参考坐标');
      if (nextXyz === undefined) return;
      const nextBaseXyz = parseXyzInput(baseXyzText, '基准站精确坐标');
      if (nextBaseXyz === undefined) return;
      const patch: Partial<HubInstanceInput> = {};
      if (JSON.stringify(inst.referenceXyz ?? null) !== JSON.stringify(nextXyz)) {
        patch.referenceXyz = nextXyz;
      }
      if (JSON.stringify(inst.baseXyz ?? null) !== JSON.stringify(nextBaseXyz)) {
        patch.baseXyz = nextBaseXyz;
      }
      if (Object.keys(patch).length > 0) {
        onUpdateInstance(instanceIndex, patch);
        const nextInstances = [...group.instances];
        nextInstances[instanceIndex] = { ...inst, ...patch };
        nextGroup = { ...group, instances: nextInstances };
      }
    }
    await onSave(nextGroup);
  };

  const eff = inst && group ? (inst.profileOverride ?? group.defaultProfile) : null;
  const mode = eff?.mode ?? 'PPP-AR';
  const isRtk = mode === 'RTK';
  const isSpp = mode === 'SPP';
  const curSys = eff ? parseConstellations(eff.systems) : [];
  const hasProfileOverride = Boolean(inst?.profileOverride);
  const hasStreamOverride = Boolean(
    inst && (inst.productStreamId || inst.biasStreamId || inst.atmoStreamId || inst.baseObsStreamId),
  );
  const effectiveStorage: HubStorageLevel = inst?.storageLevelOverride ?? group?.storageLevel ?? 1;

  const updateProfile = (patch: Partial<HubSolverProfile>) => {
    if (instanceIndex == null || !eff) return;
    onUpdateInstance(instanceIndex, { profileOverride: { ...eff, ...patch } });
  };

  const browseAuxFile = async (kind: 'atx' | 'dcb') => {
    if (!isDesktop()) {
      message.info('请在桌面端选择本地文件');
      return;
    }
    const title = kind === 'atx' ? '选择 ANTEX 天线相位中心文件 (.atx)' : '选择卫星码 DCB 文件 (.BIA)';
    const path = await pickPath(false, title);
    if (!path) return;
    if (kind === 'atx') updateProfile({ atxFilePath: path });
    else updateProfile({ dcbFilePath: path });
  };

  const defaultProdLabel = streamLabelById(group?.defaultProductStreamId);
  const defaultBiasLabel = streamLabelById(group?.defaultBiasStreamId);
  const defaultAtmoLabel = streamLabelById(group?.defaultAtmoStreamId);
  const defaultBaseLabel = streamLabelById(group?.defaultBaseObsStreamId);

  return (
    <Drawer
      title={inst ? `测站解算配置 · ${inst.station}` : '测站解算配置'}
      width={520}
      open={open && Boolean(inst)}
      onClose={onClose}
      extra={
        inst &&
        instanceIndex != null && (
          <Button
            size="small"
            onClick={() => {
              onResetToGroupDefault(instanceIndex);
              message.success('已恢复继承当前分组默认配置');
            }}
          >
            恢复继承组默认
          </Button>
        )
      }
      footer={
        <Space style={{ width: '100%', justifyContent: 'space-between' }}>
          {inst && instanceIndex != null && onCloneCompare ? (
            <Button icon={<CopyOutlined />} onClick={() => onCloneCompare(inst, instanceIndex)}>
              复制为对比方案
            </Button>
          ) : (
            <span />
          )}
          <Space>
            <Button onClick={onClose}>取消</Button>
            <Button type="primary" loading={busy} onClick={() => void handleSave()}>
              保存配置并生效
            </Button>
          </Space>
        </Space>
      }
    >
      {inst && group && eff && instanceIndex != null && (
        <div className="hub-cfg-stack">
          {groupRunning && (
            <div className="hub-cfg-hot-strip">
              <span className="hub-cfg-hot-dot" />
              <span>无损热更新就绪 · 仅增量重载当前测站，同组其余运行中测站保持连续滤波不受影响</span>
            </div>
          )}

          {/* Section 1: Identity & Rover Observation Stream */}
          <section className="hub-cfg-card">
            <div className="hub-cfg-card-head">
              <span className="hub-cfg-card-title">
                <EnvironmentOutlined /> 基础信息与观测流
              </span>
              <Tag style={{ margin: 0 }}>{group.name}</Tag>
            </div>
            <div className="hub-cfg-grid-2">
              <div className="hub-field">
                <div className="hub-cfg-field-label">
                  <span>测站名 (Station)</span>
                  <Tooltip title="物理测站代码，用于写入 SOL_<测站名>_*.log 文件名，并在同站多方案对比时自动识别共原点">
                    <QuestionCircleOutlined style={{ cursor: 'help' }} />
                  </Tooltip>
                </div>
                <Input
                  value={inst.station}
                  placeholder="如 WUH200CHN"
                  onChange={(e) => onUpdateInstance(instanceIndex, { station: e.target.value })}
                />
              </div>
              <div className="hub-field">
                <div className="hub-cfg-field-label">
                  <span>方案名称 (区分多方案)</span>
                  <Tooltip title="同一个测站挂载多组算法或产品流对比时的备注名，如 CHC PPP-AR / 北斗 B2b / 短基线 0.32km">
                    <QuestionCircleOutlined style={{ cursor: 'help' }} />
                  </Tooltip>
                </div>
                <Input
                  value={inst.label}
                  placeholder="如 CHC PPP-AR"
                  onChange={(e) => onUpdateInstance(instanceIndex, { label: e.target.value })}
                />
              </div>
            </div>
            <div className="hub-field">
              <div className="hub-cfg-field-label">
                <span>流动站观测流 (OBS)</span>
              </div>
              <Select
                showSearch
                optionFilterProp="label"
                style={{ width: '100%' }}
                value={inst.obsStreamId}
                onChange={(obsStreamId) => onUpdateInstance(instanceIndex, { obsStreamId })}
                options={(hub?.streams ?? [])
                  .filter((s) => s.kind === 'OBS')
                  .map((s) => ({
                    value: s.id,
                    label: `${s.state === 'streaming' ? '● ' : s.state === 'error' ? '✕ ' : '○ '}${s.stationCode || s.mountpoint} (${s.casterHost}:${s.casterPort}/${s.mountpoint})`,
                  }))}
              />
            </div>
          </section>

          {/* Section 2: Solver Mode & Constellations */}
          <section className="hub-cfg-card">
            <div className="hub-cfg-card-head">
              <span className="hub-cfg-card-title">
                <SlidersOutlined /> 解算算法与卫星系统
              </span>
              <Tag color={hasProfileOverride ? 'blue' : 'default'} style={{ margin: 0 }}>
                {hasProfileOverride ? '单站自定义' : '继承组默认'}
              </Tag>
            </div>
            <div className="hub-field">
              <div className="hub-cfg-field-label">
                <span>解算模式</span>
              </div>
              <Segmented
                block
                value={eff.mode}
                onChange={(nextMode) => updateProfile({ mode: nextMode as HubSolverMode })}
                options={[
                  { value: 'PPP-AR', label: 'PPP-AR' },
                  { value: 'PPP-RTK', label: 'PPP-RTK' },
                  { value: 'PPP', label: 'PPP 浮点' },
                  { value: 'RTK', label: 'RTK' },
                  { value: 'SPP', label: 'SPP' },
                ]}
              />
            </div>
            <div className="hub-field">
              <div className="hub-cfg-field-label">
                <span>运动状态</span>
              </div>
              <Segmented
                block
                value={eff.motion}
                onChange={(motion) => updateProfile({ motion: motion as 'static' | 'kinematic' })}
                options={[
                  { value: 'kinematic', label: '动态 (Kinematic)' },
                  { value: 'static', label: '静态 (Static)' },
                ]}
              />
            </div>
            <div className="hub-field">
              <div className="hub-cfg-field-label">
                <span>参与卫星系统</span>
              </div>
              <div className="hub-chip-row">
                {(Object.keys(CONSTELLATION_META) as ConstellationCode[]).map((code) => {
                  const on = curSys.includes(code);
                  return (
                    <button
                      key={code}
                      type="button"
                      className={`hub-filter-chip ${on ? 'active' : ''}`}
                      onClick={() => {
                        const nextSys = on ? curSys.filter((c) => c !== code) : [...curSys, code];
                        if (!nextSys.length) return;
                        updateProfile({ systems: nextSys.join(',') });
                      }}
                    >
                      {CONSTELLATION_META[code].label}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="hub-cfg-grid-2">
              <div className="hub-field">
                <div className="hub-cfg-field-label">
                  <span>截止高度角 (°)</span>
                </div>
                <InputNumber
                  style={{ width: '100%' }}
                  min={0}
                  max={45}
                  value={eff.elevMaskDeg}
                  onChange={(v) => updateProfile({ elevMaskDeg: Number(v) || 10 })}
                />
              </div>
              <div className="hub-field">
                <div className="hub-cfg-field-label">
                  <span>采样间隔 (s)</span>
                </div>
                <InputNumber
                  style={{ width: '100%' }}
                  min={0.1}
                  max={30}
                  step={0.5}
                  value={eff.sampleIntervalSec}
                  onChange={(v) => updateProfile({ sampleIntervalSec: Number(v) || 1 })}
                />
              </div>
            </div>
          </section>

          {/* Section 3: Augmentation Streams & Auxiliary Files */}
          {!isSpp && (
            <section className="hub-cfg-card">
              <div className="hub-cfg-card-head">
                <span className="hub-cfg-card-title">
                  <ApiOutlined /> {isRtk ? 'RTK 基准站配置' : '产品增强流与外部文件'}
                </span>
                <Tag color={hasStreamOverride ? 'cyan' : 'default'} style={{ margin: 0 }}>
                  {hasStreamOverride ? '单站覆盖流' : '跟随组默认流'}
                </Tag>
              </div>

              {!isRtk ? (
                <>
                  <div className="hub-field">
                    <div className="hub-cfg-field-label">
                      <span>SSR / HAS / B2b 产品流</span>
                      <span style={{ fontSize: 11.5 }}>留空继承组默认</span>
                    </div>
                    <Select
                      allowClear
                      showSearch
                      optionFilterProp="label"
                      placeholder={defaultProdLabel ? `继承组默认：${defaultProdLabel}` : '继承组默认（未配置）'}
                      style={{ width: '100%' }}
                      value={inst.productStreamId ?? undefined}
                      onChange={(v) => onUpdateInstance(instanceIndex, { productStreamId: v ?? null })}
                      options={[
                        ...(inst.productStreamId &&
                        !(hub?.streams ?? []).some((s) => isProductStreamCandidate(s) && s.id === inst.productStreamId)
                          ? [
                              {
                                value: inst.productStreamId,
                                label: `⚠ 失效流 (${inst.productStreamId}) — 请清除以继承组默认`,
                              },
                            ]
                          : []),
                        ...(hub?.streams ?? [])
                          .filter((s) => isProductStreamCandidate(s))
                          .map((s) => ({ value: s.id, label: formatProductStreamOptionLabel(s) })),
                      ]}
                    />
                  </div>
                  <div className="hub-cfg-grid-2">
                    <div className="hub-field">
                      <div className="hub-cfg-field-label">
                        <span>独立 OSB 偏差流 (可选)</span>
                      </div>
                      <Select
                        allowClear
                        placeholder={defaultBiasLabel ? `继承：${defaultBiasLabel}` : '无独立偏差流'}
                        style={{ width: '100%' }}
                        value={inst.biasStreamId ?? undefined}
                        onChange={(v) => onUpdateInstance(instanceIndex, { biasStreamId: v ?? null })}
                        options={[
                          ...(inst.biasStreamId &&
                          !(hub?.streams ?? []).some((s) => s.kind === 'BIAS' && s.id === inst.biasStreamId)
                            ? [
                                {
                                  value: inst.biasStreamId,
                                  label: `⚠ 失效流 (${inst.biasStreamId})`,
                                },
                              ]
                            : []),
                          ...(hub?.streams ?? [])
                            .filter((s) => s.kind === 'BIAS')
                            .map((s) => ({ value: s.id, label: `${s.mountpoint} (${s.casterHost})` })),
                        ]}
                      />
                    </div>
                    {(mode === 'PPP-RTK' || Boolean(inst.atmoStreamId)) && (
                      <div className="hub-field">
                        <div className="hub-cfg-field-label">
                          <span>区域大气流 (PPP-RTK)</span>
                        </div>
                        <Select
                          allowClear
                          placeholder={defaultAtmoLabel ? `继承：${defaultAtmoLabel}` : '选择区域大气流'}
                          style={{ width: '100%' }}
                          value={inst.atmoStreamId ?? undefined}
                          onChange={(v) => onUpdateInstance(instanceIndex, { atmoStreamId: v ?? null })}
                          options={[
                            ...(inst.atmoStreamId &&
                            !(hub?.streams ?? []).some((s) => s.kind === 'ATMO' && s.id === inst.atmoStreamId)
                              ? [
                                  {
                                    value: inst.atmoStreamId,
                                    label: `⚠ 失效流 (${inst.atmoStreamId})`,
                                  },
                                ]
                              : []),
                            ...(hub?.streams ?? [])
                              .filter((s) => s.kind === 'ATMO')
                              .map((s) => ({ value: s.id, label: `${s.mountpoint} (${s.casterHost})` })),
                          ]}
                        />
                      </div>
                    )}
                  </div>
                  <div className="hub-field">
                    <div className="hub-cfg-field-label">
                      <span>ANTEX 天线文件 (.atx)</span>
                      <span style={{ fontSize: 11.5 }}>缺失自动降级内置卫星表</span>
                    </div>
                    <div className="hub-cfg-path-row">
                      <Tooltip title={eff.atxFilePath || group.defaultProfile.atxFilePath || undefined}>
                        <Input
                          allowClear
                          placeholder={
                            group.defaultProfile.atxFilePath
                              ? `继承组默认：${group.defaultProfile.atxFilePath}`
                              : '可选，如 igs20.atx'
                          }
                          value={eff.atxFilePath ?? ''}
                          onChange={(e) => updateProfile({ atxFilePath: e.target.value || null })}
                        />
                      </Tooltip>
                      <Button icon={<FolderOpenOutlined />} onClick={() => void browseAuxFile('atx')}>
                        选择
                      </Button>
                    </div>
                  </div>
                  <div className="hub-field">
                    <div className="hub-cfg-field-label">
                      <span>卫星码 DCB 文件 (.BIA，可选)</span>
                    </div>
                    <div className="hub-cfg-path-row">
                      <Tooltip title={eff.dcbFilePath || group.defaultProfile.dcbFilePath || undefined}>
                        <Input
                          allowClear
                          placeholder={
                            group.defaultProfile.dcbFilePath
                              ? `继承组默认：${group.defaultProfile.dcbFilePath}`
                              : '可选，用于缺失频点 SSR 码偏差桥接'
                          }
                          value={eff.dcbFilePath ?? ''}
                          onChange={(e) => updateProfile({ dcbFilePath: e.target.value || null })}
                        />
                      </Tooltip>
                      <Button icon={<FolderOpenOutlined />} onClick={() => void browseAuxFile('dcb')}>
                        选择
                      </Button>
                    </div>
                  </div>
                  <div className="hub-cfg-switch-row">
                    <div>
                      <div style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--text)' }}>
                        减性码偏差约定 (GNSS_bSSRCodeOSB)
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                        默认关闭（标准加性 SSR 改正）；仅减性 OSB 源需开启
                      </div>
                    </div>
                    <Switch checked={eff.ssrCodeOsb} onChange={(ssrCodeOsb) => updateProfile({ ssrCodeOsb })} />
                  </div>
                </>
              ) : (
                <>
                  <div className="hub-field">
                    <div className="hub-cfg-field-label">
                      <span>RTK 基准站观测流 (OBS)</span>
                      <span style={{ fontSize: 11.5 }}>留空继承组默认</span>
                    </div>
                    <Select
                      allowClear
                      showSearch
                      optionFilterProp="label"
                      placeholder={defaultBaseLabel ? `继承组默认：${defaultBaseLabel}` : '选择 RTK 基准站 OBS 流'}
                      style={{ width: '100%' }}
                      value={inst.baseObsStreamId ?? undefined}
                      onChange={(v) => onUpdateInstance(instanceIndex, { baseObsStreamId: v ?? null })}
                      options={[
                        ...(inst.baseObsStreamId &&
                        !(hub?.streams ?? []).some((s) => s.kind === 'OBS' && s.id === inst.baseObsStreamId)
                          ? [
                              {
                                value: inst.baseObsStreamId,
                                label: `⚠ 失效流 (${inst.baseObsStreamId}) — 请清除以继承组默认`,
                              },
                            ]
                          : []),
                        ...(hub?.streams ?? [])
                          .filter((s) => s.kind === 'OBS')
                          .map((s) => ({ value: s.id, label: `${s.stationCode} (${s.mountpoint})` })),
                      ]}
                    />
                  </div>
                  <div className="hub-field">
                    <div className="hub-cfg-field-label">
                      <span>基准站精确坐标 ECEF XYZ (m)</span>
                    </div>
                    <Input
                      placeholder="例如 -2267800.000, 5009320.000, 3220990.000"
                      value={baseXyzText}
                      onChange={(e) => setBaseXyzText(e.target.value)}
                    />
                    <div className="hub-cfg-field-hint">留空将自动采用基准站 RTCM 1005/1006 报文坐标</div>
                  </div>
                </>
              )}
            </section>
          )}

          {/* Section 4: Reference Coordinate & Storage Policy */}
          <section className="hub-cfg-card">
            <div className="hub-cfg-card-head">
              <span className="hub-cfg-card-title">
                <DatabaseOutlined /> 坐标基准与落盘存储
              </span>
              {inst.storageLevelOverride != null ? (
                <Tag
                  color="blue"
                  closable
                  style={{ margin: 0 }}
                  onClose={() => onUpdateInstance(instanceIndex, { storageLevelOverride: null })}
                >
                  自定义 {inst.storageLevelOverride} 级
                </Tag>
              ) : (
                <Tag style={{ margin: 0 }}>存储继承组默认 ({group.storageLevel} 级)</Tag>
              )}
            </div>
            <div className="hub-field">
              <div className="hub-cfg-field-label">
                <span>参考坐标 ECEF XYZ (m)</span>
                <Space size={4}>
                  {matchedTruth && (
                    <Button
                      size="small"
                      type="link"
                      style={{ padding: 0, height: 'auto', fontSize: 12 }}
                      onClick={() => {
                        setXyzText(matchedTruth.xyz.map((v) => v.toFixed(4)).join(', '));
                        message.success(`已填入 ${matchedTruth.sourceLabel}`);
                      }}
                    >
                      填入{matchedTruth.source === 'sinex' ? ' SINEX 真值' : ' IGS 坐标'}
                    </Button>
                  )}
                  {boundObsStream?.arpXyz && (
                    <Button
                      size="small"
                      type="link"
                      style={{ padding: 0, height: 'auto', fontSize: 12 }}
                      onClick={() => {
                        setXyzText(boundObsStream.arpXyz!.map((v) => v.toFixed(4)).join(', '));
                        message.success('已填入观测流 RTCM 1005/1006 ARP 坐标');
                      }}
                    >
                      填入流 ARP
                    </Button>
                  )}
                  {xyzText.trim() && (
                    <Button
                      size="small"
                      type="link"
                      style={{ padding: 0, height: 'auto', fontSize: 12, color: 'var(--muted)' }}
                      onClick={() => setXyzText('')}
                    >
                      清空
                    </Button>
                  )}
                </Space>
              </div>
              <Input
                placeholder="例如 -2267749.000, 5009154.000, 3221290.000"
                value={xyzText}
                onChange={(e) => setXyzText(e.target.value)}
              />
              <div className="hub-cfg-field-hint">
                优先级：手动/曲线锁定 &gt; RTCM 1005/1006 自动捕获 &gt; 内置站表 &gt; 首历元基准
                {boundObsStream?.antenna ? ` · 当前流天线：${boundObsStream.antenna}（默认走内置天线表）` : ''}
              </div>
            </div>
            <div className="hub-field">
              <div className="hub-cfg-field-label">
                <span>单站存储级别</span>
              </div>
              <div className="hub-cfg-storage-grid">
                {STORAGE_OPTIONS.map((opt) => {
                  const active = effectiveStorage === opt.level;
                  return (
                    <button
                      key={opt.level}
                      type="button"
                      className={`hub-cfg-storage-btn ${active ? 'active' : ''}`}
                      onClick={() =>
                        onUpdateInstance(instanceIndex, {
                          storageLevelOverride: opt.level === group.storageLevel ? null : opt.level,
                        })
                      }
                    >
                      <strong>{opt.title}</strong>
                      <span>{opt.desc}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </section>
        </div>
      )}
    </Drawer>
  );
}
