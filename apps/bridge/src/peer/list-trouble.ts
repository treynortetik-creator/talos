// The owner is told when peers-inbound.json cannot be read or has a damaged entry: messages from linked agents are held (inbound-peer.ts)
// and a removed inbox may not be told as removed (changes.ts). The poll tells it, and a message that is held does not wait for the poll. A
// mark in kv says which damage they were told about, so it is one row however many messages wait and however often the bridge restarts,
// and a new row when the file was changed and something in it is still damaged: the owner may think it is fixed. It is cleared when the
// list is whole again. The rows are fixed text and a count: nothing from the message or the file is in them.
import { createHash } from 'node:crypto'
import { type BridgeContext, postSystemNotice } from '../context.ts'
import { noticeRef } from '../main-wake/wiring.ts'
import { damageIn, PEERS_INBOUND_FILE, readInboundList } from './records.ts'

const KEY = 'peer_list_trouble_told'

const FILE_TEXT = `Talos can't read its list of linked agents (${PEERS_INBOUND_FILE} in the Talos home). Until that is fixed, messages from your linked agents are held, and Talos can't tell if an inbox was removed. Fix that file within 7 days, keeping every entry, and held messages arrive by themselves. Do not delete it: Talos would forget those agents and drop their messages.`
const entryText = (n: number): string => {
  const what = n === 1 ? '1 entry' : `${n} entries`
  return `${what} in Talos's list of linked agents (${PEERS_INBOUND_FILE} in the Talos home) ${n === 1 ? 'is' : 'are'} damaged. Until that is fixed, messages that may belong to a damaged entry are held, and Talos can't always tell if an inbox was removed. Each entry needs the name you gave that agent and a conn_id of its own. Fix that within 7 days and held messages arrive by themselves; if you delete an entry instead, its messages are dropped.`
}

/** What is wrong with the list now: the words for it, and a mark that differs when the damage does. Undefined: the list is whole. */
function troubleNow(home: string): { mark: string; text: string } | undefined {
  const list = readInboundList(home)
  if (!list) return { mark: 'file', text: FILE_TEXT }
  const damaged = damageIn(list)
  if (damaged.length === 0) return undefined
  // the order in the file says nothing: Talos moves damaged entries to the end when it writes the list
  const damage = damaged.map((p) => JSON.stringify(p)).sort()
  const mark = createHash('sha256').update(JSON.stringify(damage)).digest('hex').slice(0, 16)
  return { mark: `entry:${mark}`, text: entryText(damage.length) }
}

const telling = new WeakMap<object, Promise<void>>()

/**
 * Tells the owner, unless they were told of this very damage. A row that could not be posted is tried again at the next call. Calls run one
 * after the other: a held message and the poll can both have a reason at once, and that is still one row.
 */
export function tellListTrouble(ctx: BridgeContext): Promise<void> {
  const next = (telling.get(ctx.store) ?? Promise.resolve()).then(() => tell(ctx))
  telling.set(
    ctx.store,
    next.catch(() => undefined),
  )
  return next
}

async function tell(ctx: BridgeContext): Promise<void> {
  const trouble = troubleNow(ctx.env.home)
  if (!trouble || ctx.store.kvGet(KEY) === trouble.mark) return
  try {
    await postSystemNotice(ctx, trouble.text, { thread: noticeRef(ctx), throwIfUnsent: true })
    ctx.store.kvSet(KEY, trouble.mark)
  } catch (e) {
    ctx.log.warn('linked agent list notice not posted', { error: (e as Error).message })
  }
}

/** The poll's look: a list that is whole again ends the episode, one that is not is told. */
export async function noteListTrouble(ctx: BridgeContext): Promise<void> {
  if (ctx.mode !== 'live' || ctx.worker) return
  if (troubleNow(ctx.env.home)) await tellListTrouble(ctx)
  else if (ctx.store.kvGet(KEY)) ctx.store.kvDelete(KEY)
}
