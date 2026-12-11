export type CoreErrorKind = 'bad_request' | 'signed_out' | 'not_allowed' | 'not_found' | 'conflict' | 'invalid' | 'busy' | 'unreachable' | 'failed';

/** What went wrong, in our words only: never the core's text, the address or the session. */
export class CoreError extends Error {
  /** The parsed body of a 409, 422 or 503, kept to tell one from another (a slow graph from a core that is down). Not enumerable: it is never logged or serialised. */
  readonly body?: unknown;
  /**
   * For a write: the request may have reached the core (a timeout, a connection that dropped after it was sent, a 5xx). False only for a connect failure,
   * where nothing was sent, and for answers that say nothing was done (a refusal).
   */
  constructor(readonly kind: CoreErrorKind, body?: unknown, readonly sent = false, /** A 2xx whose body could not be read: the write happened. */ readonly unreadable = false, /** The whole seconds the core said to wait (Retry-After), at most a minute; none when it said nothing usable. */ readonly retryAfter?: number) {
    super(`core: ${kind}`);
    if (body !== undefined) Object.defineProperty(this, 'body', { value: body, enumerable: false });
  }
}

/** What a failed connection says in `cause.code` when nothing was sent. */
const CONNECT_FAILED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ERR_INVALID_URL']);
const codeOf = (e: unknown): string => {
  const c = (e as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof c === 'string' ? c : '';
};

const KIND: Record<number, CoreErrorKind> = { 400: 'bad_request', 401: 'signed_out', 403: 'not_allowed', 404: 'not_found', 409: 'conflict', 422: 'invalid', 429: 'busy', 502: 'unreachable', 503: 'unreachable', 504: 'unreachable' };

export interface CoreOptions {
  baseUrl: string;
  /** `name=value`: the session cookie, alone. The browser's other cookies are never passed on. */
  cookie: string | null;
  fetch: typeof fetch;
  timeoutMs?: number;
}

export type WriteMethod = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Retry-After as whole seconds (a date is not read), at most a minute. */
const waitOf = (v: string | null): number | undefined => (v !== null && /^\d{1,4}$/.test(v) ? Math.min(60, Number(v)) : undefined);

export function createCore({ baseUrl, cookie, fetch: fetchFn, timeoutMs = 10_000 }: CoreOptions) {
  async function call(method: string, path: string, body?: unknown, origin?: string | null): Promise<unknown> {
    if (!/^\/(?![/\\])/.test(path)) throw new Error('core path must start with one slash');
    const headers: Record<string, string> = { accept: 'application/json' };
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (origin) headers.origin = origin; // the browser's own Origin, unchanged: the core is the one that judges it
    let res: Response;
    try {
      res = await fetchFn(new URL(path, baseUrl), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        credentials: 'omit', // the browser's cookies are never sent on to the core
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      // only a failure to connect means nothing was sent; a timeout, or a connection that dropped, may have come after it
      throw new CoreError('unreachable', undefined, !CONNECT_FAILED.has(codeOf(e)));
    }
    if (!res.ok) {
      const kind = KIND[res.status] ?? 'failed';
      // a refusal (4xx other than 409) says nothing was done; a 5xx, a gateway answer or a 409 does not
      const sent = res.status >= 500 || res.status === 409;
      const retryAfter = waitOf(res.headers.get('retry-after'));
      // a 503 may be a slow query (its code says so) or a core that is down (a gateway's page, which is no JSON)
      if (kind === 'conflict' || kind === 'invalid' || res.status === 503) throw new CoreError(kind, await res.json().catch(() => undefined), sent, false, retryAfter);
      throw new CoreError(kind, undefined, sent, false, retryAfter);
    }
    if (res.status === 204) return null;
    try {
      return await res.json();
    } catch {
      throw new CoreError('failed', undefined, true, true);
    }
  }
  return {
    get: (path: string): Promise<unknown> => call('GET', path),
    /** A write: JSON, with the browser's own Origin passed through unchanged. A DELETE sends no body, and neither does a write whose body is `null` (a restore). */
    send: (method: WriteMethod, path: string, body: unknown, origin: string | null): Promise<unknown> => call(method, path, method === 'DELETE' || body === null ? undefined : (body ?? {}), origin),
  };
}

/** Our status for what went wrong. A page that is not there and a page you may not see look the same: 404. */
export function statusFor(e: unknown): 401 | 404 | 409 | 422 | 503 | 500 {
  if (!(e instanceof CoreError)) return 500;
  return e.kind === 'signed_out' ? 401 : e.kind === 'not_found' || e.kind === 'not_allowed' ? 404 : e.kind === 'conflict' ? 409 : e.kind === 'invalid' ? 422 : e.kind === 'unreachable' || e.kind === 'busy' ? 503 : 500;
}
