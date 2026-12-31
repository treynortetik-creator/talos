// Ported from t3code apps/server/src/project/AgentSessionImporter.ts, commit 2edbcb370636b8c80866da3dc2711cce0ebdf100,
// MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md.
// Copies the chats the owner ticked into threads, on this Mac: rows in history.sqlite and a thread in config.json. It opens no
// connection. A thread's name goes wherever the thread list goes, so it says only when the chat was, never what was in it.
//
// A saved chat is a file anything on this Mac could have written, so its words count for nothing: every row carries `imported`,
// which keeps it out of every "the owner said so" check (history-store.ts) and labels it when the agent reads it (tools/threads.ts).
import { closeSync, constants, fstatSync, readSync } from 'node:fs'
import {
  countedThreads,
  MAX_THREADS,
  MAX_THREADS_STORED,
  type MessageT,
  newId,
  type ThreadT,
  threadNameTaken,
} from '@talos-app/protocol'
import type { ConfigFile } from '../config-file.ts'
import type { HistoryStore } from '../history-store.ts'
import { openResolvedNoFollow } from '../safe-open.ts'
import { type ChatPlaces, findChats, type PastChat } from './list.ts'
import { historyWindow, isTalosRecord, rowOf } from './transcript.ts'

export const TOPIC = 'An earlier chat with Claude, copied here during setup.'
const MAX_FILE = 512 * 1024 * 1024
/** A longer line is a picture or a file, not words. */
const MAX_LINE = 4 * 1024 * 1024
const MAX_TEXT = 32_000
/**
 * What one copied chat may take as stored rows. Its rows have no relay number, so the app gets them in one history page (at most
 * MAX_FRAME_BYTES, 256 KiB) and could never ask for the ones cut from it: the copy is kept well under that instead.
 */
const MAX_COPY = 200 * 1024

export type AddResult = {
  added: number
  /** Copied in before (also one whose thread the owner archived or deleted since). */
  already: number
  /** Nothing in it to show, it could not be read, or it turned out to be a session of Talos's own. */
  skipped: number
  /** There is not room for this many more threads: nothing was added. */
  full: boolean
}

/** The file's lines, as far as it reached when it was opened. */
function* lines(fd: number, size: number): Generator<string> {
  const chunk = Buffer.alloc(256 * 1024)
  let held: Buffer[] = []
  let heldBytes = 0
  let skipping = false
  for (let at = 0; at < size; ) {
    const n = readSync(fd, chunk, 0, Math.min(chunk.length, size - at), at)
    if (n === 0) break
    at += n
    let from = 0
    while (from < n) {
      const nl = chunk.subarray(0, n).indexOf(10, from)
      const end = nl < 0 ? n : nl
      if (!skipping) {
        held.push(Buffer.from(chunk.subarray(from, end)))
        heldBytes += end - from
        if (heldBytes > MAX_LINE) {
          skipping = true
          held = []
        }
      }
      if (nl < 0) break
      if (!skipping) yield Buffer.concat(held).toString('utf8')
      held = []
      heldBytes = 0
      skipping = false
      from = nl + 1
    }
  }
  if (!skipping && heldBytes > 0) yield Buffer.concat(held).toString('utf8')
}

/** The one place a whole chat is read (list.ts reads only its ends). Null when it is not a plain file of this user's any more, is too big, or is Talos's own session. */
function readChat(path: string): ReturnType<typeof historyWindow> | null {
  let fd: number
  try {
    fd = openResolvedNoFollow(path, constants.O_NONBLOCK)
  } catch {
    return null
  }
  try {
    const st = fstatSync(fd)
    const uid = process.getuid?.()
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_FILE || (uid !== undefined && st.uid !== uid)) return null
    const w = historyWindow()
    for (const line of lines(fd, st.size)) {
      if (isTalosRecord(line)) return null
      const row = rowOf(line)
      if (row) w.push(row)
    }
    return w
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

/** The thread a chat becomes: the same one every time, so adding it twice adds nothing. */
export const threadIdOf = (chatId: string) => `chat_${chatId.replaceAll('-', '').slice(0, 27)}`

function threadName(at: number, taken: ReadonlyArray<{ id: string; name: string }>): string {
  const when = new Date(at).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
  const name = `Claude chat, ${when.replace(/\s/g, ' ')}`
  for (let n = 1; ; n++) {
    const tried = n === 1 ? name : `${name} (${n})`
    if (!threadNameTaken(taken, tried, '')) return tried
  }
}

function messagesOf(chat: PastChat, thread: string, w: ReturnType<typeof historyWindow>): MessageT[] {
  let last = 0
  // a saved time is only a claim: never later than the file itself, never going backwards
  const time = (at: number | undefined) => {
    last = Math.max(last, Math.min(at !== undefined && at > 0 ? at : last || chat.at, chat.at))
    return new Date(last).toISOString()
  }
  const row = (author: MessageT['author'], text: string, at: number | undefined): MessageT => ({
    id: newId('m'),
    thread_id: thread,
    author,
    kind: 'text',
    // a cut, or the file itself, can leave half a character: no reader has to cope with one
    text: (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text).replace(/\p{Surrogate}/gu, '\ufffd'),
    format: author === 'agent' ? 'markdown' : 'plain',
    attachments: [],
    via: 'app',
    created_at: time(at),
    imported: true,
  })
  const said = w.rows().map((r) => row(r.author, r.text, r.at))
  let bytes = said.reduce((n, m) => n + Buffer.byteLength(JSON.stringify(m)), 0)
  let left = w.dropped()
  // the first message stays and the oldest after it go, until the rest fits
  while (bytes > MAX_COPY && said.length > 2) {
    bytes -= Buffer.byteLength(JSON.stringify(said.splice(1, 1)[0]))
    left++
  }
  const note =
    left === 0
      ? 'Copied from an earlier Claude chat.'
      : `Copied from an earlier Claude chat: how it began and the latest messages. ${left} in between ${left === 1 ? 'was' : 'were'} left out.`
  const head = row('system', note, undefined)
  return [{ ...head, created_at: said[0]?.created_at ?? head.created_at }, ...said]
}

/** Call it with the lock held (lock.ts): what is added is decided from a config.json no other add is about to write. */
export function addChats(
  ids: readonly string[],
  places: ChatPlaces,
  config: ConfigFile,
  store: Pick<HistoryStore, 'addImported' | 'deleteThread'>,
): AddResult {
  const out: AddResult = { added: 0, already: 0, skipped: 0, full: false }
  // an id only picks from the list the owner was shown; it never becomes a path
  const listed = new Map(findChats(places).map((c) => [c.id, c]))
  const now = config.load()
  const known = new Set([...now.threads.map((t) => t.id), ...(now.deleted_threads ?? [])])
  const wanted = [...new Set(ids)].flatMap((id) => {
    if (known.has(threadIdOf(id))) {
      out.already++
      return []
    }
    const chat = listed.get(id)
    if (!chat) {
      out.skipped++
      return []
    }
    known.add(threadIdOf(id)) // two ids that make one thread id: the first has it
    return [chat]
  })
  if (
    countedThreads(now.threads, config.countsArchived()) + wanted.length > MAX_THREADS ||
    now.threads.length + wanted.length > MAX_THREADS_STORED
  )
    return { ...out, full: true }

  const threads: ThreadT[] = []
  const copiedAt = new Date(places.now).toISOString()
  const written: string[] = []
  try {
    for (const chat of wanted) {
      const w = readChat(chat.path)
      if (!w || w.rows().length === 0) {
        out.skipped++
        continue
      }
      const id = threadIdOf(chat.id)
      written.push(id)
      store.addImported(messagesOf(chat, id, w), copiedAt)
      threads.push({
        id,
        name: threadName(chat.at, [...now.threads, ...threads]),
        topic: TOPIC,
        kind: 'fixed',
        order: 0,
        notify: 'all',
        archived: false,
        created_at: copiedAt,
      })
    }
    if (threads.length > 0)
      config.update((c) => {
        const from = Math.max(0, ...c.threads.map((t) => t.order)) + 1
        return { ...c, threads: [...c.threads, ...threads.map((t, i) => ({ ...t, order: from + i }))] }
      })
  } catch (e) {
    // all or nothing: no rows are left behind for a thread that was not made. A thread that IS in the file keeps its rows, whoever put
    // it there. A stop before this point leaves rows no thread shows, and adding the chat again clears them (addImported).
    try {
      const made = new Set(config.load().threads.map((t) => t.id))
      for (const id of written) if (!made.has(id)) store.deleteThread(id)
    } catch {
      // the file can't be read now: nothing is deleted on a guess
    }
    throw e
  }
  out.added = threads.length
  return out
}
