import { expect, test } from 'bun:test'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { newUlid, sha256Hex } from '@talos-app/protocol'
import { editDocument } from '../src/files/edit.ts'
import { FilesService } from '../src/files/service.ts'
import { safeSeams } from '../src/safe-settings.ts'

test('edits refuse an outside link, rules, an old base and a swapped file', async () => {
  const home = fs.realpathSync(fs.mkdtempSync('/tmp/edit-'))
  const root = join(home, 'docs')
  const files = new FilesService({ rootFor: () => root, refused: [], media: {} as never })
  const ctx = { files, paths: { home }, clock: { now: Date.now } }
  const part = { data: 'bmV3', offset: 0, last: true, sha: sha256Hex('new') }
  const edit = (path: string, base = 'old') => {
    const target = { thread_id: 'main', path }
    const frame = { ...part, target, base_sha: sha256Hex(base), edit_id: newUlid() }
    return editDocument(ctx as never, frame as never)
  }
  const file = join(root, 'a.md')
  const outside = join(home, 'other.md')
  try {
    fs.mkdirSync(root)
    for (const p of [file, outside, join(root, 'WORKER.md')]) fs.writeFileSync(p, 'old')
    fs.symlinkSync(outside, join(root, 'link.md'))
    for (const name of ['link.md', 'WORKER.md']) await expect(edit(name)).rejects.toMatchObject({ code: 'bad_frame' })
    fs.writeFileSync(join(root, 'mixed.md'), 'a\r\nb\n')
    await expect(edit('mixed.md', 'a\r\nb\n')).rejects.toMatchObject({ code: 'bad_frame' })
    fs.writeFileSync(join(root, 'run.md'), 'old', { mode: 0o755 })
    await expect(edit('run.md')).rejects.toMatchObject({ code: 'bad_frame' })
    await expect(edit('a.md', 'older')).rejects.toMatchObject({ code: 'stale' })
    expect(fs.readFileSync(outside, 'utf8')).toBe('old')
    fs.writeFileSync(join(root, 'saved.md'), 'new')
    expect((await edit('saved.md')).saved_sha).toBe(part.sha)
    fs.writeFileSync(join(root, 'b.md'), 'old', { mode: 0o640 })
    expect((await edit('b.md')).saved_sha).toBe(part.sha) // also when the note for the agent can't be kept
    const b = fs.statSync(join(root, 'b.md'))
    expect([fs.readFileSync(join(root, 'b.md'), 'utf8'), b.mode & 0o777]).toEqual(['new', 0o640])
    expect(fs.readdirSync(join(home, 'document-history')).length).toBe(1)
    safeSeams.afterDirVerified = () => {
      safeSeams.afterDirVerified = undefined
      fs.renameSync(outside, file)
    }
    await expect(edit('a.md')).rejects.toMatchObject({ code: 'stale' })
    expect(fs.readFileSync(file, 'utf8')).toBe('old')
    expect(fs.existsSync(outside)).toBe(false)
  } finally {
    safeSeams.afterDirVerified = undefined
    fs.rmSync(home, { recursive: true, force: true })
  }
})
