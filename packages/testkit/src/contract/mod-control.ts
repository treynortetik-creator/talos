// The driver types FakeMod implements (docs/CLAUDE-CODE.md C2.5, C4.1, C4.4).
import type { ModControlResultT, ModControlT, SessionInventoryT, SessionStateT } from '@talos-app/protocol'
import type { FakeClock } from '../clock.ts'

/** What the engine (Claude Code) looks like to a test: drive turns, the cache and the user's own hooks. */
export interface EngineDriver {
  startTurn(turnId: string): void
  completeTurn(): void
  /** The user pressed Esc at the Mac: new work is refused until the user's next input. */
  userInterrupt(): void
  userInput(): void
  readonly model: string
  readonly effort: string | undefined
  readonly compactions: number
  readonly clears: number
}

export interface ModDriver {
  /** Runs one control the bridge handed over; resolves with the result the mod reports back. */
  execute(control: ModControlT): Promise<ModControlResultT>
  state(): SessionStateT
  inventory(): SessionInventoryT
}

export type ModEngineOptions = {
  version?: string
  model?: string
  effort?: string
  /** Prompt cache warm (the last response came from the current model). */
  cacheWarm?: boolean
  /** The user's own PreModelSwitch hook. */
  userModelHook?: 'none' | 'allow' | 'deny' | 'ask'
  userModelHookReason?: string
  /** Whether a mod's classic.PreModelSwitch hook may return a decision (SMOKE S4b). Default true. */
  modDecisionHonoured?: boolean
  /** Engine methods the mod finds missing at its typeof check. */
  missingMethods?: string[]
  /** More `$.command.list()` rows, e.g. a skill that shadows a built-in name. */
  extraCommands?: Array<{ name: string; description: string; source: string }>
}

export type ModHarness = (opts: ModEngineOptions) => { mod: ModDriver; engine: EngineDriver; clock: FakeClock }
