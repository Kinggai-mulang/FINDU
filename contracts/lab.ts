/**
 * Post-processing Surgical Lab contracts shared between Rust (src-tauri/src/lab.rs)
 * and the React frontend (src/lab/*, src/pages/SurgicalLab.tsx).
 *
 * Schema-forward design: known 8-block GNSSProbe fields power dedicated visual lenses,
 * while unknown probe blocks or columns are preserved in `extraBlocks` / raw rows.
 */
import type { OptDocument } from './index';
import type { TruthSourceConfig } from './reference';

export type LabMode = 'RTK' | 'RTD' | 'PPP' | 'PPP-RTK';

export type LabRunState = 'idle' | 'running' | 'ready' | 'error' | 'cancelled';

export type LabWindowKind = 'all' | 'ep' | 'tow';

export interface LabPatchRule {
  id: string;
  enabled: boolean;
  windowKind: LabWindowKind;
  /** 1-based solved epoch start (when windowKind === 'ep'). */
  startEp?: number;
  /** 1-based solved epoch end; omitted or <=0 means open-ended (`..end`). */
  endEp?: number;
  /** Optional GPST week guard (when windowKind === 'tow'). */
  week?: number;
  /** Start GPST TOW in seconds (when windowKind === 'tow'). */
  startTow?: number;
  /** End GPST TOW in seconds; omitted or <0 means open-ended (`..end`). */
  endTow?: number;
  /** Atomic GNSSCtrl key, e.g. mask_obs, r_code, forbid_base, clear_slip. */
  actionKey: string;
  /** Declarative value token(s), e.g. C25:0P, C33:100, pos:10. */
  value: string;
  note?: string;
}

export interface LabAnchor {
  id: string;
  idx: number;
  mode: string;
  ep: number;
  week: number;
  tow: number;
  utc: string;
  file: string;
  bytes: number;
  parentBranchId?: string | null;
  label?: string;
}

export interface LabFocusWindow {
  startTow?: number | null;
  endTow?: number | null;
  startWeek?: number | null;
  maxEpochs?: number | null;
  snapEvery?: number | null;
}

export interface LabBranchMetrics {
  epochs: number;
  fixedEpochs: number;
  holdEpochs: number;
  flofixEpochs: number;
  floatEpochs: number;
  sppEpochs: number;
  fixedRatePct: number;
  holdRatePct: number;
  medianRatio: number | null;
  meanRatio: number | null;
  failCounts: Record<string, number>;
  rmsP: number | null;
  rmsL: number | null;
  nrmsP: number | null;
  nrmsL: number | null;
  totalSlipSig: number;
  totalRejP: number;
  totalRejL: number;
  totalDownP: number;
  totalDownL: number;
  totalAmbReset: number;
  posSigMedian: number | null;
  enuRms3d: number | null;
  enuRmsH: number | null;
  enuRmsV: number | null;
  maxStepJump: number | null;
  atmAcceptPct: number | null;
}

export interface LabBranchSummary {
  id: string;
  name: string;
  isBaseline: boolean;
  parentId?: string | null;
  anchorId?: string | null;
  status: LabRunState;
  phase: string;
  progress: number;
  elapsedSec: number;
  writtenEpochs: number;
  error?: string | null;
  rules: LabPatchRule[];
  patchText: string;
  cliCommand: string;
  createdAt: string;
  updatedAt: string;
  runSeq: number;
  activeProbePath?: string | null;
  epochCount: number;
  windowStartUtc?: string | null;
  windowEndUtc?: string | null;
  windowStartTow?: number | null;
  windowEndTow?: number | null;
  runBackend?: 'worker_warm' | 'worker_cold' | 'cache' | 'cli' | null;
  solveMs?: number | null;
  metrics: LabBranchMetrics;
}

export interface LabCase {
  id: string;
  name: string;
  optPath: string;
  optName: string;
  optText: string;
  mode: LabMode;
  pmode: number;
  supported: boolean;
  unsupportedReason?: string | null;
  referenceXyz?: [number, number, number] | null;
  referenceTruth?: TruthSourceConfig | null;
  hasAtmoProduct: boolean;
  workspaceDir: string;
  createdAt: string;
  updatedAt: string;
  engineBuildId?: string | null;
  anchorsStale?: boolean;
  anchors: LabAnchor[];
  branches: LabBranchSummary[];
  activeBranchId: string;
  compareBranchId: string;
  focusWindow?: LabFocusWindow | null;
}

export interface LabStatusResponse {
  engineSupported: boolean;
  engineVersion: string;
  engineBuildId: string;
  engineReason?: string | null;
  cases: LabCase[];
}

export interface LabTimelineEpoch {
  /** 0-based index in this branch window. */
  idx: number;
  /** 1-based solved epoch counter in this run (or global epoch from anchor). */
  ep: number;
  week: number;
  tow: number;
  utc: string;
  dt: number;
  sol: number;
  fsol: number;
  vq: number;
  age: number | null;
  ctrl: string;
  ctrlHits: string[];
  xyz?: [number, number, number] | null;
  enu?: [number, number, number] | null;
  posSig3d: number | null;
  stepJump: number | null;
  obs: number;
  com: number;
  spp: number;
  slipSat: number;
  slipSig: number;
  ambReset: number;
  filterReset: number;
  mikf: number;
  inSat: number;
  useSat: number;
  ddSat: number;
  nObsP: number;
  nObsL: number;
  nDownP: number;
  nDownL: number;
  nRejP: number;
  nRejL: number;
  hdop: number | null;
  vdop: number | null;
  rmsP: number | null;
  rmsL: number | null;
  nrmsP: number | null;
  nrmsL: number | null;
  arCode: number;
  arMethod: number;
  arFail: number;
  arHold: number;
  arNAmb: number;
  arVAmb: number;
  arFixSat: number;
  arFixAmb: number;
  arRatio: number | null;
  arAdop: number | null;
  arPdop: number | null;
  arPosDif: number | null;
  arPrr: number | null;
  arIonJmp: number | null;
  prodSrc?: string | null;
  prodAge?: (number | null)[] | null;
  prodPhaseDisc?: number | null;
  prodPredEp?: number | null;
  atmNet?: number | null;
  atmAge?: number | null;
  atmIonCand?: number | null;
  atmIonUsed?: number | null;
  atmIonScreened?: number | null;
  atmZwd?: number | null;
  atmSigZwd?: number | null;
  atmDpos?: number | null;
  atmVarR?: number | null;
  qcEnv?: number | null;
  qcDyn?: number | null;
  qcReinit?: number | null;
  qcTdcpSlip?: number | null;
  fltStatS?: number | null;
  fltUnfixS?: number | null;
  arDEnu?: [number, number, number] | null;
  arCandXyz?: [number, number, number] | null;
  arCandEnu?: [number, number, number] | null;
  arAnchorDist?: number | null;
  arAnchorAge?: number | null;
}

/** Compact per-frequency cell arrays for in-place accordion expansion without extra IPC. */
export interface LabSatFreqSeries {
  f: number;
  band: string;
  /** 0=absent, 1=unused, 2=used, 3=downweighted, 4=rejected, 5=excluded */
  state: number[];
  /** bit0=P base, bit1=L base, bit2=AR base */
  isBase: number[];
  snr: (number | null)[];
  cs: number[];
  rst: number[];
  evtP: number[];
  evtL: number[];
  vP: (number | null)[];
  innoP: (number | null)[];
  sig0P: (number | null)[];
  rfP: number[];
  vL: (number | null)[];
  innoL: (number | null)[];
  sig0L: (number | null)[];
  rfL: number[];
  /** 0..6 AMBSTATUS_* */
  arSt: number[];
  arInSub: number[];
  arFrac: (number | null)[];
  /** 1 when excluded from AR via `ar_excl` (kept in float). */
  arEx?: number[];
  /** RTK per-sat/freq NLOS/canopy quality score from `hist` block. */
  histQsc?: (number | null)[];
}

export interface LabSatSummary {
  sat: string;
  sys: string;
  suspectScore: number;
  meanEl: number;
  slipCount: number;
  rejCount: number;
  downCount: number;
  resetCount: number;
  baseCount: number;
  arFixPct: number;
  maxAbsVp: number | null;
  maxAbsVl: number | null;
  /** Compact arrays of length `epochs.length` for fast 60fps canvas rendering. */
  el: (number | null)[];
  az: (number | null)[];
  snr: (number | null)[];
  snrBase: (number | null)[];
  /** 0=absent, 1=unused, 2=used, 3=downweighted, 4=rejected, 5=excluded */
  state: number[];
  /** bit0=P base, bit1=L base, bit2=AR base */
  isBase: number[];
  cs: number[];
  rst: number[];
  evt: number[];
  rfMax: number[];
  vP: (number | null)[];
  innoP: (number | null)[];
  sig0P: (number | null)[];
  vL: (number | null)[];
  innoL: (number | null)[];
  sig0L: (number | null)[];
  /** 0..6 AMBSTATUS_* */
  arSt: number[];
  arInSub: number[];
  arParRank: number[];
  arFrac: (number | null)[];
  /** 0=no_ref, 1=accepted, 2=screened, 3=cached, 4=ctrl_masked, -1=n/a */
  atmSt: number[];
  atmRole: number[];
  atmInno: (number | null)[];
  /** 1 when excluded from AR via `ar_excl`. */
  arEx?: number[];
  /** RTK max per-freq NLOS/canopy quality score from `hist` block. */
  histQsc?: (number | null)[];
  /** Only populated frequencies (0..4) for instant row expand. */
  freqs: LabSatFreqSeries[];
}

export interface LabMacroPoint {
  startIdx: number;
  endIdx: number;
  ep: number;
  week: number;
  tow: number;
  utc: string;
  sol: number;
  metricVal: number | null;
  arRatio: number | null;
  anomaly: boolean;
}

export interface LabBranchOverview {
  branchId: string;
  runSeq: number;
  mode: LabMode;
  hasReference: boolean;
  referenceKind?: 'none' | 'static' | 'kinematic';
  truthMatchedEpochs?: number | null;
  hasAtmoNet: boolean;
  totalEpochs: number;
  windowStartUtc?: string | null;
  windowEndUtc?: string | null;
  points: LabMacroPoint[];
  anomalyIndices: number[];
}

/** Exact GPST-intersection comparison between two branches (never conflates mismatched time spans!). */
export interface LabCommonComparison {
  activeBranchId: string;
  compareBranchId: string;
  activeRunSeq: number;
  compareRunSeq: number;
  activeTotalEpochs: number;
  compareTotalEpochs: number;
  matchedEpochs: number;
  commonStartUtc?: string | null;
  commonEndUtc?: string | null;
  commonStartTow?: number | null;
  commonEndTow?: number | null;
  activeMetrics: LabBranchMetrics;
  compareMetrics: LabBranchMetrics;
}

export interface LabBranchData {
  branchId: string;
  runSeq: number;
  mode: LabMode;
  hasReference: boolean;
  referenceKind?: 'none' | 'static' | 'kinematic';
  truthMatchedEpochs?: number | null;
  referenceXyz?: [number, number, number] | null;
  hasAtmoNet: boolean;
  totalEpochs: number;
  windowStartIdx: number;
  epochs: LabTimelineEpoch[];
  satellites: LabSatSummary[];
  unknownBlocks: string[];
}

export interface LabEpochDetailPair {
  epochIdx: number;
  week: number;
  tow: number;
  active: Record<string, unknown> | null;
  compare: Record<string, unknown> | null;
}

export interface LabBranchBundle {
  overview: LabBranchOverview;
  activeWindow: LabBranchData;
  compareWindow: LabBranchData | null;
  comparison: LabCommonComparison | null;
  epochDetail: LabEpochDetailPair | null;
  resolvedStartIdx: number;
  resolvedPlayheadIdx: number;
}

export interface LabLaunchIntent {
  optDocument?: OptDocument;
  optPath?: string;
  referenceXyz?: [number, number, number] | null;
  referenceTruth?: TruthSourceConfig | null;
  focusUtc?: string;
  focusTow?: number;
  focusWeek?: number;
  windowBeforeSec?: number;
  windowAfterSec?: number;
  label?: string;
}

export interface LabCreateCaseRequest {
  document: OptDocument;
  name?: string;
  referenceXyz?: [number, number, number] | null;
  referenceTruth?: TruthSourceConfig | null;
  focusWindow?: LabFocusWindow | null;
}

export interface LabRunBranchRequest {
  caseId: string;
  branchId: string;
  anchorId?: string | null;
  rules: LabPatchRule[];
  patchText: string;
  endTow?: number | null;
  maxEpochs?: number | null;
}

export interface LabCaptureAnchorRequest {
  caseId: string;
  branchId: string;
  targetWeek: number;
  targetTow: number;
  label?: string;
}

export interface LabSweepCandidate {
  id: string;
  label: string;
  rule: LabPatchRule;
}

export interface LabSweepRequest {
  caseId: string;
  branchId: string;
  anchorId?: string | null;
  baseRules: LabPatchRule[];
  candidates: LabSweepCandidate[];
  evalStartWeek?: number | null;
  evalStartTow?: number | null;
  evalEndTow?: number | null;
}

export interface LabSweepCandidateResult {
  id: string;
  label: string;
  rule: LabPatchRule;
  status: 'ok' | 'error';
  error?: string | null;
  elapsedSec: number;
  matchedEpochs: number;
  baseMetrics: LabBranchMetrics;
  candidateMetrics: LabBranchMetrics;
  deltaFixedRatePct: number;
  deltaRatioMedian: number | null;
  deltaRmsLMm: number | null;
  deltaEnu3dCm: number | null;
}

export interface LabSweepResponse {
  elapsedSec: number;
  items: LabSweepCandidateResult[];
}

export interface LabCaptureUlogRequest {
  caseId: string;
  branchId: string;
  anchorId?: string | null;
  patchText: string;
  startWeek: number;
  startTow: number;
  endTow: number;
  level?: string | null;
  filter?: string | null;
}

export interface LabCaptureUlogResponse {
  filePath: string;
  cliCommand: string;
  totalLines: number;
  bytes: number;
  elapsedSec: number;
  truncated: boolean;
  preview: string;
}
