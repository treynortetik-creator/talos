// Ported from t3code apps/server/src/provider/CodexCliAuth.ts, commit e783df70 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// Signing in to ChatGPT and out again, through a short-lived Codex program that owns the sign-in: Talos never holds a token. The page's
// address and the code go to `shown` and nowhere else: no log, no error text, no argument list (another program on this Mac can read those).
// Kept from T3: the end is heard before the start is asked for, an end of another sign-in is passed over, a sign-in that is left is
// cancelled, and the account is read once more before it counts. Left out: API keys.
import { dirname } from 'node:path'
import type { AgentFound } from '../other-agents/agent.ts'
import { signOutOf } from '../other-agents/programs.ts'
import { SignInFailed, type SignInPage } from '../other-agents/way.ts'
import { codexSignIn } from './account.ts'
import { keptOut } from './fence.ts'
import { withCodex } from './talk.ts'

/** Codex's words when OpenAI gives this account no code. */
const NO_CODES = /device code login is not enabled|device code request failed with status 40[34]/i
const FAILED = 'The sign-in did not finish. Try again.'
/** A code is good for 15 minutes. */
const WAIT_MS = 15 * 60_000
const CANCEL_MS = 5_000
const LOGOUT_MS = 10_000

type Json = Record<string, unknown>
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {})
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.())

const failed = (why: unknown): SignInFailed =>
  new SignInFailed(
    typeof why === 'string' && NO_CODES.test(why)
      ? 'ChatGPT gives your account no code. Sign in on your Mac instead, or allow codes in ChatGPT under Settings, Security.'
      : FAILED,
  )

/** Only OpenAI's own sign-in page is ever shown or opened. */
function pageOf(url: unknown): string {
  const page = typeof url === 'string' && URL.canParse(url) ? new URL(url) : null
  if (page?.origin !== 'https://auth.openai.com' || /["\\\s]/.test(page.href)) throw new SignInFailed(FAILED)
  return page.href
}

/**
 * Signs in. `here`: with the page in this Mac's own browser, which hands the sign-in straight to Codex; else with a code the person types on
 * the page, wherever they are. Rejects with SignInFailed, or with the abort.
 */
export async function signIn(
  found: AgentFound,
  o: { here: boolean; signal: AbortSignal; shown: (page: SignInPage) => void },
): Promise<void> {
  const { signal } = o
  const ends: Json[] = []
  let wake: () => void = () => {}
  let gone = false
  const stop = () => wake()
  signal.addEventListener('abort', stop)
  const until = Date.now() + WAIT_MS
  try {
    await withCodex(
      found,
      {
        timeoutMs: WAIT_MS + CANCEL_MS,
        onNotification: (method, params) => {
          if (method === 'account/login/completed') ends.push(obj(params))
          wake()
        },
        onEnd: () => {
          gone = true
          wake()
        },
      },
      async (wire) => {
        const type = o.here ? 'chatgpt' : 'chatgptDeviceCode'
        const started = obj(
          await wire.request('account/login/start', { type }).catch((e: Error) => {
            throw failed(e.message)
          }),
        )
        const { loginId } = started
        let over: Json | undefined
        try {
          if (started.type !== type || typeof loginId !== 'string') throw new SignInFailed(FAILED)
          const url = pageOf(o.here ? started.authUrl : started.verificationUrl)
          const code = typeof started.userCode === 'string' ? started.userCode.trim() : ''
          if (!o.here && !/^[A-Z0-9-]{4,20}$/i.test(code)) throw new SignInFailed(FAILED)
          signal.throwIfAborted()
          o.shown(o.here ? { url } : { url, code })
          for (;;) {
            over = ends.find((e) => e.loginId === loginId)
            if (over) break
            signal.throwIfAborted()
            if (gone) throw new SignInFailed(FAILED)
            const left = until - Date.now()
            if (left <= 0) throw new SignInFailed('The sign-in took too long, so it was ended. Try again.')
            const heard = new Promise<void>((r) => {
              wake = r
            })
            await Promise.race([pause(left), heard])
          }
        } finally {
          if (!over)
            await Promise.race([
              wire.request('account/login/cancel', { loginId }).catch(() => undefined),
              pause(CANCEL_MS),
            ])
        }
        if (over.success !== true) throw failed(over.error)
        const account = obj(await wire.request('account/read', { refreshToken: false })).account
        if (obj(account).type !== 'chatgpt') throw new SignInFailed(FAILED)
      },
    )
  } catch (e) {
    signal.throwIfAborted()
    throw e instanceof SignInFailed ? e : new SignInFailed(FAILED)
  } finally {
    signal.removeEventListener('abort', stop)
  }
  codexSignIn(found.env.CODEX_HOME ?? '').forgetEnded()
}

/** Ends the running programs, tells OpenAI the sign-in is over, when that works, and removes it from this Mac either way. `found` null: no program to tell it with. */
export async function signOut(found: AgentFound | null, dir: string): Promise<void> {
  const tell = async () => {
    if (found)
      await withCodex(found, { timeoutMs: LOGOUT_MS }, (wire) => wire.request('account/logout')).catch(() => undefined)
  }
  await signOutOf('codex', keptOut(dirname(dirname(dir))), () => codexSignIn(dir).remove(), tell)
}
