// Which kind of Railway token was pasted (relay/railway.ts identifyToken): a project token, else an account token, else Railway's
// no for both. Only Railway's no moves on to the other kind; any other trouble (Railway down, an answer that cannot be read, a test
// with no fake) is said in its own words, never as "Railway refused the token".
import { describe, expect, test } from 'bun:test'
import { identifyToken } from '../../src/relay/railway.ts'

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

  test('Railway down is said as down', async () => {
    const r = railway({ status: 503, body: {} }, NO)
    await expect(identifyToken(TOKEN, r.opts)).rejects.toThrow("Railway isn't answering")
  })
})
