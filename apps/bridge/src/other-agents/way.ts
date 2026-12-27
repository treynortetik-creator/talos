// How one agent is signed in to, for the card in Settings (signin.ts). The agent's own program does it and keeps the sign-in: Talos never
// holds a token.
import { spawn } from 'node:child_process'
import type { SignedIn } from './account.ts'
import type { AgentFound } from './agent.ts'

/** Why nobody is signed in, in one sentence for the person. */
export class SignInFailed extends Error {}

export type SignInPage = { url: string; code?: string }

export type SignInWay = {
  /** The agent's word and its name (agent.ts AgentDriver). */
  id: string
  name: string
  /** The program Talos can fetch when this Mac has none that fits; absent: `missing` says what the person can do. */
  fetch?:
    | {
        bytes: number
        get(o: { signal: AbortSignal; onBytes: (done: number) => void }): Promise<void>
        /** Takes Talos's copy away, and what came of a download, unless something runs on it or `still` says no at the last moment. */
        remove(still: () => boolean): Promise<void>
      }
    | undefined
  missing: string
  /** Is it there for this owner at all? Absent: it is there for everybody. */
  offered?(): boolean
  signedIn(): SignedIn | null
  /** The program, or a rejection: there is none that fits. */
  find(): Promise<AgentFound>
  /**
   * Signs in. `here`: with the page in this Mac's own browser; else with a page the person opens wherever they are. `shown` gets the page;
   * `typed` gives the code the person brings back from it, for an agent whose page shows one. Rejects with SignInFailed, or with the abort.
   */
  signIn(
    found: AgentFound,
    o: { here: boolean; signal: AbortSignal; shown: (page: SignInPage) => void; typed: () => Promise<string> },
  ): Promise<void>
  /** Nothing of the sign-in stays on this Mac. `found` null: no program to tell it with. */
  signOut(found: AgentFound | null): Promise<void>
  /** Away from this Mac's browser the page wants a code typed on it; or it always gives one, which the person brings back to the card; or there is none, and the page alone does. */
  code: 'typed on the page' | 'brought back' | 'none'
  /** Another account may have other models. */
  forgetModels(): void
}

/** Opens a page in this Mac's browser. The address goes in through a pipe, so no other program can read it. */
export function openPage(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const p = spawn('/usr/bin/osascript', ['-'], { stdio: ['pipe', 'ignore', 'ignore'], timeout: 20_000 })
    p.on('error', () => resolve(false))
    p.on('close', (code) => resolve(code === 0))
    p.stdin.on('error', () => undefined)
    p.stdin.end(`open location "${url}"\n`)
  })
}
