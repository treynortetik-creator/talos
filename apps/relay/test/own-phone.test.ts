import { Hono } from 'hono'
import { expect, it } from 'vitest'
import { idleBodyTimeout, limitBody } from '../src/core/body-guard.ts'
import { phoneListener, phoneName, phoneStatus } from '../src/own-phone.ts'
import type { AppEnv } from '../src/services.ts'

it('checks phone setup, upload identity and bridge routing', async () => {
  const name = 'mac.home.ts.net'
  const host = `${name}:8444`
  const status = { Self: { DNSName: `${name}.`, CapMap: {} }, BackendState: 'NeedsLogin' }
  let served = '{}'
  const run = async (cmd: string) => (cmd === 'status' ? JSON.stringify(status) : served)
  const check = async (allowed = '') => (await phoneStatus(run, allowed)).state
  expect([(await phoneStatus(undefined, '')).state, await check()]).toEqual(['missing', 'login'])
  status.BackendState = 'Running'
  expect(await check()).toBe('certificates')
  status.Self.CapMap = { https: [] }
  expect([await check(), await check('old.home.ts.net')]).toEqual(['ready', 'changed'])
  served = JSON.stringify({ AllowFunnel: { [`${name}:443`]: true } })
  expect(await check()).toBe('busy')
  const target = 'http://127.0.0.1:48123'
  const Web = { [host]: { Handlers: { '/': { Proxy: target } } } }
  served = JSON.stringify({ Foreground: { one: { Web, TCP: { 8444: { HTTPS: true } } } } })
  expect(await check()).toBe('busy')
  expect(await phoneStatus(run, name, target)).toEqual({ state: 'on', name })
  expect((await phoneStatus(run, name, `${target}4`)).state).toBe('failed')
  Object.assign(status, { CurrentTailnet: { MagicDNSEnabled: false } })
  expect(await check()).toBe('certificates')

  const app = new Hono<AppEnv>().use(limitBody(() => 10)).use(idleBodyTimeout())
  app.post('/api/media', async (c) => c.json([phoneName(c), await c.req.text()]))
  const listen = phoneListener(app, name, () => true)
  const post = (path: string) =>
    listen(new Request(`https://${host}${path}`, { method: 'POST', headers: { host }, body: 'a' }))
  expect(await (await post('/api/media')).json()).toEqual([name, 'a'])
  expect((await post('/%62ridge/media')).status).toBe(403)
})
