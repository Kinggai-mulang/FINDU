import { describe, expect, it } from 'vitest';
import {
  AR_FAIL_LABELS,
  IGNORED_PROBE_BLOCKS,
  P_FADE_PRESETS,
  actionByKey,
  availableActions,
  decodeCycleSlips,
  decodeObsEvents,
  stepScalePreset,
} from '../src/lab/registry';
import {
  buildTowRule,
  computeLocalScopedEndTow,
  estimateEpochDtSec,
  extractRuleScale,
  parsePatchText,
  parseRuleTargetTokens,
  replaceRuleScale,
  ruleShortCaption,
  ruleTargetsSat,
  serializePatchRules,
} from '../src/lab/patch';
import { getWorkbenchSlots } from '../src/components/lab/SatelliteWorkbench';
import { cycleSecondarySortMode, extractDragTargets, type RowDescriptor } from '../src/components/lab/SatelliteMatrix';
import { buildAnchorSegments } from '../src/components/lab/MacroMinimap';
import {
  buildCausalHeadline,
  buildMedicalReportHtml,
  buildMedicalReportMarkdown,
  classifyObsDiff,
  computeCommonComparison,
  detectEpochTopCulprit,
  detectRefSwitches,
  findNextAnomalyEpoch,
  orderBranchesAsTree,
  readBaseArDiff,
  readBaseRows,
  readUnifiedBaseRows,
  selectSafeAnchor,
  sortAndNumberAnchors,
} from '../src/lab/causal';
import { computeSmartYMax } from '../src/components/lab/SurgicalTimeline';
import { extractSkyFreqRows } from '../src/components/lab/SatelliteSkyplot';
import { diagnoseSatellitePattern } from '../src/components/lab/SatelliteMicroProfile';
import { computeNiceEnRadius, ecefToLocalEnu } from '../src/components/lab/TrajectoryEnuPanel';
import type { LabAnchor, LabBranchSummary } from '../contracts';
import { createDemoCase, simulateDemoBranch } from '../src/lab/demo';

describe('Surgical Lab ActionRegistry & mode adaptation', () => {
  it('hides PPP and regional atmosphere actions in RTK mode and exposes them progressively in PPP/PPP-RTK', () => {
    const rtkKeys = availableActions('RTK', false).map((a) => a.key);
    expect(rtkKeys).toContain('mask_obs');
    expect(rtkKeys).toContain('forbid_base');
    expect(rtkKeys).not.toContain('reset_ion');
    expect(rtkKeys).not.toContain('mask_atmo');

    const pppKeys = availableActions('PPP', false).map((a) => a.key);
    expect(pppKeys).toContain('reset_ion');
    expect(pppKeys).toContain('reset_zwd');
    expect(pppKeys).not.toContain('mask_atmo');

    const pppRtkKeys = availableActions('PPP-RTK', true).map((a) => a.key);
    expect(pppRtkKeys).toContain('mask_atmo');
    expect(pppRtkKeys).toContain('r_ion');
    expect(pppRtkKeys).toContain('r_trop');
  });

  it('gracefully supports unknown future engine keys without crashing', () => {
    const future = actionByKey('force_fix_wl');
    expect(future.key).toBe('force_fix_wl');
    expect(future.receiptNames).toContain('force_fix_wl');
  });

  it('decodes OBSEVT and CS bitmasks and steps log scale presets cleanly', () => {
    expect(decodeObsEvents(0x2000 | 0x800).map((e) => e.short)).toEqual(['验后v', 'NLOS']);
    expect(decodeCycleSlips(0x02 | 0x40).map((c) => c.short)).toEqual(['GF', 'TDCP']);
    expect(stepScalePreset(10, 1)).toBe(25);
    expect(stepScalePreset(10, -1)).toBe(4);
  });
});

describe('Surgical Lab bidirectional --patch parser & serializer', () => {
  it('round-trips enabled and muted rules verbatim including TOW, epoch and wildcard windows', () => {
    const r1 = buildTowRule({ actionKey: 'mask_obs', value: 'C25:0P', week: 2440, startTow: 121138, endTow: 121172 });
    const r2 = {
      ...buildTowRule({ actionKey: 'clear_slip', value: 'G04:0', week: 2440, startTow: 121174 }),
      enabled: false,
    };
    const text = serializePatchRules([r1, r2]);
    expect(text).toContain('2440:121138..121172 mask_obs=C25:0P');
    expect(text).toContain('# [muted] 2440:121174 clear_slip=G04:0');

    const parsed = parsePatchText(text);
    expect(parsed.errors).toHaveLength(0);
    expect(parsed.rules).toHaveLength(2);
    expect(parsed.rules[0].enabled).toBe(true);
    expect(parsed.rules[0].actionKey).toBe('mask_obs');
    expect(parsed.rules[1].enabled).toBe(false);
    expect(parsed.rules[1].actionKey).toBe('clear_slip');
  });

  it('updates scale multipliers and checks satellite/frequency targeting accurately', () => {
    const r = buildTowRule({ actionKey: 'r_code', value: 'C25:0:25', startTow: 100, endTow: 120 });
    expect(extractRuleScale(r)).toBe(25);
    const updated = replaceRuleScale(r, 100);
    expect(updated.value).toBe('C25:0:100');
    expect(ruleTargetsSat(updated, 'C25', 0)).toBe(true);
    expect(ruleTargetsSat(updated, 'C25', 1)).toBe(false);
    expect(ruleTargetsSat(updated, 'G04', 0)).toBe(false);
  });

  it('collapses multi-satellite batch rules into a single concise caption and supports open-ended q_scale', () => {
    const single = buildTowRule({ actionKey: 'r_code', value: 'E12:25', week: 2440, startTow: 201900, endTow: 201920 });
    expect(ruleShortCaption(single)).toBe('码权×25 E12');

    const batch4 = buildTowRule({
      actionKey: 'r_code',
      value: 'E12:25,G24:25,E19:25,C38:25',
      week: 2440,
      startTow: 201900,
      endTow: 201920,
    });
    expect(parseRuleTargetTokens(batch4).map((t) => t.stem)).toEqual(['E12', 'G24', 'E19', 'C38']);
    expect(ruleShortCaption(batch4)).toBe('码权×25 E12,G24…(共4星)');

    const mask3 = buildTowRule({
      actionKey: 'mask_obs',
      value: 'E12,G24,E19',
      week: 2440,
      startTow: 201900,
      endTow: 201920,
    });
    expect(ruleShortCaption(mask3)).toBe('屏蔽 E12,G24…(共3星)');

    const qOnward = buildTowRule({
      actionKey: 'q_scale',
      value: 'pos:10',
      week: 2440,
      startTow: 201900,
      openEnded: true,
    });
    const text = serializePatchRules([qOnward]);
    expect(text.trim()).toBe('2440:201900..end q_scale=pos:10');
    const reparsed = parsePatchText(text);
    expect(reparsed.errors).toHaveLength(0);
    expect(reparsed.rules[0].endTow).toBeUndefined();
    expect(reparsed.rules[0].actionKey).toBe('q_scale');
    expect(reparsed.rules[0].value).toBe('pos:10');
  });

  it('enforces IPSPOS BetaV635 actions, p_fade presets [4,25,100], unified base, and rejects removed tokens', () => {
    const rtkKeys = availableActions('RTK', false).map((a) => a.key);
    expect(rtkKeys).not.toContain('r_phase');
    expect(rtkKeys).toContain('ar_excl');
    expect(rtkKeys).toContain('ar_veto');
    expect(rtkKeys).toContain('p_fade');
    expect([...P_FADE_PRESETS]).toEqual([4, 25, 100]);
    expect(actionByKey('p_fade').scalePresets).toEqual([4, 25, 100]);
    expect(actionByKey('r_code').receiptNames).toEqual(['r_code', 'r_scale']);
    expect(actionByKey('q_scale').qGroups?.map((g) => g.key)).toEqual(['pos', 'zwd', 'ion']);
    expect(actionByKey('forbid_base').targetKind).toBe('sat_freq');
    expect(AR_FAIL_LABELS[6]).toContain('VETO');
    expect(IGNORED_PROBE_BLOCKS.has('lin')).toBe(true);
    expect(IGNORED_PROBE_BLOCKS.has('dd')).toBe(true);

    // Captions for new BetaV635 actions
    expect(
      ruleShortCaption(buildTowRule({ actionKey: 'ar_excl', value: 'C25:0', week: 2440, startTow: 100, endTow: 120 })),
    ).toBe('踢AR C25:0');
    expect(
      ruleShortCaption(buildTowRule({ actionKey: 'ar_veto', value: '1', week: 2440, startTow: 100, endTow: 120 })),
    ).toBe('否决AR');
    expect(ruleShortCaption(buildTowRule({ actionKey: 'p_fade', value: '25', week: 2440, startTow: 100 }))).toBe(
      'P退化 ×25',
    );

    // Validation catches removed r_phase, q_scale=amb, and reset_amb=ALL
    const bad = parsePatchText(
      '2440:100..120 r_phase=G01:10\n2440:100..120 q_scale=amb:4\n2440:100 reset_amb=ALL\n2440:100 clear_slip=G\n',
    );
    expect(bad.rules).toHaveLength(0);
    expect(bad.errors).toHaveLength(4);

    // Accepts valid BetaV635 script
    const good = parsePatchText(
      '2440:100..120 ar_excl=C25:0\n2440:100..120 ar_veto=1\n2440:100 p_fade=25\n2440:100..120 forbid_base=G27:0\n',
    );
    expect(good.errors).toHaveLength(0);
    expect(good.rules).toHaveLength(4);

    // Unified BetaV635 base.rows + sparse base.ar_diff parsing & ref-switch detection
    const baseA = {
      cols: ['sys', 'f', 'band', 'sat', 'sr', 'sb'],
      rows: [
        ['G', 0, 'L1', 'G27', 49, 49],
        ['C', 0, 'B1I', 'C33', 46, 48],
      ],
      ar_diff: [['G', 0, 'G12']],
    };
    const baseB = {
      cols: ['sys', 'f', 'band', 'sat', 'sr', 'sb'],
      rows: [
        ['G', 0, 'L1', 'G12', 47, 48],
        ['C', 0, 'B1I', 'C33', 46, 48],
      ],
    };
    expect(readUnifiedBaseRows(baseA)).toHaveLength(2);
    expect(readBaseArDiff(baseA)).toEqual([{ sys: 'G', f: 0, sat: 'G12' }]);
    expect(readBaseRows(baseA, 'ar').find((r) => r.sys === 'G')?.sat).toBe('G12');
    expect(detectRefSwitches({ base: baseB }, { base: baseA })).toEqual(['L1 G27→G12']);
  });
});

describe('Surgical Lab workbench continuous shortcut slots, freq selection & anchor slicing', () => {
  it('assigns contiguous 1..N numeric keys without gaps after merging AR and AR gate', () => {
    const rtk = getWorkbenchSlots('RTK', false);
    expect(rtk.allSlots.map((s) => `${s.key}:${s.label}`)).toEqual(['1:总览', '2:残差', '3:AR', '4:历元观测']);

    const ppp = getWorkbenchSlots('PPP', false);
    expect(ppp.allSlots.map((s) => `${s.key}:${s.label}`)).toEqual([
      '1:总览',
      '2:残差',
      '3:AR',
      '4:历元观测',
      '5:产品大气',
    ]);

    const pppRtk = getWorkbenchSlots('PPP-RTK', true);
    expect(pppRtk.allSlots.map((s) => `${s.key}:${s.label}`)).toEqual([
      '1:总览',
      '2:残差',
      '3:AR',
      '4:大气',
      '5:历元观测',
      '6:产品大气',
    ]);
  });

  it('extracts exact multi-frequency sub-row targets and cycles secondary sort modes', () => {
    const mkRow = (sat: string, f?: number, band?: string): RowDescriptor =>
      ({
        key: f !== undefined ? `${sat}:${f}` : sat,
        sat: { sat } as RowDescriptor['sat'],
        freq: f !== undefined ? ({ f, band: band ?? `f${f}` } as RowDescriptor['freq']) : undefined,
        y: 0,
        h: 20,
      }) as RowDescriptor;

    const rows: RowDescriptor[] = [
      mkRow('E19'),
      mkRow('E19', 0, 'E1'),
      mkRow('E19', 1, 'E5b'),
      mkRow('E19', 2, 'E5a'),
      mkRow('E12'),
    ];

    // Dragging across E19's f0, f1, f2 preserves ALL three frequency targets (not just f0!)
    expect(extractDragTargets(rows, 1, 3, [])).toEqual([
      { sat: 'E19', freq: 0, band: 'E1' },
      { sat: 'E19', freq: 1, band: 'E5b' },
      { sat: 'E19', freq: 2, band: 'E5a' },
    ]);

    // Dragging ONLY f1 & f2 targets strictly f1 and f2
    expect(extractDragTargets(rows, 2, 3, [])).toEqual([
      { sat: 'E19', freq: 1, band: 'E5b' },
      { sat: 'E19', freq: 2, band: 'E5a' },
    ]);

    // Dragging across parent E19 + its sub-rows + E12 subsumes E19 children cleanly into whole-sat targets
    expect(extractDragTargets(rows, 0, 4, [])).toEqual([{ sat: 'E19' }, { sat: 'E12' }]);

    // Secondary sort button cycles sys -> el_desc -> el_asc -> sys
    expect(cycleSecondarySortMode('suspect')).toBe('sys');
    expect(cycleSecondarySortMode('sys')).toBe('el_desc');
    expect(cycleSecondarySortMode('el_desc')).toBe('el_asc');
    expect(cycleSecondarySortMode('el_asc')).toBe('sys');
  });

  it('partitions total epochs cleanly into contiguous anchor segments', () => {
    expect(buildAnchorSegments(1000, [600, 250, 250, 0, 1000])).toEqual([
      { idx: 0, start: 0, end: 250 },
      { idx: 1, start: 250, end: 600 },
      { idx: 2, start: 600, end: 1000 },
    ]);
  });

  it('clamps single-epoch SPP outliers in P95 waveform scaling and surfaces baseline culprit satellite', () => {
    const vals = [...Array.from({ length: 49 }, () => 8.0), 1200.0];
    expect(computeSmartYMax(vals, 'auto', 5)).toBeGreaterThan(1200);
    expect(computeSmartYMax(vals, 'p95', 5)).toBeCloseTo(10.0, 5);

    const detail = {
      sats: {
        cols: ['sat', 'f', 'band', 'el', 'uP', 'uL', 'vP', 'vL', 'evtP', 'evtL', 'cs', 'rst', 'rfP', 'rfL'],
        rows: [
          ['C39', 0, 'B1I', 0, 0, 0, null, null, 2048, 0, 0, 0, 1, 1], // 0° non-participating must be skipped
          ['E12', 0, 'E1', 34, 1, 1, -3.4, -0.002, 0x2000, 0, 0, 0, 12.0, 1.0],
        ],
      },
    };
    const culprit = detectEpochTopCulprit(detail);
    expect(culprit?.sat).toBe('E12');
    expect(culprit?.headline).toContain('E12');

    const { branchDataMap } = createDemoCase('demo-rtk-multipath');
    const baseEp = branchDataMap.baseline.data.epochs[48];
    const headline = buildCausalHeadline({
      activeEpoch: baseEp,
      compareEpoch: undefined,
      activeDetail: detail,
      compareDetail: null,
      hasReference: true,
    });
    expect(headline.topCulpritSat).toBe('E12');
    expect(headline.steps[0].label).toBe('主要异常源');
    expect(headline.steps[0].headline).toContain('E12');
  });
});

describe('Surgical Lab counterfactual demo, 3-layer causal diff & medical chart', () => {
  it('heals RTK multipath & cycle slip fault and produces a 4-step causal headline + printable chart', () => {
    const { labCase, branchDataMap } = createDemoCase('demo-rtk-multipath');
    const base = branchDataMap.baseline;
    const healed = branchDataMap['try-demo'];
    expect(healed.metrics.fixedRatePct).toBeGreaterThan(base.metrics.fixedRatePct + 20);
    expect(healed.metrics.enuRms3d!).toBeLessThan(base.metrics.enuRms3d!);

    // Compare an epoch inside the C25 multipath fault window (g=48 -> try idx = 48-29 = 19)
    const tryIdx = 19;
    const activeEp = healed.data.epochs[tryIdx];
    const baseIdx = base.data.epochs.findIndex((e) => e.tow === activeEp.tow);
    const causal = buildCausalHeadline({
      activeEpoch: activeEp,
      compareEpoch: base.data.epochs[baseIdx],
      activeDetail: healed.details[tryIdx],
      compareDetail: base.details[baseIdx],
      hasReference: true,
    });
    expect(causal.hasChanges).toBe(true);
    expect(causal.steps).toHaveLength(4);
    expect(causal.steps[0].headline).toContain('mask_obs');
    expect(causal.steps[2].polarity).toBe('improved');

    // Noise floor suppresses sub-0.5σ residual drift
    const quiet = classifyObsDiff(
      { uP: 1, uL: 1, rfP: 1, rfL: 1, vP: 0.2, sig0P: 0.5, vL: 0.002, sig0L: 0.005 },
      { uP: 1, uL: 1, rfP: 1, rfL: 1, vP: 0.25, sig0P: 0.5, vL: 0.0025, sig0L: 0.005 },
    );
    expect(quiet.significant).toBe(false);

    // Anomaly finder locates the fault epoch cleanly
    expect(findNextAnomalyEpoch(base.data.epochs, 0)).toBeGreaterThanOrEqual(30);

    // Medical chart markdown & HTML generation
    const md = buildMedicalReportMarkdown({
      labCase,
      activeBranch: labCase.branches[1],
      baselineBranch: labCase.branches[0],
    });
    expect(md).toContain('FINDU 实验台 · 诊断实验报告');
    expect(md).toContain('mask_obs=C25:0P');
    const html = buildMedicalReportHtml(md, '报告测试');
    expect(html).toContain('<table>');
  });

  it('heals PPP-RTK regional STEC fault when mask_atmo=E11 is applied', () => {
    const base = simulateDemoBranch('demo-ppprtk-iono', 'baseline', 1, [], 0);
    const fixed = simulateDemoBranch(
      'demo-ppprtk-iono',
      'try-1',
      1,
      [buildTowRule({ actionKey: 'mask_atmo', value: 'E11', week: 2440, startTow: 132034, endTow: 132078 })],
      0,
    );
    expect(fixed.metrics.fixedRatePct).toBeGreaterThan(base.metrics.fixedRatePct + 20);
    expect(fixed.metrics.enuRms3d!).toBeLessThan(base.metrics.enuRms3d!);
  });
});

describe('Surgical Lab correctness regressions (common window, safe anchor, A/B report)', () => {
  it('computes zero gain for a no-patch anchor-resumed branch whose full baseline had earlier float epochs', () => {
    const { labCase, branchDataMap } = createDemoCase('demo-rtk-multipath');
    const baseData = branchDataMap.baseline.data;
    // Construct a 99-epoch baseline (first 5 float, remaining 94 fixed -> 94.9%) and a 70-epoch identical tail (100%).
    const fullEpochs = baseData.epochs.slice(0, 99).map((ep, i) => ({
      ...ep,
      idx: i,
      ep: i + 1,
      week: 2440,
      tow: 121100 + i,
      sol: i < 5 ? 5 : 7,
      arFail: i < 5 ? 3 : 0,
      arRatio: i < 5 ? 1.4 : 6.2,
    }));
    const resumedEpochs = fullEpochs.slice(29).map((ep, i) => ({ ...ep, idx: i, ep: i + 1 }));

    const cmp = computeCommonComparison(
      { ...baseData, branchId: 'try-nopatch', totalEpochs: resumedEpochs.length, epochs: resumedEpochs },
      { ...baseData, branchId: 'baseline', totalEpochs: fullEpochs.length, epochs: fullEpochs },
    );
    expect(cmp.activeTotalEpochs).toBe(70);
    expect(cmp.compareTotalEpochs).toBe(99);
    expect(cmp.matchedEpochs).toBe(70);
    expect(cmp.activeMetrics.fixedRatePct).toBeCloseTo(100.0, 5);
    expect(cmp.compareMetrics.fixedRatePct).toBeCloseTo(100.0, 5);

    // Medical chart must respect the selected A/B compareBranch (not hardcoded baseline) and report +0.0% same-window delta.
    const altCompare: LabBranchSummary = {
      ...labCase.branches[0],
      id: 'try-alt',
      name: '对照组 B',
      isBaseline: false,
      metrics: { ...labCase.branches[0].metrics, epochs: 99, fixedEpochs: 94, fixedRatePct: 94.9 },
    };
    const activeBr: LabBranchSummary = {
      ...labCase.branches[1],
      name: '无补丁续跑',
      metrics: { ...labCase.branches[1].metrics, epochs: 70, fixedEpochs: 70, fixedRatePct: 100.0 },
    };
    const md = buildMedicalReportMarkdown({
      labCase,
      activeBranch: activeBr,
      compareBranch: altCompare,
      comparison: cmp,
    });
    expect(md).toContain('对照组 B');
    expect(md).toContain('同窗匹配 **70** 历元');
    expect(md).toContain('100.0% (70/70) | 100.0% (70/70) | +0.0%');
  });

  it('selects only strictly earlier GPST anchors from valid ancestor lineage and never falls back to a later anchor', () => {
    const branches: LabBranchSummary[] = [
      { id: 'baseline', isBaseline: true, parentId: null } as LabBranchSummary,
      { id: 'try-1', isBaseline: false, parentId: 'baseline' } as LabBranchSummary,
      { id: 'try-other', isBaseline: false, parentId: 'baseline' } as LabBranchSummary,
    ];
    const anchors: LabAnchor[] = [
      {
        id: 'a1',
        idx: 1,
        mode: 'rtk',
        ep: 10,
        week: 2440,
        tow: 121130,
        utc: '',
        file: 'a1.snap',
        bytes: 1,
        parentBranchId: 'baseline',
      },
      {
        id: 'a2',
        idx: 2,
        mode: 'rtk',
        ep: 25,
        week: 2440,
        tow: 121145,
        utc: '',
        file: 'a2.snap',
        bytes: 1,
        parentBranchId: 'baseline',
      },
      {
        id: 'a-sib',
        idx: 3,
        mode: 'rtk',
        ep: 24,
        week: 2440,
        tow: 121144,
        utc: '',
        file: 'as.snap',
        bytes: 1,
        parentBranchId: 'try-other',
      },
    ];

    // Single-epoch clear_slip at 121145 must NOT pick snapshot at 121145 (engine resumes at 121146!)
    // and must NOT pick sibling branch's snapshot at 121144!
    const rSingle = buildTowRule({ actionKey: 'clear_slip', value: 'G04:0', week: 2440, startTow: 121145 });
    expect(
      selectSafeAnchor({
        anchors,
        branches,
        lineageOwnerBranchId: 'baseline',
        rules: [rSingle],
        fallbackEpoch: { week: 2440, tow: 121145, ep: 25 },
      }).anchorId,
    ).toBe('a1');

    // Range cut [121132..121160] with playhead sitting at the END (121160) must still pick a1 (121130), not a2 (121145).
    const rRange = buildTowRule({
      actionKey: 'mask_obs',
      value: 'C25:0P',
      week: 2440,
      startTow: 121132,
      endTow: 121160,
    });
    expect(
      selectSafeAnchor({
        anchors,
        branches,
        lineageOwnerBranchId: 'baseline',
        rules: [rRange],
        fallbackEpoch: { week: 2440, tow: 121160, ep: 40 },
      }).anchorId,
    ).toBe('a1');

    // Rule earlier than ALL anchors (121125) must return null (start from epoch 1), never anchors[0]!
    const rEarly = buildTowRule({
      actionKey: 'mask_obs',
      value: 'C25:0P',
      week: 2440,
      startTow: 121125,
      endTow: 121140,
    });
    expect(
      selectSafeAnchor({
        anchors,
        branches,
        lineageOwnerBranchId: 'baseline',
        rules: [rEarly],
      }).anchorId,
    ).toBeNull();

    // Wildcard `*` rule must return null so the cut takes effect from the beginning.
    expect(
      selectSafeAnchor({
        anchors,
        branches,
        lineageOwnerBranchId: 'baseline',
        rules: [{ id: 'w1', enabled: true, windowKind: 'all', actionKey: 'q_scale', value: 'pos:10' }],
      }).anchorId,
    ).toBeNull();

    // GPS week rollover: week 2440 tow 604795 is strictly earlier than week 2441 tow 5.
    const rolloverAnchors: LabAnchor[] = [
      {
        id: 'w0',
        idx: 1,
        mode: 'rtk',
        ep: 10,
        week: 2440,
        tow: 604795,
        utc: '',
        file: 'w0.snap',
        bytes: 1,
        parentBranchId: 'baseline',
      },
      {
        id: 'w1',
        idx: 2,
        mode: 'rtk',
        ep: 20,
        week: 2441,
        tow: 5,
        utc: '',
        file: 'w1.snap',
        bytes: 1,
        parentBranchId: 'baseline',
      },
    ];
    const rRoll = buildTowRule({ actionKey: 'clear_slip', value: 'G04:0', week: 2441, startTow: 5 });
    expect(
      selectSafeAnchor({
        anchors: rolloverAnchors,
        branches,
        lineageOwnerBranchId: 'baseline',
        rules: [rRoll],
      }).anchorId,
    ).toBe('w0');
  });
});

describe('Spatial Companion Pane E-N-U math helpers', () => {
  it('projects WGS-84 ECEF offsets accurately into local East-North-Up meters', () => {
    const a = 6378137.0;
    // Origin on Equator & Prime Meridian: X=Up, Y=East, Z=North
    const eqOrigin: [number, number, number] = [a, 0, 0];
    const [e0, n0, u0] = ecefToLocalEnu(eqOrigin, eqOrigin);
    expect(e0).toBeCloseTo(0, 9);
    expect(n0).toBeCloseTo(0, 9);
    expect(u0).toBeCloseTo(0, 9);

    const [e1, n1, u1] = ecefToLocalEnu([a + 5, 10, 20], eqOrigin);
    expect(e1).toBeCloseTo(10, 6);
    expect(n1).toBeCloseTo(20, 6);
    expect(u1).toBeCloseTo(5, 6);

    // Mid-latitude Wuhan ECEF: rotation must preserve exact 3D Euclidean norm and map outward normal to +U
    const whu: [number, number, number] = [-2267749.3, 5009154.2, 3221290.6];
    const dxyz: [number, number, number] = [12.5, -8.4, 6.2];
    const [ew, nw, uw] = ecefToLocalEnu([whu[0] + dxyz[0], whu[1] + dxyz[1], whu[2] + dxyz[2]], whu);
    expect(Math.hypot(ew, nw, uw)).toBeCloseTo(Math.hypot(dxyz[0], dxyz[1], dxyz[2]), 6);
  });

  it('computes nice metric E-N ring bounds with P95 outlier clamping', () => {
    expect(computeNiceEnRadius([], true, 0.05)).toBe(0.05);

    const mostlyFixedWithOneSpike = [...Array(19).fill(0.08), 50.0];
    // With P95 enabled, a single 50m spike does not crush centimeter-level scatter (0.08 * 1.32 = 0.1056 -> 0.15m)
    expect(computeNiceEnRadius(mostlyFixedWithOneSpike, true, 0.05)).toBe(0.15);
    // With full-span mode, the 50m spike is fully contained (50 * 1.18 = 59 -> 100m)
    expect(computeNiceEnRadius(mostlyFixedWithOneSpike, false, 0.05)).toBe(100);
  });

  it('numbers anchors chronologically (#1, #2, #3...) regardless of sub-run local epoch counters and extracts per-frequency Skyplot rows', () => {
    const unsorted: LabAnchor[] = [
      { id: 'a-late', idx: 1, mode: 'rtk', ep: 600, week: 2440, tow: 202047, utc: '', file: 'a4.snap', bytes: 1 },
      { id: 'a-subrun', idx: 2, mode: 'rtk', ep: 9, week: 2440, tow: 201936, utc: '', file: 'a3.snap', bytes: 1 },
      { id: 'a-early', idx: 3, mode: 'rtk', ep: 30, week: 2440, tow: 201933, utc: '', file: 'a1.snap', bytes: 1 },
      { id: 'a-mid', idx: 4, mode: 'rtk', ep: 35, week: 2440, tow: 201934, utc: '', file: 'a2.snap', bytes: 1 },
    ];
    const numbered = sortAndNumberAnchors(unsorted);
    expect(numbered.map((x) => [x.seq, x.anchor.id])).toEqual([
      [1, 'a-early'],
      [2, 'a-mid'],
      [3, 'a-subrun'],
      [4, 'a-late'],
    ]);

    const { branchDataMap } = createDemoCase('demo-rtk-multipath');
    const c25 = branchDataMap.baseline.data.satellites.find((s) => s.sat === 'C25')!;
    const rows = extractSkyFreqRows(c25, 45);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows[0].band).toBeTruthy();
    expect(rows.some((r) => r.tags.length > 0 || r.vp !== null)).toBe(true);

    // Micro-profile pattern triage identifies C25 persistent negative code multipath
    const pattern = diagnoseSatellitePattern(c25, null);
    expect(pattern?.label).toContain('多路径');

    // Branch lineage tree orders children nested beneath their parent while preserving sibling order
    const treeBranches = [
      { id: 'base', isBaseline: true, parentId: null } as LabBranchSummary,
      { id: 'try-1', isBaseline: false, parentId: 'base' } as LabBranchSummary,
      { id: 'try-2', isBaseline: false, parentId: 'base' } as LabBranchSummary,
      { id: 'try-1a', isBaseline: false, parentId: 'try-1' } as LabBranchSummary,
      { id: 'try-1b', isBaseline: false, parentId: 'try-1' } as LabBranchSummary,
    ];
    const ordered = orderBranchesAsTree(treeBranches);
    expect(ordered.map((n) => [n.branch.id, n.depth, n.isLastChild])).toEqual([
      ['base', 0, true],
      ['try-1', 1, false],
      ['try-1a', 2, false],
      ['try-1b', 2, true],
      ['try-2', 1, true],
    ]);
  });

  it('sizes local A->B recompute windows by epoch cadence so 5 Hz cuts stop cleanly at Anchor B', () => {
    const eps5Hz = Array.from({ length: 20 }, (_, i) => ({ tow: 200727.4 + i * 0.2, dt: 0.2 }));
    expect(estimateEpochDtSec(eps5Hz)).toBeCloseTo(0.2, 4);

    const anchors5Hz = [
      { week: 2377, tow: 200739.0 },
      { week: 2377, tow: 200751.0 },
      { week: 2377, tow: 200763.0 },
    ];
    const end5Hz = computeLocalScopedEndTow({
      startTow: 200727.4,
      startWeek: 2377,
      maxRuleTow: 200731.0,
      viewLastTow: 200787.0,
      baselineEndTow: 201127.2,
      anchors: anchors5Hz,
      epochDtSec: 0.2,
      windowSize: 300,
    });
    expect(end5Hz).toBeCloseTo(200739.0, 2);

    const eps30s = Array.from({ length: 10 }, (_, i) => ({ tow: 432000 + i * 30, dt: 30 }));
    expect(estimateEpochDtSec(eps30s)).toBeCloseTo(30, 4);
    const end30s = computeLocalScopedEndTow({
      startTow: 432000,
      startWeek: 2297,
      maxRuleTow: 432300,
      viewLastTow: 434000,
      baselineEndTow: 460000,
      anchors: [{ week: 2297, tow: 433800 }],
      epochDtSec: 30,
      windowSize: 300,
    });
    expect(end30s).toBeCloseTo(433800, 2);
  });
});
