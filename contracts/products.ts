export type ProductJobKind = 'prepare' | 'batch_products' | 'batch_observations';

export interface StationInfo {
  id: string;
  code: string;
  country: string;
  countryName: string;
  continent: string;
  continentName: string;
  lat: number;
  lon: number;
  height: number;
  xyz?: [number, number, number];
  systems: string[];
  receiver?: string;
  antenna?: string;
}

export interface StationCatalog {
  updatedAt: string;
  source: string;
  count: number;
  stations: StationInfo[];
}

export interface MirrorProbeItem {
  host: string;
  label: string;
  ok: boolean;
  route: 'direct' | 'proxy';
  fallbackRoute?: 'direct' | 'proxy' | null;
  latencyMs: number | null;
}

export interface MirrorHealth {
  checkedAt: string;
  proxy?: string | null;
  mirrors: MirrorProbeItem[];
}

export interface ProductRequest {
  jobKind?: ProductJobKind;
  observation: string;
  observationDate?: string;
  startDate?: string;
  endDate?: string;
  centers: string[];
  grade: 'final' | 'rapid' | 'ultra' | 'rts' | 'best';
  mode: 'ar' | 'float';
  motion: 'static' | 'kinematic';
  productTypes?: string[];
  stations?: string[];
  obsRate?: '30s' | '01s';
  preparePost?: boolean;
  outputRoot?: string;
  downloadAntenna: boolean;
  antennaPath: string;
  localRoot: string;
  switchSource: boolean;
  offline: boolean;
  workers: number;
  timeout: number;
  attempts: number;
}

export interface ProductTransfer {
  id: string;
  status: string;
  origin?: string;
  source?: string;
  path?: string;
  savedPath?: string;
  warnings?: string[];
  antenna?: {
    frame: string;
    sha256: string;
    lastModified?: string;
    checkedAt?: string;
    versionChecked: boolean;
    explicit: boolean;
  };
  errors?: { status?: string; source?: string; message?: string; detail?: string }[];
}

export interface ProductProgressPhase {
  stage: string;
  title: string;
  detail: string;
  done: number;
  total: number;
}

export interface ProductRecord {
  job: {
    id: string;
    name: string;
    status: string;
    createdAt: string;
    directory: string;
    error?: string;
    request: ProductRequest;
  };
  plan?: {
    jobKind?: ProductJobKind;
    archiveRoot?: string;
    obsRoot?: string;
    observation?: { start: string; end: string; format: string; systems: string[]; antenna?: string; epochs?: number };
    tasks: Record<string, { kind: string; day: string; station?: string }>;
  };
  progress?: {
    mirrorHealth?: MirrorHealth;
    phase?: ProductProgressPhase;
    transfers: Record<string, ProductTransfer>;
  };
  manifest?: {
    jobKind?: ProductJobKind;
    ready: boolean;
    archiveRoot?: string;
    obsRoot?: string;
    sharedProductsRoot?: string;
    optsRoot?: string;
    sharedProductCount?: number;
    counts?: { total: number; ok: number; failed: number; missing?: number; invalid?: number; network?: number };
    warnings?: string[];
    skipped?: { bundle?: string; reason: string }[];
    results: {
      id: string;
      status: string;
      bundle?: string;
      preparationLevel?: 'basic' | 'complete';
      effectiveMode?: 'ar' | 'float';
      opt?: string;
      check?: { errors: string[]; warnings: string[] };
      skipped?: { reason: string }[];
      failed_tasks?: { id: string; status: string }[];
    }[];
  };
  log?: string;
}
