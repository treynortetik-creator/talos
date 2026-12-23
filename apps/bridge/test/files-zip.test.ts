// A ZIP opened in the thread-folder viewer (src/files/zip-directory.ts): the Mac answers with the names, sizes and dates in the
// ZIP's own list of files. Nothing in it is unpacked, uploaded or written, and what can't be read says so in plain words.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FILES_WORDING } from '@talos-app/protocol'
import { FilesService } from '../src/files/service.ts'

const T = 'work'
let top: string
let root: string
let uploads: number
let svc: FilesService

beforeEach(() => {
  // /tmp, not TMPDIR: see files-service.test.ts
  top = mkdtempSync(join(realpathSync('/tmp'), 'talos-zip-'))
  root = join(top, 'work')
  mkdirSync(root)
  uploads = 0
  svc = new FilesService({
    rootFor: (id) => (id === T ? root : null),
    refused: [],
    media: {
      uploadBytes: async () => {
        uploads++
        throw new Error('nothing in a ZIP is uploaded')
      },
    },
  })
})
afterEach(() => rmSync(top, { recursive: true, force: true }))

type Item = { name: string | Buffer; body?: string; flags?: number; date?: number; time?: number; size64?: bigint }
const DATE = ((2026 - 1980) << 9) | (3 << 5) | 14 // 14 March 2026
const TIME = (9 << 11) | (30 << 5) // 09:30

/** A small ZIP with stored (not compressed) files. `zip64`: its end record points to the 64-bit one. */
function zip(items: Item[], o: { zip64?: boolean; comment?: string } = {}): Buffer {
  const locals: Buffer[] = []
  const dir: Buffer[] = []
  let at = 0
  for (const i of items) {
    const name = Buffer.isBuffer(i.name) ? i.name : Buffer.from(i.name)
    const body = Buffer.from(i.body ?? '')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(body.length, 22)
    local.writeUInt16LE(name.length, 26)
    const extra = Buffer.alloc(i.size64 === undefined ? 0 : 12)
    if (i.size64 !== undefined) {
      extra.writeUInt16LE(1, 0)
      extra.writeUInt16LE(8, 2)
      extra.writeBigUInt64LE(i.size64, 4)
    }
    const c = Buffer.alloc(46)
    c.writeUInt32LE(0x02014b50, 0)
    c.writeUInt16LE(i.flags ?? 0, 8)
    c.writeUInt16LE(i.time ?? TIME, 12)
    c.writeUInt16LE(i.date ?? DATE, 14)
    c.writeUInt32LE(body.length, 20)
    c.writeUInt32LE(i.size64 === undefined ? body.length : 0xffffffff, 24)
    c.writeUInt16LE(name.length, 28)
    c.writeUInt16LE(extra.length, 30)
    c.writeUInt32LE(at, 42)
    locals.push(local, name, body)
    dir.push(c, name, extra)
    at += 30 + name.length + body.length
  }
  const d = Buffer.concat(dir)
  const wide = Buffer.alloc(o.zip64 ? 76 : 0)
  if (o.zip64) {
    wide.writeUInt32LE(0x06064b50, 0)
    wide.writeBigUInt64LE(44n, 4)
    wide.writeBigUInt64LE(BigInt(items.length), 24)
    wide.writeBigUInt64LE(BigInt(items.length), 32)
    wide.writeBigUInt64LE(BigInt(d.length), 40)
    wide.writeBigUInt64LE(BigInt(at), 48)
    wide.writeUInt32LE(0x07064b50, 56)
    wide.writeBigUInt64LE(BigInt(at + d.length), 64)
    wide.writeUInt32LE(1, 72)
  }
  const comment = Buffer.from(o.comment ?? '')
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(o.zip64 ? 0xffff : items.length, 8)
  end.writeUInt16LE(o.zip64 ? 0xffff : items.length, 10)
  end.writeUInt32LE(o.zip64 ? 0xffffffff : d.length, 12)
  end.writeUInt32LE(o.zip64 ? 0xffffffff : at, 16)
  end.writeUInt16LE(comment.length, 20)
  return Buffer.concat([...locals, d, wide, end, comment])
}
const read = (name: string, bytes: Uint8Array | string) => {
  writeFileSync(join(root, name), bytes)
  return svc.read({ thread_id: T, path: name, offset: 0 })
}

test('a ZIP answers with the names, sizes and dates inside it, and nothing is unpacked', async () => {
  const f = await read(
    'Trip.ZIP',
    zip([{ name: 'photos/' }, { name: 'photos/beach.jpg', body: 'abcde' }, { name: 'list.txt', body: 'hi' }], {
      comment: 'made for a test',
    }),
  )
  const modified = '2026-03-14T09:30:00'
  expect(f).toMatchObject({ kind: 'zip', more: 0, truncated: false })
  expect(f.entries).toEqual([
    { path: 'photos', dir: true, size: 0, modified },
    { path: 'photos/beach.jpg', dir: false, size: 5, modified },
    { path: 'list.txt', dir: false, size: 2, modified },
  ])
  // an app from before this shows it as a file it can't display: it needs words to show
  expect(f.message).toBe(FILES_WORDING.binary)
  expect(f.text).toBeUndefined()
  expect(uploads).toBe(0)
  expect(readdirSync(root)).toEqual(['Trip.ZIP'])
})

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

test('a damaged or cut-off ZIP says it could not be read, and shows no names', async () => {
  const good = zip([{ name: 'a.txt', body: 'hello' }, { name: 'b.txt' }])
  const wrongStart = Buffer.from(good)
  wrongStart.writeUInt32LE(0, good.indexOf(Buffer.from([0x50, 0x4b, 1, 2])))
  const longName = Buffer.from(good)
  longName.writeUInt16LE(60_000, good.indexOf(Buffer.from([0x50, 0x4b, 1, 2])) + 28)
  for (const bytes of [good.subarray(0, good.length - 30), wrongStart, longName, Buffer.from([0x50, 0x4b, 3, 4, 0])]) {
    const f = await read('bad.zip', bytes)
    expect(f).toMatchObject({ kind: 'binary', message: FILES_WORDING.zipUnreadable })
    expect(f.entries).toBeUndefined()
  }
})

test('the folder fence holds for a ZIP, and a text file named .zip still opens as text', async () => {
  writeFileSync(join(top, 'outside.zip'), zip([{ name: 'private.txt' }]))
  symlinkSync(join(top, 'outside.zip'), join(root, 'link.zip'))
  await expect(svc.read({ thread_id: T, path: 'link.zip', offset: 0 })).rejects.toThrow(FILES_WORDING.refused)
  expect(await read('notes.zip', 'only words\n')).toMatchObject({ kind: 'text', text: 'only words\n' })
})
