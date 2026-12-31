// Relay side of the Claude Code session frames (docs/CLAUDE-CODE.md C2.5). The relay stores nothing durable of its own
// here: it keeps the LAST session.state, session.inventory and session.list for `ready` (so a reconnecting app sees the session at
// once), fans the bridge's state out, passes control results to the apps, and queues a signed `session.control` for the
// bridge. It never reads or changes a control: the bridge verifies the owner signature and applies the command policy.
// session.agents (docs/SUBAGENTS.md) is handled exactly like session.state: the last snapshot lives in this closure and
// nowhere else (no SQLite row, no push, no log line), so a relay restart forgets it and the bridge's next send (at least
// every AGENTS_HEARTBEAT_MS) refills it. A session.state naming another session retires it, and only the validated
// fields are forwarded, so the 64 KB cap covers the whole frame.
import {
  AGENTS_FEATURE,
  MAIN_REWIND_FEATURE,
  MAIN_TAKE_FEATURE,
  MAX_THREAD_SESSION_STATES,
  MCP_SERVERS_FEATURE,
  newUlid,
  REWIND_FEATURE,
  THREAD_PERMISSIONS_FEATURE,
  THREAD_SESSIONS_FEATURE,
  THREAD_WARM_FEATURE,
  USAGE_AS_OF_FEATURE,
} from '@talos-app/protocol'
import { registerRelayFeature } from '../core/features.ts'
import { findRuntime } from '../core/runtime.ts'
import type { BridgeFrameContext, RelayServices } from '../services.ts'

const SEEN_MAX = 500

export function register(services: RelayServices): void {
  const { bus, log } = services
  let lastState: Record<string, unknown> | undefined
  let lastInventory: Record<string, unknown> | undefined
  let lastAgents: Record<string, unknown> | undefined
  let lastList: Record<string, unknown> | undefined
  let lastTools: string | undefined
  const seenResults = new Set<string>()
  const seenControls = new Set<string>()
  const remember = (set: Set<string>, id: string) => {
    set.add(id)
    if (set.size > SEEN_MAX)
      for (const k of set) {
        set.delete(k)
        break
      }
  }

  let lastWorkers: Record<string, unknown> | undefined
  const threadStates = new Map<string, Record<string, unknown>>()
  bus.readyExtra?.(() => ({
    ...(lastState ? { session_state: lastState.state } : {}),
    ...(lastInventory ? { session_inventory: lastInventory.inventory } : {}),
    ...(lastList ? { session_list: lastList.sessions } : {}),
    ...(lastAgents ? { session_agents: lastAgents.agents } : {}),
    ...(lastWorkers ? { workers_status: lastWorkers.status } : {}),
    ...(threadStates.size
      ? { thread_session_states: [...threadStates].map(([thread_id, state]) => ({ thread_id, state })) }
      : {}),
  }))

  // A Mac that drops mid-turn must not leave `busy` behind for every app that connects while it is away (bug hunt R8): the
  // session stays named, but nothing is running, and the agents, workers, session list and thread pictures are the Mac's to
  // send again (the list's rows say "working", and `ready.session_list` carries no `at` to show its age). The inventory (the
  // command list) is kept: it claims nothing is running, and the Mac only resends it every minute.
  bus.onBridgeGone?.(() => {
    const st = lastState?.state as Record<string, unknown> | undefined
    if (lastState && st) {
      const { turn_id: _turn, ...rest } = st
      lastState = { ...lastState, state: { ...rest, busy: false } }
    }
    lastAgents = undefined
    lastWorkers = undefined
    lastList = undefined
    lastTools = undefined
    findRuntime(services)?.sessionWait.update(undefined)
    threadStates.clear()
  })

  // Option C (docs/OPTION-C.md): the thread-session picture, kept for `ready` like session.state
  bus.onBridgeFrame('workers.status', (frame, ctx) => {
    lastWorkers = ctx.raw
    // what each session waits on, for the once-per-wait push (core/session-wait.ts)
    findRuntime(services)?.sessionWait.update(frame.status)
    return bus.toApps(ctx.raw)
  })

  bus.onBridgeFrame('session.state', (frame, ctx) => {
    // Option C: a thread session's state is kept per thread and never replaces main's
    const scope = frame.state.scope
    if (scope !== undefined && scope !== 'main') {
      const was = (threadStates.get(scope.thread_id) as { busy?: boolean } | undefined)?.busy
      if (was === true && frame.state.busy !== true) bus.settleWorking?.({ thread_id: scope.thread_id })
      threadStates.set(scope.thread_id, ctx.raw.state as Record<string, unknown>)
      if (threadStates.size > MAX_THREAD_SESSION_STATES) threadStates.delete(threadStates.keys().next().value as string)
      return bus.toApps(ctx.raw)
    }
    const wasBusy = (lastState?.state as { busy?: boolean } | undefined)?.busy === true
    lastState = ctx.raw
    if (wasBusy && frame.state.busy !== true) bus.settleWorking?.('main')
    const agents = lastAgents?.agents as { session_id?: unknown } | undefined
    if (agents && agents.session_id !== frame.state.session_id) lastAgents = undefined // a new session: old rows retire
    return bus.toApps(ctx.raw)
  })
  bus.onBridgeFrame('session.inventory', (_frame, ctx) => {
    lastInventory = ctx.raw
    return bus.toApps(ctx.raw)
  })
  // Main's list still holds: the apps have it (no page lets it go stale). Another one here (or none) and the Mac is asked to send it whole.
  bus.onBridgeFrame('session.inventory_same', (frame, ctx) => {
    if (!frame.main || lastInventory?.id === frame.main) return
    ctx.reply({ v: 1, type: 'replay.request', id: newUlid(), ids: [frame.main] })
  })
  // the Mac's list of its sessions (`session.list`): kept for `ready` like the inventory, and passed to the apps.
  // It had no handler, so the bus dropped it and `ready` never carried the `session_list` the protocol promises.
  bus.onBridgeFrame('session.list', (frame, ctx) => {
    // the envelope and the (capped) list only, like session.agents
    lastList = { v: 1, type: 'session.list', id: frame.id, ts: frame.ts, sessions: ctx.raw.sessions, at: frame.at }
    return bus.toApps(lastList)
  })
  bus.onBridgeFrame('session.agents', (frame, ctx) => {
    // the envelope and the (capped) snapshot only: extra top-level fields the schema strips never ride along
    lastAgents = { v: 1, type: 'session.agents', id: frame.id, ts: frame.ts, agents: ctx.raw.agents }
    return bus.toApps(lastAgents)
  })
  // The Mac repeats an unchanged list every 20 s so a late app is filled in; the relay does that itself, so only a change goes on.
  bus.onBridgeFrame('session.mcp_servers', (frame) => {
    const key = JSON.stringify(frame.servers)
    if (key === lastTools) return
    lastTools = key
    return bus.toApps({
      v: 1,
      type: 'session.mcp_servers',
      id: frame.id,
      ts: frame.ts,
      servers: frame.servers,
      at: frame.at,
    })
  })
  registerRelayFeature(MCP_SERVERS_FEATURE)
  registerRelayFeature(AGENTS_FEATURE)
  // Option C: this relay passes thread.session.control and workers.status (and keeps per-thread states for ready)
  registerRelayFeature(THREAD_SESSIONS_FEATURE)
  registerRelayFeature(REWIND_FEATURE)
  registerRelayFeature(MAIN_REWIND_FEATURE)
  registerRelayFeature(THREAD_PERMISSIONS_FEATURE)
  // this relay's schema knows the `main_take` action of thread.session.control; an older one refuses the whole frame
  registerRelayFeature(MAIN_TAKE_FEATURE)
  // this relay's schema (and the app it serves) reads `rate_limits[].as_of`, so the bridge may send it
  registerRelayFeature(USAGE_AS_OF_FEATURE)
  // The bridge sends results durably and waits for an ack by ref.
  const passResult = async (frame: { id: string }, ctx: BridgeFrameContext) => {
    ctx.reply({ v: 1, type: 'ack', id: newUlid(), ref: frame.id })
    if (seenResults.has(frame.id)) return
    remember(seenResults, frame.id)
    await bus.toApps(ctx.raw, { durable: true })
  }
  bus.onBridgeFrame('session.control.result', passResult)

  // Phone recovery: the Mac's answer to agent.recover (the request itself is taken in core/hub-config.ts, which gates it
  // on ownerDeviceOk; the owner's signature is checked at the bridge). Sent durably and acked by ref, like the session control result.
  bus.onBridgeFrame('agent.recover.result', passResult)

  // "Add plugin to agent": the Mac's answer to plugin.add.request (the request is taken in core/hub-config.ts; the owner's signature is checked
  // at the bridge). The relay only passes both frames; plugin-add/1 is the BRIDGE's feature (handshake.ts): the app offers the form only with it.
  bus.onBridgeFrame('plugin.add.result', passResult)

  bus.onAppFrame('session.control', async (frame, ctx) => {
    const err = (code: string, message: string) =>
      ctx.reply({ v: 1, type: 'error', id: newUlid(), ref: frame.id, code, message })
    if (!ctx.deviceId || ctx.deviceId !== frame.device_id)
      return err('unauthorized', 'frame signed by a device other than this session')
    if (seenControls.has(frame.id)) return ctx.reply({ v: 1, type: 'ack', id: newUlid(), ref: frame.id })
    if (!bus.bridgeOnline()) return err('mac_offline', 'your Mac is offline')
    remember(seenControls, frame.id)
    // durable: kept until the bridge acks it consumed, i.e. until its result is recorded
    await bus.toBridge(ctx.raw, { durable: true, ttl_s: 300 })
    ctx.reply({ v: 1, type: 'ack', id: newUlid(), ref: frame.id })
  })
  // Option C: park/resume/restart/fresh for one thread's own session. Passed through like session.control.
  bus.onAppFrame('thread.session.control', async (frame, ctx) => {
    const err = (code: string, message: string) =>
      ctx.reply({ v: 1, type: 'error', id: newUlid(), ref: frame.id, code, message })
    if (!ctx.deviceId || ctx.deviceId !== frame.device_id)
      return err('unauthorized', 'frame signed by a device other than this session')
    if (seenControls.has(frame.id)) return ctx.reply({ v: 1, type: 'ack', id: newUlid(), ref: frame.id })
    if (!bus.bridgeOnline()) return err('mac_offline', 'your Mac is offline')
    remember(seenControls, frame.id)
    // durable: kept until the bridge acks it consumed, i.e. until its result is recorded
    await bus.toBridge(ctx.raw, { durable: true, ttl_s: 300 })
    ctx.reply({ v: 1, type: 'ack', id: newUlid(), ref: frame.id })
  })
  // the owner began to type into a sleeping thread: passed to a connected Mac and that is all. Nothing is stored or answered, so
  // an offline Mac or another device's signature gets silence (the message that follows says what there is to say).
  bus.onAppFrame('thread.warm', async (frame, ctx) => {
    if (ctx.deviceId && ctx.deviceId === frame.device_id) await bus.toBridge(ctx.raw, { durable: false })
  })
  registerRelayFeature(THREAD_WARM_FEATURE)
  log.info({}, 'session module registered')
}
