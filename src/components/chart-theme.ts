import { fontFamily, palette } from '../theme';

export const atmosphereColors = [palette.textSecondary, palette.primary, palette.warning, palette.success, '#3b979c'];

export const eventMarkerColors = {
  reset: '#f07891',
  fix: '#58d8af',
  unfix: '#e5be62',
  slip: '#b49af5',
} as const;

/** Stable PRN colours across product panels, without repeating the short product palette. */
export const satelliteColor = (sat: string) => {
  const prn = Number(sat.slice(1)) || 0;
  return `hsl(${(prn * 137.508 + sat.charCodeAt(0) * 23) % 360}, 72%, 62%)`;
};

/**
 * Shared ECharts styling. Every chart in FINDU builds its tooltip, legend, axes and zoom controls from here,
 * so the look is changed in one place and stays consistent between realtime and post-processing views.
 */
export const chartText = { color: palette.axisLabel, fontFamily, fontSize: 12 };

export const paneStyle = {
  show: true,
  backgroundColor: 'rgba(8, 12, 20, 0.52)',
  borderColor: 'rgba(130, 162, 208, 0.11)',
  borderWidth: 1,
};

export const tooltipStyle = {
  backgroundColor: palette.tooltipBg,
  borderColor: palette.tooltipBorder,
  borderWidth: 1,
  padding: [9, 13],
  textStyle: { color: palette.tooltipText, fontSize: 12, fontFamily },
  extraCssText:
    'border-radius: 10px; box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45); backdrop-filter: blur(8px); font-variant-numeric: tabular-nums;',
};

/** Legend on its own row above the plot, left-aligned with the axis; scrolls instead of overlapping. */
export const legendStyle = (left = 60) => ({
  type: 'scroll' as const,
  top: 4,
  left,
  right: 20,
  icon: 'roundRect',
  itemWidth: 12,
  itemHeight: 3,
  itemGap: 14,
  textStyle: { color: palette.legendText, fontSize: 11.5 },
  pageIconColor: palette.primary,
  pageIconInactiveColor: palette.border,
  pageTextStyle: { color: palette.axisLabel },
});

/** Value axis with its unit above the axis line, clear of the legend row. */
export const valueAxisStyle = (unit: string) => ({
  name: unit,
  nameLocation: 'end' as const,
  nameGap: 8,
  nameTextStyle: { color: palette.axisName, fontSize: 11.5, align: 'right' as const, padding: [0, 4, 0, 0] },
  axisLabel: { color: palette.axisLabel, fontSize: 11.5, hideOverlap: true },
  splitLine: { lineStyle: { color: palette.gridLine, type: 'solid' as const } },
});

export const timeAxisStyle = {
  axisLine: { lineStyle: { color: palette.axisLine } },
  axisTick: { show: false },
  splitLine: { show: false },
};

const sliderBase = {
  borderColor: 'transparent',
  backgroundColor: 'rgba(255, 255, 255, 0.025)',
  fillerColor: 'rgba(91, 157, 255, 0.16)',
  handleStyle: { color: '#6b8ab8', borderColor: '#9dbbe6' },
  moveHandleSize: 3,
  moveHandleStyle: { color: '#455a78' },
  emphasis: { handleStyle: { color: palette.primary }, moveHandleStyle: { color: palette.primary } },
  dataBackground: {
    lineStyle: { color: 'rgba(98, 126, 166, 0.35)' },
    areaStyle: { color: 'rgba(91, 157, 255, 0.05)' },
  },
  selectedDataBackground: {
    lineStyle: { color: 'rgba(91, 157, 255, 0.65)' },
    areaStyle: { color: 'rgba(91, 157, 255, 0.14)' },
  },
  textStyle: { color: palette.axisLabel, fontSize: 10.5 },
};

/** Slim hairline time slider under the plot. */
export const timeSlider = (xAxisIndex: number | number[], bottom = 6) => ({
  ...sliderBase,
  id: 'time-slider',
  type: 'slider' as const,
  xAxisIndex,
  height: 11,
  bottom,
});

/** Slim vertical slider for one value axis; it only shows a thin track until it is used. */
export const valueSlider = (
  id: string,
  yAxisIndex: number,
  place: { top?: number; height?: number; bottom?: number } = {},
) => ({
  ...sliderBase,
  id,
  type: 'slider' as const,
  yAxisIndex,
  orient: 'vertical' as const,
  right: 6,
  width: 8,
  showDetail: false,
  showDataShadow: false,
  filterMode: 'none' as const,
  handleSize: '120%',
  moveHandleSize: 0,
  ...place,
});

/** One interaction hint per view instead of under every chart. */
export const chartInteractionHint = '图表：滚轮缩放纵轴 · Shift + 滚轮或底部滑块调整时间 · 点击图例筛选';
