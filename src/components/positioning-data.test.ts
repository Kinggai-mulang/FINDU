import { describe, it, expect } from 'vitest';
import type { Epoch, RealtimeMetrics } from '../../contracts';
import { epochXyz, extractPositionEvents, projectEpochs, positionTooltip } from './positioning-data';
const epoch: Epoch = {
  time: '2026-10-18T04:31:07.000Z',
  e: 99,
  n: 98,
  u: 97,
  x: 6378137,
  y: 0,
  z: 0,
  solution: 'FIX',
  satellites: 20,
};
describe('display origin and positioning labels', () => {
  it('reprojects original XYZ, leaves source coordinates and statistics inputs untouched', () => {
    const source = [epoch, { ...epoch, x: 6378138, y: 2, z: 3 }];
    const values = projectEpochs(source, [6378137, 0, 0]);
    expect(values.map((e) => [e.e, e.n, e.u])).toEqual([
      [0, 0, 0],
      [2, 3, 1],
    ]);
    expect(source.map((e) => e.e)).toEqual([99, 99]);
    expect(projectEpochs(source, null)).toBe(source);
    expect(projectEpochs(source, [6378138, 2, 3])[1]).toMatchObject({ e: 0, n: 0, u: 0 });
  });
  it('rejects missing, nonfinite and zero XYZ; does not mix coordinate frames', () => {
    expect(epochXyz({ ...epoch, x: undefined })).toBeNull();
    expect(epochXyz({ ...epoch, y: NaN })).toBeNull();
    expect(epochXyz({ ...epoch, x: 0, y: 0, z: 0 })).toBeNull();
    expect(projectEpochs([epoch, { ...epoch, x: undefined }], [6378137, 0, 0])).toHaveLength(1);
  });
  it('labels all overlay directions, deduplicates state boundary segments and escapes filenames', () => {
    const values = ['E', 'N', 'U'].map((axis, i) => ({ value: [0, i, 'FLOAT', epoch.time, axis, '<unsafe>', 'a'] }));
    const text = positionTooltip(
      [...values, values[0], { value: [null, null, 'FIX', epoch.time, 'E', 'b', 'b'] }],
      false,
    );
    expect(text).toContain('E <b>0.0000 m');
    expect(text).toContain('N <b>1.0000 m');
    expect(text).toContain('U <b>2.0000 m');
    expect(text).toContain('&lt;unsafe&gt;');
    expect(text.match(/FLOAT/g)).toHaveLength(3);
    expect(text).not.toContain('null');
    expect(positionTooltip(values[0], true)).toContain('E 0.0000 m · N 0.0000 m');
  });

  it('distributes cycle-slip markers across a full 24h log instead of clustering at the start and preserves late transitions', () => {
    const startMs = Date.parse('2026-11-28T00:00:00.000Z');
    const rows: RealtimeMetrics[] = [];
    // 24 hours at 30 s spacing (2880 epochs), with SlS=3 every 5 minutes (288 slips) + late unfix/refix at hour 20
    for (let i = 0; i < 2880; i++) {
      const tMs = startMs + i * 30_000;
      const inOutage = i >= 2400 && i < 2410;
      const isSlip = i > 0 && i % 10 === 0 && !inOutage;
      rows.push({
        time: new Date(tMs).toISOString(),
        solution: inOutage ? 'FLOAT' : 'FIX',
        Q: inOutage ? 6 : 7,
        SlS: isSlip ? (i % 60 === 0 ? 5 : 2) : 0,
        FltR: i === 1800 ? 1 : 0,
      });
    }

    const events = extractPositionEvents([{ diagnostics: rows }], ['A']);
    expect(events.length).toBeLessThanOrEqual(40);
    expect(events.length).toBeGreaterThanOrEqual(20);

    // Late critical events (hour 15 reset, hour 20 unfix + fix) must never be starved by early slips
    expect(events.some((e) => e.kind === 'reset')).toBe(true);
    expect(events.some((e) => e.kind === 'unfix')).toBe(true);
    expect(events.some((e) => e.kind === 'fix')).toBe(true);

    // Markers must span first, middle, and final thirds of the 24h timeline (never bunched at front)
    const span = 2880 * 30_000;
    const early = events.filter((e) => e.timeMs < startMs + span / 3).length;
    const mid = events.filter((e) => e.timeMs >= startMs + span / 3 && e.timeMs < startMs + (2 * span) / 3).length;
    const late = events.filter((e) => e.timeMs >= startMs + (2 * span) / 3).length;
    expect(early).toBeGreaterThan(3);
    expect(mid).toBeGreaterThan(3);
    expect(late).toBeGreaterThan(3);

    // Filtering out 'slip' keeps only state transitions
    const onlyTransitions = extractPositionEvents(
      [{ diagnostics: rows }],
      ['A'],
      undefined,
      new Set(['reset', 'fix', 'unfix']),
    );
    expect(onlyTransitions.every((e) => e.kind !== 'slip')).toBe(true);
    expect(onlyTransitions).toHaveLength(3);
  });
});
