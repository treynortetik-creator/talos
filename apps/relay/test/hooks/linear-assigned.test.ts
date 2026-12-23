// "Issues assigned to you" (on by default) needs to know who the owner is. The Linear user id is optional in setup, so
// the relay asks Linear whose API key it was given; an id the owner typed always wins.
import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { credsFor, getConn } from '../../src/hooks/store.ts'
import { type Loose, setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

const ONE = 'a1b2c3d4-0000-4000-8000-000000000001'
const TWO = 'a1b2c3d4-0000-4000-8000-000000000002'
const TYPED = 'a1b2c3d4-0000-4000-8000-000000000003'
const key = (c: string) => `lin_api_${c.repeat(24)}`
const KEY_ONE = key('a')
const KEY_TWO = key('b')

const viewer = (id: unknown) => Response.json({ data: { viewer: { id } } })
/** Key one belongs to ONE, key two to TWO. */
const owners = (apiKey: string): Response | Promise<Response> => viewer(apiKey === KEY_ONE ? ONE : TWO)

function linear(whose: (apiKey: string) => Response | Promise<Response> = owners, webhook = () => true) {
  const api = { whose, webhook }
  const s = setup({
    fetch: (async (_url: string, init?: RequestInit) =>
      String(init?.body).includes('webhookCreate')
        ? Response.json({ data: { webhookCreate: { success: api.webhook() } } })
        : api.whose(new Headers(init?.headers).get('authorization') ?? '')) as unknown as typeof fetch,
  })
  const save = async (c: Loose, fields: Record<string, string>) =>
    (await (await s.api('POST', `/api/connections/${c.id}/credentials`, { fields })).json()) as Loose
  let n = 0
  /** Which of these people's issues reach the owner. */
  const kept = async (c: Loose, people = [ONE, TWO, TYPED]) => {
    const before = s.events().length
    for (const assigneeId of people) {
      n += 1
      const body = JSON.stringify({
        action: 'update',
        type: 'Issue',
        createdAt: new Date(s.f.clock.now()).toISOString(),
        data: { id: `i${n}`, identifier: `EX-${n}`, title: assigneeId, assigneeId },
        actor: { name: 'Sam Sender' },
        webhookTimestamp: s.f.clock.now(),
      })
      const sent = await s.post('linear', c.id as string, body, {
        'linear-signature': createHmac('sha256', c.secret as string)
          .update(body)
          .digest('hex'),
        'linear-delivery': `del-${n}`,
      })
      expect(sent.status).toBe(200)
      await s.drain()
    }
    const all = s.eventBodies()
    const fresh = all.filter((e) => Number(/^EX-(\d+)/.exec(e.title as string)?.[1]) > n - people.length)
    expect(fresh).toHaveLength(all.length - before)
    for (const e of fresh) expect(e.priority).toBe('high')
    return fresh.map((e) => (e.title as string).split(' ')[1]).sort()
  }
  return { s, api, save, kept }
}

describe('Linear: issues assigned to the owner', () => {
  it('arrive when the optional user id was left empty, and nobody else’s do', async () => {
    const { s, save, kept } = linear()
    const c = await s.create('linear')
    expect(await save(c, { api_key: KEY_ONE })).toMatchObject({ ok: true })
    expect(await kept(c)).toEqual([ONE])
    expect(credsFor(s.rt, c.id).api_key).toBeUndefined()
    expect(JSON.stringify(getConn(s.rt, c.id))).not.toContain('lin_api_')
  })

  it('arrive when the key came with the create call', async () => {
    const { s, kept } = linear()
    const c = await s.create('linear', { fields: { api_key: KEY_ONE } })
    expect(await kept(c)).toEqual([ONE])
    expect(credsFor(s.rt, c.id).api_key).toBeUndefined()
  })

  it('a second key moves "you" to the account that key belongs to', async () => {
    const { s, save, kept } = linear()
    const c = await s.create('linear')
    await save(c, { api_key: KEY_ONE })
    expect(await save(c, { api_key: KEY_TWO })).toMatchObject({ ok: true })
    expect(await kept(c)).toEqual([TWO])
  })
})

describe('Linear: a user id the owner typed', () => {
  it('wins over the key’s, in the same save and over later keys', async () => {
    const { s, save, kept } = linear()
    const c = await s.create('linear')
    await save(c, { api_key: KEY_ONE, user_id: TYPED })
    expect(await kept(c)).toEqual([TYPED])
    await save(c, { api_key: KEY_TWO })
    expect(await kept(c)).toEqual([TYPED])
  })

  it('goes back to the key’s account when the owner empties the field', async () => {
    const { s, save, kept } = linear()
    const c = await s.create('linear')
    await save(c, { api_key: KEY_ONE, user_id: TYPED })
    await save(c, { api_key: KEY_ONE, user_id: '' })
    expect(await kept(c)).toEqual([ONE])
    await save(c, { user_id: TYPED })
    await save(c, { user_id: '' }) // no key this time: Linear is not asked again
    expect(await kept(c)).toEqual([ONE])
  })
})
