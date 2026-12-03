import { describe, expect, it } from 'vitest';
import {
  formatSatelliteProducts,
  satelliteDiagnosticCounts,
  satelliteStatusNames,
  type Satellite,
} from '../src/services/satellites';

describe('RTK vs PPP vs SPP satellite diagnostics separation', () => {
  it('does not expose PPP OC/OSB/ATMO product flags on RTK snapshots', () => {
    const rtkSats: Satellite[] = [
      {
        prn: 'G01',
        system: 'GPS',
        azimuth: 45,
        elevation: 62,
        used: true,
        fixed: true,
        hasOC: null,
        hasPhaseBias: null,
        hasIono: null,
        hasBase: true,
        status: 'fixed',
        signals: [{ slot: 0, band: 'L1', signal: '1C', cn0: 46, used: true }],
      },
      {
        prn: 'C19',
        system: 'BDS',
        azimuth: 180,
        elevation: 28,
        used: false,
        fixed: false,
        hasOC: null,
        hasPhaseBias: null,
        hasIono: null,
        hasBase: false,
        status: 'no_base',
        signals: [{ slot: 0, band: 'B1I', signal: '2I', cn0: 40, used: false }],
      },
    ];
    const counts = satelliteDiagnosticCounts(rtkSats);
    expect(counts.hasDiagnostics).toBe(true);
    expect(counts.hasProducts).toBe(false);
    expect(counts.hasBaseInfo).toBe(true);
    expect(counts.common).toBe(1);
    expect(counts.fixed).toBe(1);
    expect(satelliteStatusNames.no_base).toBe('未参与 · 无基站共视');
  });

  it('tracks OC | OSB | ATMO tiers cleanly on PPP-RTK snapshots', () => {
    const pppSats: Satellite[] = [
      {
        prn: 'E11',
        system: 'GAL',
        azimuth: 120,
        elevation: 55,
        used: true,
        fixed: true,
        hasOC: true,
        hasPhaseBias: true,
        hasIono: true,
        hasBase: null,
        status: 'fixed',
        signals: [],
      },
    ];
    const counts = satelliteDiagnosticCounts(pppSats);
    expect(counts.hasProducts).toBe(true);
    expect(counts.hasBaseInfo).toBe(false);
    expect(formatSatelliteProducts(pppSats[0])).toBe('OC | OSB | ATMO');
  });
});
