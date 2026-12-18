/**
 * Typed IPC bridge and saved custom-column presets for dynamic kinematic reference truth.
 */
import { invoke } from '@tauri-apps/api/core';
import type {
  CustomTruthMapping,
  EvaluateTruthRequest,
  EvaluateTruthResponse,
  TruthFilePreview,
  TruthSourceConfig,
  TruthTrajectorySummary,
} from '../../contracts';
import { readStored, writeStored } from './storage';

export interface SavedCustomTruthPreset {
  id: string;
  name: string;
  mapping: CustomTruthMapping;
  createdAt: string;
}

const PRESETS_KEY = 'findu.customTruthPresets.v1';
const DOC_TRUTH_KEY = 'findu.postDocTruthMap.v1';

/** WGS-84 geodetic (lat_deg, lon_deg, h_ell_m) -> ECEF XYZ (meters). */
export function blhDegToEcef(latDeg: number, lonDeg: number, hEll: number): [number, number, number] {
  const a = 6378137.0;
  const f = 1 / 298.257223563;
  const e2 = f * (2 - f);
  const lat = (latDeg * Math.PI) / 180;
  const lon = (lonDeg * Math.PI) / 180;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const n = a / Math.sqrt(1 - e2 * sinLat * sinLat);
  return [(n + hEll) * cosLat * Math.cos(lon), (n + hEll) * cosLat * Math.sin(lon), (n * (1 - e2) + hEll) * sinLat];
}

/** Detect pasted BLH coordinates (`lat_deg, lon_deg, h_ell_m`) and convert to WGS-84 ECEF XYZ. */
export function tryParseBlhToEcef(
  text: string,
): { blh: [number, number, number]; xyz: [number, number, number] } | null {
  const nums = text
    .trim()
    .split(/[,，;\s]+/)
    .filter(Boolean)
    .map(Number);
  if (nums.length !== 3 || !nums.every(Number.isFinite)) return null;
  const [lat, lon, h] = nums;
  if (Math.hypot(lat, lon, h) >= 1e6) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 360 || Math.abs(h) > 100000) return null;
  return { blh: [lat, lon, h], xyz: blhDegToEcef(lat, lon, h) };
}

export function loadSavedDocTruthMap(): Record<string, TruthSourceConfig> {
  return readStored<Record<string, TruthSourceConfig>>(DOC_TRUTH_KEY, {});
}

export function saveDocTruthMap(map: Record<string, TruthSourceConfig>): void {
  // Keep map compact (at most 64 recent bindings).
  const entries = Object.entries(map);
  const trimmed = entries.length > 64 ? Object.fromEntries(entries.slice(-64)) : map;
  writeStored(DOC_TRUTH_KEY, trimmed);
}

export function listCustomTruthPresets(): SavedCustomTruthPreset[] {
  return readStored<SavedCustomTruthPreset[]>(PRESETS_KEY, []);
}

export function saveCustomTruthPreset(name: string, mapping: CustomTruthMapping): SavedCustomTruthPreset[] {
  const existing = listCustomTruthPresets();
  const cleanName = name.trim() || `自定义模板 ${existing.length + 1}`;
  const entry: SavedCustomTruthPreset = {
    id: `preset-${Date.now().toString(36)}`,
    name: cleanName,
    mapping,
    createdAt: new Date().toISOString(),
  };
  const next = [entry, ...existing.filter((p) => p.name !== cleanName)].slice(0, 12);
  writeStored(PRESETS_KEY, next);
  return next;
}

export function deleteCustomTruthPreset(id: string): SavedCustomTruthPreset[] {
  const next = listCustomTruthPresets().filter((p) => p.id !== id);
  writeStored(PRESETS_KEY, next);
  return next;
}

export const referenceTruthClient = {
  async preview(path: string): Promise<TruthFilePreview> {
    return invoke<TruthFilePreview>('preview_reference_truth', { path });
  },

  async load(source: TruthSourceConfig): Promise<TruthTrajectorySummary> {
    return invoke<TruthTrajectorySummary>('load_reference_truth', { source });
  },

  async evaluate(request: EvaluateTruthRequest): Promise<EvaluateTruthResponse> {
    return invoke<EvaluateTruthResponse>('evaluate_reference_truth', { request });
  },
};
