import { version } from '../package.json';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App as AntApp, ConfigProvider, Space, Splitter, Tag, Tooltip } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import {
  GlobalOutlined,
  RadarChartOutlined,
  SettingOutlined,
  LineChartOutlined,
  ApartmentOutlined,
  DiffOutlined,
  DashboardOutlined,
  CompassOutlined,
  ExperimentOutlined,
  ApiOutlined,
} from '@ant-design/icons';
import type {
  OptDocument,
  EngineInfo,
  LabLaunchIntent,
  McpConfigPatch,
  McpStatus,
  TruthSourceConfig,
} from '../contracts';
import { useEngine, workbenchEngine as engine } from './services/native-engine';
import {
  clearMcpLogs,
  getMcpStatus,
  regenerateMcpToken,
  subscribeMcpActivity,
  subscribeMcpBusy,
  updateMcpConfig,
} from './services/mcp';
import { readStored, writeStored } from './services/storage';
import { isDesktop } from './services/files';
import StreamHub from './pages/StreamHub';
import RealtimeWorkspace from './pages/RealtimeWorkspace';
import DataDownloads from './pages/DataDownloads';
import Analysis from './pages/Analysis';
import Compare from './pages/Compare';
import NativePostProcess from './pages/NativePostProcess';
import SurgicalLab from './pages/SurgicalLab';
import IntroGuide, { type WorkPageId } from './pages/IntroGuide';
import Console from './components/Console';
import McpModal from './components/McpModal';
import StatusBar from './components/StatusBar';
import { antdThemeConfig } from './theme';
import mark from '../resources/mark.png';
import './styles.css';
import './native-styles.css';
import './configuration.css';

const desktopName = navigator.userAgent.includes('Linux') ? 'Linux' : 'Windows';

type Page = WorkPageId | 'intro';
const navigation = [
  { id: 'hub' as const, label: '流与站点', english: 'Stream Hub', icon: <GlobalOutlined /> },
  { id: 'monitor' as const, label: '实时监控', english: 'Monitor', icon: <RadarChartOutlined /> },
  { id: 'post' as const, label: '后处理', english: 'Processing', icon: <ApartmentOutlined /> },
  { id: 'lab' as const, label: '实验台', english: 'Diagnostic Lab', icon: <ExperimentOutlined /> },
  { id: 'config' as const, label: '数据与下载', english: 'Data & Products', icon: <SettingOutlined /> },
  { id: 'analysis' as const, label: '分析对比', english: 'Analysis', icon: <LineChartOutlined /> },
  { id: 'compare' as const, label: '产品对比', english: 'Products', icon: <DiffOutlined /> },
  { id: 'intro' as const, label: '导览', english: 'Overview', icon: <CompassOutlined /> },
];

/** Application shell: navigation, page switching and layout. Pages subscribe to the engine data they need. */
function Workbench() {
  const [engineInfo, setEngineInfo] = useState<EngineInfo>();
  useEffect(() => {
    if (isDesktop())
      void engine
        .info()
        .then(setEngineInfo)
        .catch(() => setEngineInfo(undefined));
  }, []);
  const [skipIntro, setSkipIntro] = useState<boolean>(() => Boolean(readStored('skipIntroOnLaunch', false)));
  // the bias comparison is part of the product comparison now
  const saved = readStored<string>('page', 'hub');
  const storedWorkPage = saved === 'bias' ? 'compare' : saved;
  const initialWorkPage: Page =
    storedWorkPage !== 'intro' && navigation.some((n) => n.id === storedWorkPage) ? (storedWorkPage as Page) : 'hub';
  const [page, setPage] = useState<Page>(skipIntro ? initialWorkPage : 'intro');
  useEffect(() => {
    engine.setHubVisible(page === 'hub');
    engine.setAnalysisVisible(page === 'analysis');
    engine.setRealtimeVisible(page === 'monitor');
  }, [page]);
  const [nativeDocuments, setNativeDocuments] = useState<OptDocument[]>([]);
  const [labIntent, setLabIntent] = useState<LabLaunchIntent | null>(null);
  const [analysisTruthIntent, setAnalysisTruthIntent] = useState<TruthSourceConfig | null>(null);
  const [compareIntent, setCompareIntent] = useState<{ paths: string[]; label: string } | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const tasks = useEngine((s) => s.tasks);
  const streamHub = useEngine((s) => s.streamHub);
  const realtimeSessions = useEngine((s) => s.realtimeSessions);
  const navBadges = useMemo(() => {
    const runningPost = tasks.filter((t) => t.status === 'running' || t.status === 'queued').length;
    const hubTotals = streamHub?.totals;
    const runningHub = hubTotals?.runningInstances ?? 0;
    const hubAlerts = (hubTotals?.errorInstances ?? 0) + (hubTotals?.warnInstances ?? 0);
    const liveList = realtimeSessions ?? [];
    const liveRunning = liveList.filter((s) => ['starting', 'running', 'paused'].includes(s.state)).length;
    const liveAlerts = liveList.filter((s) => s.state === 'failed').length;
    return {
      hub:
        hubAlerts > 0
          ? { text: `${hubAlerts}`, tone: 'warn' as const }
          : runningHub > 0
            ? { text: `${runningHub}`, tone: 'good' as const }
            : null,
      monitor:
        liveAlerts > 0
          ? { text: '!', tone: 'bad' as const }
          : liveRunning > 0
            ? { text: `${liveRunning}`, tone: 'good' as const }
            : null,
      post: runningPost > 0 ? { text: `${runningPost}`, tone: 'info' as const } : null,
    };
  }, [tasks, streamHub, realtimeSessions]);
  const [resultBrowse, setResultBrowse] = useState<{ order: string[]; current: string }>();
  const browsedId = resultBrowse?.current;
  const analysisSelection = useMemo(() => (browsedId ? [browsedId] : selected), [browsedId, selected]);
  const selectAnalysis = (ids: string[]) => {
    setResultBrowse(undefined);
    setSelected(ids);
  };
  useEffect(() => {
    engine.setVisibleAnalysisResults(analysisSelection);
  }, [analysisSelection]);
  const [collapsed, setCollapsed] = useState(Boolean(readStored('consoleCollapsed', true)));
  const [mcpOpen, setMcpOpen] = useState(false);
  const [mcpStatus, setMcpStatus] = useState<McpStatus | null>(null);
  const [mcpBusy, setMcpBusy] = useState(false);
  const [zoneMode, setZoneMode] = useState(false);
  const inZone = zoneMode && page === 'lab';
  const savedConsole = readStored<number>('consoleHeight', 170);
  const initialConsole = Number.isFinite(savedConsole) ? Math.min(300, Math.max(110, savedConsole)) : 170;
  const { message, modal } = AntApp.useApp();
  const closingRef = useRef(false);
  const confirmOpenRef = useRef(false);
  const persist = useCallback(
    (key: string, value: unknown) => {
      try {
        writeStored(key, value);
      } catch {
        message.warning('本地存储不可用，本次更改仅在当前会话保留');
      }
    },
    [message],
  );
  const toggleSkipIntro = useCallback(
    (next: boolean) => {
      setSkipIntro(next);
      persist('skipIntroOnLaunch', next);
    },
    [persist],
  );
  const navigate = useCallback(
    (p: Page) => {
      setPage(p);
      if (p !== 'lab') setZoneMode(false);
      if (p !== 'intro') {
        persist('page', p);
      }
    },
    [persist],
  );
  useEffect(() => {
    if (!isDesktop()) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void (async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        const off = await win.onCloseRequested((event) => {
          if (closingRef.current) return;
          event.preventDefault();
          if (confirmOpenRef.current) return;
          confirmOpenRef.current = true;
          const snap = engine.getSnapshot();
          const activeGroups = (snap.streamHub?.groups ?? []).filter((g) => g.state === 'running').length;
          const activeLive = (snap.realtimeSessions ?? []).filter((s) =>
            ['starting', 'running', 'paused', 'stopping'].includes(s.state),
          ).length;
          const activePost = snap.tasks.filter((t) => ['queued', 'running'].includes(t.status)).length;
          const activeNotes: string[] = [];
          if (activeGroups > 0) activeNotes.push(`${activeGroups} 个集群分组正在解算`);
          if (activeLive > 0) activeNotes.push(`${activeLive} 路实时会话正在运行`);
          if (activePost > 0) activeNotes.push(`${activePost} 个后处理任务正在运行`);
          modal.confirm({
            title: '确认退出 FINDU？',
            content:
              activeNotes.length > 0
                ? `当前仍有 ${activeNotes.join('、')}，退出将安全停止全部解算与收流进程。`
                : '确定关闭 FINDU 工作台吗？已保存的配置与解算日志不会丢失。',
            okText: '确认退出',
            okButtonProps: { danger: true },
            cancelText: '留在此处',
            onOk: async () => {
              closingRef.current = true;
              await win.destroy();
            },
            onCancel: () => {
              confirmOpenRef.current = false;
            },
          });
        });
        if (disposed) {
          off();
        } else {
          unlisten = off;
        }
      } catch {
        // Ignore in mocked/headless environments without native window event support.
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [modal]);
  const openResult = useCallback(
    (id: string, order?: string[], truth?: TruthSourceConfig | null) => {
      if (order?.includes(id)) {
        setResultBrowse({ order: [...new Set(order)], current: id });
      } else {
        setResultBrowse(undefined);
        setSelected([id]);
      }
      if (truth) setAnalysisTruthIntent(truth);
      navigate('analysis');
    },
    [navigate],
  );
  const showResults = useCallback(
    (ids: string[], truth?: TruthSourceConfig | null) => {
      setResultBrowse(undefined);
      setSelected(ids);
      if (truth) setAnalysisTruthIntent(truth);
      navigate('analysis');
    },
    [navigate],
  );
  const sendToCompare = useCallback(
    (paths: string[], label: string) => {
      setCompareIntent({ paths, label });
      navigate('compare');
    },
    [navigate],
  );
  const openMonitor = useCallback(() => navigate('monitor'), [navigate]);
  const openLab = useCallback(
    (intent: LabLaunchIntent) => {
      setLabIntent(intent);
      navigate('lab');
    },
    [navigate],
  );
  const collapse = useCallback(
    (next: boolean) => {
      setCollapsed(next);
      persist('consoleCollapsed', next);
    },
    [persist],
  );

  const refreshMcpStatus = useCallback(async () => {
    try {
      setMcpStatus(await getMcpStatus());
    } catch {
      // Ignore in mocked/headless environments without MCP commands.
    }
  }, []);

  useEffect(() => {
    void refreshMcpStatus();
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let unlistenBusy: (() => void) | undefined;
    void subscribeMcpBusy(({ activeCalls }) => {
      if (disposed) return;
      setMcpStatus((prev) => (prev ? { ...prev, activeCalls } : prev));
    }).then((off) => {
      if (disposed) off();
      else unlistenBusy = off;
    });
    void subscribeMcpActivity((entry) => {
      if (disposed) return;
      void refreshMcpStatus();
      const isMutation =
        entry.ok &&
        entry.tool !== null &&
        [
          'hub_upsert_account',
          'hub_batch_configure_group',
          'hub_control_group',
          'products_download_plan',
          'products_cancel_job',
          'products_build_batch_opts',
          'products_convert_ssr',
        ].includes(entry.tool);
      if (isMutation) {
        message.info(`MCP：${entry.summary}`, 4);
      }
    }).then((off) => {
      if (disposed) off();
      else unlisten = off;
    });
    return () => {
      disposed = true;
      unlisten?.();
      unlistenBusy?.();
    };
  }, [message, refreshMcpStatus]);

  const handleOpenMcp = useCallback(() => {
    setMcpOpen((prev) => {
      const next = !prev;
      if (next) void refreshMcpStatus();
      return next;
    });
  }, [refreshMcpStatus]);

  const handleUpdateMcpConfig = useCallback(
    async (patch: McpConfigPatch) => {
      setMcpBusy(true);
      try {
        const next = await updateMcpConfig(patch);
        setMcpStatus(next);
        if (patch.enabled !== undefined) {
          message.success(
            patch.enabled ? `MCP 服务已启动（端口 ${next.activePort ?? next.config.port}）` : 'MCP 服务已关闭',
          );
        } else if (patch.port !== undefined) {
          message.success(`MCP 端口已更新为 ${next.config.port}`);
        }
      } catch (err) {
        message.error(err instanceof Error ? err.message : String(err));
        void refreshMcpStatus();
      } finally {
        setMcpBusy(false);
      }
    },
    [message, refreshMcpStatus],
  );

  const handleRegenerateMcpToken = useCallback(async () => {
    setMcpBusy(true);
    try {
      setMcpStatus(await regenerateMcpToken());
      message.success('已生成新的 MCP Bearer Token，请同步更新客户端配置');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpBusy(false);
    }
  }, [message]);

  const handleClearMcpLogs = useCallback(async () => {
    setMcpBusy(true);
    try {
      setMcpStatus(await clearMcpLogs());
    } finally {
      setMcpBusy(false);
    }
  }, []);

  return (
    <div className={`app-shell ${inZone ? 'zone-mode' : ''}`}>
      <aside className="sidebar">
        <a
          className="brand"
          href="#"
          onClick={(e) => {
            e.preventDefault();
            navigate('intro');
          }}
        >
          <img src={mark} />
          <div>
            <strong>FINDU</strong>
            <small>GNSS WORKBENCH</small>
          </div>
        </a>
        <div className="workspace-label">
          工作空间 <span>WORKSPACE</span>
        </div>
        <nav aria-label="主导航">
          {navigation.map((n) => {
            const badge =
              n.id === 'hub'
                ? navBadges.hub
                : n.id === 'monitor'
                  ? navBadges.monitor
                  : n.id === 'post'
                    ? navBadges.post
                    : null;
            return (
              <button key={n.id} className={`nav-item ${page === n.id ? 'active' : ''}`} onClick={() => navigate(n.id)}>
                {n.icon}
                <span>
                  {n.label}
                  <small>{n.english}</small>
                </span>
                {badge ? <em className={`nav-badge tone-${badge.tone}`}>{badge.text}</em> : page === n.id && <i />}
              </button>
            );
          })}
        </nav>
        <div className="sidebar-bottom">
          <div className="engine-card engine-card-compact">
            <div>
              <span className="engine-orb" />
              IPSPOS 引擎{' '}
              <Tooltip title={engineInfo?.buildId}>
                <Tag bordered={false}>{engineInfo?.version || (isDesktop() ? '未连接' : '界面预览')}</Tag>
              </Tooltip>
            </div>
          </div>
          <div className="sidebar-version">
            <span>FINDU {version}</span>
            <span>{desktopName.toUpperCase()}</span>
          </div>
        </div>
      </aside>
      <div className="app-main">
        <header className="topbar">
          <div className="breadcrumb">
            <DashboardOutlined />
            <span>工作台</span>
            <span className="slash">/</span>
            <strong>{navigation.find((n) => n.id === page)?.label}</strong>
          </div>
          <Space size={18}>
            <span className="runtime">
              <span className="tiny-dot" />
              {isDesktop() ? `${desktopName} 桌面` : '浏览器预览'}
            </span>
            {page === 'config' ? (
              <Tag color="blue">产品准备</Tag>
            ) : isDesktop() ? (
              <Tag color="green">IPSPOS 解算 / 分析</Tag>
            ) : (
              <Tag>界面预览 · 无引擎</Tag>
            )}
            <Tooltip title="打开可拖动 MCP 浮窗：让 Claude Code / Cursor / Antigravity / Codex 直接调用 FINDU">
              <button
                type="button"
                className={`mcp-top-pill ${mcpStatus?.running ? 'is-running' : ''} ${
                  (mcpStatus?.activeCalls ?? 0) > 0 ? 'is-busy' : ''
                }`}
                onClick={handleOpenMcp}
              >
                <span className="mcp-top-dot" />
                <ApiOutlined />
                <span>{mcpStatus?.running ? `MCP :${mcpStatus.activePort ?? mcpStatus.config.port}` : 'MCP 接入'}</span>
              </button>
            </Tooltip>
            <Tooltip title="桌面支持真实实时会话与后处理；浏览器仅预览界面">
              <span className="top-info">LOCAL WORKSPACE</span>
            </Tooltip>
          </Space>
        </header>
        <Splitter
          vertical
          className="workspace-split"
          onResizeEnd={(sizes) => {
            if (!collapsed) persist('consoleHeight', Math.round(sizes[1]));
          }}
        >
          <Splitter.Panel min={350}>
            <main className={`workspace-content ${page === 'hub' || page === 'lab' ? 'workspace-content-locked' : ''}`}>
              <div className="hub-keepalive" style={{ display: page === 'hub' ? 'block' : 'none', height: '100%' }}>
                <StreamHub active={page === 'hub'} onOpenMonitor={openMonitor} onResults={showResults} />
              </div>
              {page === 'monitor' ? (
                <RealtimeWorkspace
                  onResults={showResults}
                  onOpenHub={() => navigate('hub')}
                  builtinAntenna={engineInfo?.capabilities?.realtime_builtin_satellite_antenna === 1}
                />
              ) : page === 'post' ? (
                <NativePostProcess
                  onResult={openResult}
                  onResults={showResults}
                  onOpenLab={openLab}
                  documents={nativeDocuments}
                  setDocuments={setNativeDocuments}
                />
              ) : page === 'lab' ? (
                <SurgicalLab
                  launchIntent={labIntent}
                  onConsumeIntent={() => setLabIntent(null)}
                  zoneMode={inZone}
                  onToggleZoneMode={() => setZoneMode((z) => !z)}
                />
              ) : page === 'config' ? (
                <DataDownloads
                  onPrepared={(docs) => {
                    setNativeDocuments((prev) => [
                      ...docs,
                      ...prev.filter((p) => !docs.some((d) => d.sourcePath === p.sourcePath)),
                    ]);
                    navigate('post');
                  }}
                  onSendToCompare={sendToCompare}
                />
              ) : page === 'compare' ? (
                <Compare incomingCompare={compareIntent} onConsumeIncomingCompare={() => setCompareIntent(null)} />
              ) : page === 'analysis' ? (
                <Analysis
                  selected={analysisSelection}
                  onSelected={selectAnalysis}
                  onOpenLab={openLab}
                  incomingTruth={analysisTruthIntent}
                  onConsumeIncomingTruth={() => setAnalysisTruthIntent(null)}
                  browseOrder={resultBrowse?.order}
                  onBrowse={(id) => setResultBrowse((browse) => (browse ? { ...browse, current: id } : browse))}
                  onExitBrowse={selected.length ? () => setResultBrowse(undefined) : undefined}
                />
              ) : page === 'intro' ? (
                <IntroGuide
                  version={version}
                  engineInfo={engineInfo}
                  skipOnLaunch={skipIntro}
                  onToggleSkipOnLaunch={toggleSkipIntro}
                  onNavigate={(target) => navigate(target)}
                  mcpRunning={Boolean(mcpStatus?.running)}
                  onOpenMcp={() => {
                    void refreshMcpStatus();
                    setMcpOpen(true);
                  }}
                />
              ) : null}
            </main>
          </Splitter.Panel>
          <Splitter.Panel
            defaultSize={initialConsole}
            min={inZone ? 0 : collapsed ? 38 : 110}
            max={inZone ? 0 : collapsed ? 38 : 360}
            size={inZone ? 0 : collapsed ? 38 : undefined}
            resizable={!collapsed && !inZone}
          >
            <Console collapsed={collapsed} onCollapse={collapse} onOpenResult={openResult} />
          </Splitter.Panel>
        </Splitter>
        <StatusBar />
      </div>
      <McpModal
        open={mcpOpen}
        status={mcpStatus}
        busy={mcpBusy}
        onClose={() => setMcpOpen(false)}
        onUpdateConfig={handleUpdateMcpConfig}
        onRegenerateToken={handleRegenerateMcpToken}
        onClearLogs={handleClearMcpLogs}
        onNavigate={(target) => navigate(target)}
      />
    </div>
  );
}
export default function App() {
  return (
    <ConfigProvider locale={zhCN} theme={antdThemeConfig}>
      <AntApp>
        <Workbench />
      </AntApp>
    </ConfigProvider>
  );
}
