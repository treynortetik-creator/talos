// The supervisor's side of the sign-in card (docs/OPTION-C.md "Signing in from the phone"; protocol signin-card.ts). While a login
// of signin.ts waits for a code, its link goes into signin.json and the bridge makes a card. The owner's signed Send comes back in
// signin-answer.json; it is checked here, against devices.json and this process's own record of the link, and only then does the
// code go into the login. The code is never written to signin.json, never logged and never put in an audit field.
//
// Also here: whether a phone can take a code at all (the bridge's signin-app.json). Without it no login is started.
import { randomBytes } from 'node:crypto'
import { existsSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  type JwkP256T,
  parseDialogFile,
  SIGNIN_ANSWER_MAX_BYTES,
  SIGNIN_APP_FRESH_MS,
  SIGNIN_FILE_MAX_BYTES,
  SIGNIN_FILES,
  SignInAnswerFile,
  SignInAppFile,
  type SignInFileT,
  type SignInOutcomeT,
  type SignInPromptT,
  sha256Hex,
  ThreadId,
  verifySignInAnswer,
} from '@talos-app/protocol'
import { writeFileAtomic } from '../fsutil.ts'
import { readSmallFile } from '../small-file.ts'
import type { SignInDriver } from './signin.ts'

/** An unchanged signin.json is rewritten this often while a login waits (SIGNIN_STATE_FRESH_MS is three of these). */
const BEAT_MS = 5_000

/** Does the bridge say, right now, that the app it talks through can draw the code box? */
export function appTakesSignInCode(home: string, nowMs: number = Date.now()): boolean {
  const a = readApp(home)
  return a !== null && Math.abs(nowMs - Date.parse(a.at)) <= SIGNIN_APP_FRESH_MS
}

/** When the bridge last heard from the owner, as signin-app.json says (ms), or null. */
export function ownerActiveAt(home: string): number | null {
  const at = readApp(home)?.owner_at
  return at === undefined ? null : Date.parse(at)
}

function readApp(home: string) {
  const f = readSmallFile(join(home, SIGNIN_FILES.app), SIGNIN_FILE_MAX_BYTES)
  return f.kind === 'data' ? parseDialogFile(SignInAppFile, f.text) : null
}

/** What the thread line may say about the sign-in card: it is in the app, it may still come, or no phone can take a code. */
export type SignInCardState = 'posted' | 'coming' | 'none'

export type SignInDeskDeps = {
  home: string
  signIn: Pick<SignInDriver, 'state' | 'waiting' | 'submitCode'>
  /** The key of a device paired and not revoked in devices.json. */
  pinnedKey(deviceId: string): JwkP256T | undefined
  audit(event: string, fields?: Record<string, string>): void
  now?: () => number
}

type Current = { key: string; run: number; attempt: number; prompt: SignInPromptT; answered: boolean }

export class SignInDesk {
  private cur: Current | null = null
  private last: SignInFileT['last']
  private wrote = ''
  private wroteAt = 0
  private busy = false

  constructor(private readonly d: SignInDeskDeps) {
    // an answer for a login no supervisor is running any more is nobody's, taken or not
    rmSync(this.path(SIGNIN_FILES.answer), { force: true })
    rmSync(this.path(`${SIGNIN_FILES.answer}.taken`), { recursive: true, force: true })
    // the state file is this process's own: one left behind is replaced by "nothing waits", so its card closes at once
    if (existsSync(this.path(SIGNIN_FILES.state)))
      writeFileAtomic(
        this.path(SIGNIN_FILES.state),
        JSON.stringify({ v: 1, at: new Date(this.now()).toISOString() }),
        0o600,
      )
  }

  private path(name: string): string {
    return join(this.d.home, name)
  }

  private now(): number {
    return (this.d.now ?? Date.now)()
  }

  /** One look, after the driver's own. Never throws. */
  async tick(): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      this.follow()
      this.publish()
      await this.takeAnswer()
    } catch (e) {
      this.d.audit('signin_desk_failed', { error: String((e as Error)?.message ?? e) })
    } finally {
      this.busy = false
    }
  }

  /** `posted` only when the bridge says the card for the link waiting now has gone out. */
  cardState(): SignInCardState {
    const app = readApp(this.d.home)
    if (!app || Math.abs(this.now() - Date.parse(app.at)) > SIGNIN_APP_FRESH_MS) return 'none'
    return this.cur && app.posted === this.cur.prompt.id ? 'posted' : 'coming'
  }

  /** The supervisor is going: whatever waited is over. */
  close(): void {
    if (this.cur) this.over('ended')
    try {
      this.publish()
    } catch {}
  }

  private over(outcome: SignInOutcomeT): void {
    if (!this.cur) return
    this.last = { id: this.cur.prompt.id, outcome }
    this.cur = null
  }

  /** Keeps the published prompt in step with the login. */
  private follow(): void {
    const s = this.d.signIn.state()
    if (s.phase === 'signed_in') {
      this.over('signed_in')
      return
    }
    if (s.phase !== 'waiting') {
      this.over('ended')
      return
    }
    const w = this.d.signIn.waiting()
    const cur = this.cur
    // another login took its place: refused if it says so after a typed code (a hung one is only over)
    if (cur && w && (w.run !== cur.run || s.attempt !== cur.attempt))
      this.over(w.run === cur.run && cur.answered && s.error === 'wrong_code' ? 'wrong_code' : 'ended')
    if (!w || s.url === null || !s.wantsCode) return
    const key = `${w.run}:${s.attempt}:${s.url}`
    if (this.cur?.key === key) return
    this.over('ended')
    const thread = ThreadId.safeParse(w.thread)
    this.cur = {
      key,
      run: w.run,
      attempt: s.attempt,
      answered: false,
      prompt: {
        id: randomBytes(16).toString('base64url'),
        url: s.url,
        thread: thread.success ? thread.data : null,
        retry: s.error === 'wrong_code',
        expires_at: new Date(w.endsAtMs).toISOString(),
      },
    }
    this.d.audit('signin_prompt_offered', { thread: this.cur.prompt.thread ?? '' })
  }

  private publish(): void {
    if (!this.cur && !this.last) return
    const body: Omit<SignInFileT, 'at'> = {
      v: 1,
      ...(this.cur ? { prompt: this.cur.prompt } : {}),
      ...(this.last ? { last: this.last } : {}),
    }
    const text = JSON.stringify(body)
    const now = this.now()
    if (text === this.wrote && (!this.cur || now - this.wroteAt < BEAT_MS)) return
    writeFileAtomic(this.path(SIGNIN_FILES.state), JSON.stringify({ ...body, at: new Date(now).toISOString() }), 0o600)
    this.wrote = text
    this.wroteAt = now
  }

  /** The answer file renamed aside, read once and removed (it holds the code). */
  private async takeAnswer(): Promise<void> {
    const path = this.path(SIGNIN_FILES.answer)
    const taken = `${path}.taken`
    try {
      renameSync(path, taken)
    } catch {
      return
    }
    const f = readSmallFile(taken, SIGNIN_ANSWER_MAX_BYTES)
    rmSync(taken, { recursive: true, force: true })
    const a = f.kind === 'data' ? parseDialogFile(SignInAnswerFile, f.text) : null
    const cur = this.cur
    // for a link that is not waiting any more, or a second answer for one that took a code: nothing is typed
    if (!a || !cur || a.signin_id !== cur.prompt.id || cur.answered) {
      this.d.audit('signin_answer_ignored', {})
      return
    }
    const v = await verifySignInAnswer(a, {
      pinnedKey: (id) => this.d.pinnedKey(id),
      nowMs: this.now(),
      prompt: cur.prompt,
    })
    if (!v.ok) {
      this.d.audit('signin_answer_refused', { why: v.why })
      this.last = { id: cur.prompt.id, outcome: 'unverified', answer: sha256Hex(a.proof.signed) }
      return this.publish()
    }
    // looked at again after the check's await: the login may have moved on
    if (this.cur !== cur || cur.answered) return
    const r = await this.d.signIn.submitCode(v.code)
    this.d.audit('signin_code_submitted', r.ok ? { ok: 'true' } : { ok: 'false', why: r.reason })
    // only a code that went in uses the link up: one that did not leaves it for the bridge's replacement card
    if (r.ok) cur.answered = true
    else {
      this.last = { id: cur.prompt.id, outcome: 'not_taken', answer: sha256Hex(a.proof.signed) }
      this.publish()
    }
  }
}
