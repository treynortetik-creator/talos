// The mark of a row the Mac app changes only right after a person's own press on it (mac-settings-rows.ts, `press`). The mark is no
// permission: the Mac app checks the press itself, and refuses a set without one (`needs_click`). Never `data-talos-protected`: that one
// cancels the click itself.

/** The attributes of one control of a row. Every control that sends the row's set spreads them. */
export const pressMark = (row: { id: string; press?: boolean }): Record<string, string> =>
  row.press ? { 'data-talos-setting': row.id } : {}
