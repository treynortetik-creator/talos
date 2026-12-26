// Gemini's card in Settings (other-agents/signin.ts): the person's own Antigravity program does the sign-in, in Google's folder for Talos.
import { real } from '../guards/rules.ts'
import { signOutOf } from '../other-agents/programs.ts'
import type { SignInWay } from '../other-agents/way.ts'
import type { SignInDeps } from '../other-agents/ways.ts'
import { geminiHome, googleSignIn, signedIn } from './account.ts'
import { check, forgetModels, GEMINI_LINES, gemini, OWN_ARGS } from './driver.ts'
import { signIn } from './login.ts'

export const geminiWay = (d: SignInDeps): SignInWay => ({
  ...{ id: gemini.id, name: gemini.name, code: 'brought back', missing: GEMINI_LINES.missing, forgetModels, signIn },
  signedIn: () => signedIn(d.home),
  find: () => check(d.env(), d.home),
  // the program's own `logout` would go to the person's keychain too, so the file goes and nothing else
  signOut: () => {
    const own = geminiHome(d.home)
    const args = OWN_ARGS(real(own)).join(' ')
    return signOutOf(
      'agy',
      (a) => `${a} `.startsWith(`${args} `),
      () => googleSignIn(own).remove(),
    )
  },
})
