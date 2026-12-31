import { DATE_LABEL, type KeptFilters, KIND_CHIPS, TYPE_CHIPS } from '../files/sentLogic.ts'

export const TAB_KEY = 'talos.phone-search.tab'

// Words parked in a history entry outlive a sign-out (history survives a reload). Each entry carries who parked it; signing
// out forgets the mark, so older words are never brought back.
const WHO_KEY = 'talos.phone-search.who'
export function searchOwner(): string {
  try {
    const had = localStorage.getItem(WHO_KEY)
    if (had) return had
    const made = Math.random().toString(36).slice(2)
    localStorage.setItem(WHO_KEY, made)
    return made
  } catch {
    return ''
  }
}

/** Sign-out: the next person on this device starts on the first tab, with no words from before. */
export function forgetSearchTab(): void {
  try {
    localStorage.removeItem(TAB_KEY)
    localStorage.removeItem(WHO_KEY)
  } catch {
    // nothing stored
  }
}

/** What the panel keeps in its history entry when a hit is opened, so browser Back reopens it as it was. */
export type ThreadSearchMemo = { q: string; all: boolean; who?: string; kept?: KeptFilters }

export function threadSearchMemo(state: unknown): ThreadSearchMemo | null {
  const m = (state as { threadSearch?: Partial<ThreadSearchMemo> } | null)?.threadSearch
  if (!m || typeof m.q !== 'string') return null
  return { q: m.q && m.who === searchOwner() ? m.q.slice(0, 200) : '', all: m.all === true, kept: keptFrom(m.kept) }
}

/** A history entry's filters, each taken only if it is one the app has. */
function keptFrom(k: Partial<KeptFilters> | undefined): KeptFilters {
  return {
    kind: KIND_CHIPS.find((c) => c.id === k?.kind)?.id ?? 'all',
    type: TYPE_CHIPS.find((c) => c.id === k?.type)?.id ?? 'all',
    range: k?.range && Object.hasOwn(DATE_LABEL, k.range) ? k.range : 'any',
    from: k?.from === 'owner' || k?.from === 'agent' ? k.from : 'any',
  }
}
