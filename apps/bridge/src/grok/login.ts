// Signing in to Grok, through xAI's own program, which owns the sign-in: Talos never holds a token. `grok login` prints a link and waits; the
// person signs in on that page, on this Mac or on any other device, and the program hears of it by itself. There is no code. The link
// goes to `shown` and nowhere else: no log, no error text, no argument list.
import { spawn } from 'node:child_process'
import type { AgentFound } from '../other-agents/agent.ts'
import { SignInFailed, type SignInWay } from '../other-agents/way.ts'
import { xaiSignIn } from './account.ts'
import { noThread } from './driver.ts'

const FAILED = 'The sign-in did not finish. Try again.'
const WAIT_MS = 15 * 60_000

/** Only the sign-in page xAI's program names is ever shown or opened, and only for this program's own sign-in. */
export function pageOf(text: string): string | null {
  const said = /https:\/\/\S{1,2000}(?=\s)/.exec(text)?.[0]
  if (!said) return null
  const page = URL.canParse(said) ? new URL(said) : null
  const to = page?.searchParams.get('redirect_uri') ?? ''
  const next = to.startsWith('/loginDeepControl?') ? new URLSearchParams(to.slice(to.indexOf('?'))) : null
  const right =
    page?.origin === 'https://cursor.com' &&
    page.pathname === '/api/auth/login' &&
    next?.get('mode') === 'login' &&
    next.get('surface') === 'grok-build'
  if (!page || !right || /["\\\s]/.test(page.href)) throw new SignInFailed(FAILED)
  return page.href
}

export async function signIn(found: AgentFound, o: Parameters<SignInWay['signIn']>[1]): Promise<void> {
  const { signal } = o
  const { command, args, cwd, env } = await noThread(found, ['login'])
  signal.throwIfAborted()
  const from = Date.now()
  const proc = spawn(command, args, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'], timeout: WAIT_MS })
  const stop = () => proc.kill('SIGTERM')
  signal.addEventListener('abort', stop)
  const ended = new Promise<number | null>((resolve) => {
    proc.on('error', () => resolve(null))
    proc.on('close', resolve)
  })
  try {
    const url = await new Promise<string>((resolve, reject) => {
      let text = ''
      proc.stderr.on('data', (d) => {
        if (text.length > 20_000) return
        text += d
        try {
          const page = pageOf(text)
          if (page) resolve(page)
        } catch (e) {
          reject(e)
        }
      })
      void ended.then(() => reject(new SignInFailed(FAILED)))
    })
    signal.throwIfAborted()
    o.shown({ url })
    const code = await ended
    if (Date.now() - from >= WAIT_MS) throw new SignInFailed('The sign-in took too long, so it was ended. Try again.')
    if (code !== 0 || xaiSignIn(found.dir ?? '').read() === 'out') throw new SignInFailed(FAILED)
  } catch (e) {
    signal.throwIfAborted()
    throw e instanceof SignInFailed ? e : new SignInFailed(FAILED)
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
  }
  xaiSignIn(found.dir ?? '').forgetEnded()
}
