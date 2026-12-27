// The agents Settings can sign in to, each with its way (way.ts).

import type { CodexRelease } from '../chatgpt/program.ts'
import { chatgptWay } from '../chatgpt/way.ts'
import { geminiWay } from '../gemini/way.ts'
import type { GrokRelease } from '../grok/program.ts'
import { grokWay } from '../grok/way.ts'
import type { SignInWay } from './way.ts'

export type SignInDeps = {
  home: string
  /** The login shell's environment, read now. */
  env: () => Record<string, string>
  /** Tests give a package of their own. */
  release?: CodexRelease | undefined
  grokRelease?: GrokRelease | undefined
}

export const signInWays = (d: SignInDeps): SignInWay[] => [chatgptWay(d), geminiWay(d), grokWay(d)]
