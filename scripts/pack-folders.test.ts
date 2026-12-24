// scripts/pack-folders.py: the copy an owner makes for the day their Mac dies. One try from pack to unpack: a moved agent folder, the
// Mac's key, and a database whole while a program writes to it. And a file it may not read leaves no copy that only looks whole.
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

it('packs a moved agent, the key and an open database so they unpack whole, and leaves no copy that misses a file', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pack-folders-')))
  const [home, drive, out] = ['home', 'drive', 'new'].map((d) => join(root, d)) as [string, string, string]
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(home, path)), { recursive: true })
    writeFileSync(join(home, path), text)
  }
  for (const d of [drive, out]) mkdirSync(d)
  put('Work Stuff/agent/note.md', 'x')
  put('.config/talos/agent-dir', `${join(home, 'Work Stuff/agent')}\n`)
  put('.config/talos/app/bridge.key', 'key')
  chmodSync(join(home, '.config/talos/app/bridge.key'), 0o600)
  put('unrelated/private.txt', 'x')
  const writer = spawn('python3', [
    '-c',
    `import sqlite3,sys,time
c=sqlite3.connect(sys.argv[1]); c.execute('pragma journal_mode=wal'); c.execute('pragma wal_autocheckpoint=0'); c.execute('create table m(t)')
c.execute("insert into m values('first')"); c.commit(); c.execute("insert into m values('unfinished')"); print('open', flush=True); time.sleep(600)`,
    join(home, '.config/talos/app/history.sqlite'),
  ])
  onTestFinished(() => void writer.kill('SIGKILL'))
  await new Promise((ok) => writer.stdout.once('data', ok))
  const pack = () =>
    spawnSync('python3', [join(import.meta.dirname, 'pack-folders.py'), drive], {
      env: { HOME: home, PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
    })

  expect(pack().stdout).toContain('Done: ')
  const file = join(drive, readdirSync(drive)[0] as string)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(spawnSync('tar', ['-xpf', file, '-C', out]).status).toBe(0)
  const back = join(out, home)
  expect(existsSync(join(back, 'Work Stuff/agent/note.md'))).toBe(true)
  expect(statSync(join(back, '.config/talos/app/bridge.key')).mode & 0o777).toBe(0o600)
  expect(existsSync(join(back, 'unrelated'))).toBe(false)
  const read = "import sqlite3,sys; print(*[r[0] for r in sqlite3.connect(sys.argv[1]).execute('select t from m')])"
  const db = join(back, '.config/talos/app/history.sqlite')
  expect(spawnSync('python3', ['-c', read, db], { encoding: 'utf8' }).stdout.trim()).toBe('first')

  rmSync(file)
  chmodSync(join(home, 'Work Stuff/agent/note.md'), 0)
  expect(pack().status).not.toBe(0)
  expect(readdirSync(drive)).toEqual([])
})
