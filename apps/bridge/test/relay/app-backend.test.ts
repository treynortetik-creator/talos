import { describe, expect, test } from 'bun:test'
import { existsSync, lstatSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RelayRedeployRequest } from '@talos-app/protocol'
import { cli, ENV_ID, PROJECT_ID, RELAY_SERVICE_ID, useWorldCleanup, world } from './helpers.ts'

useWorldCleanup()

const appFile = {
  v: 1,
  via: 'app',
  project_id: PROJECT_ID,
  environment_id: ENV_ID,
  service_id: RELAY_SERVICE_ID,
  relay_host: '127.0.0.1',
  auto_update: true,
}
const REQ = (h: string) => join(h, 'relay-redeploy-request.json')
const RES = (h: string) => join(h, 'relay-redeploy-result.json')
const setUp = (w: ReturnType<typeof world>) =>
  writeFileSync(join(w.home, 'relay-connect.json'), JSON.stringify(appFile), { mode: 0o600 })

/** The app, as a test double: answers the request that is on disk. */
function app(
  w: ReturnType<typeof world>,
  answer: (req: ReturnType<typeof RelayRedeployRequest.parse>) => Record<string, unknown> | undefined,
) {
  return () => {
    if (!existsSync(REQ(w.home))) return
    const req = RelayRedeployRequest.parse(JSON.parse(readFileSync(REQ(w.home), 'utf8')))
    const result = answer(req)
    if (result)
      writeFileSync(
        RES(w.home),
        JSON.stringify({ v: 1, id: req.id, release: req.release, done_at: Date.now(), ...result }),
      )
  }
}

describe('relay update through the app', () => {
  test('a result with another id, or another release, is ignored', async () => {
    const w = world({ relayRelease: '0.1.6' })
    setUp(w)
    const wrongId = app(w, (req) => ({ ok: false, code: 'no_card', id: `${req.id}zz` }))
    const r = await cli(w, ['relay', 'update'], { onSleep: wrongId })
    expect(r.code).toBe(1)
    expect(r.err).toContain("didn't update")
    expect(r.err).not.toContain('payment card') // the mismatched result was not believed
    unlinkSync(RES(w.home))
    const wrongRelease = app(w, () => ({ ok: false, code: 'no_card', release: '0.0.1' }))
    const r2 = await cli(w, ['relay', 'update'], { onSleep: wrongRelease })
    expect(r2.code).toBe(1)
    expect(r2.err).not.toContain('payment card')
  })
  test('the request file is never written through a symlink; a new request replaces the old one', async () => {
    const w = world({ relayRelease: '0.1.6' })
    setUp(w)
    const target = join(w.home, 'target.json')
    writeFileSync(target, 'keep')
    symlinkSync(target, REQ(w.home))
    const r = await cli(w, ['relay', 'update'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('symlink')
    expect(readFileSync(target, 'utf8')).toBe('keep')
    expect(lstatSync(REQ(w.home)).isSymbolicLink()).toBe(true)
    unlinkSync(REQ(w.home))
    await cli(w, ['relay', 'update'])
    const first = JSON.parse(readFileSync(REQ(w.home), 'utf8')).id
    await cli(w, ['relay', 'update'])
    const second = JSON.parse(readFileSync(REQ(w.home), 'utf8')).id
    expect(second).not.toBe(first)
  })
})
