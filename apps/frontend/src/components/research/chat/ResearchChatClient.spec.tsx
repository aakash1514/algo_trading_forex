/** @jest-environment ./test/jsdom-with-fetch.cjs */
import { readFileSync } from 'fs';
import { join } from 'path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider } from 'react-redux';
import { makeStore, store } from '../../../store';
import { baseApi } from '../../../store/api/base.api';
import { setCredentials } from '../../../store/slices/auth.slice';
import { ResearchChatClient } from './ResearchChatClient';

// The whole page through the real RTK Query endpoints and the real streaming hook; only fetch is mocked, and it
// answers with the real recorded research-agent bodies (__fixtures__/README.md), streamed in small chunks.
const FIX = join(__dirname, '__fixtures__');
const bytes = (name: string) => readFileSync(join(FIX, name));
const fixture = (name: string) => JSON.parse(bytes(name).toString('utf8'));
const json = (name: string, status = 200) =>
  new Response(bytes(name), { status, headers: { 'Content-Type': 'application/json' } });

const chat = fixture('chat.json');
const stopped = fixture('chat-stopped.json');
const recent = fixture('list-recent.json');
const answerEvent = bytes('stream-answer.sse').toString('utf8').split('\n\n')[0];
const answerChatId: string = JSON.parse(answerEvent.slice(answerEvent.indexOf('data: ') + 6)).conversation.id;
const stoppedEvent = bytes('stream-stopped.sse').toString('utf8').split('\n\n')[0];
const stoppedChatId: string = JSON.parse(stoppedEvent.slice(stoppedEvent.indexOf('data: ') + 6)).conversation.id;

function sse(name: string, hold?: AbortSignal | null): Response {
  const body = bytes(name);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < body.length; i += 61) controller.enqueue(new Uint8Array(body.subarray(i, i + 61)));
      if (hold) hold.addEventListener('abort', () => controller.error(new DOMException('The operation was aborted.', 'AbortError')));
      else controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

interface Call {
  method: string;
  url: URL;
  auth: string | null;
  body: unknown;
  signal: AbortSignal | null;
}

type Handler = (call: Call) => Response | Promise<Response> | undefined;

function mockFetch(handler: Handler) {
  const calls: Call[] = [];
  const spy = jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input), 'http://localhost/');
    const method = req ? req.method : (init?.method ?? 'GET');
    const headers = new Headers(req ? req.headers : init?.headers);
    const raw = req ? await req.clone().text() : (init?.body as string | undefined);
    const call = { method, url, auth: headers.get('Authorization'), body: raw ? JSON.parse(raw) : undefined, signal: init?.signal ?? req?.signal ?? null };
    calls.push(call);
    const custom = await handler(call);
    if (custom) return custom;
    const path = url.pathname;
    if (method === 'GET' && path === '/api/research/sections') return json('sections.json');
    if (method === 'GET' && path === '/api/research/chats') {
      const view = url.searchParams.get('view');
      return json(view === 'pinned' ? 'list-pinned.json' : view === 'archived' ? 'list-archived.json' : 'list-recent.json');
    }
    if (method === 'GET' && path === `/api/research/chats/${chat.conversation.id}`) return json('chat.json');
    if (method === 'GET' && path === `/api/research/chats/${stopped.conversation.id}`) return json('chat-stopped.json');
    if (method === 'GET' && path === '/api/research/search') return json('search.json');
    throw new Error(`unexpected ${method} ${url.pathname}${url.search}`);
  });
  return { calls, spy };
}

const posts = (calls: Call[]) => calls.filter((c) => c.method === 'POST' && c.url.pathname.startsWith('/api/research/chats'));

// A stream whose first event (start) arrives at once and the rest only when `release` resolves: a question
// still being answered on the server.
function heldSse(name: string, release: Promise<void>): Response {
  const body = bytes(name);
  const firstEnd = body.indexOf('\n\n') + 2;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(body.subarray(0, firstEnd)));
      void release.then(() => {
        controller.enqueue(new Uint8Array(body.subarray(firstEnd)));
        controller.close();
      });
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function setup() {
  render(
    <Provider store={store}>
      <ResearchChatClient />
    </Provider>,
  );
  return { box: screen.getByLabelText('Question') as HTMLTextAreaElement };
}

function send(box: HTMLTextAreaElement, text: string) {
  fireEvent.change(box, { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
}

describe('ResearchChatClient', () => {
  beforeEach(() => {
    store.dispatch(baseApi.util.resetApiState());
    store.dispatch(setCredentials({ accessToken: 'tok', user: { id: 'u1' } as never }));
    window.history.replaceState(null, '', '/research');
  });
  afterEach(() => jest.restoreAllMocks());

  it('streams a new chat: live progress, then the verified answer, and opens the chat', async () => {
    expect(chat.conversation.id).toBe(answerChatId);
    const { calls } = mockFetch((c) => (c.method === 'POST' ? sse('stream-answer.sse') : undefined));
    const { box } = setup();
    send(box, chat.messages[0].content);

    await waitFor(() => expect(screen.getAllByTestId('report-answer').length).toBeGreaterThan(0));
    const [post] = posts(calls);
    expect(post.url.pathname).toBe('/api/research/chats');
    expect(post.body).toEqual({ question: chat.messages[0].content });
    expect(post.auth).toBe('Bearer tok');
    expect(window.location.search).toBe(`?chat=${answerChatId}`);
    const answer = chat.messages[1];
    expect(screen.getAllByTestId('report-answer-text')[0].textContent).toBe(answer.content);
    expect(posts(calls)).toHaveLength(1);
  });

  it('Stop aborts the request; the page then shows what the server saved', async () => {
    let signal: AbortSignal | null = null;
    const { calls } = mockFetch((c) => {
      if (c.method !== 'POST') return undefined;
      signal = c.signal;
      return sse('stream-stopped.sse', c.signal);
    });
    const { box } = setup();
    send(box, stopped.messages[0].content);

    await screen.findByText('Thinking…');
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect((signal as AbortSignal | null)?.aborted).toBe(true);

    expect(await screen.findByTestId('chat-answer-stopped')).toBeTruthy();
    expect(screen.getByTestId('chat-answer-stopped').textContent).toContain('stopped before a verified answer');
    expect(calls.some((c) => c.method === 'GET' && c.url.pathname === `/api/research/chats/${stoppedChatId}`)).toBe(true);
    expect(posts(calls)).toHaveLength(1); // never re-sent
    expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy();
  });

  it('refreshes the session once on a 401 before the stream starts, then asks again', async () => {
    const { calls } = mockFetch((c) => {
      if (c.url.pathname === '/api/auth/refresh') {
        return new Response(JSON.stringify({ accessToken: 'tok2', user: { id: 'u1' } }), { status: 200 });
      }
      if (c.method !== 'POST') return undefined;
      return c.auth === 'Bearer tok'
        ? new Response(JSON.stringify({ detail: 'Invalid or expired token' }), { status: 401 })
        : sse('stream-answer.sse');
    });
    const { box } = setup();
    send(box, chat.messages[0].content);

    await waitFor(() => expect(screen.getAllByTestId('report-answer').length).toBeGreaterThan(0));
    expect(posts(calls).map((c) => c.auth)).toEqual(['Bearer tok', 'Bearer tok2']);
    expect(calls.filter((c) => c.url.pathname === '/api/auth/refresh')).toHaveLength(1);
  });

  it("opens the chat in the URL, and shows the server's 404 for a follow-up without retrying", async () => {
    window.history.replaceState(null, '', `/research?chat=${chat.conversation.id}`);
    const { calls } = mockFetch((c) =>
      c.method === 'POST' ? json('not-found.json', 404) : undefined,
    );
    const { box } = setup();
    await waitFor(() => expect(screen.getAllByTestId('chat-user-message')).toHaveLength(2));
    send(box, 'What about GBP/USD in 2022?');

    expect((await screen.findByTestId('chat-ask-error')).textContent).toBe("This chat doesn't exist or isn't yours.");
    expect(posts(calls).map((c) => c.url.pathname)).toEqual([`/api/research/chats/${chat.conversation.id}/messages`]);
  });

  it('lists chats in date groups and searches with a snippet', async () => {
    mockFetch(() => undefined);
    setup();
    for (const c of recent.items) expect(await screen.findByText(c.title)).toBeTruthy();
    expect(screen.getAllByTestId(/^chat-group-/).length).toBeGreaterThan(0);

    fireEvent.change(screen.getByLabelText('Search chats'), { target: { value: 'EUR/USD 2022' } });
    const results = await screen.findByTestId('chat-search-results', {}, { timeout: 3000 });
    const search = fixture('search.json');
    await waitFor(() => expect(within(results).getAllByTestId('chat-search-snippet')[0].textContent).toBe(search.items[0].snippet));
  });

  it('refuses a 61-character title before sending, and deletes only after the exact confirmation', async () => {
    const { calls } = mockFetch((c) => (c.method === 'DELETE' ? new Response(null, { status: 204 }) : undefined));
    setup();
    const title: string = recent.items[0].title;
    await screen.findByText(title);

    fireEvent.click(screen.getByRole('button', { name: `Actions for ${title}` }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    fireEvent.change(screen.getByLabelText('Chat title'), { target: { value: 't'.repeat(61) } });
    expect(screen.getByRole('alert').textContent).toBe('A title at most 60 characters.');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: `Actions for ${title}` }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(`Delete '${title}'? This can't be undone.`)).toBeTruthy();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' })));
    await waitFor(() =>
      expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url.pathname)).toEqual([
        `/api/research/chats/${recent.items[0].id}`,
      ]),
    );
  });

  // One chat open in two places, the same server behind them. The server's chat is the recorded chat.json cut
  // to how far the follow-up has got; the follow-up is the recorded stream-refusal.sse (its question and answer
  // are chat.json's 3rd and 4th messages). Each page has its own store: tabs share no cache.
  function twoPlaces() {
    const id: string = chat.conversation.id;
    const [q1, a1, q2, a2] = chat.messages;
    const server = { saved: [q1, a1] as unknown[] };
    const asking = [q1, a1, q2, { ...a2, content: '', status: 'streaming', report: null }];
    let release!: () => void;
    // the answer is saved, then (in the asking tab) the rest of its stream arrives
    const answered = new Promise<void>((resolve) => (release = resolve)).then(() => void (server.saved = chat.messages));
    const { calls } = mockFetch((c) => {
      if (c.method === 'GET' && c.url.pathname === `/api/research/chats/${id}`) {
        return new Response(JSON.stringify({ ...chat, messages: server.saved }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (c.method === 'POST' && c.url.pathname === `/api/research/chats/${id}/messages`) {
        server.saved = asking;
        return heldSse('stream-refusal.sse', answered);
      }
      return undefined;
    });
    window.history.replaceState(null, '', `/research?chat=${id}`);
    const page = () => {
      const s = makeStore();
      s.dispatch(setCredentials({ accessToken: 'tok', user: { id: 'u1' } as never }));
      return within(render(<Provider store={s}><ResearchChatClient /></Provider>).container);
    };
    const chatReads = () => calls.filter((c) => c.method === 'GET' && c.url.pathname === `/api/research/chats/${id}`).length;
    return { q1, q2, a2, server, asking, release, calls, page, chatReads };
  }

  it('two tabs in one browser: a question asked in the first shows in the second by itself, then its final answer', async () => {
    const { q1, q2, a2, release, calls, page } = twoPlaces();
    const [one, two] = [page(), page()];
    for (const tab of [one, two]) await waitFor(() => expect(tab.getAllByTestId('chat-user-message')).toHaveLength(1));

    // tab 1 asks; tab 2 gets no focus, no visibility change, no reload
    fireEvent.change(one.getByLabelText('Question'), { target: { value: q2.content } });
    fireEvent.click(one.getByRole('button', { name: 'Send' }));
    await one.findByRole('button', { name: 'Stop' });
    await waitFor(() => expect(two.getAllByTestId('chat-user-message').map((m) => m.textContent)).toEqual([q1.content, q2.content]));
    expect(two.getByTestId('chat-answer-in-progress').textContent).toContain('in another tab or device');

    // the answer ends in tab 1: tab 2 shows the saved final answer
    release();
    await waitFor(() => expect(two.queryByTestId('chat-answer-in-progress')).toBeNull(), { timeout: 5000 });
    expect(two.getAllByText(a2.content).length).toBeGreaterThan(0);
    expect(posts(calls)).toHaveLength(1);
  });

  it.each([
    ['the window gets focus', () => window.dispatchEvent(new Event('focus'))],
    ['the tab becomes visible', () => document.dispatchEvent(new Event('visibilitychange'))],
  ])('a question asked on another device shows when %s, and its answer when it ends', async (_name, toFront) => {
    const { q1, q2, a2, server, asking, release, page, chatReads } = twoPlaces();
    jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const here = page();
    await waitFor(() => expect(here.getAllByTestId('chat-user-message')).toHaveLength(1));
    const reads = chatReads();

    server.saved = asking; // asked elsewhere: nothing reaches this browser
    act(() => toFront());
    await waitFor(() => expect(here.getAllByTestId('chat-user-message').map((m) => m.textContent)).toEqual([q1.content, q2.content]));
    expect(chatReads()).toBe(reads + 1);
    expect(here.getByTestId('chat-answer-in-progress').textContent).toContain('in another tab or device');

    release(); // the answer is saved elsewhere; this page polls the streaming row until it is final
    await waitFor(() => expect(here.queryByTestId('chat-answer-in-progress')).toBeNull(), { timeout: 5000 });
    expect(here.getAllByText(a2.content).length).toBeGreaterThan(0);
  });
});
