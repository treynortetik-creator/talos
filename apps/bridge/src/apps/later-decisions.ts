// Decisions made in the catalog by someone else (`apps revoke`, the live bridge, another scan) while a scan is open. A scan
// can wait at a prompt for as long as the owner likes, so what it is about to write is compared with the catalog as it is now.
import { type AppCatalogT, type CatalogResourceT, type CatalogServerT, findServer, resourceFor } from './catalog.ts'
import { revokeMatches, revokesSince } from './revoke-log.ts'

/**
 * The catalog entry each of a scan's decisions was made on, `undefined` when there was none: for an app the owner answered
 * for, the entry at the moment of the answer; for one carried over, the entry the scan read at its start.
 */
export class DecisionBases {
  private readonly answered = new Map<string, { entry: CatalogResourceT | undefined; revokeLog: string }>()
  constructor(private readonly start: AppCatalogT | undefined) {}
  /** `revokeLog`: the revoke log at the moment of the answer. */
  answer(server: string, source: string, uri: string, entry: CatalogResourceT | undefined, revokeLog: string): void {
    this.answered.set(JSON.stringify([server, source, uri]), { entry, revokeLog })
  }
  isAnswered(server: string, source: string, uri: string): boolean {
    return this.answered.has(JSON.stringify([server, source, uri]))
  }
  of(server: string, source: string, uri: string): CatalogResourceT | undefined {
    return this.isAnswered(server, source, uri)
      ? this.answered.get(JSON.stringify([server, source, uri]))?.entry
      : entryOf(this.start, server, source, uri)
  }
  /**
   * Whether the owner revoked this app after answering for it in this scan, by any of its `keys`. The catalog alone cannot
   * tell when it did not hold the app as approved. A carried-over app was approved there, so its entry says it all.
   */
  revokedSinceAnswer(server: string, source: string, uri: string, revokeLog: string, keys: string[]): boolean {
    const a = this.answered.get(JSON.stringify([server, source, uri]))
    if (!a) return false
    return revokesSince(a.revokeLog, revokeLog).some((t) => keys.some((k) => revokeMatches(t, server, source, k)))
  }
}

export function entryOf(
  c: AppCatalogT | undefined,
  server: string,
  source: string,
  uri: string,
): CatalogResourceT | undefined {
  const s = c && findServer(c, server, source)
  return s && resourceFor(s, uri)
}

const sameDecision = (a: CatalogResourceT, b: CatalogResourceT | undefined): boolean =>
  a.state === b?.state &&
  a.approval_key === b.approval_key &&
  a.reapproval_diff === b.reapproval_diff &&
  a.decided_at === b.decided_at

const REMOVED = 'it was removed from the catalog while a scan was open'

/** What ended this entry after the decision it rests on, if anything did. Another scan's approval never ends one. */
function endedBy(
  now: CatalogResourceT | undefined,
  base: CatalogResourceT | undefined,
): Pick<CatalogResourceT, 'state' | 'reapproval_diff' | 'reason'> | undefined {
  if (!now) return base && { state: 'needs_reapproval', reapproval_diff: REMOVED }
  if (now.state === 'approved' || sameDecision(now, base)) return undefined
  return {
    state: now.state,
    ...(now.reapproval_diff !== undefined ? { reapproval_diff: now.reapproval_diff } : {}),
    ...(now.reason !== undefined ? { reason: now.reason } : {}),
  }
}

const turnedOff = (r: CatalogResourceT, server: string): string =>
  `${r.owner.label} (${server}) was turned off while this scan was open; it stays off.`

function sentence(r: CatalogResourceT, server: string, now: CatalogResourceT | undefined): string {
  const app = `${r.owner.label} (${server})`
  const again = 'Run `talos-app apps scan` again to re-approve it.'
  if (!now) return `${app} was removed from the catalog while this scan was open. ${again}`
  if (now.state === 'needs_reapproval') return `${app} changed its labels while this scan was open. ${again}`
  if (now.state === 'refused') return `${app} was refused by another scan while this scan was open; it stays off.`
  return turnedOff(r, server)
}

/**
 * The servers a scan writes. An approval (or a carried-over no) gives way to a decision made after it; it can only be
 * narrowed here, never widened. The app keeps the content this scan saw, so a later scan compares with the right version.
 * `skipped` servers were not looked at, so the catalog's entry stands as it is now. `ended` counts the approvals among
 * `evaluated` that did not survive. Throws when the revokes made since an answer cannot be read back.
 */
export function withLaterDecisions(a: {
  evaluated: CatalogServerT[]
  skipped: CatalogServerT[]
  latest: AppCatalogT | undefined
  bases: DecisionBases
  /** The revoke log as it is now. */
  revokeLog: string
}): { servers: CatalogServerT[]; ended: number; notes: string[] } {
  const notes: string[] = []
  let ended = 0
  const evaluated = a.evaluated.map((s) => ({
    ...s,
    resources: s.resources.map((r) => {
      const carriedNo = r.state === 'declined' && !a.bases.isAnswered(s.server, s.source, r.uri)
      if (r.state !== 'approved' && !carriedNo) return r
      const now = entryOf(a.latest, s.server, s.source, r.uri)
      const base = a.bases.of(s.server, s.source, r.uri)
      if (r.state === 'approved') {
        const keys = [r, base, now].flatMap((x) => (x ? [x.approval_key] : []))
        if (a.bases.revokedSinceAnswer(s.server, s.source, r.uri, a.revokeLog, keys)) {
          ended++
          notes.push(turnedOff(r, s.server))
          return { ...r, state: 'declined' as const }
        }
      }
      const end = endedBy(now, base)
      if (!end) return r
      if (r.state === 'approved') {
        ended++
        notes.push(sentence(r, s.server, now))
      }
      return { ...r, ...end }
    }),
  }))
  const skipped: CatalogServerT[] = []
  for (const old of a.skipped) {
    const current = a.latest && findServer(a.latest, old.server, old.source)
    if (current) skipped.push(current)
    for (const r of old.resources) {
      const now = current && resourceFor(current, r.uri)
      if (r.state === 'approved' && now?.state !== 'approved') notes.push(sentence(r, old.server, now))
    }
  }
  return { servers: [...evaluated, ...skipped], ended, notes }
}
