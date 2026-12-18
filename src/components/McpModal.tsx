import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App as AntApp, Button, InputNumber, Segmented, Switch, Tag, Tooltip } from 'antd';
import {
  ApiOutlined,
  ArrowRightOutlined,
  CheckCircleOutlined,
  ClearOutlined,
  CloseCircleOutlined,
  CloseOutlined,
  CopyOutlined,
  DragOutlined,
  EyeInvisibleOutlined,
  EyeOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import type { McpConfigPatch, McpPermissions, McpStatus } from '../../contracts';
import { buildClientSnippets, type McpClientId } from '../services/mcp';
import { isDesktop } from '../services/files';
import '../mcp-modal.css';

export interface McpModalProps {
  open: boolean;
  status: McpStatus | null;
  busy: boolean;
  onClose: () => void;
  onUpdateConfig: (patch: McpConfigPatch) => Promise<void>;
  onRegenerateToken: () => Promise<void>;
  onClearLogs: () => Promise<void>;
  onNavigate: (page: 'hub' | 'config' | 'compare' | 'intro') => void;
}

type ModalTab = 'connect' | 'permissions' | 'logs';

const EXAMPLE_PROMPTS = [
  {
    tag: '流与站点',
    text: '帮我在 FINDU 新增一个名为 WHU-Caster 的 NTRIP 账号并查询源表里的 SSR 和亚太区 OBS 挂载点，建一个 PPP-AR 分组把这些站都配进去。',
  },
  {
    tag: '全速下载',
    text: '帮我在 FINDU 查一下中国及周边支持北斗的 6 个 IGS 测站，火力全开并行下载 2025 年 DOY 100~106 的 30s 观测、WHU 与 COD 精密轨钟偏差以及广播星历。',
  },
  {
    tag: '功能导览',
    text: '介绍一下 FINDU 1.0.4 的核心模块、PPP-AR 与 RTK 实时流配置方法，以及多天批量数据下载支持哪些产品类型。',
  },
];

const PERMISSION_ITEMS: {
  key: keyof McpPermissions;
  title: string;
  badge: string;
  desc: string;
  tools: string;
  caution?: boolean;
}[] = [
  {
    key: 'guide',
    title: '功能导览、实时巡检与只读查询',
    badge: '只读安全',
    desc: '允许大模型读取 FINDU 功能说明、实时集群健康巡检、查询账号/分组（不含密码）、检索 IGS 测站与下载进度。',
    tools: 'findu_help · hub_list_state · hub_diagnose · products_search_stations · products_list_jobs',
  },
  {
    key: 'streamHub',
    title: '流与站点账号与分组批量配置',
    badge: '批量配置',
    desc: '允许探测 NTRIP 源表、写入加密账号（永不回传明文密码）及一键批量创建/更新多测站解算分组（含 NMEA/GGA）。',
    tools: 'hub_probe_sourcetable · hub_upsert_account · hub_batch_configure_group',
  },
  {
    key: 'downloads',
    title: '多天全速下载与产品质检转换',
    badge: '下载 + 质检',
    desc: '允许全速并行下载多天观测/产品/星历，并调用专业轨道钟差 RAC、OSB 偏差对比与 SSR/HAS/B2b 产品转换核。',
    tools: 'products_download_plan · products_compare_orbits · products_compare_biases · products_convert_ssr',
  },
  {
    key: 'engineControl',
    title: '实时分组启停控制',
    badge: '默认关闭',
    desc: '允许大模型直接启动或停止实时解算分组（以及建组时使用 autoStart 立即开跑）。建议按需开启。',
    tools: 'hub_control_group · hub_batch_configure_group(autoStart=true)',
    caution: true,
  },
];

function formatAuditTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

export default function McpModal({
  open,
  status,
  busy,
  onClose,
  onUpdateConfig,
  onRegenerateToken,
  onClearLogs,
  onNavigate,
}: McpModalProps) {
  const { message } = AntApp.useApp();
  const [tab, setTab] = useState<ModalTab>('connect');
  const [clientId, setClientId] = useState<McpClientId>('claude-code');
  const [showToken, setShowToken] = useState(false);
  const [portDraft, setPortDraft] = useState<number>(17420);
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragOriginRef = useRef<{ startX: number; startY: number; baseX: number; baseY: number } | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (status?.config.port) {
      setPortDraft(status.config.port);
    }
  }, [status?.config.port]);

  useEffect(() => {
    if (!open) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const clampOffset = useCallback((nextX: number, nextY: number) => {
    const el = panelRef.current;
    const width = el?.offsetWidth ?? 660;
    const height = el?.offsetHeight ?? 540;
    const maxX = Math.max(40, Math.floor((window.innerWidth - width) / 2) + 80);
    const maxY = Math.max(24, Math.floor((window.innerHeight - height) / 2) - 12);
    return {
      x: Math.min(maxX, Math.max(-maxX, nextX)),
      y: Math.min(maxY, Math.max(-maxY, nextY)),
    };
  }, []);

  const handleHeaderPointerDown = (ev: React.PointerEvent<HTMLDivElement>) => {
    const target = ev.target as HTMLElement | null;
    if (target?.closest('button, input, a, .ant-switch')) return;
    ev.currentTarget.setPointerCapture(ev.pointerId);
    dragOriginRef.current = {
      startX: ev.clientX,
      startY: ev.clientY,
      baseX: offset.x,
      baseY: offset.y,
    };
    setDragging(true);
  };

  const handleHeaderPointerMove = (ev: React.PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin) return;
    const nextX = origin.baseX + (ev.clientX - origin.startX);
    const nextY = origin.baseY + (ev.clientY - origin.startY);
    setOffset(clampOffset(nextX, nextY));
  };

  const handleHeaderPointerUp = (ev: React.PointerEvent<HTMLDivElement>) => {
    if (dragOriginRef.current) {
      dragOriginRef.current = null;
      setDragging(false);
      if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
        ev.currentTarget.releasePointerCapture(ev.pointerId);
      }
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      message.success(`已复制${label}`);
    } catch {
      message.error('复制失败，请手动选中复制');
    }
  };

  const snippets = useMemo(() => (status ? buildClientSnippets(status) : []), [status]);
  const activeSnippet = snippets.find((s) => s.id === clientId) ?? snippets[0];

  if (!open || !status) return null;

  const { config } = status;
  const maskedToken =
    config.token.length > 10 ? `${config.token.slice(0, 6)}••••••••••••${config.token.slice(-4)}` : '••••••••';

  const applyPort = async () => {
    if (!Number.isInteger(portDraft) || portDraft < 1024 || portDraft > 65535) {
      message.warning('端口须为 1024 ~ 65535 之间的整数');
      return;
    }
    await onUpdateConfig({ port: portDraft });
  };

  const togglePermission = async (key: keyof McpPermissions, checked: boolean) => {
    await onUpdateConfig({
      permissions: { ...config.permissions, [key]: checked },
    });
  };

  return (
    <div className="mcp-float-layer" role="dialog" aria-label="FINDU MCP 设置浮窗">
      <div
        ref={panelRef}
        className={`mcp-float-panel ${dragging ? 'dragging' : ''}`}
        style={{ transform: `translate(calc(-50% + ${offset.x}px), calc(-50% + ${offset.y}px))` }}
      >
        <header
          className="mcp-float-header"
          onPointerDown={handleHeaderPointerDown}
          onPointerMove={handleHeaderPointerMove}
          onPointerUp={handleHeaderPointerUp}
          onDoubleClick={() => setOffset({ x: 0, y: 0 })}
        >
          <div className="mcp-float-title">
            <DragOutlined className="mcp-drag-icon" />
            <ApiOutlined className="mcp-brand-icon" />
            <div>
              <strong>MCP 协议接入浮窗</strong>
              <small>仅监听本机 127.0.0.1 · 按住顶栏可拖动</small>
            </div>
          </div>
          <div className="mcp-float-head-actions">
            <Tag color={status.running ? 'success' : 'default'} bordered={false}>
              {status.running ? `运行中 :${status.activePort ?? config.port}` : '未开启'}
            </Tag>
            {status.activeCalls > 0 && (
              <Tag color="processing" bordered={false}>
                执行中 {status.activeCalls}
              </Tag>
            )}
            <Tooltip title="关闭（Esc）">
              <Button type="text" size="small" icon={<CloseOutlined />} onClick={onClose} />
            </Tooltip>
          </div>
        </header>

        <div className="mcp-float-tabs">
          <Segmented
            block
            size="small"
            value={tab}
            onChange={(v) => setTab(v as ModalTab)}
            options={[
              { label: '服务与一键接入', value: 'connect' },
              { label: '能力与权限', value: 'permissions' },
              {
                label: `调用轨迹${status.recentLogs.length ? ` (${status.recentLogs.length})` : ''}`,
                value: 'logs',
              },
            ]}
          />
        </div>

        <div className="mcp-float-body">
          {!isDesktop() && (
            <div className="mcp-banner mcp-banner-info">
              当前处于浏览器界面预览模式，MCP 本地服务仅在 FINDU 桌面端运行时真实监听。
            </div>
          )}
          {status.lastError && <div className="mcp-banner mcp-banner-error">{status.lastError}</div>}

          {tab === 'connect' && (
            <div className="mcp-section-stack">
              <section className="mcp-card mcp-service-card">
                <div className="mcp-service-top">
                  <div>
                    <div className="mcp-service-title">
                      <span>本地 MCP 服务</span>
                      <Switch
                        checked={config.enabled}
                        loading={busy}
                        checkedChildren="已开启"
                        unCheckedChildren="已关闭"
                        onChange={(checked) => void onUpdateConfig({ enabled: checked })}
                      />
                    </div>
                    <p className="mcp-muted">
                      开启后，外部大模型可直接调用 FINDU 完成多测站建组、多天全速下载与功能问答，桌面界面实时联动。
                    </p>
                  </div>
                  <div className="mcp-port-box">
                    <span className="mcp-field-label">端口</span>
                    <div className="mcp-inline-row">
                      <InputNumber
                        size="small"
                        min={1024}
                        max={65535}
                        value={portDraft}
                        onChange={(v) => setPortDraft(typeof v === 'number' ? v : 17420)}
                        style={{ width: 88 }}
                      />
                      <Button
                        size="small"
                        disabled={busy || portDraft === config.port}
                        onClick={() => void applyPort()}
                      >
                        应用
                      </Button>
                    </div>
                  </div>
                </div>

                <div className="mcp-endpoint-bar">
                  <span className="mcp-field-label">Endpoint</span>
                  <code>{status.endpoint}</code>
                  <Button
                    size="small"
                    type="text"
                    icon={<CopyOutlined />}
                    onClick={() => void copyText(status.endpoint, '服务地址')}
                  >
                    复制
                  </Button>
                </div>

                <div className="mcp-token-bar">
                  <div className="mcp-token-left">
                    <SafetyCertificateOutlined />
                    <span>Bearer Token 鉴权</span>
                    <Switch
                      size="small"
                      checked={config.requireToken}
                      disabled={busy}
                      onChange={(checked) => void onUpdateConfig({ requireToken: checked })}
                    />
                  </div>
                  {config.requireToken && (
                    <div className="mcp-token-right">
                      <code>{showToken ? config.token : maskedToken}</code>
                      <Tooltip title={showToken ? '隐藏' : '显示明文'}>
                        <Button
                          size="small"
                          type="text"
                          icon={showToken ? <EyeInvisibleOutlined /> : <EyeOutlined />}
                          onClick={() => setShowToken((v) => !v)}
                        />
                      </Tooltip>
                      <Tooltip title="复制 Token">
                        <Button
                          size="small"
                          type="text"
                          icon={<CopyOutlined />}
                          onClick={() => void copyText(config.token, 'Token')}
                        />
                      </Tooltip>
                      <Tooltip title="重新生成 Token（旧配置需同步更新）">
                        <Button
                          size="small"
                          type="text"
                          icon={<ReloadOutlined />}
                          disabled={busy}
                          onClick={() => void onRegenerateToken()}
                        />
                      </Tooltip>
                    </div>
                  )}
                </div>
              </section>

              {activeSnippet && (
                <section className="mcp-card">
                  <div className="mcp-card-head">
                    <strong>一键接入主流大模型客户端</strong>
                    <Tag bordered={false} color="blue">
                      {activeSnippet.transport}
                    </Tag>
                  </div>
                  <Segmented
                    size="small"
                    block
                    value={clientId}
                    onChange={(v) => setClientId(v as McpClientId)}
                    options={snippets.map((s) => ({ label: s.label, value: s.id }))}
                  />
                  <p className="mcp-hint">{activeSnippet.targetHint}</p>
                  <div className="mcp-code-wrap">
                    <pre>{activeSnippet.code}</pre>
                    <Button
                      size="small"
                      type="primary"
                      icon={<CopyOutlined />}
                      className="mcp-copy-btn"
                      onClick={() => void copyText(activeSnippet.code, `${activeSnippet.label} 接入配置`)}
                    >
                      复制配置
                    </Button>
                  </div>
                  {activeSnippet.altCode && (
                    <div className="mcp-alt-block">
                      <div className="mcp-alt-head">
                        <span>{activeSnippet.altTitle}</span>
                        <Button
                          size="small"
                          type="link"
                          icon={<CopyOutlined />}
                          onClick={() =>
                            void copyText(activeSnippet.altCode ?? '', activeSnippet.altTitle ?? '备选配置')
                          }
                        >
                          复制
                        </Button>
                      </div>
                      <pre>{activeSnippet.altCode}</pre>
                    </div>
                  )}
                </section>
              )}
            </div>
          )}

          {tab === 'permissions' && (
            <div className="mcp-section-stack">
              <section className="mcp-perm-list">
                {PERMISSION_ITEMS.map((item) => (
                  <div key={item.key} className="mcp-perm-item">
                    <div className="mcp-perm-main">
                      <div className="mcp-perm-title">
                        <strong>{item.title}</strong>
                        <Tag bordered={false} color={item.caution ? 'warning' : 'cyan'}>
                          {item.badge}
                        </Tag>
                      </div>
                      <p>{item.desc}</p>
                      <code>{item.tools}</code>
                    </div>
                    <Switch
                      checked={config.permissions[item.key]}
                      disabled={busy}
                      onChange={(checked) => void togglePermission(item.key, checked)}
                    />
                  </div>
                ))}
              </section>

              <section className="mcp-card">
                <div className="mcp-card-head">
                  <strong>
                    <ThunderboltOutlined /> 常用自然语言指令范例（点击复制发给大模型）
                  </strong>
                </div>
                <div className="mcp-prompts">
                  {EXAMPLE_PROMPTS.map((ex) => (
                    <button
                      key={ex.tag}
                      type="button"
                      className="mcp-prompt-chip"
                      onClick={() => void copyText(ex.text, '示例提示词')}
                    >
                      <Tag bordered={false} color="blue">
                        {ex.tag}
                      </Tag>
                      <span>{ex.text}</span>
                      <CopyOutlined className="mcp-prompt-copy" />
                    </button>
                  ))}
                </div>
              </section>
            </div>
          )}

          {tab === 'logs' && (
            <div className="mcp-section-stack">
              <div className="mcp-log-toolbar">
                <span className="mcp-muted">累计调用 {status.totalCalls} 次 · 密码与密钥参数已自动脱敏</span>
                <Button
                  size="small"
                  icon={<ClearOutlined />}
                  disabled={busy || status.recentLogs.length === 0}
                  onClick={() => void onClearLogs()}
                >
                  清空记录
                </Button>
              </div>
              {status.recentLogs.length === 0 ? (
                <div className="mcp-empty">
                  暂无 MCP 调用记录。开启服务并连接客户端后，所有工具调用会实时显示在这里。
                </div>
              ) : (
                <div className="mcp-log-list">
                  {status.recentLogs.map((entry) => {
                    const navTarget =
                      entry.targetPage === 'hub' ||
                      entry.targetPage === 'config' ||
                      entry.targetPage === 'compare' ||
                      entry.targetPage === 'intro'
                        ? entry.targetPage
                        : null;
                    return (
                      <div key={entry.id} className={`mcp-log-item ${entry.ok ? '' : 'is-err'}`}>
                        <div className="mcp-log-head">
                          <span className="mcp-log-status">
                            {entry.ok ? (
                              <CheckCircleOutlined style={{ color: 'var(--accent-green)' }} />
                            ) : (
                              <CloseCircleOutlined style={{ color: 'var(--accent-red)' }} />
                            )}
                            <strong>{entry.tool ?? entry.method}</strong>
                          </span>
                          <span className="mcp-log-meta">
                            {entry.durationMs} ms · {formatAuditTime(entry.time)}
                          </span>
                        </div>
                        <div className="mcp-log-summary">{entry.summary}</div>
                        {entry.argsPreview && entry.argsPreview !== '{}' && (
                          <code className="mcp-log-args">{entry.argsPreview}</code>
                        )}
                        {navTarget && (
                          <div className="mcp-log-foot">
                            <Button
                              size="small"
                              type="link"
                              onClick={() => {
                                onNavigate(navTarget);
                                onClose();
                              }}
                            >
                              前往对应页面查看 <ArrowRightOutlined />
                            </Button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
