import { TalosClientError } from './client.ts'
import { HttpError } from './http.ts'

/** Only for failed /api/me checks. A reply from Talos, a sign-in page or no network ends the wait. */
export function serverHintAt(error: unknown, online: boolean, now: number, previous?: number): number | undefined {
  if (!online || error instanceof TalosClientError || error instanceof SyntaxError) return
  if (error instanceof HttpError) {
    if (error.status === 404 && (error.body as { error?: unknown } | null)?.error !== 'not_found')
      return Math.min(previous ?? Number.POSITIVE_INFINITY, now + 2 * 60_000) // a server that restarts may say so for a moment
    if (error.status < 500) return
  }
  return previous ?? now + 10 * 60_000
}
