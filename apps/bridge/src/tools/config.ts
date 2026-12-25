// O1: `config_propose`, the ONE way the agent changes a setting, and threads (create, rename, topic, icon, alerts, own session,
// archive). Owner ruling 2026-11-14: when the owner asked in that thread and "Lock Talos settings" is off, the bridge makes the
// change and tells him at once how to undo it; otherwise it is a card he approves (config-propose/service.ts). The bridge writes,
// never the agent, and only the paths of the closed list the settings table builds. Main session of a live bridge, and a thread's
// own session for its OWN thread (it asks main over the hub); a headless process is refused.
import { AGENT_CONFIG_REFUSED, AGENT_VALUE_HINTS, MAX_CONFIG_CHANGES, MAX_CONFIG_LINES } from '@talos-app/protocol'
import { settingsReadText } from '../config-propose/settings-read.ts'
import { touchThread } from '../context.ts'
import { fail, needStr, ok } from './common.ts'
import { OWN_THREAD, type ToolRecord, WORKER_NO_THREAD } from './define.ts'
import { viaMain } from './schedules.ts'
import { settleAnswered, snapshotUnanswered } from './send.ts'

/**
 * What "never change devices, keys or security settings" (instructions.ts) lets through, as the code has it. Each claim is a
 * rule the bridge keeps, so these words allow nothing new: the commands are AGENT_UNLESS_LOCKED (talos.ts); the lock, the
 * outside-text refusal and the two device guards are agent-cli.ts (judge, revokeRefusal); the terminal-only four are its header
 * and COMMANDS (talos.ts, ownerTerminal and `trust`).
 */
const DEVICE_EXCEPTIONS =
  'When the owner asks, you can also list and revoke devices, manage peer links, update the relay and switch the sandbox with `talos-app`, unless "Lock Talos settings" is on. Enrolling a device, the bridge key, `talos-app trust on` and taking the guards off: only the owner, at the computer.'

export const configPropose: ToolRecord = {
  name: 'config_propose',
  group: 'config',
  headless: false,
  ...OWN_THREAD,
  instructions: DEVICE_EXCEPTIONS,
  told: ['main'],
  liveOnly: true,
  description: `Change Talos settings or threads. \`threads.<new_id>\` creates a thread, \`threads.<id>.<field>\` changes one field of one thread (rename, topic, icon, alerts, own session, archive, the thread it is under). When the owner asked for it in this thread in the last two hours, it is applied at once and Talos tells them what changed and how to undo it. Otherwise, or while "Lock Talos settings" is on, they get a card; the result says which. settings_lock takes only true. Not changed here: ${AGENT_CONFIG_REFUSED.join(', ')}, keys, enrollment and security settings: tell the owner where in Settings. In a thread's own session: thread_id is that thread, and only its own fields, never its parent.`,
  inputSchema: {
    type: 'object',
    properties: {
      thread_id: { type: 'string', description: 'The thread the owner asked in. The card goes there.' },
      reason: { type: 'string', description: 'Why, in one line (up to 280 characters). Shown on the card.' },
      changes: {
        type: 'array',
        description: `1 to ${MAX_CONFIG_CHANGES} changes (a thread archived with its sub-threads counts as one; at most ${MAX_CONFIG_LINES} lines in all). value by path: ${AGENT_VALUE_HINTS}.`,
        items: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'A path from the list in `changes`.' },
            value: {},
          },
          required: ['path', 'value'],
        },
      },
    },
    required: ['thread_id', 'reason', 'changes'],
  },
  async handler(ctx, args) {
    const thread = needStr(args, 'thread_id')
    // A thread's own session has no settings service of its own: main's bridge runs it, scoped to the thread the hub proved.
    if (ctx.worker) return viaMain(ctx, 'config_propose', args)
    // A card, or a change made at once with a note in the thread, is an answer: when it is all Main sends, the owner's message
    // still goes Delivered -> Seen and leaves the saved pending list, or a restart reports it as unanswered (#1809).
    const settles = snapshotUnanswered(ctx, thread) // before the first await
    touchThread(ctx, thread)
    if (!ctx.configProposals) return fail('Settings proposals are not available in this process.')
    const r = await ctx.configProposals.propose(args)
    if (r.ok) settleAnswered(ctx, thread, settles)
    return r.ok ? ok(r.text) : fail(r.text)
  },
}

export const settingsRead: ToolRecord = {
  name: 'settings_read',
  group: 'config',
  headless: true,
  ...WORKER_NO_THREAD,
  instructions: null,
  told: [],
  description:
    'Read-only. The current value of each Talos setting you can propose with config_propose, and the settings cards still waiting for the owner. Check it before telling the owner a change is pending or done. In a thread session: global settings and your own thread only.',
  inputSchema: { type: 'object', properties: {} },
  async handler(ctx, args) {
    if (ctx.worker) return viaMain(ctx, 'settings_read', args)
    return ok(settingsReadText(ctx))
  },
}
