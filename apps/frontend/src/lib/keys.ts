// Where keys belong to what the user is typing or deciding, not to the replay page's
// shortcuts or the chart's drawing keys (both check it)
export const TYPING_OR_DIALOG = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), form, '
  + '[role="dialog"], [role="alertdialog"]';

// A key event the page's own keys must leave alone: typed into a field or form, inside a
// dialog, or while one is open
export function keyBelongsElsewhere(e: KeyboardEvent): boolean {
  const target = e.target instanceof Element ? e.target : null;
  if (target?.closest(TYPING_OR_DIALOG)) return true;
  return document.querySelector('[role="dialog"], [role="alertdialog"]') !== null;
}
