// scripts/pack-folders.py: a copy unpacks whole, holds no key (not even of a file swapped for a link meanwhile), and is never half there.
import { spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

const script = join(import.meta.dirname, 'pack-folders.py')
// just before a file is read, or SQLite opens it, a link to a key takes its place
const swap = `import importlib.util,os,sys; s=importlib.util.spec_from_file_location('p',sys.argv[1]); p=importlib.util.module_from_spec(s); s.loader.exec_module(p)
def first(do, at, name, key):
    def run(*a):
        if a[at].endswith(name): os.remove(a[at]); os.symlink(os.environ['HOME']+'/.config/talos/app/keys/'+key, a[at])
        return do(*a)
    return run
p.reach=first(p.reach,0,'agent/swapped','k'); p.Copy.open=staticmethod(first(p.Copy.open,0,'swapped.sqlite','k.sqlite')); p.main(['x',sys.argv[2]])`
const make = `import sqlite3,sys,time
for f in sys.argv[2:]: c=sqlite3.connect(f); c.execute('create table m(t)'); c.execute("insert into m values('MARK')"); c.commit()
c=sqlite3.connect(sys.argv[1]); c.execute('pragma journal_mode=wal'); c.execute('create table m(t)'); c.execute("insert into m values('first')"); c.commit()
c.execute("insert into m values('unfinished')"); print('open', flush=True); time.sleep(600)`

it('a copy unpacks whole and without a key, also when files are swapped, and is never left half done', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'pack-folders-')))
  const [home, drive, out] = ['home', 'drive', 'new'].map((d) => join(root, d)) as [string, string, string]
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))
  const put = (path: string, text: string) => {
    fs.mkdirSync(dirname(join(home, path)), { recursive: true })
    fs.writeFileSync(join(home, path), text)
  }
  for (const d of [drive, out]) fs.mkdirSync(d)
  put('.config/talos/agent-dir', join(home, 'Work Stuff/agent'))
  const kept = 'Work Stuff/agent/note.md|Work Stuff/agent/.env|.config/talos/app/media/m1|.chronos/history/x.md'.split(
    '|',
  )
  for (const n of kept) put(n, 'kept')
  const keys = '.config/talos/app/keys/k .config/talos/app/bridge.key .config/talos/notify.env .chronos/hook-secrets/j'
  for (const n of keys.split(' ')) put(n, 'MARK')
  put('.config/talos/app/config.json', '{"api_key":"MARK","threads":[{"name":"Garden"}]}')
  put('.config/chronos/jobs.json', '[{"id":"a","command":"curl --token MARK x"},{"id":"b","name":"Token report"}]')
  const db = '.config/talos/app/history.sqlite'
  const more = ['.config/talos/app/keys/k.sqlite', 'Work Stuff/agent/swapped.sqlite'].map((n) => join(home, n))
  const writer = spawn('python3', ['-c', make, join(home, db), ...more])
  onTestFinished(() => void writer.kill('SIGKILL'))
  await new Promise((ok) => writer.stdout.once('data', ok))
  put('Work Stuff/agent/swapped', 'x')
  const env = { HOME: home, PATH: process.env.PATH }
  const run = (...args: string[]) =>
    spawnSync('python3', args, { env, input: fs.readFileSync(script), encoding: 'utf8' })
  expect(run('-c', swap, script, drive).stdout).toContain('Done: ')
  const file = join(drive, fs.readdirSync(drive).find((n) => n.endsWith('.tar')) as string)
  expect(fs.readFileSync(file).includes('MARK')).toBe(false)
  expect(spawnSync('tar', ['-xpf', file, '-C', out]).status).toBe(0)
  for (const n of kept) expect(fs.readFileSync(join(out, home, n), 'utf8'), n).toBe('kept')
  expect(fs.readFileSync(join(out, home, '.config/chronos/jobs.json'), 'utf8')).toContain('Token report')
  const read = "import sqlite3,sys; print(*[r[0] for r in sqlite3.connect(sys.argv[1]).execute('select t from m')])"
  expect(run('-c', read, join(out, home, db)).stdout.trim()).toBe('first') // whole transactions only
  const before = fs.readdirSync(drive).sort()
  fs.chmodSync(join(home, 'Work Stuff/agent/note.md'), 0)
  expect(run('-I', '-', drive, '--app').stdout).toContain('"failed": "denied"') // the way the app runs it
  expect(fs.readdirSync(drive).sort()).toEqual(before)
})
