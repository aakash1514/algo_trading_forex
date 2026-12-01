import { readFileSync } from 'fs';
import { join } from 'path';
import {
  SECTION_NAME_MAX_CHARS,
  SseParser,
  TITLE_MAX_CHARS,
  chatErrorKind,
  dateGroup,
  groupByDate,
  nameProblem,
} from './research-chat';
import type { ChatConversation } from '../types/research-chat.types';

const FIXTURES = join(__dirname, '../components/research/chat/__fixtures__');

describe('nameProblem (mirrors research-agent chat_text.py)', () => {
  it('counts code points after trimming: 60 for titles, 40 for sections', () => {
    expect(TITLE_MAX_CHARS).toBe(60);
    expect(SECTION_NAME_MAX_CHARS).toBe(40);
    expect(nameProblem(`  ${'t'.repeat(60)}  `, 60)).toBeNull();
    expect(nameProblem('t'.repeat(61), 60)).toBe('at most 60 characters');
    expect(nameProblem('\u{1F310}'.repeat(60), 60)).toBeNull(); // 120 UTF-16 units, 60 code points
    expect(nameProblem('\u{1F310}'.repeat(61), 60)).toBe('at most 60 characters');
    expect(nameProblem('   ', 60)).toBe("can't be empty");
  });

  it.each(['\u202e', '\u2066', '\u200b', '\ufeff', '\u0007', '\n', '\u2028', '\ue000', '\u3164'])(
    'refuses control, invisible and bidi characters (%j)',
    (ch) => {
      expect(nameProblem(`EUR${ch}USD`, 60)).toMatch(/control, invisible or text-direction/);
    },
  );
});

describe('date groups (the browser timezone)', () => {
  // Local wall-clock times: the test means "today at 09:00 here", whatever TZ jest runs in
  const now = new Date(2026, 11, 2, 9, 0); // 2026-12-02 09:00 local
  const at = (y: number, m: number, d: number, h = 12) => new Date(y, m, d, h).toISOString();

  it('splits by local calendar day, not by 24-hour periods', () => {
    expect(dateGroup(at(2026, 11, 2, 0), now)).toBe('Today');
    expect(dateGroup(at(2026, 11, 1, 23), now)).toBe('Yesterday'); // 10 hours ago, but yesterday
    expect(dateGroup(at(2026, 11, 1, 0), now)).toBe('Yesterday');
    expect(dateGroup(at(2026, 10, 30), now)).toBe('Previous 7 days');
    expect(dateGroup(at(2026, 10, 25), now)).toBe('Previous 7 days'); // 7 days
    expect(dateGroup(at(2026, 10, 24), now)).toBe('Older'); // 8 days
    expect(dateGroup(at(2020, 0, 1), now)).toBe('Older');
  });

  it('keeps the server order inside each group and the groups in order', () => {
    const chat = (id: string, updatedAt: string) => ({ id, updatedAt }) as ChatConversation;
    const groups = groupByDate(
      [chat('a', at(2026, 11, 2)), chat('b', at(2026, 11, 2, 1)), chat('c', at(2026, 10, 1)), chat('d', at(2026, 11, 1))],
      now,
    );
    expect(groups.map((g) => [g.group, g.chats.map((c) => c.id)])).toEqual([
      ['Today', ['a', 'b']],
      ['Yesterday', ['d']],
      ['Older', ['c']],
    ]);
  });
});

describe('SseParser', () => {
  const recorded = readFileSync(join(FIXTURES, 'stream-answer.sse'), 'utf8');

  it.each([1, 7, 64, 100000])('reads the recorded stream however it is chunked (%i characters a chunk)', (size) => {
    const parser = new SseParser();
    const events = [];
    for (let i = 0; i < recorded.length; i += size) events.push(...parser.push(recorded.slice(i, i + size)));
    expect(events[0].event).toBe('start');
    expect(events.at(-1)?.event).toBe('done');
    const text = events.flatMap((e) => (e.event === 'delta' ? [e.data.text] : [])).join('');
    const done = events.at(-1);
    expect(done?.event === 'done' && done.data.message.content).toBe(text);
    expect(events.filter((e) => e.event === 'progress').length).toBeGreaterThan(0);
  });

  it('skips keep-alive comments and unknown events, and accepts CRLF', () => {
    const parser = new SseParser();
    expect(parser.push(': ping\n\nevent: other\ndata: {}\n\n')).toEqual([]);
    expect(parser.push('event: delta\r\ndata: {"text":"a"}\r\n\r\n')).toEqual([{ event: 'delta', data: { text: 'a' } }]);
  });
});

describe('chatErrorKind', () => {
  it('maps the recorded 404 and the quota and busy answers', () => {
    const notFound = JSON.parse(readFileSync(join(FIXTURES, 'not-found.json'), 'utf8'));
    expect(chatErrorKind(404, notFound)).toBe('not_found');
    expect(chatErrorKind(409, { detail: { code: 'busy' } })).toBe('busy');
    expect(chatErrorKind(429, { detail: { code: 'daily_limit' } })).toBe('daily_limit');
    expect(chatErrorKind(503)).toBe('unavailable');
    expect(chatErrorKind('network')).toBe('network');
  });
});
