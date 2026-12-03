import { useEffect, useState } from 'react';
import { Alert, App as AntApp, Button, Drawer, Input, InputNumber, Select, Space, Switch } from 'antd';
import { EyeInvisibleOutlined, EyeOutlined } from '@ant-design/icons';
import type {
  HubProductType,
  HubRequestMode,
  HubStreamFormat,
  HubStreamInput,
  HubStreamKind,
  HubStreamView,
  NtripAccountView,
} from '../../../contracts';
import { workbenchEngine as engine } from '../../services/native-engine';
import { inferContinentFromGeo } from '../../services/ntrip-meta';
import { inferDataTypeForKind } from './helpers';

export interface StreamEditDrawerProps {
  stream: HubStreamView | null;
  accounts: NtripAccountView[];
  onClose: () => void;
}

export function StreamEditDrawer({ stream, accounts, onClose }: StreamEditDrawerProps) {
  const { message } = AntApp.useApp();
  const [draft, setDraft] = useState<HubStreamInput | null>(null);
  const [authMode, setAuthMode] = useState<'pool' | 'account' | 'anonymous'>('pool');
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [revealedPwd, setRevealedPwd] = useState<{ accountId: string; password: string } | null>(null);

  useEffect(() => {
    setRevealedPwd(null);
    if (!stream) {
      setDraft(null);
      setTestResult(null);
      return;
    }
    setAuthMode(stream.anonymous ? 'anonymous' : stream.accountId ? 'account' : 'pool');
    setTestResult(null);
    setDraft({
      id: stream.id,
      name: stream.name,
      kind: stream.kind,
      casterHost: stream.casterHost,
      casterPort: stream.casterPort,
      mountpoint: stream.mountpoint,
      accountId: stream.accountId,
      anonymous: stream.anonymous,
      nmea: stream.nmea ?? false,
      details: stream.details,
      format: stream.format ?? 'RTCM3',
      dataType: stream.dataType,
      productType: stream.productType,
      requestMode: stream.requestMode ?? null,
      stationCode: stream.stationCode,
      country: stream.country,
      continent: stream.continent,
      latitude: stream.latitude,
      longitude: stream.longitude,
      enabled: stream.enabled,
    });
  }, [stream]);

  const handleTest = async () => {
    if (!draft) return;
    if (!draft.casterHost.trim() || !draft.mountpoint.trim()) {
      message.warning('请填写服务器地址和挂载点');
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await engine.testHubStreamConnection({
        casterHost: draft.casterHost.trim(),
        casterPort: draft.casterPort,
        mountpoint: draft.mountpoint.trim(),
        accountId: authMode === 'account' ? draft.accountId : null,
        anonymous: authMode === 'anonymous',
        nmea: draft.nmea,
        latitude: draft.latitude,
        longitude: draft.longitude,
        format: draft.format,
        productType: draft.productType,
        requestMode: draft.requestMode ?? null,
      });
      setTestResult({ ok: true, text: res });
    } catch (err) {
      setTestResult({ ok: false, text: String(err) });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (!draft) return;
    if (!draft.casterHost.trim() || !draft.mountpoint.trim()) {
      message.warning('请填写服务器地址和挂载点');
      return;
    }
    if (draft.nmea && (draft.latitude == null || draft.longitude == null)) {
      message.warning('发送 GGA 需要填写接收位置的纬度和经度');
      return;
    }
    setSaving(true);
    try {
      const continent =
        draft.latitude != null && draft.longitude != null
          ? inferContinentFromGeo(draft.latitude, draft.longitude, draft.country, draft.kind)
          : draft.continent;
      await engine.upsertHubStream({
        ...draft,
        casterHost: draft.casterHost.trim(),
        mountpoint: draft.mountpoint.trim().replace(/^\/+/, ''),
        accountId: authMode === 'account' ? draft.accountId : null,
        anonymous: authMode === 'anonymous',
        continent,
      });
      message.success(`已更新数据流「${draft.mountpoint}」`);
      onClose();
    } catch (err) {
      message.error(String(err));
    } finally {
      setSaving(false);
    }
  };

  const matchingAccounts = accounts.filter(
    (a) =>
      a.enabled &&
      draft &&
      a.casterHost.toLowerCase() === draft.casterHost.trim().toLowerCase() &&
      (a.casterPort === draft.casterPort || a.casterPort === 0),
  );

  return (
    <Drawer
      title={stream ? `编辑数据流 · ${stream.mountpoint}` : '编辑数据流'}
      width={440}
      open={Boolean(stream && draft)}
      onClose={onClose}
      footer={
        <Space style={{ width: '100%', justifyContent: 'space-between' }}>
          <Button loading={testing} onClick={() => void handleTest()}>
            测试连通性
          </Button>
          <Space>
            <Button onClick={onClose}>取消</Button>
            <Button type="primary" loading={saving} onClick={() => void handleSave()}>
              保存修改
            </Button>
          </Space>
        </Space>
      }
    >
      {draft && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 13 }}>
          <div className="hub-field">
            <label>显示名称</label>
            <Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="hub-field">
              <label>角色类型</label>
              <Select
                style={{ width: '100%' }}
                value={draft.kind}
                onChange={(kind: HubStreamKind) => setDraft({ ...draft, kind, dataType: inferDataTypeForKind(kind) })}
                options={[
                  { value: 'OBS', label: 'OBS 测站观测流' },
                  { value: 'SSR', label: 'SSR 轨道钟差/OSB' },
                  { value: 'BIAS', label: 'BIAS 独立偏差流' },
                  { value: 'EPH', label: 'EPH 广播星历流' },
                  { value: 'ATMO', label: 'ATMO 区域大气流' },
                ]}
              />
            </div>
            {draft.kind === 'SSR' ? (
              <div className="hub-field">
                <label>产品制式</label>
                <Select
                  style={{ width: '100%' }}
                  value={draft.productType ?? 'SSR'}
                  onChange={(productType: HubProductType) => setDraft({ ...draft, productType })}
                  options={[
                    { value: 'SSR', label: 'RTCM SSR' },
                    { value: 'HAS', label: 'Galileo HAS' },
                    { value: 'B2B', label: 'BDS PPP-B2b' },
                  ]}
                />
              </div>
            ) : (
              <div className="hub-field">
                <label>测站代码</label>
                <Input
                  value={draft.stationCode ?? ''}
                  onChange={(e) => setDraft({ ...draft, stationCode: e.target.value })}
                />
              </div>
            )}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 10 }}>
            <div className="hub-field">
              <label>服务器地址 (Host)</label>
              <Input value={draft.casterHost} onChange={(e) => setDraft({ ...draft, casterHost: e.target.value })} />
            </div>
            <div className="hub-field">
              <label>端口</label>
              <InputNumber
                style={{ width: '100%' }}
                min={1}
                max={65535}
                value={draft.casterPort}
                onChange={(v) => setDraft({ ...draft, casterPort: Number(v) || 2101 })}
              />
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="hub-field">
              <label>挂载点</label>
              <Input value={draft.mountpoint} onChange={(e) => setDraft({ ...draft, mountpoint: e.target.value })} />
            </div>
            <div className="hub-field">
              <label>报文帧格式</label>
              <Select
                style={{ width: '100%' }}
                value={draft.format ?? 'RTCM3'}
                onChange={(format: HubStreamFormat) => setDraft({ ...draft, format })}
                options={[
                  { value: 'RTCM3', label: 'RTCM3 标准帧' },
                  ...(draft.kind === 'OBS' ? [{ value: 'UNICORE' as const, label: 'Unicore 和芯星通原始帧' }] : []),
                  { value: 'RAW', label: '原始二进制流 (HAS/B2b)' },
                ]}
              />
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="hub-field">
              <label>数据内容 (DataType)</label>
              <Input value={draft.dataType} onChange={(e) => setDraft({ ...draft, dataType: e.target.value })} />
            </div>
            <div className="hub-field">
              <label>NTRIP 握手协议</label>
              <Select
                style={{ width: '100%' }}
                value={draft.requestMode ?? 'AUTO'}
                onChange={(v: 'AUTO' | HubRequestMode) => setDraft({ ...draft, requestMode: v === 'AUTO' ? null : v })}
                options={[
                  { value: 'AUTO', label: '自动协商 (V2→V1)' },
                  { value: 'V1', label: 'NTRIP v1.0' },
                  { value: 'V2', label: 'NTRIP v2.0' },
                ]}
              />
            </div>
          </div>
          {draft.kind !== 'SSR' && (draft.format === 'RAW' || draft.dataType.toUpperCase().includes('ORB')) && (
            <div className="hub-field">
              <label>内嵌产品制式 (混合流角色)</label>
              <Select
                style={{ width: '100%' }}
                value={draft.productType ?? 'SSR'}
                onChange={(productType: HubProductType) => setDraft({ ...draft, productType })}
                options={[
                  { value: 'SSR', label: 'RTCM SSR' },
                  { value: 'HAS', label: 'Galileo HAS' },
                  { value: 'B2B', label: 'BDS PPP-B2b' },
                ]}
              />
            </div>
          )}
          <div className="hub-field">
            <label>认证方式</label>
            <Select
              style={{ width: '100%' }}
              value={authMode}
              onChange={(m) => setAuthMode(m)}
              options={[
                { value: 'pool', label: '同源账号池自动均衡' },
                { value: 'account', label: '指定账号' },
                { value: 'anonymous', label: '免密匿名直连' },
              ]}
            />
          </div>
          {authMode === 'account' && (
            <div className="hub-field">
              <label>绑定账号</label>
              <Select
                allowClear
                placeholder="选择绑定账号"
                style={{ width: '100%' }}
                value={draft.accountId ?? undefined}
                onChange={(v) => {
                  setRevealedPwd(null);
                  setDraft({ ...draft, accountId: v ?? null });
                }}
                options={matchingAccounts.map((a) => ({ value: a.id, label: `${a.label} (${a.user})` }))}
              />
            </div>
          )}
          {authMode !== 'anonymous' &&
            (() => {
              const targetAcc =
                authMode === 'account'
                  ? accounts.find((a) => a.id === draft.accountId)
                  : matchingAccounts.find((a) => a.enabled && (a.hasPassword || !a.user));
              if (!targetAcc) return null;
              const showing = revealedPwd?.accountId === targetAcc.id;
              return (
                <div
                  className="hub-field"
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 10px',
                    borderRadius: 8,
                    background: 'var(--panel-2)',
                    border: '1px solid var(--line)',
                  }}
                >
                  <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                    当前账号：{targetAcc.user || '免密'} · 密码：{' '}
                    <code style={{ color: 'var(--ink)' }}>
                      {!targetAcc.hasPassword ? '未配置' : showing ? revealedPwd.password || '(空)' : '••••••'}
                    </code>
                  </span>
                  {targetAcc.hasPassword && (
                    <Button
                      size="small"
                      type="link"
                      style={{ padding: 0 }}
                      icon={showing ? <EyeInvisibleOutlined /> : <EyeOutlined />}
                      onClick={() => {
                        if (showing) {
                          setRevealedPwd(null);
                          return;
                        }
                        void engine
                          .revealHubAccountPassword(targetAcc.id)
                          .then((password) => setRevealedPwd({ accountId: targetAcc.id, password }))
                          .catch((err) => message.error(String(err)));
                      }}
                    >
                      {showing ? '隐藏' : '查看密码'}
                    </Button>
                  )}
                </div>
              );
            })()}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="hub-field">
              <label>纬度 ° (用于地球标点)</label>
              <InputNumber
                style={{ width: '100%' }}
                min={-90}
                max={90}
                step={0.01}
                value={draft.latitude ?? undefined}
                onChange={(v) => setDraft({ ...draft, latitude: v == null ? null : Number(v) })}
              />
            </div>
            <div className="hub-field">
              <label>经度 ° (用于地球标点)</label>
              <InputNumber
                style={{ width: '100%' }}
                min={-180}
                max={180}
                step={0.01}
                value={draft.longitude ?? undefined}
                onChange={(v) => setDraft({ ...draft, longitude: v == null ? null : Number(v) })}
              />
            </div>
          </div>
          <div className="hub-field" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <label style={{ marginBottom: 0 }}>发送 NMEA GGA 位置</label>
            <Switch checked={draft.nmea ?? false} onChange={(nmea) => setDraft({ ...draft, nmea })} />
          </div>
          {testResult && <Alert type={testResult.ok ? 'success' : 'error'} showIcon message={testResult.text} />}
        </div>
      )}
    </Drawer>
  );
}
