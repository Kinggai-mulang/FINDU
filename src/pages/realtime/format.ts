import type { RealtimeMetrics, RealtimeStream } from '../../../contracts';

/** Labels and value formatting shared by the realtime monitor views. */
export const stateNames = {
  idle: '尚未启动',
  starting: '正在启动',
  running: '实时运行',
  paused: '已暂停',
  stopping: '正在停止',
  stopped: '已停止',
  failed: '会话失败',
};
export const componentNames = {
  orbit: '轨道',
  clock: '钟差',
  code: '码偏差 / OSB',
  phase: '相位偏差 / OSB',
  iono: '区域电离层 STEC',
  trop: '区域对流层 ZWD',
};
export const roleNames: Record<string, string> = {
  BASE: '基站观测流',
  ROVE: '观测流',
  PROD: '主产品流',
  PRODUCT: '主产品流',
  BIAS: '独立偏差流',
  ATMO: '大气流',
  EPH: '共享广播星历流',
};
export function formatBytes(n: number) {
  return n >= 1048576 ? `${(n / 1048576).toFixed(2)} MiB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${n} B`;
}
export const definitions: Record<string, string> = {
  Obs: '观测卫星数（SPP 可做）',
  SppS: '实际参与单点解 (SPP) 卫星数',
  OC: '轨道钟差支持卫星数（配置排除后、高度角筛选前，基础 PPP 可做）',
  IFBSup: '多频码偏差支持卫星数（双频基准码加额外频点码/OSB，多频 PPP 可做）',
  ARSup: '相位偏差支持卫星数（具备有效轨钟与至少一频相位 OSB，PPP-AR 可做）',
  IonSup: '区域电离层改正支持卫星数（当前测站穿刺点命中区域网格，电离层约束可做）',
  FloIn: '进入观测更新的卫星数',
  FloUse: '被接受更新所用卫星数',
  HDOP: '浮点解水平 DOP',
  VDOP: '浮点解垂直 DOP',
  FPRMS: '浮点后验伪距残差 RMS / m',
  FLRMS: '浮点后验载波残差 RMS / m',
  PNRMS: '伪距标准化后验残差 RMS',
  LNRMS: '载波标准化后验残差 RMS',
  FltR: '滤波重置',
  AmbR: '本历元初始化或重置的模糊度弧数',
  SlS: '周跳卫星数',
  SlL: '周跳信号数',
  Disc: '相位偏差不连续计数',
  Ratio: '本历元有效整数搜索 Ratio；不等同于已确认固定',
  FixS: '已确认固定的目标卫星数，不含参考端点',
  FixA: '已确认独立模糊度约束数',
  CanS: '至少一个频率通过现有检查的 AR 候选卫星数',
  ADOP: '模糊度 DOP / cycle',
  AHDOP: '固定解水平 DOP',
  AVDOP: '固定解垂直 DOP',
  ZHD: '干天顶延迟模型或区域产品 / m',
  ZWD: '浮点估计湿天顶延迟 / m',
  TrpSRMS: '对流层形式不确定度 / m',
  IonDRMS: '电离层更新 RMS / m',
  ZWDUCor: '湿延迟与 Up 形式相关',
  IAC50: '电离层—模糊度条件方差耦合 C50',
  IAC95: '电离层—模糊度条件方差耦合 C95',
  IonS: '电离层处理模式（1=非差估计，3=区域网络约束）',
  TrpS: '对流层外部增强（0=无，1=区域干延迟+湿延迟约束）',
  PAge: '绑定区域大气产品龄期 / s',
  Net: '绑定区域大气子网编号',
  NIon: '接受的区域电离层单差约束行数',
  NIscr: '新息门限筛除的电离层单差行数',
  NTrp: '接受的区域湿延迟约束行数',
  CDPos: '大气约束引起的三维位置变化 / m',
  CVarR: '大气约束后与约束前位置方差迹之比',
};
export function val(m: RealtimeMetrics | null | undefined, k: string, d = 0) {
  const v = m?.[k];
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : '—';
}
export function streamLabel(s: RealtimeStream, now: number, active: boolean) {
  if (!active) return { label: '会话已停止', color: 'default' };
  if (s.state === 0 && (s.attempts ?? 0) === 0 && s.reconnects === 0) return { label: '流已停用', color: 'default' };
  if (s.state === 1) {
    return { label: s.lastArrival > 0 ? '快连重连中' : '连接中', color: s.lastArrival > 0 ? 'warning' : 'processing' };
  }
  if (s.state !== 2) {
    const rejected = s.httpStatus && s.httpStatus >= 400;
    return {
      label: s.state === 3 ? (rejected ? `响应拒绝 · HTTP ${s.httpStatus}` : '连接异常') : '等待重连',
      color: 'error',
    };
  }
  if (!s.lastArrival) return { label: '已连接 · 等待数据', color: 'warning' };
  if (now - s.lastArrival > 15) return { label: '接收停滞', color: 'warning' };
  return { label: '正在接收', color: 'success' };
}
