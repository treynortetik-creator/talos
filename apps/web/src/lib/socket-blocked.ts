// Finds out, while the link is down, whether this network blocks only the live connection: the relay answers over HTTPS, but
// dials made in that same time keep failing (a refused upgrade, a sign-in page) or hang. The answer is `liveBlocked` in the
// connection details ('maybe' while a dial only hangs: a slow link does too); the screens word it (liveBlocked.ts) and hold it back like any other drop (linkShown.ts).
//
// HTTPS alone proves nothing: a relay that has just come back answers it before the next dial has had its turn. So only dials
// begun after a good HTTPS answer count, and another good answer must follow them.
import { TalosClientError } from './client.ts'
import { MAC_NEWS_WAIT_MS } from './linkShown.ts'
import { serverHintAt } from './serverOutage.ts'
import type { SocketCtx } from './socket-ctx.ts'

/** The first question, this long into an outage: a blip heals on the quick redial and asks nothing. */
const FIRST_CHECK_MS = 1_000
/**
 * Between questions while the answer is still open, so it is known by about the time a drop is shown (10 s). Never less, whatever
 * the page or the link does: each question may bring one dial forward, and the relay allows 30 dials a minute.
 */
const CHECK_EVERY_MS = 4_000
/** Between questions once it is known, or when the relay has not answered for EAGER_FOR_MS. */
const SLOW_CHECK_EVERY_MS = 10_000
const EAGER_FOR_MS = 30_000
/** An HTTPS answer slower than this counts as none. */
const ANSWER_MS = 5_000
/** This many dials must fail while HTTPS works: a single one can fall into a relay's restart. */
const FAILED_DIALS = 2
/** Dials that get nowhere for this long while HTTPS works: the link may be blocked, or the link is only slow. */
const HUNG_MS = 8_000
/** Given up on after this long while HTTPS works, one is proof: a slow link (16 s, HANDSHAKE_GIVE_UP_MS) had its time. */
const HUNG_FOR_CERTAIN_MS = 16_000
/** How many waiting dials may be brought forward: the wait between dials can be longer than the owner should wait for the words. */
const DIALS_AHEAD = 3
/** A check this late means the page slept, and so does an absence this long: the network may be another one by now. */
const LATE_MS = 10_000
const AWAY_MS = 30_000
/**
 * A question that a short look away fell into is a miss only if the page was in front for this much of its time: a page in the
 * background may have no network, and its request may have been killed.
 */
const SEEN_MS = 2_000
/** The wait for the next question is made of steps this long, so a sleep is noticed this soon after waking, not at the next question. */
const STEP_MS = 1_000

export type BlockedWatch = {
  /** A dial ended before `ready`, with this close code (the browser's, or 4001 for one the client gave up on). */
  dialFailed(code: number): void
  /** The page is in front again after being hidden for `awayFor` ms. */
  back(awayFor: number): void
  /** The client closed: no more questions, nothing remembered. */
  stop(): void
}

/** 1006: no word from the relay. 4001: the client's own limit. Any other code was sent by the relay, over the live connection. */
const saysNothing = (code: number) => code === 1006 || code === 4001

export function createBlockedWatch(c: SocketCtx): BlockedWatch {
  let timer: ReturnType<typeof setTimeout> | null = null
  /** One outage on one network: an answer that arrives after it ended is not about the next one. */
  let run = 0
  /** Short looks away, and the time spent on them. */
  let looks = 0
  let awayMs = 0
  let questions = 0
  /** The newest question with a good answer: silence on an older one says nothing any more. */
  let answered = 0
  let watching = false
  let since = 0
  /** From when the search counts for the screens (`blockedSearchFrom`): the latest moment at which the proof had to start from nothing. */
  let searchFrom = 0
  /** Since when HTTPS has worked without a miss, and the dials begun after that which failed. */
  let httpsSince: number | null = null
  let failed = 0
  let dialsAhead = 0
  /** The last question got no answer. A good answer clears it, and `liveBlocked` is only set after one: a new outage needs no reset. */
  let missed = false
  let checkedAt = Number.NEGATIVE_INFINITY
  /** When the first of the dials that hung in a row was begun: one given up on and dialled anew is still the same hang. */
  let hangingSince: number | null = null

  const answer = () => c.meta.getState().liveBlocked ?? false
  function setBlocked(liveBlocked: false | 'maybe' | 'yes') {
    if (answer() !== liveBlocked) c.setMeta({ liveBlocked })
  }
  function forget() {
    httpsSince = null
    failed = 0
  }
  function searchAnew() {
    searchFrom = c.now()
    c.setMeta({ blockedSearchFrom: searchFrom })
  }
  function setHint(at?: number) {
    if (at !== c.meta.getState().serverHintAt) c.setMeta({ serverHintAt: at })
  }
  function end() {
    setHint()
    run++
    watching = false
    if (timer) clearTimeout(timer)
    timer = null
    hangingSince = null
    forget()
  }
  function begin(networkBack: boolean) {
    end()
    setBlocked(false)
    watching = true
    since = c.now()
    searchAnew()
    // Not for every drop: a link that says `ready` and drops again is redialled on the backoff (socket-stable.ts), and only one
    // that lasted (attempt 0) has earned early dials again.
    if (c.attempt === 0 || networkBack) dialsAhead = 0
    schedule(Math.max(FIRST_CHECK_MS, untilNextCheck()))
  }
  /** Maybe another network by now: what was found out counts for nothing, and finding out again may cost early dials again. */
  function startOver() {
    setHint()
    run++
    forget()
    setBlocked(false)
    since = c.now()
    searchAnew()
    dialsAhead = 0
  }
  const untilNextCheck = () => Math.min(CHECK_EVERY_MS, Math.max(0, checkedAt + CHECK_EVERY_MS - c.now()))
  function schedule(ms: number) {
    if (timer) clearTimeout(timer)
    const step = Math.min(ms, STEP_MS)
    const due = c.now() + step
    timer = setTimeout(() => {
      timer = null
      if (c.now() - due > LATE_MS) startOver()
      else if (step < ms) return schedule(ms - step)
      if (!c.isVisible()) {
        forget() // a hidden page may have no network at all: its dials say nothing
        return schedule(CHECK_EVERY_MS)
      }
      void check()
    }, step)
  }

  /**
   * `ok` only for a real answer of the relay: a sign-in page answers any address, with a page. `silent`: no answer at all, in time
   * or because the request failed.
   */
  async function ask(path: string): Promise<{ ok: boolean; limited: boolean; silent: boolean; error?: unknown }> {
    const abort = new AbortController()
    let late: ReturnType<typeof setTimeout> | undefined
    try {
      const body = await Promise.race([
        c.http
          .request('GET', path, undefined, { cache: 'no-store', signal: abort.signal })
          .then((r) => r.json() as Promise<{ device_pinned?: unknown } | null>),
        new Promise<null>((resolve) => {
          late = setTimeout(() => resolve(null), ANSWER_MS)
        }),
      ])
      return { ok: typeof body?.device_pinned === 'boolean', limited: false, silent: body === null }
    } catch (e) {
      const refused = e instanceof TalosClientError
      return { ok: false, limited: refused && e.code === 'rate_limited', silent: !refused, error: e }
    } finally {
      clearTimeout(late)
      abort.abort()
    }
  }

  function miss() {
    forget()
    // Weak Wi-Fi drops a question now and then: a known answer outlives one, and only one.
    if (missed) {
      // no HTTPS twice in a row: the search begins when HTTPS is back, maybe on another network, with no word from the browser
      searchAnew()
      setBlocked(false)
    }
    missed = true
  }

  /**
   * Whether HTTPS works, or null when the page looked away or the outage ended meanwhile: the caller stops then. After a short look
   * away the answer still tells whether the network is there at all, or looks that come often enough would keep the words up for good.
   */
  async function httpsWorks(): Promise<boolean | null> {
    const [mine, look, away, asked, question] = [run, looks, awayMs, c.now(), ++questions]
    // /api/me, not /healthz: an ended session is refused at the dial too, and that is not the network
    const { ok, silent, error } = await ask('/api/me')
    if (run !== mine) return null
    const dropped = looks !== look
    if (!dropped && question > answered)
      setHint(silent ? serverHintAt(error, c.isOnline(), c.now(), c.meta.getState().serverHintAt) : undefined)
    if (ok) {
      answered = Math.max(answered, question)
      missed = false
    } else if (!dropped || (question > answered && c.now() - asked - (awayMs - away) >= SEEN_MS)) miss()
    return dropped ? null : ok
  }

  /** HTTPS works and the next dial is still waiting its turn: dial now. It either connects or is the proof that is missing. */
  function dialAhead() {
    if (httpsSince === null || c.ws || !c.retryTimer || dialsAhead >= DIALS_AHEAD) return
    dialsAhead++
    clearTimeout(c.retryTimer)
    c.retryTimer = null
    c.connect()
  }

  /** How long a dial begun at `from` has been getting nowhere while HTTPS worked. */
  const nowhereFor = (from: number) => (httpsSince === null ? 0 : c.now() - Math.max(from, httpsSince))
  const hanging = () =>
    (hangingSince !== null || (c.ws !== null && !c.ready)) && nowhereFor(hangingSince ?? c.dialAt) >= HUNG_MS

  async function check() {
    checkedAt = c.now()
    const known = answer() !== false
    let ok = await httpsWorks()
    if (ok === null) return
    if (ok && httpsSince === null) httpsSince = c.now()
    else if (ok && answer() !== 'yes' && failed >= FAILED_DIALS) {
      const [mine, look] = [run, looks]
      // The relay's limit on dials refuses them with a 429, which the browser does not tell a socket. A plain request to the
      // same address meets the same limit, and can read it.
      const { limited, silent } = await ask('/ws')
      if (run !== mine || looks !== look) return
      // Silence: the network swallows this address too, or has gone away since the answer above. HTTPS tells which.
      if (silent) ok = await httpsWorks()
      if (ok === null) return
      if (limited) {
        forget()
        setBlocked(false)
      } else if (ok && failed >= FAILED_DIALS) setBlocked('yes') // not if the relay closed a dial meanwhile
    } else if (ok && answer() === false && hanging()) setBlocked('maybe')
    if (!ok && answer() !== false) return schedule(CHECK_EVERY_MS) // one miss: the next question decides, so it comes soon
    const mine = run
    if (ok && answer() !== false) c.goOverHttps(!known)
    if (answer() !== 'yes') dialAhead()
    if (run !== mine) return // that dial found the device offline
    const eager = answer() !== 'yes' && (httpsSince !== null || c.now() - since < EAGER_FOR_MS)
    schedule(eager ? CHECK_EVERY_MS : SLOW_CHECK_EVERY_MS)
  }

  c.store.subscribe((s, was) => {
    const { connection } = s
    if (connection === 'online' || connection === 'offline') {
      if (watching) end()
      // Online keeps the last answer: the screen holds a shown drop until the link has stayed up, and must not change its words
      // meanwhile. The next drop starts from no answer.
      if (connection === 'offline') setBlocked(false)
      else c.setMeta({ blockedSearchFrom: undefined })
    } else if (!watching && !c.closed && c.key) begin(was.connection === 'offline')
  })

  return {
    dialFailed(code) {
      if (!watching) return
      hangingSince = code === 4001 ? (hangingSince ?? c.dialAt) : null
      if (!saysNothing(code)) {
        setHint()
        forget()
        setBlocked(false)
      } else if (code === 4001 && nowhereFor(c.dialAt) >= HUNG_FOR_CERTAIN_MS) failed = FAILED_DIALS
      else if (httpsSince !== null && c.dialAt >= httpsSince) failed++
    },
    back(awayFor) {
      if (!watching || awayFor <= 0) return
      if (awayFor >= AWAY_MS) startOver()
      else {
        looks++ // an answer still on its way may be about the time before: httpsWorks takes from it only that there was one
        awayMs += awayFor
        forget() // the words stay: after a short look away it is the same network, and the next answer checks it
        dialsAhead = 0 // the proof those dials gave is gone too
        // a search that was not over when the page was hidden has its whole time again; one that was over stays over (no flashing)
        if (c.now() - awayFor - searchFrom < MAC_NEWS_WAIT_MS) searchAnew()
      }
      schedule(untilNextCheck())
    },
    stop() {
      end()
      setBlocked(false)
    },
  }
}
