// What a settings row says for the agent, and how much a change matters. Moved out of settings-table.ts to keep that file under
// the size limit; every name is still exported from there.
import type { z } from 'zod'
import type { AgentConfigT } from './config.ts'

/** What the agent needs to propose a setting: its name on a card, the words it is told, and the values it may send. */
export type AgentRule = {
  /** The setting's name on a card: "Agent name: Talos -> Atlas". */
  readonly label: string
  /** The setting in the sentence that tells the agent which settings it may change ("agent name, the owner's name and ..."). */
  readonly phrase: string
  /** The value it takes, in the tool's argument text ("agent.name (1-32 chars)"). */
  readonly hint: string
  /** The value rules: what a proposal, and the card at apply time, may carry. */
  readonly value: z.ZodType<unknown>
  /** What a file without the setting reads as when the owner is shown the old value (`theme` absent is `talos`). */
  readonly whenAbsent?: unknown
  /** One value as a card line reads it; without this, `String(value)`. */
  readonly show?: (v: unknown) => string
  /** Where the value lives when it is not the leaf at the row's path (`dedicated` is the master switch inside an object). */
  readonly read?: (config: AgentConfigT) => unknown
  /** The merge patch for one new value when it is not `{ path: value }` (`dedicated` writes only `enabled`). */
  readonly patch?: (value: unknown) => Record<string, unknown>
  /** What the value rules cannot see: a refusal in words from the config as it is now, or null. Runs at propose and again at apply. */
  readonly check?: (value: unknown, config: AgentConfigT) => string | null
  /** Only on a low row: a value, or the config it lands on, that makes this change high. */
  readonly alsoHigh?: AlsoHigh
}

/** How much a change matters (see the header). */
export const SETTING_RISKS = ['low', 'high', 'mac'] as const
export type SettingRisk = (typeof SETTING_RISKS)[number]

/**
 * A value, or the config it lands on, that makes a `low` row high: a change for which `when` is true is a card even in trust
 * mode. `phrase` is how the agent is told ("setting quiet hours").
 */
export type AlsoHigh = {
  readonly phrase: string
  readonly when: (value: unknown, config: AgentConfigT) => boolean
}
