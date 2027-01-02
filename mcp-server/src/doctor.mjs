import { createRequire } from 'node:module';
import { resolveConfig, validateLocalUrl } from './config.mjs';

const { version } = createRequire(import.meta.url)('../package.json');
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const REQUEST_TIMEOUT_MS = 5000;

async function postJsonRpc({ fetchImpl, endpoint, token, id, method, params }) {
  const payload = { jsonrpc: '2.0', id, method };
  if (params !== undefined) payload.params = params;

  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
  } catch {
    return {
      ok: false,
      message: 'Cannot reach the Gitduda MCP server. Verifique se o Gitduda está aberto com o MCP Server ativo.',
    };
  }

  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      message: `Authentication failed (HTTP ${response.status}). Regenerate or copy the token in Settings → MCP Server.`,
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      message: `Unexpected HTTP status ${response.status} from Gitduda MCP server.`,
    };
  }

  let body;
  try {
    body = await response.json();
  } catch {
    return {
      ok: false,
      message: 'Invalid JSON response from Gitduda MCP server.',
    };
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      ok: false,
      message: 'Invalid JSON-RPC response payload from Gitduda MCP server.',
    };
  }

  if (body.error) {
    const code = typeof body.error.code === 'number' ? body.error.code : 'unknown';
    return {
      ok: false,
      message: `JSON-RPC error (code ${code}) for ${method}.`,
    };
  }

  return { ok: true, result: body.result };
}

export async function runDoctor({
  env = process.env,
  configPath,
  fetchImpl = fetch,
  resolveConfigFn = resolveConfig,
  stdout = process.stdout,
  stderr = process.stderr,
  protocolVersion = DEFAULT_PROTOCOL_VERSION,
} = {}) {
  const writeOut = (line) => stdout.write(`${line}\n`);
  const writeErr = (line) => stderr.write(`${line}\n`);

  let config;
  try {
    config = await resolveConfigFn({ env, configPath });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '');
    if (/loopback/i.test(message)) {
      writeErr('[FAIL] loopback: GITDUDA_MCP_URL must be a loopback HTTP URL without credentials.');
    } else {
      writeErr('[FAIL] config: Unable to load MCP configuration. Start the server in Settings → MCP Server or set GITDUDA_MCP_TOKEN.');
    }
    return 2;
  }

  if (!config || typeof config.token !== 'string' || !config.token.trim() || typeof config.url !== 'string') {
    writeErr('[FAIL] config: Invalid MCP configuration. Start the server in Settings → MCP Server or set GITDUDA_MCP_TOKEN.');
    return 2;
  }

  let endpoint;
  try {
    endpoint = validateLocalUrl(config.url);
  } catch {
    writeErr('[FAIL] loopback: GITDUDA_MCP_URL must be a loopback HTTP URL without credentials.');
    return 2;
  }

  writeOut('[OK] config: token configured');
  writeOut(`[OK] loopback: ${endpoint}`);

  const initRes = await postJsonRpc({
    fetchImpl,
    endpoint,
    token: config.token,
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: '@gitduda/mcp-server-doctor', version },
    },
  });

  if (!initRes.ok) {
    writeErr(`[FAIL] initialize: ${initRes.message}`);
    return 1;
  }

  const initResult = initRes.result;
  if (
    !initResult ||
    typeof initResult !== 'object' ||
    Array.isArray(initResult) ||
    typeof initResult.protocolVersion !== 'string' ||
    !initResult.protocolVersion.trim()
  ) {
    writeErr('[FAIL] initialize: Invalid initialize result (missing protocolVersion).');
    return 1;
  }

  const serverName =
    initResult.serverInfo && typeof initResult.serverInfo.name === 'string'
      ? initResult.serverInfo.name
      : 'unknown';
  const serverVersion =
    initResult.serverInfo && typeof initResult.serverInfo.version === 'string'
      ? initResult.serverInfo.version
      : 'unknown';

  const capabilities =
    initResult.capabilities &&
    typeof initResult.capabilities === 'object' &&
    !Array.isArray(initResult.capabilities)
      ? initResult.capabilities
      : {};

  const announcedCapabilities = ['tools', 'resources', 'prompts'].filter((cap) =>
    Boolean(capabilities[cap]),
  );

  writeOut(
    `[OK] initialize: protocolVersion=${initResult.protocolVersion}, server=${serverName}@${serverVersion}, capabilities=${announcedCapabilities.length ? announcedCapabilities.join(',') : 'none'}`,
  );

  let nextId = 2;
  const listChecks = [{ method: 'tools/list', key: 'tools', label: 'tools' }];
  if (capabilities.resources) {
    listChecks.push({ method: 'resources/list', key: 'resources', label: 'resources' });
  }
  if (capabilities.prompts) {
    listChecks.push({ method: 'prompts/list', key: 'prompts', label: 'prompts' });
  }

  const counts = [];
  for (const check of listChecks) {
    const res = await postJsonRpc({
      fetchImpl,
      endpoint,
      token: config.token,
      id: nextId++,
      method: check.method,
    });
    if (!res.ok) {
      writeErr(`[FAIL] ${check.method}: ${res.message}`);
      return 1;
    }
    if (!res.result || typeof res.result !== 'object' || !Array.isArray(res.result[check.key])) {
      writeErr(`[FAIL] ${check.method}: Invalid response (expected result.${check.key} array).`);
      return 1;
    }
    counts.push(`${check.label}=${res.result[check.key].length}`);
  }

  writeOut(`[OK] catalog: ${counts.join(', ')}`);
  return 0;
}
