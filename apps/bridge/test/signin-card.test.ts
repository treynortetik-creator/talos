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
  SIGNIN_NOT_TAKEN_TEXT,
  SignInFile,
  signOwnerFrame,
} from '@talos-app/protocol'
import { SignInCards } from '../src/signin-card.ts'
import { SignInDesk } from '../src/supervisor/signin-desk.ts'
import { tempHome } from './helpers.ts'

const GOOD = `GoodCode1234567890abcdefGHIJKLMNOPQRSTUVWXYZ0123456789-_#${'state'.repeat(16)}`
const LINK = 'https://claude.ai/oauth/authorize?code=true&state=abc123'

test('of two desks the one whose login waits takes the signed code, once; the bridge takes back what nobody took', async () => {
  const home = tempHome()
  const device = await createDeviceKey()
  const submitted: string[] = []
  const now = Date.now()
  let run = 1
  const newDesk = (name: string) =>
    new SignInDesk({
      home,
      now: () => now,
      signIn: {
        state: () => ({ phase: 'waiting', attempt: 1, url: LINK, wantsCode: true, error: null }),
        waiting: () => ({ run, thread: 'trip', endsAtMs: now + 60_000 }),
        submitCode: async (code) => {
          submitted.push(name + code)
          return { ok: true }
        },
      },
      pinnedKey: (id) => (id === device.deviceId ? device.publicJwk : undefined),
      audit: () => {},
    })
  const desk = newDesk('')
  await desk.tick()
  const state = join(home, SIGNIN_FILES.state)
  const offered = () => SignInFile.parse(JSON.parse(readFileSync(state, 'utf8'))).prompt
  const prompt = offered()
  if (!prompt) throw Error('missing login prompt')
  const other = newDesk('other ')
  await other.tick()
  expect(offered()).toEqual(prompt)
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
  const submit = async (frame: typeof signed, stays = false) => {
    writeFileSync(answer, JSON.stringify({ v: 1, at, signin_id: prompt.id, proof: buildDialogProof(frame, binding) }))
    await other.tick()
    expect(existsSync(answer)).toBe(true)
    await desk.tick()
    expect(existsSync(answer)).toBe(stays)
    expect(existsSync(`${answer}.taken`)).toBe(false)
  }
  await submit({ ...signed, osig: 'A'.repeat(86) })
  await submit(signed)
  await submit(signed)
  run++
  await submit(signed, true)
  expect(submitted).toEqual([GOOD])
  expect(readFileSync(state, 'utf8')).not.toContain(GOOD)
  // a bridge started since then: its record of the card is all it has
  const kv = new Map([[`signin:${prompt.id}`, JSON.stringify({ card_id: card.id, phase: 'answering', at: now })]])
  const sent: unknown[] = []
  const ctx = {
    mode: 'live',
    paths: { home },
    clock: { now: () => now + 120_000 },
    store: { kvGet: (k: string) => kv.get(k), kvSet: kv.set.bind(kv), kvKeys: () => [...kv.keys()] },
    ledger: { get: () => ({ id: card.id }), finish: () => true },
    transport: { sendDurable: async (f: unknown) => sent.push(f) },
  }
  new SignInCards(ctx as never, () => '').tick()
  expect(sent).toMatchObject([{ state: 'failed', result: { text: SIGNIN_NOT_TAKEN_TEXT, ran: false } }])
  expect(JSON.parse([...kv.values()][0] ?? '')).toMatchObject({ phase: 'over', redo: true })
  expect(existsSync(answer)).toBe(false)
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
  expect(SignInFile.parse(JSON.parse(readFileSync(state, 'utf8')))).toEqual({ v: 1, at: '2026-11-08T10:00:00.000Z' })
})
