import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createLegacyCompatibilityProxy } from './legacy-compat.mjs';

let upstream, proxy, url;
const seen = [];
const log = [];
const sid = 'test-session';
const token = 'Bearer test-token';
const endpoint = '/nested/mcp?instance=test';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
}
function close(server) {
  return new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}
function json(res, code, data, headers = {}) {
  res.writeHead(code, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(data));
}
function sse(res, data, headers = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream', ...headers });
  res.write('event: message\n');
  res.end('data: ' + JSON.stringify(data) + '\n\n');
}
before(async () => {
  upstream = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let msg; try { msg = JSON.parse(raw); } catch {}
    seen.push({ path: req.url, method: req.method, headers: req.headers, msg });
    if (req.headers.authorization !== token) return json(res, 401, { error: 'unauthorized' });
    if (req.url.startsWith('/.well-known/')) return json(res, 404, { error: 'not found' });
    if (req.method === 'GET') return sse(res, { jsonrpc: '2.0', method: 'notifications/test' });
    if (req.method === 'DELETE') return res.writeHead(200).end();
    const id = msg?.id;
    const reply = result => ({ jsonrpc: '2.0', id, result });
    const error = (code, message) => ({ jsonrpc: '2.0', id: null, error: { code, message } });
    if (msg?.method === 'initialize') return sse(res, reply({ protocolVersion: '2025-11-25' }), { 'mcp-session-id': sid });
    if (msg?.method === 'notifications/initialized') return res.writeHead(202).end();
    if (req.headers['x-mode'] === 'unrelated') return json(res, 500, error(-32603, 'Database failure'));
    if (req.headers['x-mode'] === 'modern') return json(res, 200, reply({ supportedVersions: ['2026-07-28'] }));
    if (!req.headers['mcp-session-id']) return json(res, 500, error(-32603, 'Missing mcp-session-id header'));
    if (msg?.method === 'tools/list') return sse(res, reply({ tools: [{ name: 'test' }] }), { 'mcp-session-id': sid });
    if (msg?.method === 'tools/call') return sse(res, reply({ content: [], isError: false }), { 'mcp-session-id': sid });
    return json(res, 200, error(-32601, 'Method not found'));
  });
  await listen(upstream);
  proxy = createLegacyCompatibilityProxy('http://127.0.0.1:' + upstream.address().port + endpoint, { log: line => log.push(line) });
  await listen(proxy);
  url = 'http://127.0.0.1:' + proxy.address().port;
});
after(async () => { await close(proxy); await close(upstream); });

function call(method, id = 1, headers = {}, params = {}) {
  return fetch(url + endpoint, {
    method: 'POST',
    headers: { authorization: token, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, params }),
  });
}

test('modern discover maps only known legacy error to fallback-compatible 400', async () => {
  const response = await call('server/discover', 'probe-1', { 'mcp-protocol-version': '2026-07-28' }, { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { jsonrpc: '2.0', id: 'probe-1', error: { code: -32601, message: 'Method not found' } });
  assert.equal(seen.at(-1).path, endpoint);
  assert.equal(seen.at(-1).headers.authorization, token);
  assert.equal(seen.at(-1).headers['mcp-protocol-version'], '2026-07-28');
  assert.equal(response.headers.get('mcp-session-id'), null);
  assert.equal(log.length, 1);
});

test('classic initialize, notification, tools list and tool call preserve session and SSE', async () => {
  const init = await call('initialize', 2);
  assert.equal(init.status, 200);
  assert.equal(init.headers.get('mcp-session-id'), sid);
  assert.match(await init.text(), /2025-11-25/);
  const headers = { 'mcp-session-id': sid, 'mcp-protocol-version': '2025-11-25' };
  const n = await call('notifications/initialized', null, headers);
  assert.equal(n.status, 202);
  assert.equal(await n.text(), '');
  const list = await call('tools/list', 4, headers);
  assert.equal(list.status, 200);
  assert.equal(list.headers.get('mcp-session-id'), sid);
  assert.equal(list.headers.get('content-type'), 'text/event-stream');
  assert.match(await list.text(), /"name":"test"/);
  const before = seen.length;
  const tool = await call('tools/call', 5, headers, { name: 'test', arguments: {} });
  assert.match(await tool.text(), /"isError":false/);
  assert.equal(seen.length, before + 1);
  assert.equal(seen.at(-1).headers['mcp-session-id'], sid);
  assert.equal(seen.at(-1).headers.authorization, token);
  for (const method of ['GET', 'DELETE']) {
    const response = await fetch(url + endpoint, { method, headers: { authorization: token, ...headers } });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(seen.at(-1).method, method);
    assert.equal(seen.at(-1).headers['mcp-session-id'], sid);
  }
});

test('auth failures are not hidden', async () => {
  const response = await call('server/discover', 6, { authorization: 'Bearer invalid' });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'unauthorized' });
});

test('unrelated 500 errors pass through', async () => {
  const response = await call('server/discover', 7, { 'x-mode': 'unrelated' });
  assert.equal(response.status, 500);
  assert.equal((await response.json()).error.message, 'Database failure');
});

test('a modern server succeeds unchanged', async () => {
  const response = await call('server/discover', 8, { 'x-mode': 'modern' });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).result.supportedVersions, ['2026-07-28']);
});

test('sessionful discover preserves upstream method-not-found', async () => {
  const response = await call('server/discover', 9, { 'mcp-session-id': sid });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).error.code, -32601);
});

test('headerless tool calls are not rewritten or retried', async () => {
  const before = seen.length;
  const response = await call('tools/call', 10, {}, { name: 'test' });
  assert.equal(response.status, 500);
  assert.equal((await response.json()).error.message, 'Missing mcp-session-id header');
  assert.equal(seen.length, before + 1);
});

test('OAuth metadata paths and query strings are forwarded', async () => {
  const response = await fetch(url + '/.well-known/oauth-protected-resource/nested/mcp?x=1', { headers: { authorization: token } });
  assert.equal(response.status, 404);
  assert.equal(seen.at(-1).path, '/.well-known/oauth-protected-resource/nested/mcp?x=1');
  await response.text();
});

test('CLI reports an ephemeral loopback port only after listening and shuts down', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'legacy-compat-test-'));
  const ready = join(dir, 'port');
  const child = spawn(process.execPath, [new URL('./legacy-compat.mjs', import.meta.url).pathname], {
    env: { ...process.env, LEGACY_UPSTREAM_URL: 'http://127.0.0.1:' + upstream.address().port + endpoint,
      LEGACY_PROXY_PORT: '0', LEGACY_READY_FILE: ready }, stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  try {
    let port;
    for (let i = 0; i < 50; i++) {
      try { port = Number(await readFile(ready, 'utf8')); break; }
      catch { await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    assert.ok(port > 0);
    const response = await fetch('http://127.0.0.1:' + port + endpoint, {
      method: 'POST', headers: { authorization: token, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'server/discover' }),
    });
    assert.equal(response.status, 400);
    await response.text();
  } finally {
    child.kill('SIGTERM');
    const [code] = await exited;
    await rm(dir, { recursive: true, force: true });
    assert.equal(code, 0);
  }
});
