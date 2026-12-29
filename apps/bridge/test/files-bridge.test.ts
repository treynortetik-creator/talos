import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newUlid, sha256Hex } from '@talos-app/protocol'
import { type FakeApp, mkFrame } from '@talos-app/testkit'
import { expectAnswer, type Harness, startHarness } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

// /tmp, not TMPDIR: a CI run's TMPDIR is under ~/.cache, and a thread folder inside a hidden folder is refused by design
const folder = realpathSync(mkdtempSync(join(realpathSync('/tmp'), 'talos-files-bridge-')))
mkdirSync(join(folder, 'docs'))
writeFileSync(join(folder, 'docs', 'plan.md'), '# Plan\n')
writeFileSync(join(folder, '.env'), 'TOKEN=very-secret\n')

async function start() {
  h = await startHarness({
    bridge: { filesPut: { fetch: async () => BODY }, files: { rootFor: (id) => (id === 'general' ? folder : null) } },
  })
  return h
}
const send = async (app: FakeApp, type: 'files.list' | 'files.read', body: Record<string, unknown>) => {
  const f = await app.sign({ ...mkFrame(type), request_id: newUlid(), thread_id: 'general', ...body })
  app.send(f)
  return f
}
const BODY = Buffer.from('# Packing\n- boots\n')
const media = {
  media_id: 'md_01JBF3V7Q8K2M4N6P8R0S2T4AB',
  name: 'packing.md',
  mime: 'text/markdown',
  size: BODY.length,
  sha256: sha256Hex(BODY),
  kind: 'file',
  role: 'attachment',
}
describe('files.* through the real Bridge', () => {
  test('a signed list and read come back for the same request, without hidden files', async () => {
    const x = await start()
    const l = await send(x.app, 'files.list', { path: '' })
    const listing = await expectAnswer(x.app, 'files.listing', l)
    expect(listing?.entries).toEqual([{ name: 'docs', kind: 'dir' }])
    expect(JSON.stringify(listing)).not.toContain('.env')
    const r = await send(x.app, 'files.read', { path: 'docs/plan.md', offset: 0 })
    expect(await expectAnswer(x.app, 'files.file', r)).toMatchObject({ kind: 'text', text: '# Plan\n' })
  })

  test('a frame with a forged signature is refused out loud and answers nothing', async () => {
    const x = await start()
    const signed = (await x.app.sign({
      ...mkFrame('files.read'),
      request_id: newUlid(),
      thread_id: 'general',
      path: 'docs/plan.md',
      offset: 0,
    })) as Record<string, unknown>
    const osig = String(signed.osig)
    const forged = { ...signed, id: newUlid(), osig: (osig[0] === 'A' ? 'B' : 'A') + osig.slice(1) }
    x.relay.sendToBridge(forged)
    const error = await x.relay.expectFrame('error', (e) => e.ref === forged.id, { direction: 'from_bridge' })
    expect(error.code).toBe('sig_invalid')
    expect(x.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === 'files.file')).toHaveLength(0)
  })
})

test('replaying a signed upload creates only one copy', async () => {
  const x = await start()
  const f = await x.app.sign({
    ...mkFrame('files.put'),
    request_id: newUlid(),
    thread_id: 'general',
    dir: 'docs',
    name: media.name,
    media,
  })
  x.app.send(f)
  await expectAnswer(x.app, 'files.put_result', f)
  x.app.send(f)
  await x.app.rec.expectFrame('error', (e) => e.ref === f.id, { direction: 'in' })
  expect(readdirSync(join(folder, 'docs')).filter((n) => n.startsWith('packing'))).toEqual(['packing.md'])
})
