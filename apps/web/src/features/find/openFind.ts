// The Find shortcut and the command palette open the find bar of the conversation on screen through here. A conversation that
// can show the bar offers it while it is mounted; with none, the caller falls back to the search screen.
let offered: { threadId: string; open: () => void } | null = null

/** Returns the function that takes the offer back. */
export function offerFind(threadId: string, open: () => void): () => void {
  const mine = { threadId, open }
  offered = mine
  return () => {
    if (offered === mine) offered = null
  }
}

/** False when that conversation is not on screen (or shows no chat to look through). */
export function openFind(threadId: string): boolean {
  if (offered?.threadId !== threadId) return false
  offered.open()
  return true
}
