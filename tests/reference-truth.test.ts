import { describe, expect, it } from 'vitest';
import type { Epoch, ResultSet } from '../contracts';
import { buildAnalysis } from '../src/analysis';
import { blhDegToEcef, tryParseBlhToEcef } from '../src/services/reference-truth';

function makeResult(epochs: Epoch[]): ResultSet {
  return {
    id: 'r1',
    name: 'ROVE_KIN',
    station: 'CAR',
    source: 'ipspos',
    epochs,
    config: {
      schemaVersion: 1,
      name: 'ROVE_KIN',
      mode: 'RTK',
      systems: ['GPS', 'BDS'],
      elevationDeg: 10,
      intervalSec: 0.2,
      productPath: '',
    },
  };
}

describe('Dynamic kinematic reference truth analysis integration', () => {
  it('preserves per-epoch dynamic ENU, skips unmatched NaN epochs in RMS/extent, and computes convergence across rate mismatch', () => {
    // Simulate a 5 Hz rover (0.2s step) evaluated against a 1 Hz truth in Exact mode:
    // Every 5th epoch has true dynamic error (0.02, 0.03, 0.04)m; intermediate sub-epochs are NaN (unmatched).
    const baseMs = Date.parse('2023-12-26T01:25:29.000Z');
    const epochs: Epoch[] = [];
    for (let i = 0; i < 65; i++) {
      const tSec = i * 0.2;
      const matched = i % 5 === 0;
      epochs.push({
        time: new Date(baseMs + Math.round(tSec * 1000)).toISOString(),
        gpsWeek: 2294,
        tow: 177947.0 + tSec,
        // Large moving ECEF coordinates so static single-point projection would yield tens of meters!
        x: 6378137.0,
        y: tSec * 15.0,
        z: 0.0,
        e: matched ? 0.03 : Number.NaN,
        n: matched ? 0.04 : Number.NaN,
        u: matched ? 0.05 : Number.NaN,
        satellites: 18,
        solution: 'FIX',
      });
    }

    const res = buildAnalysis([makeResult(epochs)], {
      window: {},
      cohort: 'own',
      baselineId: 'r1',
      reference: null,
      dynamicReference: true,
      motion: 'dynamic',
      horizontal: 0.1,
      vertical: 0.2,
      hold: 10,
    });

    const row = res.rows[0];
    // 13 matched 1 Hz epochs out of 65 total 5 Hz epochs — RMS must NOT be diluted by the 52 NaN epochs!
    expect(row.axes[0].n).toBe(13);
    expect(row.axes[0].rms).toBeCloseTo(0.03, 6);
    expect(row.axes[1].rms).toBeCloseTo(0.04, 6);
    expect(row.axes[2].rms).toBeCloseTo(0.05, 6);
    expect(row.horizontal.rms).toBeCloseTo(0.05, 6);

    // Extent must remain bounded around centimeters (not NaN or moving-trajectory meters!)
    expect(res.extent[0][0]).toBeGreaterThan(-0.1);
    expect(res.extent[0][1]).toBeLessThan(0.1);

    // Convergence must succeed after 10s of matched 1 Hz truth epochs even though intermediate 5 Hz epochs are NaN
    expect(row.convergence).toBe(epochs[0].time);
  });

  it('converts WGS-84 BLH (deg, deg, m) to ECEF XYZ and rejects ECEF or out-of-range inputs', () => {
    const eq = blhDegToEcef(0, 0, 0);
    expect(eq[0]).toBeCloseTo(6378137.0, 3);
    expect(eq[1]).toBeCloseTo(0, 6);
    expect(eq[2]).toBeCloseTo(0, 6);

    const pole = blhDegToEcef(90, 0, 100);
    expect(pole[0]).toBeCloseTo(0, 3);
    expect(pole[1]).toBeCloseTo(0, 3);
    expect(pole[2]).toBeCloseTo(6356752.314245 + 100, 2);

    const wuhan = tryParseBlhToEcef('30.5317, 114.3572, 28.5');
    expect(wuhan).not.toBeNull();
    expect(wuhan!.xyz[0]).toBeLessThan(-2_000_000);
    expect(wuhan!.xyz[1]).toBeGreaterThan(4_500_000);
    expect(wuhan!.xyz[2]).toBeGreaterThan(3_000_000);

    // Must not misinterpret ECEF coordinates as BLH
    expect(tryParseBlhToEcef('-2270777.12, 5007681.45, 3221423.88')).toBeNull();
    // Must reject invalid latitude or extreme height
    expect(tryParseBlhToEcef('95.0, 114.0, 20.0')).toBeNull();
    expect(tryParseBlhToEcef('30.0, 114.0, 5000000')).toBeNull();
  });
});
