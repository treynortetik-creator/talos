// scripts/unpack-folders.py: a copy comes back under another account name with every schedule paused; one that is damaged or in the way of
// something changes nothing; an entry that wants to go elsewhere stays out; and a made-up copy touches nothing and starts no schedule.
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

const py = (home: string, code: string, ...args: string[]) =>
  spawnSync('python3', ['-B', ...(code ? ['-c', code] : []), ...args], {
    env: { HOME: home, PATH: process.env.PATH },
    encoding: 'utf8',
  }).stdout
const script = (n: string) => join(import.meta.dirname, `${n}-folders.py`)
it('a copy comes back whole and paused, and never over or beside what it may touch', () => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'unpack-folders-')))
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))
  const at = (d: string) => join(root, d)
  const [old, drive, home, taken, had] = [at('old'), at('drive'), at('new'), at('taken'), at('had')]
  const put = (path: string, text: string) => {
    fs.mkdirSync(dirname(path), { recursive: true })
    fs.writeFileSync(path, text)
  }
  for (const d of [drive, home]) fs.mkdirSync(d)
  put(join(taken, 'agent/mine'), 'mine')
  put(join(old, '.config/talos/agent-dir'), join(old, 'agent'))
  put(join(old, 'agent/note.md'), 'kept')
  const talks = (h: string, d = 'agent') =>
    join(h, '.claude/projects', join(h, d).replace(/[^A-Za-z0-9]/g, '-'), 'mine')
  put(talks(old), 'talks')
  put(join(old, '.config/talos/app/devices.json'), '{}')
  put(join(old, 'Documents/project/file'), 'project')
  const inProject = { threads: [{ session_opts: { cwd: join(old, 'Documents/project') } }] }
  put(join(old, '.config/talos/app/config.json'), JSON.stringify(inProject))
  const jobs = `[{"id":"job","command":"ls ${old}/agent"},{"id":"off","enabled":false}]`
  put(join(old, '.config/chronos/jobs.json'), jobs)
  // the copy is made while the schedule and a thread run, under a process number that some other program has here
  const claim = join(old, '.chronos/state/claim-job-2026-01-02')
  put(`${claim}.owner.json`, JSON.stringify({ run_id: `r_${'0'.repeat(26)}`, pid: process.pid, runner: 'headless' }))
  fs.mkdirSync(claim)
  put(join(old, '.chronos/state/run-job-2026-01-02.json'), JSON.stringify({ status: 'running', pid: process.pid }))
  const thread = { state: 'running', pane_pid: process.pid, pane_start: 'then' }
  put(join(old, '.config/talos/app/sdk-workers.json'), JSON.stringify({ v: 1, threads: { a: thread } }))
  // macOS asks about this place, so a look before the person's press opens nothing there
  expect(py(old, '', script('pack'), '--look')).toContain(`"unread": ["${old}/Documents/project"]`)
  py(old, '', script('pack'), drive, '--projects')
  const file = join(drive, fs.readdirSync(drive).find((n) => n.endsWith('.tar')) as string)
  const bring = (to: string, from = file, how = 'bring') => py(to, '', script('unpack'), how, from)
  expect(bring(taken)).toContain('"failed": "exists"')
  const damaged = join(root, 'damaged.tar')
  const bytes = fs.readFileSync(file)
  bytes.write('lost', bytes.indexOf('kept'))
  fs.writeFileSync(damaged, bytes)
  expect(bring(home, damaged)).toContain('"failed": "damaged"')
  expect([fs.readdirSync(taken), fs.readdirSync(home)]).toEqual([['agent'], []])
  for (const n of ['.chronos', '.config/talos/app/keys', '.config/talos/app/python']) put(join(had, n, 'mine'), 'mine')
  for (const d of ['agent', 'agent-2']) put(talks(had, d), 'mine')
  const starts = 'Library/LaunchAgents/io.github.chronos.tick.plist' // what starts the earlier scheduler
  put(join(had, starts), '<plist><dict/></plist>')
  put(join(had, 'Library/Application Support/app.talos.desktop/restored-agent.json'), 'mine') // of an earlier return
  expect(bring(had)).toContain('"failed": "old_settings"')
  expect(fs.readFileSync(talks(had), 'utf8')).toBe('mine')
  expect(bring(had, file, 'bring-aside')).toContain('"done": true')
  expect([talks(had), talks(had, 'agent-2')].map((p) => fs.readFileSync(p, 'utf8'))).toEqual(['talks', 'mine'])
  expect(fs.globSync(`${had}/.config/talos/app/app-old-*/conversations/*/mine`)).toHaveLength(1)
  expect(fs.globSync(`${had}/.c*{-old-*,/talos/app/app-old-*/app/keys,/talos/app/python}/mine`)).toHaveLength(3)
  expect(fs.globSync(`${had}/.config/talos/app/app-old-*/restored-agent.json`)).toHaveLength(1)
  expect(fs.readdirSync(dirname(join(had, starts)))).toEqual([])
  put(join(home, 'Documents/project/file'), 'mine')
  expect(bring(home)).toContain('"failed": "projects_there"')
  expect(bring(home, file, 'bring-aside-projects')).toContain('"done": true')
  const projects = fs.globSync(`${home}/Documents/project{,-old-*}/file`).sort((a, b) => a.length - b.length)
  expect(projects.map((p) => fs.readFileSync(p, 'utf8'))).toEqual(['project', 'mine'])
  expect(fs.readFileSync(join(home, 'agent/note.md'), 'utf8')).toBe('kept')
  expect(fs.readFileSync(join(home, '.config/chronos/jobs.json'), 'utf8')).toContain(`ls ${home}/agent`)
  expect(fs.readdirSync(join(home, '.chronos/paused-jobs'))).toEqual(['job'])
  expect(fs.existsSync(join(home, '.config/talos/app/devices.json'))).toBe(false)
  expect(fs.readdirSync(join(home, '.chronos/state'))).toEqual(['failed-job-2026-01-02'])
  expect(fs.readFileSync(join(home, '.chronos/runs.jsonl'), 'utf8')).toContain('"status": "session_ended"')
  const threads = JSON.parse(fs.readFileSync(join(home, '.config/talos/app/sdk-workers.json'), 'utf8')).threads
  expect(threads).toEqual({ a: { state: 'running', pane_pid: 0 } })
})

// a copy as somebody could make it up: ours in form and seal, with the entries it is given ("f" a file, "d" a folder, "l" a link, "h" a second name)
const made = `import hashlib,importlib.util,io,json,sys; s=importlib.util.spec_from_file_location('p',sys.argv[1]); p=importlib.util.module_from_spec(s); s.loader.exec_module(p); T=p.tarfile
def add(kind, path, what=''):
    global n
    i=T.TarInfo('o/'+path); i.mode=0o700; i.type=dict(f=T.REGTYPE,d=T.DIRTYPE,l=T.SYMTYPE,h=T.LNKTYPE)[kind]; data=what.encode() if kind=='f' else b''
    i.size=len(data); i.linkname=what if kind in 'lh' else ''; t.addfile(i,io.BytesIO(data)); n+=1
    seal.update(p.entry_sum(i, hashlib.sha256(data).digest() if kind=='f' else b''))
folders=[['/o/agent','agent'],['/o/Documents/x','folder'],['/o/.chronos','chronos'],['/o/.config/chronos','chronos-conf']]
for name, more in json.loads(sys.argv[3]).items():
    seal=hashlib.sha256(); n=0; t=T.open(sys.argv[2]+'/'+name+'.tar','w',format=T.PAX_FORMAT)
    add('f',p.LABEL,json.dumps(dict(talos_copy=1,made_at='2026-01-01T00:00:00+00:00',home='/o',folders=folders,links=[],worked_in=[],server=None,history_days=None)))
    add('d','agent'); add('f','.config/chronos/jobs.json','[{"id":"job"}]')
    for e in more.split('|'): add(*e.split(' '))
    add('f',p.LABEL_END,json.dumps(dict(entries=n,seal=seal.hexdigest()))); t.close()`

it('a made-up copy reads, changes and starts nothing', () => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'unpack-made-up-')))
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))
  const deep = 'agent/p/q/r/s'
  const copies = {
    'second name': 'h agent/got o/agent/../../../Documents/private',
    'link below a link': `f agent/p/q/r/x|l ${deep} ../../..|l ${deep}/lib ../../../Library|l ${deep}/lib/LaunchAgents/x /o/agent/p|f Library/LaunchAgents/y|l agent/lib /etc`,
    'folder is a link': 'l .chronos /o/Documents',
    'other scheduler folder': 'f .config/chronos/config.json {"home_dir":"~/agent/x"}',
  }
  py(root, made, script('pack'), root, JSON.stringify(copies))
  for (const name of Object.keys(copies)) {
    const home = join(root, name)
    for (const n of ['Documents/private', 'Documents/paused-jobs/mine', 'Library/LaunchAgents/mine']) {
      fs.mkdirSync(dirname(join(home, n)), { recursive: true })
      fs.writeFileSync(join(home, n), 'MINE')
    }
    const said = py(home, '', script('unpack'), 'bring', `${home}.tar`)
    const all = (fs.readdirSync(home, { recursive: true }) as string[]).map((n) => join(home, n))
    const mine = all.filter((n) => fs.lstatSync(n).isFile() && fs.readFileSync(n, 'utf8') === 'MINE')
    expect(mine.length, name).toBe(3) // none gone, none copied to where the agent reads
    expect(fs.readdirSync(join(home, 'Library/LaunchAgents')), name).toEqual(['mine'])
    expect(all.filter((n) => n.endsWith('/lib'))).toEqual([])
    if (name === 'second name') expect(said).toContain('"failed": "damaged"')
    else expect(fs.readdirSync(join(home, '.chronos/paused-jobs')), name).toEqual(['job'])
    if (name.startsWith('other')) expect(fs.readFileSync(join(home, '.config/chronos/config.json'), 'utf8')).toBe('{}')
  }
})
