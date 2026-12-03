import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeResults, getColumnStore } from '../src/services/result-wire';
import { chartColumns, rowTimes } from '../src/diagnostics';

// Bytes and expected JSON are written by `wire::tests::page_fixture_is_current` in src-tauri/src/wire.rs.
const fixture = (name: string) => new URL(`./fixtures/${name}`, import.meta.url);

describe('binary result transfer', () => {
  it('decodes every column kind into the rows the JSON transfer produced', async () => {
    const bytes = readFileSync(fixture('result-wire.bin'));
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const expected = JSON.parse(readFileSync(fixture('result-wire.json'), 'utf8'));
    const decoded = await decodeResults(buffer);
    expect(decoded).toStrictEqual(expected);
    // Bit-exact, including the sign of zero, and the key order of the former JSON rows.
    expect(Object.is(decoded[0].diagnostics![0].ZWDUCor, -0)).toBe(true);
    expect(Object.keys(decoded[0].diagnostics![0])).toEqual(Object.keys(expected[0].diagnostics[0]));
    expect(Object.keys(decoded[0].epochs[0])).toEqual(Object.keys(expected[0].epochs[0]));

    // Zero-copy column store accelerates rowTimes and chartColumns while matching JSON fallback identically.
    const diag = decoded[0].diagnostics!;
    const store = getColumnStore(diag);
    expect(store).toBeDefined();
    expect(store?.timeMs).toBeInstanceOf(Float64Array);
    expect(Array.from(rowTimes(diag).times)).toEqual(
      expected[0].diagnostics.map((m: { time: string }) => Date.parse(m.time)),
    );
    expect(chartColumns(diag, 'ZWD', 1000)).toEqual(chartColumns(expected[0].diagnostics, 'ZWD', 1000));
  });
});
