// Which kind of Railway token was pasted (relay/railway.ts identifyToken): a project token, else an account token, else Railway's
// no for both. Only Railway's no moves on to the other kind; any other trouble (Railway down, an answer that cannot be read, a test
// with no fake) is said in its own words, never as "Railway refused the token".
import { describe, expect, test } from 'bun:test'
import { identifyToken, railwayTestSeam } from '../../src/relay/railway.ts'

type Answer = { status?: number; body: unknown }
/** A stand-in Railway: the project query (project header) and the identity query (bearer header) each answer as told. */
function railway(project: Answer, account: Answer) {
  const asked: string[] = []
  const fetch = (async (_url: string, init: { headers: Record<string, string> }) => {
    const isProject = 'project-access-token' in init.headers
    asked.push(isProject ? 'project' : 'account')
    const a = isProject ? project : account
    // a string is sent as it is (an answer that is not JSON); anything else as JSON
    return new Response(typeof a.body === 'string' ? a.body : JSON.stringify(a.body), { status: a.status ?? 200 })
  }) as never
  return { opts: { fetch }, asked }
}
const NO = { body: { errors: [{ message: 'Not Authorized' }] } }
const TOKEN = 'rw_FAKE_x_0123456789'

describe('identifyToken', () => {
  test('a project token is a project token: the account query is not asked', async () => {
    const r = railway({ body: { data: { projectToken: { projectId: 'p1', environmentId: 'e1' } } } }, NO)
    expect(await identifyToken(TOKEN, r.opts)).toEqual({ kind: 'project', projectId: 'p1', environmentId: 'e1' })
    expect(r.asked).toEqual(['project'])
  })

  test("Railway's no as a project token, yes as an account token: an account token", async () => {
    const r = railway(NO, { body: { data: { me: { id: 'u1' } } } })
    expect(await identifyToken(TOKEN, r.opts)).toEqual({ kind: 'account' })
    expect(r.asked).toEqual(['project', 'account'])
  })

  test("Railway's no for both: the token is refused, naming both headers", async () => {
    const r = railway(NO, NO)
    await expect(identifyToken(TOKEN, r.opts)).rejects.toThrow(
      /Railway refused the token\. I tried it as a project token/,
    )
  })

  test("an answer that cannot be read as a project token, and Railway's no as an account token: the unreadable answer is said", async () => {
    const r = railway({ body: 'not json at all' }, NO)
    const e = await identifyToken(TOKEN, r.opts).catch((x: Error) => x)
    expect(String(e)).toContain('could not be read')
    expect(String(e)).not.toContain('refused the token')
    expect(r.asked).toEqual(['project', 'account'])
  })

  test('whatever the project query answers, an account token is still tried, and taken when Railway knows it', async () => {
    for (const odd of [
      { body: 'not json at all' },
      { status: 400, body: {} },
      { body: { errors: [{ message: 'an explanation' }] } },
    ]) {
      const r = railway(odd, { body: { data: { me: { id: 'u1' } } } })
      expect(await identifyToken(TOKEN, r.opts)).toEqual({ kind: 'account' })
      expect(r.asked).toEqual(['project', 'account'])
    }
  })

  test("nothing of the kind found as a project token is Railway's no: the account kind is tried", async () => {
    const r = railway(
      { body: { errors: [{ message: 'Project token not found' }] } },
      { body: { data: { me: { id: 'u1' } } } },
    )
    expect(await identifyToken(TOKEN, r.opts)).toEqual({ kind: 'account' })
  })

  test("Railway's no as a project token, then trouble as an account token: that trouble is said", async () => {
    const down = railway(NO, { body: 'not json at all' })
    await expect(identifyToken(TOKEN, down.opts)).rejects.toThrow('could not be read')
    const card = railway(NO, { body: { errors: [{ message: 'add a payment card first' }] } })
    await expect(identifyToken(TOKEN, card.opts)).rejects.toThrow('Railway says: add a payment card first')
  })

  test('Railway down is said as down', async () => {
    const r = railway({ status: 503, body: {} }, NO)
    await expect(identifyToken(TOKEN, r.opts)).rejects.toThrow("Railway isn't answering")
  })

  test('a test with no fake says so, not "refused the token" (the relay tests once read that and looked for a token bug)', async () => {
    const before = railwayTestSeam.url
    railwayTestSeam.url = undefined
    try {
      await expect(identifyToken(TOKEN)).rejects.toThrow('A test reached for the real Railway')
    } finally {
      railwayTestSeam.url = before
    }
  })
})
