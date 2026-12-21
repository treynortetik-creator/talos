// A lock file in the undo store (`<store>/.undo.lock`) that keeps one bridge's start-up sweep away from another live
// bridge's point in the making. The lock is the supervisor's (supervisor/lock.ts): a file made with O_EXCL that names a pid
// and its start token; one whose process is gone, or whose pid was reused, is stale and taken over. This one takes a path,
// and a second holder with the same pid (two services in one process) counts as busy: the file names the holder's token.
//
// `tryHold` never waits; the caller decides. A bridge that finds it busy skips its sweep. A reroute take that needs a fresh
// copy looks again for a bounded time (service.ts `lockWait`) and then refuses: its row says not_saved. Any other take goes
// on without the lock. Holds are counted, so one holder's concurrent takes share the lock, and the file goes with the last.
import { randomBytes } from 'node:crypto'
import { closeSync, constants, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { processStartTime, sameStart } from '../proc-identity.ts'

/** True when the pid names a running process (signal 0; EPERM means it runs under another user). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export const STORE_LOCK = '.undo.lock'
/** A lock file that cannot be read (empty, torn, not ours) is a holder mid-write for this long, then a crashed one's. */
const UNREADABLE_GRACE_MS = 10_000

export class StoreLock {
  private readonly path: string
  private readonly token = randomBytes(8).toString('hex')
  private holds = 0

  constructor(
    store: string,
    private readonly startOf: (pid: number) => string | null = (p) => processStartTime(p),
  ) {
    this.path = join(store, STORE_LOCK)
  }

  /** True when this holder has the lock now (a hold to give back with `release`); false when another holds it. Never waits. */
  tryHold(): boolean {
    if (this.holds > 0) {
      this.holds++
      return true
    }
    const mine = this.startOf(process.pid)
    if (mine === null) return false // a lock nobody could check would read as stale to everyone
    try {
      mkdirSync(join(this.path, '..'), { recursive: true, mode: 0o700 })
    } catch {
      return false
    }
    for (let i = 0; i < 2; i++) {
      try {
        const fd = openSync(
          this.path,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        )
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, start: mine, token: this.token }))
        } finally {
          closeSync(fd)
        }
        if (!this.named()) return false // another taker of a stale lock got there after us
        this.holds = 1
        return true
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return false
      }
      if (!this.stale()) return false
      try {
        unlinkSync(this.path)
      } catch {
        // someone else took it over first: the create fails again and the new holder is read
      }
    }
    return false
  }

  release(): void {
    if (this.holds === 0) return
    if (--this.holds > 0) return
    if (this.named()) {
      try {
        unlinkSync(this.path)
      } catch {
        // gone
      }
    }
  }

  private read(): { pid?: unknown; start?: unknown; token?: unknown } | undefined {
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as { pid?: unknown; start?: unknown; token?: unknown }
    } catch {
      return undefined
    }
  }

  private named(): boolean {
    return this.read()?.token === this.token
  }

  /**
   * The file's holder is provably gone (its pid is not running, or the pid has another start token that was read). A live
   * pid whose start token cannot be read is held, not stale (as lockState treats it). A file that cannot be
   * read or understood is a holder mid-write for UNREADABLE_GRACE_MS (writing takes a moment), and a crashed one's after.
   */
  private stale(): boolean {
    const held = this.read()
    if (!held || typeof held.pid !== 'number' || typeof held.start !== 'string') {
      try {
        return Date.now() - statSync(this.path).mtimeMs > UNREADABLE_GRACE_MS
      } catch {
        return false // gone, or not to be looked at: the next create decides
      }
    }
    if (held.pid <= 1) return false
    const now = this.startOf(held.pid)
    if (now === null) return !pidAlive(held.pid) // start unknown: only a dead pid is stale
    return !sameStart(held.start, now)
  }
}
