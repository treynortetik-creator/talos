import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { askMainCommand, MAIN_COMMAND_WORDS } from '../src/session/sdk-main-command.ts'

test('a second command sent while Main is still answering the first must not erase the first answer', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hunt-mc-'))
  mkdirSync(join(home, 'run'), { recursive: true })
  writeFileSync(
    join(home, 'run/main-sdk-live'),
    JSON.stringify({
      session: 'main-sdk',
      at: Date.now(),
      epoch: '11111111-2222-3333-4444-555555555555',
      busy: false,
    }),
  )
  let at = Date.now()
  const timers: (() => void)[] = []
  const ctx = {
    paths: { home },
    env: { mainSdk: true },
    clock: { now: () => at, clearTimeout() {}, setTimeout: (fn: () => void) => void timers.push(fn) },
  } as never
  const req = join(home, 'run/main-command')
  const ans = join(home, 'run/main-command-answer')

  const first = askMainCommand(ctx, '/mcp signin docs', { waitMs: 40_000 })
  const r1 = JSON.parse(readFileSync(req, 'utf8')) as { id: string }
  unlinkSync(req)
  writeFileSync(
    ans,
    JSON.stringify({ id: r1.id, ok: true, text: 'card', url: 'https://auth.example.com/authorize?x=1' }),
  )
  const second = await askMainCommand(ctx, '/mcp', { waitMs: 20_000 })
  expect(second).toMatchObject({ ok: false, text: MAIN_COMMAND_WORDS.another })
  for (let i = 0; i < 400 && timers.length; i++) {
    at += 250
    for (const fn of timers.splice(0)) fn()
    await new Promise((r) => setTimeout(r, 0))
  }
  const a = await first
  expect(a.ok).toBe(true)
  expect(a.url).toBe('https://auth.example.com/authorize?x=1')
  // the guard is released: a later ask goes through
  const third = askMainCommand(ctx, '/mcp', { waitMs: 1_000 })
  expect(JSON.parse(readFileSync(req, 'utf8')).text).toBe('/mcp')
  at += 2_000
  for (const fn of timers.splice(0)) fn()
  await third
})
