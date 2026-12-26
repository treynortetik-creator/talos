// The commands of company-servers.ts against a stand-in for Railway, the image registry and the servers themselves. The stand-in
// refuses what we know the real ones refuse: a wrong key, wrong ids, and a server whose settings the relay would not take.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { beforeEach, expect, it } from 'vitest'
import { loadEnv } from '../apps/relay/src/env.ts'
import { RAILWAY_URL, run } from './company-servers.ts'

const KEY = 'stand-in-access-key-1234'
// biome-ignore lint/suspicious/noExplicitAny: the stand-in reads whatever it is sent and checks it itself
type Any = any
async function standIn() {
  const o = { projects: new Map<string, Any>(), calls: [] as string[], fail: '', lose: '', sick: '' }
  const must = (ok: unknown, what: string) => {
    if (!ok) throw new Error(what)
  }
  const set = (id: string, change: object) => !!Object.assign(o.projects.get(id), change)
  const edges = (...list: object[]) => ({ edges: list.map((node) => ({ node })) })
  const get = ({ environmentId: e = '', serviceId = e.replace('e', 's'), projectId = e.slice(2) }: Any) => {
    must(e === `e-${projectId}` && serviceId === `s-${projectId}` && o.projects.has(projectId), 'wrong ids')
    return o.projects.get(projectId)
  }
  const ops: Record<string, (v: Any, input: Any) => unknown> = {
    apiToken: () => ({ workspaces: [{ id: 'w' }] }),
    projects: () => ({ ...edges(...o.projects.values()), pageInfo: { hasNextPage: false } }),
    project: ({ id }) => {
      const { image, host } = o.projects.get(id)
      const domains = { serviceDomains: host ? [{ domain: host }] : [], customDomains: [] }
      const service = { serviceId: `s-${id}`, serviceName: 'talos-server', source: { image }, domains }
      const serviceInstances = edges(...(image ? [service] : []))
      const volumeInstances = edges({ id: `v-${id}`, currentSizeMB: 12 })
      return { environments: edges({ id: `e-${id}`, serviceInstances, volumeInstances }) }
    },
    projectCreate: (_, { name, description }) => {
      const id = `id${o.calls.length}`
      o.projects.set(id, { id, name, description, vars: {} })
      return { id, environments: edges({ id: `e-${id}`, name: 'production' }) }
    },
    serviceCreate: (_, i) => ({ id: `s-${Object.assign(get(i), i.source).id}` }),
    volumeCreate: (_, i) => Object.assign(get(i), { disk: i.mountPath }),
    serviceDomainCreate: (_, i) => ({ domain: Object.assign(get(i), { host: `${get(i).name}.up.railway.app` }).host }),
    variableCollectionUpsert: (_, i) => !!Object.assign(get(i).vars, i.variables),
    serviceInstanceUpdate: (v, i) => !!Object.assign(get(v), i.source),
    serviceInstanceDeployV2: (v) => {
      const p = get(v)
      must(p.disk === '/data' && loadEnv(p.vars).RP_ID === p.host, 'bad settings') // the relay's own check of its settings
      return set(p.id, { running: p.name === o.sick ? '' : p.image.split(':')[1] }) && `d-${p.id}`
    },
    deployments: (_, i) => edges({ id: 'other', status: 'CRASHED' }, { id: `d-${get(i).id}`, status: 'SUCCESS' }),
    volumeInstanceBackupScheduleUpdate: ({ id }) => set(id.slice(2), { daily: o.sick !== 'backups' }),
    volumeInstanceBackupScheduleList: ({ id }) => (o.projects.get(id.slice(2)).daily ? [{ kind: 'DAILY' }] : []),
    projectScheduleDelete: ({ id }) => set(id, { deletedAt: new Date(), running: '' }),
    projectScheduleDeleteCancel: ({ id }) => set(id, { deletedAt: null, running: '0.1.50' }),
    projectDelete: ({ id }) => o.projects.delete(id),
  }
  const server = createServer(async (req, res) => {
    const send = (status: number, body: object) => res.writeHead(status).end(JSON.stringify(body))
    const url = new URL(String(req.headers['x-real-url']))
    if (url.host === 'ghcr.io') return send(/^\/token$|\/0\.1\.5\d$/.test(url.pathname) ? 200 : 404, { token: 't' })
    const p = [...o.projects.values()].find((x) => x.host === url.host)
    if (p) return send(p.running ? 200 : 502, { ok: !!p.running, release: p.running })
    const { query, variables: v } = (await json(req)) as Any
    const name = /\{\s*(\w+)/.exec(query.replace(/^\w+ \([^)]*\)/, ''))?.[1] ?? ''
    o.calls.push(name)
    try {
      must(url.href === RAILWAY_URL && req.headers.authorization === `Bearer ${KEY}`, 'Not Authorized')
      must(o.fail !== name, `no room for ${v.input?.variables?.DATA_KEY} ${KEY}`) // an unkind error: it repeats secrets
      const data = { [name]: ops[name]?.(v, v.input) }
      return o.lose === name ? req.socket.destroy() : send(200, { data })
    } catch (e) {
      send(200, { data: null, errors: [{ message: (e as Error).message }] })
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const go = (url: Any, init: RequestInit = {}) =>
    fetch(base, { method: 'POST', body: '{}', ...init, headers: { ...init.headers, 'x-real-url': url } })
  return Object.assign(o, { fetch: go as typeof fetch, close: () => server.close() })
}

let rail: Awaited<ReturnType<typeof standIn>>
let dir = ''
const printed: string[] = []
const said = () => printed.join('\n')
const cmd = (line: string, ...typed: string[]) => {
  const ask = typed.length ? async () => typed.shift() ?? '' : undefined
  printed.length = 0
  const quick = { fetch: rail.fetch, pollMs: 1, healthMs: 20 }
  const words = line.split(' ').map((w) => w.replace('@/', `${dir}/`)) // @/ is the test's folder, whose path may hold a space
  return run(words, { out: (l) => printed.push(l), ask, env: { RAILWAY_API_TOKEN: KEY }, ...quick })
}
const add = (n: string) => cmd(`add --release 0.1.50 --key-file @/${n} ${n}`)
const versions = () => [...rail.projects.values()].map((p) => p.running)
beforeEach(async () => {
  rail = await standIn()
  dir = mkdtempSync(join(tmpdir(), 'company-'))
  return () => rail.close() // the folder is in the run's own temp folder, which vitest.run-tmp.ts removes
})

it('add makes a running server; its keys are only in the private file, never printed and never in a git folder', async () => {
  expect(await cmd(`add --release 0.1.50 --key-file @/k --reports-to t.example.org`), said()).toBe(0)
  const p = [...rail.projects.values()][0]
  const file = readFileSync(join(dir, 'k'), 'utf8')
  expect([p?.name, p?.running, statSync(join(dir, 'k')).mode & 0o777]).toEqual(['talos-server-p01', '0.1.50', 0o600])
  expect(p?.vars.BUG_TEAM_INBOX_URL).toBe('https://t.example.org/api/bug-inbox')
  for (const k of ['DATA_KEY', 'VAPID_PRIVATE_KEY', 'JOIN_CODE', 'BUG_WEBHOOK_SECRET'])
    expect([file.includes(p?.vars[k]), said().includes(p?.vars[k])], k).toEqual([true, false])
  expect([file.includes(KEY), p?.daily, said()]).toEqual([false, true, expect.stringContaining('up to about 13 days')])
  rail.sick = 'backups' // Railway says yes, but they are not on
  expect(await add('p02')).toBe(1)
  expect(said()).toMatch(/p02 is up[\s\S]*BACKUPS ARE NOT ON.*tick Daily/)
  mkdirSync(join(dir, '.git'))
  expect([await add('p03'), rail.projects.size, readdirSync(dir)]).toEqual([1, 2, ['.git', 'k', 'p02']])
})

it('an add that fails halfway deletes what it made, or says exactly what is left', async () => {
  rail.fail = 'variableCollectionUpsert'
  expect([await add('p01'), rail.projects.size, readdirSync(dir)]).toEqual([1, 0, []])
  expect(said()).toMatch(/no room for \[hidden\] \[hidden\][\s\S]*Nothing is left/)
  Object.assign(rail, { fail: '', lose: 'projectCreate' }) // made, but the answer never came
  expect([await add('p01'), rail.projects.size]).toEqual([1, 0])
  Object.assign(rail, { fail: 'projectDelete', lose: 'variableCollectionUpsert' })
  expect([await add('p01'), rail.projects.size, readdirSync(dir)]).toEqual([1, 1, ['p01']])
  expect(said()).toMatch(/NOT CLEANED UP.*server-p01, holding the server, its disk, the address [\s\S]*remove p01/)
})

it('update moves the trial people first, stops at a sick server, and never goes back', async () => {
  for (const n of ['p01', 'p02', 'p03', 'p04']) await add(n)
  rail.sick = 'talos-server-p04'
  expect([await cmd('update 0.1.51 --first p03,p04'), versions()]).toEqual([1, ['0.1.50', '0.1.50', '0.1.51', '']])
  expect(said()).toMatch(/STOPPED at p04[\s\S]*healthy: p03\.[\s\S]*Not touched: p01, p02\./)
  expect([await cmd('list'), said().includes('p04  DOWN')]).toEqual([1, true])
  expect([await cmd('update 0.1.50'), versions()[2]]).toEqual([1, '0.1.51'])
  rail.sick = ''
  expect([await cmd('update 0.1.51 --first p03,p04'), new Set(versions())]).toEqual([0, new Set(['0.1.51'])])
})

it('remove asks twice and can be taken back for 48 hours; only --now deletes at once', async () => {
  await add('p01')
  const deletes = () => rail.calls.filter((n) => /Delete$/.test(n)).length
  for (const line of ['remove p01', 'remove p01 --now']) {
    const codes = [await cmd(`${line} --yes`, 'p01', 'p01'), await cmd(line, 'p01', 'yes')]
    expect([...codes, await cmd(line, 'p02', 'p01'), await cmd(line), deletes()]).toEqual([1, 1, 1, 1, 0])
  }
  expect([await cmd('remove p01', 'p01', 'p01'), versions(), deletes()]).toEqual([0, [''], 1])
  expect(said()).toMatch(/switched off now and deleted for good in 48 hours\. To keep it: node .* keep p01/)
  expect([await cmd('keep p01'), versions()]).toEqual([0, ['0.1.50']])
  expect([await cmd('remove p01 --now', 'p01', 'p01'), rail.projects.size]).toEqual([0, 0])
})
