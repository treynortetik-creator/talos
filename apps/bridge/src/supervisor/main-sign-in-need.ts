// Main on the SDK needs a new Claude sign-in (#2440). A turn Claude refuses for the sign-in sets it; the account check calls an
// expired or revoked token "signed in", so it ends only when the login's stamp has changed AND the account says signed in, or when
// Claude answers. Kept in a private file, so a restart or an update of the helper does not forget it. The stamp is the sign-in's own
// (signin-wiring.ts: a file's time and size, or the keychain item's date), never a token.
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '../fsutil.ts'
import type { SdkMessage } from '../sdk-thread/port.ts'
import { readSmallFile } from '../small-file.ts'
import { signInRefused } from './main-sdk-limits.ts'

export const MAIN_SIGNIN_NEEDED_FILE = 'main-signin-needed.json'
/** How often the stamp is read while a sign-in is needed, and how long after an account answer that was not "signed in". */
const LOOK_S = 5
const ASK_AGAIN_S = 30

export type MainSignInLook = {
  /** null: it cannot be read now. */
  stamp: () => string | null | Promise<string | null>
  /** The account probe: true signed in, false signed out, null unknown. */
  signedIn: () => Promise<boolean | null>
}

export class MainSignInNeed {
  private need: { stamp: string | null } | null
  /** Read from the file and not yet compared: a stamp that changed while the helper was away drops it. */
  private restored: boolean
  /** Counts every set and end, so a look that was overtaken changes nothing. */
  private seq = 0
  private nextLook = 0
  private looking: Promise<void> | null = null
  private said: boolean
  private readonly file: string

  constructor(
    home: string,
    private readonly d: MainSignInLook & {
      /** Monotonic seconds. */
      now: () => number
      audit: (event: string) => void
    },
  ) {
    this.file = join(home, MAIN_SIGNIN_NEEDED_FILE)
    this.need = this.read()
    this.restored = this.need !== null
    this.said = this.need !== null
  }

  /** The one field the supervisor's status carries. `signedOut`: the SDK host's own login question. */
  status(signedOut: boolean): { claudeSignInNeeded?: true } {
    return signedOut || this.need ? { claudeSignInNeeded: true } : {}
  }

  /** A message of Main's stream. Never throws. */
  message(msg: SdkMessage): void {
    // the same rule as the phone's sign-in line
    if (signInRefused(msg)) {
      this.set()
      return
    }
    if (msg.type !== 'assistant') return
    const { error, parent_tool_use_id: parent } = msg as { error?: unknown; parent_tool_use_id?: unknown }
    const model = (msg.message as { model?: unknown } | undefined)?.model
    // a real answer of Main's own: never an error, a subagent's, or the CLI's own `<synthetic>` notice
    if (this.need && error == null && parent == null && typeof model === 'string' && model !== '<synthetic>') this.end()
  }

  /** Called at each tick of the active host: starts a look when one is due. True: what `status` says has changed since the last call. */
  look(): boolean {
    if (this.need && !this.looking && this.d.now() >= this.nextLook) {
      this.nextLook = this.d.now() + LOOK_S
      this.looking = this.compare()
        .catch(() => this.d.audit('main_signin_look_failed'))
        .finally(() => {
          this.looking = null
        })
    }
    const on = this.need !== null
    const changed = on !== this.said
    this.said = on
    return changed
  }

  /** The look in flight, if any. */
  async settled(): Promise<void> {
    await this.looking
  }

  private async compare(): Promise<void> {
    const seq = this.seq
    const stamp = await this.d.stamp()
    const need = this.need
    if (seq !== this.seq || !need || stamp === null) return
    const restored = this.restored
    this.restored = false
    if (need.stamp === null) {
      need.stamp = stamp // the first one read after the failure is what a sign-in has to change
      return this.save()
    }
    if (stamp === need.stamp) return
    if (restored) return this.end()
    const signedIn = await this.d.signedIn()
    if (seq !== this.seq) return
    if (signedIn === true) this.end()
    else this.nextLook = this.d.now() + ASK_AGAIN_S
  }

  /** A failure outweighs whatever changed before it: the stamp is read afresh. */
  private set(): void {
    if (!this.need) this.d.audit('main_signin_needed')
    this.seq++
    this.need = { stamp: null }
    this.restored = false
    this.nextLook = 0
    this.save()
  }

  private end(): void {
    this.seq++
    this.need = null
    try {
      rmSync(this.file, { force: true })
    } catch {
      this.d.audit('main_signin_save_failed')
    }
    this.d.audit('main_signin_cleared')
  }

  private save(): void {
    try {
      writeFileAtomic(this.file, `${JSON.stringify({ v: 1, stamp: this.need?.stamp ?? null })}\n`, 0o600)
    } catch {
      this.d.audit('main_signin_save_failed')
    }
  }

  private read(): { stamp: string | null } | null {
    const f = readSmallFile(this.file, 512)
    if (f.kind !== 'data') return null
    try {
      const o = JSON.parse(f.text) as { v?: unknown; stamp?: unknown }
      return o.v === 1 && (o.stamp === null || typeof o.stamp === 'string') ? { stamp: o.stamp } : null
    } catch {
      return null
    }
  }
}
