// The Library's one list: the Mac's files (files.sent, paged newest first) and the relay's published pages (all of them at
// once), merged newest first. Pure, so the merge is testable apart from the screen.
//   - Pages are the agent's: they show on the "From <agent>" side only, under All and Pages, never under Files.
//   - While the Mac still has older files to send, a page shows only once the files reach back to its date, so the order
//     never jumps when Show more brings older files in. With no more files (or none at all), every matching page shows.
//   - Under Files with no finer kind, the HTML reports (files.sent's "pages") are left out: they are pages.
import { type PageInfoT, type SentFileT, sentFileType } from '@talos-app/protocol'
import { afterOf, rowKey, type SentFilterState } from './sentLogic.ts'

export type LibraryRow =
  | { kind: 'file'; key: string; at: string; f: SentFileT }
  | { kind: 'page'; key: string; at: string; page: PageInfoT }

// the three Greek sigmas (σ, final ς, capital Σ) are one letter to a search, as in the Mac's files.sent name filter
const fold = (s: string) => s.normalize('NFKD').toLowerCase().replaceAll('ς', 'σ')
// the Mac's own folding of a file name (apps/bridge/src/files/sent.ts), so both sides agree on a match
const foldName = (s: string) => s.normalize('NFKC').toLowerCase().replaceAll('ς', 'σ')

/** The Mac is asked only for the first 100 characters of the name; the whole of it is checked here. */
export function fileNameMatches(f: SentFileT, s: SentFilterState): boolean {
  const name = foldName(s.name.trim())
  return !name || foldName(f.file.name).includes(name)
}

/** Does a published page pass the filters (the switch, the kind, the name, the thread, the date)? */
export function pageMatches(p: PageInfoT, s: SentFilterState, nowMs: number): boolean {
  if (s.from === 'owner' || s.kind === 'files') return false
  const name = fold(s.name.trim())
  if (name && !fold(p.title).includes(name)) return false
  if (s.threadId && p.thread_id !== s.threadId) return false
  const after = afterOf(s, nowMs)
  if (after !== null && Date.parse(p.updated_at) < after) return false
  return true
}

export function mergeLibrary(
  files: readonly SentFileT[],
  pages: readonly PageInfoT[],
  s: SentFilterState,
  more: boolean,
  nowMs: number,
  revealed?: ReadonlySet<string>,
): LibraryRow[] {
  const named = files.filter((f) => fileNameMatches(f, s))
  const shownFiles =
    s.kind === 'files' && s.type === 'all' ? named.filter((f) => sentFileType(f.file) !== 'pages') : named
  const oldest = shownFiles.length ? Date.parse(shownFiles[shownFiles.length - 1]?.created_at ?? '') : null
  const rows: LibraryRow[] = shownFiles.map((f) => ({ kind: 'file', key: `f:${rowKey(f)}`, at: f.created_at, f }))
  for (const page of pages) {
    if (!pageMatches(page, s, nowMs)) continue
    // older than the files listed so far, while more files are still to come: it waits for them
    // (one already on screen stays: Show more must not take back a row it showed)
    if (more && oldest !== null && Date.parse(page.updated_at) < oldest && !revealed?.has(page.id)) continue
    rows.push({ kind: 'page', key: `p:${page.id}`, at: page.updated_at, page })
  }
  // equal times: files first, in the bridge's own order (the sort is stable); pages by key
  return rows.sort(
    (a, b) =>
      Date.parse(b.at) - Date.parse(a.at) ||
      (a.kind !== b.kind ? (a.kind === 'file' ? -1 : 1) : a.kind === 'file' ? 0 : a.key < b.key ? -1 : 1),
  )
}
