// The owner's own MagicDNS suffix, read from `tailscale status --json`. The status text here is written by hand in the shape the
// command prints (a real capture needs a signed-in tailnet, which a test never uses); only the two fields the reader uses are in it.
import { describe, expect, test } from 'bun:test'
import { parseTailnetSuffix, SUFFIX_CACHE_MS, TAILSCALE_BINARIES, tailnetSuffixReader } from '../../src/peer/tailnet.ts'

const status = (o: unknown) => JSON.stringify(o)

describe('the own tailnet suffix', () => {
  test('MagicDNSSuffix is used when present', () => {
    expect(
      parseTailnetSuffix(status({ MagicDNSSuffix: 'tail1234.ts.net', Self: { DNSName: 'mac.tail1234.ts.net.' } })),
    ).toBe('tail1234.ts.net')
  })
  test("else this machine's own name without its first label, trailing dot dropped", () => {
    expect(parseTailnetSuffix(status({ Self: { DNSName: 'Mac.Tail1234.ts.net.' } }))).toBe('tail1234.ts.net')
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
const OK = status({ MagicDNSSuffix: 'tail1234.ts.net' })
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
  test('missing from PATH but present at the app path: the suffix is read', async () => {
    const tried: string[] = []
    const read = tailnetSuffixReader({
      run: async (bin) => {
        tried.push(bin)
        if (bin === APP) return OK
        throw enoent(bin)
      },
    })
    expect(await read()).toEqual({ read: true, suffix: 'tail1234.ts.net' })
    expect(tried).toEqual(['tailscale', APP])
  })
  test('a program that runs but prints something else is skipped for the next place', async () => {
    const read = tailnetSuffixReader({ run: async (bin) => (bin === 'tailscale' ? 'Tailscale is stopped.' : OK) })
    expect(await read()).toEqual({ read: true, suffix: 'tail1234.ts.net' })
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

describe('remembering the suffix', () => {
  test('a cache hit runs nothing: one exec for two reads; after 10 minutes it asks again', async () => {
    let now = 1_000_000
    let execs = 0
    const read = tailnetSuffixReader({
      now: () => now,
      run: async () => {
        execs++
        return OK
      },
    })
    await read()
    now += SUFFIX_CACHE_MS - 1
    expect(await read()).toEqual({ read: true, suffix: 'tail1234.ts.net' })
    expect(execs).toBe(1)
    now += 2
    await read()
    expect(execs).toBe(2)
  })
  test('a failure is never remembered: the next read tries again and succeeds', async () => {
    let up = false
    let execs = 0
    const read = tailnetSuffixReader({
      bins: ['tailscale'],
      run: async (bin) => {
        execs++
        if (!up) throw enoent(bin)
        return OK
      },
    })
    expect(await read()).toEqual({ read: false })
    expect(await read()).toEqual({ read: false })
    expect(execs).toBe(2)
    up = true
    expect(await read()).toEqual({ read: true, suffix: 'tail1234.ts.net' })
  })
  test('after the cache ends and the program is gone, it is not served stale', async () => {
    let now = 0
    let up = true
    const read = tailnetSuffixReader({
      bins: ['tailscale'],
      now: () => now,
      run: async (bin) => {
        if (!up) throw enoent(bin)
        return OK
      },
    })
    await read()
    up = false
    now += SUFFIX_CACHE_MS + 1
    expect(await read()).toEqual({ read: false })
  })
})
