// The last lines of a quiet session's pane, shown in the app under the "has been quiet" notice: at most 3 lines of 100 characters, every one
// passed through the shared redact() (and an email mask, which redact has not got) before it leaves the supervisor and again before the bridge
// sends it. The lines ride an ephemeral frame, never the notice, so nothing here is stored or pushed.
import { describe, expect, it as test } from 'vitest'
import { PANE_LINE_CHARS, sanitizePaneLines } from '../src/quiet-lines.ts'

const GH = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`

describe('sanitizePaneLines', () => {
  test('a secret across the 100-character cut is redacted BEFORE the cut, never half shown', () => {
    const line = `${'x '.repeat(45)}token=${GH} tail`
    const out = sanitizePaneLines([line])[0] as string
    expect(out).not.toContain(GH.slice(0, 12))
    expect([...out].length).toBeLessThanOrEqual(PANE_LINE_CHARS)
  })
})

const GH2 = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`
/** Any run of `n` characters of `secret` showing in `out`: a half of it is still a leak. */
const leaks = (out: string[], secret: string, n = 10) => {
  const all = out.join('\n')
  for (let i = 0; i + n <= secret.length; i++) if (all.includes(secret.slice(i, i + n))) return secret.slice(i, i + n)
  return null
}

describe('a secret wrapped across rows (Ink wraps at the pane width)', () => {
  test('a ghp_ token split at EVERY position across two rows shows no part of it', () => {
    for (let cut = 6; cut < GH2.length - 4; cut++) {
      const out = sanitizePaneLines(['something before', GH2.slice(0, cut), GH2.slice(cut)])
      expect(leaks(out, GH2), `cut at ${cut}`).toBeNull()
    }
  })
})

describe('an invisible character inside a token does not split it', () => {
  test('a zero-width space, a soft hyphen and a bidi mark in the middle of a token', () => {
    for (const mark of ['​', '­', '‮', '﻿']) {
      const split = `${GH2.slice(0, 20)}${mark}${GH2.slice(20)}`
      const out = sanitizePaneLines([`token ${split} end`])
      expect(leaks(out, GH2), JSON.stringify(mark)).toBeNull()
    }
  })
})

describe('what the shared redact() does not know', () => {
  test('a private key: every row from BEGIN through END is dropped; with no END visible, everything after BEGIN', () => {
    const body = [
      'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAA',
      'AAtzc2gtZWQyNTUxOQAAACD1Zk3w9c',
      'xyz',
    ]
    const whole = sanitizePaneLines([
      'before',
      '-----BEGIN OPENSSH PRIV' + 'ATE KEY-----',
      ...body,
      '-----END OPENSSH PRIVATE KEY-----',
      'after',
    ])
    expect(whole).toEqual(['before', 'after'])
    const open = sanitizePaneLines(['before', '-----BEGIN RSA PRIV' + 'ATE KEY-----', ...body])
    expect(open).toEqual(['before'])
  })

  test('a password after -p with no space (mysql), after PGPASSWORD with a space, and "passphrase is: x"', () => {
    const out = sanitizePaneLines([
      'mysql -u root -phunter2 mydb',
      'export PGPASSWORD hunter2',
      'the passphrase is: hunter2',
      'password is hunter2',
    ])
    expect(out.join('\n')).not.toContain('hunter2')
    expect(out.length).toBe(3)
  })
})

describe('a secret inside a slash-joined run is not taken for a path', () => {
  const AWS = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
  test.each([
    ['inside a longer slash run', `key/${AWS}`, 'wJalrXUtnFEMI'],
    ['with a slash and more after it', `${AWS}/x`, 'bPxRfiCYEXAMPLE'],
    ['after a path', `/home/alex/${AWS}`, 'K7MDENG'],
    ['split into mixed segments', 'abcDEF1234/ghiJKL5678/mnoPQR9012/stuVWX3456', 'ghiJKL5678'],
    ['behind a token prefix segment', 'ghp/a1B2c3D4e5F6/g7H8i9J0k1L2/m3N4o5P6q7R8', 'a1B2c3D4e5F6'],
    [
      'an S3 style path with an AKIA id',
      's3/AKI' + 'AIOSFODNN7EXAMPLE/wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      'bPxRfiCYEXAMPLE',
    ],
  ])('%s is masked', (_why, row, piece) => {
    for (const shown of [row, `see ${row}`, `${row} and more words`]) {
      expect(sanitizePaneLines([shown]).join('\n'), shown).not.toContain(piece)
    }
  })
})

test('an END line with no BEGIN before it drops every row before it, and itself', () => {
  expect(sanitizePaneLines(['tail9Qx+/a', 'Zm9v==', '-----END OPENSSH PRIVATE KEY-----'])).toEqual([])
  expect(sanitizePaneLines(['an earlier line', 'tail9Qx+/a', '-----END RSA PRIVATE KEY-----', 'after'])).toEqual([
    'after',
  ])
})
