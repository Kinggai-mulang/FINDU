import type { McpAuditEntry, McpConfigPatch, McpStatus } from '../../contracts';
import { isDesktop } from './files';

export type McpClientId = 'claude-code' | 'cursor' | 'antigravity' | 'codex' | 'stdio';

export interface McpClientSnippet {
  id: McpClientId;
  label: string;
  transport: string;
  targetHint: string;
  code: string;
  altTitle?: string;
  altCode?: string;
}

const PREVIEW_DEFAULT: McpStatus = {
  running: false,
  activePort: null,
  endpoint: 'http://127.0.0.1:17420/mcp',
  executablePath: 'D:\\FINDU\\findyou.exe',
  lastError: null,
  activeCalls: 0,
  totalCalls: 0,
  config: {
    enabled: false,
    port: 17420,
    requireToken: true,
    token: 'fdu_preview_local_token_only',
    permissions: {
      guide: true,
      streamHub: true,
      downloads: true,
      engineControl: false,
    },
  },
  recentLogs: [],
};

let previewState: McpStatus = structuredClone(PREVIEW_DEFAULT);

export async function getMcpStatus(): Promise<McpStatus> {
  if (!isDesktop()) return structuredClone(previewState);
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<McpStatus>('mcp_status');
}

export async function updateMcpConfig(patch: McpConfigPatch): Promise<McpStatus> {
  if (!isDesktop()) {
    const nextConfig = {
      ...previewState.config,
      ...patch,
      permissions: patch.permissions ? { ...patch.permissions } : previewState.config.permissions,
    };
    previewState = {
      ...previewState,
      running: nextConfig.enabled,
      activePort: nextConfig.enabled ? nextConfig.port : null,
      endpoint: `http://127.0.0.1:${nextConfig.port}/mcp`,
      config: nextConfig,
    };
    return structuredClone(previewState);
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<McpStatus>('mcp_update_config', { patch });
}

export async function regenerateMcpToken(): Promise<McpStatus> {
  if (!isDesktop()) {
    previewState = {
      ...previewState,
      config: { ...previewState.config, token: `fdu_preview_${Date.now().toString(36)}` },
    };
    return structuredClone(previewState);
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<McpStatus>('mcp_regenerate_token');
}

export async function clearMcpLogs(): Promise<McpStatus> {
  if (!isDesktop()) {
    previewState = { ...previewState, recentLogs: [] };
    return structuredClone(previewState);
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<McpStatus>('mcp_clear_logs');
}

export async function subscribeMcpActivity(onEntry: (entry: McpAuditEntry) => void): Promise<() => void> {
  if (!isDesktop()) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  const unlisten = await listen<McpAuditEntry>('mcp-activity', (ev) => {
    if (ev.payload) onEntry(ev.payload);
  });
  return unlisten;
}

export async function subscribeMcpBusy(
  onBusy: (payload: { activeCalls: number; tool: string | null }) => void,
): Promise<() => void> {
  if (!isDesktop()) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  const unlisten = await listen<{ activeCalls: number; tool: string | null }>('mcp-busy', (ev) => {
    if (ev.payload) onBusy(ev.payload);
  });
  return unlisten;
}

/** Generate copy-ready configuration snippets for mainstream MCP clients. */
export function buildClientSnippets(status: McpStatus): McpClientSnippet[] {
  const { endpoint, executablePath, config } = status;
  const authHeader = config.requireToken ? { Authorization: `Bearer ${config.token}` } : undefined;
  const exeEscaped = executablePath.replace(/\\/g, '\\\\');

  const claudeCmd = config.requireToken
    ? `claude mcp add --transport http findu "${endpoint}" --header "Authorization: Bearer ${config.token}"`
    : `claude mcp add --transport http findu "${endpoint}"`;

  const claudeJson = JSON.stringify(
    {
      mcpServers: {
        findu: {
          type: 'http',
          url: endpoint,
          ...(authHeader ? { headers: authHeader } : {}),
        },
      },
    },
    null,
    2,
  );

  const cursorJson = JSON.stringify(
    {
      mcpServers: {
        findu: {
          url: endpoint,
          ...(authHeader ? { headers: authHeader } : {}),
        },
      },
    },
    null,
    2,
  );

  const antigravityJson = JSON.stringify(
    {
      mcpServers: {
        findu: {
          serverUrl: endpoint,
          ...(authHeader ? { headers: authHeader } : {}),
        },
      },
    },
    null,
    2,
  );

  const codexLines = [`[mcp_servers.findu]`, `url = "${endpoint}"`];
  if (config.requireToken) {
    codexLines.push(`http_headers = { Authorization = "Bearer ${config.token}" }`);
  }
  const codexToml = codexLines.join('\n');

  const codexStdioToml = [`[mcp_servers.findu]`, `command = "${exeEscaped}"`, `args = ["--mcp-stdio"]`].join('\n');

  const stdioJson = JSON.stringify(
    {
      mcpServers: {
        findu: {
          command: executablePath,
          args: ['--mcp-stdio'],
        },
      },
    },
    null,
    2,
  );

  return [
    {
      id: 'claude-code',
      label: 'Claude Code',
      transport: 'Streamable HTTP',
      targetHint: '在终端执行下面命令即可注册；或将下方 JSON 写入项目根目录 .mcp.json',
      code: claudeCmd,
      altTitle: '.mcp.json 配置',
      altCode: claudeJson,
    },
    {
      id: 'cursor',
      label: 'Cursor',
      transport: 'Streamable HTTP',
      targetHint: '写入 ~/.cursor/mcp.json 或项目目录 .cursor/mcp.json，保存后在 Cursor MCP 面板刷新',
      code: cursorJson,
    },
    {
      id: 'antigravity',
      label: 'Antigravity',
      transport: 'Streamable HTTP',
      targetHint: '写入 Antigravity 的 mcp_config.json（MCP Servers → Manage → Raw Config）',
      code: antigravityJson,
    },
    {
      id: 'codex',
      label: 'Codex',
      transport: 'Streamable HTTP / Stdio',
      targetHint: '追加到 ~/.codex/config.toml（推荐 HTTP 直连；若使用旧版可切换下方 Stdio 桥接）',
      code: codexToml,
      altTitle: 'Stdio 桥接备选',
      altCode: codexStdioToml,
    },
    {
      id: 'stdio',
      label: 'Stdio 通用',
      transport: 'Stdio 桥接',
      targetHint: '适用于仅支持 stdio 的客户端；桥接进程会自动读取本机 FINDU 端口与 Token',
      code: stdioJson,
    },
  ];
}
