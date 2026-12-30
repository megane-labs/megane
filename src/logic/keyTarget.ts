/**
 * Whether a key pressed now is meant for `viewer`, one of the viewers that may
 * share a page.
 *
 * Something outside it that holds the focus (a notebook cell, a dialog of the
 * host, another viewer) is what the key was aimed at. With nothing focused,
 * every viewer on screen answers, so that the shortcuts work on a page with a
 * single one, but not a viewer behind another tab of the host.
 */
export function isKeyTarget(viewer: Element): boolean {
  if (viewer.checkVisibility?.() === false) return false;
  const active = document.activeElement;
  return !active || active === document.body || viewer.contains(active);
}
