/** @jest-environment node */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import manifest from './__fixtures__/manifest.json';

// The recorded chat responses are the committed bytes the recorder saved (README.md, manifest.json).
describe('research chat fixtures', () => {
  const entries = Object.values(manifest as Record<string, { file: string; sha256: string; status: number }>);

  it('match the sha256 the recorder wrote', () => {
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      const bytes = readFileSync(join(__dirname, '__fixtures__', e.file));
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(e.sha256);
    }
  });

  it('cover a verified answer, a refusal, a Stop, the lists, search, a 422 and a 404', () => {
    const files = entries.map((e) => e.file);
    for (const f of ['stream-answer.sse', 'stream-refusal.sse', 'stream-stopped.sse', 'chat-stopped.json', 'list-recent.json',
      'search.json', 'sections.json', 'rename-too-long.json', 'not-found.json']) {
      expect(files).toContain(f);
    }
    expect(entries.find((e) => e.file === 'rename-too-long.json')?.status).toBe(422);
    expect(entries.find((e) => e.file === 'not-found.json')?.status).toBe(404);
  });
});
