// gate-reads: packages/protocol/src/address.ts packages/protocol/src/index.ts
// The one web-address check. Every entry point in the repo runs the same corpus (fixtures/address-corpus.json).
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import corpus from '../fixtures/address-corpus.json' with { type: 'json' }
import {
  findBlockedAddress,
  isBlockedAddress,
  isBlockedHost,
  isBlockedHostname,
  isFleetLinkAddress,
  isIpLiteral,
  isLoopbackHost,
  isOnTailnet,
  isTailnetAddress,
  isTailnetName,
  normalizeHost,
  parseIPv4,
  parseIPv6,
} from '../src/address.ts'

describe('isBlockedAddress: the corpus', () => {
  it('the core set is the 19 addresses every entry point must agree on', () => {
    expect(corpus.core).toHaveLength(19)
    expect(new Set(corpus.core).size).toBe(19)
  })
  it.each(corpus.core)('refuses core %s', (a) => expect(isBlockedAddress(a)).toBe(true))
  it.each(corpus.alsoBlocked)('refuses %s', (a) => expect(isBlockedAddress(a)).toBe(true))
  it.each(corpus.embedded)('refuses embedded %s', (a) => expect(isBlockedAddress(a)).toBe(true))
  it.each(corpus.public)('allows public %s', (a) => expect(isBlockedAddress(a)).toBe(false))
  // an unknown value degrades to "refuse", never to "allow" (class 2)
  it.each(corpus.notAnAddress)('refuses text that is not exactly an address: %j', (a) =>
    expect(isBlockedAddress(a)).toBe(true),
  )
  it('brackets around a v6 literal do not change the verdict', () => {
    for (const a of corpus.core.filter((x) => x.includes(':'))) expect(isBlockedAddress(`[${a}]`)).toBe(true)
    expect(isBlockedAddress('[2606:4700:4700::1111]')).toBe(false)
  })
})

describe('the corpus carries the blocked IPv4 ranges inside every IPv6 wrapper', () => {
  const hex = (n: number) => n.toString(16)
  const bases = [
    '169.254.169.254',
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.5',
    '10.255.255.255',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '192.168.255.255',
  ]
  // built here from the dotted address, never copied from the fixture, so the fixture cannot drift from what it claims
  const built = bases.flatMap((v4) => {
    const [p, q, r, s] = v4.split('.').map(Number) as [number, number, number, number]
    const [hi, lo] = [(p << 8) | q, (r << 8) | s]
    return [
      `::ffff:${v4}`,
      `::ffff:${hex(hi)}:${hex(lo)}`,
      `::${hex(hi)}:${hex(lo)}`,
      `64:ff9b::${hex(hi)}:${hex(lo)}`,
      `2002:${hex(hi)}:${hex(lo)}::1`,
      `2001:0:4136:e378:8000:63bf:${hex(hi ^ 0xffff)}:${hex(lo ^ 0xffff)}`, // Teredo: the client address is XOR-obfuscated
    ]
  })
  const listed = new Set([...corpus.core, ...corpus.alsoBlocked, ...corpus.embedded])
  it.each(built)('%s is blocked and is in the corpus', (a) => {
    expect(isBlockedAddress(a)).toBe(true)
    expect(listed.has(a)).toBe(true)
  })
  it('a public IPv4 address in the same wrappers (all but Teredo, which is refused whole) is allowed', () => {
    expect(isBlockedAddress('::ffff:8.8.8.8')).toBe(false)
    expect(isBlockedAddress('64:ff9b::808:808')).toBe(false)
    expect(isBlockedAddress('2002:808:808::1')).toBe(false)
    expect(isBlockedAddress('2001:0:4136:e378:8000:63bf:f7f7:f7f7')).toBe(true)
  })
})

describe('every blocked range: first and last address are blocked, the addresses just outside are not', () => {
  // the table lives in the corpus, so the kit's Python copy runs the same one (kit/scripts/test-address.sh)
  it.each(corpus.rangeEdges)('$range', ({ first, last, before, after }) => {
    expect(isBlockedAddress(first), first).toBe(true)
    expect(isBlockedAddress(last), last).toBe(true)
    if (before) expect(isBlockedAddress(before), before).toBe(false)
    if (after) expect(isBlockedAddress(after), after).toBe(false)
  })
  it('the link-local range is blocked whole, not only the metadata address (169.254.170.2 serves container credentials)', () => {
    for (const a of ['169.254.0.1', '169.254.170.2', '169.254.169.253']) expect(isBlockedAddress(a), a).toBe(true)
  })
})

describe('the forms an attacker uses to hide a blocked IPv4 address', () => {
  it.each([
    ['IPv4-mapped, dotted', '::ffff:169.254.169.254'],
    ['IPv4-mapped, hex', '::ffff:a9fe:a9fe'],
    ['IPv4-mapped, long zeros', '0:0:0:0:0:ffff:a9fe:a9fe'],
    ['IPv4-mapped, upper case', '::FFFF:A9FE:A9FE'],
    ['IPv4-compatible', '::169.254.169.254'],
    ['IPv4-compatible, hex', '::a9fe:a9fe'],
    ['translated (SIIT)', '::ffff:0:a9fe:a9fe'],
    ['NAT64 well-known prefix', '64:ff9b::169.254.169.254'],
    ['NAT64 local-use prefix', '64:ff9b:1::a9fe:a9fe'],
    ['6to4 wrapping the metadata address', '2002:a9fe:a9fe::'],
    ['6to4 wrapping loopback', '2002:7f00:1::'],
    ['loopback written out', '0:0:0:0:0:0:0:1'],
    ['zone id on link-local', 'fe80::1%en0'],
  ])('%s: %s', (_n, a) => expect(isBlockedAddress(a)).toBe(true))

  it('decimal, octal, hex and short IPv4 spellings are never accepted as addresses', () => {
    for (const a of ['2130706433', '0x7f000001', '0x7f.0.0.1', '0177.0.0.1', '0177.0.0.01', '127.1', '127.0.1', '0']) {
      expect(parseIPv4(a), a).toBeNull()
      expect(isBlockedAddress(a), a).toBe(true)
      expect(isBlockedHost(a), a).toBe(true)
    }
  })
  it('the URL parser turns those spellings into the plain address, which is then refused', () => {
    for (const h of [
      'http://2130706433/',
      'http://0x7f.1/',
      'http://0177.0.0.1/',
      'http://127.1/',
      'http://0/',
      'http://169.254.169.254./',
      'http://[::ffff:127.0.0.1]/',
      'http://[0:0:0:0:0:0:0:1]/',
      'http://１２７.0.0.1/',
    ])
      expect(isBlockedHost(new URL(h).hostname), h).toBe(true)
  })
  it('a public IPv4 inside a mapped / NAT64 / 6to4 wrapper is judged as that public address', () => {
    for (const a of ['::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1'])
      expect(isBlockedAddress(a), a).toBe(false)
  })
})

describe('boundaries of each IPv4 range', () => {
  it.each([
    ['0.0.0.0', true],
    ['0.255.255.255', true],
    ['1.0.0.0', false],
    ['9.255.255.255', false],
    ['10.0.0.0', true],
    ['11.0.0.0', false],
    ['100.63.255.255', false],
    ['100.64.0.0', true],
    ['100.127.255.255', true],
    ['100.128.0.0', false],
    ['126.255.255.255', false],
    ['127.255.255.255', true],
    ['128.0.0.0', false],
    ['169.253.255.255', false],
    ['169.254.0.0', true],
    ['169.255.0.0', false],
    ['172.15.255.255', false],
    ['172.16.0.0', true],
    ['172.31.255.255', true],
    ['172.32.0.0', false],
    ['192.0.0.0', true],
    ['192.0.1.0', false],
    ['192.0.2.255', true],
    ['192.167.255.255', false],
    ['192.168.0.0', true],
    ['192.169.0.0', false],
    ['198.17.255.255', false],
    ['198.18.0.0', true],
    ['198.19.255.255', true],
    ['198.20.0.0', false],
    ['198.51.100.0', true],
    ['203.0.113.255', true],
    ['223.255.255.255', false],
    ['224.0.0.0', true],
    ['255.255.255.255', true],
  ])('%s -> %s', (a, want) => expect(isBlockedAddress(a)).toBe(want))
})

describe('parsers', () => {
  it('parseIPv6 handles :: at either end, in the middle, and a dotted tail', () => {
    expect(parseIPv6('::')).toEqual([0, 0, 0, 0, 0, 0, 0, 0])
    expect(parseIPv6('1::')).toEqual([1, 0, 0, 0, 0, 0, 0, 0])
    expect(parseIPv6('::1')).toEqual([0, 0, 0, 0, 0, 0, 0, 1])
    expect(parseIPv6('1:2::7:8')).toEqual([1, 2, 0, 0, 0, 0, 7, 8])
    expect(parseIPv6('::ffff:1.2.3.4')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x102, 0x304])
  })
  it.each([
    '1::2::3',
    ':::',
    '1:2:3:4:5:6:7',
    '1:2:3:4:5:6:7:8:9',
    'g::1',
    '12345::',
    '::1.2.3',
    '::1.2.3.256',
    '1.2.3.4',
  ])('parseIPv6 rejects %j', (a) => expect(parseIPv6(a)).toBeNull())
  it('a one-million-character string is refused quickly and without hanging the parser', () => {
    expect(isBlockedAddress('1'.repeat(1_000_000))).toBe(true)
    expect(isBlockedAddress(':'.repeat(1_000_000))).toBe(true)
    expect(isBlockedAddress(`${'0:'.repeat(500_000)}1`)).toBe(true)
  })
})

describe('hosts', () => {
  it('normalizeHost drops brackets, case and every trailing dot', () => {
    expect(normalizeHost('[::1]')).toBe('::1')
    expect(normalizeHost('LocalHost.')).toBe('localhost')
    expect(normalizeHost('127.0.0.1..')).toBe('127.0.0.1')
  })
  it('isBlockedHost: literals and number-shaped hosts are judged before any lookup; real names are not', () => {
    expect(isBlockedHost('127.0.0.1.')).toBe(true) // trailing dot
    expect(isBlockedHost('[fe80::1]')).toBe(true)
    expect(isBlockedHost('')).toBe(true)
    expect(isBlockedHost('93.184.216.34')).toBe(false)
    expect(isBlockedHost('feeds.example.org')).toBe(false) // a name: resolve it, then check the addresses
    expect(isBlockedHost('127.0.0.1.nip.io')).toBe(false) // still a name; its resolved address decides
  })
  it('isBlockedHostname names the hosts that are never public, with or without a trailing dot', () => {
    for (const h of [
      'localhost',
      'localhost.',
      'LOCALHOST',
      'a.localhost',
      'printer.local',
      'metadata.google.internal',
      'db.internal.',
      'intranet',
    ])
      expect(isBlockedHostname(h), h).toBe(true)
    for (const h of ['example.com', 'localhost.example.com', 'internal.example.com', 'a.b.co'])
      expect(isBlockedHostname(h), h).toBe(false)
  })
  it('isIpLiteral', () => {
    expect(isIpLiteral('[::1]')).toBe(true)
    expect(isIpLiteral('8.8.8.8.')).toBe(true)
    expect(isIpLiteral('example.com')).toBe(false)
    expect(isIpLiteral('127.1')).toBe(false)
  })
  it('isLoopbackHost is the named exception: localhost and 127/8 / ::1, never a name that starts with 127.', () => {
    for (const h of ['localhost', 'localhost.', '127.0.0.1', '127.9.9.9', '[::1]', '::ffff:127.0.0.1'])
      expect(isLoopbackHost(h), h).toBe(true)
    for (const h of [
      '127.evil.example.com',
      '127.0.0.1.evil.example.com',
      '10.0.0.1',
      '169.254.169.254',
      'localhost.evil.com',
      '::2',
      '8.8.8.8',
      '',
    ])
      expect(isLoopbackHost(h), h).toBe(false)
  })
  it('findBlockedAddress returns the offender, and one bad address among good ones is enough', () => {
    expect(findBlockedAddress(['93.184.216.34', '2606:4700:4700::1111'])).toBeUndefined()
    expect(findBlockedAddress(['93.184.216.34', '10.0.0.5', '8.8.8.8'])).toBe('10.0.0.5')
    expect(findBlockedAddress([])).toBeUndefined() // callers refuse an empty list themselves; see guarded-fetch tests
  })
})

describe('the module stays usable in the browser bundle', () => {
  it('address.ts imports nothing from node:', () => {
    const src = readFileSync(new URL('../src/address.ts', import.meta.url), 'utf8')
    expect(src).not.toMatch(/from\s+['"]node:/)
    const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
    expect(index).toContain("'./address.ts'")
    expect(index).not.toContain('guarded-fetch')
  })
})

describe('tailnet addresses: allowed on the fleet-link path only', () => {
  it('the general check still blocks every tailnet address (CGNAT stays blocked for push, webhooks, previews, the address bar)', () => {
    for (const a of corpus.tailnet.allowedOnFleetPath) expect(isBlockedAddress(a), a).toBe(true)
    expect(isBlockedAddress('100.101.102.103')).toBe(true)
    expect(isBlockedAddress('fd7a:115c:a1e0::1')).toBe(true)
    expect(isBlockedAddress('[fd7a:115c:a1e0::1]')).toBe(true)
    expect(isBlockedHost('100.101.102.103')).toBe(true)
    expect(isBlockedHost('fd7a:115c:a1e0::1')).toBe(true)
    expect(corpus.core).toContain('100.64.0.1') // the shared 19 are untouched
  })
  it.each(corpus.tailnet.allowedOnFleetPath)('the fleet path allows %s', (a) => {
    expect(isTailnetAddress(a)).toBe(true)
    expect(isFleetLinkAddress(a)).toBe(true)
  })
  it.each(corpus.tailnet.stillRefusedOnFleetPath)('the fleet path still refuses %s', (a) => {
    expect(isTailnetAddress(a)).toBe(false)
    expect(isFleetLinkAddress(a)).toBe(false)
  })
  it('the addresses just outside 100.64.0.0/10 are public: not tailnet, allowed everywhere', () => {
    for (const a of corpus.tailnet.publicNeighbours) {
      expect(isTailnetAddress(a), a).toBe(false)
      expect(isBlockedAddress(a), a).toBe(false)
      expect(isFleetLinkAddress(a), a).toBe(true)
    }
  })
  it('never lets loopback, link-local or the metadata address through, whatever the spelling', () => {
    for (const a of [...corpus.core.filter((x) => x !== '100.64.0.1'), ...corpus.embedded, ...corpus.alsoBlocked]) {
      if (isTailnetAddress(a)) continue
      expect(isFleetLinkAddress(a), a).toBe(false)
    }
  })
  it('public addresses stay allowed, and text that is not exactly an address stays refused', () => {
    for (const a of corpus.public) expect(isFleetLinkAddress(a), a).toBe(true)
    for (const a of corpus.notAnAddress) expect(isFleetLinkAddress(a), a).toBe(false)
    for (const a of ['100.101.102', '100.101.102.103.4', '0x64.0x65.0x66.0x67', '1667457891', 'fd7a:115c:a1e0'])
      expect(isFleetLinkAddress(a), a).toBe(false)
  })
  it('a MagicDNS name is recognised by suffix only; an address is never a name', () => {
    for (const h of ['mac.tail1234.ts.net', 'MAC.Tail1234.TS.NET.', 'a.ts.net']) expect(isTailnetName(h), h).toBe(true)
    for (const h of [
      'ts.net',
      'evilts.net',
      'mac.ts.net.evil.com',
      'mac.tail1234.ts.net.example.com',
      '100.101.102.103',
      '',
    ])
      expect(isTailnetName(h), h).toBe(false)
  })
})

describe('isOnTailnet: a name under the own MagicDNS suffix', () => {
  it('is true only for a name strictly under the suffix', () => {
    expect(isOnTailnet('mac.tail1234.ts.net', 'tail1234.ts.net')).toBe(true)
    expect(isOnTailnet('Mac.Tail1234.TS.NET.', 'tail1234.ts.net.')).toBe(true)
    expect(isOnTailnet('a.b.tail1234.ts.net', 'tail1234.ts.net')).toBe(true)
  })
  it('is false for another tailnet, a lookalike, the suffix itself, no suffix, or a suffix that is not a MagicDNS name', () => {
    for (const h of [
      'mac.other99.ts.net',
      'mac.tail1234.ts.net.evil.com',
      'xtail1234.ts.net',
      'tail1234.ts.net',
      '100.101.102.103',
      '',
    ])
      expect(isOnTailnet(h, 'tail1234.ts.net'), h).toBe(false)
    expect(isOnTailnet('mac.tail1234.ts.net', undefined)).toBe(false)
    for (const bad of ['', 'ts.net', 'net', 'example.com', '100.101.102.103', '.ts.net'])
      expect(isOnTailnet('mac.tail1234.ts.net', bad), bad).toBe(false)
    expect(isOnTailnet('mac.ts.net', 'ts.net')).toBe(false) // the bare suffix would cover every tailnet
  })
})
