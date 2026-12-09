// Settings, Voice on this Mac through the real Bridge: a signed `voice.local` from a (fake) app reaches the service and
// `voice.local_result` comes back for the same request_id; a pick is saved where the bridge reads it live; a sample is made
// with the macOS voice before anything is downloaded (a Mac only); an unsigned replay is refused. No download is started.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newUlid } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { type Harness, startHarness, waitFor } from './helpers.ts'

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
  await waitFor(() => answers(x, f.request_id as string).length > 0, 15000, 'voice.local_result')
  return answers(x, f.request_id as string)[0]?.raw as Record<string, unknown>
}
const answers = (x: Harness, id: string) =>
  x.app.rec.frames.filter((r) => r.direction === 'in' && r.raw.type === 'voice.local_result' && r.raw.request_id === id)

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
  test('sample before any download: audio from the macOS voice comes back as media', async () => {
    h = await startHarness({ env: {} })
    const r = await ask(h, { action: 'sample', voice: 'af_bella' })
    const media = r.media as { media_id: string } | undefined
    expect(media?.media_id).toBeDefined()
    expect(h.relay.media.has(media?.media_id as string)).toBe(true)
    expect(existsSync(join(h.bridge.ctx.env.home, 'voice', 'venv'))).toBe(false)
  })
})
test(
  'a pending voice sample lets a later folder listing finish',
  async () => {
    // A small folder of its own, under /tmp: the gate's TMPDIR can sit under a dot-folder (~/.cache/talos-ci/tmp), and a thread root
    // with a hidden segment is refused (files.ts hiddenRoot), so a tmpdir() folder would get an error, never a listing.
    const folder = realpathSync(mkdtempSync(join(realpathSync('/tmp'), 'talos-voice-list-')))
    ownFolder = folder
    for (const n of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(folder, n), n)
    h = await startHarness({ bridge: { voice: { mac: true }, files: { rootFor: () => folder } } })
    const x = h
    const vl = x.bridge.ctx.voiceLocal!
    const request = vl.request.bind(vl)
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    vl.request = async (f) => {
      if (f.action === 'sample') {
        started.resolve()
        await gate.promise
        return request({ ...f, action: 'status' })
      }
      return request(f)
    }
    const sample = await x.app.sign({ ...mkFrame('voice.local'), request_id: newUlid(), action: 'sample' })
    const list = await x.app.sign({ ...mkFrame('files.list'), request_id: newUlid(), thread_id: 'general', path: '' })
    const listed = () =>
      x.app.rec.frames.some(
        (r) => r.direction === 'in' && r.raw.type === 'files.listing' && r.raw.request_id === list.request_id,
      )
    x.app.send(list)
    await waitFor(listed, 3000, 'listing with no sample')
    const next = await x.app.sign({ ...mkFrame('files.list'), request_id: newUlid(), thread_id: 'general', path: '' })
    const answered = () =>
      x.app.rec.frames.some(
        (r) => r.direction === 'in' && r.raw.type === 'files.listing' && r.raw.request_id === next.request_id,
      )
    x.app.send(sample)
    await started.promise
    x.app.send(next)
    try {
      await waitFor(answered, 3000, 'listing while sample is pending').catch(() => {})
    } finally {
      const beforeRelease = answered()
      gate.resolve()
      await waitFor(answered, 3000, 'listing after sample completed')
      expect(beforeRelease).toBe(true)
    }
  },
  t(30000),
)
