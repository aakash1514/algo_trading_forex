'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from 'react-redux';
import type { RootState } from '../store';
import { useAppDispatch } from '../store';
import { setCredentials, sessionExpired } from '../store/slices/auth.slice';
import { refreshSession } from '../lib/session';
import { API_BASE } from '../lib/constants';
import { SseParser, chatErrorKind, type ChatErrorKind } from '../lib/research-chat';
import type { ChatConversation, ChatMessage, ChatProgress, ChatStreamEvent } from '../types/research-chat.types';

// Asks one question of the research agent and reads the answer as it streams.
//
// Why not RTK Query: it waits for the whole response. Here fetch() returns as soon as the headers arrive, and
// response.body is a ReadableStream we read chunk by chunk; SseParser turns the text into events (start,
// progress, delta, done). EventSource (the browser's built-in SSE client) can't send the Authorization header,
// so it isn't used.
//
// Stop = AbortController.abort(): the request is cancelled, the server sees the client go away, cancels the
// LLM call and saves the answer as "stopped". Leaving the page does the same (the effect's cleanup).
//
// A 401 before the stream starts (an expired access token) refreshes the session once and asks again: the
// server counts a question only after the token is valid, so nothing was counted. Nothing is ever retried
// after the stream started.

export type LivePhase = 'sending' | 'streaming' | 'done' | 'stopped' | 'failed';

export interface LiveAnswer {
  question: string;
  chatId: string | null; // the chat it was asked in (null: a new chat, until `start` names it)
  conversation: ChatConversation | null;
  userMessage: ChatMessage | null;
  assistantMessage: ChatMessage | null; // the saved row (status streaming until `done` brings the final one)
  steps: ChatProgress[];
  text: string; // verified text received so far
  phase: LivePhase;
  error: ChatErrorKind | null;
}

export interface AskTarget {
  chatId: string | null; // null: a new chat from this first question
  sectionId?: string | null; // for a new chat
}

interface Callbacks {
  onStarted?: (conversation: ChatConversation) => void;
  onSettled?: (conversationId: string | null) => void; // done, stopped or failed: refetch what the server saved
}

const BASE = `${API_BASE.RESEARCH}/research`;

export function useResearchStream({ onStarted, onSettled }: Callbacks = {}) {
  const store = useStore<RootState>();
  const dispatch = useAppDispatch();
  const [live, setLive] = useState<LiveAnswer | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const callbacks = useRef({ onStarted, onSettled });
  callbacks.current = { onStarted, onSettled };

  useEffect(() => () => controllerRef.current?.abort(), []);

  const stop = useCallback(() => controllerRef.current?.abort(), []);
  const clear = useCallback(() => setLive(null), []);

  const ask = useCallback(
    async (question: string, target: AskTarget) => {
      if (controllerRef.current) return; // one question at a time
      const controller = new AbortController();
      controllerRef.current = controller;
      let conversationId = target.chatId;
      const update = (patch: Partial<LiveAnswer>) => setLive((prev) => (prev ? { ...prev, ...patch } : prev));
      setLive({
        question,
        chatId: target.chatId,
        conversation: null,
        userMessage: null,
        assistantMessage: null,
        steps: [],
        text: '',
        phase: 'sending',
        error: null,
      });

      const url = target.chatId ? `${BASE}/chats/${encodeURIComponent(target.chatId)}/messages` : `${BASE}/chats`;
      const body = target.chatId ? { question } : { question, ...(target.sectionId ? { sectionId: target.sectionId } : {}) };
      const send = (token: string | null) =>
        fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
          credentials: 'include',
          signal: controller.signal,
        });

      const finish = (patch: Partial<LiveAnswer>) => {
        controllerRef.current = null;
        update(patch);
        callbacks.current.onSettled?.(conversationId);
      };

      let response: Response;
      try {
        response = await send(store.getState().auth.accessToken);
        if (response.status === 401) {
          const session = await refreshSession();
          if (!session) {
            dispatch(sessionExpired());
            finish({ phase: 'failed', error: 'session' });
            return;
          }
          dispatch(setCredentials(session));
          response = await send(session.accessToken);
        }
      } catch {
        finish(controller.signal.aborted ? { phase: 'stopped' } : { phase: 'failed', error: 'network' });
        return;
      }
      if (!response.ok || !response.body) {
        const detail = await response.json().catch(() => undefined);
        finish({ phase: 'failed', error: chatErrorKind(response.status, detail) });
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      let finished = false;
      const apply = (e: ChatStreamEvent) => {
        if (e.event === 'start') {
          conversationId = e.data.conversation.id;
          update({
            chatId: e.data.conversation.id,
            conversation: e.data.conversation,
            userMessage: e.data.userMessage,
            assistantMessage: e.data.assistantMessage,
            phase: 'streaming',
          });
          callbacks.current.onStarted?.(e.data.conversation);
        } else if (e.event === 'progress') {
          const step = e.data;
          setLive((prev) => (prev ? { ...prev, steps: [...prev.steps, step] } : prev));
        } else if (e.event === 'delta') {
          const piece = e.data.text;
          setLive((prev) => (prev ? { ...prev, text: prev.text + piece } : prev));
        } else if (e.event === 'done') {
          finished = true;
          update({ assistantMessage: e.data.message });
        }
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parser.push(decoder.decode(value, { stream: true })).forEach(apply);
        }
        parser.push(decoder.decode()).forEach(apply);
      } catch {
        finish(controller.signal.aborted ? { phase: 'stopped' } : { phase: 'failed', error: 'network' });
        return;
      }
      // a stream that ends without `done` was cut off by the server or the network
      finish(finished ? { phase: 'done' } : { phase: 'failed', error: 'server' });
    },
    [dispatch, store],
  );

  return { live, ask, stop, clear, running: live?.phase === 'sending' || live?.phase === 'streaming' };
}
