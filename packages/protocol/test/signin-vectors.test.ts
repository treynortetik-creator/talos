// gate-reads: packages/protocol/fixtures/signin/vectors.json
// The sign-in card's shared vectors (fixtures/signin/vectors.json): the TypeScript checks and the Mac app's Swift twin
// (SignInRulesTests.swift) read the same file and must give the same answers, reason for reason. Signed with the committed test
// device key. The generator that made them is in git at cd08afee5.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  cleanSignInCode,
  parseDialogFile,
  SignInAnswerFile,
  SignInAppFile,
  SignInFile,
  type SignInPromptT,
  signInUrlAllowed,
  verifySignInAnswer,
} from '../src/index.ts'
import { loadTestKey } from './helpers.ts'

const FILE = new URL('../fixtures/signin/vectors.json', import.meta.url)
type Vectors = {
  now: string
  prompt: SignInPromptT
  urls: Array<{ url: string; ok: boolean }>
  screens: Array<{ name: string; rows: string[]; url: string | null }>
  codes: Array<{ code: string; clean: string | null }>
  answers: Array<{ name: string; file: unknown; prompt?: SignInPromptT; paired?: false; why?: string; code?: string }>
  answer_files: Array<{ name: string; text: string; ok: boolean }>
  app_files: Array<{ name: string; text: string; ok: boolean }>
  state_files: Array<{ name: string; file: unknown }>
}

const v = JSON.parse(readFileSync(FILE, 'utf8')) as Vectors

describe('the shared sign-in vectors', () => {
  const key = loadTestKey()

  it('links', () => {
    expect(v.urls.filter((u) => u.ok).length).toBeGreaterThan(3)
    for (const u of v.urls) expect(signInUrlAllowed(u.url), u.url).toBe(u.ok)
  })

  it('codes', () => {
    for (const c of v.codes) expect(cleanSignInCode(c.code), JSON.stringify(c.code)).toBe(c.clean)
  })

  it('signed answers, reason for reason', async () => {
    for (const a of v.answers) {
      const verdict = await verifySignInAnswer(a.file, {
        pinnedKey: (id) => (a.paired !== false && id === key.deviceId ? key.publicJwk : undefined),
        nowMs: Date.parse(v.now),
        prompt: a.prompt ?? v.prompt,
      })
      if (a.why === undefined) expect(verdict, a.name).toMatchObject({ ok: true, code: a.code })
      else expect(verdict, a.name).toEqual({ ok: false, why: a.why })
    }
  })

  it('files', () => {
    for (const f of v.answer_files) expect(parseDialogFile(SignInAnswerFile, f.text) !== null, f.name).toBe(f.ok)
    for (const f of v.app_files) expect(parseDialogFile(SignInAppFile, f.text) !== null, f.name).toBe(f.ok)
    for (const f of v.state_files) expect(SignInFile.safeParse(f.file).success, f.name).toBe(true)
  })
})
