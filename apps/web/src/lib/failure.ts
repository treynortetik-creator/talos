// The exact reason behind a plain sentence, for `ui/FailureNote.tsx` to put behind Details.
import { cleanWords } from './cleanWords.ts'
import { NotSentError, TalosClientError } from './client.ts'
import { HttpError } from './http.ts'

export type Failure = { text: string; why?: string | undefined }
/** What a note says: a sentence, or one with the exact reason beside it. */
export type Said = string | Failure

const WHY_MAX = 500
/** Refusals whose sentence is the whole reason. */
const EXPLAINED = new Set(['mac_offline', 'already_running'])

function messageOf(e: unknown): string {
  if (!(e instanceof HttpError)) {
    const { message, code } = (e ?? {}) as { message?: unknown; code?: unknown }
    return String(message || (typeof code === 'string' ? code : ''))
  }
  const { error, message } = (e.body ?? {}) as { error?: unknown; message?: unknown }
  return [e.message, error, message].filter((v) => typeof v === 'string' && v).join(': ')
}

/** `text` with the reason `e` itself gives, cleaned; without one when it adds nothing. `secrets` never show, whatever their shape. */
export function failure(e: unknown, text: string, secrets: readonly string[] = []): Failure {
  if (e instanceof NotSentError || EXPLAINED.has((e as { code?: string } | null)?.code ?? '')) return { text }
  const clean = (raw: string) =>
    cleanWords(
      secrets.reduce((s, secret) => s.replaceAll(secret, '[redacted]'), raw),
      WHY_MAX,
    )
  const said = clean(messageOf(e))
  if (!said || text.toLowerCase().includes(said.replace(/\.$/, '').toLowerCase())) return { text }
  const named = e instanceof Error && e.name !== 'Error' && !(e instanceof TalosClientError || e instanceof HttpError)
  return { text, why: named ? clean(`${e.name}: ${messageOf(e)}`) : said }
}
