// #1812 section 9: a second net under the Slack bot token. The logger runs redact() on its message and on every string in its
// fields (nested too), so a token that slipped into an error text still never reaches bridge.log or an error report.
import { describe, expect, test } from 'bun:test'
import { createLogger } from '../src/log.ts'

const TOKEN = 'xox' + 'b-1234567890-ab'

function lines(fn: (log: ReturnType<typeof createLogger>) => void) {
  const out: string[] = []
  fn(createLogger(null, 'debug', (l) => out.push(l)))
  return out
}

describe('the logger redacts', () => {
  test('a token in the message, in a field, nested in an object and in an array', () => {
    const out = lines((log) => {
      log.info(`failed with ${TOKEN}`, { error: `bad ${TOKEN}`, deep: { list: [`x ${TOKEN}`], n: 3 } })
      log.warn('w', { error: TOKEN })
      log.error('e', { error: TOKEN })
      log.security('s', { code: TOKEN })
      log.debug('d', { error: TOKEN })
    })
    expect(out.length).toBe(5)
    for (const l of out) expect(l).not.toContain('xoxb')
    const first = JSON.parse(out[0] as string)
    expect(first.deep.n).toBe(3)
    expect(first.level).toBe('info')
    expect(typeof first.time).toBe('number')
  })

  test('a line with nothing to hide is unchanged, and a field that is not text is kept', () => {
    const out = lines((log) => log.info('relay socket closed', { code: 1006, authed: true, thread: 'general' }))
    expect(JSON.parse(out[0] as string)).toMatchObject({
      msg: 'relay socket closed',
      code: 1006,
      authed: true,
      thread: 'general',
    })
  })

  test('a connection id, a UUID, a sha256 and a long name stay readable; a token and token=<value> are cut', () => {
    const cn = 'cn_0123456789abcdefghijAB'
    const uuid = '123e4567-e89b-12d3-a456-426614174000'
    const sha = 'b'.repeat(64)
    const out = lines((log) => {
      log.info('slack bot token not saved', {
        conn: cn,
        uuid,
        sha,
        name: 'x'.repeat(40),
        path: `/a/${'seg'.repeat(15)}/b`,
      })
      log.warn(`failed token=realvalue123 and ${TOKEN}`, { auth: 'Bearer abcdef123456' })
    })
    const a = JSON.parse(out[0] as string)
    expect(a).toMatchObject({ msg: 'slack bot token not saved', conn: cn, uuid, sha, name: 'x'.repeat(40) })
    expect(a.path).toBe(`/a/${'seg'.repeat(15)}/b`)
    expect(out[1]).not.toContain('realvalue123')
    expect(out[1]).not.toContain('xoxb')
    expect(out[1]).not.toContain('abcdef123456')
  })

  test('the error tap still gets the call as written (reports clean it themselves)', () => {
    const seen: string[] = []
    lines((log) => {
      log.setErrorTap?.((m) => seen.push(m))
      log.error('hello', {})
    })
    expect(seen).toEqual(['hello'])
  })

  test('a field that cannot be turned into JSON does not stop the line', () => {
    const cyc: Record<string, unknown> = {}
    cyc.self = cyc
    const out = lines((log) => log.info('x', { cyc }))
    expect(out.length).toBe(0) // as before: logging never throws, and a line that cannot be written is dropped
  })
})
