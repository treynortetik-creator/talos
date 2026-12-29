import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { pagePasswordForm, sha256Hex } from '@talos-app/protocol'
import type { Context } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import type { AppEnv } from '../services.ts'
import { openJson, sealJson } from './crypto.ts'
import type { Deps } from './pages-store.ts'

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) => scrypt(password, salt, 32, (err, key) => (err ? reject(err) : resolve(key))))
const windowMs = 15 * 60_000
const seconds = 12 * 3600
const cookie = '__Secure-page'

// Give protected links a separate lookup key so a relay rollback cannot serve them as public links.
export const lookup = (token: string, locked: boolean) => sha256Hex(locked ? `protected:${token}` : token)

export async function hashPassword(password: string) {
  const salt = randomBytes(16)
  return Buffer.concat([salt, await derive(password, salt)])
}

type Protected = { password_hash: Buffer; tries: string; token_hash: string }

export async function unlock(c: Context<AppEnv>, d: Deps, link: Protected, password: string | undefined) {
  const { password_hash: hash, token_hash: key } = link
  const now = d.clock.now()
  const salt = hash.subarray(0, 16)
  const aad = `page-cookie:${key}:${salt.toString('hex')}`
  const prompt = (error?: 'limit' | 'wrong' | 'empty') => {
    c.header(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    )
    return c.html(pagePasswordForm(error), error === 'limit' ? 429 : error ? 401 : 200)
  }
  if (password === undefined) {
    const value = getCookie(c, cookie)
    if (value) {
      try {
        if (openJson<number>(d.crypto, Buffer.from(value, 'base64url'), aad) > now) return
      } catch {
        // Expired link or a changed password.
      }
    }
    return prompt()
  }
  const previous = JSON.parse(link.tries) as number[]
  if (previous.length >= 10 && now - (previous.at(-1) ?? 0) < windowMs) return prompt('limit')
  const tries = previous.filter((at) => now - at < windowMs)
  if (!password || password.length > 256) return prompt('empty')
  // Reserve a try before yielding. Concurrent guesses share the same ten slots.
  tries.push(now)
  const save = d.db.prepare('update core_page_links set tries = ? where token_hash = ? and password_hash = ?')
  save.run(JSON.stringify(tries), key, hash)
  const match = timingSafeEqual(await derive(password, salt), hash.subarray(16))
  const current = d.db
    .prepare(
      'select tries from core_page_links where token_hash = ? and password_hash = ? and (expires_at is null or expires_at > ?)',
    )
    .get(key, hash, d.clock.now()) as { tries: string } | undefined
  if (!current) return c.notFound()
  if (!match) return tries.length === 10 ? prompt('limit') : prompt('wrong')
  const latest = JSON.parse(current.tries) as number[]
  const i = latest.indexOf(now)
  if (i >= 0) latest.splice(i, 1)
  save.run(JSON.stringify(latest), key, hash)
  setCookie(c, cookie, sealJson(d.crypto, now + seconds * 1000, aad).toString('base64url'), {
    path: c.req.path,
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    maxAge: seconds,
  })
  return c.redirect(c.req.path, 303)
}
