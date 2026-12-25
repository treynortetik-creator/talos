// Ported from t3code apps/web/src/components/chat/ThreadFindBar.tsx, commit a154aa71, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// What the find bar says: the count beside the box, the line under it, and the word on its second button. Split from ThreadFind.tsx.
import { macWords } from '../../lib/hostWords.ts'
import type { SearchHitsState } from '../search/useSearchHits.ts'
import { macQuery } from './matches.ts'

export function findWords({
  q,
  enough,
  older,
  hasMore,
  found,
  macOnline,
  total,
  at,
  further,
}: {
  q: string
  /** Long enough to be searched for. */
  enough: boolean
  older: 'idle' | 'loading' | 'failed' | 'far'
  hasMore: boolean
  found: SearchHitsState
  macOnline: boolean | undefined
  total: number
  at: number
  further: boolean
}): { label: string; note: string; again: string } {
  const loading = older === 'loading'
  // the Mac's answer is about words, not the text as drawn, so with older messages left only the loaded ones are spoken for
  const noneYet = `Nothing ${total > 0 ? 'more ' : ''}found yet in the newer messages.`
  let note = ''
  let again = ''
  if (older === 'failed') {
    note = "Couldn't load older messages."
    again = 'Try again'
  } else if (older === 'far') {
    note = noneYet
    again = 'Search older messages'
  } else if (enough && hasMore && found.kind === 'error') note = `${found.message} Older messages were not searched.`
  else if (enough && hasMore && found.kind === 'done' && found.offline)
    note = `${
      found.reason === 'timeout'
        ? "Your Mac didn't answer in time."
        : found.reason === 'socket_offline'
          ? "You're offline."
          : macOnline
            ? 'Your Mac is catching up.'
            : macWords('Your Mac is offline.')
    } Only messages already on this device were searched.`
  else if (enough && hasMore && found.kind === 'idle' && !macQuery(q))
    note = 'Only the newer messages were searched.' // signs alone are nothing the Mac can look up
  else if (enough && hasMore && found.kind === 'done' && found.indexing)
    note = 'Your Mac is still preparing its search, so older matches may be missing.'
  else if (enough && hasMore && found.kind === 'done' && total === 0 && !loading) {
    note = noneYet
    if (further) again = 'Search older messages'
  }

  let label = ''
  if (q && !enough) label = 'Type a bit more'
  else if (loading || (enough && total === 0 && found.kind === 'loading')) label = 'Searching…'
  else if (total > 0) label = `${at + 1} of ${total}${further ? '+' : ''}`
  else if (enough) label = note === noneYet ? '' : 'Nothing found'

  return { label, note, again }
}
