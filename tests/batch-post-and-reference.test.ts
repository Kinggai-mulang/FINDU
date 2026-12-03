import { describe, expect, it } from 'vitest';
import type { ResultSet, Task } from '../contracts';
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

  it('syncs core solver & output switches across OPTs without touching per-station paths', () => {
    const sourceOpt = [
      'GNSS_PMode = 2;',
      'GNSS_ARMode = 0;',
      'GNSS_bUsePPPRTKIono = ON;',
      'GNSS_bUsePPPRTKTrop = ON;',
      'GNSS_bOutputNMEA = OFF;',
      'GNSS_bOutputLOG = ON;',
      'GNSS_RoveFile = D:/obs/WUH200CHN.rnx;',
      'GNSS_RoveSampleTime = 30;',
    ].join('\n');

    const targetOpt = [
      'GNSS_PMode = 3;',
      'GNSS_ARMode = 2;',
      'GNSS_bUsePPPRTKIono = OFF;',
      'GNSS_bUsePPPRTKTrop = OFF;',
      'GNSS_bOutputNMEA = ON;',
      'GNSS_bOutputLOG = ON;',
      'GNSS_RoveFile = D:/obs/ABMF00GLP.rnx;',
      'GNSS_RoveSampleTime = 1;',
      'GNSS_SP3File = D:/products/orbit.sp3;',
    ].join('\n');

    const synced = parseOpt(syncBatchOptSwitches(targetOpt, sourceOpt));
    expect(synced.GNSS_PMode).toBe('2');
    expect(synced.GNSS_ARMode).toBe('0');
    expect(synced.GNSS_bUsePPPRTKIono).toBe('ON');
    expect(synced.GNSS_PPPRTKIonoWeight).toBe('4');
    expect(synced.GNSS_bUsePPPOSB).toBe('ON');
    expect(synced.GNSS_bUsePPPRTKTrop).toBe('ON');
    expect(synced.GNSS_bOutputNMEA).toBe('OFF');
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
});
