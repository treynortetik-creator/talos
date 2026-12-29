// The owner's own MagicDNS suffix, read from `tailscale status --json`. The status text here is written by hand in the shape the
// command prints (a real capture needs a signed-in tailnet, which a test never uses); only the two fields the reader uses are in it.
import { describe, expect, test } from 'bun:test'
import { BlockedAddressError, checkedLookup } from '@talos-app/protocol/guarded-fetch'
import { guardedWith } from '../../src/peer/service.ts'
import { parseTailnetSuffix } from '../../src/peer/tailnet.ts'

const status = (o: unknown) => JSON.stringify(o)

describe('the own tailnet suffix', () => {
  test('anything that is not a MagicDNS suffix is no suffix (a bare ts.net would cover every tailnet)', () => {
    expect(parseTailnetSuffix(status({ MagicDNSSuffix: 'ts.net' }))).toBeUndefined()
    expect(parseTailnetSuffix(status({ MagicDNSSuffix: 'team.ts.net' }))).toBe('team.ts.net')
  })
})

// Use the socket's actual address check and stop before connecting to a machine.
test('only a machine on the owner’s tailnet can resolve to a tailnet address', async () => {
  const send = guardedWith(
    async () => ['fd7a:115c:a1e0::1'],
    async () => ({ read: true, suffix: 'team.ts.net' }),
    (options) => (input) =>
      new Promise<Response>((resolve, reject) => {
        const host = new URL(String(input)).hostname
        checkedLookup(options)(host, {}, (error) => (error ? reject(error) : resolve(new Response())))
      }),
  )
  expect((await send('https://mac.team.ts.net/hook/peer/cn_x', {})).ok).toBe(true)
  await expect(send('https://mac.other.ts.net/hook/peer/cn_x', {})).rejects.toBeInstanceOf(BlockedAddressError)
})
