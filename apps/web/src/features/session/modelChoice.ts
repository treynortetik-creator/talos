// What the Session panel's model row shows and changes: the session that answers this chat. Main takes `/model` and `/effort`;
// a chat with its own agent has them in its settings (`session_opts`).
import {
  type AgentModelT,
  DOCUMENTED_EFFORTS,
  EFFORT_MAY_ASK_NOTE,
  effectiveSessionOpts,
  effortKeepsCache,
  leadThreadFor,
  parentThread,
  SESSION_TYPE_COMMAND_FEATURE,
  type SessionStateT,
} from '@talos-app/protocol'
import { useStore } from 'zustand'
import { useTalos } from '../../lib/client.ts'
import type { Said } from '../../lib/failure.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { usePrivateDetailsHidden } from '../../lib/privateDetails.ts'
import { useWriteBlock } from '../settings/offline.ts'
import { saveSessionOpts } from '../thread-sessions/OwnSession.tsx'
import { useThreadSessionView } from '../thread-sessions/store.ts'
import { agentModel, useThreadAgent } from '../thread-sessions/threadAgent.ts'
import { useThreadPatch } from '../threads/manage/useThreadPatch.ts'
import { useAgentName } from '../threads/useThreads.ts'
import { sdkMainControls } from './logic.ts'
import { costNote, modelName, REREAD_NOTE, runningModelName, thinkingName } from './modelWords.ts'
import { useSessionController } from './store.ts'
import { effortBlock, modelBlock, supportedList } from './supported.ts'

// One selected value for the whole group: the exact ID wins; a recognized alias only counts when no exact ID is offered.
function currentModelValue(offered: readonly string[], state: SessionStateT): string | undefined {
  const id = state.model?.id ?? ''
  if (offered.includes(id) && id !== 'default') return id
  return offered.find((v) => v !== 'default' && id.includes(v))
}

export type Choice = {
  value: string
  label: string
  note?: string | undefined
  /** The installed Claude cannot run it: greyed out, and `note` says why. */
  off?: boolean
  /** Behind "Older models". */
  older?: boolean
}
/** A model on the Mac's list of an agent, as a row. */
export const agentModelRow = (m: AgentModelT): Choice => ({
  value: m.id,
  label: m.name,
  note: [m.line, costNote(m.id)].filter(Boolean).join('. ') || undefined,
  older: m.older,
})
/** A row, greyed out when there is a reason: the reason then stands in place of the row's own note. */
const choice = (value: string, label: string, block: string | undefined, note?: string): Choice =>
  block ? { value, label, note: block, off: true } : { value, label, note }
export type ModelEffort = {
  /** The heading of the list of models: whose model a pick changes. */
  heading: string
  /** The model in use, in plain words; undefined while nobody has said. */
  model: string | undefined
  /** Empty when this session cannot change it. */
  models: Choice[]
  efforts: Choice[]
  /** The rows that get the tick. A model's can be its family only ("Opus" for an older Opus or a 1M one). */
  currentModel: string | undefined
  currentEffort: string | undefined
  /** Why nothing can be picked now, in words. */
  blocked?: string | undefined
  busy: boolean
  /** Only what a choice costs or stops. */
  notes: string[]
  /** A refusal of a settings change. Main's answers show on the panel's own result line. */
  error?: Said | undefined
  /** Changes it, unless `value` is exactly what is in use: a tick alone does not say that. */
  pick(kind: 'model' | 'effort', value: string): Promise<void>
  /** Drops `error`. */
  forget(): void
}

const WORKING = 'Your agent is working. You can change this when it finishes.'

/** The current choice and the ways to change it; null until the Mac's thread list has come. */
export function useModelEffort(threadId: string): ModelEffort | null {
  const config = useTalos((s) => s.config)
  const lead = config ? leadThreadFor(config, threadId) : undefined
  const main = useMainModelEffort(threadId)
  const own = useOwnModelEffort(lead ?? '', threadId)
  const other = useOtherModel(threadId)
  if (!config) return null
  // another agent's thread never shows Main's model, which is Claude's
  if (other) return other
  // a chat's own agent the Mac is not running: Main answers, so Main's is what is in use
  return own ?? main
}

function useBlockedWords(): string | undefined {
  const block = useWriteBlock()
  const host = useHost()
  if (block === 'link') return 'Connecting… You can change this once you’re connected.'
  return block === 'mac' ? placeWords('Your Mac is offline. You can change this when it’s back.', host) : undefined
}

function useMainModelEffort(threadId: string): ModelEffort {
  const ctl = useSessionController()
  const state = useStore(ctl.store, (s) => s.state)
  const inventory = useStore(ctl.store, (s) => s.inventory)
  const supported = useStore(ctl.store, (s) => supportedList(s))
  const phase = useStore(ctl.store, (s) => s.phase)
  const modOnline = useStore(ctl.store, (s) => s.modOnline)
  const busy = useStore(ctl.store, (s) => Object.keys(s.pending).length > 0)
  const types = useTalos((s) => s.presence.features?.includes(SESSION_TYPE_COMMAND_FEATURE) === true)
  const off = useBlockedWords()
  const main = useAgentName()
  const efforts: string[] = [...(inventory?.efforts.length ? inventory.efforts : DOCUMENTED_EFFORTS)]
  if (!efforts.includes('auto')) efforts.push('auto')
  const models = ctl.allowedModels()
  // with the mod, what it says it can do; Main on the SDK takes both as typed commands
  const typed = !modOnline && state !== undefined && sdkMainControls(state) && types
  const can = (c: 'model' | 'effort') =>
    phase === 'live' &&
    state !== undefined &&
    (typed || (modOnline && state.capabilities.includes(c) && state.capabilities.includes('command')))
  const level = state?.effort ?? (state?.model ? 'auto' : undefined)
  return {
    heading: `Model for all ${main}'s chats`,
    model: runningModelName(state, inventory),
    models: can('model')
      ? models.map((value) =>
          choice(
            value,
            value === 'default' ? 'Default (recommended)' : modelName(value, inventory),
            modelBlock(value, supported),
            costNote(value) ?? inventory?.models.find((m) => m.value === value)?.note,
          ),
        )
      : [],
    efforts: can('effort')
      ? efforts.map((value) => choice(value, thinkingName(value), effortBlock(value, state?.model?.id, supported)))
      : [],
    currentModel:
      state && (currentModelValue(models, state) ?? (state.model?.id === 'default' ? 'default' : undefined)),
    currentEffort: level,
    // a typed command is refused while a turn runs
    blocked: off ?? (typed && state?.busy ? WORKING : undefined),
    busy,
    notes: [
      REREAD_NOTE,
      ...(modOnline && can('effort') && !effortKeepsCache(state?.model?.id) ? [EFFORT_MAY_ASK_NOTE] : []),
    ],
    forget: () => {},
    async pick(kind, value) {
      if (value === (kind === 'model' ? state?.model?.id : state?.effort)) return
      await ctl.command(threadId, kind, value)
    },
  }
}

const NO_MODELS: string[] = []
/** "inherit" is a setting, never a model's name. */
const chosen = (model: string | undefined) => (model && model !== 'inherit' ? modelName(model) : undefined)

function useOwnModelEffort(lead: string, threadId: string): ModelEffort | null {
  const config = useTalos((s) => s.config)
  const offered = useTalos((s) => s.config?.session_models ?? NO_MODELS)
  const hidden = usePrivateDetailsHidden()
  const view = useThreadSessionView(lead)
  const { store } = useSessionController()
  const running = useStore(store, (s) => s.threadStates[lead])
  const supported = useStore(store, (s) => supportedList(s, lead))
  const off = useBlockedWords()
  const { busy, err, apply, setErr } = useThreadPatch()
  const thread = config?.threads.find((t) => t.id === lead)
  if (!config || !thread || view.unsupported) return null
  const eff = effectiveSessionOpts(config, lead)
  const parent = parentThread(config, lead)
  const model = thread.session_opts?.model ?? 'inherit'
  const effort = thread.session_opts?.effort ?? ''
  const like = parent ? `Same as ${hidden ? 'the parent thread' : parent.name}` : 'Same as main'
  const values = offered.filter((m) => m !== 'inherit')
  if (model !== 'inherit' && !values.includes(model)) values.push(model)
  const levels: string[] = [...DOCUMENTED_EFFORTS]
  if (effort && !levels.includes(effort)) levels.push(effort)
  // the model the next start runs: the setting, and only without one what it runs now
  const next = [model, eff.model].find((m) => m && m !== 'inherit') ?? running?.model?.id
  return {
    heading: 'Model',
    // what this agent says it runs, else what it was started with, else the setting
    model: runningModelName(running) ?? chosen(view.worker?.model) ?? chosen(eff.model),
    models: [
      { value: 'inherit', label: like },
      ...values.map((value) => choice(value, modelName(value), modelBlock(value, supported), costNote(value))),
    ],
    efforts: [
      ...levels.map((value) => choice(value, thinkingName(value), effortBlock(value, next, supported))),
      { value: '', label: parent ? like : 'Default' },
    ],
    currentModel: model,
    currentEffort: effort,
    blocked: off,
    busy,
    notes: [
      `This restarts ${lead === threadId ? 'this chat’s' : hidden ? 'the parent thread’s' : `${thread.name}’s`} agent after its current reply.`,
      REREAD_NOTE,
    ],
    error: err ?? undefined,
    forget: () => setErr(null),
    async pick(kind, value) {
      if (value === (kind === 'model' ? model : effort)) return
      if (kind === 'model') await saveSessionOpts(apply, lead, { model: value })
      else await (value ? saveSessionOpts(apply, lead, { effort: value }) : saveSessionOpts(apply, lead, {}, 'effort'))
    },
  }
}

/** The model of a thread that another agent than Claude answers: that agent's own list, as the Mac says it. Null for Claude's threads. */
function useOtherModel(threadId: string): ModelEffort | null {
  const agent = useThreadAgent(threadId)
  const saved = useTalos((s) => s.threads.find((t) => t.id === threadId)?.session_opts?.model)
  const off = useBlockedWords()
  const { busy, err, apply, setErr } = useThreadPatch()
  if (!agent) return null
  const current = agentModel(agent, saved)
  return {
    heading: 'Model',
    model: current?.name,
    models: agent.models.map(agentModelRow),
    efforts: [],
    currentModel: current?.id,
    currentEffort: undefined,
    blocked: off,
    busy,
    notes: ['Counts from your next message.'],
    error: err ?? undefined,
    forget: () => setErr(null),
    async pick(_kind, value) {
      if (value !== saved) await saveSessionOpts(apply, threadId, { model: value })
    },
  }
}
