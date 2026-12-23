// "Report a bug" from Settings on a phone: the picture is of the last chat, not of Settings. A page cannot picture a screen
// that is gone, so it goes back to that chat first.
import { openBugReport } from './store.ts'

/** How long the chat gets to come back on screen. */
const CHAT_WAIT_MS = 3000
let lastChat: string | null = null

/** Told of every path: only a chat's own screen is remembered. */
export function noteChat(path: string): void {
  if (/^\/(t|card)\/[^/]+$/.test(path)) lastChat = path
}

export function forgetChat(): void {
  lastChat = null
}

const chatShown = () => document.querySelector('[data-testid="thread-screen"]') !== null
const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()))

export async function reportFromChat(go: (to: string) => void): Promise<void> {
  if (!lastChat) return openBugReport(null, { noChat: true })
  go(lastChat)
  const end = performance.now() + CHAT_WAIT_MS
  do await frame()
  while (!chatShown() && performance.now() < end)
  // one more, so its rows are drawn
  await frame()
  return openBugReport(null, chatShown() ? undefined : { noChat: true })
}
