// The chats Claude Code saved on this Mac lately, for the setup screen's list. Each listed chat is opened to say what it is about:
// its start and its end only, here on this Mac. The title goes to this owner-only command's output and nowhere else: it is never
// logged or sent. A whole chat is read in add.ts, for the chats the owner ticked and no other.
import { closeSync, constants, type Dirent, lstatSync, readdirSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { claudeConfigDir } from '../claude-dir.ts'
import { realFileOrNull } from '../real-file.ts'
import { openLooked, openResolvedNoFollow } from '../safe-open.ts'
import { ownSessions } from './own-sessions.ts'
import { isTalosRecord, titleOf } from './transcript.ts'

export type PastChat = {
  /** Claude's own id for the chat: its file name. */
  id: string
  /** The folder it was had in, as far as the saved folder's name tells. Shown on this Mac only. */
  folder: string
  /** When it was last written to (ms). */
  at: number
  /** What it is about, one cleaned line. Outside text, shown on this Mac only. */
  title?: string
}

const WINDOW_MS = 30 * 24 * 3600_000
const MAX_SHOWN = 20
/** How many files one list opens at most, when some turn out to be Talos's own. */
const MAX_LOOKED = 40
const START_BYTES = 256 * 1024
const END_BYTES = 64 * 1024
/** T3's CLAUDE_SESSION_ID_PATTERN, lower case only: the file name is the id. */
export const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** Claude Code's name for a folder's chats: every character of the path that is not a letter or a digit is a dash. */
const saved = (path: string) => path.replace(/[^a-zA-Z0-9]/g, '-')

export type ChatPlaces = {
  userHome: string
  /** CLAUDE_CONFIG_DIR as Main's Claude gets it. */
  configDir?: string | undefined
  /** Main's folder, as each settings file has it: the chats in it are Talos's own and are never offered. */
  agentDirs: ReadonlyArray<string | undefined>
  /** Nor is a chat had anywhere in the Talos home, or one Talos has on record as a session it started (own-sessions.ts). */
  talosHome: string
  now: number
}

/** Whether a saved folder's name is `path`'s, as given or as resolved; with `under`, also a folder in it. */
function savedAs(name: string, path: string, under = false): boolean {
  return [path, realFileOrNull(path) ?? path].some((p) => {
    // letter case is not kept apart on a Mac's disk
    const own = saved(p).toLowerCase()
    const n = name.toLowerCase()
    // Claude Code cuts a name past 200 characters and puts a hash after it
    return (
      n === own || (own.length > 200 && n.startsWith(`${own.slice(0, 200)}-`)) || (under && n.startsWith(`${own}-`))
    )
  })
}

function folderLabel(name: string, userHome: string): string {
  const home = saved(userHome)
  if (name === home) return 'Home folder'
  const rest = name.startsWith(`${home}-`) ? name.slice(home.length + 1) : name
  return rest.replace(/^-+/, '').slice(0, 60) || 'Another folder'
}

function dir(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true })
  } catch {
    return []
  }
}

function readAt(fd: number, from: number, to: number): Buffer {
  const out = Buffer.alloc(to - from)
  let have = 0
  while (have < out.length) {
    const n = readSync(fd, out, have, out.length - have, from + have)
    if (n === 0) break
    have += n
  }
  return out.subarray(0, have)
}

/**
 * The whole lines at the start and at the end of a chat; a line cut by either limit is dropped, so no half character is read.
 * Null when it cannot be read, or is no longer the one plain file of this user's that its name showed just before.
 */
function edges(path: string): { start: string[]; end: string[] } | null {
  let fd: number | undefined
  try {
    const opened = openLooked(path, () => openResolvedNoFollow(path, constants.O_NONBLOCK))
    fd = opened.fd
    const uid = process.getuid?.()
    if (!opened.oneName || (uid !== undefined && opened.seen.uid !== BigInt(uid))) return null
    const size = Number(opened.seen.size)
    const lines = (b: Buffer) => b.toString('utf8').split('\n')
    if (size <= START_BYTES + END_BYTES) return { start: lines(readAt(fd, 0, size)), end: [] }
    const start = readAt(fd, 0, START_BYTES)
    // one byte early: a line that begins right at the limit is whole
    const end = readAt(fd, size - END_BYTES - 1, size)
    const cut = end.indexOf(10)
    return {
      start: lines(start.subarray(0, start.lastIndexOf(10) + 1)),
      end: cut < 0 ? [] : lines(end.subarray(cut + 1)),
    }
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * Newest first, at most 20, from the last 30 days, each with the resolved path of its file. A link is never followed. A chat that
 * shows in what is read to be Talos's own is left out; one that cannot be read keeps its row, with no title.
 */
export function findChats(p: ChatPlaces): Array<PastChat & { path: string }> {
  const root = realFileOrNull(join(claudeConfigDir(p.userHome, p.configDir), 'projects'))
  if (!root) return []
  const uid = process.getuid?.()
  const ownIds = ownSessions(p.talosHome, p.userHome)
  const ownFolder = (name: string) =>
    savedAs(name, p.talosHome, true) || p.agentDirs.some((d) => d !== undefined && savedAs(name, d))
  const found = new Map<string, PastChat & { path: string }>()
  for (const f of dir(root)) {
    if (!f.isDirectory() || !/^[A-Za-z0-9-]+$/.test(f.name) || ownFolder(f.name)) continue
    for (const e of dir(join(root, f.name))) {
      const id = e.name.endsWith('.jsonl') ? e.name.slice(0, -'.jsonl'.length) : ''
      if (!e.isFile() || !CHAT_ID.test(id) || ownIds.has(id)) continue
      const path = join(root, f.name, e.name)
      try {
        const st = lstatSync(path)
        if (!st.isFile() || st.nlink !== 1 || st.size === 0 || (uid !== undefined && st.uid !== uid)) continue
        if (p.now - st.mtimeMs > WINDOW_MS || (found.get(id)?.at ?? 0) >= st.mtimeMs) continue
        found.set(id, {
          id,
          folder: folderLabel(f.name, p.userHome),
          at: Math.min(Math.round(st.mtimeMs), p.now),
          path,
        })
      } catch {
        // gone since the folder was listed
      }
    }
  }
  const shown: Array<PastChat & { path: string }> = []
  for (const c of [...found.values()].sort((a, b) => b.at - a.at).slice(0, MAX_LOOKED)) {
    const read = edges(c.path)
    if (read && [...read.start, ...read.end].some(isTalosRecord)) continue
    const title = read ? titleOf(read.start, read.end) : undefined
    if (shown.push(title ? { ...c, title } : c) === MAX_SHOWN) break
  }
  return shown
}
