import { describe, expect, it } from 'vitest'
import {
  checkPeerInboxUrl,
  cleanPastedLinkCode,
  formatPeerLinkCode,
  parsePeerLinkCode,
  peerInboxUrl,
} from '../src/index.ts'

const CONN = 'cn_abcdefghijklmnopqrstuv'
const AT = String.fromCharCode(64) // userinfo separator, kept out of the source text
const TOKEN = 'A'.repeat(43)

describe('link code', () => {
  it('refuses a wrong host, scheme, shape or token', () => {
    const bad = [
      `talos-link:127.0.0.1/${CONN}/${TOKEN}`,
      `talos-link:8.8.8.8/${CONN}/${TOKEN}`,
      `talos-link:[::1]/${CONN}/${TOKEN}`,
      `talos-link:relay.example.com:8443/${CONN}/${TOKEN}`,
      `talos-link:relay.example.com:80/${CONN}/${TOKEN}`,
      `talos-link:user${AT}relay.example.com/${CONN}/${TOKEN}`,
      `talos-link:localhost/${CONN}/${TOKEN}`,
      `talos-link:intranet/${CONN}/${TOKEN}`,
      `talos-link:2130706433/${CONN}/${TOKEN}`,
      `talos-link:Relay.Example.com/${CONN}/${TOKEN}`,
      `http://relay.example.com/${CONN}/${TOKEN}`,
      `talos-link:relay.example.com/${CONN}/${TOKEN}/x`,
      `talos-link:relay.example.com/${CONN}/${TOKEN}?a=1`,
      `talos-link:relay.example.com/${CONN}`,
      `talos-link:relay.example.com/cn_short/${TOKEN}`,
      `talos-link:relay.example.com/${CONN}/short`,
      `talos-link:relay.example.com/${CONN}/${TOKEN} x`,
      '',
    ]
    for (const b of bad) expect(parsePeerLinkCode(b).ok, b).toBe(false)
  })
})

describe('inbox url rule', () => {
  it('builds and accepts only the https inbox shape', () => {
    const u = peerInboxUrl('https://relay.example.com', CONN)
    expect(u).toBe(`https://relay.example.com/hook/peer/${CONN}`)
    expect(checkPeerInboxUrl(u)).toBe(u)
    for (const b of [
      `http://relay.example.com/hook/peer/${CONN}`,
      `https://127.0.0.1/hook/peer/${CONN}`,
      `https://10.0.0.5/hook/peer/${CONN}`,
      `https://localhost/hook/peer/${CONN}`,
      `https://relay.example.com:8443/hook/peer/${CONN}`,
      `https://u:p${AT}relay.example.com/hook/peer/${CONN}`,
      `https://relay.example.com/hook/peer/${CONN}?x=1`,
      `https://relay.example.com/other/${CONN}`,
      `https://relay.example.com/hook/peer/${CONN}/claim`,
    ])
      expect(checkPeerInboxUrl(b), b).toBeNull()
  })
})

describe('cleanPastedLinkCode', () => {
  const code = `talos-link:a.example.com/cn_abcdefghijklmnopqrstuv/${'A'.repeat(43)}`
  it.each([
    [`<${code}>`],
    [`"${code}"`],
    [`'${code}'`],
    [`\`${code}\``],
    [`${code},`],
    [`${code}.`],
    [`  <${code}>.  `],
    [`"${code}".`],
  ])('a wrapped code parses (%#)', (wrapped) => {
    expect(parsePeerLinkCode(cleanPastedLinkCode(wrapped)).ok).toBe(true)
  })
})

describe('a tailnet relay (fleet): the host rules', () => {
  it('a MagicDNS name makes a link code and an inbox url; a tailnet IP literal does not (https needs a name)', () => {
    const host = 'mac.tail1234.ts.net'
    const code = formatPeerLinkCode(`https://${host}`, CONN, TOKEN)
    expect(code).toBe(`talos-link:${host}/${CONN}/${TOKEN}`)
    expect(parsePeerLinkCode(code as string).ok).toBe(true)
    const u = peerInboxUrl(`https://${host}`, CONN)
    expect(checkPeerInboxUrl(u)).toBe(u)
    for (const lit of ['100.101.102.103', '[fd7a:115c:a1e0::1]']) {
      expect(formatPeerLinkCode(`https://${lit}`, CONN, TOKEN), lit).toBeNull()
      expect(parsePeerLinkCode(`talos-link:${lit}/${CONN}/${TOKEN}`).ok, lit).toBe(false)
      expect(checkPeerInboxUrl(peerInboxUrl(`https://${lit}`, CONN)), lit).toBeNull()
    }
  })
})
