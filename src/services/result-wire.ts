import type { ResultSet } from '../../contracts';

/**
 * Decoder for the binary result transfer written by `src-tauri/src/wire.rs` (`import_analysis`, `open_analysis`,
 * `native_result`). Rows come back as the same plain objects the former JSON produced, with the same key order,
 * so analysis code is unchanged. Layout and the lossless rules are documented in wire.rs.
 *
 * Building ~340 000 row objects for two 47 h results takes a few hundred milliseconds per result, so the work is
 * time-sliced: the page keeps painting and handling input while a long result loads. In addition, the underlying
 * TypedArray columns are indexed in a side WeakMap so charts and timestamps read binary columns directly without
 * re-parsing ISO strings or chasing object properties.
 */
type Column = {
  name: string;
  kind: 'i16' | 'i32' | 'f32' | 'f64' | 'time' | 'text' | 'json';
  offset?: number;
  scale?: number;
  labels?: string[];
  values?: unknown[];
};
type Table = { rows: number; columns: Column[] };
type Header = { results: { meta: Omit<ResultSet, 'config'>; epochs: Table; diagnostics: Table }[] };
type Row = Record<string, unknown>;

/** Same table as POW10 in wire.rs: exact powers of ten, so code / 10^scale is bit-identical on both sides. */
const POW10 = [1, 10, 100, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9];
const CHUNK_ROWS = 4096;
const SLICE_MS = 14;

const PAD2 = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'));
const PAD3 = Array.from({ length: 1000 }, (_, i) => String(i).padStart(3, '0'));

/** Fast, exact ISO-8601 UTC formatter that caches the YYYY-MM-DDT prefix per UTC day. */
function makeFastIsoFormatter() {
  let cachedDay = NaN;
  let dayPrefix = '';
  return (ms: number): string => {
    if (ms < 0 || ms > 8.64e15 || !Number.isInteger(ms)) return new Date(ms).toISOString();
    const day = Math.floor(ms / 86_400_000);
    if (day !== cachedDay) {
      cachedDay = day;
      dayPrefix = new Date(day * 86_400_000).toISOString().slice(0, 11);
    }
    let rem = ms - day * 86_400_000;
    const hh = (rem / 3_600_000) | 0;
    rem -= hh * 3_600_000;
    const mm = (rem / 60_000) | 0;
    rem -= mm * 60_000;
    const ss = (rem / 1000) | 0;
    const sss = rem - ss * 1000;
    return `${dayPrefix}${PAD2[hh]}:${PAD2[mm]}:${PAD2[ss]}.${PAD3[sss]}Z`;
  };
}

export type NumericWireColumn =
  | { kind: 'int'; codes: Int16Array | Int32Array; nil: number; scale: number }
  | { kind: 'float'; values: Float32Array | Float64Array };

export interface ColumnStore {
  rows: number;
  timeMs?: Float64Array;
  numeric: Map<string, NumericWireColumn>;
}

const columnStores = new WeakMap<readonly object[], ColumnStore>();

export function getColumnStore(rows: readonly object[]): ColumnStore | undefined {
  return columnStores.get(rows);
}

export function shareColumnStore(
  source: readonly object[],
  target: readonly object[],
  excludeKeys?: ReadonlySet<string>,
): void {
  const hit = columnStores.get(source);
  if (!hit || hit.rows !== target.length) return;
  if (!excludeKeys?.size) {
    columnStores.set(target, hit);
    return;
  }
  const numeric = new Map<string, NumericWireColumn>();
  for (const [k, col] of hit.numeric) {
    if (!excludeKeys.has(k)) numeric.set(k, col);
  }
  columnStores.set(target, { rows: hit.rows, timeMs: hit.timeMs, numeric });
}

export async function decodeResults(buffer: ArrayBuffer): Promise<Omit<ResultSet, 'config'>[]> {
  const headerLength = new DataView(buffer).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, headerLength))) as Header;
  const base = Math.ceil((4 + headerLength) / 8) * 8;
  const results: Omit<ResultSet, 'config'>[] = [];
  for (const r of header.results) {
    const epochs = await rows(buffer, base, r.epochs);
    const diagnostics = await rows(buffer, base, r.diagnostics);
    results.push({
      ...r.meta,
      epochs: epochs as unknown as ResultSet['epochs'],
      diagnostics: diagnostics as unknown as ResultSet['diagnostics'],
    });
  }
  return results;
}

/** Writes rows `from..to` of one column into prebuilt row objects, and records zero-copy TypedArray views. */
function fill(
  buffer: ArrayBuffer,
  base: number,
  n: number,
  c: Column,
  store: ColumnStore,
): (out: Row[], from: number, to: number) => void {
  const name = c.name;
  const at = base + (c.offset ?? 0);
  switch (c.kind) {
    case 'i16':
    case 'i32': {
      const codes = c.kind === 'i16' ? new Int16Array(buffer, at, n) : new Int32Array(buffer, at, n);
      const nil = c.kind === 'i16' ? -0x8000 : -0x80000000;
      const scale = POW10[c.scale ?? 0];
      store.numeric.set(name, { kind: 'int', codes, nil, scale });
      return (out, from, to) => {
        for (let i = from; i < to; i++) out[i][name] = codes[i] === nil ? null : codes[i] / scale;
      };
    }
    case 'f32':
    case 'f64': {
      const values = c.kind === 'f32' ? new Float32Array(buffer, at, n) : new Float64Array(buffer, at, n);
      store.numeric.set(name, { kind: 'float', values });
      return (out, from, to) => {
        for (let i = from; i < to; i++) out[i][name] = Number.isNaN(values[i]) ? null : values[i];
      };
    }
    case 'time': {
      const ms = new Float64Array(buffer, at, n);
      if (name === 'time') store.timeMs = ms;
      const toIso = makeFastIsoFormatter();
      return (out, from, to) => {
        for (let i = from; i < to; i++) out[i][name] = Number.isNaN(ms[i]) ? null : toIso(ms[i]);
      };
    }
    case 'text': {
      const codes = new Uint16Array(buffer, at, n);
      const labels = c.labels ?? [];
      return (out, from, to) => {
        for (let i = from; i < to; i++) out[i][name] = codes[i] === 0xffff ? null : labels[codes[i]];
      };
    }
    default: {
      const values = c.values ?? [];
      return (out, from, to) => {
        for (let i = from; i < to; i++) out[i][name] = values[i];
      };
    }
  }
}

async function rows(buffer: ArrayBuffer, base: number, table: Table): Promise<Row[]> {
  const n = table.rows;
  const store: ColumnStore = { rows: n, numeric: new Map() };
  const fills = table.columns.map((c) => fill(buffer, base, n, c, store));
  // Rows are copied from one template whose fields already hold numbers and null, so every row shares a single
  // fast-mode hidden class. Adding the keys one by one would turn each row into a dictionary (~3× the memory).
  const template: Row = {};
  for (const value of [0, 0.5, null]) for (const c of table.columns) template[c.name] = value;
  const out = new Array<Row>(n);
  let slice = performance.now();
  for (let from = 0; from < n; from += CHUNK_ROWS) {
    const to = Math.min(n, from + CHUNK_ROWS);
    for (let i = from; i < to; i++) out[i] = { ...template };
    for (const f of fills) f(out, from, to);
    if (performance.now() - slice > SLICE_MS) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      slice = performance.now();
    }
  }
  columnStores.set(out, store);
  return out;
}
