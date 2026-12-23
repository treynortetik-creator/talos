// The owner's own MagicDNS suffix, read from `tailscale status --json`. The status text here is written by hand in the shape the
// command prints (a real capture needs a signed-in tailnet, which a test never uses); only the two fields the reader uses are in it.
import { describe, expect, test } from 'bun:test'
import { parseTailnetSuffix, TAILSCALE_BINARIES, tailnetSuffixReader } from '../../src/peer/tailnet.ts'

const status = (o: unknown) => JSON.stringify(o)

describe('the own tailnet suffix', () => {
  test('MagicDNSSuffix is used when present', () => {
    expect(
      parseTailnetSuffix(status({ MagicDNSSuffix: 'tail1234.ts.net', Self: { DNSName: 'mac.tail1234.ts.net.' } })),
    ).toBe('tail1234.ts.net')
  })
  test('anything that is not a MagicDNS suffix is no suffix (a bare ts.net would cover every tailnet)', () => {
    for (const j of [
      status({ MagicDNSSuffix: 'ts.net' }),
      status({ MagicDNSSuffix: 'example.com' }),
      status({ MagicDNSSuffix: '' }),
      status({ MagicDNSSuffix: 5 }),
      status({ Self: { DNSName: 'mac.ts.net.' } }),
      status({ Self: { DNSName: 'nodots' } }),
      status({ Self: null }),
      status({}),
      status([]),
      status(null),
      'not json',
      '',
    ])
      expect(parseTailnetSuffix(j), j).toBeUndefined()
  })
})

const APP = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
const enoent = (bin: string) => Object.assign(new Error(`spawn ${bin} ENOENT`), { code: 'ENOENT' })

describe('finding the Tailscale program', () => {
  test('PATH first, then the places the usual installs put it (the Mac app has no CLI on PATH)', () => {
    expect([...TAILSCALE_BINARIES]).toEqual([
      'tailscale',
      APP,
      '/opt/homebrew/bin/tailscale',
      '/usr/local/bin/tailscale',
      '/usr/bin/tailscale',
    ])
  })
  test('no program anywhere, a timeout, or unreadable output: could not read, never a throw', async () => {
    const tried: string[] = []
    const none = tailnetSuffixReader({
      run: async (bin) => {
        tried.push(bin)
        throw enoent(bin)
      },
    })
    expect(await none()).toEqual({ read: false })
    expect(tried).toEqual([...TAILSCALE_BINARIES])
    const slow = tailnetSuffixReader({
      run: async () => {
        throw Object.assign(new Error('timed out'), { killed: true })
      },
    })
    expect(await slow()).toEqual({ read: false })
    expect(await tailnetSuffixReader({ run: async () => 'garbage' })()).toEqual({ read: false })
  })
})
