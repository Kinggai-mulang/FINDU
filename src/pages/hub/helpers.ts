import type {
  HubGroupInput,
  HubGroupView,
  HubInstanceInput,
  HubInstanceRuntimeView,
  HubSolverProfile,
  HubStreamKind,
  HubStreamView,
} from '../../../contracts';

export const STREAM_ROLE_ORDER: readonly HubStreamKind[] = ['OBS', 'SSR', 'BIAS', 'ATMO', 'EPH'];

export const STREAM_ROLE_OPTIONS: readonly {
  value: HubStreamKind;
  label: string;
  shortLabel: string;
  color: string;
}[] = [
  { value: 'OBS', label: 'OBS · 观测流', shortLabel: 'OBS', color: 'blue' },
  { value: 'EPH', label: 'EPH · 广播星历', shortLabel: 'EPH', color: 'purple' },
  { value: 'SSR', label: 'SSR · 轨钟产品', shortLabel: 'SSR', color: 'cyan' },
  { value: 'BIAS', label: 'OSB · 独立偏差', shortLabel: 'OSB', color: 'geekblue' },
  { value: 'ATMO', label: 'ATMO · 区域大气', shortLabel: 'ATMO', color: 'gold' },
];

export function streamRoleShortLabel(role: HubStreamKind): string {
  switch (role) {
    case 'OBS':
      return 'OBS';
    case 'EPH':
      return 'EPH';
    case 'SSR':
      return 'SSR';
    case 'BIAS':
      return 'OSB';
    case 'ATMO':
      return 'ATMO';
  }
}

export function streamRoles(
  s: Pick<HubStreamView, 'kind' | 'dataType'> & { roles?: HubStreamKind[] },
): HubStreamKind[] {
  if (s.roles && s.roles.length > 0) {
    const set = new Set<HubStreamKind>(s.roles);
    return STREAM_ROLE_ORDER.filter((k) => set.has(k));
  }
  const set = new Set<HubStreamKind>([s.kind]);
  const upper = s.dataType.toUpperCase();
  if (upper.includes('OBS')) set.add('OBS');
  if (upper.includes('ORB') || upper.includes('CLK')) set.add('SSR');
  if ((upper.includes('OSB') || upper.includes('BIAS')) && s.kind !== 'SSR') set.add('BIAS');
  if (upper.includes('TROP') || upper.includes('ION')) set.add('ATMO');
  return STREAM_ROLE_ORDER.filter((k) => set.has(k));
}

export function streamHasRole(
  s: Pick<HubStreamView, 'kind' | 'dataType'> & { roles?: HubStreamKind[] },
  role: HubStreamKind,
): boolean {
  return streamRoles(s).includes(role);
}

export function isObsStreamCandidate(
  s: Pick<HubStreamView, 'kind' | 'dataType'> & { roles?: HubStreamKind[] },
): boolean {
  return streamHasRole(s, 'OBS');
}

export function isProductStreamCandidate(
  s: Pick<HubStreamView, 'kind' | 'productType' | 'dataType'> & { roles?: HubStreamKind[] },
): boolean {
  if (streamHasRole(s, 'SSR')) return true;
  if (s.productType === 'HAS' || s.productType === 'B2B') return true;
  const upper = s.dataType.toUpperCase();
  return upper.includes('ORB') || upper.includes('CLK');
}

export function isBiasStreamCandidate(
  s: Pick<HubStreamView, 'kind' | 'dataType'> & { roles?: HubStreamKind[] },
): boolean {
  return streamHasRole(s, 'BIAS');
}

export function isAtmoStreamCandidate(
  s: Pick<HubStreamView, 'kind' | 'dataType'> & { roles?: HubStreamKind[] },
): boolean {
  return streamHasRole(s, 'ATMO');
}

export function isEphStreamCandidate(
  s: Pick<HubStreamView, 'kind' | 'dataType'> & { roles?: HubStreamKind[] },
): boolean {
  return streamHasRole(s, 'EPH');
}

export function formatProductStreamOptionLabel(s: HubStreamView): string {
  const roles = streamRoles(s);
  const roleBadge = roles.length > 1 ? ` [${roles.map(streamRoleShortLabel).join('|')}]` : '';
  const tag =
    !roles.includes('OBS') && (s.productType === 'HAS' || s.productType === 'B2B')
      ? s.productType === 'HAS'
        ? ' · HAS'
        : ' · B2b'
      : '';
  return `${s.mountpoint}${roleBadge}${tag} (${s.casterHost})`;
}

export function formatBps(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 bps';
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mbps`;
  if (bps >= 1_000) return `${(bps / 1_000).toFixed(1)} kbps`;
  return `${Math.round(bps)} bps`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(2)} GB`;
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function inferDataTypeForKind(kind: HubStreamKind): string {
  switch (kind) {
    case 'OBS':
      return 'OBS|EPH';
    case 'EPH':
      return 'EPH';
    case 'BIAS':
      return 'CODE_OSB|PHASE_OSB';
    case 'ATMO':
      return 'TROP|ION';
    case 'SSR':
    default:
      return 'ORB|CLK|CODE_OSB|PHASE_OSB|EPH';
  }
}

export function inferDataTypeForRoles(roles: HubStreamKind[]): string {
  const tokens: string[] = [];
  for (const r of roles) {
    for (const tok of inferDataTypeForKind(r).split('|')) {
      if (tok && !tokens.includes(tok)) tokens.push(tok);
    }
  }
  return tokens.length ? tokens.join('|') : 'OBS|EPH';
}

export function groupToDraft(g: HubGroupView): HubGroupInput {
  return {
    id: g.id,
    name: g.name,
    color: g.color,
    defaultProductStreamId: g.defaultProductStreamId,
    defaultBiasStreamId: g.defaultBiasStreamId,
    defaultAtmoStreamId: g.defaultAtmoStreamId,
    defaultEphStreamId: g.defaultEphStreamId,
    defaultBaseObsStreamId: g.defaultBaseObsStreamId,
    defaultProfile: { ...g.defaultProfile },
    storageLevel: g.storageLevel,
    retentionDays: g.retentionDays,
    workerThreads: g.workerThreads,
    instances: g.instances.map((inst) => ({
      id: inst.id,
      station: inst.station,
      label: inst.label,
      obsStreamId: inst.obsStreamId,
      baseObsStreamId: inst.baseObsStreamId,
      productStreamId: inst.productStreamId,
      biasStreamId: inst.biasStreamId,
      atmoStreamId: inst.atmoStreamId,
      profileOverride: inst.profileOverride ? { ...inst.profileOverride } : null,
      referenceXyz: inst.referenceXyz,
      baseXyz: inst.baseXyz ?? null,
      latitude: inst.latitude,
      longitude: inst.longitude,
      country: inst.country,
      continent: inst.continent,
      storageLevelOverride:
        inst.storageLevelOverride !== undefined
          ? inst.storageLevelOverride
          : inst.storageLevel !== g.storageLevel
            ? inst.storageLevel
            : null,
      enabled: inst.enabled,
    })),
  };
}

function normProfile(p?: HubSolverProfile | null) {
  if (!p) return null;
  return {
    mode: p.mode === 'PPP-AR' ? 'PPP' : p.mode,
    arMode: p.arMode ?? (p.mode === 'SPP' || p.mode === 'RTD' || p.mode === 'PPP' ? '0' : '2'),
    motion: p.motion,
    obsQuality: p.obsQuality ?? 'DEFAULT',
    dynamics: p.dynamics || (p.motion === 'static' ? 'STATIC' : 'DEFAULT'),
    domain: p.domain ?? 'DEFAULT',
    environment: p.environment ?? 'DEFAULT',
    systems: p.systems,
    elevMaskDeg: p.elevMaskDeg,
    sampleIntervalSec: p.sampleIntervalSec,
    ssrCodeOsb: p.ssrCodeOsb,
    baseOptPath: p.baseOptPath ?? null,
    atxFilePath: p.atxFilePath ?? null,
  };
}

export function isGroupDraftDirty(draft: HubGroupInput | null, saved?: HubGroupView): boolean {
  if (!draft || !saved || draft.id !== saved.id) return false;
  const baseline = groupToDraft(saved);
  const canonical = (g: HubGroupInput) => ({
    id: g.id ?? null,
    name: g.name,
    color: g.color,
    defaultProductStreamId: g.defaultProductStreamId ?? null,
    defaultBiasStreamId: g.defaultBiasStreamId ?? null,
    defaultAtmoStreamId: g.defaultAtmoStreamId ?? null,
    defaultEphStreamId: g.defaultEphStreamId ?? null,
    defaultBaseObsStreamId: g.defaultBaseObsStreamId ?? null,
    defaultProfile: normProfile(g.defaultProfile),
    storageLevel: g.storageLevel,
    retentionDays: g.retentionDays,
    workerThreads: g.workerThreads,
    instances: g.instances.map((i) => ({
      id: i.id ?? null,
      station: i.station,
      label: i.label,
      obsStreamId: i.obsStreamId,
      baseObsStreamId: i.baseObsStreamId ?? null,
      productStreamId: i.productStreamId ?? null,
      biasStreamId: i.biasStreamId ?? null,
      atmoStreamId: i.atmoStreamId ?? null,
      profileOverride: normProfile(i.profileOverride),
      referenceXyz: i.referenceXyz ?? null,
      baseXyz: i.baseXyz ?? null,
      storageLevelOverride: i.storageLevelOverride ?? null,
      enabled: i.enabled,
    })),
  });
  return JSON.stringify(canonical(draft)) !== JSON.stringify(canonical(baseline));
}

export interface StreamGroupMembership {
  groupId: string;
  groupName: string;
  groupColor: string;
  count: number;
}

export function streamGroupMemberships(groups: HubGroupView[]): Map<string, StreamGroupMembership[]> {
  const map = new Map<string, Map<string, StreamGroupMembership>>();
  const add = (streamId: string | null | undefined, g: HubGroupView) => {
    if (!streamId) return;
    let byGroup = map.get(streamId);
    if (!byGroup) {
      byGroup = new Map();
      map.set(streamId, byGroup);
    }
    const existing = byGroup.get(g.id);
    if (existing) {
      existing.count += 1;
    } else {
      byGroup.set(g.id, { groupId: g.id, groupName: g.name, groupColor: g.color, count: 1 });
    }
  };

  for (const g of groups) {
    if (g.defaultEphStreamId && g.instances.length > 0) add(g.defaultEphStreamId, g);
    for (const inst of g.instances) {
      add(inst.obsStreamId, g);
      if (inst.effectiveMode === 'RTK') {
        add(inst.baseObsStreamId ?? g.defaultBaseObsStreamId, g);
      } else if (inst.effectiveMode !== 'SPP') {
        add(inst.productStreamId ?? g.defaultProductStreamId, g);
        add(inst.biasStreamId ?? g.defaultBiasStreamId, g);
        add(inst.atmoStreamId ?? g.defaultAtmoStreamId, g);
      }
    }
  }

  const out = new Map<string, StreamGroupMembership[]>();
  for (const [sid, byGroup] of map) {
    out.set(sid, [...byGroup.values()]);
  }
  return out;
}

export function hasInstanceOverride(inst: HubInstanceInput): boolean {
  return Boolean(
    inst.profileOverride ||
    inst.productStreamId ||
    inst.biasStreamId ||
    inst.atmoStreamId ||
    inst.baseObsStreamId ||
    inst.referenceXyz ||
    inst.storageLevelOverride != null,
  );
}

/** Format a concise subtitle that disambiguates multiple schemes on the same physical station. */
export function instanceSubtitle(inst: HubInstanceRuntimeView, peersInStation: number): string {
  const lbl = inst.label.trim();
  const generic = `${inst.station} · ${inst.effectiveMode}`;
  if (peersInStation > 1 && lbl && lbl !== inst.station && lbl !== generic) {
    return `${lbl} · ${inst.effectiveMode}`;
  }
  return inst.effectiveMode;
}
