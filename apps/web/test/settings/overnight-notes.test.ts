import { expect, it, vi } from 'vitest'
import { createSocketMemoryFolders } from '../../src/lib/socketMemoryFolders.ts'

it('stops nightly links even when corrections and the morning brief are off', async () => {
  const etag = `sha256:${'0'.repeat(64)}`
  const overnight = { enabled: false, job_enabled: true, brief_enabled: false, awake: true, etag }
  const ask = vi.fn().mockResolvedValue({ folders: [], chosen: [], overnight, saved: true })
  const client = createSocketMemoryFolders({ ask })
  expect((await client.list()).overnight).toEqual(overnight)
  await expect(client.setOvernight!(false, etag)).rejects.toThrow()
  ask.mockResolvedValue({ overnight: { ...overnight, job_enabled: false }, saved: true })
  expect((await client.setOvernight!(false, etag)).job_enabled).toBe(false)
  expect(ask.mock.lastCall?.[0]).toMatchObject({
    type: 'memory.roots_set',
    overnight: { enabled: false, base_etag: etag },
  })
})
