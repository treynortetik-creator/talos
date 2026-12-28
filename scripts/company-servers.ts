#!/usr/bin/env node
// One small Talos server per person at Railway, all run from here: add, list, update, remove, keep (docs/COMPANY-SERVERS.md).
//
//   node scripts/company-servers.ts            prints how to use it
//
// Nobody's agent runs this: whoever holds the access key controls every server. That is why it lives outside apps/bridge, whose own
// Railway module may only redeploy one server. The access key comes from RAILWAY_API_TOKEN and nowhere else. It goes into one header
// to one fixed address, is never written down, and say() blanks it, and every key made here, out of each printed line.
import { createECDH, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, existsSync, fsyncSync, ftruncateSync, openSync, realpathSync, unlinkSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { readJsonCapped } from '../apps/bridge/src/json-capped.ts'
import { INVITE_TTL_MS, makeInvite, mintJoinCode } from '../apps/bridge/src/relay/invite-cli.ts'
import { compareSemver, SEMVER } from '../packages/protocol/src/semver.ts'

export const RAILWAY_URL = 'https://backboard.railway.com/graphql/v2'
const REGISTRY = 'https://ghcr.io'
const IMAGE = 'treynortetik-creator/talos-relay'
const PREFIX = 'talos-server-'
const SERVICE = 'talos-server'
/** In every project's description: a project that only has the right name is not ours and is never touched. */
const MARK = 'Made by Talos company-servers'
const PERSON = /^p\d{2,3}$/
const HOST = /^(?=.{4,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/
const MAX_ANSWER = 1024 * 1024

const USAGE = `One small Talos server per person. People are numbers here (p01, p02), never names.

  add --release 0.1.50 --key-file <new file> [--domain talos.example.com]
      [--reports-to talos.example.org] [p07]
      Makes one server. Without a number it takes the next free one. The keys go into the file you name.
      With --reports-to, bug reports from this server also go to that Talos server, screenshot included.
  list
      Shows each server: up or down, and its version.
  update 0.1.51 [--first p01,p02]
      Moves every server to that version: the two trial people first (p01 and p02 if you name nobody), then the rest, one at a time.
  remove p07 [--now]
      Switches one person's server off and deletes it, with everything on it, 48 hours later. It asks twice.
      With --now it is gone at once and nobody can bring it back: for somebody who has left the company.
  keep p07
      Takes back a remove from the last 48 hours: the server starts again with everything on it.

Before you start, put the Railway access key in RAILWAY_API_TOKEN. How, and what it costs: docs/COMPANY-SERVERS.md`

/** Every call this script can make. Nothing here is built from input: values go in as variables. */
export const CALLS = {
  workspaces: 'query { apiToken { workspaces { id } } }',
  projects: `query ($workspaceId: String!, $after: String) { projects(workspaceId: $workspaceId, first: 100, after: $after, includeDeleted: true) {
    edges { node { id name description deletedAt } } pageInfo { hasNextPage endCursor } } }`,
  project: `query ($id: String!) { project(id: $id) { environments { edges { node { id name
    serviceInstances { edges { node { serviceId serviceName source { image } domains { serviceDomains { domain } customDomains { domain } } } } }
    volumeInstances { edges { node { id currentSizeMB } } } } } } } }`,
  projectCreate: `mutation ($input: ProjectCreateInput!) { projectCreate(input: $input) { id environments { edges { node { id name } } } } }`,
  serviceCreate: 'mutation ($input: ServiceCreateInput!) { serviceCreate(input: $input) { id } }',
  volumeCreate: 'mutation ($input: VolumeCreateInput!) { volumeCreate(input: $input) { id } }',
  serviceDomainCreate: 'mutation ($input: ServiceDomainCreateInput!) { serviceDomainCreate(input: $input) { domain } }',
  customDomainCreate: `mutation ($input: CustomDomainCreateInput!) { customDomainCreate(input: $input) { domain status {
    verificationDnsHost verificationToken dnsRecords { fqdn recordType requiredValue } } } }`,
  variables: 'mutation ($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }',
  settings: `mutation ($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) {
    serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input) }`,
  start: `mutation ($serviceId: String!, $environmentId: String!) {
    serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId) }`,
  starts: `query ($input: DeploymentListInput!) { deployments(input: $input, first: 20) { edges { node { id status } } } }`,
  backupsOn: `mutation ($id: String!) { volumeInstanceBackupScheduleUpdate(volumeInstanceId: $id, kinds: [DAILY]) }`,
  backups: 'query ($id: String!) { volumeInstanceBackupScheduleList(volumeInstanceId: $id) { kind } }',
  deleteLater: 'mutation ($id: String!) { projectScheduleDelete(id: $id) }',
  deleteCancel: 'mutation ($id: String!) { projectScheduleDeleteCancel(id: $id) }',
  projectDelete: 'mutation ($id: String!) { projectDelete(id: $id) }',
} as const

export type Deps = {
  out: (line: string) => void
  /** One question to the person at the keyboard. Missing: nobody is there, so nothing is deleted. */
  ask?: ((question: string) => Promise<string>) | undefined
  env: Record<string, string | undefined>
  fetch: typeof fetch
  signal?: AbortSignal
  pollMs?: number
  startMs?: number
  healthMs?: number
}

/** An expected end, in words for the person who runs this. `unsure`: Railway may have done it all the same. */
class Stop extends Error {
  readonly unsure: boolean
  constructor(message: string, unsure = false) {
    super(message)
    this.unsure = unsure
  }
}

type Edges<T> = { edges: { node: T }[] }
const nodes = <T>(c: Edges<T> | null | undefined): T[] => (c?.edges ?? []).map((e) => e.node)
type Project = { id: string; person: string; run: string }
type Server = {
  serviceId: string
  environmentId: string
  host?: string
  address?: string
  image?: string
  disks: string[]
  mb: number
}
type Target = { projectId: string; serviceId: string; environmentId: string; host: string }
type Health = { up: boolean; release?: string; why: string }

/** How long Railway keeps a project that was deleted with a way back. */
const GRACE_MS = 48 * 3600_000
const keepCommand = (person: string) => `node scripts/company-servers.ts keep ${person}`

/** Why a file with keys may not go in this folder, or undefined. `dir` is a real path (no links left in it). */
export function badFolder(dir: string, home = homedir(), mac = process.platform === 'darwin'): string | undefined {
  const synced =
    /^(mobile documents|cloudstorage|icloud ?drive.*|dropbox.*|onedrive.*|google ?drive.*|my drive|box|box sync|nextcloud|owncloud|syncthing|sync)$/i
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, '.git')))
      return 'that folder belongs to a git project, so the keys could be shared with the code'
    if (synced.test(basename(d)) || ['.stfolder', '.dropbox', '.dropbox.cache'].some((m) => existsSync(join(d, m))))
      return 'that folder is copied to other computers or to the internet'
    if (dirname(d) === d) break
  }
  const inHome = (name: string) => `${dir}/`.toLowerCase().startsWith(`${home}/${name}/`.toLowerCase())
  if (mac && (inHome('Desktop') || inHome('Documents')))
    return 'a Mac may copy the Desktop and Documents folders to iCloud'
  return undefined
}

/** Makes the empty key file, readable by this user only. It never replaces a file that is already there. */
function newKeyFile(named: string): { path: string; fd: number } {
  let dir: string
  try {
    dir = realpathSync(dirname(resolve(named)))
  } catch {
    throw new Stop('The folder for the key file does not exist. Make it first, then try again.')
  }
  const why = badFolder(dir, realpathSync(homedir()))
  if (why)
    throw new Stop(
      `The key file can't go there: ${why}. Choose a private folder, for example one named talos-keys in your home folder.`,
    )
  const path = join(dir, basename(named))
  try {
    return { path, fd: openSync(path, 'wx', 0o600) }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Stop(
        'There is already a file with that name. It was not touched: it may hold keys. Choose another name.',
      )
    throw new Stop("The key file can't be made in that folder. Check that you may write there.")
  }
}

/** What the four commands share: printing without secrets, the calls to Railway, and the questions to a server. */
function connection(deps: Deps) {
  const { env } = deps
  const { pollMs = 5000, startMs = 10 * 60_000, healthMs = 3 * 60_000 } = deps
  const token = (env.RAILWAY_API_TOKEN ?? '').trim()
  const secrets = new Set<string>()
  const hide = (v: string) => {
    if (v) for (const s of [v, encodeURIComponent(v), JSON.stringify(v).slice(1, -1)]) secrets.add(s)
    return v
  }
  hide(token)
  /** Text safe to print: no secret we know, no control characters (some of it comes from other people's servers). */
  const clean = (text: string): string => {
    let s = text
    for (const v of [...secrets].sort((a, b) => b.length - a.length)) s = s.split(v).join('[hidden]')
    return s.replace(/[^\P{C}\n]/gu, ' ')
  }
  const say = (text: string) => deps.out(clean(text))
  const short = (v: unknown) => clean(String(v)).replace(/\s+/g, ' ').trim().slice(0, 200)

  let cleaning = false
  const stillWanted = () => {
    if (deps.signal?.aborted && !cleaning) throw new Stop('You stopped it.')
  }
  const pause = async () => {
    await sleep(pollMs, undefined, deps.signal ? { signal: deps.signal } : {}).catch(() => {})
    stillWanted()
  }

  /** One call, sent once: repeating a "make" could make two. */
  // biome-ignore lint/suspicious/noExplicitAny: the shape is what CALLS asks for; every value used is checked where it is used
  async function call(name: keyof typeof CALLS, variables: object = {}): Promise<any> {
    stillWanted()
    let status: number
    let body: { data?: unknown; errors?: { message?: unknown }[] } | null
    try {
      const res = await deps.fetch(RAILWAY_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query: CALLS[name], variables }),
        redirect: 'error', // following one could carry the access key to another address
        signal: AbortSignal.timeout(30_000),
      })
      status = res.status
      body = (await readJsonCapped(res, MAX_ANSWER)) as typeof body
    } catch {
      throw new Stop('Railway did not answer. Check the internet connection and status.railway.com.', true)
    }
    if (status === 200 && body?.data && !body.errors?.length) return body.data
    const said = short(body?.errors?.map((e) => e.message).join('; ') || `error ${status}`)
    if (status === 401 || status === 403 || /not authorized|unauthorized|forbidden/i.test(said))
      throw new Stop('Railway refused the access key. It may be mistyped, expired, or made for another workspace.')
    if (status === 429) throw new Stop('Railway asks us to slow down. Wait an hour, then try again.')
    throw new Stop(`Railway said: ${said}`, status >= 500 || !body)
  }

  let workspaceId = ''
  async function connect() {
    if (!token)
      throw new Stop('No access key. Put it in RAILWAY_API_TOKEN first (docs/COMPANY-SERVERS.md, "Before you start").')
    const list = (await call('workspaces')).apiToken?.workspaces ?? []
    if (list.length !== 1)
      throw new Stop(
        `This access key opens ${list.length} Railway workspaces. Make one that opens only the company's workspace, so nothing can land in the wrong place.`,
      )
    workspaceId = String(list[0].id)
  }

  /** Our servers in order of number, those deleted in the last 48 hours, and every number a project of any origin still uses. */
  async function servers(): Promise<{ ours: Project[]; waiting: Project[]; taken: Set<string> }> {
    const ours: Project[] = []
    const waiting: Project[] = []
    const taken = new Set<string>()
    let after: string | null = null
    do {
      const { projects } = await call('projects', { workspaceId, after })
      for (const p of nodes<{ id: string; name: string; description: string | null; deletedAt: string | null }>(
        projects,
      )) {
        const person = p.name.startsWith(PREFIX) ? p.name.slice(PREFIX.length) : ''
        // Railway doesn't say whether deletedAt is when it was asked or when it will happen, so both count.
        const recent = p.deletedAt && Math.abs(Date.parse(p.deletedAt) - Date.now()) < GRACE_MS + 3600_000
        if ((p.deletedAt && !recent) || !PERSON.test(person)) continue
        taken.add(person)
        if (p.description?.startsWith(MARK))
          (recent ? waiting : ours).push({ id: p.id, person, run: p.description.slice(MARK.length).trim() })
      }
      after = projects.pageInfo.hasNextPage ? projects.pageInfo.endCursor : null
    } while (after)
    return { ours: ours.sort((a, b) => Number(a.person.slice(1)) - Number(b.person.slice(1))), waiting, taken }
  }

  /** What stands in one project, or undefined when its server was never finished. */
  async function look(p: Project): Promise<Server | undefined> {
    type Instance = {
      serviceId: string
      serviceName: string
      source: { image: string | null } | null
      domains: { serviceDomains: { domain: string }[]; customDomains: { domain: string }[] }
    }
    type Env = {
      id: string
      name: string
      serviceInstances: Edges<Instance>
      volumeInstances: Edges<{ id: string; currentSizeMB: number }>
    }
    const envs = nodes<Env>((await call('project', { id: p.id })).project?.environments)
    const e = envs.find((x) => x.name === 'production') ?? envs[0]
    const s = nodes(e?.serviceInstances).find((x) => x.serviceName === SERVICE)
    if (!e || !s) return undefined
    const host = s.domains.serviceDomains.map((d) => d.domain).find((d) => HOST.test(d) && d.endsWith('.railway.app'))
    const address = s.domains.customDomains.map((d) => d.domain).find((d) => HOST.test(d)) ?? host
    const image = s.source?.image?.split(':').pop()
    return {
      serviceId: s.serviceId,
      environmentId: e.id,
      ...(host ? { host } : {}),
      ...(address ? { address } : {}),
      ...(image && SEMVER.test(image) ? { image } : {}),
      disks: nodes(e.volumeInstances).map((v) => v.id),
      mb: Math.round(nodes(e.volumeInstances).reduce((n, v) => n + v.currentSizeMB, 0)),
    }
  }

  /** Asks a server its one public question. It says up or not and the version, nothing about anyone. */
  async function health(host: string | undefined): Promise<Health> {
    if (!host) return { up: false, why: 'it has no address' }
    try {
      const res = await deps.fetch(`https://${host}/healthz`, {
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      })
      const b = (await readJsonCapped(res)) as { ok?: unknown; release?: unknown } | null
      const release = typeof b?.release === 'string' && SEMVER.test(b.release) ? b.release : undefined
      if (res.status === 200 && b?.ok === true) return { up: true, why: '', ...(release ? { release } : {}) }
      return { up: false, why: `it answers with error ${res.status}` }
    } catch {
      return { up: false, why: 'it does not answer' }
    }
  }

  /** A mistyped version would break the first server it reaches, so the public list of releases is asked first. */
  async function mustExist(release: string) {
    let status = 0
    try {
      const signal = AbortSignal.timeout(20_000)
      const res = await deps.fetch(`${REGISTRY}/token?scope=repository:${IMAGE}:pull`, { signal })
      const pull = ((await readJsonCapped(res)) as { token?: unknown } | null)?.token
      const accept =
        'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'
      const found = await deps.fetch(`${REGISTRY}/v2/${IMAGE}/manifests/${release}`, {
        signal,
        headers: { authorization: `Bearer ${pull}`, accept },
      })
      status = found.status
      void found.body?.cancel()
    } catch {}
    if (status === 404) throw new Stop(`There is no published Talos server ${release}. Nothing was changed.`)
    if (status !== 200)
      throw new Stop(
        `I couldn't check that Talos server ${release} exists (ghcr.io did not answer properly). Nothing was changed. Try again later.`,
      )
  }

  /** Starts a server and waits until Railway says it runs AND it answers with the version we asked for. */
  async function startAndWait(t: Target, release: string) {
    const { projectId, serviceId, environmentId } = t
    const id = (await call('start', { serviceId, environmentId })).serviceInstanceDeployV2
    let last = 'nothing yet'
    for (const end = Date.now() + startMs; last !== 'SUCCESS'; await pause()) {
      try {
        const list = nodes<{ id: string; status: string }>(
          (await call('starts', { input: { projectId, serviceId, environmentId } })).deployments,
        )
        last = short(list.find((d) => d.id === id)?.status ?? last)
      } catch (e) {
        if (!(e instanceof Stop) || !e.unsure) throw e // one lost answer while waiting is no reason to give up
      }
      if (last === 'SUCCESS') break
      if (['FAILED', 'CRASHED', 'REMOVED', 'SKIPPED', 'NEEDS_APPROVAL', 'SLEEPING'].includes(last))
        throw new Stop(`The server did not start (Railway calls it ${last}).`)
      if (Date.now() > end) throw new Stop(`The server was not ready in time (Railway's last word: ${last}).`)
    }
    const h = await waitUntilUp(t.host, release)
    if (!h.up) throw new Stop(`Railway says the server runs, but ${h.why}.`)
  }

  /** Asks a server again and again until it is up (with that version, when one is named), or the time is over. */
  async function waitUntilUp(host: string | undefined, release?: string): Promise<Health> {
    for (const end = Date.now() + healthMs; ; await pause()) {
      const h = await health(host)
      if (h.up && (!release || h.release === release)) return h
      if (Date.now() > end)
        return h.up ? { up: false, why: `it reports version ${h.release ?? 'unknown'}, not ${release}` } : h
    }
  }

  /** Switches daily backups on for a new server and asks Railway whether they really are. Says why not, else undefined. */
  async function backupsOn(p: Project): Promise<string | undefined> {
    try {
      const disks = (await look(p))?.disks ?? []
      if (disks.length !== 1) return "Railway doesn't show the server's disk"
      await call('backupsOn', { id: disks[0] })
      const on = (await call('backups', { id: disks[0] })).volumeInstanceBackupScheduleList
      return on.some((b: { kind: string }) => b.kind === 'DAILY') ? undefined : 'Railway still shows no daily backup'
    } catch (e) {
      return e instanceof Stop ? e.message : 'Railway gave an answer I did not understand'
    }
  }

  /** Deletes one project, at once or in 48 hours, and looks whether it is really off the list of live ones. */
  async function destroy(
    id: string,
    how: 'projectDelete' | 'deleteLater' = 'projectDelete',
  ): Promise<{ gone: boolean | 'unknown'; why: string }> {
    let why = ''
    try {
      await call(how, { id })
    } catch (e) {
      why = e instanceof Error ? e.message : ''
    }
    try {
      return { gone: !(await servers()).ours.some((p) => p.id === id), why }
    } catch {
      return { gone: 'unknown', why }
    }
  }

  /** From here on Ctrl-C no longer stops us: leaving a clean-up or a delete halfway would only hide how it ended. */
  const finish = () => {
    cleaning = true
  }
  const workspace = () => workspaceId
  return {
    deps,
    say,
    short,
    hide,
    stillWanted,
    finish,
    call,
    connect,
    workspace,
    servers,
    look,
    health,
    mustExist,
    startAndWait,
    waitUntilUp,
    backupsOn,
    destroy,
  }
}
type Connection = ReturnType<typeof connection>

async function add(
  c: Connection,
  wanted: string | undefined,
  release: string,
  keyFile: string,
  domain: string | undefined,
  reportsTo: string | undefined,
): Promise<number> {
  const {
    deps,
    say,
    short,
    hide,
    finish,
    call,
    connect,
    workspace,
    servers,
    mustExist,
    startAndWait,
    backupsOn,
    destroy,
  } = c
  const file = newKeyFile(keyFile)
  let keepFile = false
  let written = false
  const runId = randomBytes(4).toString('hex')
  let projectId: string | undefined
  let asked = false
  let person = ''
  const made: string[] = [] // in words, for the case that it can't be cleaned up
  try {
    await mustExist(release)
    await connect()
    const { taken } = await servers()
    person = wanted ?? `p${String(Math.max(0, ...[...taken].map((p) => Number(p.slice(1)))) + 1).padStart(2, '0')}`
    if (taken.has(person))
      throw new Stop(
        `${person} is already used. Nothing was made. Choose another number, or leave it out to get the next free one. (A number stays used for 48 hours after a remove.)`,
      )
    if (!PERSON.test(person)) throw new Stop('All numbers up to p999 are used.')
    say(`Making a server for ${person}, version ${release}.`)

    asked = true
    const { projectCreate: project } = await call('projectCreate', {
      input: { name: PREFIX + person, description: `${MARK} ${runId}`, workspaceId: workspace() },
    })
    projectId = String(project.id)
    const envs = nodes<{ id: string; name: string }>(project.environments)
    const environmentId = (envs.find((e) => e.name === 'production') ?? envs[0])?.id
    if (!environmentId) throw new Stop('Railway made the project without a place to run in.')
    if ((await servers()).ours.filter((p) => p.person === person).length !== 1)
      throw new Stop(`Someone else made ${person} at the same moment.`)
    const image = `ghcr.io/${IMAGE}:${release}`
    const serviceId = String(
      (await call('serviceCreate', { input: { projectId, environmentId, name: SERVICE, source: { image } } }))
        .serviceCreate.id,
    )
    made.push('the server')
    await call('volumeCreate', { input: { projectId, environmentId, serviceId, mountPath: '/data' } })
    made.push('its disk')
    const host = String(
      (await call('serviceDomainCreate', { input: { serviceId, environmentId, targetPort: 8080 } })).serviceDomainCreate
        .domain,
    )
    if (!HOST.test(host) || !host.endsWith('.railway.app'))
      throw new Stop('Railway gave the server an address I do not recognise.')
    made.push(`the address ${host}`)
    let address = host
    const dns: string[] = []
    if (domain) {
      address = `${person}.${domain}`
      const { status } = (
        await call('customDomainCreate', {
          input: { projectId, environmentId, serviceId, domain: address, targetPort: 8080 },
        })
      ).customDomainCreate
      made.push(`the address ${address}`)
      for (const r of status.dnsRecords)
        dns.push(
          `  ${short(r.recordType).replace(/^DNS_RECORD_TYPE_/, '')}  ${short(r.fqdn)}  ${short(r.requiredValue)}`,
        )
      if (status.verificationToken)
        dns.push(`  TXT  ${short(status.verificationDnsHost)}  ${short(status.verificationToken)}`)
    }

    const pair = createECDH('prime256v1')
    const vapidPublic = pair.generateKeys('base64url')
    const vapidPrivate = hide(Buffer.from(pair.getPrivateKey('hex').padStart(64, '0'), 'hex').toString('base64url'))
    const dataKey = hide(randomBytes(32).toString('base64'))
    const code = hide(mintJoinCode())
    const reportKey = reportsTo && hide(`whsec_${randomBytes(32).toString('base64')}`)
    const now = Date.now()
    const until = new Date(now + INVITE_TTL_MS).toISOString()
    const text = `Talos server ${person}: its keys. Keep this file private.

If you lose DATA_KEY, and Railway no longer has this server's settings either, nobody can ever open its data or its backups
again. We can't help then: there is no second copy. Put this file in the company password manager, then delete it here.

Address: https://${address}
Version when made: ${release}
DATA_KEY=${dataKey}
VAPID_PUBLIC_KEY=${vapidPublic}
VAPID_PRIVATE_KEY=${vapidPrivate}
${reportKey ? `\nBug reports. Add this entry to BUG_INBOX_SECRETS on ${reportsTo}, with a comma between entries. If ${person} already has one there, replace it: two for the same number stop your server.\n${person}=${reportKey}\n` : ''}
The invite. Send this one link to the person, never the whole file. It works once, until ${until}:
https://${address}/join#c=${code}
`
    written = true
    try {
      ftruncateSync(file.fd, 0)
      writeSync(file.fd, text)
      fsyncSync(file.fd) // the keys are on the disk before any server uses them
    } catch {
      throw new Stop('The keys could not be written to your file (is the disk full?).')
    }
    await call('variables', {
      input: {
        projectId,
        environmentId,
        serviceId,
        skipDeploys: true,
        variables: {
          NODE_ENV: 'production',
          PORT: '8080',
          DATA_DIR: '/data',
          PUBLIC_ORIGIN: `https://${address}`,
          RP_ID: address,
          RELAY_KIND: 'hosted',
          TRUST_PROXY_HOPS: '1',
          VAPID_SUBJECT: `https://${address}`,
          VAPID_PUBLIC_KEY: vapidPublic,
          VAPID_PRIVATE_KEY: vapidPrivate,
          DATA_KEY: dataKey,
          JOIN_CODE: code,
          JOIN_CODE_EXPIRES_AT: until,
          ...(reportKey && {
            BUG_WEBHOOK_SECRET: reportKey,
            BUG_TEAM_INBOX_URL: `https://${reportsTo}/api/bug-inbox`,
          }),
        },
      },
    })
    await call('settings', {
      serviceId,
      environmentId,
      input: {
        healthcheckPath: '/healthz',
        healthcheckTimeout: 300,
        numReplicas: 1,
        sleepApplication: false,
        restartPolicyType: 'ON_FAILURE',
        restartPolicyMaxRetries: 10,
      },
    })
    say('Everything is made. Starting it; this can take a few minutes.')
    await startAndWait({ projectId, serviceId, environmentId, host }, release)
    keepFile = true

    const invite = await makeInvite(address, { mint: () => code, now, fetch: deps.fetch })
    say(`\n${person} is up on version ${release}: https://${address}`)
    say(`Its keys and the invite link are in ${file.path}`)
    const noBackups = await backupsOn({ id: projectId, person, run: runId })
    if (!noBackups)
      say(
        'Daily backups are on. Because of them, messages stay at Railway for up to about 13 days: 7 on the server and 6 more in the backups.',
      )
    say('\nStill to do by hand:')
    if (noBackups)
      say(
        `- BACKUPS ARE NOT ON (${noBackups}). Switch them on: on Railway's website, open the project ${PREFIX}${person}, the server, then Backups, and tick Daily.`,
      )
    if (dns.length) {
      say(`- Ask whoever runs the company's web addresses to add these entries (type, name, value):\n${dns.join('\n')}`)
      say(
        `- Wait until https://${address} opens before you send the link. If that takes more than a week, the link has run out: run remove ${person} --now, then add.`,
      )
    } else if (!invite.ok || invite.warning)
      say(
        `- The server is up, but it did not take the invite check yet. Open https://${address} before you send the link.`,
      )
    if (reportsTo)
      say(
        `- Bug reports: add the entry from the key file to BUG_INBOX_SECRETS on ${reportsTo} (replace an old one for ${person}) and deploy it. Until then no report from ${person} arrives there. Tell the person that their reports go there, screenshot included.`,
      )
    say('- Put the key file in the company password manager, then delete it here.')
    say('- Send the person the one link from the file, not the file.')
    return noBackups ? 1 : 0
  } catch (e) {
    say(
      `\nSTOPPED: ${e instanceof Stop ? e.message : `a fault in this script (${short(e instanceof Error ? e.message : e)})`}`,
    )
    if (!asked) return 1 // nothing was asked for at Railway yet
    finish()
    if (!projectId && e instanceof Stop && !e.unsure) {
      say('Nothing was made at Railway.')
      return 1
    }
    // The answer to "make a project" can get lost while the project is made. Our own run number finds it again.
    projectId ??= await servers().then(
      (l) => l.ours.find((p) => p.run === runId)?.id,
      () => undefined,
    )
    const end = projectId ? await destroy(projectId) : { gone: 'unknown' as const, why: '' }
    if (end.gone === true) {
      say(
        `Cleaned up: the half-made server for ${person} is deleted and Railway no longer lists it. Nothing is left. You can run add again.`,
      )
      return 1
    }
    keepFile = written
    say(
      `${end.gone === false ? 'NOT CLEANED UP' : "I CAN'T TELL WHETHER IT IS CLEANED UP"}: Railway ${end.gone === false ? 'still has' : 'may still have'} the project ${PREFIX}${person}, holding ${made.join(', ') || 'nothing yet'}${e instanceof Stop && e.unsure ? ', and perhaps the piece Railway was making when it stopped answering' : ''}. It may cost money. Nobody was invited to it.`,
    )
    if (end.why) say(`Why: ${end.why}`)
    say(
      `Run list in a few minutes. If ${person} is there, run: remove ${person}. Or delete that project on Railway's website.`,
    )
    if (written) say(`Its keys are still in ${file.path}. Delete that file once the project is gone.`)
    return 1
  } finally {
    closeSync(file.fd)
    if (!keepFile) unlinkSync(file.path)
  }
}

async function list(c: Connection): Promise<number> {
  const { say, connect, servers, look, health } = c
  await connect()
  const { ours, waiting, taken } = await servers()
  if (!ours.length) say('There are no servers yet.')
  let bad = 0
  for (const p of ours) {
    const s = await look(p)
    const h = await health(s?.host)
    // The server is asked at Railway's own address; a company address in front of it can be broken all the same.
    const front = h.up && s && s.address !== s.host ? await health(s.address) : h
    if (!front.up) bad++
    if (!s) say(`${p.person}  NOT FINISHED  Making it was interrupted. Run remove ${p.person} --now, then add.`)
    else if (h.up && !front.up)
      say(
        `${p.person}  NOT REACHABLE  ${h.release ?? 'version unknown'}  The server runs, but https://${s.address} does not open. Check the company's web address entries.`,
      )
    else if (h.up) say(`${p.person}  up    ${h.release ?? 'version unknown'}  https://${s.address}`)
    else
      say(
        `${p.person}  DOWN  ${s.image ? `should run ${s.image}` : 'version unknown'}  ${s.address ? `https://${s.address}  ` : ''}(${h.why})`,
      )
  }
  for (const p of waiting)
    say(
      `${p.person}  REMOVED  To keep it, if that was less than 48 hours ago and without --now: ${keepCommand(p.person)}`,
    )
  const foreign = [...taken].filter((t) => ![...ours, ...waiting].some((p) => p.person === t))
  if (foreign.length) say(`Not made by this script, so left alone: ${foreign.map((t) => PREFIX + t).join(', ')}`)
  if (ours.length) say(`${ours.length - bad} of ${ours.length} up.`)
  return bad ? 1 : 0
}

async function update(c: Connection, release: string, firstText: string | undefined): Promise<number> {
  const { say, stillWanted, call, connect, servers, look, health, mustExist, startAndWait } = c
  const named = firstText?.split(',').map((s) => s.trim())
  if (named && (named.length !== 2 || named[0] === named[1] || !named.every((n) => PERSON.test(n))))
    throw new Stop('Name exactly two trial people, like this: --first p01,p02')
  await mustExist(release)
  await connect()
  const { ours } = await servers()
  if (!ours.length) throw new Stop('There are no servers yet.')
  if (new Set(ours.map((p) => p.person)).size !== ours.length)
    throw new Stop("Two servers have the same number. Run list, and sort that out on Railway's website first.")
  const missing = named?.find((n) => !ours.some((p) => p.person === n))
  if (missing) throw new Stop(`There is no server for ${missing}. Nothing was changed.`)

  // Everything is looked at before anything is changed.
  const ready: { p: Project; t: Target; done: boolean }[] = []
  const unfinished: string[] = []
  for (const p of ours) {
    const s = await look(p)
    if (!s?.host) {
      unfinished.push(p.person)
      continue
    }
    const h = await health(s.host)
    const known = [h.release, s.image].filter((v) => v !== undefined)
    if (!known.length)
      throw new Stop(
        `I can't tell which version ${p.person} runs, so I can't be sure ${release} is newer. Nothing was changed.`,
      )
    const newer = known.find((v) => compareSemver(release, v) === -1)
    if (newer)
      throw new Stop(
        `${p.person} is already on ${newer}, which is newer than ${release}. This script never goes back to an older version: the newer one may have changed the stored data. Nothing was changed.`,
      )
    const t = { projectId: p.id, serviceId: s.serviceId, environmentId: s.environmentId, host: s.host }
    ready.push({ p, t, done: h.up && h.release === release && s.image === release })
  }
  const trial = named ?? ready.slice(0, 2).map((x) => x.p.person)
  const order = [
    ...ready.filter((x) => trial.includes(x.p.person)),
    ...ready.filter((x) => !trial.includes(x.p.person)),
  ]
  const names = (l: typeof ready) => l.map((x) => x.p.person).join(', ') || 'nobody'
  say(
    `Trial people first: ${names(order.filter((x) => trial.includes(x.p.person)))}. Each server is away for a moment while it changes.`,
  )
  for (const [i, x] of order.entries()) {
    if (x.done) {
      say(`${x.p.person}  already on ${release}`)
      continue
    }
    say(`${x.p.person}  moving to ${release} ...`)
    let changed = false
    try {
      stillWanted()
      changed = true
      await call('settings', {
        serviceId: x.t.serviceId,
        environmentId: x.t.environmentId,
        input: { source: { image: `ghcr.io/${IMAGE}:${release}` } },
      })
      await startAndWait(x.t, release)
    } catch (e) {
      if (!(e instanceof Stop)) throw e
      say(`\nSTOPPED at ${x.p.person}: ${e.message}`)
      say(`On ${release} and healthy: ${names(order.slice(0, i))}.`)
      say(`Not touched: ${names(order.slice(changed ? i + 1 : i).filter((o) => !o.done))}.`)
      if (changed)
        say(
          `${x.p.person} may be down. I did not put the older version back: the newer one may already have changed the stored data. Look at this server's log on Railway's website. When the cause is gone, run the same update again; it carries on from here.`,
        )
      return 1
    }
    say(`${x.p.person}  up on ${release}`)
  }
  if (unfinished.length) {
    say(
      `\nNOT UPDATED, because they were never finished: ${unfinished.join(', ')}. Run remove with --now for each, then add.`,
    )
    return 1
  }
  say(`\nAll ${order.length} servers are up on ${release}. Now the Macs can be updated.`)
  return 0
}

async function remove(c: Connection, person: string, atOnce: boolean): Promise<number> {
  const { deps, say, finish, connect, servers, look, health, destroy } = c
  const { ask } = deps
  if (!ask) throw new Stop('Removing needs a person at the keyboard to answer two questions. Nothing was deleted.')
  await connect()
  const { ours, waiting } = await servers()
  const found = ours.filter((p) => p.person === person)
  if (found.length > 1)
    throw new Stop(
      `There are two servers named ${person}. Delete the right one on Railway's website. Nothing was deleted.`,
    )
  const p = found[0]
  if (!p && waiting.some((w) => w.person === person))
    throw new Stop(
      `${person} is already removed. To have it back within the 48 hours: ${keepCommand(person)}\nTo delete it at once instead, take it back first, then run remove ${person} --now.`,
    )
  if (!p) throw new Stop(`There is no server for ${person}. Nothing was deleted.`)
  const s = await look(p)
  const h = await health(s?.host)
  say(
    atOnce
      ? `This deletes ${person} at Railway NOW, for good:`
      : `This switches ${person} off now, and Railway deletes it for good in 48 hours:`,
  )
  say(
    `- the project ${PREFIX}${person}${s?.address ? ` and its address https://${s.address}` : ''} (${h.up ? `up now, version ${h.release ?? 'unknown'}` : 'not running now'})`,
  )
  say(`- everything stored on it: messages, files, signed-in phones (${s?.mb ?? 0} MB)`)
  say('- its backups and its copy of the keys')
  say("It does not touch the person's Mac, or the key file you kept.")
  say(
    atOnce
      ? 'Nobody can undo this, Railway and Talos included.\n'
      : 'You can take it back for 48 hours. After that nobody can, Railway and Talos included.\n',
  )
  const last = atOnce ? 'After this it is gone' : 'After this it is off'
  for (const question of [`Type ${person} to delete it: `, `Type ${person} once more. ${last}: `])
    if ((await ask(question)).trim() !== person) throw new Stop('That was not the same. Nothing was deleted.')
  finish()
  const end = await destroy(p.id, atOnce ? 'projectDelete' : 'deleteLater')
  if (end.gone === true) {
    say(
      atOnce
        ? `\n${person} is deleted for good. The keys you kept for it open nothing at Railway any more, so you can delete them.`
        : `\n${person} is switched off now and deleted for good in 48 hours. To keep it: ${keepCommand(person)}\nHold on to its keys until the 48 hours are over.`,
    )
    say(`If its bug reports came to you, also take the ${person} entry out of BUG_INBOX_SECRETS on your own server.`)
    return 0
  }
  say(
    `\n${end.gone === false ? `NOT CERTAIN: Railway still lists ${person} as a normal server.` : `I can't tell whether ${person} is removed: Railway did not answer.`} ${end.why}\nRun list in a few minutes to see. If it is still there, run remove again.`,
  )
  return 1
}

async function keep(c: Connection, person: string): Promise<number> {
  const { say, connect, call, servers, look, waitUntilUp } = c
  await connect()
  const { ours, waiting } = await servers()
  const back = waiting.filter((p) => p.person === person)
  // With nothing marked as deleted, Railway itself is asked about the live one: it knows best whether something is waiting.
  const p = back[0] ?? ours.find((o) => o.person === person)
  if (!p)
    throw new Stop(
      `Railway has no server for ${person} that could be kept. After 48 hours, or after --now, it is gone.`,
    )
  if (back.length > 1 || (back.length && ours.some((o) => o.person === person)))
    throw new Stop(
      `There is more than one server for ${person}, so I can't tell which one you mean. Nothing was changed.`,
    )
  try {
    await call('deleteCancel', { id: p.id })
  } catch (e) {
    if (e instanceof Stop)
      throw new Stop(
        `${person} was not brought back. ${e.message}${e.unsure ? ' Run list to see, then try again.' : ''}`,
      )
    throw e
  }
  if (!(await servers()).ours.some((o) => o.id === p.id))
    throw new Stop(
      `Railway said yes, but still lists ${person} as removed. Run keep ${person} again before the 48 hours are over.`,
    )
  say(`${person} will not be deleted. Waiting for it to start again.`)
  const s = await look(p)
  const h = await waitUntilUp(s?.host)
  if (h.up) say(`${person} is up again: https://${s?.address}`)
  else
    say(
      `${person} is kept, but it is NOT UP yet (${h.why}). Run list in a few minutes. If it stays down, press Deploy for it on Railway's website.`,
    )
  return h.up ? 0 : 1
}

/** Runs one command and returns the exit code: 0 done, 1 not done or not all well, 2 asked the wrong way. */
export async function run(argv: string[], deps: Deps): Promise<number> {
  const c = connection(deps)
  const { say, short } = c
  const wrong = (why?: string) => {
    say(why ? `${why}\n\n${USAGE}` : USAGE)
    return 2
  }
  // These settings print what is sent, or trust a false server.
  const risky = ['NODE_DEBUG', 'NODE_DEBUG_NATIVE', 'BUN_CONFIG_VERBOSE_FETCH', 'NODE_TLS_REJECT_UNAUTHORIZED'].filter(
    (k) => deps.env[k],
  )
  if (risky.length)
    return wrong(
      `Not started: ${risky.join(', ')} is set, and that could show or give away the access key. Unset it first.`,
    )
  try {
    if (argv[0] === 'remove' && argv.some((a) => /^(-y|-f|--yes|--force)(=|$)/.test(a)))
      throw new Stop("remove has no --yes. It deletes a person's data, so it always asks twice. Nothing was deleted.")
    let o: {
      release?: string
      'key-file'?: string
      domain?: string
      'reports-to'?: string
      first?: string
      now?: boolean
    }
    let words: string[]
    try {
      const text = { type: 'string' } as const
      const r = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
          release: text,
          'key-file': text,
          domain: text,
          'reports-to': text,
          first: text,
          now: { type: 'boolean' },
        },
      })
      o = r.values
      words = r.positionals
    } catch {
      return wrong(
        "I don't know one of those options. (The access key is never typed here; it goes in RAILWAY_API_TOKEN.)",
      )
    }
    const [command, target, ...rest] = words
    const only = (...allowed: string[]) => !rest.length && Object.keys(o).every((k) => allowed.includes(k))
    if (command === 'list' && !target && only()) return await list(c)
    if (command === 'update' && target && only('first'))
      return SEMVER.test(target)
        ? await update(c, target, o.first)
        : wrong('Give the version as three numbers, like 0.1.51.')
    if (command === 'remove' && target && only('now'))
      return PERSON.test(target)
        ? await remove(c, target, o.now === true)
        : wrong('Give the number of one person, like p07.')
    if (command === 'keep' && target && only())
      return PERSON.test(target) ? await keep(c, target) : wrong('Give the number of one person, like p07.')
    if (command === 'add' && only('release', 'key-file', 'domain', 'reports-to')) {
      if (target && !PERSON.test(target))
        return wrong('People are numbers here, like p07. Leave it out to get the next free one.')
      if (!o.release || !SEMVER.test(o.release)) return wrong('Say which version, like --release 0.1.50.')
      if (!o['key-file'])
        return wrong('Say where the keys go: --key-file and the name of a new file in a private folder.')
      const domain = o.domain?.toLowerCase()
      if (domain && !HOST.test(domain))
        return wrong('The domain should look like talos.example.com, with no https:// in front.')
      const reportsTo = o['reports-to']?.toLowerCase()
      if (reportsTo !== undefined && !HOST.test(reportsTo))
        return wrong('--reports-to should look like talos.example.org, with no https:// in front.')
      return await add(c, target, o.release, o['key-file'], domain, reportsTo)
    }
    return wrong(command ? "I didn't understand that." : undefined)
  } catch (e) {
    say(
      e instanceof Stop
        ? `STOPPED: ${e.message}`
        : `STOPPED by a fault in this script: ${short(e instanceof Error ? e.message : e)}`,
    )
    return 1
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stop = new AbortController()
  process.on('SIGINT', () => {
    console.log('\nStopping safely. Give it a moment.')
    stop.abort()
  })
  const ask = async (question: string) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return await Promise.race([rl.question(question, { signal: stop.signal }), once(rl, 'close').then(() => '')])
    } catch {
      return ''
    } finally {
      rl.close()
    }
  }
  process.exitCode = await run(process.argv.slice(2), {
    out: (line) => console.log(line),
    ask: process.stdin.isTTY && process.stdout.isTTY ? ask : undefined,
    env: process.env,
    fetch: globalThis.fetch,
    signal: stop.signal,
  })
}
