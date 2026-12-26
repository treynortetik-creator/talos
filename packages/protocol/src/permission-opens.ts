// What a yes on a permission card opens for that one call, outside where the agent works: Talos's own sentence, which stands on the card's
// face, and the exact places, which stand in Details. It is part of the bound payload, so it is what the owner signs, and an app or relay
// from before it does not know the payload and offers no Allow. A notification offers none either: it has no room for the sentence.
import type { CardT } from './models.ts'
import { permissionVisibleText } from './permission.ts'

/** In `ready.features`: this relay, and the app it serves, show it. Without it the bridge raises no such card, and the answer is no. */
export const CARD_OPENS_FEATURE = 'card-opens/1'
/** More places than this are not asked for: nobody reads that many. */
export const PERMISSION_OPENS_MAX = 6
/** The longest sentence (UTF-16 units). */
export const PERMISSION_OPENS_SAY_MAX = 600

export type PermissionOpensT = { say: string; places: { how: 'read' | 'write'; path: string }[] }

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
/** Text with nothing in it that a person cannot see. The two spaces are ones macOS writes in file names. */
const plain = (x: unknown, max: number): x is string =>
  typeof x === 'string' &&
  x.trim() !== '' &&
  x.length <= max &&
  permissionVisibleText(x.replace(/[\u00a0\u202f]/g, ' ')) === x.replace(/[\u00a0\u202f]/g, ' ')

/** The value when it can be shown whole, exactly as it is; anything else is undefined, and then there is no yes. */
export function cleanOpens(x: unknown): PermissionOpensT | undefined {
  if (!isObject(x) || Object.keys(x).sort().join() !== 'places,say') return undefined
  const { say, places } = x
  if (!plain(say, PERMISSION_OPENS_SAY_MAX) || !Array.isArray(places)) return undefined
  if (places.length < 1 || places.length > PERMISSION_OPENS_MAX) return undefined
  const ok = places.every(
    (p) =>
      isObject(p) &&
      Object.keys(p).sort().join() === 'how,path' &&
      (p.how === 'read' || p.how === 'write') &&
      plain(p.path, 1024),
  )
  return ok ? { say, places } : undefined
}

/** What a yes on this card opens; null: nothing more than its call says. */
export function permissionOpensOf(card: Pick<CardT, 'kind' | 'payload'>): PermissionOpensT | null {
  return (card.kind === 'permission' && isObject(card.payload) && cleanOpens(card.payload.opens)) || null
}
