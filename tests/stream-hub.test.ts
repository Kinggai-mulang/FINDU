import capacity from '../contracts/capacity.json';
import { describe, expect, it } from 'vitest';
import type { HubGroupView, HubInstanceRuntimeView, NtripMountpoint } from '../contracts';
import {
  groupToDraft,
  hasInstanceOverride,
  inferDataTypeForRoles,
  instanceSubtitle,
  isAtmoStreamCandidate,
  isBiasStreamCandidate,
  isGroupDraftDirty,
  isObsStreamCandidate,
  isProductStreamCandidate,
  streamGroupMemberships,
  streamRoles,
} from '../src/pages/hub/helpers';
import {
  computeSolarPosition,
  describeSeason,
  effectiveSolarMs,
  formatLocalSolarTime,
  stationDotColor,
  stationPillMeta,
} from '../src/components/DayNightGlobe';
import { globePalette } from '../src/theme';
import {
  formatCountryLabel,
  inferContinentFromGeo,
  inferHubStreamKind,
  parseConstellations,
  ssrContents,
  ssrContentsLabel,
  streamPoolCategory,
} from '../src/services/ntrip-meta';

describe('StreamHub capacity, NTRIP metadata, and DayNightGlobe solar geometry', () => {
  it('supports up to 64 groups, 512 instances per group, and 512 total instances', () => {
    expect(capacity.hubGroups).toBe(64);
    expect(capacity.hubGroupInstances).toBe(512);
    expect(capacity.hubTotalInstances).toBe(512);
    expect(capacity.realtimeRuns).toBe(512);
  });

  it('infers continents, Chinese country names, constellations, and 4-category stream pools', () => {
    expect(inferContinentFromGeo(30.53, 114.36, 'CHN', 'OBS')).toBe('亚洲');
    expect(inferContinentFromGeo(50.8, 4.36, 'BEL', 'OBS')).toBe('欧洲');
    expect(inferContinentFromGeo(-35.3, 149.1, '', 'OBS')).toBe('大洋洲');
    expect(inferContinentFromGeo(null, null, '', 'SSR')).toBe('全球产品');

    expect(formatCountryLabel('CHN')).toBe('中国 (CHN)');
    expect(formatCountryLabel('DEU')).toBe('德国 (DEU)');
    expect(formatCountryLabel('')).toBe('未标注');

    expect(parseConstellations('GPS+GLO+GAL+BDS+QZS', '', [])).toEqual(['G', 'C', 'E', 'R', 'J']);
    expect(parseConstellations('', 'RTCM 3.3', [1077, 1097, 1127])).toEqual(['G', 'C', 'E']);

    const baseMp: NtripMountpoint = {
      mountpoint: 'WUH200CHN0',
      identifier: 'Wuhan',
      format: 'RTCM 3.3',
      details: '1077(1),1127(1)',
      systems: 'GPS+BDS',
      network: 'IGS',
      country: 'CHN',
      latitude: 30.53,
      longitude: 114.36,
      nmea: false,
      authentication: 'B',
      bitrate: 12000,
      messages: [1077, 1127],
      kinds: ['OBS'],
    };
    expect(inferHubStreamKind(baseMp)).toBe('OBS');
    expect(inferHubStreamKind({ ...baseMp, mountpoint: 'SSRC00WHU0', kinds: ['SSR'] })).toBe('SSR');
    expect(inferHubStreamKind({ ...baseMp, mountpoint: 'OSBC00WHU1', kinds: [] })).toBe('BIAS');
    expect(inferHubStreamKind({ ...baseMp, mountpoint: 'BCEP00BKG0', kinds: ['EPH'] })).toBe('EPH');
    expect(inferHubStreamKind({ ...baseMp, mountpoint: 'ATMO_WHU', kinds: [] })).toBe('ATMO');
    expect(
      inferHubStreamKind({
        ...baseMp,
        mountpoint: 'SSR_EXAMPLE',
        details: '4076_026(300)',
        messages: [4076],
        kinds: ['SSR'],
      }),
    ).toBe('BIAS');
    expect(ssrContentsLabel(ssrContents([4076], '4076_021(5),4076_022(5)'))).toBe('轨道钟差');
    expect(ssrContentsLabel(ssrContents([1057, 1058, 1059, 1265]))).toBe('轨道钟差 + 码/相位 OSB');
    expect(ssrContentsLabel(ssrContents([4076], '', [103, 105]))).toBe('轨道钟差 + 码 OSB');
    expect(ssrContents([4076])).toEqual([]);

    expect(streamPoolCategory('OBS')).toBe('OBS');
    expect(streamPoolCategory('SSR')).toBe('PRODUCT');
    expect(streamPoolCategory('BIAS')).toBe('PRODUCT');
    expect(streamPoolCategory('EPH')).toBe('EPH');
    expect(streamPoolCategory('ATMO')).toBe('ATMO');
  });

  it('computes physically consistent solar declination, subsolar longitude, and day/night hemispheres', () => {
    const juneNoon = Date.parse('2026-06-21T12:00:00Z');
    const juneSolar = computeSolarPosition(juneNoon);
    expect(juneSolar.declinationDeg).toBeGreaterThan(22.5);
    expect(juneSolar.declinationDeg).toBeLessThan(23.6);
    expect(Math.abs(juneSolar.subsolarLonDeg)).toBeLessThan(5);

    const norm = Math.hypot(...juneSolar.sunVec);
    expect(norm).toBeCloseTo(1, 5);

    const london = formatLocalSolarTime(juneNoon, 51.5, 0, juneSolar);
    const honolulu = formatLocalSolarTime(juneNoon, 21.3, -157.8, juneSolar);
    expect(london.isDaylight).toBe(true);
    expect(london.sunElevDeg).toBeGreaterThan(55);
    expect(honolulu.isDaylight).toBe(false);
    expect(honolulu.sunElevDeg).toBeLessThan(-20);

    const decWuhanNoon = Date.parse('2026-12-21T04:20:00Z');
    const decSolar = computeSolarPosition(decWuhanNoon);
    expect(decSolar.declinationDeg).toBeLessThan(-22.5);
    const wuhan = formatLocalSolarTime(decWuhanNoon, 30.53, 114.36, decSolar);
    expect(wuhan.isDaylight).toBe(true);
    expect(wuhan.text).toContain('白昼日照');

    expect(describeSeason(effectiveSolarMs(juneNoon, 'spring'), 0).shortLabel).toBe('北春 · 南秋');
    expect(describeSeason(effectiveSolarMs(juneNoon, 'summer'), 23.4).shortLabel).toBe('北夏 · 南冬');
    expect(describeSeason(effectiveSolarMs(juneNoon, 'autumn'), 0).shortLabel).toBe('北秋 · 南春');
    expect(describeSeason(effectiveSolarMs(juneNoon, 'winter'), -23.4).shortLabel).toBe('北冬 · 南夏');
    expect(effectiveSolarMs(juneNoon, 'live')).toBe(juneNoon);
  });

  it('distinguishes 5 station visual states including amber connecting state', () => {
    const base = {
      id: 'inst-1',
      groupId: 'group-1',
      groupName: 'IGS',
      groupColor: '#45d6b0',
      liveSessionKey: 'hub-inst-1',
      station: 'WUH2',
      label: 'WUH2 · PPP-AR',
      obsStreamId: 's1',
      baseObsStreamId: null,
      productStreamId: 'p1',
      biasStreamId: null,
      atmoStreamId: null,
      effectiveMode: 'PPP-AR',
      storageLevel: 1,
      enabled: true,
      focused: false,
      state: 'idle',
      q: 0,
      solution: 'NONE',
      arCode: 0,
      week: 0,
      tow: 0,
      epochs: 0,
      x: null,
      y: null,
      z: null,
      latitude: 30.53,
      longitude: 114.36,
      country: 'CHN',
      continent: '亚洲',
      hdop: null,
      vdop: null,
      obsSats: 0,
      usedSats: 0,
      fixedSats: 0,
      ionoSats: 0,
      ratio: null,
      atmoAge: null,
      lastArrivalUnix: 0,
      lastSolvedUnix: 0,
      logPath: null,
      profileOverride: null,
      referenceXyz: null,
    } satisfies HubInstanceRuntimeView;

    expect(stationDotColor({ ...base, state: 'idle' })).toBe(globePalette.dotIdle);
    expect(stationPillMeta({ ...base, state: 'idle' })).toEqual({ cls: 'none', text: '未开启' });

    expect(stationDotColor({ ...base, state: 'starting' })).toBe(globePalette.dotConnecting);
    expect(stationPillMeta({ ...base, state: 'starting' })).toEqual({ cls: 'starting', text: '建连等待' });
    expect(stationPillMeta({ ...base, state: 'starting', waitReason: 'ROVE(STOPPED)' })).toEqual({
      cls: 'starting',
      text: '等待开启流',
    });

    expect(stationDotColor({ ...base, state: 'running', solution: 'NONE' })).toBe(globePalette.dotConnecting);
    expect(stationPillMeta({ ...base, state: 'running', solution: 'NONE' })).toEqual({ cls: 'warn', text: 'NONE' });
    expect(stationDotColor({ ...base, state: 'running', solution: 'SPP' })).toBe(globePalette.dotConnecting);
    expect(stationPillMeta({ ...base, state: 'running', solution: 'SPP' })).toEqual({ cls: 'warn', text: 'SPP' });

    expect(stationDotColor({ ...base, state: 'running', solution: 'FLOAT' })).toBe(globePalette.dotFloat);
    expect(stationDotColor({ ...base, state: 'running', solution: 'FIX' })).toBe(globePalette.dotFix);
    expect(stationDotColor({ ...base, state: 'error' })).toBe(globePalette.dotError);
    expect(stationPillMeta({ ...base, state: 'error' })).toEqual({ cls: 'error', text: '断流异常' });
  });

  it('supports multi-role hybrid streams such as PLANET (BIAS+ATMO) and UBX (OBS+SSR)', () => {
    const planet = {
      kind: 'ATMO' as const,
      roles: ['BIAS', 'ATMO'] as ('OBS' | 'SSR' | 'BIAS' | 'ATMO' | 'EPH')[],
      dataType: inferDataTypeForRoles(['BIAS', 'ATMO']),
      productType: 'SSR' as const,
    };
    expect(streamRoles(planet)).toEqual(['BIAS', 'ATMO']);
    expect(planet.dataType).toBe('CODE_OSB|PHASE_OSB|TROP|ION');
    expect(isBiasStreamCandidate(planet)).toBe(true);
    expect(isAtmoStreamCandidate(planet)).toBe(true);
    expect(isObsStreamCandidate(planet)).toBe(false);

    const ubxHybrid = {
      kind: 'OBS' as const,
      roles: ['OBS', 'SSR'] as ('OBS' | 'SSR' | 'BIAS' | 'ATMO' | 'EPH')[],
      dataType: inferDataTypeForRoles(['OBS', 'SSR']),
      productType: 'SSR' as const,
    };
    expect(streamRoles(ubxHybrid)).toEqual(['OBS', 'SSR']);
    expect(isObsStreamCandidate(ubxHybrid)).toBe(true);
    expect(isProductStreamCandidate(ubxHybrid)).toBe(true);
    expect(isAtmoStreamCandidate(ubxHybrid)).toBe(false);
  });

  it('tracks group draft dirty state, preserves inherited overrides, and maps stream memberships', () => {
    const baseInst: HubInstanceRuntimeView = {
      id: 'inst-1',
      groupId: 'group-1',
      groupName: '亚太组',
      groupColor: '#45d6b0',
      liveSessionKey: 'hub-inst-1',
      station: 'WUH2',
      label: 'WUH2 · WHU-SSR',
      obsStreamId: 'stm-obs-1',
      baseObsStreamId: null,
      productStreamId: null,
      biasStreamId: null,
      atmoStreamId: null,
      effectiveMode: 'PPP-AR',
      storageLevel: 1,
      storageLevelOverride: null,
      enabled: true,
      focused: false,
      state: 'idle',
      q: 0,
      solution: 'NONE',
      arCode: 0,
      week: 0,
      tow: 0,
      epochs: 0,
      x: null,
      y: null,
      z: null,
      latitude: 30.53,
      longitude: 114.36,
      country: 'CHN',
      continent: '亚洲',
      hdop: null,
      vdop: null,
      obsSats: 0,
      usedSats: 0,
      fixedSats: 0,
      ionoSats: 0,
      ratio: null,
      atmoAge: null,
      lastArrivalUnix: 0,
      lastSolvedUnix: 0,
      logPath: null,
      profileOverride: null,
      referenceXyz: null,
    };

    const group: HubGroupView = {
      id: 'group-1',
      name: '亚太组',
      color: '#45d6b0',
      state: 'stopped',
      processId: null,
      error: null,
      defaultProductStreamId: 'stm-ssr-1',
      defaultBiasStreamId: 'stm-bias-1',
      defaultAtmoStreamId: null,
      defaultEphStreamId: 'stm-eph-1',
      defaultBaseObsStreamId: null,
      defaultProfile: {
        mode: 'PPP-AR',
        motion: 'static',
        systems: 'G,R,E,C,J',
        elevMaskDeg: 10,
        sampleIntervalSec: 1,
        ssrCodeOsb: true,
      },
      storageLevel: 1,
      retentionDays: 3,
      workerThreads: 6,
      instances: [baseInst],
    };

    const draft = groupToDraft(group);
    expect(draft.instances[0].productStreamId).toBeNull();
    expect(hasInstanceOverride(draft.instances[0])).toBe(false);
    expect(isGroupDraftDirty(draft, group)).toBe(false);

    draft.instances[0].label = 'WUH2 · 新标签';
    expect(isGroupDraftDirty(draft, group)).toBe(true);

    const memberships = streamGroupMemberships([group]);
    expect(memberships.get('stm-obs-1')?.[0]?.groupId).toBe('group-1');
    expect(memberships.get('stm-ssr-1')?.[0]?.count).toBe(1);
    expect(memberships.get('stm-bias-1')?.[0]?.count).toBe(1);
    expect(memberships.get('stm-eph-1')?.[0]?.count).toBe(1);

    expect(instanceSubtitle(baseInst, 1)).toBe('PPP-AR');
    expect(instanceSubtitle(baseInst, 2)).toBe('WUH2 · WHU-SSR · PPP-AR');
  });
});
