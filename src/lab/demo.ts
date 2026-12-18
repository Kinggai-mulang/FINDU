/**
 * Built-in authentic surgical demo scenarios (Kinematic RTK + PPP-RTK) with a lightweight
 * counterfactual physics responder. Lets users explore every Surgical Lab interaction in
 * browser preview mode or before upgrading the bundled IPSPOS binary to BetaV0.632+.
 */
import type {
  LabAnchor,
  LabBranchData,
  LabBranchMetrics,
  LabBranchSummary,
  LabCase,
  LabMode,
  LabPatchRule,
  LabSatFreqSeries,
  LabSatSummary,
  LabTimelineEpoch,
} from '../../contracts';
import { ruleMatchesEpoch, ruleTargetsSat } from './patch';

export type DemoScenarioId = 'demo-rtk-multipath' | 'demo-ppprtk-iono';

interface DemoSatSeed {
  sat: string;
  sys: string;
  el: number;
  az: number;
  snrBase: number;
  bands: [string, string];
  isInitialBase?: boolean;
  /** Fault profile injected into baseline so users can diagnose & operate on it! */
  fault?: 'multipath_code' | 'false_slip' | 'bad_base' | 'iono_bias';
}

const RTK_SEEDS: DemoSatSeed[] = [
  { sat: 'G27', sys: 'G', el: 68, az: 42, snrBase: 48, bands: ['L1', 'L2'], isInitialBase: true },
  { sat: 'G14', sys: 'G', el: 56, az: 135, snrBase: 46, bands: ['L1', 'L2'] },
  { sat: 'G04', sys: 'G', el: 44, az: 245, snrBase: 44, bands: ['L1', 'L2'], fault: 'false_slip' },
  { sat: 'G19', sys: 'G', el: 39, az: 312, snrBase: 43, bands: ['L1', 'L2'] },
  { sat: 'G08', sys: 'G', el: 31, az: 88, snrBase: 41, bands: ['L1', 'L2'] },
  { sat: 'C07', sys: 'C', el: 62, az: 175, snrBase: 48, bands: ['B1I', 'B2a'], isInitialBase: true },
  { sat: 'C37', sys: 'C', el: 58, az: 210, snrBase: 47, bands: ['B1I', 'B2a'] },
  { sat: 'C25', sys: 'C', el: 22, az: 295, snrBase: 36, bands: ['B1I', 'B2a'], fault: 'multipath_code' },
  { sat: 'C33', sys: 'C', el: 47, az: 64, snrBase: 45, bands: ['B1I', 'B2a'] },
  { sat: 'C19', sys: 'C', el: 35, az: 120, snrBase: 42, bands: ['B1I', 'B2a'] },
  { sat: 'E29', sys: 'E', el: 64, az: 25, snrBase: 47, bands: ['E1', 'E5a'], isInitialBase: true },
  { sat: 'E11', sys: 'E', el: 51, az: 190, snrBase: 45, bands: ['E1', 'E5a'] },
  { sat: 'E05', sys: 'E', el: 34, az: 330, snrBase: 42, bands: ['E1', 'E5a'] },
];

const PPPRTK_SEEDS: DemoSatSeed[] = [
  { sat: 'G12', sys: 'G', el: 71, az: 50, snrBase: 49, bands: ['L1', 'L2'], isInitialBase: true },
  { sat: 'G05', sys: 'G', el: 54, az: 140, snrBase: 46, bands: ['L1', 'L2'] },
  { sat: 'G21', sys: 'G', el: 42, az: 260, snrBase: 44, bands: ['L1', 'L2'] },
  { sat: 'G29', sys: 'G', el: 33, az: 318, snrBase: 42, bands: ['L1', 'L2'] },
  { sat: 'E08', sys: 'E', el: 66, az: 198, snrBase: 48, bands: ['E1', 'E5a'], isInitialBase: true },
  { sat: 'E11', sys: 'E', el: 26, az: 282, snrBase: 39, bands: ['E1', 'E5a'], fault: 'iono_bias' },
  { sat: 'E24', sys: 'E', el: 48, az: 94, snrBase: 45, bands: ['E1', 'E5a'] },
  { sat: 'E31', sys: 'E', el: 38, az: 18, snrBase: 43, bands: ['E1', 'E5a'] },
  { sat: 'C20', sys: 'C', el: 61, az: 165, snrBase: 47, bands: ['B1C', 'B2a'], isInitialBase: true },
  { sat: 'C28', sys: 'C', el: 45, az: 225, snrBase: 44, bands: ['B1C', 'B2a'] },
];

const BASE_WEEK = 2440;
const BASE_TOW_RTK = 121100;
const BASE_TOW_PPP = 132000;
const N_EPOCHS = 120;

function seededRand(seed: number): number {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

function gpstUtc(week: number, tow: number): string {
  const ms = (week * 604800 + 315964800 - 18 + tow) * 1000;
  return new Date(ms).toISOString();
}

export interface DemoEvaluatedBranch {
  data: LabBranchData;
  metrics: LabBranchMetrics;
  details: Record<string, unknown>[];
}

/** Synthesize a physically coherent demo run responding dynamically to user GNSSCtrl rules. */
export function simulateDemoBranch(
  scenario: DemoScenarioId,
  branchId: string,
  runSeq: number,
  rules: LabPatchRule[],
  anchorEp = 0,
): DemoEvaluatedBranch {
  const isPpp = scenario === 'demo-ppprtk-iono';
  const mode: LabMode = isPpp ? 'PPP-RTK' : 'RTK';
  const seeds = isPpp ? PPPRTK_SEEDS : RTK_SEEDS;
  const startTow0 = isPpp ? BASE_TOW_PPP : BASE_TOW_RTK;
  const startIdx = Math.max(0, Math.min(N_EPOCHS - 10, anchorEp));
  const refXyz: [number, number, number] = isPpp
    ? [4075580.42, 931853.81, 4801568.19]
    : [-2270777.02, 5007681.53, 3221423.56];

  const epochs: LabTimelineEpoch[] = [];
  const details: Record<string, unknown>[] = [];
  const satMaps = new Map<
    string,
    {
      seed: DemoSatSeed;
      el: (number | null)[];
      az: (number | null)[];
      snr: (number | null)[];
      snrBase: (number | null)[];
      state: number[];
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
      arSt: number[];
      arInSub: number[];
      arParRank: number[];
      arFrac: (number | null)[];
      atmSt: number[];
      atmRole: number[];
      atmInno: (number | null)[];
      f0: LabSatFreqSeries;
      f1: LabSatFreqSeries;
    }
  >();

  for (const s of seeds) {
    const mkFreq = (f: number, band: string): LabSatFreqSeries => ({
      f,
      band,
      state: [],
      isBase: [],
      snr: [],
      cs: [],
      rst: [],
      evtP: [],
      evtL: [],
      vP: [],
      innoP: [],
      sig0P: [],
      rfP: [],
      vL: [],
      innoL: [],
      sig0L: [],
      rfL: [],
      arSt: [],
      arInSub: [],
      arFrac: [],
    });
    satMaps.set(s.sat, {
      seed: s,
      el: [],
      az: [],
      snr: [],
      snrBase: [],
      state: [],
      isBase: [],
      cs: [],
      rst: [],
      evt: [],
      rfMax: [],
      vP: [],
      innoP: [],
      sig0P: [],
      vL: [],
      innoL: [],
      sig0L: [],
      arSt: [],
      arInSub: [],
      arParRank: [],
      arFrac: [],
      atmSt: [],
      atmRole: [],
      atmInno: [],
      f0: mkFreq(0, s.bands[0]),
      f1: mkFreq(1, s.bands[1]),
    });
  }

  let fixedEpochs = 0;
  let holdEpochs = 0;
  let flofixEpochs = 0;
  let floatEpochs = 0;
  let totalSlipSig = 0;
  let totalRejP = 0;
  const totalRejL = 0;
  let totalDownP = 0;
  const totalDownL = 0;
  let totalAmbReset = 0;
  const ratios: number[] = [];
  const rmsPs: number[] = [];
  const rmsLs: number[] = [];
  const enu3ds: number[] = [];
  const enuHs: number[] = [];
  const enuVs: number[] = [];
  const failCounts: Record<string, number> = {};
  let maxStepJump = 0;
  let slipCleared = false;
  let ionResetDone = false;
  let prevEnu: [number, number, number] | null = null;

  for (let g = startIdx; g < N_EPOCHS; g++) {
    const idx = g - startIdx;
    const tow = startTow0 + g;
    const epNum = g + 1;
    const utc = gpstUtc(BASE_WEEK, tow);

    const probeEpochStub: LabTimelineEpoch = {
      idx,
      ep: epNum,
      week: BASE_WEEK,
      tow,
      utc,
      dt: 1.0,
      sol: 7,
      fsol: 5,
      vq: 3,
      age: isPpp ? null : 0.0,
      ctrl: '',
      ctrlHits: [],
      xyz: null,
      enu: null,
      posSig3d: null,
      stepJump: null,
      obs: seeds.length,
      com: isPpp ? -1 : seeds.length,
      spp: seeds.length,
      slipSat: 0,
      slipSig: 0,
      ambReset: 0,
      filterReset: 0,
      mikf: 1,
      inSat: seeds.length,
      useSat: seeds.length,
      ddSat: isPpp ? 0 : seeds.length - 3,
      nObsP: seeds.length * 2,
      nObsL: seeds.length * 2,
      nDownP: 0,
      nDownL: 0,
      nRejP: 0,
      nRejL: 0,
      hdop: 0.72,
      vdop: 1.14,
      rmsP: 0.35,
      rmsL: 0.004,
      nrmsP: 0.65,
      nrmsL: 0.32,
      arCode: 2,
      arMethod: isPpp ? 1 : 0,
      arFail: 0,
      arHold: 0,
      arNAmb: (seeds.length - 3) * 2,
      arVAmb: (seeds.length - 3) * 2,
      arFixSat: seeds.length - 3,
      arFixAmb: (seeds.length - 3) * 2,
      arRatio: 6.2,
      arAdop: 0.025,
      arPdop: 1.18,
      arPosDif: 0.011,
      arPrr: 0.0032,
      arIonJmp: isPpp ? 0.008 : null,
      prodSrc: isPpp ? 'SSR' : null,
      prodAge: isPpp ? [4.0, 2.0, 12.0, 6.0] : null,
      prodPhaseDisc: isPpp ? 0 : null,
      prodPredEp: isPpp ? 0 : null,
      atmNet: isPpp ? 12 : null,
      atmAge: isPpp ? 6.0 : null,
      atmIonCand: isPpp ? seeds.length - 3 : null,
      atmIonUsed: isPpp ? seeds.length - 3 : null,
      atmIonScreened: isPpp ? 0 : null,
      atmZwd: isPpp ? 0.142 : null,
      atmSigZwd: isPpp ? 0.012 : null,
      atmDpos: isPpp ? 0.014 : null,
      atmVarR: isPpp ? 0.62 : null,
    };

    const activeRules = rules.filter((r) => r.enabled && ruleMatchesEpoch(r, probeEpochStub));
    const hitSet = new Set<string>();
    const hasRule = (key: string, sat?: string, f?: number) =>
      activeRules.some((r) => r.actionKey === key && (!sat || ruleTargetsSat(r, sat, f)));

    // Fault window 1 (RTK): ep 38..72 -> C25 suffers severe negative multipath on B1I code (-3.2m) dragging AR down!
    // Fault window 2 (RTK): ep 74 -> G04 triggers a false GF cycle slip causing 14s re-convergence!
    // Fault window (PPP-RTK): ep 34..78 -> E11 external regional STEC has +0.38m bias causing AR PosDif/LAMBDA fail & 16cm up error!
    const inMainFault = isPpp ? g >= 34 && g <= 78 : g >= 38 && g <= 72;
    const inSlipFault = !isPpp && g >= 74 && g <= 86;

    const c25MaskedP = hasRule('mask_obs', 'C25', 0);
    const c25DownCode = hasRule('r_code', 'C25', 0);
    const g04Cleared = !isPpp && g >= 74 && hasRule('clear_slip', 'G04', 0);
    if (g04Cleared) slipCleared = true;
    const e11AtmoMasked = isPpp && (hasRule('mask_atmo', 'E11') || hasRule('r_ion', 'E11'));
    const e11ResetIon = isPpp && g >= 34 && hasRule('reset_ion', 'E11');
    if (e11ResetIon) ionResetDone = true;

    for (const r of activeRules) {
      if (r.actionKey === 'r_code' || r.actionKey === 'r_phase') hitSet.add('r_scale');
      else if (r.actionKey === 'r_ion' || r.actionKey === 'r_trop') hitSet.add('r_atmo');
      else hitSet.add(r.actionKey);
    }

    const mainHealed = isPpp ? e11AtmoMasked || ionResetDone : c25MaskedP || c25DownCode;
    const slipHealed = slipCleared;
    const faultActive = (inMainFault && !mainHealed) || (inSlipFault && !slipHealed);

    // Check reference satellite forbid_base switch
    const gBasePrn = hasRule('forbid_base', isPpp ? 'G12' : 'G27') ? (isPpp ? 'G05' : 'G14') : isPpp ? 'G12' : 'G27';
    const cBasePrn = hasRule('forbid_base', isPpp ? 'C20' : 'C07') ? (isPpp ? 'C28' : 'C37') : isPpp ? 'C20' : 'C07';
    const eBasePrn = hasRule('forbid_base', isPpp ? 'E08' : 'E29') ? 'E24' : isPpp ? 'E08' : 'E29';

    const noise1 = (seededRand(g * 17 + 1) - 0.5) * 2;
    const noise2 = (seededRand(g * 31 + 2) - 0.5) * 2;
    const noise3 = (seededRand(g * 47 + 3) - 0.5) * 2;

    let enu: [number, number, number];
    let sol = g >= 12 ? 8 : 7;
    let arFail = 0;
    let arRatio = 5.8 + seededRand(g * 13) * 4.5;
    let rmsP = 0.34 + Math.abs(noise1) * 0.14;
    let rmsL = 0.0034 + Math.abs(noise2) * 0.0014;
    let mikf = 1;
    let nRejP = 0;
    let nDownP = 0;
    let slipSig = 0;
    let ambReset = 0;
    let posSig3d = 0.022 + Math.abs(noise3) * 0.008;

    if (inMainFault && !mainHealed) {
      const ramp = Math.sin(((g - 34) / 42) * Math.PI);
      sol = 5; // FLOAT!
      arFail = isPpp ? 4 : 3; // POSDIF in PPP-RTK, LAMBDA in RTK
      arRatio = 1.22 + seededRand(g * 19) * 0.48;
      rmsP = isPpp ? 0.58 : 1.72 + ramp * 0.65;
      rmsL = 0.014 + ramp * 0.009;
      mikf = isPpp ? 2 : 4;
      nRejP = isPpp ? 0 : 2;
      nDownP = isPpp ? 1 : 3;
      posSig3d = 0.145 + ramp * 0.06;
      enu = isPpp
        ? [0.055 * ramp + noise1 * 0.012, -0.072 * ramp + noise2 * 0.012, 0.165 * ramp + noise3 * 0.02]
        : [-0.14 * ramp + noise1 * 0.015, 0.11 * ramp + noise2 * 0.015, -0.21 * ramp + noise3 * 0.024];
    } else if (inSlipFault && !slipHealed) {
      const decay = Math.exp(-(g - 74) / 5.5);
      sol = g < 82 ? 5 : 6;
      arFail = g < 82 ? 3 : 5;
      arRatio = 1.65 + (1 - decay) * 1.4;
      rmsL = 0.0085 * decay + 0.004;
      if (g === 74) {
        slipSig = 2;
        ambReset = 2;
      }
      posSig3d = 0.085 * decay + 0.028;
      enu = [0.08 * decay + noise1 * 0.008, -0.06 * decay + noise2 * 0.008, 0.11 * decay + noise3 * 0.014];
    } else {
      enu = [noise1 * 0.007, noise2 * 0.008, noise3 * 0.015];
      if (inMainFault && mainHealed) {
        arRatio = 4.9 + seededRand(g * 23) * 3.2;
        sol = g > 44 ? 8 : 7;
      }
    }

    const xyz: [number, number, number] = [refXyz[0] + enu[0], refXyz[1] + enu[1], refXyz[2] + enu[2]];
    const stepJump = prevEnu ? Math.hypot(enu[0] - prevEnu[0], enu[1] - prevEnu[1], enu[2] - prevEnu[2]) : 0.006;
    prevEnu = enu;
    maxStepJump = Math.max(maxStepJump, stepJump);

    if (sol === 8) {
      holdEpochs++;
      fixedEpochs++;
    } else if (sol === 7) fixedEpochs++;
    else if (sol === 6) flofixEpochs++;
    else floatEpochs++;
    ratios.push(arRatio);
    rmsPs.push(rmsP);
    rmsLs.push(rmsL);
    enu3ds.push(Math.hypot(enu[0], enu[1], enu[2]));
    enuHs.push(Math.hypot(enu[0], enu[1]));
    enuVs.push(Math.abs(enu[2]));
    failCounts[String(arFail)] = (failCounts[String(arFail)] ?? 0) + 1;
    totalSlipSig += slipSig;
    totalRejP += nRejP;
    totalDownP += nDownP;
    totalAmbReset += ambReset;

    const satRows: unknown[][] = [];
    const arRows: unknown[][] = [];
    const atmRows: unknown[][] = [];
    const baseP: unknown[][] = [];
    const baseL: unknown[][] = [];
    const baseAR: unknown[][] = [];

    seeds.forEach((s, sIdx) => {
      const acc = satMaps.get(s.sat)!;
      const isBaseSat = s.sat === gBasePrn || s.sat === cBasePrn || s.sat === eBasePrn;
      const maskedAll = hasRule('mask_obs', s.sat);
      const maskedF0P = maskedAll || hasRule('mask_obs', s.sat, 0);
      const downW = hasRule('r_code', s.sat, 0) || hasRule('r_phase', s.sat, 0);
      const isMultipath = s.fault === 'multipath_code' && inMainFault;
      const isSlipNow = s.fault === 'false_slip' && g === 74 && !slipHealed;
      const isIonoBias = s.fault === 'iono_bias' && inMainFault;

      const el = Math.max(10, Math.round(s.el + Math.sin(g / 45 + sIdx) * 3));
      const snr = Math.max(24, Math.round(s.snrBase - (isMultipath ? 7 : 0) + noise1 * 1.5));

      let vP0: number | null = (seededRand(g * 101 + sIdx) - 0.5) * 0.55;
      let innoP0: number | null = vP0 * 1.15;
      let vL0: number | null = (seededRand(g * 131 + sIdx) - 0.5) * 0.006;
      let innoL0: number | null = vL0 * 1.25;
      let rfP0 = 1.0;
      const rfL0 = 1.0;
      let evtP0 = 0;
      const evtL0 = 0;
      let uP0 = isBaseSat ? 2 : 1;
      let uL0 = isBaseSat ? 2 : 1;
      let cs0 = 0;
      let rst0 = 0;

      if (isMultipath) {
        // Persistent negative multipath signature (-2.6m .. -3.8m) — crystal clear on Lens 2!
        const mp = -2.85 - 0.9 * Math.sin((g - 38) * 0.16);
        innoP0 = mp * 1.18;
        vP0 = mp;
        innoL0 = -0.024 - 0.01 * Math.cos((g - 38) * 0.2);
        vL0 = mainHealed ? -0.003 : -0.018;
        if (c25MaskedP) {
          uP0 = 0;
          evtP0 = 0x20; // OBSEVT_DELE
          vP0 = null;
        } else if (c25DownCode) {
          rfP0 = 25.0;
          vP0 = mp * 0.22;
        } else {
          rfP0 = 8.4;
          evtP0 = 0x2000 | 0x800; // NLOS + Resi_v
        }
      } else if (maskedF0P) {
        uP0 = 0;
        uL0 = maskedAll ? 0 : uL0;
        evtP0 = 0x20;
        vP0 = null;
      } else if (downW) {
        rfP0 = 16.0;
      }

      if (isSlipNow) {
        cs0 = 0x02; // CST_GF
        rst0 = 1;
      }
      if (s.fault === 'false_slip' && inSlipFault && !slipHealed) {
        vL0 = -0.014 * Math.exp(-(g - 74) / 4);
        innoL0 = vL0 * 1.8;
      }
      if (isBaseSat) {
        vP0 = null;
        vL0 = null;
        baseP.push([s.sys, 0, s.bands[0], s.sat, snr, isPpp ? null : snr + 1]);
        baseL.push([s.sys, 0, s.bands[0], s.sat, snr, isPpp ? null : snr + 1]);
        baseAR.push([s.sys, 0, s.bands[0], s.sat, snr, isPpp ? null : snr + 1]);
      }

      const st0 = uP0 === 0 && evtP0 >= 0x80 ? 4 : rfP0 > 1.2 || rfL0 > 1.2 ? 3 : uP0 > 0 || uL0 > 0 ? 2 : 1;
      const baseBit = isBaseSat ? 7 : 0;

      // AR row for non-base satellites
      let arSt = 0;
      let arInSub = 0;
      let arRank = -1;
      let arFrac: number | null = null;
      if (!isBaseSat && !maskedAll) {
        const troubled =
          (isMultipath && !mainHealed) ||
          (isIonoBias && !mainHealed) ||
          (s.fault === 'false_slip' && inSlipFault && !slipHealed);
        arSt = faultActive ? (troubled ? 1 : 3) : sol === 8 ? 6 : 5;
        arInSub = faultActive && troubled ? 0 : 1;
        arRank = troubled ? 0 : sIdx + 1;
        const frac = troubled ? (isIonoBias ? 0.34 : -0.31) + noise1 * 0.05 : noise2 * 0.04;
        arFrac = frac;
        const intN = 40 + sIdx * 3;
        arRows.push([
          s.sat,
          0,
          s.bands[0],
          arInSub,
          arRank,
          Number((intN + frac).toFixed(3)),
          troubled ? 0.24 : 0.045,
          arInSub ? intN : null,
          isSlipNow ? 1 : 40 + g,
          arSt >= 5 ? 10 + g : 0,
          arSt,
          arSt >= 5 ? Number((noise3 * 0.0025).toFixed(5)) : null,
        ]);
      }

      // PPP-RTK atmosphere row
      let atmSt = -1;
      let atmRole = 0;
      let atmInno: number | null = null;
      if (isPpp) {
        atmRole = isBaseSat ? 2 : 1;
        const ionEst = 1.45 + sIdx * 0.18;
        const refVal = ionEst + (isIonoBias ? 0.38 : noise1 * 0.018);
        atmInno = isBaseSat ? null : Number((refVal - ionEst).toFixed(4));
        if (isIonoBias && hasRule('mask_atmo', s.sat)) {
          atmSt = 4; // ctrl_masked
        } else if (isIonoBias && !hasRule('r_ion', s.sat) && !ionResetDone && g % 5 === 0) {
          atmSt = 2; // 3-sigma screened intermittently
        } else {
          atmSt = 1; // accepted
        }
        atmRows.push([
          s.sat,
          s.sys,
          atmRole,
          atmSt,
          Number(ionEst.toFixed(4)),
          0.032,
          Number(refVal.toFixed(4)),
          atmInno,
          atmSt === 1 && !isBaseSat ? Number(((atmInno ?? 0) * 0.25).toFixed(4)) : null,
          isIonoBias && hasRule('r_ion', s.sat) ? 0.5 : 0.08,
        ]);
      }

      // Push compact satellite matrix values
      const azVal = Math.round((s.az + g * 0.04) % 360);
      acc.el.push(el);
      acc.az.push(azVal);
      acc.snr.push(snr);
      acc.snrBase.push(isPpp ? null : snr + 1);
      acc.state.push(st0);
      acc.isBase.push(baseBit);
      acc.cs.push(cs0);
      acc.rst.push(rst0);
      acc.evt.push(evtP0 | evtL0);
      acc.rfMax.push(Math.max(rfP0, rfL0));
      acc.vP.push(vP0 !== null ? Number(vP0.toFixed(3)) : null);
      acc.innoP.push(innoP0 !== null ? Number(innoP0.toFixed(3)) : null);
      acc.sig0P.push(0.42);
      acc.vL.push(vL0 !== null ? Number(vL0.toFixed(5)) : null);
      acc.innoL.push(innoL0 !== null ? Number(innoL0.toFixed(5)) : null);
      acc.sig0L.push(0.0045);
      acc.arSt.push(arSt);
      acc.arInSub.push(arInSub);
      acc.arParRank.push(arRank);
      acc.arFrac.push(arFrac !== null ? Number(arFrac.toFixed(3)) : null);
      acc.atmSt.push(atmSt);
      acc.atmRole.push(atmRole);
      acc.atmInno.push(atmInno);

      // Populate f0 & f1 accordion frequencies
      acc.f0.state.push(st0);
      acc.f0.isBase.push(baseBit);
      acc.f0.snr.push(snr);
      acc.f0.cs.push(cs0);
      acc.f0.rst.push(rst0);
      acc.f0.evtP.push(evtP0);
      acc.f0.evtL.push(evtL0);
      acc.f0.vP.push(vP0 !== null ? Number(vP0.toFixed(3)) : null);
      acc.f0.innoP.push(innoP0 !== null ? Number(innoP0.toFixed(3)) : null);
      acc.f0.sig0P.push(0.42);
      acc.f0.rfP.push(rfP0);
      acc.f0.vL.push(vL0 !== null ? Number(vL0.toFixed(5)) : null);
      acc.f0.innoL.push(innoL0 !== null ? Number(innoL0.toFixed(5)) : null);
      acc.f0.sig0L.push(0.0045);
      acc.f0.rfL.push(rfL0);
      acc.f0.arSt.push(arSt);
      acc.f0.arInSub.push(arInSub);
      acc.f0.arFrac.push(arFrac !== null ? Number(arFrac.toFixed(3)) : null);

      const vP1 = isBaseSat ? null : Number(((seededRand(g * 71 + sIdx) - 0.5) * 0.4).toFixed(3));
      const vL1 = isBaseSat ? null : Number(((seededRand(g * 89 + sIdx) - 0.5) * 0.005).toFixed(5));
      acc.f1.state.push(maskedAll ? 1 : 2);
      acc.f1.isBase.push(baseBit);
      acc.f1.snr.push(snr - 2);
      acc.f1.cs.push(0);
      acc.f1.rst.push(0);
      acc.f1.evtP.push(maskedAll ? 0x20 : 0);
      acc.f1.evtL.push(maskedAll ? 0x20 : 0);
      acc.f1.vP.push(vP1);
      acc.f1.innoP.push(vP1 !== null ? Number((vP1 * 1.1).toFixed(3)) : null);
      acc.f1.sig0P.push(0.45);
      acc.f1.rfP.push(1.0);
      acc.f1.vL.push(vL1);
      acc.f1.innoL.push(vL1 !== null ? Number((vL1 * 1.15).toFixed(5)) : null);
      acc.f1.sig0L.push(0.0048);
      acc.f1.rfL.push(1.0);
      acc.f1.arSt.push(arSt);
      acc.f1.arInSub.push(arInSub);
      acc.f1.arFrac.push(arFrac !== null ? Number((arFrac * 0.7).toFixed(3)) : null);

      // Build full 8-block probe sat row (f0)
      if (isPpp) {
        satRows.push([
          s.sat,
          el,
          s.az,
          1,
          1,
          0,
          0,
          s.bands[0],
          snr,
          3,
          isSlipNow ? 0 : 40 + g,
          0,
          cs0,
          uP0,
          evtP0,
          innoP0 !== null ? Number(innoP0.toFixed(3)) : null,
          vP0 !== null ? Number(vP0.toFixed(3)) : null,
          0.42,
          rfP0,
          uL0,
          evtL0,
          innoL0 !== null ? Number(innoL0.toFixed(5)) : null,
          vL0 !== null ? Number(vL0.toFixed(5)) : null,
          0.0045,
          rfL0,
          rst0,
        ]);
      } else {
        satRows.push([
          s.sat,
          el,
          s.az,
          1,
          0,
          0,
          s.bands[0],
          snr,
          snr + 1,
          isSlipNow ? 0 : 40 + g,
          0,
          cs0,
          uP0,
          evtP0,
          innoP0 !== null ? Number(innoP0.toFixed(3)) : null,
          vP0 !== null ? Number(vP0.toFixed(3)) : null,
          0.42,
          rfP0,
          uL0,
          evtL0,
          innoL0 !== null ? Number(innoL0.toFixed(5)) : null,
          vL0 !== null ? Number(vL0.toFixed(5)) : null,
          0.0045,
          rfL0,
          rst0,
        ]);
      }
    });

    const ctrlHits = [...hitSet];
    const epItem: LabTimelineEpoch = {
      ...probeEpochStub,
      sol,
      ctrl: ctrlHits.join(','),
      ctrlHits,
      xyz,
      enu,
      posSig3d: Number(posSig3d.toFixed(4)),
      stepJump: Number(stepJump.toFixed(4)),
      slipSat: slipSig > 0 ? 1 : 0,
      slipSig,
      ambReset,
      mikf,
      nDownP,
      nRejP,
      rmsP: Number(rmsP.toFixed(3)),
      rmsL: Number(rmsL.toFixed(5)),
      nrmsP: Number((rmsP / 0.45).toFixed(2)),
      nrmsL: Number((rmsL / 0.005).toFixed(2)),
      arFail,
      arHold: sol === 8 ? 1 : 0,
      arFixSat: sol >= 7 ? seeds.length - 3 : 0,
      arFixAmb: sol >= 7 ? (seeds.length - 3) * 2 : 0,
      arRatio: Number(arRatio.toFixed(2)),
      arAdop: Number((faultActive ? 0.095 : 0.024).toFixed(4)),
      arPosDif: Number((faultActive ? 0.142 : 0.011).toFixed(3)),
      arPrr: Number((faultActive ? 0.012 : 0.0031).toFixed(5)),
      atmIonUsed: isPpp ? seeds.length - 3 - (e11AtmoMasked ? 1 : 0) : null,
      atmIonScreened: isPpp ? (inMainFault && !e11AtmoMasked ? 1 : 0) : null,
      atmDpos: isPpp ? (inMainFault && !e11AtmoMasked ? 0.152 : 0.012) : null,
    };
    epochs.push(epItem);

    details.push({
      ep: {
        w: BASE_WEEK,
        tow,
        dt: 1.0,
        sol,
        vq: 3,
        age: isPpp ? null : 0.0,
        ctrl: epItem.ctrl,
        xyz,
        vel: [0.001, -0.002, 0.0],
        base_xyz: isPpp ? null : [-2267567.37, 5009292.18, 3221230.56],
      },
      qc: {
        obs: seeds.length,
        com: isPpp ? -1 : seeds.length,
        spp: seeds.length,
        pre: [0, 0],
        slip: [epItem.slipSat, slipSig],
        amb_r: ambReset,
        flt_r: 0,
        dop: [seeds.length, seeds.length],
        tdcp: [seeds.length, seeds.length * 2, 0],
        env: 1,
        dyn: isPpp ? 0 : 1,
        reinit: 0,
      },
      flt: {
        fsol: 5,
        sig: [posSig3d * 0.5, posSig3d * 0.55, posSig3d * 0.65],
        mikf,
        sat: [seeds.length, seeds.length, isPpp ? 0 : seeds.length - 3],
        n: [seeds.length * 2 - nRejP, seeds.length * 2],
        dn: [nDownP, 0],
        rj: [nRejP, 0],
        dop: [0.72, 1.14],
        rms: [epItem.rmsP, epItem.rmsL],
        nrms: [epItem.nrmsP, epItem.nrmsL],
      },
      prod: isPpp
        ? {
            src: 'SSR',
            ref_sys: 'G',
            age: [4.0, 2.0, 12.0, 6.0],
            cnt: [seeds.length, seeds.length, seeds.length, 0, 0],
            ifb: [0, 0],
          }
        : null,
      base: { cols: ['sys', 'f', 'band', 'sat', 'sr', 'sb'], p: baseP, l: baseL, ar: baseAR },
      sats: {
        cols: isPpp
          ? [
              'sat',
              'el',
              'az',
              'oc',
              'atmo',
              'ex',
              'f',
              'band',
              'sr',
              'osb',
              'trk',
              'lli',
              'cs',
              'uP',
              'evtP',
              'innoP',
              'vP',
              'sig0P',
              'rfP',
              'uL',
              'evtL',
              'innoL',
              'vL',
              'sig0L',
              'rfL',
              'rst',
            ]
          : [
              'sat',
              'el',
              'az',
              'com',
              'ex',
              'f',
              'band',
              'sr',
              'sb',
              'trk',
              'lli',
              'cs',
              'uP',
              'evtP',
              'innoP',
              'vP',
              'sig0P',
              'rfP',
              'uL',
              'evtL',
              'innoL',
              'vL',
              'sig0L',
              'rfL',
              'rst',
            ],
        rows: satRows,
      },
      atm: isPpp
        ? {
            sum: {
              net: 12,
              age: 6.0,
              ion: [seeds.length - 3, epItem.atmIonUsed, epItem.atmIonScreened],
              zhd: 2.312,
              zwd: 0.142,
              sig_zwd: 0.012,
              trp: [1, 0.008, 0.002, 0.025],
              dpos: epItem.atmDpos,
              var_r: 0.62,
            },
            cols: ['sat', 'sys', 'role', 'st', 'ion', 'sig', 'ref', 'inno', 'v', 'sig0'],
            rows: atmRows,
          }
        : null,
      ar: {
        sum: {
          ac: sol >= 7 ? 2 : 0,
          method: isPpp ? 1 : 0,
          fail: arFail,
          hold: sol === 8 ? 1 : 0,
          namb: arRows.length,
          vamb: arRows.length,
          fix: [epItem.arFixSat, epItem.arFixAmb],
          pdop: 1.18,
          adop: epItem.arAdop,
          rt: epItem.arRatio,
          sr: sol >= 7 ? 0.998 : 0.72,
          adr: 0.0,
          adm: 0.0,
          pd: epItem.arPosDif,
          crr: 0.0,
          prr: epItem.arPrr,
          pcr: 0.0,
          ion_jmp: isPpp ? (faultActive ? 0.082 : 0.009) : 0.0,
        },
        cols: ['sat', 'f', 'band', 'sub', 'rk', 'flo', 'std', 'int', 'lock', 'nfix', 'st', 'resi'],
        rows: arRows,
      },
    });
  }

  const satellites: LabSatSummary[] = [...satMaps.values()].map((acc) => {
    const slipCount = acc.cs.filter((c) => c > 0).length;
    const rejCount = acc.state.filter((s) => s === 4).length;
    const downCount = acc.state.filter((s) => s === 3).length;
    const resetCount = acc.rst.filter((r) => r > 0).length;
    const baseCount = acc.isBase.filter((b) => b > 0).length;
    const arActive = acc.arSt.filter((s) => s > 0).length;
    const arFixed = acc.arSt.filter((s) => s >= 5).length;
    const maxAbsVp = acc.vP.reduce<number | null>((m, v) => (v === null ? m : Math.max(m ?? 0, Math.abs(v))), null);
    const maxAbsVl = acc.vL.reduce<number | null>((m, v) => (v === null ? m : Math.max(m ?? 0, Math.abs(v))), null);
    const atmScr = acc.atmSt.filter((s) => s === 2).length;
    const score =
      rejCount * 12 +
      downCount * 4.5 +
      slipCount * 8 +
      resetCount * 9 +
      atmScr * 10 +
      (maxAbsVp && maxAbsVp > 1.2 ? maxAbsVp * 8 : 0) +
      (maxAbsVl && maxAbsVl > 0.015 ? maxAbsVl * 400 : 0);
    return {
      sat: acc.seed.sat,
      sys: acc.seed.sys,
      suspectScore: Number(score.toFixed(1)),
      meanEl: acc.seed.el,
      slipCount,
      rejCount,
      downCount,
      resetCount,
      baseCount,
      arFixPct: arActive > 0 ? Number(((arFixed / arActive) * 100).toFixed(1)) : 0,
      maxAbsVp,
      maxAbsVl,
      el: acc.el,
      az: acc.az,
      snr: acc.snr,
      snrBase: acc.snrBase,
      state: acc.state,
      isBase: acc.isBase,
      cs: acc.cs,
      rst: acc.rst,
      evt: acc.evt,
      rfMax: acc.rfMax,
      vP: acc.vP,
      innoP: acc.innoP,
      sig0P: acc.sig0P,
      vL: acc.vL,
      innoL: acc.innoL,
      sig0L: acc.sig0L,
      arSt: acc.arSt,
      arInSub: acc.arInSub,
      arParRank: acc.arParRank,
      arFrac: acc.arFrac,
      atmSt: acc.atmSt,
      atmRole: acc.atmRole,
      atmInno: acc.atmInno,
      freqs: [acc.f0, acc.f1],
    };
  });

  const sortedRatios = [...ratios].sort((a, b) => a - b);
  const n = epochs.length || 1;
  const rmsFn = (arr: number[]) => Math.sqrt(arr.reduce((s, v) => s + v * v, 0) / Math.max(1, arr.length));

  const metrics: LabBranchMetrics = {
    epochs: epochs.length,
    fixedEpochs,
    holdEpochs,
    flofixEpochs,
    floatEpochs,
    sppEpochs: 0,
    fixedRatePct: (fixedEpochs / n) * 100,
    holdRatePct: (holdEpochs / n) * 100,
    medianRatio: sortedRatios[Math.floor(sortedRatios.length / 2)] ?? null,
    meanRatio: ratios.reduce((a, b) => a + b, 0) / n,
    failCounts,
    rmsP: rmsFn(rmsPs),
    rmsL: rmsFn(rmsLs),
    nrmsP: rmsFn(rmsPs) / 0.45,
    nrmsL: rmsFn(rmsLs) / 0.005,
    totalSlipSig,
    totalRejP,
    totalRejL,
    totalDownP,
    totalDownL,
    totalAmbReset,
    posSigMedian: 0.032,
    enuRms3d: rmsFn(enu3ds),
    enuRmsH: rmsFn(enuHs),
    enuRmsV: rmsFn(enuVs),
    maxStepJump,
    atmAcceptPct: isPpp ? 91.5 : null,
  };

  return {
    data: {
      branchId,
      runSeq,
      mode,
      hasReference: true,
      referenceXyz: refXyz,
      hasAtmoNet: isPpp,
      totalEpochs: epochs.length,
      windowStartIdx: 0,
      epochs,
      satellites,
      unknownBlocks: [],
    },
    metrics,
    details,
  };
}

export function createDemoCase(scenario: DemoScenarioId): {
  labCase: LabCase;
  branchDataMap: Record<string, DemoEvaluatedBranch>;
} {
  const isPpp = scenario === 'demo-ppprtk-iono';
  const startTow = isPpp ? BASE_TOW_PPP : BASE_TOW_RTK;
  const now = new Date().toISOString();
  const baseEval = simulateDemoBranch(scenario, 'baseline', 1, [], 0);

  const anchors: LabAnchor[] = [20, 30, 60].map((ep, i) => ({
    id: `${scenario}-snap-${ep}`,
    idx: i + 1,
    mode: isPpp ? 'ppprtk' : 'rtk',
    ep,
    week: BASE_WEEK,
    tow: startTow + ep - 1,
    utc: gpstUtc(BASE_WEEK, startTow + ep - 1),
    file: `${isPpp ? 'ppprtk' : 'rtk'}_w${BASE_WEEK}_${startTow + ep - 1}_e${String(ep).padStart(5, '0')}.snap`,
    bytes: isPpp ? 312_480 : 252_544,
    parentBranchId: 'baseline',
    label: ep === 30 ? '故障前 8s 锚点' : undefined,
  }));

  const suggestedRules: LabPatchRule[] = isPpp
    ? [
        {
          id: 'demo-cut-1',
          enabled: true,
          windowKind: 'tow',
          week: BASE_WEEK,
          startTow: startTow + 34,
          endTow: startTow + 78,
          actionKey: 'mask_atmo',
          value: 'E11',
          note: '屏蔽 E11 偏置 STEC 区域约束',
        },
      ]
    : [
        {
          id: 'demo-cut-1',
          enabled: true,
          windowKind: 'tow',
          week: BASE_WEEK,
          startTow: startTow + 38,
          endTow: startTow + 72,
          actionKey: 'mask_obs',
          value: 'C25:0P',
          note: '切除 C25 B1I 多路径伪距',
        },
        {
          id: 'demo-cut-2',
          enabled: true,
          windowKind: 'tow',
          week: BASE_WEEK,
          startTow: startTow + 74,
          endTow: startTow + 74,
          actionKey: 'clear_slip',
          value: 'G04:0',
          note: '清除 G04 误报周跳保弧',
        },
      ];

  const tryEval = simulateDemoBranch(scenario, 'try-demo', 1, suggestedRules, 29);

  const baselineBranch: LabBranchSummary = {
    id: 'baseline',
    name: '基线 Baseline',
    isBaseline: true,
    parentId: null,
    anchorId: null,
    status: 'ready',
    phase: 'completed',
    progress: 100,
    elapsedSec: 0.42,
    writtenEpochs: baseEval.data.epochs.length,
    error: null,
    rules: [],
    patchText: '',
    cliCommand: `IPSPOS.exe demo.opt --snap-dir anchors --snap-epochs 20,30,60 --probe baseline.jsonl --max-epochs 120`,
    createdAt: now,
    updatedAt: now,
    runSeq: 1,
    epochCount: baseEval.data.epochs.length,
    windowStartUtc: baseEval.data.epochs[0]?.utc,
    windowEndUtc: baseEval.data.epochs[baseEval.data.epochs.length - 1]?.utc,
    windowStartTow: baseEval.data.epochs[0]?.tow,
    windowEndTow: baseEval.data.epochs[baseEval.data.epochs.length - 1]?.tow,
    metrics: baseEval.metrics,
  };

  const tryBranch: LabBranchSummary = {
    id: 'try-demo',
    name: isPpp ? '尝试 #1 · 屏蔽E11大气' : '尝试 #1 · 切C25多路径+G04保弧',
    isBaseline: false,
    parentId: 'baseline',
    anchorId: anchors[1].id,
    status: 'ready',
    phase: 'completed',
    progress: 100,
    elapsedSec: 0.14,
    writtenEpochs: tryEval.data.epochs.length,
    error: null,
    rules: suggestedRules,
    patchText: isPpp
      ? `${BASE_WEEK}:${startTow + 34}..${startTow + 78} mask_atmo=E11 # 屏蔽 E11 偏置 STEC 区域约束\n`
      : `${BASE_WEEK}:${startTow + 38}..${startTow + 72} mask_obs=C25:0P # 切除 C25 B1I 多路径伪距\n${BASE_WEEK}:${startTow + 74} clear_slip=G04:0 # 清除 G04 误报周跳保弧\n`,
    cliCommand: `IPSPOS.exe demo.opt --load-snap anchors/${anchors[1].file} --patch patch.txt --probe probe.jsonl --case try_demo`,
    createdAt: now,
    updatedAt: now,
    runSeq: 1,
    epochCount: tryEval.data.epochs.length,
    windowStartUtc: tryEval.data.epochs[0]?.utc,
    windowEndUtc: tryEval.data.epochs[tryEval.data.epochs.length - 1]?.utc,
    windowStartTow: tryEval.data.epochs[0]?.tow,
    windowEndTow: tryEval.data.epochs[tryEval.data.epochs.length - 1]?.tow,
    metrics: tryEval.metrics,
  };

  const labCase: LabCase = {
    id: scenario,
    name: isPpp ? '演示 · PPP-RTK 区域电离层约束实验' : '演示 · 动态 RTK 多路径与周跳排查实验',
    optPath: `demo://${scenario}.opt`,
    optName: `${scenario}.opt`,
    optText: isPpp
      ? 'GNSS_PMode = 3;\nGNSS_bUsePPPRTKIono = ON;\nGNSS_ARMode = 2;\n'
      : 'GNSS_PMode = 6;\nGNSS_Dynamics = VEHICLE;\nGNSS_ARMode = 2;\n',
    mode: isPpp ? 'PPP-RTK' : 'RTK',
    pmode: isPpp ? 3 : 6,
    supported: true,
    unsupportedReason: null,
    referenceXyz: baseEval.data.referenceXyz,
    hasAtmoProduct: isPpp,
    workspaceDir: `demo://${scenario}`,
    createdAt: now,
    updatedAt: now,
    anchors,
    branches: [baselineBranch, tryBranch],
    activeBranchId: 'try-demo',
    compareBranchId: 'baseline',
    focusWindow: null,
  };

  return {
    labCase,
    branchDataMap: {
      baseline: baseEval,
      'try-demo': tryEval,
    },
  };
}
