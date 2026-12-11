/**
 * The heading of the step takes the focus when the step arrives. It is done one turn after the router has finished (the router puts the focus back on the page when it is
 * done moving, and that comes after a component is mounted), so the heading is the last to ask. Only the browser runs it.
 */
export function focusHeading(): void {
  setTimeout(() => document.getElementById('import-h')?.focus(), 0);
}
