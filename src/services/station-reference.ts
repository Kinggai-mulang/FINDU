import { useEffect, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { StationCatalog, StationInfo } from '../../contracts/products';
import { isDesktop } from './files';
import { readStored, writeStored } from './storage';

export interface SinexStation {
  code: string;
  domes: string;
  soln: string;
  epoch: string;
  xyz: [number, number, number];
}

export interface SinexCatalog {
  fileName: string;
  count: number;
  stations: Record<string, SinexStation>;
}

export interface MatchedStationReference {
  code: string;
  id: string;
  countryName?: string;
  xyz: [number, number, number];
  source: 'sinex' | 'igs_catalog';
  sourceLabel: string;
}

const RESERVED_CODES = new Set([
  'ROVE',
  'BASE',
  'POST',
  'TEST',
  'LIVE',
  'SOLN',
  'AUTO',
  'NONE',
  'USER',
  'DATA',
  'FILE',
  'LOGS',
  'GNSS',
  'RTCM',
  'SP3C',
]);

const STORAGE_KEY = 'sinexReferenceCatalog';

interface StoreState {
  igsStations: StationInfo[];
  sinex: SinexCatalog | null;
  loaded: boolean;
}

let state: StoreState = {
  igsStations: [],
  sinex: readStored<SinexCatalog | null>(STORAGE_KEY, null),
  loaded: false,
};
let loadingPromise: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((fn) => fn());
}

export function setStationCatalogForTest(stations: StationInfo[], sinex: SinexCatalog | null = null) {
  state = { igsStations: stations, sinex, loaded: true };
  emit();
}

export async function ensureStationCatalogLoaded(): Promise<StationInfo[]> {
  if (state.loaded || !isDesktop()) return state.igsStations;
  if (!loadingPromise) {
    loadingPromise = invoke<StationCatalog>('product_station_catalog')
      .then((cat) => {
        if (Array.isArray(cat?.stations)) {
          state = { ...state, igsStations: cat.stations, loaded: true };
          emit();
        }
      })
      .catch(() => {
        state = { ...state, loaded: true };
      })
      .finally(() => {
        loadingPromise = null;
      });
  }
  await loadingPromise;
  return state.igsStations;
}

export async function loadSinexReferenceFile(path: string): Promise<SinexCatalog> {
  const catalog = await invoke<SinexCatalog>('import_sinex', { path });
  state = { ...state, sinex: catalog };
  try {
    writeStored(STORAGE_KEY, catalog);
  } catch {
    // Keep in memory for current session if storage quota is full.
  }
  emit();
  return catalog;
}

export function clearSinexReference() {
  state = { ...state, sinex: null };
  try {
    writeStored(STORAGE_KEY, null);
  } catch {
    // Ignore storage error.
  }
  emit();
}

export function useStationReferenceStore() {
  const snap = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => state,
  );
  useEffect(() => {
    if (!snap.loaded && isDesktop()) void ensureStationCatalogLoaded();
  }, [snap.loaded]);
  return snap;
}

export function formatReferenceXyz(xyz: readonly number[], decimals = 4): string {
  return xyz.map((v) => Number(v).toFixed(decimals)).join(', ');
}

function validEarthXyz(xyz: number[] | undefined): xyz is [number, number, number] {
  return (
    Array.isArray(xyz) &&
    xyz.length === 3 &&
    xyz.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
    Math.hypot(xyz[0], xyz[1], xyz[2]) > 5e6
  );
}

/**
 * Extract candidate 9-char IGS monument IDs and 4-char station codes from station/result/file names,
 * then match against imported SINEX coordinates first (mm-level truth) and built-in IGS station table second.
 */
export function matchStationReference(
  hints: (string | undefined | null)[],
  igsStations: StationInfo[],
  sinex: SinexCatalog | null,
): MatchedStationReference | null {
  if (!igsStations.length && !sinex) return null;

  const byId9 = new Map<string, StationInfo>();
  const byCode4 = new Map<string, StationInfo>();
  for (const s of igsStations) {
    if (s.id) byId9.set(s.id.toUpperCase(), s);
    if (s.code && !byCode4.has(s.code.toUpperCase())) byCode4.set(s.code.toUpperCase(), s);
  }

  const resolveByCode = (code4: string, id9?: string): MatchedStationReference | null => {
    const upper4 = code4.toUpperCase();
    if (RESERVED_CODES.has(upper4)) return null;
    const igs = (id9 ? byId9.get(id9.toUpperCase()) : undefined) ?? byCode4.get(upper4);
    const snx = sinex?.stations?.[upper4];
    if (snx && validEarthXyz(snx.xyz)) {
      return {
        code: upper4,
        id: igs?.id ?? id9?.toUpperCase() ?? upper4,
        countryName: igs?.countryName,
        xyz: snx.xyz,
        source: 'sinex',
        sourceLabel: `SINEX 真值 (${sinex!.fileName})`,
      };
    }
    if (igs && validEarthXyz(igs.xyz)) {
      return {
        code: upper4,
        id: igs.id,
        countryName: igs.countryName,
        xyz: igs.xyz,
        source: 'igs_catalog',
        sourceLabel: 'IGS 站表近似坐标',
      };
    }
    return null;
  };

  for (const raw of hints) {
    if (!raw) continue;
    const base = raw.split(/[/\\]/).pop() ?? raw;
    // 1. Standard 9-char RINEX 3 / RTCM mountpoint monument ID (e.g. WUH200CHN, 01_WUH200CHN_2026-11-28, WUH200CHN0)
    const m9 = base.match(/(?:^|[^A-Z0-9])([A-Z0-9]{4}\d{2}[A-Z]{3})\d?(?:[^A-Z0-9]|$)/i);
    if (m9) {
      const id9 = m9[1].toUpperCase();
      const found = resolveByCode(id9.slice(0, 4), id9);
      if (found) return found;
    }
    // 2. RINEX 2 8-char naming (e.g. wuh23320.26o, 01_wuh23320)
    const mRnx2 = base.match(/(?:^|^(?:\d+_)|[^A-Z0-9])([A-Z0-9]{4})\d{3}[0A-X](?:[_.-]|$)/i);
    if (mRnx2) {
      const found = resolveByCode(mRnx2[1]);
      if (found) return found;
    }
    // 3. Explicit 4-char station code token (e.g. "WUH2", "01_WUH2_WHU", "WUH2 · abc123")
    const cleaned = base.replace(/^\d+_/, '');
    const m4 = cleaned.match(/^([A-Z0-9]{4})(?:$|[_\s·.-])/i);
    if (m4) {
      const found = resolveByCode(m4[1]);
      if (found) return found;
    }
  }
  return null;
}
