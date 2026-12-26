// Signing in to Google for Gemini, through the unmodified program that owns the sign-in: Talos never holds a token. `agy acp --login` prints
// Google's link and waits for the code Google's page shows at the end; the person brings it back to the card. The code is good only together
// with a secret this one program keeps, and goes to its stdin alone: no log, no error text, no argument list.
// The checks of the link and the code follow t3code apps/server/src/provider/antigravityAuthSupport.ts, commit e783df70 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
import { spawn } from 'node:child_process'
import type { AgentFound } from '../other-agents/agent.ts'
import { SignInFailed, type SignInWay } from '../other-agents/way.ts'
import { googleSignIn } from './account.ts'
import { noThread } from './driver.ts'

const FAILED = 'The sign-in did not finish. Try again.'
const CODE_NO = 'Google did not take that code. Try again, and copy the whole code.'
const WAIT_MS = 15 * 60_000
const BACK = 'https://antigravity.google/oauth-callback'

/** Only Google's own sign-in page is ever shown or opened, and only one that ends on the page with the code. */
function pageOf(text: string): { url: string; state: string } | null {
  const said = /https:\/\/accounts\.google\.com\/\S{1,4000}(?=\s)/.exec(text)?.[0]
  if (!said || !URL.canParse(said)) return null
  const page = new URL(said)
  const state = page.searchParams.get('state')
  const right =
    page.origin === 'https://accounts.google.com' &&
    page.pathname === '/o/oauth2/auth' &&
    page.searchParams.get('redirect_uri') === BACK &&
    page.searchParams.get('response_type') === 'code'
  if (!right || !state || /["\\\s]/.test(page.href)) throw new SignInFailed(FAILED)
  return { url: page.href, state }
}

/** The code, or the address of the page it stands on, which has to be this sign-in's. */
function codeOf(typed: string, state: string): string {
  const text = typed.trim()
  if (/^[\w./~-]{1,2000}$/.test(text)) return text
  const at = URL.canParse(text) ? new URL(text) : null
  const own = at && `${at.origin}${at.pathname}` === BACK && at.searchParams.get('state') === state
  const code = own ? at.searchParams.get('code') : null
  if (!code || /\s/.test(code)) throw new SignInFailed(CODE_NO)
  return code
}

export async function signIn(found: AgentFound, o: Parameters<SignInWay['signIn']>[1]): Promise<void> {
  const { signal } = o
  const { command, args, cwd, env } = await noThread(found)
  signal.throwIfAborted()
  const proc = spawn(command, [...args, '--login'], {
    // told that it runs over SSH, it prints the link and opens nothing itself
    ...{ cwd, env: { ...env, SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0' } },
    ...{ stdio: ['pipe', 'pipe', 'ignore'], timeout: WAIT_MS },
  })
  const stop = () => proc.kill('SIGTERM')
  signal.addEventListener('abort', stop)
  proc.stdin.on('error', () => undefined)
  const ended = new Promise<number | null>((resolve) => {
    proc.on('error', () => resolve(null))
    proc.on('close', resolve)
  })
  try {
    const page = await new Promise<{ url: string; state: string }>((resolve, reject) => {
      let text = ''
      proc.stdout.on('data', (d) => {
        if (text.length > 20_000) return
        text += d
        try {
          const p = pageOf(text)
          if (p) resolve(p)
        } catch (e) {
          reject(e)
        }
      })
      void ended.then(() => reject(new SignInFailed(FAILED)))
    })
    signal.throwIfAborted()
    o.shown({ url: page.url })
    const typed = await Promise.race([o.typed(), ended.then(() => null)])
    if (typed === null) throw new SignInFailed('The sign-in took too long, so it was ended. Try again.')
    proc.stdin.end(`${codeOf(typed, page.state)}\n`)
    if ((await ended) !== 0 || googleSignIn(found.dir ?? '').read() === 'out') throw new SignInFailed(CODE_NO)
  } catch (e) {
    signal.throwIfAborted()
    throw e instanceof SignInFailed ? e : new SignInFailed(FAILED)
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
  }
  googleSignIn(found.dir ?? '').forgetEnded()
}
