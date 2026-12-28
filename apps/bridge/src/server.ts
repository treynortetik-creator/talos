#!/usr/bin/env bun
// MCP stdio server entry (spec 4.1). Registered in the AGENT FOLDER's .mcp.json, never user scope. Stdout is the MCP pipe:
// everything we log goes to $TALOS_APP_HOME/bridge.log.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import {
  PERMISSION_CAPABILITY,
  PERMISSION_REQUEST_METHOD,
  PERMISSION_VERDICT_METHOD,
  projectOf,
  ThreadId,
  trustOn,
} from '@talos-app/protocol'
import { z } from 'zod'
import { recordLiveVersion } from './apps/live-version.ts'
import { agentInstructions, Bridge } from './bridge.ts'
import { reportOldBun } from './bun-floor.ts'
import { FIRST_REQUEST_META, MAIN_SESSION_META, progressNotify, runCall } from './call-note.ts'
import { resolveClaude } from './claude-path.ts'
import { loadEnv, paths } from './config.ts'
import { readJsonFile } from './fsutil.ts'
import { recordHealthyStart } from './good-starts.ts'
import { agentDirFromEnv, saveLastGood } from './last-good.ts'
import {
  installLifecycle,
  installRejectionLogger,
  isOurBridge,
  type PidRecord,
  removePidFileIfOurs,
  takeOver,
  writePidFile,
} from './lifecycle.ts'
import { createLogger } from './log.ts'
import { movedAwayHere } from './moved-away.ts'
import { onOwnServer } from './own-server-files.ts'
import { ancestorCommandLines, ancestorPids, otherChannelsFromLines } from './permission/doctor.ts'
import { createExplainerFromEnv } from './permission/explainer.ts'
import { startDeclaration } from './permission/start-declaration.ts'
import { trackWrites } from './stopping.ts'
import { lockHolder } from './supervisor/lock.ts'
import { createThreadNamer } from './thread-namer.ts'
import { listedTools } from './tools/common.ts'
import { toolTableProblems } from './tools/index.ts'
import { LiveTransport } from './transport.ts'
import { removeUndoCopies } from './undo-copies.ts'
import { createSpendMeterFromEnv } from './usage/spend-wiring.ts'
import { BRIDGE_COMMIT, BRIDGE_VERSION, CHANNEL_CAPABILITY, MCP_SERVER_NAME, REPO_DIR } from './version.ts'

async function main() {
  const loaded = loadEnv()
  const p = paths(loaded.home)
  const log = createLogger(loaded.home, loaded.logLevel)
  // #733: with Main on the SDK, a talos-app server is live only when it is Main's own (or the supervisor's host). Main's own
  // server is started by Main's claude, which the supervisor started: the supervisor is its grandparent. A claude that Main's
  // tools start loads the same .mcp.json and inherits the same environment, but sits deeper, so it must not take the live
  // bridge over (it would die with that claude). The supervisor names itself in TALOS_APP_BRIDGE_OWNER, so this holds even
  // while supervisor.lock is not yet written (a kickstart); with no marker, a running lock holder stands in. A CLI/tmux Main
  // or a plain install has no TALOS_APP_MAIN_RUNTIME=sdk, so `mainSdk` is false and none of this applies.
  const owner = loaded.bridgeOwner ?? lockHolder(p.home)?.pid
  const supervisorHosts =
    loaded.live &&
    loaded.mainSdk &&
    !process.argv.includes('--supervisor-host') &&
    owner !== undefined &&
    ancestorPids()[1] !== owner
  const env = supervisorHosts ? { ...loaded, live: false, mainSdk: false } : loaded
  installRejectionLogger(log)
  const tableProblems = toolTableProblems()
  if (tableProblems.length > 0) {
    for (const why of tableProblems) log.error('agent tool table does not match its tools', { reason: why })
    process.stderr.write(`talos-app bridge: ${tableProblems.join('; ')}\n`)
    process.exit(1)
  }
  // Option C worker mode is fail-closed (docs/OPTION-C.md): a thread session never takes over bridge.pid, never opens
  // the relay socket, and refuses to start at all when it is also told to be the live bridge.
  if (env.workerThread !== undefined) {
    const why = !ThreadId.safeParse(env.workerThread).success
      ? 'TALOS_APP_WORKER_THREAD is not a thread id'
      : env.live
        ? 'TALOS_APP_WORKER_THREAD and TALOS_APP_BRIDGE=1 are both set; a thread session is never the live bridge'
        : undefined
    if (why) {
      log.error('worker mode refused', { reason: why })
      process.stderr.write(`talos-app bridge: ${why}\n`)
      process.exit(2)
    }
  }
  if (supervisorHosts)
    log.info('not taking the live bridge: the supervisor hosts the live bridge, so this server starts headless')
  const worker = env.workerThread !== undefined
  const independentOfMain =
    !!env.mainSdk && process.argv.includes('--supervisor-host') && lockHolder(p.home)?.pid === process.ppid
  let instance: string | undefined
  if (env.live) {
    if (independentOfMain) {
      const holder = readJsonFile<PidRecord>(p.pid)
      if (holder && isOurBridge(holder)) throw new Error('Another session holds the live bridge.')
    } else await takeOver(p, log)
    instance = writePidFile(p).instance
  }

  let bridge: Bridge
  try {
    bridge = await Bridge.create({
      env,
      logger: log,
      independentOfMain,
      // a thread session holds no key: its files and pages go through the live bridge on its hub connection (R0754 step 1b)
      keyless: worker,
      // test builds only: a spawned bridge in a test polls fast instead of every 10 s
      ...(env.nodeEnv === 'test' && Number(process.env.TALOS_APP_POLL_MS) >= 50
        ? { pollMs: Number(process.env.TALOS_APP_POLL_MS) }
        : {}),
      ...(instance ? { instance } : {}),
      onMovedAway: movedAwayHere(env, log),
      // the version `talos-app rollback` can return to: recorded when the relay answers, not merely when the process starts
      onHealthyStart: () => {
        const r = recordHealthyStart({ file: p.goodStarts, repoDir: REPO_DIR, started: BRIDGE_COMMIT })
        if (!r.ok) log.info('this start was not recorded for rollback', { why: r.why })
        void removeUndoCopies(p.home, log) // in the background; it never throws
        // the agent's Claude Code setup as it is on a start that went well, for `talos-app restore-last-good`. The agent folder
        // comes from TALOS_AGENT_DIR (install-mcp writes it into the .mcp.json entry); the working folder here is the bridge's
        // own. Deferred so it can never hold up the start; a failure only logs.
        const agentDir = agentDirFromEnv(process.env)
        if (!agentDir)
          log.warn(
            'last-good: not saved, TALOS_AGENT_DIR is not set (run talos-app install-mcp --agent-dir <dir> again)',
          )
        else if (!existsSync(agentDir))
          log.warn(
            `last-good: not saved, TALOS_AGENT_DIR does not exist: ${agentDir} (run talos-app install-mcp --agent-dir <dir> again)`,
          )
        else setImmediate(() => saveLastGood({ agentDir, dir: join(p.home, 'last-good'), log }))
      },
    })
  } catch (e) {
    process.stderr.write(`talos-app bridge: ${(e as Error).message}\n`)
    if (instance) removePidFileIfOurs(p, instance)
    process.exit(1)
  }
  // after create, so the error line is filed as a problem report the phone shows
  reportOldBun(Bun.version, log, (s) => process.stderr.write(s))

  // Declared only when the owner turned the relay on: Claude Code sends permission_request to a server that declared it.
  // A worker is not a channel (no --channels, nothing to push) and relays no permission prompts.
  const experimental: Record<string, object> = worker || env.mainSdk ? {} : { [CHANNEL_CAPABILITY]: {} }
  const declaration = startDeclaration({ worker, mainSdk: !!env.mainSdk, relayOn: bridge.permissionRelayEnabled })
  if (declaration.declare) experimental[PERMISSION_CAPABILITY] = {}
  // remembered, so a switch turned on later is reported as "after restart" instead of silently doing nothing
  if (!worker) bridge.declarePermissionRelay(declaration.record)
  // the Claude Code this bridge is the channel of: only its hook can have a relay twin (permission/relay.ts)
  if (env.live && !independentOfMain) {
    const pids = ancestorPids()
    bridge.ctx.permission.setSessionPids(pids)
    log.info('permission session pids', { pids })
  }
  // The plain explanation of each permission card runs on the owner's own `claude`; with none on PATH, or TALOS_EXPLAINER=off,
  // there is no explainer and the cards are as they always were. Worker bridges raise no cards.
  if (!worker) {
    const explainer = createExplainerFromEnv({
      ...process.env,
      ...(env.explainer !== undefined ? { TALOS_EXPLAINER: env.explainer } : {}),
    })
    bridge.ctx.permission.setExplainer(explainer)
    log.info('permission explainer', { on: explainer !== undefined })
    const claude = resolveClaude(process.env.PATH, undefined, process.env.HOME)
    if (claude) bridge.ctx.threadNamer = createThreadNamer({ claude })
    // the company spend figure, asked of the owner's own claude (usage/); only a live bridge has a usage pool to hold it
    // (only while the relay is connected: with no app able to see the figure there is nothing to ask for)
    const relayLink = bridge.ctx.transport
    bridge.ctx.usage?.attachSpend(
      createSpendMeterFromEnv(
        process.env,
        log,
        () => relayLink instanceof LiveTransport && relayLink.connected,
        env.userHome,
      ),
    )
  }
  const mcp = new Server(
    { name: MCP_SERVER_NAME, version: BRIDGE_VERSION },
    {
      capabilities: { tools: {}, experimental },
      instructions: agentInstructions({
        worker: Boolean(worker),
        memory: bridge.ctx.config.config.threads.find((t) => t.id === env.workerThread)?.session_opts?.memory !== false,
        project: projectOf(bridge.ctx.config.thread(env.workerThread ?? '')) !== undefined,
        apps: Boolean(env.apps),
        nyxUrl: bridge.ctx.config.config.memory.nyx_url,
        trust: trustOn(bridge.ctx.config.config),
        thisMacOnly: onOwnServer(env),
        env: process.env,
      }),
    },
  )
  if (declaration.declare) {
    mcp.setNotificationHandler(
      z.object({ method: z.literal(PERMISSION_REQUEST_METHOD), params: z.unknown() }),
      async (n) => {
        await bridge.ctx.permission.onRequest(n.params)
      },
    )
    bridge.setClientVersion(() => mcp.getClientVersion()?.version)
    // another loaded channel (another channel plugin, say) can answer the same prompt: a one-line note on each card, no block
    // TALOS_APP_OTHER_CHANNELS (comma list, may be empty) overrides the detection, for tests and odd launchers
    const forced = process.env.TALOS_APP_OTHER_CHANNELS
    const others =
      forced !== undefined
        ? forced
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean)
        : otherChannelsFromLines(ancestorCommandLines())
    bridge.ctx.permission.setOtherChannels(others)
    if (others.length > 0) log.warn('other channels can also approve permission prompts', { channels: others })
    bridge.setPermissionSender(async (v) => {
      await mcp.notification({ method: PERMISSION_VERDICT_METHOD, params: v } as never)
    })
  }
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: listedTools(bridge.tools, worker ? 'worker' : 'main'),
  }))
  mcp.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const args = (req.params.arguments ?? {}) as Record<string, unknown>
    // read_inbound claims what it returns: a stop that begins before the response is written waits for it (bridge.stop)
    if (req.params.name === 'read_inbound') {
      bridge.resultPending(extra.requestId)
      extra.signal.addEventListener('abort', () => bridge.resultCancelled(extra.requestId), { once: true })
    }
    // the call's progress channel, cancel signal and wait budget (call-note.ts): a send waiting for Main stops when the call does
    return runCall(
      {
        notify: progressNotify(req.params._meta?.progressToken, (n) => extra.sendNotification(n as never)),
        signal: extra.signal,
        mainSession: req.params._meta?.[MAIN_SESSION_META],
        firstRequest: req.params._meta?.[FIRST_REQUEST_META],
        whenWritten: (run) => bridge.whenResultWritten(extra.requestId, run),
      },
      () => bridge.callTool(req.params.name, args),
    )
  })
  bridge.setEmit(async (n) => {
    await mcp.notification({
      method: 'notifications/claude/channel',
      params: { content: n.content, meta: n.meta },
    } as never)
  })

  installLifecycle({
    log,
    shutdown: async () => {
      bridge.ctx.usage?.close()
      await bridge.stop()
      if (instance) removePidFileIfOurs(p, instance)
      await mcp.close().catch(() => {})
    },
  })

  // F5: the relay replays every unconsumed frame right after `ready`, and each one is acked `consumed` once its channel
  // notification is written. Claude Code may still be showing the dev-channel dialog, so connect to the relay only after
  // it has sent notifications/initialized. Until then nothing is pushed and nothing is acked, so the relay keeps the backlog.
  mcp.oninitialized = () => {
    // MCP apps: the live Claude Code version, so a scan on another version stops (MCP-APPS-SPEC M5.1 step 1)
    if (env.live && env.apps && !independentOfMain) recordLiveVersion(p.home, mcp.getClientVersion()?.version, log)
    if (env.live) bridge.start()
    if (worker) void bridge.startWorker()
    log.info('mcp initialized', { mode: bridge.live ? 'live' : worker ? 'worker' : 'headless' })
  }
  const transport = new StdioServerTransport()
  trackWrites(transport, (id) => bridge.resultWritten(id)) // a read_inbound response written: stop need not wait for it
  await mcp.connect(transport)
  log.info('bridge up', { mode: bridge.live ? 'live' : worker ? 'worker' : 'headless', version: BRIDGE_VERSION })
}

main().catch((e) => {
  process.stderr.write(`talos-app bridge: ${(e as Error).message}\n`)
  process.exit(1)
})
