'use client';

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useGetChatQuery, useLazyOlderMessagesQuery } from '../../../store/api/researchChat.api';
import type { ChatMessage } from '../../../types/research-chat.types';
import type { LiveAnswer } from '../../../hooks/useResearchStream';
import { MAX_QUESTION_CHARS, RESEARCH_DISCLAIMER, questionLength, questionProblem } from '../../../lib/research';
import { CHAT_ERROR_MESSAGES } from '../../../lib/research-chat';
import { cn } from '../../../lib/cn';
import { AssistantMessage, LiveAnswerView, UserBubble } from './ChatMessageView';

// One chat: its saved messages (the server's rows), the answer streaming in this tab, and the composer with
// Send and Stop. A message the server still marks "streaming" that isn't this tab's (another tab or device,
// or a refresh while it ran) is polled every 2 s until it is final. A question asked in another tab of this
// browser reaches this one through useChatChannel (ResearchChatClient); one asked on another device doesn't,
// so the chat is also read again whenever this tab comes back to the front (window focus, or the tab
// becoming visible). Either way a question still being answered shows as "streaming" and is polled.
const POLL_MS = 2000;

export function ChatView({
  chatId,
  live,
  running,
  onAsk,
  onStop,
}: {
  chatId: string | null;
  live: LiveAnswer | null;
  running: boolean;
  onAsk: (question: string) => void;
  onStop: () => void;
}) {
  const [question, setQuestion] = useState('');
  const [older, setOlder] = useState<ChatMessage[]>([]);
  const [before, setBefore] = useState<string | null>(null);
  const [loadOlder, olderState] = useLazyOlderMessagesQuery();
  const liveHere = live && live.chatId === chatId ? live : null;
  const liveId = liveHere?.assistantMessage?.id;
  const chat = useGetChatQuery(chatId ?? '', { skip: !chatId });
  const messages = chat.data?.messages ?? [];
  const elsewhere = messages.some((m) => m.status === 'streaming' && m.id !== liveId);
  const { refetch } = chat;
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setOlder([]);
    setBefore(null);
  }, [chatId]);
  useEffect(() => {
    if (chat.data && older.length === 0) setBefore(chat.data.nextBefore);
  }, [chat.data, older.length]);
  useEffect(() => {
    if (!elsewhere || running) return;
    const t = setInterval(() => void refetch(), POLL_MS);
    return () => clearInterval(t);
  }, [elsewhere, running, refetch]);
  useEffect(() => {
    if (!chatId || running) return;
    const readAgain = () => {
      if (document.visibilityState === 'visible') void refetch();
    };
    window.addEventListener('focus', readAgain);
    document.addEventListener('visibilitychange', readAgain);
    return () => {
      window.removeEventListener('focus', readAgain);
      document.removeEventListener('visibilitychange', readAgain);
    };
  }, [chatId, running, refetch]);
  useEffect(() => {
    bottom.current?.scrollIntoView?.({ block: 'end' });
  }, [messages.length, liveHere?.text, liveHere?.steps.length]);

  const problem = questionProblem(question);
  const canSend = !running && problem === null;

  function submit(e?: FormEvent) {
    e?.preventDefault();
    if (!canSend) return;
    onAsk(question.trim());
    setQuestion('');
  }

  function keyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Enter sends, Shift+Enter is a new line; never while an IME is composing
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  }

  async function earlier() {
    if (!chatId || !before) return;
    const { data } = await loadOlder({ id: chatId, before });
    if (data) {
      setOlder((prev) => [...data.messages, ...prev]);
      setBefore(data.nextBefore);
    }
  }

  // The saved rows, with this tab's live answer drawn in place of its row while it streams
  const shown = [...older, ...messages];
  const liveRunning = liveHere && (liveHere.phase === 'sending' || liveHere.phase === 'streaming');
  const savedHasLive = liveId ? shown.some((m) => m.id === liveId && m.status !== 'streaming') : false;

  return (
    <div className="flex h-full flex-col">
      <div className="flex-1 overflow-y-auto p-4 space-y-4" data-testid="chat-messages">
        <div className="rounded-lg border border-yellow-400/30 bg-yellow-400/10 px-4 py-2.5 text-[12px] text-yellow-300" role="note">
          {RESEARCH_DISCLAIMER} Answers cover the Dukascopy history (EUR/USD, GBP/USD, USD/JPY, XAU/USD, 2010-2022), your
          own backtest runs and the LSTM walk-forward evaluation; every number is checked against the data before it is shown.
        </div>
        {chat.isError && <p role="alert" className="text-[12px] text-accent-red">{CHAT_ERROR_MESSAGES.not_found}</p>}
        {before && (
          <button type="button" onClick={earlier} disabled={olderState.isFetching} className="text-[11px] text-accent-blue disabled:opacity-40">
            {olderState.isFetching ? 'Loading…' : 'Load earlier messages'}
          </button>
        )}
        {shown.map((m) =>
          m.role === 'user' ? (
            <UserBubble key={m.id} text={m.content} />
          ) : m.id === liveId && liveHere && !savedHasLive ? (
            <LiveAnswerView key={m.id} steps={liveHere.steps} text={liveHere.text} stopping={liveHere.phase === 'stopped'} />
          ) : (
            <AssistantMessage key={m.id} message={m} polling={m.status === 'streaming'} />
          ),
        )}
        {liveHere && !shown.some((m) => m.id === liveId) && (
          <>
            {!shown.some((m) => m.id === liveHere.userMessage?.id) && <UserBubble text={liveHere.question} />}
            {liveRunning && <LiveAnswerView steps={liveHere.steps} text={liveHere.text} />}
            {liveHere.phase === 'done' && liveHere.assistantMessage && <AssistantMessage message={liveHere.assistantMessage} />}
          </>
        )}
        {liveHere?.phase === 'failed' && liveHere.error && (
          <p role="alert" className="text-[12px] text-accent-red" data-testid="chat-ask-error">{CHAT_ERROR_MESSAGES[liveHere.error]}</p>
        )}
        <div ref={bottom} />
      </div>

      <form onSubmit={submit} className="border-t border-terminal-border bg-terminal-surface p-3 space-y-2">
        <label htmlFor="research-question" className="sr-only">Question</label>
        <textarea
          id="research-question"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={keyDown}
          rows={2}
          placeholder={chatId ? 'Ask a follow-up question' : "e.g. What was EUR/USD's return in 2022 on daily bars?"}
          className="w-full rounded border border-terminal-border bg-terminal-bg px-3 py-2 text-[13px] text-[#e2e4e9] focus:outline-none focus:border-accent-blue"
        />
        <div className="flex items-center justify-between gap-3">
          <span className={cn('text-[11px] tabular-nums', problem === 'too_long' ? 'text-accent-red' : 'text-terminal-muted')}>
            {questionLength(question)}/{MAX_QUESTION_CHARS}
            {problem === 'too_long' && ` — at most ${MAX_QUESTION_CHARS} characters`}
          </span>
          {running ? (
            <button type="button" onClick={onStop}
              className="px-4 py-1.5 rounded border border-accent-red/50 text-accent-red text-[12px] font-medium hover:bg-accent-red/10">
              Stop
            </button>
          ) : (
            <button type="submit" disabled={!canSend}
              className="px-4 py-1.5 rounded bg-accent-blue text-white text-[12px] font-medium disabled:opacity-40 disabled:cursor-not-allowed">
              Send
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
