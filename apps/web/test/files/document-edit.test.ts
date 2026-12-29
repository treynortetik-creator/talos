import { sha256Hex } from '@talos-app/protocol'
import { expect, it } from 'vitest'
import { createSocketFiles } from '../../src/lib/socketFiles.ts'

it('binds an edit to the open document and refuses a different saved digest', async () => {
  const target = { thread_id: 'general', path: 'plan.md' }
  const base = sha256Hex('old')
  const files = createSocketFiles({
    async ask(f) {
      expect(f).toMatchObject({ target, base_sha: base, sha: sha256Hex('new'), data: 'bmV3', last: true })
      return { edit_id: f.edit_id, received: 3, saved_sha: base }
    },
  })
  await expect(files.edit?.(target, base, 'new')).rejects.toMatchObject({ code: 'bad_frame' })
})
