'use client';

import { useEffect, useState } from 'react';
import type { ChatConversation, ChatSection } from '../../../types/research-chat.types';
import { useListChatsInfiniteQuery, useSearchChatsInfiniteQuery } from '../../../store/api/researchChat.api';
import { SEARCH_MAX_CHARS, groupByDate } from '../../../lib/research-chat';
import { ChatListItem } from './ChatListItem';
import { SectionList } from './SectionList';

// The chat sidebar: New chat, search, Pinned, Sections, then the chats grouped Today / Yesterday / Previous 7 days
// / Older in the browser's own timezone, 20 at a time (Load more), and the Archived view. A pinned chat is
// listed under Pinned only; an archived chat only under Archived (search still finds it, labelled).
const heading = 'px-2 pt-3 pb-1 text-[10px] font-medium text-terminal-muted uppercase tracking-wider';

interface Common {
  sections: ChatSection[];
  selectedId: string | null;
  busyId: string | null;
  onOpen: (id: string) => void;
  onDeleted: (id: string) => void;
}

function useDebounced(value: string, ms: number): string {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

function Items({ chats, common, labelArchived }: { chats: ChatConversation[]; common: Common; labelArchived?: boolean }) {
  return (
    <ul>
      {chats.map((c) => (
        <ChatListItem key={c.id} chat={c} sections={common.sections} selected={c.id === common.selectedId}
          busy={c.id === common.busyId} label={labelArchived && c.archived ? 'Archived' : undefined}
          onOpen={common.onOpen} onDeleted={common.onDeleted} />
      ))}
    </ul>
  );
}

function LoadMore({ show, loading, onClick }: { show: boolean; loading: boolean; onClick: () => void }) {
  if (!show) return null;
  return (
    <button type="button" onClick={onClick} disabled={loading}
      className="w-full px-2 py-1.5 text-left text-[11px] text-accent-blue disabled:opacity-40">
      {loading ? 'Loading…' : 'Load more'}
    </button>
  );
}

function Failed({ show }: { show: boolean }) {
  return show ? <p role="alert" className="px-2 py-1 text-[11px] text-accent-red">The chats could not be loaded.</p> : null;
}

export function ChatSidebar({
  sections,
  sectionId,
  archived,
  onNewChat,
  onSelectSection,
  onShowArchived,
  ...common
}: Common & {
  sectionId: string | null;
  archived: boolean;
  onNewChat: () => void;
  onSelectSection: (id: string | null) => void;
  onShowArchived: (show: boolean) => void;
}) {
  const [query, setQuery] = useState('');
  const q = useDebounced(query.trim(), 300);
  const searching = q.length > 0;
  const all: Common = { ...common, sections };

  const search = useSearchChatsInfiniteQuery(q, { skip: !searching });
  const pinned = useListChatsInfiniteQuery({ view: 'pinned' }, { skip: searching || archived || !!sectionId });
  const list = useListChatsInfiniteQuery(
    archived ? { view: 'archived' } : sectionId ? { view: 'section', section: sectionId } : { view: 'recent' },
    { skip: searching },
  );
  const chats = list.data?.pages.flatMap((p) => p.items) ?? [];
  const pinnedChats = pinned.data?.pages.flatMap((p) => p.items) ?? [];
  const hits = search.data?.pages.flatMap((p) => p.items) ?? [];
  const sectionName = sections.find((s) => s.id === sectionId)?.name;

  return (
    <nav aria-label="Research chats" className="h-full overflow-y-auto border-r border-terminal-border bg-terminal-surface p-2 space-y-1">
      <button type="button" onClick={onNewChat}
        className="w-full rounded bg-accent-blue px-3 py-1.5 text-[12px] font-medium text-white">
        New chat
      </button>
      <input type="search" aria-label="Search chats" placeholder="Search chats" value={query} maxLength={SEARCH_MAX_CHARS}
        onChange={(e) => setQuery(e.target.value)}
        className="w-full rounded border border-terminal-border bg-terminal-bg px-2 py-1 text-[12px] text-[#e2e4e9] focus:outline-none focus:border-accent-blue" />

      {searching ? (
        <section aria-label="Search results" data-testid="chat-search-results">
          <p className={heading}>Results</p>
          <Failed show={search.isError} />
          {search.isSuccess && hits.length === 0 && <p className="px-2 text-[12px] text-terminal-muted">No chat matches.</p>}
          <ul>
            {hits.map((h) => (
              <li key={h.conversation.id} className="px-0">
                <ul>
                  <ChatListItem chat={h.conversation} sections={sections} selected={h.conversation.id === common.selectedId}
                    busy={h.conversation.id === common.busyId} label={h.conversation.archived ? 'Archived' : undefined}
                    onOpen={common.onOpen} onDeleted={common.onDeleted} />
                </ul>
                <p className="px-2 pb-1 text-[11px] text-terminal-muted line-clamp-2" data-testid="chat-search-snippet">{h.snippet}</p>
              </li>
            ))}
          </ul>
          <LoadMore show={!!search.hasNextPage} loading={search.isFetchingNextPage} onClick={() => void search.fetchNextPage()} />
        </section>
      ) : archived ? (
        <section aria-label="Archived chats">
          <button type="button" onClick={() => onShowArchived(false)} className="px-2 py-1 text-[12px] text-accent-blue">← All chats</button>
          <p className={heading}>Archived</p>
          <Failed show={list.isError} />
          {list.isSuccess && chats.length === 0 && <p className="px-2 text-[12px] text-terminal-muted">No archived chats.</p>}
          <Items chats={chats} common={all} />
          <LoadMore show={!!list.hasNextPage} loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()} />
        </section>
      ) : (
        <>
          {!sectionId && pinnedChats.length > 0 && (
            <section aria-label="Pinned chats">
              <p className={heading}>Pinned</p>
              <Items chats={pinnedChats} common={all} />
              <LoadMore show={!!pinned.hasNextPage} loading={pinned.isFetchingNextPage} onClick={() => void pinned.fetchNextPage()} />
            </section>
          )}
          <SectionList sections={sections} selected={sectionId} onSelect={onSelectSection} />
          <section aria-label={sectionName ? `Chats in ${sectionName}` : 'Chats'}>
            {sectionName && <p className={heading}>{sectionName}</p>}
            <Failed show={list.isError} />
            {list.isSuccess && chats.length === 0 && (
              <p className="px-2 py-1 text-[12px] text-terminal-muted">{sectionName ? 'No chats in this section.' : 'No chats yet.'}</p>
            )}
            {groupByDate(chats).map((g) => (
              <div key={g.group} data-testid={`chat-group-${g.group}`}>
                <p className={heading}>{g.group}</p>
                <Items chats={g.chats} common={all} />
              </div>
            ))}
            <LoadMore show={!!list.hasNextPage} loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()} />
          </section>
          <button type="button" onClick={() => onShowArchived(true)}
            className="w-full px-2 py-1.5 text-left text-[11px] text-terminal-muted hover:text-[#e2e4e9]">
            Archived
          </button>
        </>
      )}
    </nav>
  );
}
