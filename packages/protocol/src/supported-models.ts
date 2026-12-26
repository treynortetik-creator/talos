// `supported_models` in a session's inventory: which models and effort levels the Claude Code installed on the Mac says it supports.
import { z } from 'zod'
import { ModelValue } from './config.ts'

/**
 * Relay feature: this relay and the app it serves read `supported_models` in a session's inventory. Without it the bridge leaves the
 * field out, because an older relay or app reads the inventory strictly and would refuse all of it, the `/` list included. The relay names it
 * to a bridge that lists SESSION_THREAD_COMMANDS_FEATURE; no hello lists it.
 */
export const SESSION_SUPPORTED_MODELS_FEATURE = 'session-supported-models/1'

/** The most models `supported_models` holds. */
export const MAX_SUPPORTED_MODELS = 40
/** One model the installed Claude Code supports: the name `/model` takes, its display name, and its own effort levels (none: it has no effort setting). */
export const SupportedModel = z.strictObject({
  value: ModelValue,
  label: z.string().max(60),
  efforts: z.array(z.string().max(16)).max(8),
  /** What Claude Code says it is good for. On this Mac only: `wireInventory` leaves it out, because an older relay refuses the whole list. */
  line: z.string().max(120).optional(),
})
export type SupportedModelT = z.infer<typeof SupportedModel>
