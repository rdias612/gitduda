import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isIPv4 } from 'node:net';

export const DEFAULT_URL = 'http://127.0.0.1:3001/mcp';
export const defaultConfigPath = () => join(homedir(), '.gitduda', 'mcp.json');

export function validateLocalUrl(value) {
  const url = URL.canParse(value) && new URL(value);
  if (!url || url.protocol !== 'http:' || url.username || url.password ||
      !(url.hostname === 'localhost' || url.hostname === '[::1]' ||
        (isIPv4(url.hostname) && url.hostname.startsWith('127.')))) {
    throw new Error('GITDUDA_MCP_URL must be a loopback HTTP URL without credentials.');
  }
  return url.href;
}

export async function readLocalConfig(path) {
  try {
    const config = JSON.parse(await readFile(path, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error();
    return config;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('Cannot read the local Gitduda MCP configuration.');
  }
}

export async function resolveConfig({ env = process.env, configPath = defaultConfigPath() } = {}) {
  const envToken = env.GITDUDA_MCP_TOKEN?.trim();
  const envUrl = env.GITDUDA_MCP_URL?.trim();
  const file = envToken && envUrl ? {} : await readLocalConfig(configPath);
  const token = envToken || (typeof file.token === 'string' && file.token.trim());
  if (!token) throw new Error('Set GITDUDA_MCP_TOKEN or start the MCP server in Gitduda.');
  return { token, url: validateLocalUrl(envUrl || file.url || DEFAULT_URL) };
}
