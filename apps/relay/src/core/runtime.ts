// Wires the core pieces into a RelayServices. `createRelayServices` is what index.ts and the tests call; modules reach the
// core's internals (store, hub, media) through `runtimeOf(services)`.
import { statSync } from 'node:fs'
import { join } from 'node:path'
import type { WorkersStatusT } from '@talos-app/protocol'
import type Database from 'better-sqlite3'
import type { RelayEnv } from '../env.ts'
import { wrongSavedKey } from '../own-setup.ts'
import type { Clock, CryptoService, Logger, PushTransport, RelayServices } from '../services.ts'
import { freeSpareSnapshots, type SnapshotLog, snapshotBytes } from '../snapshot.ts'
import { RELEASE, VERSION } from '../version.ts'
import { createNtfySink } from './alerts-ntfy.ts'
import { AttestRouter } from './attest.ts'
import { backfillOwnReports, bugReportBytes, sweepBugReports } from './bug-reports.ts'
import { CardReminder } from './card-reminder.ts'
import { createCryptoService } from './crypto.ts'
import { openDatabase, rollbackFailedStart } from './db.ts'
import { FollowEngine } from './follow.ts'
import { HealthWatch } from './health.ts'
import { Hub } from './hub.ts'
import { closeBridgeNotOnKey } from './hub-bridge-conn.ts'
import { createLogger, logHashKeyFor } from './log.ts'
import { FileMediaStore } from './media.ts'
import { registerNyxSignIn } from './nyx-signin.ts'
import { pagesBytes, sweepPages } from './pages-store.ts'
import { CorePush, createWebPushTransport, NoopTransport } from './push.ts'
import { type ApnsSender, apnsCollapseKey, apnsConfigFromEnv, createApnsSender } from './push-apns.ts'
import { QuietSummary } from './quiet-summary.ts'
import { ensureRelayId } from './relay-descriptor.ts'
import { SessionWait } from './session-wait.ts'
import { type RelayStep, Store } from './store.ts'
import { type DiskSpace, readDiskSpace, storageProblem } from './volume.ts'

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const h = setTimeout(fn, ms)
    h.unref?.()
    return h
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
}

export type CoreRuntime = {
  store: Store
  hub: Hub
  media: FileMediaStore
  push: CorePush
  health: HealthWatch
  /** BYOR phase 4: hands a phone's nonce to the live Mac (core/attest.ts). */
  attest: AttestRouter
  /** Tells the owner once when a thread's session has waited on him too long (core/session-wait.ts). */
  sessionWait: SessionWait
  /** The Lock Screen box: the Mac's picture in, Live Activity pushes out (core/follow.ts). */
  follow: FollowEngine
  transport: PushTransport
  webDir: string | null
  dataDir: string
  start(): void
  stop(): void
  /** A module's own timer or listener: `stop()` calls it, so nothing fires on a closed database afterwards. */
  onStop(fn: () => void): void
}

const runtimes = new WeakMap<RelayServices, CoreRuntime>()

/** The runtime for services built by `createRelayServices`, or undefined for the fakes unit tests use. */
export function findRuntime(services: RelayServices): CoreRuntime | undefined {
  return runtimes.get(services)
}

export function runtimeOf(services: RelayServices): CoreRuntime {
  const r = runtimes.get(services)
  if (!r) throw new Error('core runtime missing: build services with createRelayServices()')
  return r
}

export type CreateOptions = {
  env: RelayEnv
  clock?: Clock
  log?: Logger
  /** Replace the push transport (tests pass a recording one). Default: Web Push when VAPID keys are set, else a no-op. */
  transport?: PushTransport
  /** Built web app to serve (index.html, assets, sw.js). Without it only the API is served. */
  webDir?: string
  db?: Database.Database
  /** The fetch the optional ntfy topic uses (tests point it at a local sink; the env only allows https URLs). */
  ntfyFetch?: typeof fetch
  /** Tests: where the APNs sender connects (a local HTTP/2 fake). Default: Apple's hosts, chosen per device. */
  apnsAuthority?: (env: 'sandbox' | 'production') => string
  /** Tests: replace the APNs sender outright (null = off even if the env is set). */
  apns?: ApnsSender | null
  /** Tests: what the data volume has free (null = unknown). Default: the file system's answer. */
  disk?: () => DiskSpace | null
}

const toMb = (bytes: number) => Math.round(bytes / 1048576)
const SWEEP_MS = 3_600_000
/** How often the own-device bug reports the Mac has not filed are looked at again. */
const RECONCILE_MS = 300_000

export function createRelayServices(opts: CreateOptions): RelayServices {
  const { env } = opts
  const clock = opts.clock ?? systemClock
  const log = opts.log ?? createLogger(env.LOG_LEVEL, { hashKey: logHashKeyFor(env.DATA_KEY, env.RELAY_LOG_HASH_KEY) })
  const snapshotLog: SnapshotLog = (level, msg, fields) => log[level](fields ?? {}, msg)
  const db = opts.db ?? openDatabase(env.DATA_DIR, { snapshot: { log: snapshotLog } })
  const crypto = createCryptoService(env.DATA_KEY)
  const store = new Store(db, crypto, clock, log)
  store.deleted.atStart(log)
  try {
    checkDataKey(store, crypto, !!env.OWN_FILE)
  } catch (e) {
    if (!opts.db) rollbackFailedStart(db, 'data key check failed') // closes it, and restores the pre-migration snapshot if this boot took one
    throw e
  }
  const disk = opts.disk ?? (() => readDiskSpace(env.DATA_DIR))
  const media = new FileMediaStore(env.DATA_DIR, store, crypto, clock, log, disk)
  const transport: PushTransport =
    opts.transport ??
    (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT
      ? createWebPushTransport({
          publicKey: env.VAPID_PUBLIC_KEY,
          privateKey: env.VAPID_PRIVATE_KEY,
          subject: env.VAPID_SUBJECT,
        })
      : new NoopTransport({ keep: false }))
  const apnsConfig = opts.apns === undefined ? apnsConfigFromEnv(env, log.child({ mod: 'apns' })) : null
  const apns: ApnsSender | null =
    opts.apns !== undefined
      ? opts.apns
      : apnsConfig
        ? createApnsSender({
            config: apnsConfig,
            collapseKey: apnsCollapseKey(env.DATA_KEY, ensureRelayId(db)),
            clock,
            log: log.child({ mod: 'apns' }),
            ...(opts.apnsAuthority ? { authority: opts.apnsAuthority } : {}),
          })
        : null
  let hub!: Hub
  const push = new CorePush({
    apns,
    store,
    clock,
    log: log.child({ mod: 'push' }),
    transport,
    config: () => hub.agentConfig(),
    workers: (): WorkersStatusT | undefined => sessionWait.latest(),
    ntfy: env.ALERT_NTFY_URL
      ? createNtfySink({
          url: env.ALERT_NTFY_URL,
          token: env.ALERT_NTFY_TOKEN,
          log: log.child({ mod: 'ntfy' }),
          ...(opts.ntfyFetch ? { fetch: opts.ntfyFetch } : {}),
        })
      : null,
  })
  const hubDeps = { store, clock, log: log.child({ mod: 'hub' }), env, push, media }
  hub = new Hub(hubDeps)

  // the one sum of the relay's own files, for VOLUME_SOFT_CAP_MB: the sweep's warning and health's storage_full read the same number
  const volumeBytes = () =>
    store.totalMediaBytes() +
    fileSize(join(env.DATA_DIR, 'relay.sqlite')) +
    bugReportBytes({ db }) +
    pagesBytes({ db }) +
    snapshotBytes(env.DATA_DIR) +
    media.orphanBytes()

  const health = new HealthWatch({
    store,
    clock,
    log: log.child({ mod: 'health' }),
    env,
    bus: hub,
    appWidth: () => hub.appWidth(),
    push,
    config: () => hub.agentConfig(),
    storageLow: () => storageProblem(env, disk(), volumeBytes) !== null,
  })

  // Never-miss timers (owner calls O2, O7). They use the injected clock and are stopped by `stop()` below, so nothing
  // fires on a closed database. Neither touches the hub: they read the store and push through `CorePush`.
  const cardReminder = new CardReminder({
    store,
    clock,
    log: log.child({ mod: 'card-reminder' }),
    push,
    config: () => hub.agentConfig(),
  })
  const sessionWait = new SessionWait({
    store,
    clock,
    log: log.child({ mod: 'session-wait' }),
    push,
    config: () => hub.agentConfig(),
  })
  const quietSummary = new QuietSummary({
    store,
    clock,
    log: log.child({ mod: 'quiet-summary' }),
    push,
    config: () => hub.agentConfig(),
  })

  const follow = new FollowEngine({
    db,
    crypto,
    clock,
    log: log.child({ mod: 'follow' }),
    store,
    apns,
    config: () => hub.agentConfig(),
    atScreen: () => hub.anyVisible(),
    macOnline: () => hub.bridgeOnline(),
  })
  hub.onBridgeFrame('follow.state', (frame) => follow.onState(frame.rows))
  hub.onBridgeFrame('config.sync', () => follow.kick()) // names on or off, a switch, quiet hours: the box shows the new setting now
  hub.onBridgeGone(() => follow.macGone())
  const attest = new AttestRouter(clock, hub)
  const stoppers: Array<() => void> = []
  let sweepTimer: unknown = null
  let stopped = false
  const armSweep = () => {
    if (stopped) return
    sweepTimer = clock.setTimeout(() => {
      runSweep()
      armSweep()
    }, SWEEP_MS)
  }
  // Own-device bug reports the Mac has not filed and that have no live queue entry are queued again (bug-reports.ts), so a
  // queue failure, or an entry that expired while the Mac was away, heals without a restart.
  let reconcileTimer: unknown = null
  const runReconcile = () =>
    void backfillOwnReports(services).catch((e) =>
      log.warn({ err: e instanceof Error ? e.name : 'error' }, 'bug report backfill failed'),
    )
  const armReconcile = () => {
    if (stopped) return
    reconcileTimer = clock.setTimeout(() => {
      runReconcile()
      armReconcile()
    }, RECONCILE_MS)
  }
  let lastCapWarn = 0
  // Each step on its own: one that fails (the database on a full volume) must not skip the others, nor the storage warning (#2327).
  const step = <T>(name: RelayStep, fn: () => T) => {
    try {
      return store.steps.time(name, fn)
    } catch (e) {
      log.error({ err: e instanceof Error ? e.name : 'error' }, `${name} failed`)
    }
  }
  const runSweep = () => {
    step('clearing old messages', () => hub.sweep())
    step('clearing old reports', () => {
      const removed = sweepBugReports({ db, crypto, clock, dataDir: env.DATA_DIR })
      if (removed > 0) log.info({ reports: removed }, 'bug report retention sweep')
    })
    // org pages: shares past their end, and files no row names
    step('clearing old pages', () => {
      const swept = sweepPages({ db, clock, dataDir: env.DATA_DIR })
      if (swept.sharesEnded + swept.orphans > 0) log.info(swept, 'org page sweep')
    })
    step('clearing old files', () => media.sweepParked())
    if (step('checking free space', warnStorage) === 'free_low') {
      step('clearing old backups', () => freeSpareSnapshots(db, env.DATA_DIR, RELEASE ?? VERSION, snapshotLog))
      step('checking free space', () => warnStorage(true))
    }
  }
  const warnStorage = (afterCleanup = false) => {
    const space = disk()
    const why = storageProblem(env, space, volumeBytes)
    if (!why || clock.now() - lastCapWarn <= 86_400_000) return
    // Give old backups a chance to free enough space before warning the owner.
    if (why === 'free_low' && !afterCleanup) return why
    lastCapWarn = clock.now()
    if (why === 'cap') log.warn({ mb: toMb(volumeBytes()), cap_mb: env.VOLUME_SOFT_CAP_MB }, 'volume soft cap exceeded')
    else log.warn({ free_mb: toMb(space?.free ?? 0), total_mb: toMb(space?.total ?? 0) }, 'volume nearly full')
    // The owner hears about it too: a log line nobody reads would let the volume fill and the relay stop writing.
    void push.notify({ template: 'storage_full' }).catch(() => {})
  }

  const services: RelayServices = {
    db,
    bus: hub,
    push,
    media,
    crypto,
    agentConfig: () => hub.agentConfig(),
    clock,
    log,
    env,
    onBridgeKeyRotated: (newKeyId, opts) => closeBridgeNotOnKey(hubDeps, newKeyId, opts?.moved),
    newMacChanged: () => hub.broadcastPresence(),
  }
  registerNyxSignIn(services) // the Mac's pending Nyx sign-ins (the browser's return is GET /oauth/nyx, routes.ts)
  runtimes.set(services, {
    attest,
    sessionWait,
    follow,
    store,
    hub,
    media,
    push,
    health,
    transport,
    webDir: opts.webDir ?? null,
    dataDir: env.DATA_DIR,
    start() {
      stopped = false
      hub.start()
      health.start()
      cardReminder.start()
      sessionWait.start()
      follow.start()
      quietSummary.start()
      // reports stored before they were queued to the Mac (or whose queueing failed) go now, the hub being up, and every few minutes
      runReconcile()
      armReconcile()
      runSweep()
      armSweep()
    },
    onStop(fn) {
      stoppers.push(fn)
    },
    stop() {
      stopped = true
      media.clearVideo()
      if (sweepTimer) clock.clearTimeout(sweepTimer)
      if (reconcileTimer) clock.clearTimeout(reconcileTimer)
      for (const fn of stoppers.splice(0)) fn()
      attest.stop()
      cardReminder.stop()
      sessionWait.stop()
      follow.stop()
      quietSummary.stop()
      health.stop()
      hub.helperRestart.stop()
      hub.stop()
      apns?.close()
    },
  })
  return services
}

/**
 * A wrong but well-formed DATA_KEY (a typo, a regenerated key, the wrong password-manager entry) would boot "healthy" and
 * then fail on every read. The first boot stores a known string encrypted under the key; later boots must decrypt it.
 */
const KEY_CHECK = 'talos-data-key-check'
function checkDataKey(store: Store, crypto: CryptoService, saved: boolean): void {
  const aad = 'core_state:data_key_check'
  const stored = store.getState('data_key_check')
  if (stored === null) {
    store.setState(
      'data_key_check',
      Buffer.from(crypto.encrypt(new TextEncoder().encode(KEY_CHECK), aad)).toString('base64'),
    )
    return
  }
  let ok = false
  try {
    ok = new TextDecoder().decode(crypto.decrypt(Buffer.from(stored, 'base64'), aad)) === KEY_CHECK
  } catch {
    ok = false
  }
  if (!ok && saved) throw wrongSavedKey()
  if (!ok) throw new Error('DATA_KEY does not match the key this volume was created with')
}

function fileSize(p: string): number {
  try {
    return statSync(p).size
  } catch {
    return 0
  }
}
