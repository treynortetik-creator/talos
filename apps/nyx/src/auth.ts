import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** The one seam: real providers (OIDC and friends) implement this later. */
export interface TokenVerifier {
  verify(bearer: string): Promise<{ userId: string; exp?: number; scope?: string } | null>;
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Dev-only issuer + verifier. HS256 JWTs signed with NYX_DEV_KEY or a random start-up key. */
export class DevTokenAuth implements TokenVerifier {
  private key: Buffer;
  constructor(key?: Buffer) {
    this.key = key ?? (process.env.NYX_DEV_KEY ? Buffer.from(process.env.NYX_DEV_KEY) : randomBytes(32));
  }
  issue(userId: string, ttlSeconds = 3600, scope = 'nyx'): string {
    const now = Math.floor(Date.now() / 1000);
    const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const body = b64u(JSON.stringify({ iss: 'nyx-dev', sub: userId, scope, iat: now, exp: now + ttlSeconds }));
    return `${head}.${body}.${this.sign(`${head}.${body}`)}`;
  }
  private sign(data: string) {
    return createHmac('sha256', this.key).update(data).digest('base64url');
  }
  async verify(bearer: string): Promise<{ userId: string; exp?: number; scope?: string } | null> {
    const parts = bearer.split('.');
    if (parts.length !== 3) return null;
    try {
      const head = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
      if (head.alg !== 'HS256') return null;
      const want = Buffer.from(this.sign(`${parts[0]}.${parts[1]}`));
      const got = Buffer.from(parts[2]);
      if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
      const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
      if (typeof p.exp !== 'number' || p.exp <= Math.floor(Date.now() / 1000)) return null;
      if (typeof p.sub !== 'string' || !UUID.test(p.sub)) return null;
      return { userId: p.sub, exp: p.exp, scope: p.scope === 'chart:read' ? 'chart:read' : 'nyx' };
    } catch {
      return null;
    }
  }
}
