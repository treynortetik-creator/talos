// Settings, Other agents (frames `agent.signin` -> `agent.signin_result`): the one button that fetches the program when this Mac has none that
// fits, then signs in; and Sign out. inbound.ts has checked that the owner's own device signed the frame before this runs, and there is no
// other way in: no tool, no setting, no command. The page's address and the code are in this object while the sign-in waits, and go out only
// in the answer to such a frame.
import { AGENT_UNKNOWN_HERE, type FrameOf, signAgentSignIn } from '@talos-app/protocol'
import type { KeyMaterial } from '../keys.ts'
import type { Logger } from '../log.ts'
import type { AgentSignInBody } from '../v2-seams.ts'
import type { AgentFound } from './agent.ts'
import { openPage, SignInFailed, type SignInPage, type SignInWay } from './way.ts'
import { type SignInDeps, signInWays } from './ways.ts'

const MB = 1_000_000
/** The card asks every two seconds; whether the program is there is looked at less often (it is started for that). */
const LOOK_MS = 30_000

export type AgentSignInDeps = SignInDeps & {
  log: Pick<Logger, 'info' | 'warn'>
  now: () => number
  /** This Mac's own key, read now: it signs a link and a code, and the app shows none without that. */
  key?: () => KeyMaterial | undefined
  /** Tests take the page. */
  openPage?: (url: string) => Promise<boolean>
}

type Job = {
  here: boolean
  phase: 'fetching' | 'starting' | 'browser' | 'code' | 'paste'
  doneMb: number
  page?: SignInPage
  unopened?: boolean
  /** What the person typed, for the program. */
  typed: ReturnType<typeof Promise.withResolvers<string>>
  abort: AbortController
  over: Promise<void>
}

export class AgentSignIn {
  private readonly agents: readonly OneSignIn[]

  constructor(private readonly d: AgentSignInDeps) {
    this.agents = signInWays(d).map((way) => new OneSignIn(way, d))
  }

  async request(
    f: Pick<FrameOf<'agent.signin'>, 'request_id' | 'agent' | 'op' | 'here' | 'code'>,
  ): Promise<AgentSignInBody> {
    const { agent } = f
    const one = this.agents.find((a) => a.way.id === agent)
    if (!one || one.way.offered?.() === false) return { agent, phase: 'failed', message: AGENT_UNKNOWN_HERE }
    if (f.op === 'start') await one.start(f.here === true)
    else if (f.op === 'code') one.type(f.code)
    else if (f.op === 'cancel') await one.cancel()
    else if (f.op === 'signout') await one.signOut()
    const body = { agent, ...(await one.body()) }
    const key = this.d.key?.()
    if (!key || !(body.url || body.code)) return body
    const sig = await signAgentSignIn(key.privateKey, { request_id: f.request_id, ...body })
    return { ...body, pubkey: key.publicKeyB64, sig }
  }

  /** The bridge ends: nothing of a sign-in goes on without it. */
  close(): void {
    for (const a of this.agents) a.close()
  }
}

/** One agent's card. */
class OneSignIn {
  private job: Job | null = null
  private failed: string | null = null
  private looked: { at: number; found: AgentFound | null } | null = null

  constructor(
    readonly way: SignInWay,
    private readonly d: AgentSignInDeps,
  ) {}

  close(): void {
    this.job?.abort.abort()
  }

  private async found(): Promise<AgentFound | null> {
    if (this.looked && this.d.now() - this.looked.at < LOOK_MS) return this.looked.found
    const found = await this.way.find().catch(() => null)
    this.looked = { at: this.d.now(), found }
    return found
  }

  async body(): Promise<Omit<AgentSignInBody, 'agent'>> {
    const { job, way } = this
    const fetch_mb = way.fetch && Math.round(way.fetch.bytes / MB)
    if (job?.phase === 'fetching') return { phase: 'fetching', fetch_mb, done_mb: job.doneMb }
    if (job) return { phase: job.phase, ...(job.phase !== 'browser' || job.unopened ? job.page : {}) }
    const now = way.signedIn()
    const missing = (await this.found()) === null
    if (missing && !way.fetch) return { phase: 'failed', message: way.missing }
    const fetch = missing ? { fetch_mb } : {}
    if (now === 'in') return missing ? { phase: 'missing', ...fetch, ...this.why() } : { phase: 'in' }
    return this.failed ? { phase: 'failed', ...fetch, ...this.why() } : { phase: now ?? 'out', ...fetch }
  }
  private why = () => (this.failed ? { message: this.failed } : {})

  /**
   * Two taps are one sign-in. While it waits for the person, a start on this Mac opens the same page again, and one from the other place
   * (this Mac's browser, or a code) begins anew.
   */
  async start(here: boolean): Promise<void> {
    const now = this.job
    if (now?.phase === 'browser' && here) return this.open(now)
    if ((now?.phase === 'browser' || now?.phase === 'code') && now.here !== here) await this.stop()
    if (this.job) return
    this.failed = null
    const job: Job = {
      here,
      phase: 'starting',
      doneMb: 0,
      typed: Promise.withResolvers(),
      abort: new AbortController(),
      over: Promise.resolve(),
    }
    this.job = job
    job.over = this.run(job, here)
      .then(() => this.d.log.info('agent sign-in: done', { agent: this.way.id }))
      .catch((e: unknown) => {
        if (job.abort.signal.aborted) return
        const said = e instanceof SignInFailed
        this.failed = said ? e.message : 'That did not work. Try again.'
        this.d.log.warn('agent sign-in: failed', { agent: this.way.id, why: said ? e.message : (e as Error).name }) // never an address or a code
      })
      .finally(() => {
        this.looked = null
        if (this.job === job) this.job = null
      })
  }

  private async run(job: Job, here: boolean): Promise<void> {
    const { signal } = job.abort
    this.looked = null
    if (!(await this.found())) {
      if (!this.way.fetch) throw new SignInFailed(this.way.missing)
      job.phase = 'fetching'
      await this.way.fetch.get({
        signal,
        onBytes: (done) => {
          job.doneMb = Math.floor(done / MB)
        },
      })
      job.phase = 'starting'
      this.looked = null
    }
    if (this.way.signedIn() === 'in') return // only the program was gone
    const found = await this.way.find()
    signal.throwIfAborted()
    await this.way.signIn(found, {
      here,
      signal,
      typed: () => job.typed.promise,
      shown: (page) => {
        job.page = page
        const back = this.way.code === 'brought back'
        job.phase = back ? 'paste' : here || this.way.code === 'none' ? 'browser' : 'code'
        if (!here) job.unopened = true // the person opens it where they are
        if (here) this.open(job)
      },
    })
    this.way.forgetModels()
  }

  /** Opens the page in this Mac's browser. When that fails, the app gets the link to open it itself. */
  private open(job: Job): void {
    const opened = (ok: boolean) => {
      job.unopened = !ok
    }
    if (job.page) (this.d.openPage ?? openPage)(job.page.url).then(opened, () => opened(false))
  }

  /** The code the person brought back from the page. */
  type(code: string | undefined): void {
    const job = this.job
    if (job?.phase !== 'paste' || !code) return
    job.phase = 'starting'
    job.typed.resolve(code)
  }

  private async stop(): Promise<void> {
    const job = this.job
    this.failed = null
    job?.abort.abort()
    await job?.over
  }

  /** With nobody signed in, the program Talos fetched goes too: it is large, and the next sign-in gets it again. */
  private async tidy(): Promise<void> {
    const nobody = () => !this.job && this.way.signedIn() === 'out'
    if (!nobody()) return
    await this.way.fetch
      ?.remove(nobody)
      .catch((e: Error) => this.d.log.warn('agent sign-in: the program stayed', { agent: this.way.id, why: e.name }))
    this.looked = null
  }

  async cancel(): Promise<void> {
    await this.stop()
    await this.tidy()
  }

  async signOut(): Promise<void> {
    await this.stop()
    await this.way.signOut(await this.found())
    this.way.forgetModels()
    this.d.log.info('agent sign-in: signed out', { agent: this.way.id })
    await this.tidy()
  }
}
