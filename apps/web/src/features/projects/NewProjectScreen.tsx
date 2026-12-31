// "New project thread": a name, a folder, and who answers when there is a choice. The Mac makes the folder and the thread in one step.
import {
  CLAUDE_AGENT,
  type OfferedAgentT,
  type ThreadT,
  threadNameTaken,
  threadNameTakenMessage,
} from '@talos-app/protocol'
import { useId, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTalosClient } from '../../lib/client.ts'
import { macWords } from '../../lib/hostWords.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { Button, Input, isImeKey } from '../../ui/index.ts'
import { newThread } from '../agent-config/patch.ts'
import { useReadyAgents } from '../thread-sessions/threadAgent.ts'
import { useThreadLimit } from '../threads/manage/threadLimit.ts'
import { useThreadPatch } from '../threads/manage/useThreadPatch.ts'
import { NEW_THREAD_PATH } from '../threads/newThread.ts'
import { WhoAnswers } from '../threads/WhoAnswers.tsx'
import { useProjectPlace } from './ProjectFolder.tsx'
import { ProjectScreen } from './ProjectScreen.tsx'

export function NewProjectScreen() {
  const nav = useNavigate()
  const client = useTalosClient()
  const { threads, macOnline, busy, err, setErr, apply } = useThreadPatch()
  const limit = useThreadLimit()
  const nameId = useId()
  const [name, setName] = useState('')
  const [picked, setPicked] = useState<{ agent: OfferedAgentT; model?: string | undefined } | null>(null)
  const place = useProjectPlace(name, busy, err, () => setErr(null))
  const offered = useReadyAgents()
  // another agent than Claude, once chosen, stays chosen while the Mac's list changes: a project meant for it never goes to Claude
  const chosen = picked && picked.agent.id !== CLAUDE_AGENT ? picked.agent : null
  const gone = chosen !== null && !offered.some((a) => a.id === chosen.id)
  const agents = gone ? [...offered, chosen] : offered
  const agent = agents.find((a) => a.id === (chosen?.id ?? CLAUDE_AGENT))
  const typed = name.trim()
  const taken = typed !== '' && threadNameTaken(threads, typed)
  const ready = macOnline && !busy && !limit.full && typed !== '' && !taken && !gone && place.path !== null

  const start = async () => {
    const cwd = place.path
    if (!ready || cwd === null) return
    const model = agent?.models.some((m) => m.id === picked?.model && !m.default) ? picked?.model : undefined
    let made: ThreadT | undefined
    const ok = await apply((latest) => {
      made = {
        ...newThread(typed, latest, new Date().toISOString(), client.store.getState().config?.deleted_threads ?? []),
        session: 'dedicated',
        ...(chosen ? { agent: chosen.id } : {}),
        session_opts: { cwd, project: true, ...(model ? { model } : {}) } as ThreadT['session_opts'],
      }
      return [...latest, made]
    })
    if (!ok || !made) return
    const { id, created_at } = made
    if (!client.store.getState().threads.some((t) => t.id === id && t.created_at === created_at))
      return setErr('Another change reached your Mac first. Try again to start this project.')
    nav(`/t/${id}`, { replace: true })
  }

  const note = limit.full
    ? limit.note
    : !macOnline
      ? macWords('You can start a project when your Mac is back.')
      : gone
        ? `${chosen.name} isn’t ready on your Mac now. Choose who answers, or try again later.`
        : place.path === null
          ? 'Choose a folder first: your Mac hasn’t said where Documents is.'
          : null
  return (
    <ProjectScreen title="New project thread" testId="new-project-screen" onBack={() => nav(NEW_THREAD_PATH)}>
      <form
        className="flex flex-col gap-6"
        onSubmit={(e) => {
          e.preventDefault()
          void start()
        }}
      >
        <div>
          <label htmlFor={nameId} className="block pb-2 text-base font-medium">
            Name
          </label>
          <Input
            data-mask
            id={nameId}
            value={name}
            maxLength={40}
            autoFocus
            disabled={busy}
            onChange={(e) => {
              setErr(null)
              setName(e.target.value)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && isImeKey(e.nativeEvent)) e.preventDefault()
            }}
            aria-invalid={taken || undefined}
            aria-describedby={taken ? `${nameId}-taken` : undefined}
            className="min-h-12 text-base"
          />
          {taken && (
            <p id={`${nameId}-taken`} role="alert" className="m-0 pt-1 text-sm text-danger">
              {threadNameTakenMessage(typed)}
            </p>
          )}
        </div>
        {place.field}
        {agent && (
          <WhoAnswers
            form
            agents={agents}
            agent={agent}
            model={picked?.model}
            onPick={(agent, model) => setPicked({ agent, model })}
          />
        )}
        <div className="flex flex-col gap-2">
          <Button type="submit" disabled={!ready} aria-busy={busy} className="min-h-12 text-base">
            {busy ? 'Starting…' : 'Start project thread'}
          </Button>
          {note && (
            <p role="status" className="m-0 text-sm text-text-2">
              {note}
            </p>
          )}
          {err && <FailureNote said={err} className="m-0 text-sm text-danger" />}
        </div>
      </form>
    </ProjectScreen>
  )
}
