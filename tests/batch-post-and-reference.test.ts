import { describe, expect, it } from 'vitest';
import type { EvaluateTruthResponse, ResultSet, Task } from '../contracts';
import type { StationInfo } from '../contracts/products';
import { batchSummaryCsv, buildBatchSummaryRows } from '../src/services/batch-summary';
import { parseOpt, syncBatchOptSwitches } from '../src/services/options';
import { matchStationReference, type SinexCatalog } from '../src/services/station-reference';

const SAMPLE_STATIONS: StationInfo[] = [
  {
    id: 'WUH200CHN',
    code: 'WUH2',
    country: 'CHN',
    countryName: '中国',
    continent: 'AS',
    continentName: '亚洲',
    lat: 30.532,
    lon: 114.357,
    height: 25.8,
    xyz: [-2267749.5, 5009154.4, 3221290.6],
    systems: ['G', 'R', 'E', 'C'],
  },
  {
    id: 'ABMF00GLP',
    code: 'ABMF',
    country: 'GLP',
    countryName: '瓜德罗普',
    continent: 'NA',
    continentName: '北美洲',
    lat: 16.262,
    lon: -61.528,
    height: -25.75,
    xyz: [2919785.7, -5383745.05, 1774604.07],
    systems: ['G', 'R', 'E', 'C'],
  },
];

const SAMPLE_SINEX: SinexCatalog = {
  fileName: 'IGS0OPSSNX_2026332.SNX',
  count: 1,
  stations: {
    WUH2: {
      code: 'WUH2',
      domes: '21602M007',
      soln: '1',
      epoch: '26:332:43200',
      xyz: [-2267749.5123, 5009154.4689, 3221290.6812],
    },
  },
};

describe('station reference matching, batch OPT switch sync, and batch summary metrics', () => {
  it('matches RINEX 3, RINEX 2, and mountpoint names while preferring SINEX over IGS catalog', () => {
    const snxMatch = matchStationReference(['01_WUH200CHN_2026-11-28_WHU_RAPID'], SAMPLE_STATIONS, SAMPLE_SINEX);
    expect(snxMatch?.source).toBe('sinex');
    expect(snxMatch?.id).toBe('WUH200CHN');
    expect(snxMatch?.xyz).toEqual([-2267749.5123, 5009154.4689, 3221290.6812]);

    const rnx2Match = matchStationReference(['abmf3320.26o'], SAMPLE_STATIONS, SAMPLE_SINEX);
    expect(rnx2Match?.source).toBe('igs_catalog');
    expect(rnx2Match?.id).toBe('ABMF00GLP');

    // Generic filenames must never false-match reserved prefixes
    expect(matchStationReference(['ROVE_TEST_20261128.rtcm3', 'POST_SOLN'], SAMPLE_STATIONS, SAMPLE_SINEX)).toBeNull();
  });

  it('syncs core solver, tier & output switches across OPTs without touching per-station paths', () => {
    const sourceOpt = [
      'GNSS_PMode = 3;',
      'GNSS_SatSYS = SYSGPS|SYSGAL|SYSBDS|SYSQZS;',
      'GNSS_ARMode = 2;',
      'GNSS_ObsQuality = SURVEY;',
      'GNSS_Dynamics = STATIC;',
      'GNSS_Domain = LAND;',
      'GNSS_Environment = OPEN;',
      'GNSS_bOutputNMEA = OFF;',
      'GNSS_bOutputLOG = ON;',
      'GNSS_bOutputULog = ON;',
      'GNSS_RoveFile = D:/obs/WUH200CHN.rnx;',
      'GNSS_RoveSampleTime = 30;',
    ].join('\n');

    const targetOpt = [
      'GNSS_PMode = 2;',
      'GNSS_SatSYS = SYSGPS;',
      'GNSS_ARMode = 0;',
      'GNSS_ObsQuality = DEFAULT;',
      'GNSS_Dynamics = DEFAULT;',
      'GNSS_bOutputNMEA = ON;',
      'GNSS_bOutputLOG = ON;',
      'GNSS_bOutputULog = OFF;',
      'GNSS_RoveFile = D:/obs/ABMF00GLP.rnx;',
      'GNSS_RoveSampleTime = 1;',
      'GNSS_SP3File = D:/products/orbit.sp3;',
    ].join('\n');

    const synced = parseOpt(syncBatchOptSwitches(targetOpt, sourceOpt));
    expect(synced.GNSS_PMode).toBe('3');
    expect(synced.GNSS_SatSYS).toBe('SYSGPS|SYSGAL|SYSBDS|SYSQZS');
    expect(synced.GNSS_ARMode).toBe('2');
    expect(synced.GNSS_ObsQuality).toBe('SURVEY');
    expect(synced.GNSS_Dynamics).toBe('STATIC');
    expect(synced.GNSS_Domain).toBe('LAND');
    expect(synced.GNSS_Environment).toBe('OPEN');
    expect(synced.GNSS_bOutputNMEA).toBe('OFF');
    expect(synced.GNSS_bOutputULog).toBe('ON');
    // Station-specific paths & interval remain strictly untouched
    expect(synced.GNSS_RoveFile).toBe('D:/obs/ABMF00GLP.rnx');
    expect(synced.GNSS_RoveSampleTime).toBe('1');
    expect(synced.GNSS_SP3File).toBe('D:/products/orbit.sp3');
  });

  it('computes true RMS on matched stations, flags low-fix outliers, and exports CSV', () => {
    const [rx, ry, rz] = SAMPLE_SINEX.stations.WUH2.xyz;
    const makeResult = (id: string, station: string, fixCount: number, total: number, offsetZ = 0): ResultSet => ({
      id,
      name: station,
      station,
      source: 'ipspos',
      solutionMode: 'PPP',
      referenceKind: 'first-valid',
      referenceXyz: [rx, ry, rz],
      totalRows: total,
      analysisConfig: { GNSS_ARMode: '2' },
      config: {
        schemaVersion: 1,
        name: station,
        mode: 'PPP',
        systems: ['GPS', 'BDS', 'GAL'],
        elevationDeg: 10,
        intervalSec: 30,
        productPath: '',
      },
      epochs: Array.from({ length: total }, (_, i) => ({
        time: new Date(Date.parse('2026-11-28T00:00:00Z') + i * 30_000).toISOString(),
        e: 0,
        n: 0,
        u: 0,
        x: rx,
        y: ry,
        z: rz + offsetZ,
        satellites: 24,
        solution: i >= total - fixCount ? 'FIX' : 'FLOAT',
      })),
    });

    const tasks: Task[] = [
      {
        id: 't1',
        name: '01_WUH200CHN_WHU_RAPID',
        status: 'succeeded',
        progress: 100,
        createdAt: '',
        resultId: 'r1',
        request: { input: '', outputDir: '', config: makeResult('r1', 'WUH200CHN', 19, 20).config },
      },
      {
        id: 't2',
        name: '02_CUSTOM_SITE',
        status: 'succeeded',
        progress: 100,
        createdAt: '',
        resultId: 'r2',
        request: { input: '', outputDir: '', config: makeResult('r2', 'CUSTOM', 10, 20).config },
      },
    ];
    const results = [makeResult('r1', 'WUH200CHN', 19, 20, 0), makeResult('r2', 'CUSTOM', 10, 20, 0)];

    const rows = buildBatchSummaryRows(tasks, results, SAMPLE_STATIONS, SAMPLE_SINEX);
    expect(rows).toHaveLength(2);
    expect(rows[0].metricKind).toBe('RMS');
    expect(rows[0].refLabel).toContain('SINEX');
    expect(rows[0].fixedRatePct).toBeCloseTo(95);
    expect(rows[0].ttffSec).toBe(30);
    expect(rows[0].isAttention).toBe(false);

    expect(rows[1].metricKind).toBe('STD');
    expect(rows[1].fixedRatePct).toBeCloseTo(50);
    expect(rows[1].isAttention).toBe(true);

    const csv = batchSummaryCsv(rows);
    expect(csv).toContain('01_WUH200CHN_WHU_RAPID');
    expect(csv).toContain('SINEX 真值');
    expect(csv).toContain('关注');
  });

  it('uses per-epoch dynamic reference truth RMS instead of kinematic trajectory STD', () => {
    const [rx, ry, rz] = SAMPLE_SINEX.stations.WUH2.xyz;
    // Simulate a 4 km kinematic car drive whose raw ENU spans thousands of metres,
    // while dynamic truth errors are ~2-3 cm with one unmatched epoch (status = 0).
    const kinematicResult: ResultSet = {
      id: 'kin1',
      name: 'ROVE_20261012_01_PBOX_01',
      station: 'ROVE_20261012_01_PBOX_01',
      source: 'ipspos',
      solutionMode: 'RTK',
      referenceKind: 'first-valid',
      referenceXyz: [rx, ry, rz],
      totalRows: 5,
      analysisConfig: { GNSS_ARMode: '2' },
      config: {
        schemaVersion: 1,
        name: 'ROVE_20261012_01_PBOX_01',
        mode: 'RTK',
        systems: ['GPS', 'BDS', 'GAL'],
        elevationDeg: 10,
        intervalSec: 1,
        productPath: '',
      },
      epochs: [0, 1, 2, 3, 4].map((i) => ({
        time: new Date(Date.parse('2026-10-12T08:52:54Z') + i * 1000).toISOString(),
        e: i * 1000,
        n: i * 400,
        u: i * 2,
        x: rx + i * 1000,
        y: ry + i * 400,
        z: rz + i * 2,
        satellites: 22,
        solution: i === 0 ? 'FLOAT' : 'FIX',
      })),
    };
    const task: Task = {
      id: 'tk-kin',
      name: '01_manual_kin',
      status: 'succeeded',
      progress: 100,
      createdAt: '',
      resultId: 'kin1',
      request: { input: '', outputDir: '', config: kinematicResult.config },
    };
    const dynEval: EvaluateTruthResponse = {
      summary: {
        id: 'truth-1',
        path: 'D:/ref/PBOX_01.ref',
        name: 'PBOX_01.ref',
        format: 'hw_trj',
        epochCount: 5,
        skippedLines: 0,
        rateHz: 1,
        hasVelocity: true,
        hasQuality: true,
        hasSigma: true,
        leverArmApplied: true,
        leverArmRfu: [0, 0.3, 0],
        leverArmSource: 'header',
        fixedCount: 5,
        qualityCounts: { FIXED: 5 },
        startWeek: 2440,
        startTow: 118374,
        endWeek: 2440,
        endTow: 118378,
        startUtc: '2026-10-12T08:52:54Z',
        endUtc: '2026-10-12T08:52:58Z',
        warnings: [],
      },
      e: [0.03, 0.01, -0.01, 0.02, Number.NaN],
      n: [-0.04, 0.02, -0.02, 0.01, Number.NaN],
      u: [0.05, -0.03, 0.03, -0.02, Number.NaN],
      status: [1, 1, 1, 1, 0],
      stats: {
        totalEpochs: 5,
        exactMatched: 4,
        interpolatedHermite: 0,
        interpolatedLinear: 0,
        unmatched: 1,
        coveragePct: 80,
        truthRateHz: 1,
        roverRateHz: 1,
        suspectedLeapSecOffset: null,
        truthEpochCount: 5,
        filteredTruthCount: 0,
      },
    };

    const rowsWithoutTruth = buildBatchSummaryRows([task], [kinematicResult], SAMPLE_STATIONS, null);
    expect(rowsWithoutTruth[0].metricKind).toBe('STD');
    expect(rowsWithoutTruth[0].horizontal).toBeGreaterThan(1000);

    const rowsWithTruth = buildBatchSummaryRows([task], [kinematicResult], SAMPLE_STATIONS, null, { kin1: dynEval });
    expect(rowsWithTruth).toHaveLength(1);
    expect(rowsWithTruth[0].metricKind).toBe('RMS');
    expect(rowsWithTruth[0].refLabel).toBe('动态真值 · PBOX_01.ref');
    expect(rowsWithTruth[0].e).toBeCloseTo(Math.sqrt((0.03 ** 2 + 0.01 ** 2 + 0.01 ** 2 + 0.02 ** 2) / 4), 5);
    expect(rowsWithTruth[0].n).toBeCloseTo(Math.sqrt((0.04 ** 2 + 0.02 ** 2 + 0.02 ** 2 + 0.01 ** 2) / 4), 5);
    expect(rowsWithTruth[0].u).toBeCloseTo(Math.sqrt((0.05 ** 2 + 0.03 ** 2 + 0.03 ** 2 + 0.02 ** 2) / 4), 5);
    expect(rowsWithTruth[0].horizontal).toBeLessThan(0.05);
    expect(rowsWithTruth[0].fixedRatePct).toBeCloseTo(80);
    expect(rowsWithTruth[0].ttffSec).toBe(1);
  });
});
