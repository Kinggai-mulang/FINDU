/**
 * Bidirectional IPSPOS `--patch` script serializer/parser and surgical rule helpers.
 *
 * Matches PostCtrl.c syntax verbatim:
 *   `<window> <key=val> [key=val ...]`
 * where `<window>` is `*`, `ep:100`, `ep:100..160`, `ep:100..end`,
 * `121120`, `121120..121180`, `2440:121120..121180`, or `2440:121120..end`.
 */
import type { LabPatchRule, LabTimelineEpoch } from '../../contracts';
import { actionByKey } from './registry';

const MUTED_PREFIX = '# [muted] ';

export function newRuleId(): string {
  return `cut-${Math.random().toString(36).slice(2, 8)}`;
}

export function formatWindowSpec(rule: LabPatchRule): string {
  if (rule.windowKind === 'all') return '*';
  if (rule.windowKind === 'ep') {
    const s = Math.max(1, Math.round(rule.startEp ?? 1));
    if (rule.endEp === undefined || rule.endEp <= 0) return `ep:${s}..end`;
    const e = Math.max(s, Math.round(rule.endEp));
    return s === e ? `ep:${s}` : `ep:${s}..${e}`;
  }
  const s = Math.max(0, rule.startTow ?? 0);
  const wPrefix = rule.week && rule.week > 0 ? `${Math.round(rule.week)}:` : '';
  const fmt = (v: number) => (Math.abs(v - Math.round(v)) < 1e-3 ? String(Math.round(v)) : v.toFixed(1));
  if (rule.endTow === undefined || rule.endTow < 0) {
    return `${wPrefix}${fmt(s)}..end`;
  }
  const e = Math.max(s, rule.endTow);
  if (Math.abs(e - s) < 0.05) {
    return `${wPrefix}${fmt(s)}`;
  }
  return `${wPrefix}${fmt(s)}..${fmt(e)}`;
}

export function serializePatchRules(rules: LabPatchRule[]): string {
  if (!rules.length) return '';
  const lines: string[] = [];
  for (const r of rules) {
    const win = formatWindowSpec(r);
    const kv = `${r.actionKey}=${r.value.trim()}`;
    const note = r.note?.trim() ? ` # ${r.note.trim()}` : '';
    if (r.enabled) {
      lines.push(`${win} ${kv}${note}`);
    } else {
      lines.push(`${MUTED_PREFIX}${win} ${kv}${note}`);
    }
  }
  return lines.join('\n') + '\n';
}

function parseWeekTow(raw: string): { week?: number; tow: number } | null {
  const colon = raw.indexOf(':');
  if (colon > 0) {
    const w = Number(raw.slice(0, colon));
    const t = Number(raw.slice(colon + 1));
    if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(t) || t < 0) return null;
    return { week: Math.round(w), tow: t };
  }
  const t = Number(raw);
  if (!Number.isFinite(t) || t < 0) return null;
  return { tow: t };
}

function parseWindowSpec(
  spec: string,
): Pick<LabPatchRule, 'windowKind' | 'startEp' | 'endEp' | 'week' | 'startTow' | 'endTow'> | null {
  if (!spec) return null;
  if (spec === '*' || spec.toLowerCase() === 'all') {
    return { windowKind: 'all' };
  }
  if (/^ep:/i.test(spec)) {
    const body = spec.slice(3);
    const dots = body.indexOf('..');
    if (dots >= 0) {
      const s = Number(body.slice(0, dots));
      const right = body.slice(dots + 2);
      if (!Number.isFinite(s) || s <= 0) return null;
      if (right.toLowerCase() === 'end') {
        return { windowKind: 'ep', startEp: Math.round(s) };
      }
      const e = Number(right);
      if (!Number.isFinite(e) || e < s) return null;
      return { windowKind: 'ep', startEp: Math.round(s), endEp: Math.round(e) };
    }
    const s = Number(body);
    if (!Number.isFinite(s) || s <= 0) return null;
    return { windowKind: 'ep', startEp: Math.round(s), endEp: Math.round(s) };
  }
  const dots = spec.indexOf('..');
  if (dots >= 0) {
    const left = parseWeekTow(spec.slice(0, dots));
    if (!left) return null;
    const rightStr = spec.slice(dots + 2);
    if (rightStr.toLowerCase() === 'end') {
      return { windowKind: 'tow', week: left.week, startTow: left.tow };
    }
    const right = parseWeekTow(rightStr);
    if (!right || right.tow < left.tow) return null;
    return {
      windowKind: 'tow',
      week: left.week ?? right.week,
      startTow: left.tow,
      endTow: right.tow,
    };
  }
  const single = parseWeekTow(spec);
  if (!single) return null;
  return { windowKind: 'tow', week: single.week, startTow: single.tow, endTow: single.tow };
}

export interface PatchParseResult {
  rules: LabPatchRule[];
  errors: { line: number; message: string }[];
}

export function parsePatchText(text: string): PatchParseResult {
  const rules: LabPatchRule[] = [];
  const errors: { line: number; message: string }[] = [];
  const lines = text.split(/\r?\n/);

  lines.forEach((rawLine, index) => {
    const lineNo = index + 1;
    let enabled = true;
    let body = rawLine.trim();
    if (!body) return;
    if (body.startsWith(MUTED_PREFIX.trim())) {
      enabled = false;
      body = body.slice(MUTED_PREFIX.trim().length).trim();
    } else if (body.startsWith('#')) {
      return;
    }
    let note: string | undefined;
    const hash = body.indexOf('#');
    if (hash >= 0) {
      note = body.slice(hash + 1).trim() || undefined;
      body = body.slice(0, hash).trim();
    }
    if (!body) return;
    const tokens = body.split(/\s+/);
    if (tokens.length < 2) {
      errors.push({ line: lineNo, message: `缺少动作键值：${body}` });
      return;
    }
    const win = parseWindowSpec(tokens[0]);
    if (!win) {
      errors.push({ line: lineNo, message: `无效时间窗：${tokens[0]}` });
      return;
    }
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      const eq = tok.indexOf('=');
      if (eq <= 0 || eq === tok.length - 1) {
        errors.push({ line: lineNo, message: `无效键值语法：${tok}` });
        continue;
      }
      const key = tok.slice(0, eq);
      const val = tok.slice(eq + 1);
      if (key === 'r_phase') {
        errors.push({
          line: lineNo,
          message: 'r_phase 已在 IPSPOS BetaV635 中移除，请改用 r_code / mask_obs / ar_excl',
        });
        continue;
      }
      if (key === 'reset_amb' || key === 'clear_slip') {
        const badTok = val
          .split(',')
          .map((s) => s.trim())
          .find((s) => /^ALL$/i.test(s) || /^[GRECJ]$/i.test(s) || /^C[23]$/i.test(s));
        if (badTok) {
          errors.push({
            line: lineNo,
            message: `${key} 仅支持单星或单星频点（如 G04 / G04:0），不支持 ${badTok}`,
          });
          continue;
        }
      }
      if (key === 'q_scale') {
        const badGrp = val
          .split(',')
          .map((s) => s.trim().split(':')[0]?.toLowerCase())
          .find((g) => g && !['pos', 'zwd', 'ion'].includes(g));
        if (badGrp) {
          errors.push({
            line: lineNo,
            message: `q_scale 仅支持 pos / zwd / ion 状态组，不支持 ${badGrp}`,
          });
          continue;
        }
      }
      rules.push({
        id: newRuleId(),
        enabled,
        ...win,
        actionKey: key,
        value: val,
        note,
      });
    }
  });

  return { rules, errors };
}

/** Check whether a rule's configured window covers a given timeline epoch. */
export function ruleMatchesEpoch(rule: LabPatchRule, epoch: LabTimelineEpoch): boolean {
  if (rule.windowKind === 'all') return true;
  if (rule.windowKind === 'ep') {
    const s = rule.startEp ?? 1;
    if (epoch.ep < s) return false;
    if (rule.endEp && rule.endEp > 0 && epoch.ep > rule.endEp) return false;
    return true;
  }
  if (rule.week && rule.week > 0 && epoch.week !== rule.week) return false;
  const s = rule.startTow ?? 0;
  if (epoch.tow < s - 0.05) return false;
  if (rule.endTow !== undefined && rule.endTow >= 0 && epoch.tow > rule.endTow + 0.05) return false;
  return true;
}

/** Resolve pixel-aligned epoch index span `[startIdx, endIdx]` of a rule inside a timeline window. */
export function ruleEpochSpan(
  rule: LabPatchRule,
  epochs: LabTimelineEpoch[],
): { startIdx: number; endIdx: number; firstHitIdx: number | null; hitIndices: number[] } | null {
  if (!epochs.length) return null;
  const def = actionByKey(rule.actionKey);
  let startIdx = -1;
  let endIdx = -1;
  const hitIndices: number[] = [];

  for (let i = 0; i < epochs.length; i++) {
    const ep = epochs[i];
    if (!ruleMatchesEpoch(rule, ep)) continue;
    if (startIdx < 0) startIdx = i;
    endIdx = i;
    if (rule.enabled && ep.ctrlHits.some((h) => def.receiptNames.includes(h))) {
      hitIndices.push(i);
    }
    if (def.timing === 'impulse') {
      // One-shot rules fire only on the first epoch matching the window.
      endIdx = startIdx;
      break;
    }
  }
  if (startIdx < 0) return null;
  return {
    startIdx,
    endIdx,
    firstHitIdx: hitIndices[0] ?? null,
    hitIndices,
  };
}

/** Check if a satellite (or optional frequency) is targeted by an enabled rule on an epoch. */
export function ruleTargetsSat(rule: LabPatchRule, sat: string, freq?: number): boolean {
  if (!rule.enabled) return false;
  const sys = sat.slice(0, 1).toUpperCase();
  const parts = rule.value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const tok of parts) {
    const stem = tok.split(':')[0].toUpperCase();
    if (stem === 'ALL' || stem === sat.toUpperCase() || stem === sys || (stem === 'C3' && sys === 'C')) {
      if (freq === undefined) return true;
      const spec = tok.split(':')[1];
      if (!spec || /^[PL]$/i.test(spec)) return true;
      const fMatch = spec.match(/^(\d+)/);
      if (!fMatch || Number(fMatch[1]) === freq) return true;
    }
  }
  return false;
}

/** Build a clean TOW-indexed rule (preferred over ep: because TOW stays stable across anchors!). */
export function buildTowRule(params: {
  actionKey: string;
  value: string;
  week?: number;
  startTow: number;
  endTow?: number;
  openEnded?: boolean;
  note?: string;
}): LabPatchRule {
  const def = actionByKey(params.actionKey);
  return {
    id: newRuleId(),
    enabled: true,
    windowKind: 'tow',
    week: params.week && params.week > 0 ? params.week : undefined,
    startTow: params.startTow,
    endTow:
      def.timing === 'impulse' ? params.startTow : params.openEnded ? undefined : (params.endTow ?? params.startTow),
    actionKey: params.actionKey,
    value: params.value,
    note: params.note,
  };
}

/** Update the numeric scale multiplier inside a scale rule value like `C25:25` or `pos:10` or `4`. */
export function replaceRuleScale(rule: LabPatchRule, nextScale: number): LabPatchRule {
  const def = actionByKey(rule.actionKey);
  if (def.targetKind === 'scalar') {
    return { ...rule, value: String(nextScale) };
  }
  const updated = rule.value
    .split(',')
    .map((tok) => {
      const parts = tok.trim().split(':');
      if (parts.length >= 2) {
        parts[parts.length - 1] = String(nextScale);
        return parts.join(':');
      }
      return `${tok.trim()}:${nextScale}`;
    })
    .join(',');
  return { ...rule, value: updated };
}

export function extractRuleScale(rule: LabPatchRule): number | null {
  const def = actionByKey(rule.actionKey);
  if (!def.scalePresets) return null;
  if (def.targetKind === 'scalar') {
    const v = Number(rule.value.trim());
    return Number.isFinite(v) && v > 0 ? v : null;
  }
  const first = rule.value.split(',')[0]?.trim();
  if (!first) return null;
  const parts = first.split(':');
  const v = Number(parts[parts.length - 1]);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** Parse comma-separated target items inside a rule's value for merged captions and rich tooltips. */
export function parseRuleTargetTokens(rule: LabPatchRule): { label: string; stem: string; scale?: string }[] {
  const def = actionByKey(rule.actionKey);
  return rule.value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((tok) => {
      const parts = tok.split(':');
      if (def.scalePresets && def.targetKind !== 'scalar' && parts.length >= 2) {
        const scale = parts[parts.length - 1];
        const stem = parts.slice(0, -1).join(':');
        return { label: tok, stem, scale };
      }
      return { label: tok, stem: tok };
    });
}

/** Format a compact, single-capsule label on the Scalpel Track (auto-collapses 3+ multi-sat targets cleanly). */
export function ruleShortCaption(rule: LabPatchRule): string {
  const def = actionByKey(rule.actionKey);
  if (rule.actionKey === 'ar_veto') {
    return rule.value.trim() === '0' ? '解除否AR' : '否决AR';
  }
  if (rule.actionKey === 'p_fade') {
    return `${def.shortLabel} ×${rule.value.trim()}`;
  }
  const tokens = parseRuleTargetTokens(rule);
  if (tokens.length <= 1) {
    if (tokens.length === 1 && tokens[0].scale) {
      return `${def.shortLabel}×${tokens[0].scale} ${tokens[0].stem}`;
    }
    return `${def.shortLabel} ${rule.value}`;
  }
  const allSameScale = tokens[0].scale && tokens.every((t) => t.scale === tokens[0].scale);
  const stems = tokens.map((t) => t.stem);
  const head = stems.slice(0, 2).join(',');
  const suffix = stems.length > 2 ? `…(共${stems.length}星)` : '';
  if (allSameScale) {
    return `${def.shortLabel}×${tokens[0].scale} ${head}${suffix}`;
  }
  return `${def.shortLabel} ${head}${suffix}`;
}

/** Estimate dataset epoch interval (seconds) from visible epochs so high-rate (5/10/20 Hz) and 30 s datasets
 *  both compute local A→B surgical windows by epoch budget instead of hardcoded seconds. */
export function estimateEpochDtSec(epochs: { tow: number; dt?: number }[]): number {
  const samples: number[] = [];
  for (let i = 0; i < epochs.length && samples.length < 64; i++) {
    const rawDt = epochs[i].dt;
    if (typeof rawDt === 'number' && Number.isFinite(rawDt) && rawDt >= 0.01 && rawDt <= 60) {
      samples.push(rawDt);
      continue;
    }
    if (i > 0) {
      const diff = epochs[i].tow - epochs[i - 1].tow;
      if (Number.isFinite(diff) && diff >= 0.01 && diff <= 60) {
        samples.push(diff);
      }
    }
  }
  if (!samples.length) return 1.0;
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

/** Compute an epoch-budget-aware local A→B end TOW so high-rate (e.g. 5 Hz) cuts stay ~60-150 epochs (~50-120 ms)
 *  instead of accidentally solving hundreds of extra epochs past Anchor B. */
export function computeLocalScopedEndTow(params: {
  startTow: number;
  startWeek: number;
  maxRuleTow: number;
  viewLastTow: number;
  baselineEndTow?: number | null;
  anchors: { week: number; tow: number }[];
  epochDtSec: number;
  windowSize: number;
}): number | null {
  const dt = Math.min(60, Math.max(0.01, params.epochDtSec || 1.0));
  const minAfter = Math.max(params.startTow, params.maxRuleTow);
  const maxLocalEpochs = Math.max(120, Math.min(params.windowSize, 300));
  const maxLocalSpanSec = maxLocalEpochs * dt;
  const tailEpochs = Math.min(60, Math.max(20, Math.round(params.windowSize * 0.25)));
  const tailSec = tailEpochs * dt;
  const minAnchorGap = Math.max(dt * 2, 0.2);

  // Pick the nearest anchor B strictly after Anchor A and active rules.
  const ancB = params.anchors.find((a) => {
    if (params.startWeek > 0 && a.week > 0 && a.week !== params.startWeek) {
      return a.week > params.startWeek;
    }
    return a.tow > minAfter + minAnchorGap;
  });

  const ruleWithLead = params.maxRuleTow > params.startTow ? params.maxRuleTow + Math.min(tailSec, 20 * dt) : 0;
  let endTow: number;
  if (
    ancB &&
    (params.startWeek === 0 || ancB.week === params.startWeek) &&
    ancB.tow - params.startTow <= maxLocalSpanSec
  ) {
    // Stop cleanly at Anchor B (or just past active rule tail if rule ends right before B) — never add +60s!
    endTow = Math.max(ancB.tow, ruleWithLead);
  } else {
    const viewCapped = Math.min(params.viewLastTow, params.startTow + maxLocalSpanSec);
    endTow = Math.min(
      params.startTow + maxLocalSpanSec,
      Math.max(params.maxRuleTow + tailSec, viewCapped, params.startTow + Math.min(120, maxLocalEpochs) * dt),
    );
  }

  if (params.baselineEndTow != null && params.baselineEndTow > 0) {
    endTow = Math.min(endTow, params.baselineEndTow);
  }
  return endTow > params.startTow + dt * 2 ? endTow : null;
}
