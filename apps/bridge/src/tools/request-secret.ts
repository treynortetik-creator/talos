// `request_secret`: ask the owner for a password or key on a private card (secrets/service.ts, protocol secret-card.ts). The owner types it
// into a hidden field; it goes to this Mac sealed and is written to one file. The agent is told where, and never sees the value.
import { randomUUID } from 'node:crypto'
import {
  SECRET_PLAIN_NAME_MAX,
  SECRET_REASON_MAX,
  SecretName,
  secretLine,
  threadSessionMode,
} from '@talos-app/protocol'
import { callSignal } from '../call-note.ts'
import type { BridgeContext } from '../context.ts'
import { isFleetLead } from '../peer/fleet.ts'
import { fail, ok, postThreadArg, str, threadProps } from './common.ts'
import { OWN_THREAD, type ToolRecord } from './define.ts'
import { viaMain } from './schedules.ts'

const FLEET_LEAD_NO =
  "request_secret is not available in the thread that takes jobs from the owner's other Talos installs."

const DEDICATED_NO =
  "That thread has its own agent, which has to ask for the key itself: the key is kept for the agent that asks, and this one is Main's."

/** Why this session may not ask, or undefined. A scheduled job has nobody to answer; a linked install's agent works in the fleet lead's thread. */
function whoMayNot(ctx: BridgeContext, threadId: string): string | undefined {
  if (ctx.mode !== 'live' || ctx.superseded)
    return 'request_secret needs a live session with the owner; a scheduled or headless job cannot ask.'
  if (isFleetLead(ctx.config.config, threadId)) return FLEET_LEAD_NO
  return undefined
}

const oneLine = (v: unknown, max: number, what: string): { ok: true; text: string } | { ok: false; why: string } => {
  const whole = secretLine(v, 10_000)
  if (!whole) return { ok: false, why: `${what} is required, in one line.` }
  if (Array.from(whole).length > max) return { ok: false, why: `${what} is at most ${max} characters.` }
  return { ok: true, text: whole }
}

export { FLEET_LEAD_NO }

export const requestSecret: ToolRecord = {
  name: 'request_secret',
  group: 'core',
  headless: false,
  ...OWN_THREAD,
  instructions: `\`request_secret\` asks the owner for a password or API key on a private card: a hidden field, kept on this Mac in one file. Never ask for a secret in the chat, in a card's text or in any other way. Give a plain \`name\` the owner reads ("Weather key", 40 characters at most), the real \`env_name\` (letters, digits and underscores, starting with a letter: WEATHER_API_KEY) and a \`reason\` in one line (120 characters at most). The answer is \`saved as NAME\` with the exact way to use it, or \`declined\`, \`expired\`, \`failed\`, \`still waiting\` (call again with the same name to keep waiting) or \`not available\`: then do not ask for the value in the chat. You never see the value. Use it only as the answer shows, \`NAME="$(cat 'path')" your-command\`; never print it, never write it into another file, never put it in a message. The card is the owner's to answer; never tell him what to type. When he writes that he saved a key called "X" privately, call it with \`name\` X and \`saved: true\` only: no card is shown, and the answer is how to use that key.`,
  told: ['main', 'worker'],
  description: `Ask the owner for a password or API key on a private card. name: what the owner calls it ("Weather key", at most ${SECRET_PLAIN_NAME_MAX} characters). env_name: the real name, like WEATHER_API_KEY. reason: why you need it, in one line (at most ${SECRET_REASON_MAX} characters). The value is saved on this Mac in a file only Talos chooses; you get the command to use it, never the value. Never ask for a secret any other way.`,
  inputSchema: {
    type: 'object',
    properties: {
      ...threadProps,
      name: {
        type: 'string',
        maxLength: SECRET_PLAIN_NAME_MAX,
        description: 'The plain name the owner reads, one line.',
      },
      env_name: {
        type: 'string',
        description: 'The real name: capital letters, digits and underscores, starting with a letter.',
      },
      reason: { type: 'string', maxLength: SECRET_REASON_MAX, description: 'Why you need it, one line.' },
      saved: {
        type: 'boolean',
        description:
          'The owner says he already saved the key called name: get how to use it, with no card. env_name and reason are not needed then.',
      },
    },
    required: ['name'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    // A thread with its own agent has no secret service in its process: the main bridge asks, as the thread the hub proved.
    if (ctx.worker) {
      // a Stop ends this call but leaves the hub connection open: tell main to stop waiting for THIS call (a second rpc, no new frame),
      // named by an id made here, so another call for the same name is not touched
      const signal = callSignal()
      const callId = randomUUID()
      const stop = () =>
        void ctx.worker?.hub?.rpc('request_secret', { stop: true, call_id: callId }).catch(() => undefined)
      if (signal?.aborted) return fail('stopped waiting')
      signal?.addEventListener('abort', stop, { once: true })
      try {
        return await viaMain(ctx, 'request_secret', { ...args, call_id: callId })
      } finally {
        signal?.removeEventListener('abort', stop)
      }
    }
    const threadId = postThreadArg(ctx, args)
    // the card names the thread's own agent as the one who can read the key, and the key would go to Main's folder: that agent asks itself
    if (threadSessionMode(ctx.config.config, threadId) === 'dedicated') return fail(DEDICATED_NO)
    const r = await askSecret(
      ctx,
      { threadId, agentKey: 'main', agent: ctx.config.thread(threadId)?.name ?? threadId },
      args,
      callSignal(),
    )
    return r.ok ? ok(r.text) : fail(r.text)
  },
}

/**
 * The whole asking, for Main's own call and for a thread session's call that the hub runs on the main bridge. `who` is what the caller
 * proved (never read from `args`). An error is `ok: false` with fixed words; an answer for the agent (even "declined") is `ok: true`.
 */
export async function askSecret(
  ctx: BridgeContext,
  who: { threadId: string; agentKey: string; agent: string },
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
  const refused = whoMayNot(ctx, who.threadId)
  if (refused) return { ok: false, text: refused }
  const label = oneLine(args.name, SECRET_PLAIN_NAME_MAX, 'name')
  if (!label.ok) return { ok: false, text: label.why }
  const svc = ctx.secretCards
  if (args.saved === true && svc) return { ok: true, text: svc.savedUsage(who.agentKey, label.text) }
  const reason = oneLine(args.reason, SECRET_REASON_MAX, 'reason')
  if (!reason.ok) return { ok: false, text: reason.why }
  const name = str(args.env_name)
  if (!name || !SecretName.safeParse(name).success)
    return {
      ok: false,
      text: 'env_name must be capital letters, digits and underscores, starting with a letter, 64 characters at most.',
    }
  if (!svc)
    return {
      ok: true,
      text: 'not available: update the app or relay. Do not ask the owner to paste the value into the chat instead.',
    }
  return {
    ok: true,
    text: await svc.request({ ...who, label: label.text, name, reason: reason.text }, signal),
  }
}
