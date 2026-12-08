// Which terminal is active and which one may take the keyboard focus.
// Terminals created by background work (workflow steps, agents) appear through a refresh: they never become the
// focused terminal, so they can't steal the keyboard from the note the user is typing in.

/** Selection after the terminal list changed: the active terminal stays; when it's gone the last one becomes active
 *  without focus. Focus only ever goes to a terminal the user activated. */
export function keepSelection(ids: string[], activeId: string | null, focusId: string | null) {
  const active = activeId && ids.includes(activeId) ? activeId : (ids.at(-1) ?? null);
  return { activeId: active, focusId: focusId && ids.includes(focusId) ? focusId : null };
}

/** Whether a terminal view focuses itself when it mounts. */
export function focusOnMount(id: string, activeId: string | null, focusId: string | null) {
  return id === activeId && id === focusId;
}
