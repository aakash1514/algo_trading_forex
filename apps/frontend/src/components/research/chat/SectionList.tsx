'use client';

import { useState, type FormEvent } from 'react';
import type { ChatSection } from '../../../types/research-chat.types';
import {
  useCreateSectionMutation,
  useDeleteSectionMutation,
  useRenameSectionMutation,
} from '../../../store/api/researchChat.api';
import { MAX_SECTIONS, SECTION_NAME_MAX_CHARS, nameErrorMessage, nameProblem } from '../../../lib/research-chat';
import { cn } from '../../../lib/cn';
import { ConfirmDialog } from './ConfirmDialog';

// Sections (like Claude Projects): pick one to see only its chats. Create, rename, delete; deleting a section
// moves its chats to "No section" on the server, it never deletes a chat.
export function SectionList({
  sections,
  selected,
  onSelect,
}: {
  sections: ChatSection[];
  selected: string | null;
  onSelect: (id: string | null) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ChatSection | null>(null);
  const [create, { isLoading: creating }] = useCreateSectionMutation();
  const [rename, { isLoading: renaming }] = useRenameSectionMutation();
  const [remove, { isLoading: removing }] = useDeleteSectionMutation();
  const problem = adding || editing ? nameProblem(name, SECTION_NAME_MAX_CHARS) : null;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (problem) return;
    setError(null);
    const result = editing ? await rename({ id: editing, name: name.trim() }) : await create(name.trim());
    if ('error' in result) setError(nameErrorMessage(result.error));
    else {
      setAdding(false);
      setEditing(null);
      setName('');
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    const result = await remove(deleting.id);
    if ('error' in result) setError(nameErrorMessage(result.error));
    else {
      if (selected === deleting.id) onSelect(null);
      setDeleting(null);
    }
  }

  const form = (
    <form onSubmit={save} className="px-2 py-1 space-y-1" data-testid="section-form">
      <input aria-label="Section name" value={name} autoFocus onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') { setAdding(false); setEditing(null); } }}
        className="w-full rounded border border-terminal-border bg-terminal-bg px-2 py-1 text-[12px] text-[#e2e4e9] focus:outline-none focus:border-accent-blue" />
      {(problem || error) && name !== '' && (
        <p role="alert" className="text-[11px] text-accent-red">{problem ? `A section name ${problem}.` : error}</p>
      )}
      <div className="flex gap-2 text-[11px]">
        <button type="submit" disabled={!!problem || creating || renaming} className="text-accent-blue disabled:opacity-40">Save</button>
        <button type="button" onClick={() => { setAdding(false); setEditing(null); setError(null); }} className="text-terminal-muted">Cancel</button>
      </div>
    </form>
  );

  return (
    <div data-testid="section-list">
      <div className="flex items-center justify-between px-2 py-1">
        <span className="text-[10px] font-medium text-terminal-muted uppercase tracking-wider">Sections</span>
        <button type="button" aria-label="New section" disabled={sections.length >= MAX_SECTIONS}
          title={sections.length >= MAX_SECTIONS ? `At most ${MAX_SECTIONS} sections` : 'New section'}
          onClick={() => { setAdding(true); setEditing(null); setName(''); setError(null); }}
          className="text-terminal-muted hover:text-[#e2e4e9] disabled:opacity-40 text-[13px] leading-none">+</button>
      </div>
      {adding && form}
      {error && !adding && !editing && <p role="alert" className="px-2 text-[11px] text-accent-red">{error}</p>}
      <ul>
        {selected && (
          <li>
            <button type="button" onClick={() => onSelect(null)} className="w-full text-left px-2 py-1 text-[12px] text-accent-blue">
              ← All chats
            </button>
          </li>
        )}
        {sections.map((s) =>
          editing === s.id ? (
            <li key={s.id}>{form}</li>
          ) : (
            <li key={s.id} className={cn('flex items-center rounded', selected === s.id ? 'bg-terminal-elevated' : 'hover:bg-terminal-elevated/60')}>
              <button type="button" onClick={() => onSelect(s.id)} aria-current={selected === s.id ? 'true' : undefined}
                className="flex-1 min-w-0 text-left px-2 py-1 text-[12px] text-[#e2e4e9] truncate">
                {s.name}
              </button>
              <button type="button" aria-label={`Rename section ${s.name}`}
                onClick={() => { setEditing(s.id); setAdding(false); setName(s.name); setError(null); }}
                className="px-1 text-[11px] text-terminal-muted hover:text-[#e2e4e9]">Rename</button>
              <button type="button" aria-label={`Delete section ${s.name}`} onClick={() => { setError(null); setDeleting(s); }}
                className="px-1 text-[11px] text-terminal-muted hover:text-accent-red">Delete</button>
            </li>
          ),
        )}
      </ul>
      <ConfirmDialog
        open={deleting !== null}
        title="Delete section"
        description={deleting ? `Delete the section '${deleting.name}'? Its chats move to No section; no chat is deleted.` : ''}
        confirmLabel="Delete section"
        busy={removing}
        error={error}
        onConfirm={confirmDelete}
        onOpenChange={(open) => { if (!open) { setDeleting(null); setError(null); } }}
      />
    </div>
  );
}
