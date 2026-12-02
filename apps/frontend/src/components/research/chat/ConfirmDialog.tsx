'use client';

import * as Dialog from '@radix-ui/react-dialog';

// A small confirmation dialog (Radix Dialog: focus is trapped inside, Esc and the overlay close it, and screen
// readers announce the title and the description). The text is plain text.
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  busy,
  error,
  onConfirm,
  onOpenChange,
}: {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/60" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-[min(420px,90vw)] -translate-x-1/2 -translate-y-1/2 rounded-lg border border-terminal-border bg-terminal-surface p-4 space-y-3">
          <Dialog.Title className="text-[13px] font-medium text-[#e2e4e9]">{title}</Dialog.Title>
          <Dialog.Description className="text-[12px] text-terminal-muted break-words">{description}</Dialog.Description>
          {error && <p role="alert" className="text-[12px] text-accent-red">{error}</p>}
          <div className="flex justify-end gap-2">
            <Dialog.Close asChild>
              <button type="button" disabled={busy}
                className="px-3 py-1.5 rounded border border-terminal-border text-[12px] text-terminal-muted hover:text-[#e2e4e9]">
                Cancel
              </button>
            </Dialog.Close>
            <button type="button" onClick={onConfirm} disabled={busy}
              className="px-3 py-1.5 rounded bg-accent-red text-white text-[12px] font-medium disabled:opacity-40">
              {busy ? 'Deleting…' : confirmLabel}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
