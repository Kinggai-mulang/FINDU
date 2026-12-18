/**
 * Dynamic kinematic reference truth contracts shared between Rust (`src-tauri/src/reference.rs`)
 * and Post-Processing Analysis / Surgical Lab frontends.
 */

export type TruthFormat = 'auto' | 'hw_trj' | 'rtklib_pos' | 'nmea_gga' | 'ipspos_log' | 'custom_text';

export type CustomDelimiter = 'auto' | 'whitespace' | 'comma' | 'tab' | 'semicolon';

export type CustomTimeKind = 'gpst_week_tow' | 'gpst_date_time' | 'utc_date_time' | 'unix_sec';

export type CustomCoordKind = 'ecef_xyz' | 'blh_deg' | 'blh_rad';

export interface CustomTruthMapping {
  delimiter: CustomDelimiter;
  skipLines: number;
  timeKind: CustomTimeKind;
  timeCols: number[];
  coordKind: CustomCoordKind;
  coordCols: [number, number, number];
  velCols?: [number, number, number] | null;
  qualityCol?: number | null;
  fixedQualityValues: string[];
  sigmaCols?: [number, number, number] | null;
  sigmaIsVariance: boolean;
}

export type TruthAlignMode = 'exact' | 'interpolate';

export interface TruthAlignOptions {
  mode: TruthAlignMode;
  /** Exact / nearest match tolerance in seconds (default 0.01 = 10 ms). */
  toleranceSec: number;
  /** Maximum bracket gap in seconds for gated Hermite/linear interpolation (default 1.0 s). */
  maxGapSec: number;
  /** Exclude Float / non-fixed truth epochs when quality metadata is present. */
  fixedOnly: boolean;
  /** Optional upper threshold on truth 3D standard deviation (meters). */
  maxSigma3dM?: number | null;
  /** Optional manual GPST offset in seconds (e.g. +18 / -18 for leap-second shift). */
  timeOffsetSec: number;
  /** For HW_TRJ (.ref) files: automatically shift exported IMU/Secondary center to GNSS antenna via header lever arm + attitude (default true). */
  applyLeverArm?: boolean;
  /** Optional manual RFU [x-right, y-fwd, z-up] lever-arm override in meters for HW_TRJ files. */
  customLeverArmRfu?: [number, number, number] | null;
}

export interface TruthSourceConfig {
  path: string;
  format: TruthFormat;
  customMapping?: CustomTruthMapping | null;
  /** Fallback UTC date (`YYYY-MM-DD`) when loading NMEA files that only contain `$..GGA`. */
  fallbackDateUtc?: string | null;
  align: TruthAlignOptions;
}

export interface TruthTrajectorySummary {
  id: string;
  name: string;
  path: string;
  format: TruthFormat;
  epochCount: number;
  skippedLines: number;
  rateHz: number | null;
  hasVelocity: boolean;
  hasQuality: boolean;
  hasSigma: boolean;
  leverArmApplied?: boolean;
  leverArmRfu?: [number, number, number] | null;
  leverArmSource?: string | null;
  fixedCount: number;
  qualityCounts: Record<string, number>;
  startWeek: number;
  startTow: number;
  endWeek: number;
  endTow: number;
  startUtc: string;
  endUtc: string;
  warnings: string[];
}

export interface TruthFilePreview {
  path: string;
  fileName: string;
  fileBytes: number;
  detectedFormat: TruthFormat;
  detectedReason: string;
  totalSampleLines: number;
  headerLines: string[];
  sampleRows: string[][];
  suggestedDelimiter: CustomDelimiter;
  suggestedSkipLines: number;
  suggestedColumns: string[];
}

export interface TruthAlignStats {
  totalEpochs: number;
  exactMatched: number;
  interpolatedHermite: number;
  interpolatedLinear: number;
  unmatched: number;
  coveragePct: number;
  truthRateHz: number | null;
  roverRateHz: number | null;
  suspectedLeapSecOffset: number | null;
  truthEpochCount: number;
  filteredTruthCount: number;
}

export interface EvaluateTruthRequest {
  source: TruthSourceConfig;
  weeks: number[];
  tows: number[];
  xs: number[];
  ys: number[];
  zs: number[];
}

export interface EvaluateTruthResponse {
  summary: TruthTrajectorySummary;
  stats: TruthAlignStats;
  /** Per-epoch match status: 0=unmatched, 1=exact, 2=hermite, 3=linear. */
  status: number[];
  e: number[];
  n: number[];
  u: number[];
}

export const DEFAULT_TRUTH_ALIGN: TruthAlignOptions = {
  mode: 'exact',
  toleranceSec: 0.01,
  maxGapSec: 1.0,
  fixedOnly: false,
  maxSigma3dM: null,
  timeOffsetSec: 0,
  applyLeverArm: true,
  customLeverArmRfu: null,
};

export const TRUTH_FORMAT_LABELS: Record<TruthFormat, string> = {
  auto: '自动识别',
  hw_trj: 'HW_TRJ (组合导航 .ref)',
  rtklib_pos: 'RTKLIB 标准 (.pos)',
  nmea_gga: 'NMEA-0183 (GGA)',
  ipspos_log: 'IPSPOS / FINDU 日志 (.log)',
  custom_text: '自定义文本 / CSV',
};
