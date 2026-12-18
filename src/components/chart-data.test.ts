import { describe, it, expect } from 'vitest';
import { coloredData, equalExtent, solutionColor } from './chart-data';
import type { Epoch } from '../../contracts';
const epoch = (solution: Epoch['solution'], e = 0, n = 0): Epoch => ({
  time: '2026-10-17T00:00:00Z',
  e,
  n,
  u: 0,
  solution,
  satellites: 12,
});
describe('positioning charts', () => {
  it('groups FIX and HOLD without merging the original quality or leaking adjacent non-fixed epochs', () => {
    expect(solutionColor('FIX')).toBe(solutionColor('HOLD'));
    expect(solutionColor('FLOAT')).not.toBe(solutionColor('FIX'));
    const epochs = [
      epoch('FLOAT', 12, 9),
      epoch('FIX', 0.01, -0.02),
      epoch('FLOAT', -8, 6),
      epoch('HOLD', 0.02, 0.01),
      epoch('CODE', 25, -15),
    ];
    const data = coloredData(epochs, ['FIX', 'HOLD'], (e) => [e.e, e.n]);
    expect(data[0][0]).toBeNull();
    expect(data[0][1]).toBeNull();
    expect(data[1][0]).toBe(0.01);
    expect(data[1][2]).toBe('FIX');
    expect(data[2][0]).toBeNull();
    expect(data[2][1]).toBeNull();
    expect(data[3][0]).toBe(0.02);
    expect(data[3][2]).toBe('HOLD');
    expect(data[4][0]).toBeNull();
  });
  it('uses equal metres per pixel for a non-square EN plot and ignores NaN coordinates', () => {
    const bounds = equalExtent(
      [epoch('FIX', -2, -1), epoch('FLOAT', Number.NaN, Number.NaN), epoch('FIX', 2, 5)],
      900,
      300,
    );
    expect((bounds.maxX - bounds.minX) / 900).toBeCloseTo((bounds.maxY - bounds.minY) / 300, 12);
    expect(bounds.minX).toBeLessThan(-2);
    expect(bounds.maxY).toBeGreaterThan(5);
    expect(equalExtent([epoch('NONE', Number.NaN, Number.NaN)], 900, 300)).toEqual({
      minX: -1,
      maxX: 1,
      minY: -1,
      maxY: 1,
    });
  });
});
