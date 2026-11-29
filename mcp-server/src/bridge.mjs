import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { validateLocalUrl } from './config.mjs';

export function formatJsonRpcError(id, message) {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message } });
}

export function extractJsonRpcId(line) {
  try { return JSON.parse(line)?.id ?? null; } catch { return null; }
}

export async function forwardLine(line, { url, token, fetchImpl = fetch }) {
  if (!line.trim()) return null;
  const endpoint = validateLocalUrl(url);
  const id = extractJsonRpcId(line);
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST', redirect: 'error', body: line,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + token },
    });
  } catch {
    return formatJsonRpcError(id, 'Cannot reach the Gitduda MCP server.');
  }
  if (response.status === 202) return null;
  if ([401, 403].includes(response.status)) return formatJsonRpcError(id, 'Gitduda denied access.');
  try {
    const reply = await response.json();
    if (!reply || typeof reply !== 'object' || Array.isArray(reply)) throw new Error();
    if (reply.id == null && id !== null) reply.id = id;
    return JSON.stringify(reply);
  } catch {
    return formatJsonRpcError(id, 'Gitduda returned an invalid response.');
  }
}

export async function runBridge({ input, output, url, token, fetchImpl }) {
  validateLocalUrl(url);
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    const reply = await forwardLine(line, { url, token, fetchImpl });
    if (reply !== null && !output.write(reply + '\n')) await once(output, 'drain');
  }
}
