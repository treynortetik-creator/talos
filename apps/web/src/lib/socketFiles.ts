// The socket FilesClient: one signed `files.list` or `files.read`, the answer routed back by `request_id`. A refusal from the
// relay or the Mac is an `error{ref}` and rejects with `TalosClientError` (askRead in socket-requests.ts).
//
// The relay carries the answer and can write anything into it, so the app checks it against what it asked: the answer must be
// for the thread and path asked, an entry must be one plain name that is not hidden (the Mac never sends one; a forged one is
// dropped, not shown), and a kind the app does not know shows as a file it cannot display.
import {
  b64urlDecode,
  b64urlEncode,
  DocumentHistory,
  EDIT_CHUNK,
  EDIT_MAX,
  editableLineEndings,
  FILES_FOLDER_ANSWER_MS,
  FILES_FOLDER_COUNT_MS,
  FILES_PUT_ANSWER_MS,
  FILES_SENT_PAGE_MAX,
  FILES_WORDING,
  FILES_ZIP_ENTRIES_MAX,
  type FilesEntryT,
  type FilesZipEntryT,
  filesNameHidden,
  filesZipPath,
  newUlid,
  PageCursor,
  SentFile,
  type SentFileT,
  sha256Hex,
  utf8,
  VersionPart,
} from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { FilesClient, FilesFile, FilesListing, FilesSentPage } from './v2Client.ts'

export type SocketFilesDeps = {
  /** Signs and sends `frame`, resolves with the answer that carries its `request_id`. */
  ask(
    frame: Record<string, unknown>,
    answer: 'files.listing' | 'files.file' | 'files.put_result' | 'files.folder_result' | 'files.sent_list',
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>
  /** A thread this device lists: a sent file under any other is dropped. */
  knownThread?(id: string): boolean
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const isName = (n: unknown): n is string =>
  typeof n === 'string' &&
  n !== '' &&
  n !== '.' &&
  n !== '..' &&
  !n.includes('/') &&
  !CONTROL.test(n) &&
  !filesNameHidden(n)
const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0)
const refuse = (): never => {
  throw new TalosClientError('bad_frame', FILES_WORDING.refused)
}

export function toFilesListing(f: Record<string, unknown>, threadId: string, path: string): FilesListing {
  if (f.thread_id !== threadId || f.path !== path) refuse()
  const entries = Array.isArray(f.entries)
    ? f.entries.flatMap((e): FilesListing['entries'] => {
        const x = e as Partial<FilesEntryT> | null
        if (!x || !isName(x.name) || (x.kind !== 'dir' && x.kind !== 'file')) return []
        return [{ name: x.name, kind: x.kind, ...(x.kind === 'file' ? { size: count(x.size) } : {}) }]
      })
    : []
  return {
    threadId,
    root: typeof f.root === 'string' ? f.root : '',
    path,
    entries,
    more: count(f.more),
    ...(f.partial === true ? { partial: true } : {}),
  }
}

/** A ZIP's entries as the app shows them: a hidden or malformed path is dropped, whatever the relay sent. */
function toZipEntries(v: unknown): FilesZipEntryT[] {
  if (!Array.isArray(v)) return []
  return v.slice(0, FILES_ZIP_ENTRIES_MAX).flatMap((e): FilesZipEntryT[] => {
    const x = e as Partial<FilesZipEntryT> | null
    if (typeof x?.path !== 'string' || filesZipPath(x.path) !== 'ok') return []
    const dated = typeof x.modified === 'string' && !Number.isNaN(Date.parse(`${x.modified}Z`))
    return [{ path: x.path, dir: x.dir === true, size: count(x.size), modified: dated ? (x.modified ?? null) : null }]
  })
}

export function toFilesFile(f: Record<string, unknown>, threadId: string, path: string): FilesFile {
  if (f.thread_id !== threadId || f.path !== path) refuse()
  const kind =
    f.kind === 'text' || f.kind === 'image' || f.kind === 'pdf' || f.kind === 'office' || f.kind === 'zip'
      ? f.kind
      : 'binary'
  return {
    threadId,
    path,
    kind,
    ...(f.history ? { history: DocumentHistory.safeParse(f.history).data } : {}),
    ...(f.read_only === true ? { readOnly: true } : {}),
    size: count(f.size),
    mtime: typeof f.mtime === 'string' ? f.mtime : '',
    ...(kind === 'text' && typeof f.text === 'string' ? { text: f.text } : {}),
    ...(typeof f.offset === 'number' ? { offset: count(f.offset) } : {}),
    nextOffset: kind === 'text' && typeof f.next_offset === 'number' ? count(f.next_offset) : null,
    truncated: f.truncated === true,
    ...((kind === 'image' || kind === 'pdf' || kind === 'office') && f.media && typeof f.media === 'object'
      ? { media: f.media as FilesFile['media'] }
      : {}),
    ...(kind === 'zip' ? { entries: toZipEntries(f.entries), more: count(f.more) } : {}),
    ...(typeof f.message === 'string' ? { message: f.message.slice(0, 300) } : {}),
  }
}

/**
 * A page of sent files as the app shows it: each row must be one the protocol allows, under a thread this device knows (a
 * row the relay made up, or from a thread deleted since, is dropped), at most a page of them. The answer is never kept.
 */
export function toFilesSentPage(f: Record<string, unknown>, knownThread: (id: string) => boolean): FilesSentPage {
  const files = Array.isArray(f.files)
    ? f.files.slice(0, FILES_SENT_PAGE_MAX).flatMap((x): SentFileT[] => {
        const r = SentFile.safeParse(x)
        return r.success && knownThread(r.data.thread_id) ? [r.data] : []
      })
    : []
  const cur = PageCursor.safeParse(f.next_cursor)
  return { files, nextCursor: cur.success ? cur.data : null, days: count(f.days) }
}

export function createSocketFiles(d: SocketFilesDeps): FilesClient {
  return {
    async list(threadId, path) {
      const f = await d.ask({ type: 'files.list', request_id: newUlid(), thread_id: threadId, path }, 'files.listing')
      return toFilesListing(f, threadId, path)
    },
    async read(threadId, path, offset) {
      const f = await d.ask(
        { type: 'files.read', request_id: newUlid(), thread_id: threadId, path, offset },
        'files.file',
      )
      return toFilesFile(f, threadId, path)
    },
    async version(target, version) {
      const bytes = new Uint8Array(version.size)
      let sha: string | undefined
      for (let offset = 0; ; offset += EDIT_CHUNK) {
        const f = VersionPart.parse(
          await d.ask({ type: 'files.put', request_id: newUlid(), target, version, offset }, 'files.put_result'),
        )
        if (
          f.version.id !== version.id ||
          f.version.time !== version.time ||
          f.version.size !== version.size ||
          f.offset !== offset ||
          (sha && sha !== f.sha)
        )
          return refuse()
        sha = f.sha
        const chunk = b64urlDecode(f.data)
        if (chunk.length !== Math.min(EDIT_CHUNK, bytes.length - offset)) return refuse()
        bytes.set(chunk, offset)
        if (offset + chunk.length === bytes.length) break
      }
      if (bytes.includes(0) || sha256Hex(bytes) !== sha) return refuse()
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
      return editableLineEndings(text) ? text : refuse()
    },
    async edit(target, baseSha, text) {
      const bytes = utf8(text)
      if (bytes.length > EDIT_MAX || bytes.includes(0)) return refuse()
      const edit_id = newUlid()
      const sha = sha256Hex(bytes)
      // Even an empty document has one signed final part.
      for (let offset = 0; ; offset += EDIT_CHUNK) {
        const chunk = bytes.subarray(offset, offset + EDIT_CHUNK)
        const received = offset + chunk.length
        const last = received === bytes.length
        const f = await d.ask(
          {
            type: 'files.put',
            request_id: newUlid(),
            edit_id,
            target,
            base_sha: baseSha,
            sha,
            offset,
            last,
            data: b64urlEncode(chunk),
          },
          'files.put_result',
        )
        if (f.edit_id !== edit_id || f.received !== received || f.saved_sha !== (last ? sha : null)) return refuse()
        if (last) return
      }
    },
    async put(threadId, dir, name, media) {
      const f = await d.ask(
        {
          type: 'files.put',
          request_id: newUlid(),
          thread_id: threadId,
          dir,
          name,
          media: { ...media, role: 'attachment' },
        },
        'files.put_result',
        FILES_PUT_ANSWER_MS, // the Mac fetches the file before it answers
      )
      // the answer must be for the folder asked, under one plain name, with the size that was sent
      if (f.thread_id !== threadId || f.dir !== dir || !isName(f.name) || f.size !== media.size) refuse()
      return { name: f.name as string, size: count(f.size) }
    },
    async folder(threadId, op, drop) {
      const f = await d.ask(
        { type: 'files.folder', request_id: newUlid(), thread_id: threadId, op, drop },
        'files.folder_result',
        op === 'count' ? FILES_FOLDER_COUNT_MS : FILES_FOLDER_ANSWER_MS,
      )
      const copied = f.op === 'copy'
      if (f.thread_id !== threadId || (copied && op !== 'copy') || !isName(f.name)) refuse()
      const place = typeof f.place === 'string' ? f.place : refuse()
      return { copied, name: f.name as string, place, files: count(f.files), leftOut: count(f.left_out) }
    },
    async sent({ filters, cursor, limit }) {
      const f = await d.ask({ type: 'files.sent', request_id: newUlid(), filters, cursor, limit }, 'files.sent_list')
      return toFilesSentPage(f, d.knownThread ?? (() => true))
    },
  }
}
