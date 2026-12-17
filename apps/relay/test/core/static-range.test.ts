import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

it('serves the mascot clip WebKit plays (.mov) as a video with byte ranges', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'talos-web-'))
  mkdirSync(join(dir, 'brand', 'mascot'), { recursive: true })
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Talos</title>')
  writeFileSync(join(dir, 'brand', 'mascot', 'talos-idle.mov'), Buffer.alloc(1000, 7))
  relay = await startTestRelay({ webDir: dir })
  const url = `${relay.httpBase}/brand/mascot/talos-idle.mov`
  const res = await fetch(url, { headers: { Range: 'bytes=0-1' } })
  expect(res.headers.get('content-type')).toBe('video/quicktime')
  expect(res.status).toBe(206)
  expect(res.headers.get('content-range')).toBe('bytes 0-1/1000')
  expect((await res.arrayBuffer()).byteLength).toBe(2)
  const full = await fetch(url)
  expect(full.status).toBe(200)
  expect(full.headers.get('accept-ranges')).toBe('bytes')
})
