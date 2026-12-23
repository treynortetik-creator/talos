// The hub's one-shot hook lines: the Notification hook's line, the permission hook's `perm_over`, and the kit's
// action-rule asks (docs/OPTION-C.md "The hub socket"). Each is answered on its own connection; server.ts routes the line here.
import { type HubAskRuleT, HubNotify, type HubRuleTakeT } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import type { Conn } from './conn.ts'

/** What these handlers use of the hub: its context, a line writer and the one proof of who asks. */
export type HookHost = {
  ctx: BridgeContext
  write(c: Conn, msg: Record<string, unknown>): void
  proveAsker(
    msg: { thread_id?: string; pid?: number; nonce?: string },
    what: string,
    peerPid: number | undefined,
  ): string | null
}

/**
 * The kit's Notification hook (docs/CLAUDE-CODE.md C3.10): a session waits on the owner with no card. Proof as for `perm`; the bridge says ONE
 * fixed sentence per kind per thread per ten minutes (needs-you-notice.ts). Always answered, and the answer decides nothing.
 */
export async function onNotify(h: HookHost, c: Conn, raw: unknown) {
  // first of all: a worker's own link or an open permission request is never answered or ended by a notify line, bad or not, and a second
  // notify on the same connection is ignored
  if (c.perm || c.thread || c.notified) return
  c.notified = true
  const m = HubNotify.safeParse(raw)
  const id = m.success ? m.data.id : ''
  const answer = (state: string) => {
    h.write(c, { t: 'notify_result', id, state })
    c.sock.end()
  }
  if (!m.success) return answer('bad_frame')
  if (h.ctx.mode !== 'live') return answer('not_live')
  const refused = h.proveAsker(m.data, 'notification', c.peer_pid)
  if (refused) return answer(refused)
  answer((await h.ctx.needsYou?.tell(m.data.kind, m.data.thread_id)) ?? 'none')
}

/**
 * The hook's last line (docs/CLAUDE-CODE.md C3.5): its prompt has ended. Only on the connection that carries its own `perm` and only
 * for that request id; anything else (before the request, another id) is ignored. It decides nothing by itself: it only changes why the
 * card closes when the connection does.
 */
export function onPermOver(c: Conn, msg: { id: string }) {
  if (c.perm && c.permId === msg.id) c.permOver = true
}

/**
 * The kit's ask rules (kit/hooks/action-rules.py; action-rule-asks.ts). `ask_rule` waits for the owner's tap on the "Allow once"
 * card (the card stays open if this connection closes); `rule_take` takes the one-use approval for exactly this call. Proof as
 * for `perm`: the approval is bound to the session that asked. Every refusal is `none`, which leaves the action asking.
 */
export async function onRule(h: HookHost, c: Conn, msg: HubAskRuleT | HubRuleTakeT) {
  const answer = (decision: 'allow' | 'deny' | 'none', reason: string) => {
    h.write(c, { t: 'rule_result', id: msg.id, decision, reason: reason.slice(0, 120) })
    c.sock.end()
  }
  if (c.perm || c.thread) return // one request per connection, and a worker's own connection never carries one
  const ac = new AbortController()
  c.perm = ac
  const asks = h.ctx.actionRuleAsks
  if (h.ctx.mode !== 'live' || !asks) return answer('none', 'not_live')
  const refused = h.proveAsker(msg, 'action rule request', c.peer_pid)
  if (refused) return answer('none', refused)
  const call = {
    ...(msg.thread_id !== undefined ? { thread: msg.thread_id } : {}),
    rule: msg.rule,
    tool_name: msg.tool_name,
    tool_input: msg.tool_input,
    ...(msg.cwd !== undefined ? { cwd: msg.cwd } : {}),
  }
  if (msg.t === 'rule_take') {
    const r = await asks.take(call)
    return answer(r.decision, r.reason)
  }
  const r = await asks.ask(
    {
      ...call,
      ...(msg.why !== undefined ? { why: msg.why } : {}),
    },
    ac.signal,
    msg.wait_ms ?? 110_000,
  )
  if (!ac.signal.aborted) answer(r.decision, r.reason)
}
