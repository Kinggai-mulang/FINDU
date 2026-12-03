import { theme as antdTheme, type ThemeConfig } from 'antd';

/**
 * Single source of the workbench palette. Ant Design tokens, ECharts options and CSS variables
 * (see `:root` in styles.css) all read these values; change a colour here, not in components.
 */
export const palette = {
  primary: '#5b9dff',
  success: '#38d9a9',
  warning: '#f2b857',
  error: '#f27488',
  bgBase: '#0a0e16',
  bgContainer: '#101722',
  bgElevated: '#162030',
  border: '#253145',
  text: '#e2eaf5',
  textSecondary: '#8697b0',
  /** Chart chrome */
  axisLine: '#283448',
  axisLabel: '#8395b0',
  axisName: '#93a6c2',
  gridLine: 'rgba(148, 174, 212, 0.08)',
  legendText: '#a8b9d0',
  tooltipBg: 'rgba(14, 21, 33, 0.96)',
  tooltipBorder: 'rgba(122, 158, 208, 0.28)',
  tooltipText: '#e8eff8',
  sliderFill: 'rgba(91, 157, 255, 0.16)',
  sliderBorder: 'rgba(110, 144, 192, 0.18)',
} as const;

export const groupPalette = [
  '#45d6b0',
  '#659fff',
  '#ecb65c',
  '#b49af5',
  '#5ec8e5',
  '#f27d90',
  '#8cd96c',
  '#f59f64',
  '#7ab8ff',
  '#e88bd5',
  '#5de3cf',
  '#d4d968',
] as const;

export const globePalette = {
  spaceInner: '#0d1624',
  spaceOuter: '#070b12',
  atmosphereRim: 'rgba(128, 196, 255, 0.36)',
  atmosphereDayRim: 'rgba(128, 196, 255, 0.42)',
  atmosphereNightRim: 'rgba(58, 96, 160, 0.14)',
  oceanBase: '#173a61',
  oceanDeepRgb: [14, 38, 68] as const,
  oceanShallowRgb: [24, 62, 98] as const,
  iceRgb: [152, 178, 198] as const,
  snowRgb: [134, 152, 168] as const,
  desertRgb: [116, 102, 82] as const,
  plateauRgb: [96, 102, 108] as const,
  rainforestRgb: [40, 82, 68] as const,
  summerLandRgb: [56, 98, 76] as const,
  autumnLandRgb: [86, 90, 68] as const,
  winterLandRgb: [66, 80, 88] as const,
  landFill: 'rgba(66, 114, 156, 0.88)',
  coastline: 'rgba(170, 216, 255, 0.72)',
  graticule: 'rgba(130, 185, 255, 0.12)',
  equator: 'rgba(130, 185, 255, 0.26)',
  tropicLine: 'rgba(255, 196, 120, 0.16)',
  polarCircleLine: 'rgba(150, 210, 255, 0.22)',
  continentLabel: 'rgba(216, 232, 248, 0.34)',
  oceanLabel: 'rgba(136, 184, 232, 0.26)',
  stationRim: 'rgba(7, 13, 24, 0.9)',
  stationTextHalo: 'rgba(7, 13, 24, 0.92)',
  terminator: 'rgba(255, 190, 108, 0.55)',
  subsolarCore: '#ffd27a',
  subsolarHalo: 'rgba(255, 210, 122, 0.34)',
  nightRgb: [4, 9, 19] as const,
  daySunRgb: [255, 244, 214] as const,
  twilightWarmRgb: [238, 128, 62] as const,
  twilightDeepRgb: [54, 42, 92] as const,
  dotFix: '#45d6b0',
  dotFloat: '#659fff',
  dotConnecting: '#ecb65c',
  dotSpp: '#659fff',
  dotError: '#f27d90',
  dotIdle: '#60738e',
  dotFocusRing: '#ffffff',
  clusterBadgeBg: 'rgba(13, 21, 34, 0.94)',
  clusterBadgeBorder: 'rgba(128, 196, 255, 0.68)',
} as const;

export const fontFamily = '"Segoe UI", "Microsoft YaHei", sans-serif';
export const monoFontFamily = '"Cascadia Mono", "JetBrains Mono", Consolas, monospace';

export const antdThemeConfig: ThemeConfig = {
  algorithm: antdTheme.darkAlgorithm,
  token: {
    colorPrimary: palette.primary,
    colorSuccess: palette.success,
    colorInfo: palette.primary,
    colorWarning: palette.warning,
    colorError: palette.error,
    colorBgBase: palette.bgBase,
    colorBgContainer: palette.bgContainer,
    colorBorder: palette.border,
    colorText: palette.text,
    colorTextSecondary: palette.textSecondary,
    borderRadius: 10,
    fontSize: 13.5,
    fontFamily,
  },
  components: {
    Table: { headerBg: palette.bgElevated, rowHoverBg: '#172234', cellPaddingBlockSM: 11 },
    Tabs: { horizontalMargin: '0' },
    Button: { primaryShadow: 'none' },
    Select: { optionSelectedBg: '#1f3554' },
  },
};
