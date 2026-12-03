import type { Epoch, RealtimeMetrics } from '../../contracts';
import { enu } from '../analysis';
import { rowTimes } from '../diagnostics';
import { eventMarkerColors } from './chart-theme';

export type Xyz = [number, number, number];
export function epochXyz(e: Epoch): Xyz | null {
  const xyz = [e.x, e.y, e.z];
  return xyz.every((v) => typeof v === 'number' && Number.isFinite(v)) && Math.hypot(...(xyz as number[])) > 1e6
    ? (xyz as Xyz)
    : null;
}
/** Display-only projection. Missing XYZ must never silently retain another origin. */
export function projectEpochs(epochs: Epoch[], origin: Xyz | null): Epoch[] {
  if (!origin) return epochs;
  return epochs.flatMap((e) => {
    const xyz = epochXyz(e);
    if (!xyz) return [];
    const [east, north, up] = enu(xyz, origin);
    return [{ ...e, e: east, n: north, u: up }];
  });
}
const escape = (v: unknown) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
export function positionTooltip(params: unknown, trajectory: boolean): string {
  const items = (Array.isArray(params) ? params : [params]) as { value?: unknown[]; marker?: string }[];
  const seen = new Set<string>();
  const rows = items.flatMap((p) => {
    const d = p.value;
    if (!Array.isArray(d) || typeof d[0] !== 'number' || typeof d[1] !== 'number') return [];
    const key = `${d[6]}:${d[4]}:${d[3]}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const value = trajectory
      ? `E ${Number(d[0]).toFixed(4)} m · N ${Number(d[1]).toFixed(4)} m`
      : `${escape(d[4])} <b>${Number(d[1]).toFixed(4)} m</b>`;
    return [`${escape(d[5])} · ${value} · ${escape(d[2])}`];
  });
  return `${escape(items.find((p) => Array.isArray(p.value))?.value?.[3])} UTC<br/>${rows.join('<br/>')}`;
}

export type PositionEventKind = 'reset' | 'fix' | 'unfix' | 'slip';

export type PositionEvent = {
  timeMs: number;
  kind: PositionEventKind;
  color: string;
  shortTag: string;
  priority: number;
  magnitude: number;
};

function selectAcrossTimeline(
  events: PositionEvent[],
  budget: number,
  minTime: number,
  maxTime: number,
  minGapMs: number,
  occupiedTimes: number[] = [],
): PositionEvent[] {
  if (budget <= 0 || !events.length) return [];
  const span = Math.max(1, maxTime - minTime);
  const bucketCount = Math.max(1, budget);
  const buckets: PositionEvent[][] = Array.from({ length: bucketCount }, () => []);
  for (const ev of events) {
    const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor(((ev.timeMs - minTime) / span) * bucketCount)));
    buckets[idx].push(ev);
  }
  for (const b of buckets) {
    b.sort((a, c) => c.priority - a.priority || c.magnitude - a.magnitude || a.timeMs - c.timeMs);
  }

  const chosen: PositionEvent[] = [];
  const allOccupied = [...occupiedTimes];
  const canPlace = (t: number, gap: number) => allOccupied.every((other) => Math.abs(other - t) >= gap);

  // Pass 1: At most one top event per time bucket across the entire timeline so events never bunch at start.
  for (const b of buckets) {
    if (chosen.length >= budget) break;
    const candidate = b.find((ev) => canPlace(ev.timeMs, minGapMs));
    if (candidate) {
      chosen.push(candidate);
      allOccupied.push(candidate.timeMs);
    }
  }

  // Pass 2: Fill remaining budget from leftover high-magnitude events that still respect visual spacing.
  if (chosen.length < budget) {
    const chosenSet = new Set(chosen);
    const leftovers = events
      .filter((ev) => !chosenSet.has(ev))
      .sort((a, c) => c.priority - a.priority || c.magnitude - a.magnitude || a.timeMs - c.timeMs);
    for (const ev of leftovers) {
      if (chosen.length >= budget) break;
      if (canPlace(ev.timeMs, minGapMs)) {
        chosen.push(ev);
        allOccupied.push(ev.timeMs);
      }
    }
  }

  return chosen.sort((a, b) => a.timeMs - b.timeMs);
}

/**
 * Extract positioning state & cycle-slip markers across `[timeDomain.start, timeDomain.end]`.
 * Critical transitions (filter reset, fix entry/exit) take priority; cycle-slip bursts are bucketed
 * evenly across the visible timeline so long logs never cluster all markers at the beginning.
 */
export function extractPositionEvents(
  datasets: { diagnostics?: RealtimeMetrics[] }[],
  shortNames: string[],
  timeDomain?: { start?: number; end?: number },
  enabledKinds?: ReadonlySet<PositionEventKind>,
  maxTotal = 40,
): PositionEvent[] {
  const multi = datasets.length > 1;
  const critical: PositionEvent[] = [];
  const slips: PositionEvent[] = [];
  let minTime = Infinity;
  let maxTime = -Infinity;

  datasets.forEach((d, di) => {
    const rows = d.diagnostics;
    if (!rows?.length) return;
    const { times } = rowTimes(rows);
    const prefix = multi ? `${shortNames[di] ?? `#${di + 1}`}·` : '';
    let prevFixed: boolean | null = null;
    let lastSlipMs = -Infinity;

    for (let i = 0; i < rows.length; i++) {
      const t = times[i];
      if (!Number.isFinite(t)) continue;
      if (
        (timeDomain?.start !== undefined && t < timeDomain.start) ||
        (timeDomain?.end !== undefined && t > timeDomain.end)
      ) {
        continue;
      }
      const m = rows[i];
      const isValidSol = typeof m.Q === 'number' ? m.Q > 0 : m.solution !== 'NONE';
      if (!isValidSol) continue;

      if (t < minTime) minTime = t;
      if (t > maxTime) maxTime = t;

      const isFixed = m.solution === 'FIX' || m.solution === 'HOLD' || m.Q === 7 || m.Q === 8;
      if (typeof m.FltR === 'number' && m.FltR > 0) {
        if (!enabledKinds || enabledKinds.has('reset')) {
          critical.push({
            timeMs: t,
            kind: 'reset',
            color: eventMarkerColors.reset,
            shortTag: `${prefix}重置`,
            priority: 400,
            magnitude: m.FltR,
          });
        }
      } else if (prevFixed === false && isFixed) {
        if (!enabledKinds || enabledKinds.has('fix')) {
          critical.push({
            timeMs: t,
            kind: 'fix',
            color: eventMarkerColors.fix,
            shortTag: `${prefix}固定`,
            priority: 300,
            magnitude: 1,
          });
        }
      } else if (prevFixed === true && !isFixed) {
        if (!enabledKinds || enabledKinds.has('unfix')) {
          critical.push({
            timeMs: t,
            kind: 'unfix',
            color: eventMarkerColors.unfix,
            shortTag: `${prefix}失固`,
            priority: 320,
            magnitude: 1,
          });
        }
      } else if (prevFixed !== null && typeof m.SlS === 'number' && m.SlS > 0 && t - lastSlipMs >= 15_000) {
        lastSlipMs = t;
        if (!enabledKinds || enabledKinds.has('slip')) {
          slips.push({
            timeMs: t,
            kind: 'slip',
            color: eventMarkerColors.slip,
            shortTag: `${prefix}周跳(${m.SlS})`,
            priority: 100 + Math.min(99, m.SlS),
            magnitude: m.SlS,
          });
        }
      }
      prevFixed = isFixed;
    }
  });

  if (!Number.isFinite(minTime) || !Number.isFinite(maxTime)) return [];
  const winStart = timeDomain?.start ?? minTime;
  const winEnd = Math.max(winStart + 1, timeDomain?.end ?? maxTime);
  const spanMs = winEnd - winStart;

  const pickedCritical =
    critical.length <= maxTotal
      ? [...critical].sort((a, b) => a.timeMs - b.timeMs)
      : selectAcrossTimeline(critical, maxTotal, winStart, winEnd, Math.max(2_000, spanMs / 180));

  const slipBudget = Math.max(0, maxTotal - pickedCritical.length);
  if (!slipBudget || !slips.length) return pickedCritical;

  // Enforce ~1.25% chart-width spacing on cycle-slip lines so dense multi-hour logs never form a solid block.
  const slipMinGapMs = Math.max(15_000, spanMs / 80);
  const pickedSlips = selectAcrossTimeline(
    slips,
    slipBudget,
    winStart,
    winEnd,
    slipMinGapMs,
    pickedCritical.map((c) => c.timeMs),
  );

  return [...pickedCritical, ...pickedSlips].sort((a, b) => a.timeMs - b.timeMs);
}
