// What the thread runner needs of an agent that is not Claude: `check` before anything is made, then `start`, which gives the four things
// the runner uses of a running one (its messages, `interrupt`, `close`, `initializationResult`: sdk-thread/port.ts SdkQuery).
import type { SDKUserMessage, SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import type { SdkQuery } from '../sdk-thread/port.ts'
import type { SignedIn } from './account.ts'
import type { AgentAsks } from './cards.ts'

/** Our own tool server as another agent is to start it: the program, its arguments and exactly the variables it needs. */
export type TalosTools = { command: string; args: string[]; env: Record<string, string> }

/** Why an agent does not start, in one sentence for the person. */
export class AgentNotReady extends Error {}
/** Nobody is signed in to it: the sentence is the same for every agent, with its name (launch.ts). */
export class AgentSignedOut extends AgentNotReady {}

/** The commands the agent's program starts, by pid and start time (sdk-thread/descendants.ts): the person's own programs are never among them. */
export type AgentJobs = {
  /** The program is up: what runs under it now is its own, everything it starts from here on is a command. */
  keep(): Promise<void>
  /** A command was started: it is looked at at once, so what it leaves behind is known to be its own. */
  look(): void
  /** Ends every command and all it started. True: none of it is left. */
  end(): Promise<boolean>
}

/** What `check` found: the program, the environment it runs in, and the places the agent may neither read nor write. */
export type AgentFound = {
  command: string
  env: Record<string, string>
  closed: string[]
  /** The folder of ours its program keeps its things in, where its environment doesn't say it. */
  dir?: string
  /** The proxy set by hand on this Mac, where the program finds no direct way: its port, and the program's environment with it (mac-network.ts). */
  proxy?: { port: number; env: Record<string, string> }
  /** The thread is a project: it has `memory_lookup` too. */
  project?: boolean
}

/** One model of an agent, as the app shows it. */
export type AgentModel = {
  /** What the thread's settings hold (`session_opts.model`). */
  id: string
  name: string
  /** What it is good for, in a few plain words. */
  line?: string
  /** The one a thread has when nobody chose. */
  default: boolean
  older: boolean
}

/** When an agent makes a plan the owner sees, for its instructions. `tool`: what it keeps the plan with. */
export const planWords = (tool: string): string =>
  `A job with three or more steps, or longer than a few minutes, starts with your plan, before the first piece of work: write it with \`${tool}\`, in at most eight short steps in everyday words. The owner sees it above the message box and likes to. Mark each step as soon as it is finished, and change the plan when it changes; before you end your turn it must be true. Not for a question or a quick thing.`

export type AgentStart = AgentFound & {
  folder: string
  /** The conversation to go on with; null: a new one. */
  savedId: string | null
  /** The model the thread's settings name now: asked again for each turn, so a change counts from the next message. */
  model: () => string
  /** The thread's opening text. */
  instructions: string
  talosTools: TalosTools
  prompt: AsyncIterable<SDKUserMessage>
  /** Starts the program as this thread's recorded child (session-child.ts `spawnChild`). */
  onChild: (o: SpawnOptions) => SpawnedProcess
  /** The commands of the program `onChild` started. */
  jobs: () => AgentJobs
  /** A turn ended without an answer through `reply`: its last words, for the thread. */
  say: (text: string) => void
  /** A line of Talos's own for the thread: no answer. */
  tell: (line: string) => void
  /** The agent's program reported its plan: the whole list as it is now. */
  plan: (steps: { text: string; done: boolean }[]) => void
  /** The owner's cards, for this start's child alone. */
  asks: AgentAsks
}

/** What `initializationResult` of a started agent gives. */
export type AgentReady = { resumed: boolean }

export type AgentDriver = {
  /** The word in the settings file and in the thread's record. */
  id: string
  /** What the owner reads in a line about it. */
  name: string
  /** What its program starts for itself, by the end of the executable's path: no command of a turn. */
  helper: RegExp
  /** Is somebody signed in to it on this Mac? Read fresh; null: it cannot be read. */
  signedIn(talosHome: string): SignedIn | null
  /** Its program is there and new enough? Throws AgentNotReady. `env`: the login shell's. */
  check(env: Record<string, string>, talosHome: string): Promise<AgentFound>
  /**
   * The models it has now, the best first. It waits for nothing: with no list yet, or an old one, it answers with what it has and asks
   * again in the background. `from`: the login shell's environment and the Talos home (default: this process's own).
   */
  models(from?: { env: Record<string, string>; talosHome: string }): readonly AgentModel[]
  /** Sign-in is judged by `initializationResult`, which rejects with AgentNotReady; no message is sent before it. */
  start(o: AgentStart): SdkQuery
}
