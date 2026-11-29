import { Readable } from 'stream';
import type { IncomingMessage, ServerResponse } from 'http';
import { DRAWINGS_BODY_LIMIT, drawingsBodyReader } from './drawings-body';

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

  it('leaves a non-JSON body to Nest', async () => {
    const req = request('PUT', PATH, 'a=1', { 'content-type': 'application/x-www-form-urlencoded' });
    expect((await runReader(req)).next).toBe(true);
    expect(req.body).toBeUndefined();
  });
});
