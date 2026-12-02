import type { ChatConversation, ChatStreamEvent } from '../types/research-chat.types';

// Mirrors research-agent's chat rules (chat_text.py, chat_store.py). The server decides; these only let the
// page say what is wrong before sending. Lengths count Unicode code points (Array.from), as the server does.
export const TITLE_MAX_CHARS = 60;
export const SECTION_NAME_MAX_CHARS = 40;
export const MAX_SECTIONS = 50;
export const SEARCH_MAX_CHARS = 200;

// Control (Cc), format (Cf: bidi and zero-width), surrogate, private-use and unassigned characters, line and
// paragraph separators, and the Hangul fillers that render as nothing
const DISALLOWED = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u2028\u2029\u115f\u1160\u3164\uffa0]/u;

export function nameProblem(raw: string, max: number): string | null {
  const value = raw.trim();
  if (!value) return "can't be empty";
  if (Array.from(value).length > max) return `at most ${max} characters`;
  if (DISALLOWED.test(value)) return "can't contain control, invisible or text-direction characters";
  return null;
}

// -- Date groups (the browser's own calendar days, i.e. its local timezone) ------------------------------

export type DateGroup = 'Today' | 'Yesterday' | 'Previous 7 days' | 'Older';
export const DATE_GROUPS: DateGroup[] = ['Today', 'Yesterday', 'Previous 7 days', 'Older'];

function localMidnight(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

// Whole local calendar days between two instants (DST-safe: counts midnights, not 24 h periods)
function daysBetween(earlier: Date, later: Date): number {
  const a = new Date(localMidnight(earlier));
  const b = new Date(localMidnight(later));
  let days = 0;
  for (const d = a; d < b && days < 9; d.setDate(d.getDate() + 1)) days += 1;
  return days;
}

export function dateGroup(updatedAt: string, now: Date = new Date()): DateGroup {
  const days = daysBetween(new Date(updatedAt), now);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days <= 7) return 'Previous 7 days';
  return 'Older';
}

export function groupByDate(chats: ChatConversation[], now: Date = new Date()): { group: DateGroup; chats: ChatConversation[] }[] {
  const groups = new Map<DateGroup, ChatConversation[]>();
  for (const c of chats) {
    const g = dateGroup(c.updatedAt, now);
    groups.set(g, [...(groups.get(g) ?? []), c]);
  }
  return DATE_GROUPS.filter((g) => groups.has(g)).map((g) => ({ group: g, chats: groups.get(g) ?? [] }));
}

// -- Server-Sent Events ---------------------------------------------------------------------------

// Reads an SSE stream piece by piece. A network chunk can end in the middle of an event (or of a UTF-8
// character: the caller decodes with TextDecoder's stream mode), so text is buffered until a blank line
// ends the event. Comment lines (": ping") keep the connection alive and are skipped.
export class SseParser {
  private buffer = '';

  push(text: string): ChatStreamEvent[] {
    this.buffer += text.replace(/\r\n?/g, '\n');
    const out: ChatStreamEvent[] = [];
    let end = this.buffer.indexOf('\n\n');
    while (end >= 0) {
      const block = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 2);
      const parsed = parseBlock(block);
      if (parsed) out.push(parsed);
      end = this.buffer.indexOf('\n\n');
    }
    return out;
  }
}

const KNOWN = new Set(['start', 'progress', 'delta', 'done']);

function parseBlock(block: string): ChatStreamEvent | null {
  let event = 'message';
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  if (!KNOWN.has(event) || data.length === 0) return null;
  return { event, data: JSON.parse(data.join('\n')) } as ChatStreamEvent;
}

// -- Errors before the stream starts (ordinary JSON responses) -------------------------------------

export type ChatErrorKind = 'not_found' | 'busy' | 'daily_limit' | 'unavailable' | 'invalid' | 'session' | 'network' | 'server';

export const CHAT_ERROR_MESSAGES: Record<ChatErrorKind, string> = {
  not_found: "This chat doesn't exist or isn't yours.",
  busy: 'An answer is still running in this chat. Stop it or wait for it first.',
  daily_limit: "You've reached today's limit of research questions. It resets at 00:00 UTC.",
  unavailable: 'The research agent is busy or unavailable. Try again in a minute.',
  invalid: 'The question was rejected; it needs 3 to 500 characters.',
  session: 'Your session has expired. Log in again.',
  network: 'The research agent could not be reached. Check your connection and that the service is running.',
  server: 'The research agent failed to answer. Try again in a minute.',
};

export function chatErrorKind(status: number | 'network', body?: unknown): ChatErrorKind {
  const code = (body as { detail?: { code?: string } } | undefined)?.detail?.code;
  if (status === 'network') return 'network';
  if (status === 404) return 'not_found';
  if (status === 409) return 'busy';
  if (status === 429 && code === 'daily_limit') return 'daily_limit';
  if (status === 429 || status === 503) return 'unavailable';
  if (status === 401) return 'session';
  if (status === 413 || status === 422) return 'invalid';
  return 'server';
}

// A server message about a name (422 invalid_text) is safe to show as it is; anything else gets a fixed text
export function nameErrorMessage(error: unknown): string {
  const data = (error as { data?: { detail?: { code?: string; message?: string } } } | undefined)?.data;
  if (data?.detail?.code === 'invalid_text' && data.detail.message) return data.detail.message;
  if (data?.detail?.code === 'section_limit') return `You can have at most ${MAX_SECTIONS} sections.`;
  const status = (error as { status?: unknown } | undefined)?.status;
  if (status === 404) return CHAT_ERROR_MESSAGES.not_found;
  if (status === 409) return CHAT_ERROR_MESSAGES.busy;
  return 'That change could not be saved. Try again.';
}
