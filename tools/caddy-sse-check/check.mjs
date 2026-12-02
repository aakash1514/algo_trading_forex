// Does a Server-Sent Events answer stream through the production Caddy, or does Caddy hold it back?
//
// Runs the real front door (the pinned caddy image from infra/docker-compose.prod.yml with
// infra/caddy/Caddyfile, DOMAIN=localhost) on a private Docker network, with a stand-in upstream named
// research-agent:3007 that answers POST /api/research/chats like research-agent does (text/event-stream,
// Cache-Control: no-cache, no-transform, X-Accel-Buffering: no, chunked) and sends one event a second for
// five seconds. A client then posts through Caddy over HTTPS asking for compression like a browser
// (Accept-Encoding: gzip, deflate, br, zstd), and once without it, and records when each chunk arrives.
// Streaming means the first event arrives long before the last one is sent; buffering means everything
// arrives at the end. The site-wide `encode zstd gzip` is the one place that could buffer.
//
//   node tools/caddy-sse-check/check.mjs          (Docker running; uses 127.0.0.1:18443; cleans up after)
//   node tools/caddy-sse-check/check.mjs --cache-control "no-cache"   (diagnosis: another Cache-Control)
// Each run checks small events (~30 bytes, a progress event) and large ones (2 KB, like `start` and `done`, past
// encode's 512-byte minimum).
//
// Exit 0 when both requests stream, 1 otherwise. Touches nothing but its own network and two containers.
import { execFileSync } from 'node:child_process';
import { request } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CADDYFILE = join(ROOT, 'infra/caddy/Caddyfile');
const compose = readFileSync(join(ROOT, 'infra/docker-compose.prod.yml'), 'utf8');
const CADDY_IMAGE = /image:\s*(caddy:[^\s]+)/.exec(compose)?.[1];
const PYTHON_IMAGE = 'python:3.12.10-slim-bookworm';
const NET = 'fx-sse-check';
const UPSTREAM = 'fx-sse-upstream';
const CADDY = 'fx-sse-caddy';
const PORT = 18443;
const EVENTS = 5;
const ccFlag = process.argv.indexOf('--cache-control');
const CACHE_CONTROL = ccFlag > 0 ? process.argv[ccFlag + 1] : 'no-cache, no-transform'; // research-agent's
if (!/^[a-z, =0-9-]+$/.test(CACHE_CONTROL)) throw new Error('--cache-control: letters, digits, commas, = and - only');

if (!CADDY_IMAGE) throw new Error('no caddy image in infra/docker-compose.prod.yml');

const UPSTREAM_PY = `
import http.server, time
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def do_POST(self):
        PAD = int(self.headers.get("x-pad") or 0)
        self.rfile.read(int(self.headers.get("content-length") or 0))
        self.send_response(200)
        for k, v in [("Content-Type", "text/event-stream; charset=utf-8"), ("Cache-Control", "${CACHE_CONTROL}"),
                     ("X-Accel-Buffering", "no"), ("Transfer-Encoding", "chunked")]:
            self.send_header(k, v)
        self.end_headers()
        for i in range(${EVENTS}):
            data = ("event: progress\\ndata: {\\"i\\":%d}\\n\\n" % i).encode()
            self.wfile.write(b"%x\\r\\n%s\\r\\n" % (len(data), data)); self.wfile.flush()
            time.sleep(1)
        self.wfile.write(b"0\\r\\n\\r\\n"); self.wfile.flush()
http.server.ThreadingHTTPServer(("0.0.0.0", 3007), H).serve_forever()
`;

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const quiet = (...args) => { try { docker(...args); } catch { /* already gone */ } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cleanup() {
  quiet('rm', '-f', CADDY, UPSTREAM);
  quiet('network', 'rm', NET);
}

function post(acceptEncoding, pad = 0) {
  return new Promise((resolvePost, reject) => {
    const started = Date.now();
    const arrivals = [];
    const chunks = [];
    const headers = { Host: 'localhost', 'Content-Type': 'application/json', Accept: 'text/event-stream' };
    if (acceptEncoding) headers['Accept-Encoding'] = acceptEncoding;
    headers['X-Pad'] = String(pad);
    const req = request(
      { host: '127.0.0.1', port: PORT, servername: 'localhost', path: '/api/research/chats', method: 'POST', headers,
        rejectUnauthorized: false }, // Caddy's own local CA for DOMAIN=localhost
      (res) => {
        res.on('data', (c) => { arrivals.push(Date.now() - started); chunks.push(c); });
        res.on('end', () => resolvePost({ status: res.statusCode, encoding: res.headers['content-encoding'] ?? 'none',
          type: res.headers['content-type'], arrivals, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    req.end('{"question":"streaming check"}');
  });
}

function decode(body, encoding) {
  if (encoding === 'gzip') return zlib.gunzipSync(body).toString();
  if (encoding === 'zstd') return zlib.zstdDecompressSync(body).toString();
  if (encoding === 'br') return zlib.brotliDecompressSync(body).toString();
  return body.toString();
}

async function main() {
  cleanup();
  docker('network', 'create', NET);
  docker('run', '-d', '--name', UPSTREAM, '--network', NET, '--network-alias', 'research-agent', PYTHON_IMAGE,
    'python', '-u', '-c', UPSTREAM_PY);
  docker('run', '-d', '--name', CADDY, '--network', NET, '-p', `127.0.0.1:${PORT}:443`, '-e', 'DOMAIN=localhost',
    '-v', `${CADDYFILE}:/etc/caddy/Caddyfile:ro`, CADDY_IMAGE);
  for (let i = 0; ; i += 1) { // Caddy is up once it answers TLS
    try { await post(undefined); break; } catch (err) { if (i > 40) throw err; await sleep(500); }
  }

  let ok = true;
  for (const [enc, pad] of [['gzip, deflate, br, zstd', 0], [undefined, 0], ['gzip, deflate, br, zstd', 2000],
    ['gzip', 2000], [undefined, 2000]]) {
    const r = await post(enc, pad);
    const text = decode(r.body, r.encoding);
    const events = (text.match(/^event: progress$/gm) ?? []).length;
    const first = r.arrivals[0];
    const last = r.arrivals.at(-1);
    // the upstream sends at 0, 1, 2, 3, 4 s: streamed, the first chunk is in long before the last
    const streamed = r.status === 200 && events === EVENTS && first < 1500 && last - first >= 3000;
    ok &&= streamed;
    console.log(`${streamed ? 'STREAMS ' : 'BUFFERED'} Accept-Encoding=${enc ?? '(none)'}, ${pad ? `${pad}-byte` : 'small'} events: status ${r.status}, ` +
      `content-encoding ${r.encoding}, ${events}/${EVENTS} events, ${r.arrivals.length} chunks at ` +
      `${r.arrivals.map((t) => `${(t / 1000).toFixed(1)}s`).join(' ')}`);
  }
  console.log(`caddy ${CADDY_IMAGE} with infra/caddy/Caddyfile, upstream Cache-Control "${CACHE_CONTROL}": ${ok ? 'SSE passes through unbuffered' : 'SSE is buffered'}`);
  return ok;
}

main()
  .then((ok) => { cleanup(); process.exit(ok ? 0 : 1); })
  .catch((err) => { cleanup(); console.error(err instanceof Error ? err.message : err); process.exit(1); });
