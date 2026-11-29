export const MCP_NPX_COMMAND = 'npx -y @gitduda/mcp-server';
export const MCP_DOCS_URL = 'https://github.com/rdias612/gitduda/blob/main/docs/mcp-server.md';

export type McpClientKind = 'claude-code' | 'codex' | 'cursor' | 'vscode' | 'zcode' | 'windsurf' | 'opencode' | 'http';
export interface McpSnippet {
  kind: McpClientKind;
  label: string;
  where: string;
  text: string;
}

export function mcpUrl(port: number): string {
  return `http://127.0.0.1:${port}/mcp`;
}

function environment(port: number, token: string): Record<string, string> {
  const env: Record<string, string> = { GITDUDA_MCP_TOKEN: token };
  if (port !== 3001) env.GITDUDA_MCP_URL = mcpUrl(port);
  return env;
}

const args = ['-y', '@gitduda/mcp-server'];
const json = (value: unknown) => JSON.stringify(value, null, 2);

export function claudeCodeSnippet(port: number, token: string): string {
  const vars = Object.entries(environment(port, token)).map(([k, v]) => `-e '${k}=${v.replaceAll("'", "'\\''")}'`);
  return `claude mcp add gitduda ${vars.join(' ')} -- ${MCP_NPX_COMMAND}`;
}

export function codexSnippet(port: number, token: string): string {
  const vars = Object.entries(environment(port, token)).map(([k, v]) =>
    `${k} = ${JSON.stringify(v).replaceAll('\x7f', '\\u007f')}`);
  return ['[mcp_servers.gitduda]', 'command = "npx"', 'args = ' + JSON.stringify(args),
    '', '[mcp_servers.gitduda.env]', ...vars].join('\n');
}

function launcher(port: number, token: string) {
  return { command: 'npx', args, env: environment(port, token) };
}

export function cursorSnippet(port: number, token: string): string {
  return json({ mcpServers: { gitduda: launcher(port, token) } });
}
export const zcodeSnippet = cursorSnippet;
export const windsurfSnippet = cursorSnippet;

export function vscodeSnippet(port: number, token: string): string {
  return json({ servers: { gitduda: { type: 'stdio', ...launcher(port, token) } } });
}

export function opencodeSnippet(port: number, token: string): string {
  return json({ mcp: { gitduda: { type: 'local', command: ['npx', ...args], environment: environment(port, token) } } });
}

export function httpDirectSnippet(port: number, token: string): string {
  return json({ url: mcpUrl(port), headers: { Authorization: 'Bearer ' + token } });
}

export function allSnippets(port: number, token: string): McpSnippet[] {
  return [
    { kind: 'claude-code', label: 'Claude Code', where: 'Run in a terminal', text: claudeCodeSnippet(port, token) },
    { kind: 'codex', label: 'Codex', where: '~/.codex/config.toml', text: codexSnippet(port, token) },
    { kind: 'cursor', label: 'Cursor', where: '.cursor/mcp.json', text: cursorSnippet(port, token) },
    { kind: 'vscode', label: 'VS Code', where: '.vscode/mcp.json', text: vscodeSnippet(port, token) },
    { kind: 'zcode', label: 'ZCode', where: '~/.zcode/mcp.json', text: zcodeSnippet(port, token) },
    { kind: 'windsurf', label: 'Windsurf', where: '~/.codeium/windsurf/mcp_config.json', text: windsurfSnippet(port, token) },
    { kind: 'opencode', label: 'OpenCode', where: 'opencode.json', text: opencodeSnippet(port, token) },
    { kind: 'http', label: 'HTTP (direct)', where: 'HTTP clients (no Node.js required)', text: httpDirectSnippet(port, token) },
  ];
}
