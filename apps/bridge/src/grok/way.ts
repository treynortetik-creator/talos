// Grok's card in Settings (other-agents/signin.ts): there only with the owner's switch (account.ts). xAI's program is fetched, and does the
// sign-in itself, in xAI's folder for Talos.
import { runArgv } from '../exec.ts'
import type { AgentFound } from '../other-agents/agent.ts'
import { signOutOf } from '../other-agents/programs.ts'
import type { SignInWay } from '../other-agents/way.ts'
import type { SignInDeps } from '../other-agents/ways.ts'
import { grokHome, signedIn, switchedOn, xaiSignIn } from './account.ts'
import { check, forgetModels, GROK_LINES, grok, noThread } from './driver.ts'
import { signIn } from './login.ts'
import { fetchProgram, findProgram, RELEASE, removeProgram } from './program.ts'

const LOGOUT_MS = 10_000

export function grokWay(d: SignInDeps): SignInWay {
  const release = d.grokRelease ?? RELEASE
  /** Tells xAI, when that works. */
  const tell = async (found: AgentFound | null) => {
    if (!found) return
    const { command, args, cwd, env } = await noThread(found, ['logout'])
    await runArgv(['/bin/sh', '-c', 'cd "$0" && exec "$@"', cwd, command, ...args], LOGOUT_MS, env)
  }
  return {
    ...{ id: grok.id, name: grok.name, code: 'none', missing: GROK_LINES.missing, forgetModels, signIn },
    offered: () => switchedOn(d.home),
    fetch: release && {
      bytes: release.bytes,
      get: (o) => fetchProgram(d.home, { release, ...o }),
      remove: (still) => removeProgram(d.home, still),
    },
    signedIn: () => signedIn(d.home),
    find: () => check(d.env(), d.home, release),
    signOut: async (found) => {
      const program = findProgram(d.home, release)
      const remove = () => xaiSignIn(grokHome(d.home)).remove()
      // by its whole path: the person's own `grok` goes on
      if (!program) return remove()
      await signOutOf(
        program.slice(1),
        () => true,
        remove,
        () => tell(found).catch(() => undefined),
      )
    },
  }
}
