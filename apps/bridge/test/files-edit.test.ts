import { expect, test } from 'bun:test'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { newUlid, sha256Hex } from '@talos-app/protocol'
import { documentHistory, editDocument, readDocumentVersion } from '../src/files/edit.ts'
import { FilesService } from '../src/files/service.ts'
import { safeSeams } from '../src/safe-settings.ts'

test('edits and restores keep earlier text and refuse links, rules, stale and swapped files', async () => {
  const home = fs.realpathSync(fs.mkdtempSync('/tmp/edit-'))
  const root = join(home, 'docs')
  const files = new FilesService({ rootFor: () => root, refused: [], media: {} as never })
  const ctx = { files, paths: { home }, clock: { now: Date.now } } as never
  const part = { data: 'bmV3', offset: 0, last: true, sha: sha256Hex('new') }
  const edit = (path: string, base = 'old') => {
    const target = { thread_id: 'main', path }
    const frame = { ...part, target, base_sha: sha256Hex(base), edit_id: newUlid() }
    return editDocument(ctx, frame as never)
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
    const target = { thread_id: 'main', path: 'b.md' }
    const history = await documentHistory(ctx, target)
    const request = { target, version: history?.versions[0], offset: 0 }
    const { data, sha } = await readDocumentVersion(ctx, request as never)
    const restore = { ...part, target, data, sha, base_sha: history?.base, edit_id: newUlid() }
    await editDocument(ctx, restore as never)
    expect(fs.readFileSync(join(root, 'b.md'), 'utf8')).toBe('old')
    expect((await documentHistory(ctx, target))?.versions).toHaveLength(2)
    fs.writeFileSync(join(root, 'b.md'), 'changed')
    await expect(editDocument(ctx, restore as never)).rejects.toMatchObject({ code: 'stale' })
    const other = { ...request, target: { ...target, path: 'a.md' } }
    await expect(readDocumentVersion(ctx, other as never)).rejects.toMatchObject({ code: 'bad_frame' })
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
