import { b64urlEncode, EDIT_CHUNK, fromUtf8, sha256Hex, utf8 } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { expect, it } from 'vitest'
import { createSocketFiles } from '../../src/lib/socketFiles.ts'

it('joins version parts across a character and refuses a different saved digest', async () => {
  const target = { thread_id: 'general', path: 'plan.md' }
  const base = sha256Hex('old')
  const bytes = utf8(`${'a'.repeat(EDIT_CHUNK - 1)}🌊`)
  const version = { id: 'original', time: 1, size: bytes.length }
  const files = createSocketFiles({
    async ask(f) {
      if (f.version) {
        expect(f).toMatchObject({ target, version })
        const offset = Number(f.offset)
        const data = b64urlEncode(bytes.subarray(offset, offset + EDIT_CHUNK))
        return mkFrame('files.put_result', { request_id: f.request_id, version, offset, data, sha: sha256Hex(bytes) })
      }
      expect(f).toMatchObject({ target, base_sha: base, sha: sha256Hex('new'), data: 'bmV3', last: true })
      return { edit_id: f.edit_id, received: 3, saved_sha: base }
    },
  })
  expect(await files.version?.(target, version)).toBe(fromUtf8(bytes))
  await expect(files.edit?.(target, base, 'new')).rejects.toMatchObject({ code: 'bad_frame' })
})
