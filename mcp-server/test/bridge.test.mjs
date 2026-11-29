import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_URL, resolveConfig, validateLocalUrl } from '../src/config.mjs';
import { forwardLine, runBridge } from '../src/bridge.mjs';

const options = { url: DEFAULT_URL, token: 'private-value' };
test('restricts requests to loopback HTTP', async () => {
  for (const host of ['localhost', '[::1]', '127.255.1.1']) validateLocalUrl('http://' + host);
  for (const url of ['https://localhost', 'http://127.example', 'http://10.0.0.1', 'http://u:p@localhost']) {
    await assert.rejects(runBridge({ url }), /loopback/);
  }
});

test('resolves each environment override independently', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gitduda-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'mcp.json');
  const resolve = env => resolveConfig({ env, configPath });
  await assert.rejects(resolve({}), /TOKEN/);
  assert.equal((await resolve({ GITDUDA_MCP_TOKEN: 'env' })).url, DEFAULT_URL);
  await writeFile(configPath, JSON.stringify(options));
  assert.deepEqual(await resolve({}), options);
  assert.equal((await resolve({ GITDUDA_MCP_TOKEN: 'env' })).token, 'env');
  assert.equal((await resolve({ GITDUDA_MCP_URL: 'http://localhost/custom' })).url, 'http://localhost/custom');
  await writeFile(configPath, '{');
  await assert.rejects(resolve({}), /configuration/);
});

test('forwards ordered requests and suppresses notification output', async () => {
  const output = new PassThrough();
  const ids = [];
  const fetchImpl = async (url, init) => {
    assert.equal(url, DEFAULT_URL);
    assert.equal(init.redirect, 'error');
    assert.equal(init.method, 'POST');
    assert.deepEqual(init.headers, { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + options.token });
    const { id } = JSON.parse(init.body);
    ids.push(id);
    return id === undefined ? new Response(null, { status: 202 }) : Response.json({ result: true });
  };
  await runBridge({ ...options, input: Readable.from(['\n{"id":0}\n{}\n{"id":"last"}\n']), output, fetchImpl });
  assert.deepEqual(ids, [0, undefined, 'last']);
  assert.deepEqual(output.read().toString().trim().split('\n').map(JSON.parse).map(r => r.id), [0, 'last']);
});

test('reports sanitized JSON-RPC errors', async () => {
  for (const fetchImpl of [() => new Response(''), () => new Response('bad JSON'),
    () => new Response(options.token, { status: 401 }), () => new Response(options.token, { status: 403 }),
    () => { throw new Error(options.token); }]) {
    const reply = await forwardLine('{"id":8}', { ...options, fetchImpl });
    assert.equal(reply.includes(options.token), false);
    assert.equal(JSON.parse(reply).id, 8);
    assert.equal(JSON.parse(reply).error.code, -32603);
  }
});

test('bin --check reports the runtime without reading credentials', () => {
  const bin = fileURLToPath(new URL('../bin/mcp-server.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [bin, '--check'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.ok(result.stdout.includes(process.version));
  assert.ok(result.stdout.includes(process.platform));
});
