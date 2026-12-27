// The files that come along into a new project: the ones the agent's note names under Files, as far as they are really there. The agent's
// words only propose. A path counts when the Mac lists that very file in the agent's folder, or when it is an attachment of this thread;
// anything else is not shown. Personal notes and Talos's own files are named as what they are and start without a tick. What is ticked goes
// to the Mac with the note, which checks it all again and copies it (apps/bridge/src/folders/handover-files.ts).
import {
  type AttachmentRefT,
  FILES_SENT_PAGE_MAX,
  filesNameHidden,
  HANDOVER_FILES_BYTES,
  HANDOVER_FILES_MAX,
  type HandoverFile,
} from '@talos-app/protocol'
import { useEffect, useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { formatBytes } from '../../lib/format.ts'
import type { FilesClient, FilesSentPage } from '../../lib/v2Client.ts'
import { expandTilde, type FolderInfo, useFolderInfo } from '../thread-sessions/folders.ts'
import { plainHeading } from './handover.ts'

export type ComingFile = {
  key: string
  name: string
  size: number
  pick: HandoverFile
  /** What it is, when it is not simply a file of this work. Such a file starts without a tick. */
  what?: string
}

/** From this much on the page says that it is a lot. */
export const A_LOT = 200 * 1024 * 1024

export const isTicked = (f: ComingFile, ticks: Record<string, boolean> | undefined): boolean =>
  ticks?.[f.key] ?? f.what === undefined
export const sizeWords = (bytes: number): string =>
  bytes < 1024 ** 3 ? formatBytes(bytes) : `${(bytes / 1024 ** 3).toFixed(1)} GB`

/** Why the ticked files can't all come, or null. */
export function tooMuchToBring(picked: readonly ComingFile[]): string | null {
  if (picked.length > HANDOVER_FILES_MAX) return `At most ${HANDOVER_FILES_MAX} files can come along. Untick some.`
  if (picked.reduce((n, f) => n + f.size, 0) > HANDOVER_FILES_BYTES)
    return `At most ${sizeWords(HANDOVER_FILES_BYTES)} can come along. Untick a big one and copy it yourself.`
  return null
}

/** The paths under the note's heading Files, in its order: what stands in backticks, else what a line starts with. */
export function pathsInNote(note: string): string[] {
  const out = new Set<string>()
  let here = false
  for (const line of note.split('\n')) {
    if (
      /^\s*(#{1,6}\s|\*\*[^*]+\*\*:?\s*$)/.test(line) ||
      /^(Goal|Decisions|Next step|Open questions|Files)$/.test(line.trim())
    ) {
      here = /^files\b/i.test(plainHeading(line).replace(/\*\*/g, '').trim())
      continue
    }
    if (!here) continue
    const quoted = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? '')
    const bare = /^\s*(?:[-*•]|\d+\.)?\s*((?:~\/|\/).+?)(?:\s+[—–-]\s.*|:\s.*|\s+\(.*)?\s*$/.exec(line)?.[1]
    for (const p of quoted.length > 0 ? quoted : bare ? [bare] : []) out.add(p.trim())
  }
  return [...out]
}

declare const __KIT_FILES__: readonly string[]
/** What the kit puts at the top of the agent's folder (vite.kit.ts). */
const KIT_FILES = new Set(__KIT_FILES__)
/** Files from Talos itself wherever they lie, and its folders. */
const TALOS_FILES = new Set(['claude.md', 'claude.local.md', 'agents.md', 'memory.md', 'handover.md'])
const TALOS_FOLDERS = new Set(['hooks', 'jobs', 'migrations', 'notify', 'optional', 'plugins', 'setup', 'templates'])
const NOTE_FOLDERS = new Set(['memory', 'wiki'])

/** What a file in the agent's folder is, by where it lies. Undefined: a file like any other. */
export function whatItIs(path: string, agent: string): string | undefined {
  const parts = path.split('/').map((p) => p.normalize('NFKC').toLowerCase())
  if (parts.includes('personal')) return 'Personal note'
  if (parts.length > 1 && NOTE_FOLDERS.has(parts[0] ?? '')) return `From ${agent}’s memory`
  const top = parts[0] ?? ''
  if (TALOS_FILES.has(parts.at(-1) ?? '') || (parts.length > 1 ? TALOS_FOLDERS : KIT_FILES).has(top))
    return 'Talos’s own file'
}

/** A note that says of itself that it is private (kit/hooks/_talos_noteprivacy.py). One that can't be read counts as private. */
async function saysPrivate(files: FilesClient, main: string, path: string): Promise<boolean> {
  try {
    const { text = '' } = await files.read(main, path, 0)
    const head = /^\uFEFF?\s*---[ \t]*\r?\n([\s\S]*?)(?:\r?\n---|$)/.exec(text)?.[1]
    return head !== undefined && /\b(confidential|archived|superseded)\b/i.test(head)
  } catch {
    return true
  }
}

const inside = (path: string, folder: string | undefined): string | null => {
  const root = folder?.replace(/\/+$/, '')
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null
}
const isPath = (p: string) => p !== '' && !p.split('/').some((s) => s === '' || s === '..' || filesNameHidden(s))

type Sent = Pick<AttachmentRefT, 'media_id' | 'name' | 'size'>
const MEDIA = /md_[0-9A-HJKMNP-TV-Z]{26}/g

/** This thread's attachments that the note names: from the messages on this page, else from the Mac's list of sent files. */
async function attachmentsIn(
  note: string,
  threadId: string,
  here: readonly Sent[],
  files: FilesClient,
): Promise<readonly Sent[]> {
  const missing = new Set<string>(note.match(MEDIA))
  for (const a of here) missing.delete(a.media_id)
  const out = [...here]
  let cursor: string | null = null
  // the newest few hundred: an older one is not listed
  for (let page = 0; files.sent && missing.size > 0 && page < 5; page++) {
    const filters = {
      type: 'all' as const,
      from: 'any' as const,
      after: null,
      before: null,
      thread_ids: [threadId],
      name: '',
    }
    const got: FilesSentPage = await files.sent({ filters, cursor, limit: FILES_SENT_PAGE_MAX })
    for (const { file } of got.files) if (missing.delete(file.media_id)) out.push(file)
    cursor = got.nextCursor
    if (!cursor) break
  }
  return out
}

async function look(
  paths: readonly string[],
  o: { files: FilesClient; main: string; info: FolderInfo; attachments: readonly Sent[]; agent: string },
): Promise<ComingFile[]> {
  const listed = new Map<string, ReturnType<FilesClient['list']>>()
  const list = (dir: string) => {
    const l = listed.get(dir) ?? o.files.list(o.main, dir)
    listed.set(dir, l)
    return l
  }
  const out = new Map<string, ComingFile>()
  // twice as many as may come: a note that names hundreds is not asked about to the end
  for (const said of paths.slice(0, 2 * HANDOVER_FILES_MAX)) {
    const sent = o.attachments.find((a) => said.includes(a.media_id))
    if (sent) {
      const pick = { media_id: sent.media_id }
      out.set(sent.media_id, { key: sent.media_id, name: sent.name, size: sent.size, pick })
      continue
    }
    const full = expandTilde(said, o.info.home)
    if (!full) continue
    try {
      const root = full.startsWith('/') ? (await list('')).root : ''
      const path = full.startsWith('/')
        ? (inside(full, root) ?? inside(full, o.info.agentDir))
        : full.replace(/^\.\//, '')
      if (path === null || !isPath(path)) continue
      const cut = path.lastIndexOf('/') + 1
      // a Mac may spell an accent in two ways: the disk's own spelling is the one asked for
      const same = (n: string) => n.normalize('NFC') === path.slice(cut).normalize('NFC')
      const there = (await list(path.slice(0, Math.max(cut - 1, 0)))).entries.find(
        (e) => e.kind === 'file' && same(e.name),
      )
      if (!there) continue
      const at = path.slice(0, cut) + there.name
      const what =
        whatItIs(at, o.agent) ??
        (/\.(md|markdown)$/i.test(at) && (await saysPrivate(o.files, o.main, at)) ? 'Private note' : undefined)
      out.set(at, { key: at, name: there.name, size: there.size ?? 0, pick: { path: at }, ...(what ? { what } : {}) })
    } catch {
      // the Mac doesn't show that folder: the file is not listed
    }
  }
  return [...out.values()]
}

/** The files the note names that are really there. Null while the Mac is asked; empty without a note, and with a Mac that can't bring any. */
export function useComingFiles(threadId: string, note: string | null, agent: string): ComingFile[] | null {
  const client = useTalosClient()
  const main = useTalos((s) => s.config?.default_thread)
  const info = useFolderInfo()
  const [found, setFound] = useState<{ note: string; files: ComingFile[] } | null>(null)
  const files = client.files
  const can = note !== null && info.bringsFiles === true && files !== undefined && main !== undefined
  useEffect(() => {
    if (!can) return
    let live = true
    const attachments = (client.store.getState().messages[threadId] ?? []).flatMap((m) => m.attachments)
    const all = attachmentsIn(note, threadId, attachments, files).catch(() => attachments)
    void all
      .then((a) => look(pathsInNote(note), { files, main, info, attachments: a, agent }))
      .then((f) => live && setFound({ note, files: f }))
    return () => {
      live = false
    }
  }, [can, note, files, main, info, agent, client, threadId])
  if (!can) return []
  return found?.note === note ? found.files : null
}
