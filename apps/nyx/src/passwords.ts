import { argon2, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

const argon2p = promisify(argon2) as unknown as (alg: string, p: Record<string, unknown>) => Promise<Buffer>;

// argon2id, OWASP's 19 MiB / 2 passes / 1 lane profile.
const M = 19456, T = 2, P = 1;
export const MIN_CODE_POINTS = 12, MAX_CODE_POINTS = 256;

export const normalise = (s: string): string => s.normalize('NFC');
export const codePoints = (s: string): number => [...s].length;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const tag = await argon2p('argon2id', { message: Buffer.from(normalise(password)), nonce: salt, parallelism: P, tagLength: 32, memory: M, passes: T });
  return `$argon2id$v=19$m=${M},t=${T},p=${P}$${salt.toString('base64url')}$${tag.toString('base64url')}`;
}

export async function verifyPassword(password: string, phc: string): Promise<boolean> {
  const m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(phc);
  if (!m) return false;
  const want = Buffer.from(m[5], 'base64url');
  const got = await argon2p('argon2id', { message: Buffer.from(normalise(password)), nonce: Buffer.from(m[4], 'base64url'), parallelism: +m[3], tagLength: want.length, memory: +m[1], passes: +m[2] });
  return got.length === want.length && timingSafeEqual(got, want);
}

let dummy: Promise<string> | undefined;
/** A real hash of nothing anyone knows: verified when the name does not exist, so both answers cost the same. */
export const dummyHash = (): Promise<string> => (dummy ??= hashPassword(randomBytes(24).toString('base64')));

let common: Set<string> | undefined;
const commonList = (): Set<string> => (common ??= new Set(readFileSync(new URL('../data/common-passwords.txt', import.meta.url), 'utf8').split('\n').filter(Boolean)));

/** Policy on the already-normalised password: 12..256 code points (the length checks run before any hash), and not a common password. */
export function passwordProblem(normalised: string): 'too_short' | 'too_long' | 'too_common' | null {
  const n = codePoints(normalised);
  if (n > MAX_CODE_POINTS) return 'too_long';
  if (n < MIN_CODE_POINTS) return 'too_short';
  return commonList().has(createHash('sha256').update(normalised.toLowerCase()).digest('hex')) ? 'too_common' : null;
}
