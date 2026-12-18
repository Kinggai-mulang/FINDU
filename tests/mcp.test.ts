import { describe, expect, it } from 'vitest';
import type { McpStatus } from '../contracts';
import { buildClientSnippets } from '../src/services/mcp';

function sampleStatus(overrides?: Partial<McpStatus['config']>): McpStatus {
  return {
    running: true,
    activePort: 17420,
    endpoint: 'http://127.0.0.1:17420/mcp',
    executablePath: 'D:\\FINDU\\findyou.exe',
    lastError: null,
    activeCalls: 0,
    totalCalls: 0,
    config: {
      enabled: true,
      port: 17420,
      requireToken: true,
      token: 'fdu_test_token_1234',
      permissions: {
        guide: true,
        streamHub: true,
        downloads: true,
        engineControl: false,
      },
      ...overrides,
    },
    recentLogs: [],
  };
}

describe('buildClientSnippets', () => {
  it('generates valid HTTP and stdio snippets with Bearer token when required', () => {
    const snippets = buildClientSnippets(sampleStatus());
    const byId = Object.fromEntries(snippets.map((s) => [s.id, s]));

    expect(byId['claude-code'].code).toContain('claude mcp add --transport http findu');
    expect(byId['claude-code'].code).toContain('Bearer fdu_test_token_1234');
    const claudeAlt = JSON.parse(byId['claude-code'].altCode ?? '{}');
    expect(claudeAlt.mcpServers.findu.url).toBe('http://127.0.0.1:17420/mcp');
    expect(claudeAlt.mcpServers.findu.headers.Authorization).toBe('Bearer fdu_test_token_1234');

    const cursor = JSON.parse(byId['cursor'].code);
    expect(cursor.mcpServers.findu.url).toBe('http://127.0.0.1:17420/mcp');
    expect(cursor.mcpServers.findu.headers.Authorization).toBe('Bearer fdu_test_token_1234');

    const antigravity = JSON.parse(byId['antigravity'].code);
    expect(antigravity.mcpServers.findu.serverUrl).toBe('http://127.0.0.1:17420/mcp');
    expect(antigravity.mcpServers.findu.headers.Authorization).toBe('Bearer fdu_test_token_1234');

    expect(byId['codex'].code).toContain('[mcp_servers.findu]');
    expect(byId['codex'].code).toContain('http_headers = { Authorization = "Bearer fdu_test_token_1234" }');
    expect(byId['codex'].altCode).toContain('--mcp-stdio');

    const stdio = JSON.parse(byId['stdio'].code);
    expect(stdio.mcpServers.findu.command).toBe('D:\\FINDU\\findyou.exe');
    expect(stdio.mcpServers.findu.args).toEqual(['--mcp-stdio']);
  });

  it('omits auth headers when requireToken is disabled', () => {
    const snippets = buildClientSnippets(sampleStatus({ requireToken: false }));
    const byId = Object.fromEntries(snippets.map((s) => [s.id, s]));

    expect(byId['claude-code'].code).not.toContain('Authorization');
    const cursor = JSON.parse(byId['cursor'].code);
    expect(cursor.mcpServers.findu.headers).toBeUndefined();
    const antigravity = JSON.parse(byId['antigravity'].code);
    expect(antigravity.mcpServers.findu.headers).toBeUndefined();
    expect(byId['codex'].code).not.toContain('http_headers');
  });
});
