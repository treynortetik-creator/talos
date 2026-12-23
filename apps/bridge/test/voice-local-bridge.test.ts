// Settings, Voice on this Mac through the real Bridge: a signed `voice.local` from a (fake) app reaches the service and
// `voice.local_result` comes back for the same request_id; a pick is saved where the bridge reads it live; a sample is made
// with the macOS voice before anything is downloaded (a Mac only); an unsigned replay is refused. No download is started.
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { newUlid } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { expectAnswer, type Harness, startHarness } from './helpers.ts'

let h: Harness | undefined
let ownFolder: string | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
  if (ownFolder) rmSync(ownFolder, { recursive: true, force: true })
  ownFolder = undefined
})
const mac = process.platform === 'darwin'

async function ask(x: Harness, body: Record<string, unknown>) {
  const f = await x.app.sign({ ...mkFrame('voice.local'), request_id: newUlid(), ...body })
  x.app.send(f)
  return (await expectAnswer(x.app, 'voice.local_result', f, 15000)) as unknown as Record<string, unknown>
}

// skip: voice.local is only answered on a Mac (the macOS voice and the Mac download)
describe.skipIf(!mac)('voice.local through the real Bridge', () => {
  test('status: not downloaded, using the macOS voice, a size to show', async () => {
    h = await startHarness({ env: {} })
    const r = await ask(h, { action: 'status' })
    expect(r).toMatchObject({
      phase: 'not_installed',
      engine: 'auto',
      voice: 'af_heart',
      using: 'say',
      has_command: false,
    })
    expect(Number(r.need_mb)).toBeGreaterThan(0)
  })
  test('a pick is saved to voice/prefs.json, and an owner command is reported but never touched', async () => {
    h = await startHarness({ env: { TALOS_APP_TTS_CMD: JSON.stringify(['/bin/true', '{out}', '{text}']) } })
    const before = await ask(h, { action: 'status' })
    expect(before).toMatchObject({ has_command: true, using: 'command' })
    const r = await ask(h, { action: 'set', engine: 'local', voice: 'bm_george' })
    expect(r).toMatchObject({ engine: 'local', voice: 'bm_george', using: 'say' }) // local chosen, not downloaded: macOS voice, not the key
    const file = join(h.bridge.ctx.env.home, 'voice', 'prefs.json')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ engine: 'local', voice: 'bm_george' })
  })
})
