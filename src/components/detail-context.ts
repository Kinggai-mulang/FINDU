import { createContext, useContext } from 'react';

/**
 * Display detail for long series. `auto` thins series above FULL_DETAIL_LIMIT points per pixel column;
 * `all` draws every epoch. Only drawing is affected: statistics, events and exports always use every epoch.
 */
export type Detail = 'auto' | 'all';
export const DetailContext = createContext<Detail>('auto');
export const useDetail = () => useContext(DetailContext);

/**
 * Lightweight time-crosshair pub/sub bus. Broadcasts hovered UTC milliseconds to sibling time charts so they
 * draw a 1 px vertical hairline without popping up floating tooltip boxes that block nearby curves.
 */
export class CrosshairBus {
  enabled = false;
  private subs = new Set<(timeMs: number | null, sourceId: symbol) => void>();

  constructor(initialEnabled = false) {
    this.enabled = initialEnabled;
  }

  subscribe(fn: (timeMs: number | null, sourceId: symbol) => void) {
    this.subs.add(fn);
    return () => {
      this.subs.delete(fn);
    };
  }

  setEnabled(next: boolean) {
    this.enabled = next;
    if (!next) {
      const clearId = Symbol();
      for (const fn of this.subs) fn(null, clearId);
    }
  }

  emit(timeMs: number | null, sourceId: symbol) {
    if (!this.enabled && timeMs !== null) return;
    for (const fn of this.subs) fn(timeMs, sourceId);
  }
}

export const CrosshairContext = createContext<CrosshairBus | null>(null);
export const useCrosshairBus = () => useContext(CrosshairContext);
