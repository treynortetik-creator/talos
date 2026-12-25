// gate-reads: packages/protocol/src/address.ts packages/protocol/src/index.ts
import { describe, expect, it } from 'vitest'
import corpus from '../fixtures/address-corpus.json' with { type: 'json' }
import {
  isBlockedAddress,
  isBlockedHost,
  isBlockedHostname,
  isFleetLinkAddress,
  isLoopbackHost,
  isOnTailnet,
  isTailnetAddress,
  isTailnetName,
} from '../src/address.ts'

describe('isBlockedAddress: the corpus', () => {
  it.each(corpus.core)('refuses core %s', (a) => expect(isBlockedAddress(a)).toBe(true))
  it.each(corpus.alsoBlocked)('refuses %s', (a) => expect(isBlockedAddress(a)).toBe(true))
  it.each(corpus.embedded)('refuses embedded %s', (a) => expect(isBlockedAddress(a)).toBe(true))
  it.each(corpus.public)('allows public %s', (a) => expect(isBlockedAddress(a)).toBe(false))
  // an unknown value degrades to "refuse", never to "allow" (class 2)
  it.each(corpus.notAnAddress)('refuses text that is not exactly an address: %j', (a) =>
    expect(isBlockedAddress(a)).toBe(true),
  )
})

describe('the forms an attacker uses to hide a blocked IPv4 address', () => {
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
})

describe('hosts', () => {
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
  it('never lets loopback, link-local or the metadata address through, whatever the spelling', () => {
    for (const a of [...corpus.core.filter((x) => x !== '100.64.0.1'), ...corpus.embedded, ...corpus.alsoBlocked]) {
      if (isTailnetAddress(a)) continue
      expect(isFleetLinkAddress(a), a).toBe(false)
    }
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
