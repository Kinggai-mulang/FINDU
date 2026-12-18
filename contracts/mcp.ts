export interface McpPermissions {
  guide: boolean;
  streamHub: boolean;
  downloads: boolean;
  engineControl: boolean;
}

export interface McpConfig {
  enabled: boolean;
  port: number;
  requireToken: boolean;
  token: string;
  permissions: McpPermissions;
}

export interface McpConfigPatch {
  enabled?: boolean;
  port?: number;
  requireToken?: boolean;
  permissions?: McpPermissions;
}

export interface McpAuditEntry {
  id: string;
  time: string;
  method: string;
  tool: string | null;
  summary: string;
  argsPreview: string;
  ok: boolean;
  durationMs: number;
  targetPage: string | null;
}

export interface McpStatus {
  running: boolean;
  activePort: number | null;
  endpoint: string;
  executablePath: string;
  lastError: string | null;
  activeCalls: number;
  totalCalls: number;
  config: McpConfig;
  recentLogs: McpAuditEntry[];
}
