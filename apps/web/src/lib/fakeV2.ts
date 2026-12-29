// In-memory SearchClient + MemoryClient for fakeClient (VITE_FAKE=1 and the web tests). Generic content only.
import {
  type AttachmentRefT,
  EDIT_MAX,
  editableDocument,
  FILES_PUT_REFUSED_NAMES,
  FILES_PUT_WORDING,
  FILES_WORDING,
  type FilesZipEntryT,
  filesNameHidden,
  foldForSearch,
  type MemoryEntryT,
  type MessageT,
  newId,
  ownValue,
  type SearchHitT,
  sha256Hex,
  utf8,
} from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import { FAKE_GROUPS, fakeChanged, fakeLinks, fakeNotes } from './fakeNotes.ts'
import type {
  FilesClient,
  FilesListing,
  FolderClient,
  MemoryClient,
  MemoryGraph,
  SearchClient,
  SpeakClient,
} from './v2Client.ts'

/** Marks (start, end) in `text` for each folded term, mapped back to original string offsets. */
function marksFor(text: string, terms: string[]): Array<[number, number]> {
  let folded = ''
  const map: number[] = []
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i) ?? 0
    const ch = String.fromCodePoint(cp)
    const f = foldForSearch(ch)
    for (let k = 0; k < f.length; k++) map.push(i)
    folded += f
    i += ch.length
  }
  const out: Array<[number, number]> = []
  for (const t of terms) {
    let from = 0
    for (;;) {
      const at = folded.indexOf(t, from)
      if (at < 0 || out.length >= 20) break
      const start = map[at] ?? 0
      const endIdx = at + t.length
      const end = endIdx >= map.length ? text.length : (map[endIdx] ?? text.length)
      out.push([start, end])
      from = at + t.length
    }
  }
  return out.sort((a, b) => a[0] - b[0])
}

const termsOf = (q: string) => foldForSearch(q).split(/\s+/).filter(Boolean)

function checkQuery(q: string) {
  if (!q.trim()) throw new TalosClientError('bad_query', 'Type something to search for.')
}

export function createFakeSearch(deps: {
  messages: () => Record<string, MessageT[]>
  macOnline: () => boolean
}): SearchClient {
  const all = () =>
    Object.values(deps.messages())
      .flat()
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
  return {
    async search({ q, filters, sort, limit }) {
      if (!deps.macOnline()) throw new TalosClientError('mac_offline')
      checkQuery(q)
      const terms = termsOf(q)
      const after = filters.after ? Date.parse(filters.after) : null
      const before = filters.before ? Date.parse(filters.before) : null
      let rows = all().filter((m) => {
        if (filters.thread_ids.length > 0 && !filters.thread_ids.includes(m.thread_id)) return false
        if (filters.from === 'owner' && m.author !== 'owner') return false
        if (filters.from === 'agent' && m.author === 'owner') return false
        const t = Date.parse(m.created_at)
        if (after !== null && t < after) return false
        if (before !== null && t > before) return false
        const folded = foldForSearch(m.text ?? '')
        return terms.every((term) => folded.includes(term))
      })
      if (sort === 'newest') rows = rows.reverse()
      const hits: SearchHitT[] = rows.slice(0, limit).map((m) => {
        const text = m.text ?? ''
        return {
          message_id: m.id,
          thread_id: m.thread_id,
          seq: m.seq ?? null,
          author: m.author,
          kind: m.kind,
          via: m.via,
          created_at: m.created_at,
          match_in: 'text' as const,
          snippet: text.slice(0, 320),
          marks: marksFor(text.slice(0, 320), terms),
        }
      })
      return { hits, nextCursor: null, totalEstimate: rows.length, index: 'ready' as const }
    },
    async context(threadId, args) {
      const list = (ownValue(deps.messages(), threadId) ?? []).slice()
      const id = args.aroundId ?? args.beforeId ?? args.afterId
      const i = list.findIndex((m) => m.id === id)
      if (i < 0) return { messages: [], hasMore: false, hasNewer: false }
      let from = 0
      let to = list.length
      if (args.aroundId) {
        from = Math.max(0, i - 10)
        to = Math.min(list.length, i + 11)
      } else if (args.beforeId) {
        from = Math.max(0, i - 20)
        to = i
      } else {
        from = i + 1
        to = Math.min(list.length, i + 21)
      }
      return { messages: list.slice(from, to), hasMore: from > 0, hasNewer: to < list.length }
    },
  }
}

const SMALL_TREE: Record<string, string> = {
  'todo.md': '# Todo\n\nBuy groceries, call the plumber, and water the plants.\n\nSee [[ideas]].\n',
  'ideas.md': '# Ideas\n\nA small garden journal. Notes on herbs and tomatoes.\n',
  'projects/plan.md': '# Plan\n\nDraft the outline, review it, then publish.\n',
}

// The owner's measuring switch: `localStorage['talos.fakeGraphSize']` (or `?fakeGraph=N` on the first load, like the other
// fake switches in main.tsx) makes the fake graph N generated notes, so the graph can be tried at 2,000.
const FIRST_QUERY = typeof location === 'undefined' ? '' : location.search
function fakeGraphSize(): number {
  let raw: string | null = new URLSearchParams(FIRST_QUERY).get('fakeGraph')
  try {
    raw ??= localStorage.getItem('talos.fakeGraphSize')
  } catch {
    // storage blocked: the default graph
  }
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? Math.min(n, 20_000) : 0
}

/**
 * N made-up notes linked the way notes grow: about sixty to a subject, most to what is already linked much, now and then to another
 * subject, one in eight to none. A seeded PRNG, so the same every time.
 */
function bigFakeGraph(n: number): MemoryGraph {
  let seed = 0x9e3779b9
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const subjects = Math.max(1, Math.round(n / 60))
  const ends: number[][] = Array.from({ length: subjects }, () => []) // a note stands here once for each of its links
  const edges: Array<[number, number]> = []
  const groups: number[] = []
  for (let i = 0; i < n; i++) {
    const own = i < subjects ? i : Math.floor(rand() ** 1.6 * subjects)
    groups.push(i < subjects ? 1 : ([0, 1, 2, 2, 3, 3, 3, 4][Math.floor(rand() * 8)] as number))
    if (i >= subjects && rand() < 0.125) continue
    const to = new Set<number>()
    for (let k = 1 + Math.floor(rand() * 3); k > 0; k--) {
      const from = ends[rand() < 0.06 ? Math.floor(rand() * subjects) : own] as number[]
      const j = from[Math.floor(rand() * from.length)]
      if (j !== undefined) to.add(j)
    }
    for (const j of to) edges.push([i, j])
    ends[own]?.push(i, ...to)
  }
  const words = ['Person', 'Project', 'Decision', 'Day', 'Note']
  const nodes = groups.map((g, i) => ({ root: 0, path: `note-${i}.md`, title: `${words[g]} ${i + 1}` }))
  const roots = [{ id: 'notes', label: 'Notes' }]
  return { roots, nodes, edges, total: n, truncated: false, groups, changed: nodes.map((_, i) => 1_760_000_000 + i) }
}

type EditNote = (root: string, path: string, base: string, text: string) => void
function change(tree: FakeFilesTree['files'], path: string, base: string, text: string) {
  const before = tree[path]
  if (!editableDocument(path) || typeof before !== 'string' || utf8(text).length > EDIT_MAX)
    throw new TalosClientError('bad_frame')
  if (before === text) return
  if (sha256Hex(before) !== base) throw new TalosClientError('stale')
  tree[path] = text
}

export function createFakeMemory(deps: { macOnline: () => boolean }): MemoryClient & { editNote: EditNote } {
  const TREE = { ...(fakeNotes() ?? SMALL_TREE) }
  const gate = () => {
    if (!deps.macOnline()) throw new TalosClientError('mac_offline')
  }
  const titleOf = (body: string) => /^#\s+(.+)$/m.exec(body)?.[1] ?? ''
  return {
    editNote(root, path, base, text) {
      gate()
      if (root !== 'notes') throw new TalosClientError('memory_not_found')
      change(TREE, path, base, text)
    },
    async graph() {
      gate()
      const big = fakeGraphSize()
      if (big > 0) return bigFakeGraph(big)
      const paths = Object.keys(TREE).sort()
      const stemOf = (p: string) =>
        p
          .replace(/\.[^.]+$/, '')
          .split('/')
          .pop() as string
      const edges: Array<[number, number]> = []
      for (const [i, p] of paths.entries())
        for (const m of (TREE[p] ?? '').matchAll(/\[\[([^\]|]+)/g)) {
          const j = paths.findIndex((q) => stemOf(q) === m[1])
          if (j >= 0 && j !== i && !edges.some(([a, b]) => (a === i && b === j) || (a === j && b === i)))
            edges.push([i, j])
        }
      return {
        roots: [{ id: 'notes', label: 'Notes' }],
        nodes: paths.map((p) => ({ root: 0, path: p, title: titleOf(TREE[p] ?? '') || stemOf(p) })),
        edges,
        total: paths.length,
        truncated: false,
        groups: paths.map((p) => (FAKE_GROUPS.indexOf(p.split('/')[0] ?? '') + 5) % 5),
        changed: paths.map((p) => Math.floor(Date.parse(fakeChanged(p)) / 1000)),
      }
    },
    async tree(rootId, path) {
      gate()
      if (rootId === null) {
        return {
          roots: [{ id: 'notes', label: 'Notes', files: Object.keys(TREE).length }],
          entries: [],
          nextCursor: null,
        }
      }
      if (rootId !== 'notes') throw new TalosClientError('memory_not_found')
      const prefix = path === '' ? '' : `${path.replace(/\/$/, '')}/`
      const entries = new Map<string, MemoryEntryT>()
      for (const [p, body] of Object.entries(TREE)) {
        if (!p.startsWith(prefix)) continue
        const rest = p.slice(prefix.length)
        const slash = rest.indexOf('/')
        if (slash >= 0) {
          const name = rest.slice(0, slash)
          entries.set(name, { name, path: `${prefix}${name}`, type: 'dir' })
        } else {
          entries.set(rest, {
            name: rest,
            path: p,
            type: 'file',
            size: body.length,
            mtime: fakeChanged(p),
            title: titleOf(body),
            previewable: true,
          })
        }
      }
      if (path !== '' && entries.size === 0) throw new TalosClientError('memory_not_found')
      const list = [...entries.values()].sort((a, b) =>
        a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1,
      )
      return { entries: list, nextCursor: null }
    },
    async read(rootId, path, offset) {
      gate()
      const body = rootId === 'notes' ? TREE[path] : undefined
      if (body === undefined) throw new TalosClientError('memory_not_found')
      const text = body.slice(offset)
      return {
        text,
        mime: 'text/markdown',
        size: utf8(body).length,
        mtime: fakeChanged(path),
        sha256: sha256Hex(body),
        nextOffset: null,
        ...(offset === 0 ? { links: fakeLinks(body, Object.keys(TREE)) } : {}),
      }
    },
    async search(q, rootIds, _cursor, limit) {
      gate()
      checkQuery(q)
      const terms = termsOf(q)
      const hits = Object.entries(TREE)
        .filter(([, body]) => terms.every((t) => foldForSearch(body).includes(t)))
        .slice(0, limit)
        .map(([path, body]) => ({
          root_id: 'notes',
          path,
          title: titleOf(body),
          snippet: body.slice(0, 320),
          marks: marksFor(body.slice(0, 320), terms),
          mtime: fakeChanged(path),
        }))
      return {
        hits: rootIds.length > 0 && !rootIds.includes('notes') ? [] : hits,
        nextCursor: null,
        index: 'ready' as const,
      }
    },
  }
}

/** How many pieces the fake Mac reads a long message in (`voice: 'pieces'`), each one second of silent WAV. */
export const FAKE_SPEAK_PIECES = 3

/**
 * Read aloud as a Mac with no voice command would answer it: a message that is not an agent message of that thread is not found,
 * the first ask is 'working', the next is the plain-words no_tts failure. Mac offline rejects like the socket client does.
 * With `voice: 'pieces'` (`?fake_voice=pieces`) it is a Mac WITH a voice that reads in pieces: each ask lists one piece more
 * ('partial') until all FAKE_SPEAK_PIECES are 'ready'; the audio itself is whatever the page gets for `/media/<id>` (a spec
 * routes those).
 */
export function createFakeSpeak(deps: {
  messages: () => Record<string, MessageT[]>
  macOnline: () => boolean
  voice?: 'pieces'
}): SpeakClient {
  const asked = new Set<string>()
  const pieces = new Map<string, { refs: AttachmentRefT[]; shown: number }>()
  const piece = (i: number): AttachmentRefT =>
    ({
      media_id: newId('md'),
      kind: 'audio',
      role: 'voice_reply',
      mime: 'audio/wav',
      name: `read-aloud-${i + 1}.wav`,
      size: 8044,
      sha256: '0'.repeat(64),
      duration_ms: 1000,
    }) as AttachmentRefT
  return {
    async request({ messageId, threadId, fresh }) {
      if (!deps.macOnline()) throw new TalosClientError('mac_offline')
      const m = Object.values(deps.messages())
        .flat()
        .find((x) => x.id === messageId)
      if (!m || m.thread_id !== threadId || m.author !== 'agent' || !m.text) {
        return {
          state: 'failed',
          reason: 'not_found',
          message: 'That message is no longer on your Mac, so it cannot be read aloud.',
        }
      }
      if (deps.voice === 'pieces') {
        const p = pieces.get(messageId) ?? {
          refs: Array.from({ length: FAKE_SPEAK_PIECES }, (_, i) => piece(i)),
          shown: 0,
        }
        pieces.set(messageId, p)
        p.shown = Math.min(FAKE_SPEAK_PIECES, p.shown + 1)
        const parts = p.refs.slice(0, p.shown)
        if (p.shown < FAKE_SPEAK_PIECES) return { state: 'partial', parts, waitS: 60 }
        return { state: 'ready', media: parts[0] as AttachmentRefT, parts }
      }
      if (fresh) asked.delete(messageId)
      if (!asked.has(messageId)) {
        asked.add(messageId)
        return { state: 'working', waitS: 5 }
      }
      return {
        state: 'failed',
        reason: 'no_tts',
        message: 'Your Mac has no voice yet. In Talos, open Settings, then Voice, to set one up.',
      }
    },
  }
}

/** What a fake Mac's folders look like: a home, an agent folder, and the folder names under each path (dot-folders included). */
export type FakeFolderTree = { home: string; agentDir?: string; tree: Record<string, string[]> }

export type FakeFolders = FolderClient & {
  /** The next `list` rejects with the Mac's one refusal sentence (or this text), then behaves again. */
  failNextWith(message: string): void
  /** Replaces the folder names under `path`. */
  setTree(path: string, names: string[]): void
  /** Says `n` more folders under `path` were not sent. */
  setMore(path: string, n: number): void
  /** Every `list` call, in order, for tests. */
  readonly calls: Array<{ path: string | null; hidden: boolean }>
}

/**
 * The folder picker's Mac as a fake: lists what `tree` holds, hides dot-folders unless asked, refuses a path that is not in
 * the tree with the Mac's sentence, and rejects like the socket client does with the Mac away. Generic made-up folders only.
 */
export function createFakeFolders(deps: { macOnline: () => boolean }, seed: FakeFolderTree): FakeFolders {
  const tree: Record<string, string[]> = { ...seed.tree }
  const more: Record<string, number> = {}
  const calls: FakeFolders['calls'] = []
  let failNext: string | null = null
  const base = { home: seed.home, ...(seed.agentDir ? { agentDir: seed.agentDir } : {}) }
  return {
    calls,
    failNextWith(message) {
      failNext = message
    },
    setTree(path, names) {
      tree[path] = names
    },
    setMore(path, n) {
      more[path] = n
    },
    async list(path, hidden) {
      calls.push({ path, hidden })
      if (!deps.macOnline()) throw new TalosClientError('mac_offline')
      if (failNext !== null) {
        const message = failNext
        failNext = null
        throw new TalosClientError('bad_frame', message)
      }
      if (path === null) return { ...base, bringsFiles: true, parent: null, entries: [], more: 0 }
      const names = tree[path.replace(/\/+$/, '') || '/']
      if (!names) throw new TalosClientError('bad_frame', "That folder can't be opened.")
      const shown = names
        .filter((n) => hidden || !n.startsWith('.'))
        .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
      const cut = path.lastIndexOf('/')
      return {
        ...base,
        path,
        parent: path === seed.home ? null : cut <= 0 ? '/' : path.slice(0, cut),
        entries: shown,
        more: more[path] ?? 0,
      }
    },
  }
}

/** A fake Mac's thread folder for the Files pane: one folder per thread (else `root`), and its files by relative path. */
export type FakeFilesTree = {
  root: string
  /** Threads whose folder is another one (a thread with its own session and folder). */
  roots?: Record<string, string>
  /** Relative path -> its text, or an image / a file that is not text. Folders come from the paths. */
  files: Record<
    string,
    string | { image: true } | { pdf: true } | { office: true } | { binary: true } | { zip: FilesZipEntryT[] }
  >
}

export type FakeFiles = FilesClient & {
  /** The next call rejects with the Mac's refusal sentence (or this text), then behaves again. */
  failNextWith(message: string): void
  /** Adds or replaces one file. */
  setFile(path: string, body: FakeFilesTree['files'][string]): void
  /** Every call, in order, for tests. */
  readonly calls: Array<{ op: 'list' | 'read' | 'put'; threadId: string; path: string; offset?: number }>
}

/**
 * The Files pane's Mac as a fake: lists and reads what `seed.files` holds, never a hidden name (the real Mac's rule), refuses
 * anything else with the Mac's sentence, cuts text in chunks of `chunk` characters, and rejects with the Mac away.
 */
export function createFakeFiles(
  deps: { macOnline: () => boolean; chunk?: number; editNote?: EditNote },
  seed: FakeFilesTree,
): FakeFiles {
  const files: FakeFilesTree['files'] = { ...seed.files }
  const calls: FakeFiles['calls'] = []
  let failNext: string | null = null
  const shown = (path: string) => !path.split('/').some(filesNameHidden)
  const gate = () => {
    if (!deps.macOnline()) throw new TalosClientError('mac_offline')
    if (failNext !== null) {
      const message = failNext
      failNext = null
      throw new TalosClientError('bad_frame', message)
    }
  }
  const refuse = (): never => {
    throw new TalosClientError('bad_frame', FILES_WORDING.refused)
  }
  return {
    calls,
    failNextWith(message) {
      failNext = message
    },
    async edit(target, base, text) {
      gate()
      if ('root_id' in target) {
        if (!deps.editNote) return refuse()
        return deps.editNote(target.root_id, target.path, base, text)
      }
      if (!shown(target.path)) return refuse()
      change(files, target.path, base, text)
    },
    setFile(path, body) {
      files[path] = body
    },
    async list(threadId, path) {
      calls.push({ op: 'list', threadId, path })
      gate()
      if (!shown(path)) refuse()
      const prefix = path === '' ? '' : `${path}/`
      const dirs = new Set<string>()
      const out: FilesListing['entries'] = []
      for (const [p, body] of Object.entries(files)) {
        if (!p.startsWith(prefix) || !shown(p)) continue
        const rest = p.slice(prefix.length).split('/')
        if (rest.length > 1) dirs.add(rest[0] as string)
        else
          out.push({
            name: rest[0] as string,
            kind: 'file',
            size: typeof body === 'string' ? new Blob([body]).size : 2048,
          })
      }
      if (path !== '' && dirs.size === 0 && out.length === 0) refuse()
      const byName = (a: { name: string }, b: { name: string }) =>
        a.name.toLowerCase().localeCompare(b.name.toLowerCase())
      const entries = [...[...dirs].map((name) => ({ name, kind: 'dir' as const })).sort(byName), ...out.sort(byName)]
      return { threadId, root: seed.roots?.[threadId] ?? seed.root, path, entries, more: 0 }
    },
    async read(threadId, path, offset) {
      calls.push({ op: 'read', threadId, path, offset })
      gate()
      const body = files[path]
      if (body === undefined || !shown(path)) return refuse()
      const base = { threadId, path, mtime: '2026-11-10T09:00:00.000Z', truncated: false }
      if (typeof body !== 'string') {
        if ('binary' in body)
          return { ...base, kind: 'binary', size: 4096, nextOffset: null, message: FILES_WORDING.binary }
        if ('zip' in body) return { ...base, kind: 'zip', size: 4096, nextOffset: null, entries: body.zip, more: 0 }
        const name = path.split('/').pop() ?? 'image.png'
        if ('pdf' in body || 'office' in body) {
          const media = {
            media_id: `md_files_${name.replace(/\W/g, '_')}`,
            kind: 'file',
            role: 'attachment',
            mime: 'pdf' in body ? 'application/pdf' : 'application/zip',
            name,
            size: 4096,
            sha256: '0'.repeat(64),
          }
          return {
            ...base,
            kind: 'pdf' in body ? 'pdf' : 'office',
            size: 4096,
            nextOffset: null,
            media: media as never,
          }
        }
        const media = {
          media_id: `md_files_${name.replace(/\W/g, '_')}`,
          kind: 'image',
          role: 'attachment',
          mime: 'image/png',
          name,
          size: 2048,
          sha256: '0'.repeat(64),
        }
        return { ...base, kind: 'image', size: 2048, nextOffset: null, media: media as never }
      }
      const chunk = deps.chunk ?? 100_000
      const text = body.slice(offset, offset + chunk)
      const next = offset + chunk < body.length ? offset + chunk : null
      return { ...base, kind: 'text', size: new Blob([body]).size, text, offset, nextOffset: next }
    },
    // the Mac's rules in small: a folder it lists, one plain name that is not hidden or an instruction file, never over a file
    async put(threadId, dir, name, media) {
      calls.push({ op: 'put', threadId, path: dir === '' ? name : `${dir}/${name}` })
      gate()
      if (!shown(dir) || (dir !== '' && !Object.keys(files).some((p) => p.startsWith(`${dir}/`))))
        throw new TalosClientError('bad_frame', FILES_PUT_WORDING.folder)
      if (name.includes('/') || filesNameHidden(name))
        throw new TalosClientError('bad_frame', FILES_PUT_WORDING.badName)
      if (FILES_PUT_REFUSED_NAMES.includes(name.toLowerCase()))
        throw new TalosClientError('bad_frame', FILES_PUT_WORDING.instructions)
      const at = (n: string) => (dir === '' ? n : `${dir}/${n}`)
      const dot = name.lastIndexOf('.')
      const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
      let got = name
      for (let n = 2; files[at(got)] !== undefined; n++) got = `${base} (${n})${ext}`
      files[at(got)] = media.mime.startsWith('text/') ? '' : { binary: true }
      return { name: got, size: media.size }
    },
  }
}
