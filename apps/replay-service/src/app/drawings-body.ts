import type { IncomingMessage, ServerResponse } from 'http';

// The JSON body of PUT /api/replay/sessions/:id/drawings, read with a larger limit than every
// other route (owner decision, plan docs/plans/replay-drawings.md Q4): 200 drawings with
// 200-character notes are ~190 KB, above Nest's default 100 KB.
//
// Why a reader of our own: Nest's parser (body-parser 2, inside @nestjs/platform-express) is
// one global middleware, and body-parser isn't a dependency of ours. Adding it pulls new
// versions into the lockfile, so this route reads its own body instead. It is mounted before
// Nest's parser (configureApp runs before app.init registers that one). Once the request
// stream is consumed, body-parser sees it as finished and skips it, so every other route keeps
// the default limit and parser untouched.
//
// Strict: application/json only, UTF-8 only, no Content-Encoding, at most 256 KB, the
// response for a refusal is Nest's error shape. The size is refused while reading: a declared
// Content-Length over the limit before any byte is read, a chunked body as soon as it passes
// the limit (what was buffered is dropped; the rest is discarded as it arrives, up to
// DRAWINGS_DRAIN_CAP, then the connection is destroyed). Anything that
// isn't this route's PUT passes through untouched. Like Nest's own parser it runs before the
// JWT guard, so an unauthenticated request still costs at most one bounded read, then a 401.
//
// Why not express.json({ limit }) on this route (owner review of PR #23): the `express` our
// code can import is 4.22.2, a transitive devDependency of Nx's tooling (Nest runs on its own
// nested express 5.2.1, which isn't importable by name). Declaring it as a dependency (the
// runtime image installs with --omit=dev) flips 24 lockfile entries from dev to production.
export const DRAWINGS_BODY_LIMIT = 256 * 1024;
// After a chunked body is refused, how much more is discarded (so the client can read the
// 413) before the connection is destroyed: a chunked stream has no end we could wait for
export const DRAWINGS_DRAIN_CAP = 1024 * 1024;
const DRAWINGS_PATH = /^\/api\/replay\/sessions\/[^/]+\/drawings\/?$/;

type Next = (err?: unknown) => void;
type BodyRequest = IncomingMessage & { body?: unknown; _body?: boolean };

function refuse(res: ServerResponse, statusCode: number, error: string, message: string): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ statusCode, message, error }));
}

export function drawingsBodyReader(req: BodyRequest, res: ServerResponse, next: Next): void {
  if (req.method !== 'PUT' || !DRAWINGS_PATH.test((req.url ?? '').split('?')[0])) return next();
  const type = String(req.headers['content-type'] ?? '');
  // Not JSON: refused here, never handed to Nest's other parsers (urlencoded)
  if (!/^application\/json\s*(;|$)/i.test(type)) {
    req.resume();
    return refuse(res, 415, 'Unsupported Media Type', 'Drawings must be sent as application/json');
  }
  const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(type)?.[1];
  if (charset !== undefined && charset.toLowerCase() !== 'utf-8') {
    return refuse(res, 415, 'Unsupported Media Type', 'Drawings must be sent as UTF-8 JSON');
  }
  const encoding = String(req.headers['content-encoding'] ?? 'identity').toLowerCase();
  if (encoding !== 'identity') {
    return refuse(res, 415, 'Unsupported Media Type', 'Drawings must be sent without Content-Encoding');
  }
  const tooLarge = () => refuse(res, 413, 'Payload Too Large', `At most ${DRAWINGS_BODY_LIMIT} bytes of drawings`);
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > DRAWINGS_BODY_LIMIT) {
    // refused before reading a byte. The rest is discarded as it arrives (bounded by the
    // declared length) and the connection kept, so the client can finish sending and read
    // the 413 (closing mid-upload makes clients like fetch report a reset instead)
    req.resume();
    return tooLarge();
  }

  const chunks: Buffer[] = [];
  let size = 0;
  let over = false;
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (over) {
      // refused already: discarded as it arrives, and cut off past the drain cap (closing
      // at once would reset the connection on some systems and lose the 413 just sent)
      if (size > DRAWINGS_BODY_LIMIT + DRAWINGS_DRAIN_CAP) req.destroy();
      return;
    }
    if (size > DRAWINGS_BODY_LIMIT) {
      over = true;
      chunks.length = 0;
      tooLarge();
      return;
    }
    chunks.push(chunk);
  });
  req.on('error', (err) => { if (!over) next(err); });
  req.on('end', () => {
    if (over) return;
    const text = Buffer.concat(chunks).toString('utf8');
    let body: unknown = {};
    if (text.trim() !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        return refuse(res, 400, 'Bad Request', 'The body is not valid JSON');
      }
    }
    req.body = body;
    req._body = true; // body-parser's own "already parsed" mark, as well as the finished stream
    next();
  });
}
