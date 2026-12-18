import { describe, it, expect } from 'vitest';
import {
  formatSatelliteProducts,
  formatSatSysLetters,
  formatSatSysOpt,
  parseSatSys,
  satelliteCounts,
  satelliteDiagnosticCounts,
  satelliteStatusNames,
  SATELLITE_SYSTEM_REGISTRY,
  type Satellite,
} from '../src/services/satellites';
import { normalizeRealtimeBooleans } from '../src/services/realtime-drafts';
const sat = (prn: string, used: boolean | null, bands: string[], extra: Partial<Satellite> = {}): Satellite => ({
  prn,
  system: prn[0] === 'G' ? 'GPS' : 'BDS',
  used,
  azimuth: null,
  elevation: null,
  signals: bands.map((band, slot) => ({ slot, band, signal: '1C', cn0: null, used })),
  ...extra,
});
describe('latest satellite counts', () => {
  it('counts unique PRNs and each band once, retaining missing geometry/CN0', () => {
    const count = satelliteCounts([
      sat('G01', true, ['L1', 'L1', 'L2']),
      sat('C01', null, ['B1I']),
      sat('G01', true, ['L1', 'L2']),
    ]);
    expect(count.total).toBe(2);
    expect(count.used).toBe(1);
    expect(count.unknown).toBe(1);
    expect(count.bands).toHaveLength(3);
    expect(count.bands.every((r) => r.count === 1)).toBe(true);
  });
  it('a new empty epoch clears counts instead of retaining disappeared satellites', () => {
    expect(satelliteCounts([])).toEqual({ total: 0, used: 0, unknown: 0, bands: [] });
  });
  it('summarizes per-satellite product and fixed diagnostic capabilities', () => {
    const diag = satelliteDiagnosticCounts([
      sat('G01', true, ['L1', 'L2'], { fixed: true, hasOC: true, hasPhaseBias: true, hasIono: true, status: 'fixed' }),
      sat('G02', true, ['L1', 'L2'], {
        fixed: false,
        hasOC: true,
        hasPhaseBias: true,
        hasIono: false,
        status: 'float',
      }),
      sat('C01', false, ['B1I'], {
        fixed: false,
        hasOC: false,
        hasPhaseBias: false,
        hasIono: false,
        status: 'no_product',
      }),
    ]);
    expect(diag).toEqual({
      hasDiagnostics: true,
      hasProducts: true,
      hasBaseInfo: false,
      fixed: 1,
      oc: 2,
      phaseBias: 2,
      iono: 1,
      common: 0,
    });
  });
  it('formats combined product tags as NONE or OC | OSB | ATMO and distinguishes SPP participation', () => {
    expect(formatSatelliteProducts(sat('G01', false, ['L1']))).toBe('NONE');
    expect(formatSatelliteProducts(sat('G02', true, ['L1'], { hasOC: true }))).toBe('OC');
    expect(formatSatelliteProducts(sat('G03', true, ['L1'], { hasOC: true, hasPhaseBias: true }))).toBe('OC | OSB');
    expect(formatSatelliteProducts(sat('G04', true, ['L1'], { hasOC: true, hasPhaseBias: true, hasIono: true }))).toBe(
      'OC | OSB | ATMO',
    );
    expect(satelliteStatusNames.spp).toBe('参与单点解 (SPP)');
    expect(satelliteStatusNames.low_elev).toBe('未参与 · 低高度角剔除');
  });
  it('normalizes numeric 1/0 boolean OPT fields into ON/OFF for realtime toggles', () => {
    const normalized = normalizeRealtimeBooleans({
      GNSS_bSSRCodeOSB: '1',
      GNSS_bOutputNMEA: '0',
      GNSS_bUsePPPAntenna: 'true',
      GNSS_PMode: '2',
    });
    expect(normalized).toEqual({
      GNSS_bSSRCodeOSB: 'ON',
      GNSS_bOutputNMEA: 'OFF',
      GNSS_bUsePPPAntenna: 'ON',
      GNSS_PMode: '2',
    });
  });
  it('supports QZSS and reserves GLONASS in the unified satellite registry', () => {
    expect(SATELLITE_SYSTEM_REGISTRY.find((s) => s.key === 'QZSS')?.engineSupported).toBe(true);
    expect(SATELLITE_SYSTEM_REGISTRY.find((s) => s.key === 'GLO')?.engineSupported).toBe(false);
    expect(parseSatSys('SYSGPS|SYSGAL|SYSBDS|SYSQZS')).toEqual(['GPS', 'BDS', 'GAL', 'QZSS']);
    expect(parseSatSys('G,E,C,J,R')).toEqual(['GPS', 'BDS', 'GAL', 'QZSS', 'GLO']);
    expect(formatSatSysOpt(['GPS', 'QZSS'])).toBe('SYSGPS|SYSQZS');
    expect(formatSatSysLetters(['GPS', 'BDS', 'GAL', 'QZSS'])).toBe('G,C,E,J');
  });
});
