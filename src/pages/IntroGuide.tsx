import { Button, Checkbox, Space, Tag } from 'antd';
import {
  ApartmentOutlined,
  ApiOutlined,
  ArrowRightOutlined,
  CloudDownloadOutlined,
  CompassOutlined,
  DiffOutlined,
  ExperimentOutlined,
  GlobalOutlined,
  LineChartOutlined,
  RadarChartOutlined,
  RocketOutlined,
} from '@ant-design/icons';
import type { EngineInfo } from '../../contracts';
import mark from '../../resources/mark.png';
import { isDesktop } from '../services/files';
import '../intro-guide.css';

export type WorkPageId = 'hub' | 'monitor' | 'post' | 'lab' | 'config' | 'analysis' | 'compare';

export interface IntroGuideProps {
  version: string;
  engineInfo?: EngineInfo;
  skipOnLaunch: boolean;
  onToggleSkipOnLaunch: (skip: boolean) => void;
  onNavigate: (page: WorkPageId) => void;
  mcpRunning?: boolean;
  onOpenMcp?: () => void;
}

const MODULES: {
  id: WorkPageId;
  title: string;
  english: string;
  icon: React.ReactNode;
  summary: string;
  tag: string;
}[] = [
  {
    id: 'hub',
    title: '流与站点',
    english: 'Stream Hub',
    icon: <GlobalOutlined />,
    summary: 'BNC 风格收算分离实时流中枢、多账号同源负载均衡、多分组千站并发与 3D 实时昼夜地球。',
    tag: '实时中枢',
  },
  {
    id: 'monitor',
    title: '实时监控',
    english: 'Monitor',
    icon: <RadarChartOutlined />,
    summary: '1 Hz ENU 定位曲线、实时天空图与卫星质控、模糊度 Ratio 与残差诊断、同站多算法实时对比。',
    tag: '1 Hz 诊断',
  },
  {
    id: 'post',
    title: '后处理',
    english: 'Processing',
    icon: <ApartmentOutlined />,
    summary: '大批量多站并发解算队列、多 OPT 核心开关一键同步、SINEX/IGS 真值匹配与全网精度汇总。',
    tag: '批量解算',
  },
  {
    id: 'lab',
    title: '实验台',
    english: 'Surgical Lab',
    icon: <ExperimentOutlined />,
    summary:
      '基于快照锚点与逐历元干预的 GNSS 算法实验台：干预规则轨、多视图卫星时空矩阵、单历元观测明细、因果对比与实验报告导出。',
    tag: '原子调试',
  },
  {
    id: 'config',
    title: '数据与下载',
    english: 'Data & Products',
    icon: <CloudDownloadOutlined />,
    summary: '按观测文件自动配齐精密产品并生成 OPT、多源镜像竞速下载及全球 IGS 测站批量准备。',
    tag: '自动配齐',
  },
  {
    id: 'analysis',
    title: '分析对比',
    english: 'Analysis',
    icon: <LineChartOutlined />,
    summary: '百万历元秒级二进制载入、ENU 收敛与 RMS 精度评估、周跳与滤波重置事件标注、报告导出。',
    tag: '深度评估',
  },
  {
    id: 'compare',
    title: '产品对比',
    english: 'Products',
    icon: <DiffOutlined />,
    summary: 'SP3/CLK 精密轨钟 RAC 评估、OSB 码/相偏差一致性分析，以及 SSR/HAS/B2B 产品格式转换。',
    tag: '产品质检',
  },
];

export default function IntroGuide({
  version,
  engineInfo,
  skipOnLaunch,
  onToggleSkipOnLaunch,
  onNavigate,
  mcpRunning,
  onOpenMcp,
}: IntroGuideProps) {
  return (
    <div className="page intro-guide">
      {/* Section 1: Deep-Space Aerospace Hero Poster */}
      <section className="intro-hero">
        <svg className="intro-hero-orbits" viewBox="0 0 420 300" fill="none" aria-hidden="true">
          <ellipse
            cx="260"
            cy="145"
            rx="185"
            ry="72"
            transform="rotate(-18 260 145)"
            stroke="#659fff"
            strokeOpacity="0.28"
            strokeWidth="1.2"
            strokeDasharray="5 5"
          />
          <ellipse
            cx="265"
            cy="148"
            rx="150"
            ry="52"
            transform="rotate(22 265 148)"
            stroke="#45d6b0"
            strokeOpacity="0.32"
            strokeWidth="1.2"
          />
          <ellipse cx="262" cy="146" rx="108" ry="108" stroke="#80b1eb" strokeOpacity="0.14" strokeWidth="1" />
          <circle cx="262" cy="146" r="48" fill="url(#introGlobeGlow)" />
          <circle cx="125" cy="108" r="4" fill="#45d6b0" />
          <circle cx="388" cy="116" r="3.5" fill="#ecb65c" />
          <circle cx="322" cy="212" r="4" fill="#659fff" />
          <defs>
            <radialGradient
              id="introGlobeGlow"
              cx="0"
              cy="0"
              r="1"
              gradientUnits="userSpaceOnUse"
              gradientTransform="translate(262 146) rotate(90) scale(48)"
            >
              <stop stopColor="#659fff" stopOpacity="0.32" />
              <stop offset="1" stopColor="#659fff" stopOpacity="0" />
            </radialGradient>
          </defs>
        </svg>

        <div className="intro-hero-content">
          <div className="intro-brand-row">
            <img src={mark} alt="FINDU" />
            <span className="intro-brand-name">FINDU · v{version}</span>
            <span className="intro-team-badge">
              <CompassOutlined /> 寻度 · 于毫厘之间，寻定位之度
            </span>
            <Tag color={isDesktop() && engineInfo?.available ? 'success' : 'default'}>
              {isDesktop() && engineInfo?.available ? `IPSPOS 引擎 ${engineInfo.version} 就绪` : '桌面全功能工作台'}
            </Tag>
          </div>

          <h1>
            FINDU · 让每次定位，<span>有据可循</span>
          </h1>
          <p className="intro-hero-sub">
            面向科研评估与工程化监测的新一代 GNSS 桌面工作台。贯通多源实时流接入、全频多系统精密解算、自动产品配齐、
            实时监控与百万历元可视化诊断，让每一次坐标解算的精度来源、卫星贡献与异常证据清晰可溯。
          </p>

          <div className="intro-hero-actions">
            <Button type="primary" size="large" icon={<GlobalOutlined />} onClick={() => onNavigate('hub')}>
              进入流与站点地球
            </Button>
            <Button size="large" icon={<RadarChartOutlined />} onClick={() => onNavigate('monitor')}>
              打开实时监控
            </Button>
            <Button size="large" icon={<ApartmentOutlined />} onClick={() => onNavigate('post')}>
              进入后处理
            </Button>
            {onOpenMcp && (
              <Button size="large" icon={<ApiOutlined />} onClick={onOpenMcp}>
                {mcpRunning ? 'MCP 已就绪 · 管理接入' : '接入大模型 · MCP'}
              </Button>
            )}
          </div>
        </div>
      </section>

      {/* Section 2: Core Algorithm & High-Precision Service Capabilities */}
      <section className="intro-cap-grid">
        <div className="intro-card">
          <div className="intro-card-head">
            <h2>全频多系统解算引擎</h2>
            <small>CORE SOLVER</small>
          </div>
          <div className="intro-mode-pills">
            <div className="intro-mode-pill">
              <strong>SPP</strong>
              <span>标准单点定位</span>
            </div>
            <div className="intro-mode-pill">
              <strong>PPP / PPP-AR</strong>
              <span>精密单点与模糊度固定</span>
            </div>
            <div className="intro-mode-pill">
              <strong>PPP-RTK</strong>
              <span>区域大气增强快固</span>
            </div>
            <div className="intro-mode-pill">
              <strong>RTK</strong>
              <span>实时动态相对定位</span>
            </div>
          </div>
          <Space size={6} wrap>
            <Tag color="blue">GPS</Tag>
            <Tag color="cyan">BDS 北斗 (BD2/BD3)</Tag>
            <Tag color="purple">Galileo 伽利略</Tag>
            <Tag color="gold">GLONASS 格洛纳斯</Tag>
            <Tag color="magenta">QZSS 准天顶</Tag>
            <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>全频多系统联合平差与码/相偏差改正</span>
          </Space>
        </div>

        <div className="intro-card">
          <div className="intro-card-head">
            <h2>高精度增强服务支持</h2>
            <small>PPP SERVICES</small>
          </div>
          <div className="intro-service-list">
            <div className="intro-service-item">
              <strong>IGS / WHU 实时 SSR</strong>
              <p>实时精密轨道、钟差与码/相 OSB 偏差服务</p>
            </div>
            <div className="intro-service-item">
              <strong>Galileo HAS</strong>
              <p>欧盟伽利略高精度服务（High Accuracy Service）</p>
            </div>
            <div className="intro-service-item">
              <strong>BDS-3 PPP-B2b</strong>
              <p>中国北斗三号星基精密单点定位增强服务</p>
            </div>
            <div className="intro-service-item">
              <strong>QZSS CLAS & 区域大气</strong>
              <p>日本准天顶厘米级增强服务与电离层/对流层格网约束</p>
            </div>
          </div>
        </div>
      </section>

      {/* Section 3: Six Workbench Modules */}
      <section>
        <div className="intro-section-title" style={{ marginBottom: 10 }}>
          <h2>七大功能板块导览</h2>
          <span>点击任意卡片直达对应工作区</span>
        </div>
        <div className="intro-modules-grid">
          {MODULES.map((m) => (
            <div key={m.id} className="intro-module-card" onClick={() => onNavigate(m.id)}>
              <div>
                <div className="intro-module-top">
                  <div className="intro-module-title">
                    <span className="intro-module-icon">{m.icon}</span>
                    <span>
                      {m.title}{' '}
                      <small style={{ fontWeight: 500, fontSize: 12, color: 'var(--muted)' }}>{m.english}</small>
                    </span>
                  </div>
                  <Tag bordered={false}>{m.tag}</Tag>
                </div>
                <p>{m.summary}</p>
              </div>
              <span className="intro-module-link">
                进入{m.title} <ArrowRightOutlined />
              </span>
            </div>
          ))}
        </div>
      </section>

      {/* Section 4: Team Attribution & Startup Preference */}
      <footer className="intro-footer">
        <div className="intro-pillars">
          <RocketOutlined style={{ color: 'var(--accent-green)' }} />
          <strong>寻度 · FINDU</strong>
          <span>·</span>
          <span>收算分离单流扇出</span>
          <span>·</span>
          <span>原生日志无损追溯</span>
          <span>·</span>
          <span>毫秒级可视化诊断</span>
        </div>
        <Checkbox checked={skipOnLaunch} onChange={(e) => onToggleSkipOnLaunch(e.target.checked)}>
          下次启动跳过导览，直接进入工作台
        </Checkbox>
      </footer>
    </div>
  );
}
