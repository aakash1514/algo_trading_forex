'use client';

import { useState, type FormEvent } from 'react';
import type { ChatConversation, ChatSection } from '../../../types/research-chat.types';
import { usePatchChatMutation, useDeleteChatMutation } from '../../../store/api/researchChat.api';
import { TITLE_MAX_CHARS, nameErrorMessage, nameProblem } from '../../../lib/research-chat';
import { cn } from '../../../lib/cn';
import { ConfirmDialog } from './ConfirmDialog';

// One chat in the sidebar: its title (plain text) opens it; the "…" menu renames, pins, archives, moves it to a
// section and deletes it. Every change goes to the server, which validates it (the title rules too) and
// answers 404 for a chat that isn't the caller's; the list refreshes itself through RTK Query's cache tags.
export function ChatListItem({
  chat,
  sections,
  selected,
  busy,
  label,
  onOpen,
  onDeleted,
}: {
  chat: ChatConversation;
  sections: ChatSection[];
  selected: boolean;
  busy: boolean; // an answer is running in it in this tab (it can't be deleted then)
  label?: string; // e.g. "Archived" in search results
  onOpen: (id: string) => void;
  onDeleted: (id: string) => void;
}) {
  const [menu, setMenu] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(chat.title);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [patch, { isLoading: saving }] = usePatchChatMutation();
  const [remove, { isLoading: deleting }] = useDeleteChatMutation();
  const problem = renaming ? nameProblem(title, TITLE_MAX_CHARS) : null;

  async function change(changes: Parameters<typeof patch>[0]['changes']) {
    setError(null);
    const result = await patch({ id: chat.id, changes });
    if ('error' in result) setError(nameErrorMessage(result.error));
    return !('error' in result);
  }

  async function rename(e: FormEvent) {
    e.preventDefault();
    if (problem) return;
    if (await change({ title: title.trim() })) setRenaming(false);
  }

  async function confirm() {
    setError(null);
    const result = await remove(chat.id);
    if ('error' in result) setError(nameErrorMessage(result.error));
    else {
      setConfirmDelete(false);
      onDeleted(chat.id);
    }
  }

  if (renaming) {
    return (
      <form onSubmit={rename} className="px-2 py-1 space-y-1" data-testid="chat-rename-form">
        <input
          aria-label="Chat title"
          value={title}
          autoFocus
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && setRenaming(false)}
          className="w-full rounded border border-terminal-border bg-terminal-bg px-2 py-1 text-[12px] text-[#e2e4e9] focus:outline-none focus:border-accent-blue"
        />
        {(problem || error) && (
          <p role="alert" className="text-[11px] text-accent-red">{problem ? `A title ${problem}.` : error}</p>
        )}
        <div className="flex gap-2 text-[11px]">
          <button type="submit" disabled={!!problem || saving} className="text-accent-blue disabled:opacity-40">Save</button>
          <button type="button" onClick={() => { setRenaming(false); setTitle(chat.title); setError(null); }}
            className="text-terminal-muted">Cancel</button>
        </div>
      </form>
    );
  }

  return (
    <li className="relative group" data-testid="chat-list-item">
      <div className={cn('flex items-center rounded', selected ? 'bg-terminal-elevated' : 'hover:bg-terminal-elevated/60')}>
        <button type="button" onClick={() => onOpen(chat.id)} aria-current={selected ? 'page' : undefined}
          className="flex-1 min-w-0 text-left px-2 py-1.5 text-[12px] text-[#e2e4e9]">
          <span className="block truncate">{chat.title}</span>
          {label && <span className="text-[10px] uppercase tracking-wider text-terminal-muted">{label}</span>}
        </button>
        <button type="button" aria-label={`Actions for ${chat.title}`} aria-expanded={menu} onClick={() => setMenu((m) => !m)}
          className="px-2 py-1 text-terminal-muted hover:text-[#e2e4e9]">
          …
        </button>
      </div>
      {error && !confirmDelete && <p role="alert" className="px-2 text-[11px] text-accent-red">{error}</p>}
      {menu && (
        <div role="menu" className="absolute right-0 z-20 mt-1 w-48 rounded border border-terminal-border bg-terminal-surface p-1 text-[12px] shadow-lg">
          <MenuButton onClick={() => { setMenu(false); setTitle(chat.title); setRenaming(true); }}>Rename</MenuButton>
          <MenuButton onClick={() => { setMenu(false); void change({ pinned: !chat.pinned }); }}>
            {chat.pinned ? 'Unpin' : 'Pin'}
          </MenuButton>
          <MenuButton onClick={() => { setMenu(false); void change({ archived: !chat.archived }); }}>
            {chat.archived ? 'Unarchive' : 'Archive'}
          </MenuButton>
          <label className="block px-2 py-1 text-terminal-muted">
            Move to
            <select
              aria-label="Move to section"
              value={chat.sectionId ?? ''}
              onChange={(e) => { setMenu(false); void change({ sectionId: e.target.value || null }); }}
              className="mt-1 w-full rounded border border-terminal-border bg-terminal-bg px-1 py-0.5 text-[12px] text-[#e2e4e9]"
            >
              <option value="">No section</option>
              {sections.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </label>
          <MenuButton danger disabled={busy} onClick={() => { setMenu(false); setError(null); setConfirmDelete(true); }}>
            Delete
          </MenuButton>
        </div>
      )}
      <ConfirmDialog
        open={confirmDelete}
        title="Delete chat"
        description={`Delete '${chat.title}'? This can't be undone.`}
        confirmLabel="Delete"
        busy={deleting}
        error={error}
        onConfirm={confirm}
        onOpenChange={(open) => { setConfirmDelete(open); if (!open) setError(null); }}
      />
    </li>
  );
}

function MenuButton({ children, onClick, danger, disabled }: { children: string; onClick: () => void; danger?: boolean; disabled?: boolean }) {
  return (
    <button type="button" role="menuitem" onClick={onClick} disabled={disabled}
      className={cn('block w-full text-left px-2 py-1 rounded hover:bg-terminal-elevated disabled:opacity-40',
        danger ? 'text-accent-red' : 'text-[#e2e4e9]')}>
      {children}
    </button>
  );
}
