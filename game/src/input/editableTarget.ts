// Shared "is this event aimed at an editable element?" guard for galaxy-scene
// keymaps. Lifted out of `galaxyKeymap.ts` so the keyboard layers that must NOT
// hijack a focused textbox — the ESC priority chain (`galaxyKeymap`) and the
// fleet-command hotkeys (`fleetActionHotkeys`) — can share it without a circular
// import between those two modules.

// Text-entry input types where a printable/Backspace/ESC keystroke has its own
// meaning (cancel / clear / edit the field). `range`, `checkbox`, `radio`,
// `button`, etc. are NOT here — a galaxy hotkey over a volume slider should
// still fire.
const EDITABLE_INPUT_TYPES = new Set([
  'text',
  'search',
  'email',
  'password',
  'url',
  'tel',
  'number',
]);

// True when the keyboard event originates from an editable element. Keeps
// galaxy keymaps from stealing keystrokes a textbox owns (e.g. the lobby
// room-id field, or any future overlay). Events dispatched on `window` (the
// default in tests and most game input) have a non-HTMLElement target → false,
// so normal play is unaffected.
export function isEditableTarget(target: EventTarget | null): boolean {
  if (target === null || !(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    return EDITABLE_INPUT_TYPES.has((target as HTMLInputElement).type);
  }
  return false;
}
