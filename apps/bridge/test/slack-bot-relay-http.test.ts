// The two bridge-signed Slack bot reads (#1812): only a 404 whose body is exactly {"error":"not_a_bot_connection"} means "gone".
// Any other answer (a plain 404 from a relay without the route, a 500, a bad body) is "the relay can't be asked", never "gone".
import { describe, expect, test } from 'bun:test'
import { generateBridgeKey } from '@talos-app/protocol'
import { RelayHttp, RelayHttpError } from '../src/relay-http.ts'

const KEY = await generateBridgeKey().then((k) => ({
  privateKey: k.privateKey,
  publicKeyB64: k.publicKeyB64,
  keyId: k.keyId,
}))
const CONN = 'cn_0123456789abcdefghijAB'

const http = (answer: (url: string) => Response) =>
  new RelayHttp('https://relay.example', () => KEY, (async (u: string) => answer(u)) as never, 30)

describe('getSlackBot', () => {
  test('only the exact not_a_bot_connection body is "gone"', async () => {
    const r = await http(() => Response.json({ error: 'not_a_bot_connection' }, { status: 404 })).getSlackBot(CONN)
    expect(r).toEqual({ kind: 'gone' })
  })

  test('every other answer is an error, never "gone"', async () => {
    const others: Response[] = [
      new Response('Not Found', { status: 404 }), // a relay without the route
      Response.json({ error: 'not_found' }, { status: 404 }),
      Response.json({ error: 'not_a_bot_connection', extra: 1 }, { status: 404 }),
      new Response('{"error":"not_a_bot_connection"}', { status: 500 }),
      Response.json({ error: 'not_a_bot_connection' }, { status: 200 }),
      new Response('', { status: 502 }),
      Response.json({ nope: true }, { status: 200 }), // a 200 that is not a bot
    ]
    for (const res of others) {
      const e = await http(() => res.clone())
        .getSlackBot(CONN)
        .catch((x) => x)
      expect(e).toBeInstanceOf(RelayHttpError)
    }
  })
})
