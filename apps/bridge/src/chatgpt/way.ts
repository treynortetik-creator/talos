// ChatGPT's card in Settings (other-agents/signin.ts): Codex is fetched when this Mac has none that fits, and does the sign-in itself.
import type { SignInWay } from '../other-agents/way.ts'
import type { SignInDeps } from '../other-agents/ways.ts'
import { codexHome, settleCodexHome, signedIn } from './account.ts'
import { chatgpt, check, forgetModels } from './driver.ts'
import { signIn, signOut } from './login.ts'
import { fetchProgram, RELEASE, removeProgram } from './program.ts'

export function chatgptWay(d: SignInDeps): SignInWay {
  const release = d.release ?? RELEASE
  settleCodexHome(d.home)
  return {
    ...{ id: chatgpt.id, name: chatgpt.name, code: 'typed on the page', forgetModels },
    missing: 'ChatGPT does not run on this computer yet.',
    fetch: release && {
      bytes: release.bytes,
      get: (o) => fetchProgram(d.home, { release, ...o }),
      remove: (still) => removeProgram(d.home, still),
    },
    signedIn: () => signedIn(d.home),
    find: () => check(d.env(), d.home, release),
    signIn,
    signOut: (found) => signOut(found, codexHome(d.home)),
  }
}
