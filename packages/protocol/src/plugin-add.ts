// "Add plugin to agent" from the phone: the owner names a plugin and its marketplace; the bridge answers with ONE card (or why not) in a
// `plugin.add.result` under the same `control_id`. Nothing is installed until the owner taps that card (apps/bridge/src/plugins/agent-plugins.ts).
// Signed and strict, like every owner frame. Only a relay that lists PLUGIN_ADD_FEATURE passes the frames, and the app offers the form only with it.
//
// `target` (plugin-add/2): absent or 'main' is Main (the install goes into Main's config folder and every thread gets it, as before); {thread: <id>}
// is one thread (the files go in Main's folder but only that thread loads it). The app sends a thread target only to a bridge that lists
// PLUGIN_ADD_TARGET_FEATURE: an older bridge ignores nothing here (the frame is strict, so it would refuse the key), but the app must not rely on
// that, and a request for one thread must never become an install for everyone. So a thread target is a feature of its own.
import { z } from 'zod'
import { frame, ownerFrame } from './frame-base.ts'
import { CardId, IsoTs, ThreadId, Ulid } from './ids.ts'
import { PluginName } from './plugin-name.ts'

export const PLUGIN_ADD_FEATURE = 'plugin-add/1'
/** The bridge takes `target: {thread}` on a plugin.add.request. Listed with plugin-add/1 by a bridge that has the service. */
export const PLUGIN_ADD_TARGET_FEATURE = 'plugin-add/2'

/** Who gets the plugin: Main (and so every thread), or one thread only. */
export const PluginAddTarget = z.union([z.literal('main'), z.strictObject({ thread: ThreadId })])
export type PluginAddTargetT = z.infer<typeof PluginAddTarget>

export const PluginAddRequestFrame = ownerFrame('plugin.add.request', {
  control_id: Ulid,
  plugin: PluginName,
  marketplace: PluginName,
  /** Absent: Main, as before. */
  target: PluginAddTarget.optional(),
})
export const PluginAddResultFrame = frame('plugin.add.result', {
  control_id: Ulid,
  ok: z.boolean(),
  /** Plain words, written by the bridge: why not, or that the owner was asked. */
  text: z.string().max(400),
  card_id: CardId.optional(),
  at: IsoTs,
})
