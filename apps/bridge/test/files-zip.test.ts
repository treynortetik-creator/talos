import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FILES_WORDING } from '@talos-app/protocol'
import { FilesService } from '../src/files/service.ts'

const T = 'work'
let top: string
let root: string
let svc: FilesService

beforeEach(() => {
  // /tmp, not TMPDIR: see files-service.test.ts
  top = mkdtempSync(join(realpathSync('/tmp'), 'talos-zip-'))
  root = join(top, 'work')
  mkdirSync(root)
  svc = new FilesService({
    rootFor: (id) => (id === T ? root : null),
    refused: [],
    media: {
      uploadBytes: async () => {
        throw new Error('nothing in a ZIP is uploaded')
      },
    },
  })
})
afterEach(() => rmSync(top, { recursive: true, force: true }))

type Item = { name: string }
const DATE = ((2026 - 1980) << 9) | (3 << 5) | 14 // 14 March 2026
const TIME = (9 << 11) | (30 << 5) // 09:30

/** A small ZIP with stored (not compressed) files. */
function zip(items: Item[]): Buffer {
  const locals: Buffer[] = []
  const dir: Buffer[] = []
  let at = 0
  for (const i of items) {
    const name = Buffer.from(i.name)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(name.length, 26)
    const c = Buffer.alloc(46)
    c.writeUInt32LE(0x02014b50, 0)
    c.writeUInt16LE(TIME, 12)
    c.writeUInt16LE(DATE, 14)
    c.writeUInt16LE(name.length, 28)
    c.writeUInt32LE(at, 42)
    locals.push(local, name)
    dir.push(c, name)
    at += 30 + name.length
  }
  const d = Buffer.concat(dir)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(items.length, 8)
  end.writeUInt16LE(items.length, 10)
  end.writeUInt32LE(d.length, 12)
  end.writeUInt32LE(at, 16)
  return Buffer.concat([...locals, d, end])
}
const read = (name: string, bytes: Uint8Array | string) => {
  writeFileSync(join(root, name), bytes)
  return svc.read({ thread_id: T, path: name, offset: 0 })
}

test('hidden names inside a ZIP stay hidden, as they do in a folder', async () => {
  const f = await read(
    'a.zip',
    zip([
      { name: '.env' },
      { name: 'app/.ENV.local' },
      { name: 'app/.git/config' },
      { name: 'app\\.ssh\\id' },
      { name: 'Node_Modules/x.js' },
      { name: './app/main.ts' },
    ]),
  )
  expect(f.entries?.map((e) => e.path)).toEqual(['app/main.ts'])
  expect(f.more).toBe(0)
})

test('the folder fence holds for a ZIP, and a text file named .zip still opens as text', async () => {
  writeFileSync(join(top, 'outside.zip'), zip([{ name: 'private.txt' }]))
  symlinkSync(join(top, 'outside.zip'), join(root, 'link.zip'))
  await expect(svc.read({ thread_id: T, path: 'link.zip', offset: 0 })).rejects.toThrow(FILES_WORDING.refused)
  expect(await read('notes.zip', 'only words\n')).toMatchObject({ kind: 'text', text: 'only words\n' })
})
