// A lead's `attach` may send its own files, never one from the Talos home: media/ holds every thread's attachments in one
// flat folder, so another thread's file would leave through this thread.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { paths } from '../src/config.ts'
import { MediaStore } from '../src/media.ts'
import { foldsCase } from '../src/supervisor/worker-policy.ts'
import { attach, uploadAll } from '../src/tools/send.ts'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
function setup() {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'aw-'))
  made.push(base)
  const home = join(base, 'home')
  const p = paths(home)
  mkdirSync(p.media, { recursive: true })
  const puts: string[] = []
  const media = new MediaStore(p, { putMedia: async (id: string) => void puts.push(id) } as never)
  const other = join(p.media, 'md_other_thread.png')
  writeFileSync(other, 'another thread file')
  const own = join(base, 'lead', 'report.txt')
  mkdirSync(join(base, 'lead'))
  writeFileSync(own, 'mine')
  return { base, p, media, puts, other, own }
}
const call = (s: ReturnType<typeof setup>, path: string, worker: boolean) =>
  attach.handler(
    {
      media: s.media,
      ...(worker ? { worker: { thread: 'trip' } } : {}),
      mode: 'live',
      config: { thread: () => ({ id: 'trip' }), threadIds: () => ['trip'], config: { threads: [] } },
      seen: { take: () => [], unansweredIds: () => new Set<string>() },
    } as never,
    { path, thread_id: 'trip' },
  )

describe('attach from a lead', () => {
  test("another thread's media file is refused and never uploaded", async () => {
    const s = setup()
    const r = await call(s, s.other, true)
    expect(r.isError).toBe(true)
    expect(JSON.stringify(r)).toMatch(/Talos|protected|not allowed/i)
    expect(s.puts).toEqual([])
  })
  test('the same file through a symlink is refused too', async () => {
    const s = setup()
    const { symlinkSync } = await import('node:fs')
    const link = join(s.base, 'lead', 'innocent.png')
    symlinkSync(s.other, link)
    expect((await call(s, link, true)).isError).toBe(true)
    expect(s.puts).toEqual([])
  })
  test('a link re-pointed after the check is judged again when the file is read, by the same rules', async () => {
    const s = setup()
    const link = join(s.base, 'lead', 'later.png')
    symlinkSync(s.own, link)
    const sent: string[] = []
    // the first file is going up: the second name now points at another thread's file
    const media = new MediaStore(s.p, {
      putMedia: async (_id: string, bytes: Uint8Array) => {
        sent.push(new TextDecoder().decode(bytes))
        unlinkSync(link)
        symlinkSync(s.other, link)
      },
    } as never)
    const ctx = {
      media,
      worker: { thread: 'trip' },
      config: { thread: () => ({ id: 'trip' }), config: { threads: [] } },
    } as never
    await expect(uploadAll(ctx, [s.own, link])).rejects.toThrow(/Talos|protected/i)
    expect(sent).toEqual(['mine'])
  })
  test("main's own attach of a media file is unchanged", () => {
    const s = setup()
    expect(() => s.media.checkUploadable(s.other)).not.toThrow()
    expect(() => s.media.checkUploadable(s.other, { worker: true })).toThrow(/Talos|protected/i)
    expect(() => s.media.checkUploadable(s.own, { worker: true })).not.toThrow()
  })
})

// A lead's marker (.talos-lead in its session folder) lists the protected roots; attach refuses anything inside them.
describe('attach from a lead: the protected roots in its marker', () => {
  function lead(protectOf: (base: string) => unknown = (b) => [join(b, 'agent')]) {
    const s = setup()
    const agent = join(s.base, 'agent')
    mkdirSync(join(agent, 'memory'), { recursive: true })
    writeFileSync(join(agent, 'memory', 'STATE.md'), 'private state')
    const folder = join(s.base, 'lead')
    const marker = (v: unknown) =>
      writeFileSync(join(folder, '.talos-lead'), typeof v === 'string' ? v : JSON.stringify(v))
    marker({ thread: 'trip', protect: protectOf(s.base) })
    const callIn = (path: string, cwd: string | null = folder, parentCwd?: string) =>
      attach.handler(
        {
          media: s.media,
          worker: { thread: 'trip' },
          mode: 'live',
          config: {
            thread: () => ({ id: 'trip', ...(cwd ? { session_opts: { cwd } } : {}) }),
            // the thread list parentThread() reads: with a parent folder, `trip` is a sub-thread of a lead called `boss`
            config: {
              threads: [
                {
                  id: 'trip',
                  kind: 'agent',
                  ...(cwd ? { session_opts: { cwd } } : {}),
                  ...(parentCwd ? { parent_id: 'boss' } : {}),
                },
                ...(parentCwd ? [{ id: 'boss', kind: 'agent', session_opts: { cwd: parentCwd } }] : []),
              ],
            },
            threadIds: () => ['trip'],
          },
          seen: { take: () => [], unansweredIds: () => new Set<string>() },
        } as never,
        { path, thread_id: 'trip' },
      )
    return { ...s, agent, folder, marker, callIn, secret: join(agent, 'memory', 'STATE.md') }
  }
  test('a file under a protected root is refused and never uploaded', async () => {
    const l = lead()
    const r = await l.callIn(l.secret)
    expect(r.isError).toBe(true)
    expect(JSON.stringify(r)).toMatch(/protected|lead/i)
    expect(l.puts).toEqual([])
  })
  test('the same file through a symlink in the lead folder is refused', async () => {
    const l = lead()
    const link = join(l.folder, 'notes.md')
    symlinkSync(l.secret, link)
    expect((await l.callIn(link)).isError).toBe(true)
    expect(l.puts).toEqual([])
  })
  test('letter case and the /private spelling of a root make no difference', async () => {
    const l = lead((b) => [join(b, 'AGENT').replace(/^\/private/, '')])
    expect((await l.callIn(l.secret)).isError).toBe(true)
    expect(l.puts).toEqual([])
  })
  test("a marker a sub-thread's lead plants in its own folder cannot shed the parent lead's roots", async () => {
    const l = lead()
    const sub = join(l.folder, 'sub')
    mkdirSync(sub)
    // the sub-thread's lead can write in its own folder: a marker there that protects nothing of the parent's
    writeFileSync(join(sub, '.talos-lead'), JSON.stringify({ thread: 'sub', protect: ['/nonexistent'] }))
    const r = await l.callIn(l.secret, sub)
    expect(r.isError).toBe(true)
    expect(JSON.stringify(r)).toMatch(/protected|lead/i)
    expect(l.puts).toEqual([])
  })

  test("a sub-thread with its own folder outside the lead's is held to the parent lead's marker too", async () => {
    const l = lead()
    const own = join(l.base, 'other')
    mkdirSync(own)
    // no marker at or above `other`, so before it was free to send the lead's protected file
    const r = await l.callIn(l.secret, own, l.folder)
    expect(r.isError).toBe(true)
    expect(JSON.stringify(r)).toMatch(/protected|lead/i)
    expect(l.puts).toEqual([])
    // the same sub-thread under a parent with no marker gets nothing extra
    const plain = join(l.base, 'plain')
    mkdirSync(plain)
    expect(JSON.stringify(await l.callIn(l.secret, own, plain))).not.toMatch(/protected|marker/i)
    // a parent marker that cannot be read refuses everything, as for the lead itself
    writeFileSync(join(l.folder, '.talos-lead'), '{not json')
    expect((await l.callIn(l.secret, own, l.folder)).isError).toBe(true)
  })

  test("a sub-thread with no folder of its own works in its parent lead's folder, so the lead's marker binds it (the effective folder)", async () => {
    const l = lead()
    // no folder of its own: before, the lead fence looked at the thread's own settings, found none, and let the file out
    const r = await l.callIn(l.secret, null, l.folder)
    expect(r.isError).toBe(true)
    expect(JSON.stringify(r)).toMatch(/protected|lead/i)
    expect(l.puts).toEqual([])
    // and the same folder named outright is held the same way
    expect((await l.callIn(l.secret, l.folder, l.folder)).isError).toBe(true)
    // a parent with no marker gets nothing extra for it
    const plain = join(l.base, 'plain')
    mkdirSync(plain)
    expect(JSON.stringify(await l.callIn(l.secret, null, plain))).not.toMatch(/protected|marker/i)
  })

  test('a planted marker that cannot be understood refuses everything, never opens a way out', async () => {
    const l = lead()
    const sub = join(l.folder, 'sub')
    mkdirSync(sub)
    writeFileSync(join(sub, '.talos-lead'), '{not json')
    const r = await l.callIn(l.secret, sub)
    expect(r.isError).toBe(true)
    expect(l.puts).toEqual([])
  })

  test("a sub-thread whose folder is inside the lead's folder is held to the lead's marker", async () => {
    const l = lead()
    const sub = join(l.folder, 'sub')
    mkdirSync(sub)
    const r = await l.callIn(l.secret, sub)
    expect(r.isError).toBe(true)
    expect(JSON.stringify(r)).toMatch(/protected|lead/i)
    expect(l.puts).toEqual([])
  })
  test("a file in the lead's own folder is allowed", () => {
    const l = lead()
    const mine = join(l.folder, 'report.txt')
    writeFileSync(mine, 'mine')
    expect(() => l.media.checkUploadable(mine, { worker: true, leadCwd: l.folder })).not.toThrow()
    expect(() => l.media.checkUploadable(l.secret, { worker: true, leadCwd: l.folder })).toThrow(/protected|lead/i)
  })
  test('a marker that exists but cannot be parsed refuses everything (fail closed)', async () => {
    for (const bad of [
      '{ not json',
      JSON.stringify({ thread: 'trip' }),
      JSON.stringify({ protect: 'x' }),
      JSON.stringify({ protect: [] }),
    ]) {
      const l = lead()
      l.marker(bad)
      const mine = join(l.folder, 'report.txt')
      writeFileSync(mine, 'mine')
      expect(() => l.media.checkUploadable(mine, { worker: true, leadCwd: l.folder }), bad).toThrow(/marker|lead/i)
      expect((await l.callIn(mine)).isError, bad).toBe(true)
      expect(l.puts).toEqual([])
    }
  })
  test('no marker at the thread folder, or no folder at all: behaves as before', () => {
    const l = lead()
    const mine = join(l.folder, 'report.txt')
    writeFileSync(mine, 'mine')
    const elsewhere = join(l.base, 'plain')
    mkdirSync(elsewhere)
    expect(() => l.media.checkUploadable(l.secret, { worker: true, leadCwd: elsewhere })).not.toThrow()
    expect(() => l.media.checkUploadable(l.secret, { worker: true })).not.toThrow()
    expect(() => l.media.checkUploadable(l.secret, { worker: true, leadCwd: join(l.base, 'missing') })).not.toThrow()
    expect(() => l.media.checkUploadable(mine, { worker: true, leadCwd: elsewhere })).not.toThrow()
  })
  test("main's own attach is untouched by any marker", () => {
    const l = lead()
    expect(() => l.media.checkUploadable(l.secret)).not.toThrow()
  })
})

// A thread's inbox (~/.talos-inbox/<thread>/, outside the Talos home) holds the files the owner sent that thread. Its own
// session may send them back; it may not send another thread's.
describe('attach from a lead: the thread inbox', () => {
  function inboxes() {
    const base = mkdtempSync(join(realpathSync(tmpdir()), 'aw-inbox-'))
    made.push(base)
    const home = join(base, 'home')
    const root = join(base, '.talos-inbox')
    const p = paths(home, root)
    mkdirSync(p.media, { recursive: true })
    for (const t of ['trip', 'garden']) {
      mkdirSync(join(root, t), { recursive: true, mode: 0o700 })
      writeFileSync(join(root, t, 'md_a.png'), `${t} file`)
    }
    const puts: string[] = []
    const media = new MediaStore(p, { putMedia: async (id: string) => void puts.push(id) } as never)
    const callIn = (path: string, thread = 'trip') =>
      attach.handler(
        {
          media,
          worker: { thread },
          mode: 'live',
          config: { thread: () => ({ id: thread }), threadIds: () => [thread] },
          seen: { take: () => [], unansweredIds: () => new Set<string>() },
        } as never,
        { path, thread_id: thread },
      )
    return {
      base,
      home,
      root,
      media,
      puts,
      callIn,
      own: join(root, 'trip', 'md_a.png'),
      other: join(root, 'garden', 'md_a.png'),
    }
  }
  test("a session may attach a file from its own thread's inbox", () => {
    const s = inboxes()
    expect(() => s.media.checkUploadable(s.own, { worker: true, thread: 'trip' })).not.toThrow()
  })
  test("it may not attach another thread's inbox file, and nothing is uploaded", async () => {
    const s = inboxes()
    expect(() => s.media.checkUploadable(s.other, { worker: true, thread: 'trip' })).toThrow(/another thread|inbox/i)
    const r = await s.callIn(s.other)
    expect(r.isError).toBe(true)
    expect(s.puts).toEqual([])
  })
  test('a link in its own inbox that points at another thread is refused (the real path decides)', () => {
    const s = inboxes()
    symlinkSync(s.other, join(s.root, 'trip', 'innocent.png'))
    expect(() =>
      s.media.checkUploadable(join(s.root, 'trip', 'innocent.png'), { worker: true, thread: 'trip' }),
    ).toThrow()
  })
  test("a thread folder that is itself a link to another thread's folder gives the other thread's files no way out", () => {
    const s = inboxes()
    rmSync(join(s.root, 'trip'), { recursive: true })
    symlinkSync(join(s.root, 'garden'), join(s.root, 'trip'))
    expect(() => s.media.checkUploadable(join(s.root, 'trip', 'md_a.png'), { worker: true, thread: 'trip' })).toThrow()
  })
  test('the lead marker does not stop its own inbox, and still stops the protected roots', () => {
    const s = inboxes()
    const folder = join(s.base, 'lead')
    mkdirSync(folder)
    writeFileSync(join(folder, '.talos-lead'), JSON.stringify({ thread: 'trip', protect: [s.home, s.root] }))
    expect(() => s.media.checkUploadable(s.own, { worker: true, thread: 'trip', leadCwd: folder })).not.toThrow()
    expect(() => s.media.checkUploadable(s.other, { worker: true, thread: 'trip', leadCwd: folder })).toThrow()
  })
  test("a worker still cannot send from the Talos home, and main's own attach is untouched", () => {
    const s = inboxes()
    const secret = join(s.home, 'config.json')
    writeFileSync(secret, '{}')
    expect(() => s.media.checkUploadable(secret, { worker: true, thread: 'trip' })).toThrow()
    expect(() => s.media.checkUploadable(s.other)).not.toThrow()
  })
})

// On a Mac the disk compares names without regard to letter case or Unicode form, so a differently spelled path to the Talos home
// or to an inbox is the same place. The check folds both sides there (platform 'darwin') and only ever refuses more. The test
// folders are spelled two ways side by side, which needs a case-exact temp folder.
const onCaseExactTmp = test.skipIf(foldsCase(realpathSync(tmpdir()))) // skip: a Mac's temp folder folds case
describe('checkUploadable: a differently spelled Talos home or inbox (platform)', () => {
  const NFC = 'café'
  const NFD = 'café'
  function spelled(homeName: string, otherName: string, inboxName = '.talos-inbox', otherInbox = '.TALOS-INBOX') {
    const base = mkdtempSync(join(realpathSync(tmpdir()), 'aw-fold-'))
    made.push(base)
    const p = paths(join(base, homeName), join(base, inboxName))
    mkdirSync(p.media, { recursive: true })
    mkdirSync(join(base, otherName, 'media'), { recursive: true })
    writeFileSync(join(base, otherName, 'config.json'), '{}')
    writeFileSync(join(base, otherName, 'media', 'md_x.png'), 'x')
    for (const t of ['trip', 'garden']) {
      mkdirSync(join(base, inboxName, t), { recursive: true })
      mkdirSync(join(base, otherInbox, t), { recursive: true })
      writeFileSync(join(base, inboxName, t, 'md_a.png'), t)
      writeFileSync(join(base, otherInbox, t, 'md_a.png'), t)
    }
    const media = new MediaStore(p, {} as never)
    return { base, media, elsewhere: join(base, otherName), inbox: join(base, otherInbox) }
  }
  const thread = { worker: true, thread: 'trip' }

  onCaseExactTmp('a Talos-home file spelled in another case is refused on darwin, and left alone on linux', () => {
    const s = spelled('.talos-app', '.TALOS-APP')
    const f = join(s.elsewhere, 'config.json')
    expect(() => s.media.checkUploadable(f, { platform: 'darwin' })).toThrow(/protected/)
    expect(() => s.media.checkUploadable(f, { ...thread, platform: 'darwin' })).toThrow()
    expect(() => s.media.checkUploadable(f, { platform: 'linux' })).not.toThrow()
    expect(() => s.media.checkUploadable(f, { ...thread, platform: 'linux' })).not.toThrow()
  })
  onCaseExactTmp('folding does not widen media/: a media file in another case is refused', () => {
    const s = spelled('.talos-app', '.TALOS-APP')
    const f = join(s.elsewhere, 'media', 'md_x.png')
    expect(() => s.media.checkUploadable(f, { platform: 'darwin' })).toThrow(/protected/)
    expect(() => s.media.checkUploadable(f, { ...thread, platform: 'darwin' })).toThrow()
    expect(() => s.media.checkUploadable(f, { platform: 'linux' })).not.toThrow()
  })
  onCaseExactTmp('a Talos home spelled in another Unicode form is the same place on darwin only', () => {
    const s = spelled(`${NFC}-home`, `${NFD}-home`)
    const f = join(s.elsewhere, 'config.json')
    expect(() => s.media.checkUploadable(f, { platform: 'darwin' })).toThrow(/protected/)
    expect(() => s.media.checkUploadable(f, { ...thread, platform: 'darwin' })).toThrow()
    expect(() => s.media.checkUploadable(f, { platform: 'linux' })).not.toThrow()
  })
  onCaseExactTmp("an inbox spelled in another case is no way into another thread's files on darwin", () => {
    const s = spelled('.talos-app', '.TALOS-APP')
    const other = join(s.inbox, 'garden', 'md_a.png')
    expect(() => s.media.checkUploadable(other, { ...thread, platform: 'darwin' })).toThrow(/another thread|inbox/i)
    expect(() => s.media.checkUploadable(other, { ...thread, platform: 'linux' })).not.toThrow()
    // the allowance for the thread's own files stays exact: the other spelling of its own inbox is refused too (fails closed)
    const own = join(s.inbox, 'trip', 'md_a.png')
    expect(() => s.media.checkUploadable(own, { ...thread, platform: 'darwin' })).toThrow(/inbox/i)
  })
  onCaseExactTmp('an inbox spelled in another Unicode form is judged as the inbox on darwin', () => {
    const s = spelled('.talos-app', '.TALOS-APP', `${NFC}-inbox`, `${NFD}-inbox`)
    const other = join(s.inbox, 'garden', 'md_a.png')
    expect(() => s.media.checkUploadable(other, { ...thread, platform: 'darwin' })).toThrow(/another thread|inbox/i)
    expect(() => s.media.checkUploadable(other, { ...thread, platform: 'linux' })).not.toThrow()
  })
  onCaseExactTmp("the exact spelling still sends the thread's own inbox file on both", () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const s = spelled('.talos-app', '.TALOS-APP')
      const own = join(s.base, '.talos-inbox', 'trip', 'md_a.png')
      expect(() => s.media.checkUploadable(own, { ...thread, platform })).not.toThrow()
    }
  })
  test('the machine folders /proc, /sys and /dev are found in any case on darwin only', () => {
    const s = new MediaStore(paths(join(tmpdir(), 'aw-fold-none')), {} as never)
    for (const f of ['/PROC/self/environ', '/Sys/kernel', '/DEV/null']) {
      expect(s.isSensitive(f, 'darwin')).toBe(true)
      expect(s.isSensitive(f, 'linux')).toBe(false)
    }
    expect(s.isSensitive('/proc/self/environ', 'linux')).toBe(true)
  })
  // The reverse of onCaseExactTmp: only where the temp folder folds case (a Mac), with the running system's own rules.
  const onCaseFoldingTmp = test.skipIf(!foldsCase(realpathSync(tmpdir()))) // skip: needs a case-folding temp folder (a Mac's)
  onCaseFoldingTmp(
    'on a Mac, another case or Unicode form of the home is refused; the exact inbox spelling passes',
    () => {
      const base = mkdtempSync(join(realpathSync(tmpdir()), 'aw-macfold-'))
      made.push(base)
      for (const [homeName, typed] of [
        ['.talos-app', '.TALOS-APP'],
        [`${NFC}-home`, `${NFD}-home`],
      ] as const) {
        const p = paths(join(base, homeName), join(base, '.talos-inbox'))
        mkdirSync(join(p.home, 'media'), { recursive: true })
        mkdirSync(join(base, '.talos-inbox', 'trip'), { recursive: true })
        writeFileSync(join(p.home, 'config.json'), '{}')
        writeFileSync(join(base, '.talos-inbox', 'trip', 'md_a.png'), 'own')
        const media = new MediaStore(p, {} as never)
        const f = join(base, typed, 'config.json')
        expect(() => media.checkUploadable(f)).toThrow(/protected/)
        expect(() => media.checkUploadable(f, thread)).toThrow()
        expect(media.isSensitive(f)).toBe(true)
        expect(() => media.checkUploadable(join(base, '.talos-inbox', 'trip', 'md_a.png'), thread)).not.toThrow()
      }
    },
  )
  onCaseExactTmp('isSensitive takes the platform too', () => {
    const s = spelled('.talos-app', '.TALOS-APP')
    const f = join(s.elsewhere, 'config.json')
    expect(s.media.isSensitive(f, 'darwin')).toBe(true)
    expect(s.media.isSensitive(f, 'linux')).toBe(false)
  })
})
