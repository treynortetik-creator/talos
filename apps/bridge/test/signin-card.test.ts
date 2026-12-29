import { expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  bindingFrom,
  buildDialogProof,
  composeSignInCard,
  createDeviceKey,
  editedHash,
  newId,
  SIGNIN_CODE_FIELD,
  SIGNIN_FILES,
  SignInFile,
  signOwnerFrame,
} from '@talos-app/protocol'
import { SignInDesk } from '../src/supervisor/signin-desk.ts'
import { tempHome } from './helpers.ts'

const GOOD = `GoodCode1234567890abcdefGHIJKLMNOPQRSTUVWXYZ0123456789-_#${'state'.repeat(16)}`
const LINK = 'https://claude.ai/oauth/authorize?code=true&state=abc123'

test('only a signed code for the active login is submitted, once, and no code remains on disk', async () => {
  const home = tempHome()
  const device = await createDeviceKey()
  const submitted: string[] = []
  const now = Date.now()
  let run = 1
  const desk = new SignInDesk({
    home,
    now: () => now,
    signIn: {
      state: () => ({ phase: 'waiting', attempt: 1, url: LINK, wantsCode: true, error: null }),
      waiting: () => ({ run, thread: 'trip', endsAtMs: now + 60_000 }),
      submitCode: async (code) => {
        submitted.push(code)
        return { ok: true }
      },
    },
    pinnedKey: (id) => (id === device.deviceId ? device.publicJwk : undefined),
    audit: () => {},
  })
  await desk.tick()
  const state = join(home, SIGNIN_FILES.state)
  const prompt = SignInFile.parse(JSON.parse(readFileSync(state, 'utf8'))).prompt
  if (!prompt) throw Error('missing login prompt')
  const card = composeSignInCard({ card_id: newId('c'), prompt, thread_id: 'trip', thread_name: 'Trip', now })
  if (!card) throw Error('missing sign-in card')
  const binding = bindingFrom(card)
  const edited = { fields: [{ key: SIGNIN_CODE_FIELD, value: GOOD }] }
  const at = new Date(now).toISOString()
  const signed = await signOwnerFrame(
    {
      type: 'card.resolve',
      ts: at,
      device_id: device.deviceId,
      card_id: card.id,
      action: 'primary',
      payload_hash: card.payload_hash,
      edited,
      edited_hash: editedHash(binding, edited),
    },
    device.privateKey,
  )
  const answer = join(home, SIGNIN_FILES.answer)
  const submit = async (frame: typeof signed) => {
    writeFileSync(answer, JSON.stringify({ v: 1, at, signin_id: prompt.id, proof: buildDialogProof(frame, binding) }))
    await desk.tick()
    expect(existsSync(answer)).toBe(false)
    expect(existsSync(`${answer}.taken`)).toBe(false)
  }
  await submit({ ...signed, osig: 'A'.repeat(86) })
  expect(submitted).toEqual([])
  await submit(signed)
  await submit(signed)
  run++
  await desk.tick()
  await submit(signed)
  expect(submitted).toEqual([GOOD])
  expect(readFileSync(state, 'utf8')).not.toContain(GOOD)
})
test('leaves no code the last one had taken, and says at once that its link is gone', () => {
  const home = tempHome()
  const taken = join(home, `${SIGNIN_FILES.answer}.taken`)
  const state = join(home, SIGNIN_FILES.state)
  writeFileSync(taken, 'a code')
  writeFileSync(state, JSON.stringify({ v: 1, at: '2026-11-07T10:00:00.000Z' }))
  new SignInDesk({
    home,
    signIn: { state: () => ({ phase: 'idle' }), waiting: () => null, submitCode: async () => ({ ok: true }) },
    pinnedKey: () => undefined,
    audit: () => {},
    now: () => Date.parse('2026-11-08T10:00:00.000Z'),
  })
  expect(existsSync(taken)).toBe(false)
  expect(SignInFile.parse(JSON.parse(readFileSync(state, 'utf8')))).toEqual({
    v: 1,
    at: '2026-11-08T10:00:00.000Z',
  })
})
