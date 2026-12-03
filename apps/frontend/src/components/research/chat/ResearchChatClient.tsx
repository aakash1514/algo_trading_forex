'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAppDispatch } from '../../../store';
import { baseApi } from '../../../store/api/base.api';
import { useListSectionsQuery } from '../../../store/api/researchChat.api';
import { useResearchStream } from '../../../hooks/useResearchStream';
import { useChatChannel } from '../../../hooks/useChatChannel';
import { ChatSidebar } from './ChatSidebar';
import { ChatView } from './ChatView';

// The Research page: chats on the left, the open chat on the right. The open chat's id is kept in the URL
// (?chat=<id>), so a refresh, or the link on another device, reopens it with what the server saved.
function chatFromUrl(): string | null {
  if (typeof window === 'undefined') return null;
  const id = new URLSearchParams(window.location.search).get('chat');
  return id && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
}

function chatToUrl(id: string | null) {
  const url = new URL(window.location.href);
  if (id) url.searchParams.set('chat', id);
  else url.searchParams.delete('chat');
  window.history.replaceState(window.history.state, '', url);
}

export function ResearchChatClient() {
  const dispatch = useAppDispatch();
  const [chatId, setChatId] = useState<string | null>(null);
  const [sectionId, setSectionId] = useState<string | null>(null);
  const [archived, setArchived] = useState(false);
  const sections = useListSectionsQuery();

  useEffect(() => setChatId(chatFromUrl()), []);

  const open = useCallback((id: string | null) => {
    setChatId(id);
    chatToUrl(id);
  }, []);

  // Another tab of this browser asked in a chat, or its answer ended: read that chat and the lists again
  const announce = useChatChannel((id) => {
    dispatch(baseApi.util.invalidateTags(['ResearchChats', { type: 'ResearchChat', id }]));
  });

  const { live, ask, stop, clear, running } = useResearchStream({
    onStarted: (conversation) => {
      open(conversation.id);
      dispatch(baseApi.util.invalidateTags(['ResearchChats']));
      announce(conversation.id);
    },
    onSettled: (id) => {
      dispatch(baseApi.util.invalidateTags(['ResearchChats', ...(id ? [{ type: 'ResearchChat' as const, id }] : [])]));
      if (id) announce(id);
    },
  });

  const busyId = running ? (live?.conversation?.id ?? null) : null;

  return (
    <div className="grid h-full grid-cols-[260px_1fr] min-h-0">
      <ChatSidebar
        sections={sections.data?.items ?? []}
        sectionId={sectionId}
        archived={archived}
        selectedId={chatId}
        busyId={busyId}
        onNewChat={() => { if (!running) clear(); open(null); }}
        onOpen={(id) => { if (!running) clear(); open(id); }}
        onDeleted={(id) => { if (id === chatId) open(null); }}
        onSelectSection={(id) => { setSectionId(id); setArchived(false); }}
        onShowArchived={setArchived}
      />
      <main className="min-h-0">
        <ChatView
          key={chatId ?? 'new'}
          chatId={chatId}
          live={live}
          running={running}
          onAsk={(question) => void ask(question, { chatId, sectionId: chatId ? null : sectionId })}
          onStop={stop}
        />
      </main>
    </div>
  );
}
