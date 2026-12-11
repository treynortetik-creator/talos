import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Clock } from './clock.ts';

/** Access tokens: HS256 JWTs, 15 minutes, signed with the first key of the ring and found again by `kid`. */
export const ACCESS_TTL_SECONDS = 15 * 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class Keyring {
  private keys: { kid: string; key: Buffer }[];
  /** "kid:base64url-key,kid2:..." (NYX_JWT_KEYS). The first key signs; all verify. Keys must be at least 32 bytes. */
  static parse(spec: string): Keyring {
    const keys = spec.split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
      const i = x.indexOf(':');
      if (i < 1) throw new Error('NYX_JWT_KEYS must look like kid:key,kid:key');
      const key = Buffer.from(x.slice(i + 1), 'base64url');
      if (key.length < 32) throw new Error('each NYX_JWT_KEYS key must be at least 32 bytes (base64url)');
      return { kid: x.slice(0, i), key };
    });
    if (!keys.length) throw new Error('NYX_JWT_KEYS is empty');
    return new Keyring(keys);
  }
  static random(): Keyring { return new Keyring([{ kid: 'k-' + randomBytes(4).toString('hex'), key: randomBytes(32) }]); }
  constructor(keys: { kid: string; key: Buffer }[]) { this.keys = keys; }
  get signingKid() { return this.keys[0].kid; }
  sign(claims: Record<string, unknown>): string {
    const k = this.keys[0];
    const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'at+jwt', kid: k.kid })).toString('base64url');
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${head}.${body}.${createHmac('sha256', k.key).update(`${head}.${body}`).digest('base64url')}`;
  }
  /** The claims of a token that is ours, unexpired, for this issuer and audience; else null. */
  verify(token: string, o: { issuer: string; audience: string; clock: Clock }): Record<string, any> | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
      const head = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
      if (head.alg !== 'HS256' || typeof head.kid !== 'string') return null;
      const k = this.keys.find((x) => x.kid === head.kid);
      if (!k) return null;
      const want = createHmac('sha256', k.key).update(`${parts[0]}.${parts[1]}`).digest();
      const got = Buffer.from(parts[2], 'base64url');
      if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
      const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
      if (p.iss !== o.issuer || p.aud !== o.audience) return null;
      if (typeof p.exp !== 'number' || p.exp <= Math.floor(o.clock.now() / 1000)) return null;
      if (typeof p.sub !== 'string' || !UUID.test(p.sub) || typeof p.scope !== 'string' || typeof p.client_id !== 'string') return null;
      return p;
    } catch { return null; }
  }
}
