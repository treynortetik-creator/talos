import { createServer } from 'node:net'
import { describe, expect, test } from 'vitest'
import { reservePort } from '../e2e/harness/port.ts'

const listenOn = (port: number) =>
  new Promise<() => Promise<void>>((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(port, '127.0.0.1', () => resolve(() => new Promise<void>((r) => s.close(() => r()))))
  })

describe('a reserved port is held until it is released (fb7426b: 12c failed with listen EADDRINUSE)', () => {
  test('a reserved port cannot be taken by another listener until it is released, then it can', async () => {
    const r = await reservePort()
    await expect(listenOn(r.port)).rejects.toMatchObject({ code: 'EADDRINUSE' })
    await r.release()
    await r.release() // twice is harmless
    const close = await listenOn(r.port)
    await close()
  })
})
