import { Readable } from 'stream';
import type { IncomingMessage, ServerResponse } from 'http';
import { DRAWINGS_BODY_LIMIT, DRAWINGS_DRAIN_CAP, drawingsBodyReader } from './drawings-body';

// The drawings route's own JSON reader, without a server: which requests it takes, and what
// it does with them. The real app over HTTP is drawings.db.spec.ts.
const PATH = '/api/replay/sessions/00000000-0000-4000-8000-000000000001/drawings';

function request(method: string, url: string, body: string | null, headers: Record<string, string> = {}) {
  const stream = Readable.from(body === null ? [] : [Buffer.from(body)]) as unknown as IncomingMessage & { body?: unknown };
  Object.assign(stream, { method, url, headers: { 'content-type': 'application/json', ...headers } });
  return stream;
}
function response() {
  const res = { statusCode: 200, headers: {} as Record<string, string>, ended: null as string | null,
    setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; }, end(text: string) { this.ended = text; } };
  return res;
}
const runReader = (req: IncomingMessage & { body?: unknown }) => new Promise<{ next: boolean; res: ReturnType<typeof response> }>((resolve) => {
  const res = response();
  const done = { settled: false };
  res.end = function end(text: string) { this.ended = text; if (!done.settled) { done.settled = true; resolve({ next: false, res }); } };
  drawingsBodyReader(req, res as unknown as ServerResponse, () => { done.settled = true; resolve({ next: true, res }); });
});

describe('drawingsBodyReader', () => {
  it('passes every other route and method through without reading the body', async () => {
    for (const [method, url] of [['PUT', '/api/replay/sessions/x/indicators'], ['GET', PATH], ['PATCH', '/api/replay/sessions/x'],
      ['PUT', `${PATH}/more`], ['PUT', '/api/replay/sessionsX/x/drawings']]) {
      const req = request(method, url, '{"a":1}');
      const out = await runReader(req);
      expect(out.next).toBe(true);
      expect(req.body).toBeUndefined();
      expect(req.readableEnded).toBe(false);
    }
  });

  it('parses this route\'s JSON (query string allowed) and marks the body read', async () => {
    const req = request('PUT', `${PATH}?x=1`, '{"version":0,"drawings":[]}');
    const out = await runReader(req);
    expect(out.next).toBe(true);
    expect(req.body).toEqual({ version: 0, drawings: [] });
    expect((req as unknown as { _body: boolean })._body).toBe(true);
  });

  it('refuses more than 256 KB, bad JSON, another charset and an encoding', async () => {
    const tooBig = await runReader(request('PUT', PATH, 'x'.repeat(DRAWINGS_BODY_LIMIT + 1)));
    expect([tooBig.next, tooBig.res.statusCode]).toEqual([false, 413]);
    const declared = await runReader(request('PUT', PATH, '{}', { 'content-length': String(DRAWINGS_BODY_LIMIT + 1) }));
    expect(declared.res.statusCode).toBe(413);
    const exact = request('PUT', PATH, JSON.stringify({ pad: 'x'.repeat(DRAWINGS_BODY_LIMIT - 10) }));
    expect((await runReader(exact)).next).toBe(true);
    expect((await runReader(request('PUT', PATH, '{"version":'))).res.statusCode).toBe(400);
    expect((await runReader(request('PUT', PATH, '{}', { 'content-type': 'application/json; charset=latin1' }))).res.statusCode).toBe(415);
    expect((await runReader(request('PUT', PATH, '{}', { 'content-encoding': 'gzip' }))).res.statusCode).toBe(415);
    expect(JSON.parse(tooBig.res.ended as string)).toEqual({ statusCode: 413, message: `At most ${DRAWINGS_BODY_LIMIT} bytes of drawings`, error: 'Payload Too Large' });
  });

  it('refuses a body that is not JSON (415) without parsing it', async () => {
    const req = request('PUT', PATH, 'a=1', { 'content-type': 'application/x-www-form-urlencoded' });
    const out = await runReader(req);
    expect([out.next, out.res.statusCode]).toEqual([false, 415]);
    expect(req.body).toBeUndefined();
    expect((await runReader(request('PUT', PATH, '{}', { 'content-type': 'text/plain' }))).res.statusCode).toBe(415);
  });

  it('refuses an oversized chunked body while reading it: at the chunk that passes 256 KB, not at the end', async () => {
    const CHUNK = 64 * 1024;
    let pulled = 0;
    let pulledAtRefusal = -1;
    let producedAtRefusal = -1;
    // 10 chunks of 64 KB (640 KB), produced one at a time as they are read; no Content-Length
    const stream = Readable.from((function* chunks() {
      for (let i = 0; i < 10; i += 1) { pulled += 1; yield Buffer.alloc(CHUNK, 0x20); }
    })()) as unknown as IncomingMessage & { body?: unknown };
    Object.assign(stream, { method: 'PUT', url: PATH, headers: { 'content-type': 'application/json' } });
    // chunks delivered to the reader (Readable.from may produce one ahead of delivery)
    let delivered = 0;
    stream.on('data', () => { delivered += 1; });
    const res = response();
    const ended = new Promise<void>((done) => {
      res.end = function end(text: string) { this.ended = text; pulledAtRefusal = delivered; producedAtRefusal = pulled; done(); };
    });
    let nextCalled = false;
    drawingsBodyReader(stream, res as unknown as ServerResponse, () => { nextCalled = true; });
    await ended;
    expect(res.statusCode).toBe(413);
    // 4 chunks are exactly 256 KB; the 5th passes the limit and is refused then, long
    // before the 10th (the source hasn't even produced most of them)
    expect(pulledAtRefusal).toBe(5);
    expect(producedAtRefusal).toBeLessThan(10);
    // what follows is drained and dropped (the client's connection is closed), never kept
    expect(nextCalled).toBe(false);
    expect(stream.body).toBeUndefined();
  });

  it('cuts an endless chunked body off once the discarded part passes the drain cap', async () => {
    const CHUNK = 64 * 1024;
    const stream = Readable.from((function* endless() { for (;;) yield Buffer.alloc(CHUNK, 0x20); })()) as unknown as IncomingMessage;
    Object.assign(stream, { method: 'PUT', url: PATH, headers: { 'content-type': 'application/json' } });
    let delivered = 0;
    stream.on('data', () => { delivered += 1; });
    const closed = new Promise<void>((done) => stream.on('close', () => done()));
    const res = response();
    drawingsBodyReader(stream, res as unknown as ServerResponse, () => undefined);
    await closed;
    expect(res.statusCode).toBe(413);
    // destroyed at the chunk that passes limit + cap; one more may already sit in the stream's buffer
    expect(delivered * CHUNK).toBeLessThanOrEqual(DRAWINGS_BODY_LIMIT + DRAWINGS_DRAIN_CAP + 2 * CHUNK);
  });

  it('takes a 250 KB body (under the limit) and parses it', async () => {
    const req = request('PUT', PATH, JSON.stringify({ pad: 'x'.repeat(250 * 1024 - 12) }));
    const out = await runReader(req);
    expect(out.next).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(req.body))).toBeLessThanOrEqual(DRAWINGS_BODY_LIMIT);
    expect((req.body as { pad: string }).pad.length).toBe(250 * 1024 - 12);
  });
});
