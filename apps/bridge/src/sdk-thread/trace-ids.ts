// The ids Talos itself makes, as "Behind the curtain" shows them. The redactor cuts any run of 32 or more characters, so a batch id (a
// UUID) and the longer message ids looked like keys. They are known here by exact shape AND by place: a named field of a `read_inbound`
// result, its list of ids main took, or its `ack_batch` argument. The same characters anywhere else (a sender's words, another tool's
// output) are cut as before.
import { redact } from '../redact.ts'
import { CHANNEL_TOOLS } from '../supervisor/worker-allow.ts'

const READ_INBOUND = CHANNEL_TOOLS[0] as string
/** What `randomUUID()` makes. */
const UUID_V4 = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const BATCH_ID = new RegExp(`^${UUID_V4}$`)

const ULID = '[0-9A-HJKMNP-TV-Z]{26}'
// Every message id Talos makes that has 32 or more characters in a row; the shorter ones (m_, c_, r_, wk_, ...) are never cut. A new long one
// belongs here: a card the bridge applied, a reply or card that was dropped (outbox-drop.ts), an owner message sent again after an error
// (router/session-error-cards.ts; the uuid is the failed transcript record's).
const FIXED = new RegExp(`^(?:c_${ULID}-applied|outbox-drop-${ULID}|m_${ULID}~retry~${UUID_V4})$`)
/** A failed or held job's message id: the job's name, then its run (id or date) or 12 characters of its content hash. */
const JOB = new RegExp(`^(?:jf|held)-([a-z0-9-]{2,40})-(?:r_${ULID}|\\d{4}-\\d{2}-\\d{2}(?:T\\d{4})?|[0-9a-f]{12})$`)
/** The job's name is not Talos's: it must pass the redactor by itself, so an id never shows a name that is cut on its own. */
function talosMessageId(id: string): boolean {
  const name = JOB.exec(id)?.[1]
  return FIXED.test(id) || (name !== undefined && redact(name) === name)
}

// `read_inbound` writes every quote mark inside a value as \u0022, so a bare `"message_id":"` or `"already_handled_by_main":[` is a field of the
// result, never a sender's text.
const RESULT_START = '{"messages":['
const MESSAGE_ID = /("message_id":")([A-Za-z0-9_~-]{32,80})(?=")/g
const HANDLED = /"already_handled_by_main":\["[^\]]*/
const HANDLED_ID = /(")([A-Za-z0-9_~-]{32,80})(?=")/g
const BATCH_FIELD = new RegExp(`(\\],"batch_id":")(${UUID_V4})(?=","already_handled_by_main":\\[)`, 'g')

/**
 * `clean` run over a tool's output, with Talos's own ids kept. Each id is swapped for a short stand-in first and put back after, so the
 * redactor still reads all the text around it. A stand-in the redactor cut stays cut.
 */
export function cleanOutput(output: string, clean: (text: string) => unknown): unknown {
  if (!output.startsWith(RESULT_START)) return clean(output)
  let mark = 'talos-id-'
  while (output.includes(mark)) mark += 'x-'
  const ids: string[] = []
  const hold = (field: string, id: string) => `${field}${mark}${ids.push(id) - 1}`
  const holdMessage = (m: string, before: string, id: string) => (talosMessageId(id) ? hold(before, id) : m)
  const held = output
    .replace(MESSAGE_ID, holdMessage)
    .replace(HANDLED, (list) => list.replace(HANDLED_ID, holdMessage))
    .replace(BATCH_FIELD, (_, field: string, id: string) => hold(field, id))
  const cleaned = clean(held)
  if (typeof cleaned !== 'string') return cleaned
  return cleaned.replace(new RegExp(`${mark}(\\d+)`, 'g'), (_, i: string) => ids[Number(i)] ?? '[redacted]')
}

/** The batch id a `read_inbound` call acknowledges, when that is what its argument holds. */
export function ackBatchOf(toolName: unknown, input: unknown): string | undefined {
  if (toolName !== READ_INBOUND || !input || typeof input !== 'object') return undefined
  const id = (input as { ack_batch?: unknown }).ack_batch
  return typeof id === 'string' && BATCH_ID.test(id) ? id : undefined
}
