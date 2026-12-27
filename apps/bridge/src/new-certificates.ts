// A certificate the owner or the company installs while Talos runs (#2506). Bun reads the Mac's trusted certificates once per process,
// so this bridge would go on refusing the connection. It then starts anew by itself: only while a certificate is what blocks the
// server, only when nothing is being worked on, and once for each changed list.
import { createHash } from 'node:crypto'
import { getCACertificates } from 'node:tls'
import { runApart } from './run-apart.ts'

const KEY = 'certificates_restart'
const LOOK_EVERY_MS = 60_000

/** One short name for a list, whatever its order; '' for an empty one, which is a list that could not be read. */
export const listMark = (list: readonly string[]) =>
  list.length
    ? createHash('sha256')
        .update([...new Set(list.map((c) => c.trim()))].sort().join('\n'))
        .digest('hex')
    : ''

export type NewCertificatesDeps = {
  now: () => number
  /** A certificate this process does not trust is what keeps it off the server. */
  blocked: () => boolean
  /** No session is in a turn. */
  quiet: () => boolean
  /** The list this process works with; undefined when it uses none of the Mac's. */
  ours: () => readonly string[] | undefined
  store: { kvGet(key: string): string | undefined; kvSet(key: string, value: string): void }
  restart: () => void
  /** The mark of the Mac's list as it is now (tests give their own). */
  current?: () => Promise<string>
}

export class NewCertificates {
  private lookedAt = Number.NEGATIVE_INFINITY
  constructor(private readonly d: NewCertificatesDeps) {}

  /** Called at every poll. */
  async look(): Promise<void> {
    const { d } = this
    const ours = d.blocked() ? d.ours() : undefined
    if (!ours || d.now() - this.lookedAt < LOOK_EVERY_MS) return
    this.lookedAt = d.now()
    const mark = await (d.current ?? (() => runApart(import.meta.path)))()
    if (!mark || mark === listMark(ours) || mark === d.store.kvGet(KEY)) return
    if (!d.blocked() || !d.quiet()) return
    d.store.kvSet(KEY, mark) // before the restart: a list that does not help is not tried again
    d.restart()
  }
}

if (import.meta.main) process.stdout.write(listMark(getCACertificates('system')))
