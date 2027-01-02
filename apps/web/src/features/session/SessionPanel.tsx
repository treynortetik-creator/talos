// biome-ignore-all lint/a11y/useSemanticElements: segmented radio rows and groups built from 44px buttons
// The session panel (docs/CLAUDE-CODE.md C4.5): what Claude Code is doing and the controls the mod allows. It lives in
// the sheet (header mascot) and inline in Settings -> Session. Read-only whenever the mod is not live, with one line
// saying how to get it. Failures show the result's own text; "pending" is not an error.
import {
  backgroundStopCount,
  isLiveAgentStatus,
  isSdkMainState,
  leadThreadFor,
  type SessionInventoryT,
  type SessionStateT,
} from '@talos-app/protocol'
import { useEffect, useId, useState } from 'react'
import { useLocation } from 'react-router'
import { useStore } from 'zustand'
import { useTalos } from '../../lib/client.ts'
import { hostSteps, placeWords, useHost } from '../../lib/hostWords.ts'
import { cn } from '../../ui/cn.ts'
import { Badge, Button, Tabs, TabsContent, TabsList, TabsTrigger } from '../../ui/index.ts'
import { Link } from '../../ui/link.tsx'
import { StatusDot } from '../../ui/StatusDot.tsx'
import { AgentStatusMark, AgentsList, OfflineBadge, useAgentsView } from '../agents/AgentsList.tsx'
import { activeAgentCount, EMPTY_TEXT, STATUS_WORD } from '../agents/logic.ts'
import { useNow } from '../cards/util.ts'
import { AddToolButton } from '../mcp-add/AddToolButton.tsx'
import { useWriteBlock } from '../settings/offline.ts'
import { AGENT_TOOLS_ANCHOR } from '../settings/settingsIndex.ts'
import { PendingWakes } from '../thread-sessions/PendingWakes.tsx'
import { useWorkersStatus, WORKER_STATE_TEXT } from '../thread-sessions/store.ts'
import { useReadyAgents, useThreadAgent } from '../thread-sessions/threadAgent.ts'
import { connectionRefusalOf } from '../threads/manage/useThreadPatch.ts'
import { useAgentName } from '../threads/useThreads.ts'
import { AddPlugin } from './AddPlugin.tsx'
import {
  CTX_LAST_KNOWN_TEXT,
  commandRun,
  groupCommands,
  isSdkMain,
  NO_CONTROLS_TEXT,
  RESTART_THREAD_AGENT,
  resetsAt,
  resetWords,
  usedPct,
  WARN_USED_PCT,
} from './logic.ts'
import { McpTab } from './McpTab.tsx'
import { ModelRow } from './ModelRow.tsx'
import { useCompact, usePanelSession } from './panelSession.ts'
import { PLUGIN_WEB_WORDS } from './pluginWords.ts'
import { spendAsOf, spendOf, spendWords } from './spend.ts'
import { type Outcome, sessionKey, useSession, useSessionController, useStopInFlight, visibleAgents } from './store.ts'
import { useThreadContext } from './threadContext.ts'
import { usageAge } from './usageAge.ts'

// ---- meters -------------------------------------------------------------------------------------------------------

/** One sentence and its bar. */
function Meter({
  label,
  line,
  value,
  text,
  tone = 'accent',
  stale,
  aged,
  testId,
}: {
  /** What a screen reader calls the bar. */
  label: string
  line: string
  /** 0-100 fill; undefined = no reading yet. */
  value: number | undefined
  /** What a screen reader hears as the bar's value. */
  text: string
  tone?: 'accent' | 'warn'
  /** A last known reading from a session that is not running: dimmed. */
  stale?: boolean
  /** A reading taken a while ago: the sentence in the quieter text colour and the bar faded, the words still readable. */
  aged?: boolean
  testId: string
}) {
  return (
    <div
      data-testid={testId}
      {...(stale || aged ? { 'data-stale': 'true' } : {})}
      className={cn('flex flex-col gap-1.5', stale && 'opacity-60')}
    >
      <span className={cn('text-sm', value === undefined || aged ? 'text-text-2' : 'text-text')}>{line}</span>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(value !== undefined ? { 'aria-valuenow': value, 'aria-valuetext': text } : { 'aria-valuetext': text })}
        className="h-2 overflow-hidden rounded-pill border border-line bg-surface-2"
      >
        {value !== undefined && (
          <div
            className={cn('h-full rounded-pill', tone === 'warn' ? 'bg-warn' : 'bg-accent', aged && 'opacity-50')}
            style={{ width: `${value}%` }}
          />
        )}
      </div>
    </div>
  )
}

/** A section title in the panel: small capitals, like the mark above a list. */
function SectionTitle({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <h3 id={id} className="m-0 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2">
      {children}
    </h3>
  )
}

/** Fuller than this, the button also says what it does. */
const ROOM_NOTE_PCT = 60

function Context({ threadId, onDone }: { threadId: string; onDone?: (() => void) | undefined }) {
  const ctl = useSessionController()
  // a control can't be sent while this device is not connected or the Mac is offline: greyed (settings/offline.ts)
  const blocked = useWriteBlock() !== null
  const busyCtl = useStore(ctl.store, (s) => Object.keys(s.pending).length > 0) || blocked
  // The thread's own session's context when it has one, never main's (docs/OPTION-C.md 9.3)
  const { kind, ctx } = useThreadContext(threadId)
  const compact = useCompact(threadId)
  const why = useId()
  const text = kind === 'off' ? 'not running' : ctx === undefined ? 'no reading yet' : `${ctx.used}% full`
  const line = ctx === undefined || kind === 'off' ? `This chat: ${text}` : `This chat is ${text}`
  return (
    <section aria-label="This chat" className="flex flex-col gap-3" data-testid="session-context">
      <Meter
        testId="meter-context"
        label="This chat"
        line={kind === 'last' ? `${line} (${CTX_LAST_KNOWN_TEXT})` : line}
        value={ctx?.used}
        text={text}
        tone={ctx !== undefined && ctx.used >= WARN_USED_PCT ? 'warn' : 'accent'}
        {...(kind === 'last' ? { stale: true } : {})}
      />
      {kind !== 'off' && ctx !== undefined && (
        <button
          type="button"
          className="-my-2 min-h-11 self-start bg-transparent p-0 text-xs text-text-2 underline underline-offset-2 hover:text-text disabled:opacity-50"
          disabled={busyCtl}
          onClick={async () => {
            // the answer comes into the thread; the panel stays open only when it could not be asked
            const o = await ctl.runPalette(threadId, { source: 'builtin', name: 'context', args: '' })
            if (o.kind !== 'error') {
              ctl.dismiss()
              onDone?.()
            }
          }}
        >
          See what's in it
        </button>
      )}
      {compact && (
        <div className="flex flex-col gap-1">
          <Button
            variant="outline"
            className="self-start"
            disabled={compact.disabled}
            aria-describedby={compact.note || compact.reason || compact.after ? why : undefined}
            onClick={compact.run}
          >
            Compact
          </Button>
          {ctx !== undefined && ctx.used > ROOM_NOTE_PCT && (
            <p className="m-0 text-xs text-text-2">Your agent keeps a summary and gets room again.</p>
          )}
          {(compact.note || compact.reason || compact.after) && (
            <div id={why} className="flex flex-col gap-1 text-xs text-text-2">
              {compact.after && <p className="m-0">Starts after this answer.</p>}
              {compact.note && <p className="m-0">{compact.note}</p>}
              {compact.reason && <p className="m-0">{compact.reason}</p>}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

function Usage({ state, now }: { state: SessionStateT | undefined; now: number }) {
  const week = usedPct(state, 'seven_day')
  const high = (n: number | undefined) => n !== undefined && n >= WARN_USED_PCT
  // `as_of` is the Mac's time: measured on the relay's clock (as card expiry is), not this device's, which may be minutes off
  const offset = useTalos((s) => s.clockOffset ?? 0)
  const age = usageAge(state, 'seven_day', now + offset)
  // a company spend limit, when there is a reading, is shown instead of the weekly meter (spend.ts)
  const spend = spendOf(state)
  const asOf = spend ? spendAsOf(state, now + offset) : undefined
  const weekText = week === undefined ? 'no reading yet' : [`${week}% used`, age.words].filter(Boolean).join(', ')
  const weekReset = week === undefined ? '' : resetWords(resetsAt(state, 'seven_day'), now)
  const spendText = spend ? [spendWords(spend), asOf].filter(Boolean).join(', ') : ''
  const spendReset = spend?.resetsAt ? resetWords(spend.resetsAt, now) : ''
  return (
    <section aria-label="Limits" className="flex flex-col gap-3" data-testid="session-usage">
      {spend ? (
        <Meter
          testId="meter-spend"
          label="Company limit"
          line={`${spendText.startsWith('Company limit') ? '' : 'Company limit: '}${[spendText, spendReset].filter(Boolean).join(', ')}`}
          value={spend.pct}
          text={spendText}
          tone={spend.over || high(spend.pct) ? 'warn' : 'accent'}
        />
      ) : (
        <Meter
          testId="meter-week"
          label="This week's limit"
          line={`This week's limit: ${[weekText, weekReset].filter(Boolean).join(', ')}`}
          value={week}
          text={weekText}
          tone={high(week) ? 'warn' : 'accent'}
          {...(week !== undefined && age.dim ? { aged: true } : {})}
        />
      )}
    </section>
  )
}

// ---- busy word ----------------------------------------------------------------------------------------------------

function BusyWord({ state }: { state: { busy?: boolean | undefined; compacting?: boolean } }) {
  const word = state.compacting ? 'Compacting' : state.busy ? 'Working' : 'Idle'
  return (
    <span
      data-testid="session-busy"
      className={cn(
        'inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-[var(--tracking-caps)]',
        state.busy || state.compacting ? 'text-accent-text' : 'text-text-2',
      )}
    >
      <StatusDot shape={state.busy || state.compacting ? 'half' : 'ring'} />
      {word}
    </span>
  )
}

// ---- outcome line -------------------------------------------------------------------------------------------------

/** The Mac still answers "Compact" in Claude Code's own words. */
const roomWords = (text: string): string =>
  text
    .replace(/^Compacts after this turn\.?$/, 'Starts after this answer.')
    .replace(/^Compacting\.$/, 'Compacting…')
    .replace(/^Compacted\..*$/, 'Done. This chat has room again.')
    .replace(/^Typed \/compact into the session\.$/, 'Asked your agent to compact.')

function OutcomeLine({ outcome, waiting }: { outcome: Outcome | undefined; waiting: boolean }) {
  const host = useHost()
  return (
    <div aria-live="polite" data-testid="session-outcome" className="min-h-5 text-sm">
      {waiting ? (
        <p className="m-0 text-text-2">{placeWords('Waiting for the Mac…', host)}</p>
      ) : outcome ? (
        <p
          className={cn(
            'm-0 break-words',
            outcome.kind === 'error' ? 'text-danger' : outcome.kind === 'pending' ? 'text-text-2' : 'text-text',
          )}
          data-kind={outcome.kind}
        >
          {placeWords(
            outcome.kind === 'error' ? (connectionRefusalOf(outcome) ?? outcome.text) : roomWords(outcome.text),
            host,
          )}
        </p>
      ) : null}
    </div>
  )
}

// ---- controls -----------------------------------------------------------------------------------------------------

/** `state`: main's while its controls are live; a thread with its own session needs none for its Stop. */
function Controls({ state, threadId }: { state: SessionStateT | undefined; threadId: string }) {
  const ctl = useSessionController()
  // a control can't be sent while this device is not connected or the Mac is offline: greyed (settings/offline.ts)
  const blocked = useWriteBlock() !== null
  const config = useTalos((s) => s.config)
  const session = sessionKey(config, threadId)
  const busyCtl = useStore(ctl.store, (s) => Object.values(s.pending).some((p) => p.session === session)) || blocked
  // Stop waits only for its own session's Stop, never for another control (#1648)
  const stopping = useStopInFlight(threadId)
  const [confirmClear, setConfirmClear] = useState(false)
  const can = (c: SessionStateT['capabilities'][number]) => state?.capabilities.includes(c) === true
  // Stop is scoped to the session answering this thread: Main's, or its worker's own live turn; never a parked one
  const { kind } = useThreadContext(threadId)
  const lead = config ? leadThreadFor(config, threadId) : undefined
  const workerState = useStore(ctl.store, (s) => (lead ? s.threadStates[lead] : undefined))
  const showStop = can('stop') && state?.busy === true && Boolean(state.turn_id) && kind === 'main'
  // idle Main with live background tasks (counted from the agents snapshot already held): one Stop for all of them
  const agents = useStore(ctl.store, visibleAgents)
  const bgTasks = backgroundStopCount(agents, state)
  const showBgStop = can('stop') && state?.busy !== true && bgTasks > 0 && kind === 'main'
  // decided from the scoped state alone: workers.status can lag a resume
  const workerStop =
    lead !== undefined &&
    workerState?.capabilities.includes('stop') === true &&
    workerState.busy === true &&
    Boolean(workerState.turn_id)

  return (
    <div className="flex flex-col gap-4" data-testid="session-controls">
      <div className="flex flex-wrap gap-2">
        {(showStop || workerStop) && (
          <Button
            variant="danger"
            className="border border-danger"
            disabled={stopping || blocked}
            onClick={() => void ctl.stopTurn(threadId)}
          >
            Stop
          </Button>
        )}
        {showBgStop && (
          <Button
            variant="danger"
            className="max-w-full whitespace-normal break-words border border-danger py-2 text-center"
            aria-label={`Stop background tasks (${bgTasks})`}
            disabled={stopping || blocked}
            onClick={() => void ctl.stopTurn(threadId, true)}
          >
            {`Stop background tasks (${bgTasks})`}
          </Button>
        )}
        {can('clear') && !confirmClear && (
          <Button variant="ghost" disabled={busyCtl} onClick={() => setConfirmClear(true)}>
            New conversation
          </Button>
        )}
      </div>
      {confirmClear && (
        <div
          role="group"
          aria-label="Confirm new conversation"
          className="incised flex flex-col gap-3 rounded-card border border-line bg-surface-2 p-3"
        >
          <p className="m-0 text-sm">Start a new conversation? Your threads stay; Claude forgets this chat.</p>
          <div className="flex gap-2">
            <Button
              disabled={busyCtl}
              onClick={() => {
                setConfirmClear(false)
                void ctl.clear(threadId)
              }}
            >
              Start new
            </Button>
            <Button variant="ghost" onClick={() => setConfirmClear(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

// ---- agents: this session's helpers, then the thread sessions ------------------------------------------------------

function GroupTitle({ children }: { children: React.ReactNode }) {
  return <h4 className="m-0 text-sm font-medium">{children}</h4>
}

/** Each thread that has its own session, with the state the Mac last reported (`workers.status`). */
function ThreadSessionRows() {
  const status = useWorkersStatus()
  const threads = useTalos((s) => s.threads)
  if (!status || status.threads.length === 0) return null
  return (
    <div className="flex flex-col gap-1" data-testid="session-thread-sessions">
      <GroupTitle>Thread agents</GroupTitle>
      <ul className="m-0 flex list-none flex-col p-0">
        {status.threads.map((w) => (
          <li key={w.thread_id} className="flex min-h-11 items-center justify-between gap-3 text-sm">
            <Link to={`/t/${w.thread_id}`} className="min-w-0 truncate font-medium">
              <span data-mask>{threads.find((t) => t.id === w.thread_id)?.name ?? w.thread_id}</span>
            </Link>
            <span className="shrink-0 text-text-2">{WORKER_STATE_TEXT[w.state]}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * SDK Main has no mod, so no agents snapshot ever comes. Its own state (hooks-sourced, scope main) still says it is up:
 * show it as one row, by its name, running while that state is fresh, `unknown` once it lapsed. Never "No agents running."
 */
function SdkMainRow() {
  const ctl = useSessionController()
  const agent = useAgentName()
  const phase = useStore(ctl.store, (s) => s.phase)
  const status = phase === 'live' ? 'running' : 'unknown'
  return (
    <p data-testid="agents-sdk-main" className="m-0 flex min-h-11 items-center gap-2 text-sm">
      <AgentStatusMark status={status} />
      <span className="min-w-0 break-words font-semibold">{agent}</span>
      <span className="text-text-2">· {STATUS_WORD[status]} on the SDK</span>
    </p>
  )
}

function AgentsSection({ threadId }: { threadId: string }) {
  const view = useAgentsView()
  const ctl = useSessionController()
  const sdkMain = useStore(ctl.store, (s) => isSdkMainState(s.state)) && !ctl.ownSession(threadId)
  // Always shown: "No agents running." is the answer when nothing is. Without a snapshot at all (an old relay or bridge, a mod
  // without `agents`) the app cannot say more, so it says only that, and never blames the mod (the hint above covers that).
  return (
    <section aria-labelledby="session-agents-h" data-testid="session-agents" className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <SectionTitle id="session-agents-h">Agents</SectionTitle>
        {view.snap ? (
          <span aria-live="polite" data-testid="agents-count" className="font-mono text-xs text-text-2">
            {activeAgentCount(view.snap)} active
          </span>
        ) : null}
        <span className="ml-auto">
          <OfflineBadge offline={view.offline} />
        </span>
      </div>
      <div className="flex flex-col gap-1">
        <GroupTitle>This agent</GroupTitle>
        {view.snap ? (
          <AgentsList threadId={threadId} view={view} />
        ) : sdkMain ? (
          <SdkMainRow />
        ) : (
          <p data-testid="agents-empty" className="m-0 text-sm text-text-2">
            {EMPTY_TEXT}
          </p>
        )}
      </div>
      <ThreadSessionRows />
    </section>
  )
}

/** The panel beside a chat: only what is at work right now, and nothing at all when nothing is. */
function HelpersAtWork({ threadId }: { threadId: string }) {
  const view = useAgentsView()
  const status = useWorkersStatus()
  const threads = useTalos((s) => s.threads)
  const config = useTalos((s) => s.config)
  // the snapshot is main's: a thread with its own session never lists main's helpers as its own
  const own = config !== null && leadThreadFor(config, threadId) !== undefined
  const here = !own && view.snap?.rows.some((a) => isLiveAgentStatus(a.status)) === true
  const others = (status?.threads ?? []).filter((w) => w.state === 'busy' && w.thread_id !== threadId)
  if (!here && others.length === 0) return null
  return (
    <section aria-labelledby="session-agents-h" data-testid="session-agents" className="flex flex-col gap-2">
      <SectionTitle id="session-agents-h">Helpers at work</SectionTitle>
      {here && <AgentsList threadId={threadId} view={view} />}
      {others.map((w) => (
        <Link key={w.thread_id} to={`/t/${w.thread_id}`} className="flex min-h-11 items-center text-sm font-medium">
          <span className="min-w-0 truncate">
            <span data-mask>{threads.find((t) => t.id === w.thread_id)?.name ?? w.thread_id}</span>
          </span>
        </Link>
      ))}
    </section>
  )
}

// ---- tabs ---------------------------------------------------------------------------------------------------------

function CommandsTab({ inventory }: { inventory: SessionInventoryT | undefined }) {
  const modOnline = useSession((s) => s.modOnline)
  if (!inventory || inventory.commands.length === 0)
    return <p className="m-0 py-3 text-sm text-text-2">Nothing listed yet.</p>
  return (
    <div className="flex flex-col gap-4 py-3">
      {groupCommands(inventory.commands).map((g) => (
        <section key={g.source} aria-label={g.label}>
          <h4 className="m-0 mb-1 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2">
            {g.label}
          </h4>
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
            {g.items.map((c) => {
              const b = commandRun(c, modOnline, inventory.commands)
              return (
                <li key={`${c.source}:${c.name}`} className="flex min-h-11 items-start justify-between gap-3 py-2">
                  <span className="min-w-0">
                    <span className="block truncate font-mono text-sm">/{c.name}</span>
                    <span className="block text-xs text-text-2">{c.description}</span>
                  </span>
                  <Badge tone={b.tone} className="shrink-0 normal-case tracking-normal">
                    {b.text}
                  </Badge>
                </li>
              )
            })}
          </ul>
        </section>
      ))}
    </div>
  )
}

export function PluginsTab({ inventory }: { inventory: SessionInventoryT | undefined }) {
  return (
    <>
      {!inventory || inventory.plugins.length === 0 ? (
        <p className="m-0 py-3 text-sm text-text-2">No plugins listed.</p>
      ) : (
        <ul className="m-0 list-none divide-y divide-line p-0 py-1">
          {inventory.plugins.map((p) => (
            <li key={p.name} className="flex min-h-11 items-center justify-between gap-3 py-2">
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium">{p.name}</span>
                {p.approves_tool_calls && (
                  <span className="block text-xs text-warn" data-testid="plugin-approves">
                    {PLUGIN_WEB_WORDS.approvesLine}
                  </span>
                )}
              </span>
              <Badge tone={p.enabled ? 'ok' : 'neutral'}>{p.enabled ? 'Enabled' : 'Off'}</Badge>
            </li>
          ))}
        </ul>
      )}
      <AddPlugin />
    </>
  )
}

// ---- the panel ----------------------------------------------------------------------------------------------------

/** Under the model: the model can change, who answers cannot. Only where there is somebody else to ask. */
function StaysWith({ threadId }: { threadId: string }) {
  const other = useThreadAgent(threadId)
  const choice = useReadyAgents().length > 0
  if (!other && !choice) return null
  return (
    <p data-testid="stays-with" className="m-0 px-3 text-xs text-text-2">
      This thread stays with {other?.name ?? 'Claude'}. To ask another one, start a new thread.
    </p>
  )
}

/**
 * `inline` is Settings > Advanced > Models and tools: it also says which Claude Code runs, lists every agent with its state, and
 * the commands, MCP servers and plugins. The docked panel and the sheets leave all of that out.
 */
export function SessionPanel({
  threadId,
  inline,
  onDone,
}: {
  threadId: string
  inline?: boolean
  /** Called after a button here has sent its command and the panel is no longer needed. */
  onDone?: () => void
}) {
  const host = useHost()
  const other = useThreadAgent(threadId)
  const { hash, key: visit } = useLocation()
  const toolsFirst = hash === `#${AGENT_TOOLS_ANCHOR}`
  const [tab, setTab] = useState(toolsFirst ? 'mcp' : 'commands')
  // Add a tool can be picked in the search while this page is open, more than once: `visit` changes with every opening.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs at every opening
  useEffect(() => {
    if (toolsFirst) setTab('mcp')
  }, [toolsFirst, visit])
  const ctl = useSessionController()
  const state = useStore(ctl.store, (s) => s.state)
  const inventory = useStore(ctl.store, (s) => s.inventory)
  const phase = useStore(ctl.store, (s) => s.phase)
  const now = useNow(5000)
  // only what was asked from this thread
  const last = useStore(ctl.store, (s) => (s.last?.threadId === threadId ? s.last : undefined))
  // An agent Stop is announced by its own row (docs/SUBAGENTS.md 6.2), never here as well.
  const waiting = useStore(ctl.store, (s) =>
    Object.values(s.pending).some((p) => !p.agentId && p.threadId === threadId),
  )
  const here = usePanelSession(threadId)

  // Calm results fade; an error stays until the next action.
  useEffect(() => {
    if (!last || last.kind === 'error') return
    const t = setTimeout(() => ctl.dismiss(), 10_000)
    return () => clearTimeout(t)
  }, [last, ctl])

  // the rest of the panel is Claude's: its context, limits, helpers and commands
  if (other)
    return (
      <div className="flex flex-col gap-5" data-testid="session-panel">
        <div className="flex flex-col gap-2">
          <ModelRow key={threadId} threadId={threadId} />
          <StaysWith threadId={threadId} />
        </div>
        {other.limits && <Usage state={state} now={now} />}
      </div>
    )
  const surfaces = state?.surfaces ?? []
  // main's lapsed controls stop a thread's own session only where the same program hosts both (main on the SDK)
  const offline = phase === 'offline' && (!here.lead || isSdkMain(state))
  return (
    <div className="flex flex-col gap-5" data-testid="session-panel" data-phase={phase}>
      <div className="flex flex-col gap-2">
        <ModelRow key={threadId} threadId={threadId} />
        {!inline && <StaysWith threadId={threadId} />}
      </div>

      {(offline || here.busy || here.compacting || (inline && here.busy !== undefined)) && (
        <div className="flex justify-end">
          {offline ? (
            <Badge tone="neutral" data-testid="mod-offline">
              Controls offline
            </Badge>
          ) : (
            <BusyWord state={here} />
          )}
        </div>
      )}

      {phase !== 'live' && !here.lead && (
        <p
          data-testid="mod-hint"
          className="m-0 rounded-button border border-line bg-surface-2 px-3 py-2 text-sm text-text-2"
        >
          {NO_CONTROLS_TEXT}
          {state?.scope === 'main' ? ` ${hostSteps(host).modQuiet}` : state?.scope ? ` ${RESTART_THREAD_AGENT}` : null}
        </p>
      )}

      <Context threadId={threadId} onDone={onDone} />

      <Usage state={state} now={now} />

      {inline ? <AgentsSection threadId={threadId} /> : <HelpersAtWork threadId={threadId} />}

      <PendingWakes threadId={threadId} />

      {inline && state && (state.version || surfaces.length > 0) && (
        <p className="m-0 text-xs text-text-2" data-testid="session-facts">
          {state.version ? `Claude Code ${state.version}` : null}
          {state.version && surfaces.length > 0 ? ' · ' : null}
          {surfaces.length > 0 ? `Also open in: ${surfaces.join(', ')}` : null}
        </p>
      )}

      {((phase === 'live' && state) || here.lead) && (
        <Controls key={threadId} state={phase === 'live' ? state : undefined} threadId={threadId} />
      )}
      <OutcomeLine outcome={last} waiting={waiting} />

      {inline && (
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="flex w-full flex-wrap">
            <TabsTrigger value="commands">Commands</TabsTrigger>
            <TabsTrigger value="mcp">Tools</TabsTrigger>
            <TabsTrigger value="plugins">Plugins</TabsTrigger>
          </TabsList>
          <TabsContent value="commands">
            <CommandsTab inventory={inventory} />
          </TabsContent>
          <TabsContent value="mcp">
            <McpTab inventory={inventory} threadId={threadId} />
            <div id={AGENT_TOOLS_ANCHOR}>
              <AddToolButton />
            </div>
          </TabsContent>
          <TabsContent value="plugins">
            <PluginsTab inventory={inventory} />
          </TabsContent>
        </Tabs>
      )}
    </div>
  )
}
