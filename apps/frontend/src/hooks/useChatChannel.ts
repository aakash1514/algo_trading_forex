'use client';

import { useCallback, useEffect, useRef } from 'react';

// Tells the user's other Research tabs in this browser that a chat changed (a question was saved, an answer
// ended), so they read it again at once instead of waiting for the user to bring them to the front. Only the
// chat id travels; each tab reads the chat from the server with its own token. One channel per mounted page,
// used to send and to listen: a BroadcastChannel never delivers a message to the object that posted it, so a
// tab doesn't hear itself. Other devices aren't reached this way (ChatView reads again on focus for those).
// Without BroadcastChannel (old browsers) it does nothing.
export const CHAT_CHANNEL = 'forexedge-research-chats';

interface ChatChanged {
  chatId: string;
}

const isChatChanged = (data: unknown): data is ChatChanged =>
  typeof data === 'object' && data !== null && typeof (data as ChatChanged).chatId === 'string';

export function useChatChannel(onChanged: (chatId: string) => void): (chatId: string) => void {
  const channel = useRef<BroadcastChannel | null>(null);
  const handler = useRef(onChanged);
  handler.current = onChanged;

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const c = new BroadcastChannel(CHAT_CHANNEL);
    c.onmessage = (e: MessageEvent) => {
      if (isChatChanged(e.data)) handler.current(e.data.chatId);
    };
    channel.current = c;
    return () => {
      channel.current = null;
      c.close();
    };
  }, []);

  return useCallback((chatId: string) => {
    const message: ChatChanged = { chatId };
    channel.current?.postMessage(message);
  }, []);
}
