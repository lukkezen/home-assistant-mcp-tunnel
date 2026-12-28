import http from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';
import { writeFileSync } from 'node:fs';

const MAX_REQUEST = 10 * 1024 * 1024;
const MAX_ERROR = 64 * 1024;
const fixedHopHeaders = ['connection', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function endToEnd(headers) {
  const result = { ...headers };
  const connection = String(result.connection ?? '').split(',').map(s => s.trim().toLowerCase());
  for (const name of [...fixedHopHeaders, ...connection]) delete result[name];
  return result;
}

function readBounded(stream, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    stream.on('data', chunk => {
      size += chunk.length;
      if (size <= max) chunks.push(chunk);
    });
    stream.on('end', () => resolve(size <= max ? Buffer.concat(chunks) : null));
    stream.on('error', reject);
    stream.on('aborted', () => reject(new Error('request aborted')));
  });
}

function discoveryRequest(req, body, pathname) {
  if (req.method !== 'POST' || req.headers['mcp-session-id'] !== undefined ||
      new URL(req.url, 'http://localhost').pathname !== pathname) return null;
  try {
    const msg = JSON.parse(body);
    if (msg?.jsonrpc !== '2.0' || msg.method !== 'server/discover' ||
        !(typeof msg.id === 'number' || typeof msg.id === 'string')) return null;
    return msg;
  } catch {
    return null;
  }
}

function isMissingSession(body) {
  try {
    const error = JSON.parse(body).error;
    return error?.code === -32603 &&
      error.message === 'Missing mcp-session-id header';
  } catch {
    return false;
  }
}

export function createLegacyCompatibilityProxy(upstream, { log = () => {} } = {}) {
  const target = new URL(upstream);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
    throw new Error('Expected HTTP(S) MCP server URL without embedded credentials');
  }
  const transport = target.protocol === 'https:' ? https : http;

  return http.createServer(async (req, res) => {
    let outgoing;
    req.on('aborted', () => outgoing?.destroy());
    res.on('close', () => { if (!res.writableEnded) outgoing?.destroy(); });

    try {
      // Only accept origin-form request targets. Never use client input to select
      // an upstream origin (including absolute-form or protocol-relative URLs).
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) {
        res.writeHead(400).end();
        return;
      }

      // Preserve endpoint path/query and OAuth metadata paths. Buffer only
      // POSTs to recognize an explicit discovery probe; all responses otherwise
      // stream unchanged (including SSE).
      const body = req.method === 'POST' ? await readBounded(req, MAX_REQUEST) : null;
      if (req.method === 'POST' && body === null) {
        res.writeHead(413).end();
        return;
      }
      const discovery = body && discoveryRequest(req, body, target.pathname);
      const headers = endToEnd(req.headers);
      headers.host = target.host;
      if (body !== null) headers['content-length'] = String(body.length);
      if (discovery) headers['accept-encoding'] = 'identity';

      outgoing = transport.request({
        hostname: target.hostname.replace(/^\[|\]$/g, ''),
        port: target.port || undefined,
        method: req.method,
        path: req.url,
        headers,
      }, incoming => {
        const responseHeaders = endToEnd(incoming.headers);
        const passThrough = () => {
          res.writeHead(incoming.statusCode, responseHeaders);
          incoming.pipe(res);
        };
        incoming.on('error', () => res.destroy());
        incoming.on('aborted', () => res.destroy());
        if (!discovery || incoming.statusCode !== 500 ||
            (incoming.headers['content-encoding'] && incoming.headers['content-encoding'] !== 'identity')) {
          passThrough();
          return;
        }

        // Rewrite ONLY the known legacy-session rejection of server/discover.
        // Never hide other errors (auth, overload, errors from tools/call, etc).
        const chunks = [];
        let size = 0;
        let streaming = false;
        incoming.on('data', chunk => {
          if (streaming) {
            if (!res.write(chunk)) {
              incoming.pause();
              res.once('drain', () => incoming.resume());
            }
            return;
          }
          size += chunk.length;
          if (size > MAX_ERROR) {
            streaming = true;
            res.writeHead(incoming.statusCode, responseHeaders);
            for (const buffered of chunks) res.write(buffered);
            if (!res.write(chunk)) {
              incoming.pause();
              res.once('drain', () => incoming.resume());
            }
            chunks.length = 0;
          } else chunks.push(chunk);
        });
        incoming.on('end', () => {
          if (streaming) return res.end();
          const response = Buffer.concat(chunks);
          if (!isMissingSession(response)) {
            res.writeHead(incoming.statusCode, responseHeaders);
            return res.end(response);
          }
          log('Legacy MCP discovery rejection normalized to HTTP 400 / Method not found');
          const payload = JSON.stringify({ jsonrpc: '2.0', id: discovery.id,
            error: { code: -32601, message: 'Method not found' } });
          res.writeHead(400, {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
            'cache-control': 'no-store',
          });
          res.end(payload);
        });
      });
      outgoing.on('error', () => {
        if (res.headersSent) res.destroy();
        else res.writeHead(502).end();
      });
      if (body !== null) outgoing.end(body);
      else req.pipe(outgoing);
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.LEGACY_PROXY_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid proxy port');
  const server = createLegacyCompatibilityProxy(process.env.LEGACY_UPSTREAM_URL,
    { log: message => console.error('[legacy-compat]', message) });
  server.listen(port, '127.0.0.1', () => {
    if (process.env.LEGACY_READY_FILE) writeFileSync(process.env.LEGACY_READY_FILE, String(server.address().port), { mode: 0o600 });
    console.error('[legacy-compat] listening on loopback');
  });
  const close = () => { server.close(); server.closeAllConnections(); };
  process.on('SIGTERM', close);
  process.on('SIGINT', close);
}
