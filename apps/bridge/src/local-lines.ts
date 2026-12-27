// With no server joined, the chat on this Mac (local-chat.ts) is the only place the owner reads. A line from the supervisor is kept in the
// history that chat shows, so it is there now and after the window is opened again. Nothing here is ever sent to a server.
import type { MessageT } from '@talos-app/protocol'
import { loadEnv, paths } from './config.ts'
import { openHistory } from './history-store.ts'

/** No server address at all. One that is set but refused (not https) is a server, and its error is reported as before. */
export const noServer = (processEnv: Record<string, string | undefined>): boolean => !loadEnv(processEnv).relayUrl

/** A line of Talos as this computer can mean it: without a server there is no Schedules page, so the agent is the one to ask. */
export const withoutPages = (text: string): string =>
  text
    .replace('Open Schedules to see how the run ended.', 'Ask your agent how it ended.')
    .replace(/Open Schedules\.$/, 'Ask your agent about it here.')
    .replace(/(Check|Review) it in Schedules\b/, 'Ask your agent to look at it')
    .replace(/ another thread in Schedules,/, ' another thread,')

/** Claude is signed out and no server is joined: the chat window has the button (LocalChatWindow.swift), so no command is named. */
export const SIGN_IN_HERE_LINE =
  "Claude is signed out, so your agent can't answer yet. Press Sign in to Claude at the top of this window. If no answer comes after that, send your message again."

/**
 * Keeps `message` in the history. When the newest row of its thread already is this very line, nothing is added: a supervisor that starts
 * again raises a stop that still holds. Throws when the history cannot be written, so the caller tries again.
 */
export function keepLocalLine(processEnv: Record<string, string | undefined>, message: MessageT): void {
  const store = openHistory(paths(loadEnv(processEnv).home).historyDb)
  try {
    const last = store.page({ thread_id: message.thread_id, limit: 1 }).messages[0]
    if (last?.author === 'system' && last.text === message.text) return
    store.addMessage(message)
  } finally {
    store.close()
  }
}
