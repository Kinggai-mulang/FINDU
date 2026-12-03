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
} from '@ant-design/icons';
import type { OptDocument, EngineInfo } from '../contracts';
import { workbenchEngine as engine } from './services/native-engine';
import { readStored, writeStored } from './services/storage';
import { isDesktop } from './services/files';
import StreamHub from './pages/StreamHub';
import RealtimeWorkspace from './pages/RealtimeWorkspace';
import DataDownloads from './pages/DataDownloads';
import Analysis from './pages/Analysis';
import Compare from './pages/Compare';
import NativePostProcess from './pages/NativePostProcess';
import IntroGuide, { type WorkPageId } from './pages/IntroGuide';
import Console from './components/Console';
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
    engine.setAnalysisVisible(page === 'analysis');
    engine.setRealtimeVisible(page === 'monitor');
  }, [page]);
  const [nativeDocuments, setNativeDocuments] = useState<OptDocument[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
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
    (id: string, order?: string[]) => {
      if (order?.includes(id)) {
        setResultBrowse({ order: [...new Set(order)], current: id });
      } else {
        setResultBrowse(undefined);
        setSelected([id]);
      }
      navigate('analysis');
    },
    [navigate],
  );
  const showResults = useCallback(
    (ids: string[]) => {
      setResultBrowse(undefined);
      setSelected(ids);
      navigate('analysis');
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

  return (
    <div className="app-shell">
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
          {navigation.map((n) => (
            <button key={n.id} className={`nav-item ${page === n.id ? 'active' : ''}`} onClick={() => navigate(n.id)}>
              {n.icon}
              <span>
                {n.label}
                <small>{n.english}</small>
              </span>
              {page === n.id && <i />}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="engine-card">
            <div>
              <span className="engine-orb" />
              IPSPOS 引擎{' '}
              <Tooltip title={engineInfo?.buildId}>
                <Tag bordered={false}>{engineInfo?.version || (isDesktop() ? '未连接' : '界面预览')}</Tag>
              </Tooltip>
            </div>
            <p>{isDesktop() ? '实时 / 后处理 / 文件回放' : '浏览器界面预览'}</p>
            <small>实时流集群 · 后处理解算</small>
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
            <main className={`workspace-content ${page === 'hub' ? 'workspace-content-locked' : ''}`}>
              <div className="hub-keepalive" style={{ display: page === 'hub' ? 'block' : 'none', height: '100%' }}>
                <StreamHub active={page === 'hub'} onOpenMonitor={() => navigate('monitor')} onResults={showResults} />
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
                  documents={nativeDocuments}
                  setDocuments={setNativeDocuments}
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
                />
              ) : page === 'compare' ? (
                <Compare />
              ) : page === 'analysis' ? (
                <Analysis
                  selected={analysisSelection}
                  onSelected={selectAnalysis}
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
                />
              ) : null}
            </main>
          </Splitter.Panel>
          <Splitter.Panel
            defaultSize={initialConsole}
            min={collapsed ? 38 : 110}
            max={collapsed ? 38 : 360}
            size={collapsed ? 38 : undefined}
            resizable={!collapsed}
          >
            <Console collapsed={collapsed} onCollapse={collapse} onOpenResult={openResult} />
          </Splitter.Panel>
        </Splitter>
        <StatusBar />
      </div>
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
