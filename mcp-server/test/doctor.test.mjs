import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_URL } from '../src/config.mjs';
import { runDoctor } from '../src/doctor.mjs';

const SECRET_TOKEN = 'super-secret-mcp-token-xyz';

function createStreams() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = '';
  let err = '';
  stdout.on('data', (chunk) => { out += chunk.toString(); });
  stderr.on('data', (chunk) => { err += chunk.toString(); });
  return { stdout, stderr, getOut: () => out, getErr: () => err };
}

test('succeeds with full capabilities and verifies POST headers without leaking token', async () => {
  const { stdout, stderr, getOut, getErr } = createStreams();
  const calls = [];

  const fetchImpl = async (url, init) => {
    assert.equal(url, DEFAULT_URL);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    assert.equal(init.headers['Content-Type'], 'application/json');
    assert.equal(init.headers.Accept, 'application/json, text/event-stream');
    assert.equal(init.headers.Authorization, `Bearer ${SECRET_TOKEN}`);

    const body = JSON.parse(init.body);
    calls.push(body.method);

    if (body.method === 'initialize') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'gitduda', version: '1.7.0' },
          capabilities: { tools: {}, resources: {}, prompts: {} },
        },
      });
    }
    if (body.method === 'tools/list') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { tools: [{ name: 't1' }, { name: 't2' }] },
      });
    }
    if (body.method === 'resources/list') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { resources: [{ uri: 'gitduda://repo/1/checkpoints' }, { uri: 'gitduda://repo/1/agents' }, { uri: 'gitduda://repo/1/working-diff' }] },
      });
    }
    if (body.method === 'prompts/list') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { prompts: [{ name: 'pre-push-review' }, { name: 'triage-conflicts' }, { name: 'audit-agent-turn' }] },
      });
    }
    throw new Error(`Unexpected method: ${body.method}`);
  };

  const code = await runDoctor({
    env: { GITDUDA_MCP_TOKEN: SECRET_TOKEN, GITDUDA_MCP_URL: DEFAULT_URL },
    fetchImpl,
    stdout,
    stderr,
  });

  assert.equal(code, 0);
  assert.deepEqual(calls, ['initialize', 'tools/list', 'resources/list', 'prompts/list']);
  assert.match(getOut(), /\[OK\] config:/);
  assert.match(getOut(), /\[OK\] loopback: http:\/\/127\.0\.0\.1:3001\/mcp/);
  assert.match(getOut(), /protocolVersion=2025-06-18/);
  assert.match(getOut(), /server=gitduda@1\.7\.0/);
  assert.match(getOut(), /capabilities=tools,resources,prompts/);
  assert.match(getOut(), /tools=2, resources=3, prompts=3/);
  assert.equal(getErr(), '');
  assert.equal(getOut().includes(SECRET_TOKEN), false);
  assert.equal(getErr().includes(SECRET_TOKEN), false);
});

test('fails with exit code 2 on missing token or corrupted mcp.json', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gitduda-doctor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'mcp.json');

  // Missing token
  {
    const { stdout, stderr, getErr } = createStreams();
    let fetchCalled = false;
    const code = await runDoctor({
      env: {},
      configPath,
      fetchImpl: async () => { fetchCalled = true; },
      stdout,
      stderr,
    });
    assert.equal(code, 2);
    assert.equal(fetchCalled, false);
    assert.match(getErr(), /\[FAIL\] config:/);
  }

  // Corrupted mcp.json
  await writeFile(configPath, '{invalid-json');
  {
    const { stdout, stderr, getErr } = createStreams();
    let fetchCalled = false;
    const code = await runDoctor({
      env: {},
      configPath,
      fetchImpl: async () => { fetchCalled = true; },
      stdout,
      stderr,
    });
    assert.equal(code, 2);
    assert.equal(fetchCalled, false);
    assert.match(getErr(), /\[FAIL\] config:/);
  }
});

test('fails with [FAIL] loopback and exit code 2 on non-loopback URL (real resolveConfig and mocked resolveConfigFn)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gitduda-doctor-loopback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'mcp.json');

  // Via real resolveConfig with env
  {
    const { stdout, stderr, getErr } = createStreams();
    let fetchCalled = false;
    const code = await runDoctor({
      env: { GITDUDA_MCP_TOKEN: SECRET_TOKEN, GITDUDA_MCP_URL: 'https://example.com/mcp' },
      configPath,
      fetchImpl: async () => { fetchCalled = true; },
      stdout,
      stderr,
    });
    assert.equal(code, 2);
    assert.equal(fetchCalled, false);
    assert.match(getErr(), /\[FAIL\] loopback:/);
    assert.equal(getErr().includes(SECRET_TOKEN), false);
  }

  // Via real resolveConfig with mcp.json
  await writeFile(configPath, JSON.stringify({ token: SECRET_TOKEN, url: 'http://10.0.0.5:3001/mcp' }));
  {
    const { stdout, stderr, getErr } = createStreams();
    let fetchCalled = false;
    const code = await runDoctor({
      env: {},
      configPath,
      fetchImpl: async () => { fetchCalled = true; },
      stdout,
      stderr,
    });
    assert.equal(code, 2);
    assert.equal(fetchCalled, false);
    assert.match(getErr(), /\[FAIL\] loopback:/);
    assert.equal(getErr().includes(SECRET_TOKEN), false);
  }

  // Via mocked resolveConfigFn bypassing resolveConfig validation
  {
    const { stdout, stderr, getErr } = createStreams();
    let fetchCalled = false;
    const code = await runDoctor({
      resolveConfigFn: async () => ({ token: SECRET_TOKEN, url: 'http://evil.example.com/mcp' }),
      fetchImpl: async () => { fetchCalled = true; },
      stdout,
      stderr,
    });
    assert.equal(code, 2);
    assert.equal(fetchCalled, false);
    assert.match(getErr(), /\[FAIL\] loopback:/);
    assert.equal(getErr().includes(SECRET_TOKEN), false);
  }
});

test('fails with exit code 1 when server is unreachable without leaking token from thrown error', async () => {
  const { stdout, stderr, getOut, getErr } = createStreams();
  const code = await runDoctor({
    env: { GITDUDA_MCP_TOKEN: SECRET_TOKEN, GITDUDA_MCP_URL: DEFAULT_URL },
    fetchImpl: async () => {
      throw new Error(`connect ECONNREFUSED with Bearer ${SECRET_TOKEN}`);
    },
    stdout,
    stderr,
  });

  assert.equal(code, 1);
  assert.match(getErr(), /\[FAIL\] initialize:/);
  assert.match(getErr(), /Gitduda está aberto com o MCP Server ativo/);
  assert.equal(getOut().includes(SECRET_TOKEN), false);
  assert.equal(getErr().includes(SECRET_TOKEN), false);
});

test('fails with exit code 1 on HTTP 401, 403 and 500 without leaking token from response body', async () => {
  for (const status of [401, 403, 500]) {
    const { stdout, stderr, getOut, getErr } = createStreams();
    const code = await runDoctor({
      env: { GITDUDA_MCP_TOKEN: SECRET_TOKEN, GITDUDA_MCP_URL: DEFAULT_URL },
      fetchImpl: async () => new Response(`leak ${SECRET_TOKEN}`, { status }),
      stdout,
      stderr,
    });

    assert.equal(code, 1);
    assert.match(getErr(), /\[FAIL\] initialize:/);
    assert.ok(getErr().includes(String(status)));
    assert.equal(getOut().includes(SECRET_TOKEN), false);
    assert.equal(getErr().includes(SECRET_TOKEN), false);
  }
});

test('fails with exit code 1 on invalid initialize response or missing protocolVersion', async () => {
  const responses = [
    () => new Response('not-json', { status: 200 }),
    () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: SECRET_TOKEN } }),
    () => Response.json({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'gitduda', version: '1.7.0' } } }),
  ];

  for (const responder of responses) {
    const { stdout, stderr, getOut, getErr } = createStreams();
    const code = await runDoctor({
      env: { GITDUDA_MCP_TOKEN: SECRET_TOKEN, GITDUDA_MCP_URL: DEFAULT_URL },
      fetchImpl: async () => responder(),
      stdout,
      stderr,
    });
    assert.equal(code, 1);
    assert.match(getErr(), /\[FAIL\] initialize:/);
    assert.equal(getOut().includes(SECRET_TOKEN), false);
    assert.equal(getErr().includes(SECRET_TOKEN), false);
  }
});

test('fails with exit code 1 when announced resources/list or prompts/list fails', async () => {
  const scenarios = [
    {
      name: 'resources/list HTTP 500',
      failMethod: 'resources/list',
      response: () => new Response(`internal ${SECRET_TOKEN}`, { status: 500 }),
    },
    {
      name: 'resources/list JSON-RPC error',
      failMethod: 'resources/list',
      response: (id) => Response.json({ jsonrpc: '2.0', id, error: { code: -32603, message: SECRET_TOKEN } }),
    },
    {
      name: 'resources/list missing array',
      failMethod: 'resources/list',
      response: (id) => Response.json({ jsonrpc: '2.0', id, result: { resources: 'not-an-array' } }),
    },
    {
      name: 'prompts/list HTTP 502',
      failMethod: 'prompts/list',
      response: () => new Response(`gateway ${SECRET_TOKEN}`, { status: 502 }),
    },
    {
      name: 'prompts/list JSON-RPC error',
      failMethod: 'prompts/list',
      response: (id) => Response.json({ jsonrpc: '2.0', id, error: { code: -32602, message: SECRET_TOKEN } }),
    },
    {
      name: 'prompts/list missing array',
      failMethod: 'prompts/list',
      response: (id) => Response.json({ jsonrpc: '2.0', id, result: {} }),
    },
  ];

  for (const scenario of scenarios) {
    const { stdout, stderr, getOut, getErr } = createStreams();
    const code = await runDoctor({
      env: { GITDUDA_MCP_TOKEN: SECRET_TOKEN, GITDUDA_MCP_URL: DEFAULT_URL },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.method === scenario.failMethod) {
          return scenario.response(body.id);
        }
        if (body.method === 'initialize') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-06-18',
              serverInfo: { name: 'gitduda', version: '1.7.0' },
              capabilities: { tools: {}, resources: {}, prompts: {} },
            },
          });
        }
        if (body.method === 'tools/list') {
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [] } });
        }
        if (body.method === 'resources/list') {
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { resources: [] } });
        }
        if (body.method === 'prompts/list') {
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { prompts: [] } });
        }
        throw new Error(`Unexpected method: ${body.method}`);
      },
      stdout,
      stderr,
    });

    assert.equal(code, 1, `Expected exit code 1 for ${scenario.name}`);
    assert.ok(getErr().includes(`[FAIL] ${scenario.failMethod}:`), `Expected [FAIL] ${scenario.failMethod} for ${scenario.name}`);
    assert.equal(getOut().includes(SECRET_TOKEN), false);
    assert.equal(getErr().includes(SECRET_TOKEN), false);
  }
});

test('bin --help lists --doctor and --doctor without config exits with code 2', async (t) => {
  const bin = fileURLToPath(new URL('../bin/mcp-server.mjs', import.meta.url));

  const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('--doctor'));

  const emptyHome = await mkdtemp(join(tmpdir(), 'gitduda-doctor-cli-'));
  t.after(() => rm(emptyHome, { recursive: true, force: true }));
  const cleanEnv = { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome };
  delete cleanEnv.GITDUDA_MCP_TOKEN;
  delete cleanEnv.GITDUDA_MCP_URL;

  const doctor = spawnSync(process.execPath, [bin, '--doctor'], {
    encoding: 'utf8',
    env: cleanEnv,
  });
  assert.equal(doctor.status, 2);
  assert.match(doctor.stderr, /\[FAIL\] config:/);
});
