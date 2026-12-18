export const isDoubleStationMode = (mode?: string) => mode === '5' || mode === '6';
export const isRtkMode = isDoubleStationMode;
export const isSppMode = (mode?: string) => mode === '1';
export const isPppMode = (mode?: string) => mode === '2' || mode === '3';
export const isPppRtkMode = (mode?: string) => mode === '3';

export type FileField = {
  key: string;
  label: string;
  hint: string;
  group: 'observation' | 'precise' | 'replay' | 'atmo' | 'advanced';
  mode?: 'PPP' | 'PPP-RTK' | 'DOUBLE';
  directory?: boolean;
};

export const postFileFields: FileField[] = [
  { key: 'GNSS_RoveFile', label: '流动站观测', hint: 'RINEX O 或 RTCM3 / Unicore 观测流', group: 'observation' },
  {
    key: 'GNSS_BaseFile',
    label: '基准站观测',
    hint: '基站 RINEX O 或观测流（RTD / RTK 必需）',
    group: 'observation',
    mode: 'DOUBLE',
  },
  { key: 'GNSS_NaviFile', label: '广播星历', hint: 'RINEX N 混合广播星历或 RTCM3 星历流', group: 'observation' },
  { key: 'GNSS_SP3File', label: '精密轨道 (SP3)', hint: 'SP3 轨道文件', group: 'precise', mode: 'PPP' },
  { key: 'GNSS_CLKFile', label: '精密钟差 (CLK)', hint: 'CLK 钟差文件', group: 'precise', mode: 'PPP' },
  {
    key: 'GNSS_BIAFile',
    label: '精密偏差 (BIA/OSB)',
    hint: 'PPP-AR 模糊度固定所需 OSB 偏差文件',
    group: 'precise',
    mode: 'PPP',
  },
  {
    key: 'GNSS_ProductFile',
    label: '主产品回放流',
    hint: 'SSR / HAS / B2B / MADOCA / CLAS L6 录制文件',
    group: 'replay',
    mode: 'PPP',
  },
  {
    key: 'GNSS_BIASFile',
    label: '独立偏差流（可选）',
    hint: 'SSR 独立 OSB 偏差挂载点录制文件',
    group: 'replay',
    mode: 'PPP',
  },
  {
    key: 'GNSS_PolyFile',
    label: '区域大气 POLY 文件',
    hint: 'PPP-RTK 精密后处理区域大气多项式文件（.poly / .txt）',
    group: 'atmo',
    mode: 'PPP-RTK',
  },
  {
    key: 'GNSS_ATMOFile',
    label: '实时大气回放流',
    hint: 'PPP-RTK 仿实时回放区域大气流（如 RTCM 4073 ST12）',
    group: 'atmo',
    mode: 'PPP-RTK',
  },
  {
    key: 'GNSS_ATXFile',
    label: '天线改正文件 (ATX)',
    hint: '留空自动使用引擎内置天线改正表',
    group: 'advanced',
    mode: 'PPP',
  },
  { key: 'GNSS_RefFile', label: '参考文件 (REF)', hint: '可选 REF，核对坐标框架与天线参考点', group: 'advanced' },
  {
    key: 'GNSS_FilePath',
    label: '相对路径根目录',
    hint: '导入 OPT 使用相对路径时的输入根目录',
    group: 'advanced',
    directory: true,
  },
];

export const fieldsForMode = (mode?: string) =>
  postFileFields.filter((f) => {
    if (!f.mode) return true;
    if (f.mode === 'DOUBLE') return isDoubleStationMode(mode);
    if (f.mode === 'PPP') return isPppMode(mode);
    if (f.mode === 'PPP-RTK') return isPppRtkMode(mode);
    return true;
  });

export const isOptPath = (p: string) => /\.opt$/i.test(p);
export const isObservationPath = (p: string) => !isOptPath(p);

/** Hit testing uses CSS pixels, while Tauri reports physical pixels. Specific fields win. */
export function dropTarget<
  T extends {
    rect: { left: number; right: number; top: number; bottom: number };
    priority: number;
    accepts: (p: string) => boolean;
  },
>(targets: T[], paths: string[], position: { x: number; y: number }, scale = 1): T | undefined {
  const x = position.x / scale,
    y = position.y / scale;
  const inside = targets.filter(
    (t) =>
      t.rect.right > t.rect.left &&
      t.rect.bottom > t.rect.top &&
      x >= t.rect.left &&
      x <= t.rect.right &&
      y >= t.rect.top &&
      y <= t.rect.bottom,
  );
  return (
    inside.filter((t) => paths.length && paths.every(t.accepts)).sort((a, b) => b.priority - a.priority)[0] ??
    inside.sort((a, b) => b.priority - a.priority)[0]
  );
}
