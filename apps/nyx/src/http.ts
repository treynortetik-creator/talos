import http from 'node:http';

export const COMPANY_TEAM = '00000000-0000-0000-0000-00000000c0c0';
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_BODY = 1_000_000;

/** An answer the client can act on: always { error: { code, message, ...extra } }. */
export class ApiError extends Error {
  status: number; code: string; extra: Record<string, unknown>; headers: Record<string, string>;
  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
    super(message);
    this.status = status; this.code = code; this.extra = extra; this.headers = headers;
  }
}
export const notFound = () => new ApiError(404, 'not_found', 'Not found.');

export interface FieldError { field: string; code: 'required' | 'too_long' | 'bad_format' | 'unknown_field' | 'not_allowed'; message: string }
export class Fields {
  list: FieldError[] = [];
  add(field: string, code: FieldError['code'], message: string) { this.list.push({ field, code, message }); }
  done() { if (this.list.length) throw new ApiError(422, 'validation_failed', 'Some fields need fixing.', { fields: this.list }); }
}

export function isLoopbackPeer(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  return a === '::1' || /^127\.\d+\.\d+\.\d+$/.test(a);
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

export function sendError(res: http.ServerResponse, e: ApiError, headers: Record<string, string | string[]> = {}) {
  sendJson(res, e.status, { error: { code: e.code, message: e.message, ...e.extra } }, { ...e.headers, ...headers });
}

/** Reads at most `limit` bytes; more is 413 (the connection is left to finish, not hung up on mid-answer). */
export async function readBody(req: http.IncomingMessage, limit = MAX_BODY): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  let over = false;
  for await (const ch of req) {
    n += (ch as Buffer).length;
    if (n > limit) { over = true; continue; } // drain, keep nothing
    chunks.push(ch as Buffer);
  }
  if (over) throw new ApiError(413, 'body_too_large', 'That is too large.');
  return Buffer.concat(chunks);
}

/** A JSON object body: application/json only, valid JSON, an object. */
export async function readJsonObject(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const ct = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  const raw = await readBody(req);
  if (ct !== 'application/json') throw new ApiError(415, 'unsupported_media_type', 'Send application/json.');
  let v: unknown;
  try { v = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch { throw new ApiError(400, 'bad_request', 'That is not valid JSON.'); }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new ApiError(400, 'bad_request', 'Send a JSON object.');
  return v as Record<string, unknown>;
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const m = new Map<string, string>();
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { const k = part.slice(0, i).trim(); if (!m.has(k)) m.set(k, part.slice(i + 1).trim()); }
  }
  return m;
}

export interface CookieConfig { name: string; secure: boolean }
/** Production: __Host-nyx, Secure. A plain-http public URL (loopback dev): nyx_dev, no Secure. */
export function cookieConfig(publicUrl: string): CookieConfig {
  const secure = new URL(publicUrl).protocol === 'https:';
  return { name: secure ? '__Host-nyx' : 'nyx_dev', secure };
}
export function sessionCookie(cfg: CookieConfig, value: string): string {
  return `${cfg.name}=${value}; Path=/; HttpOnly; SameSite=Lax${cfg.secure ? '; Secure' : ''}; Max-Age=${30 * 86400}`;
}
export function clearCookie(cfg: CookieConfig): string {
  return `${cfg.name}=; Path=/; HttpOnly; SameSite=Lax${cfg.secure ? '; Secure' : ''}; Max-Age=0`;
}

const ALLOWED_RETURN = [
  /^\/$/, /^\/team$/, /^\/company$/, /^\/search$/, /^\/reviews$/, /^\/settings$/, /^\/setup$/, /^\/setup\/[a-z0-9-]{1,40}$/,
  /^\/page\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, /^\/page\/[0-9a-f-]{36}\/[a-z0-9-]{1,40}$/,
  /^\/reviews\/[0-9a-f-]{36}$/, /^\/suggestion\/[0-9a-f-]{36}$/, /^\/team\/new$/, /^\/company\/new$/,
  /^\/import$/, /^\/import\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
];
/** The allow-list for return_to (API.md 4.5). Anything else: "/". */
export function safeReturnTo(raw: string | null | undefined): string {
  if (!raw || raw.length > 2000) return '/';
  if (/[\x00-\x1f\x7f]/.test(raw) || raw.includes('\\') || raw.startsWith('//') || /%(2f|5c|2e)/i.test(raw)) return '/';
  if (/^\/oauth\/consent\?req=[A-Za-z0-9_-]{20,64}$/.test(raw)) return raw;
  if (raw.includes('?') || raw.includes('#')) return '/';
  let dec: string;
  try { dec = decodeURIComponent(raw); } catch { return '/'; }
  if (dec !== raw && (dec.includes('\\') || dec.includes('//') || /[\x00-\x1f]/.test(dec))) return '/';
  return ALLOWED_RETURN.some((r) => r.test(dec)) && dec.startsWith('/') ? dec : '/';
}
