// What + opens: an empty thread called "New thread", the cursor in the message box (newThread.ts makes it on the first message).
import { CLAUDE_AGENT, NEW_THREAD_NAME, type OfferedAgentT, PROJECTS_FEATURE } from '@talos-app/protocol'
import { useState } from 'react'
import { useLocation, useSearchParams } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { useMacName } from '../../lib/macInfo.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { cn } from '../../ui/cn.ts'
import { IconFolder, IconThreads } from '../../ui/icons.tsx'
import { Link } from '../../ui/link.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { Composer } from '../composer/Composer.tsx'
import { DropZone } from '../composer/DropZone.tsx'
import { MacNameButton, phoneHeaderHeight } from '../phone/PhoneHeader.tsx'
import { usePhonePanel } from '../phone/phoneStore.ts'
import { PHONE_QUERY, useMediaQuery } from '../settings/useMedia.ts'
import { useClaudeModelsHere, useReadyAgents } from '../thread-sessions/threadAgent.ts'
import { Banners } from './Banners.tsx'
import { EmptyThread } from './EmptyThread.tsx'
import { NEW_PROJECT_PATH, NEW_THREAD_BOX, useThreadStarter } from './newThread.ts'
import { SIDE_CHAT, SIDE_CHAT_BLOCKED, useSideChatPage } from './subThreads.ts'
import { useAgentName } from './useThreads.ts'
import { WhoAnswers } from './WhoAnswers.tsx'

/** Keyed by the visit: + on this screen puts the cursor back in the box. */
export function NewThreadScreen() {
  return <EmptyNewThread key={useLocation().key} />
}

/** The quiet line of a side chat that drops. */
const SIDE_CHAT_NOTE = 'Side chat. It’s gone after a day without a message.'

function EmptyNewThread() {
  const agent = useAgentName()
  // /new?side=<thread>: a side chat under it. While that is not possible (not connected yet, or the thread went) nothing can be sent
  // from here: a message must never make an ordinary thread by mistake.
  const asked = useSearchParams()[0].get('side')
  const parent = useTalos((s) => (asked ? s.threads.find((t) => t.id === asked) : undefined))
  const side = useSideChatPage(parent) ? parent : undefined
  const macName = useMacName() // iPhone app with two or more Macs: the first message goes to this one
  const phone = useMediaQuery(PHONE_QUERY)
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const setPanel = usePhonePanel((s) => s.set)
  const ready = useReadyAgents()
  const projects = useFeature(PROJECTS_FEATURE) !== 'off' // a Mac that starts projects
  const ownModels = useClaudeModelsHere()
  // another agent than Claude, once chosen: kept while the Mac's list changes, so a message meant for it never goes to Claude
  const [picked, setPicked] = useState<{ agent: OfferedAgentT; model?: string | undefined } | null>(null)
  const chosen = picked && picked.agent.id !== CLAUDE_AGENT ? picked.agent : null
  const offered = ready.map((a) =>
    a.id === CLAUDE_AGENT && !ownModels ? { ...a, models: a.models.filter((m) => m.default) } : a,
  )
  const agents =
    !chosen || ready.some((a) => a.id === chosen.id)
      ? offered
      : [...offered.filter((a) => a.id === CLAUDE_AGENT), chosen]
  const agentNow = agents.find((a) => a.id === (chosen?.id ?? CLAUDE_AGENT))
  // Claude's own default is Main, as in every new thread; only another model needs an agent of the thread's own
  const model =
    picked?.model && (chosen || !agentNow?.models.some((m) => m.id === picked.model && m.default))
      ? picked.model
      : undefined
  const made = useThreadStarter(chosen && { ...chosen, ready: ready.some((a) => a.id === chosen.id) }, model, side)
  const starter = asked && !side ? { ...made.starter, can: false } : made.starter
  const note = made.note || (asked ? (side ? SIDE_CHAT_NOTE : SIDE_CHAT_BLOCKED) : made.note)
  const title = asked ? SIDE_CHAT : NEW_THREAD_NAME
  return (
    <DropZone
      threadId={NEW_THREAD_BOX}
      className="relative flex h-full min-h-0 flex-col"
      data-testid="new-thread-screen"
    >
      {phone ? (
        <header
          className={cn(
            'kb-hide-short frieze flex shrink-0 items-center px-0.5 pt-[env(safe-area-inset-top)]',
            phoneHeaderHeight(macName),
          )}
        >
          <button
            type="button"
            aria-label="Open menu"
            aria-haspopup="dialog"
            data-phone-opener="menu"
            onClick={() => setPanel('menu')}
            className="grid size-[44px] shrink-0 place-items-center rounded-pill hover:bg-chrome-hover"
          >
            <IconThreads />
          </button>
          <div className="flex min-w-0 flex-col pl-0.5">
            <h1 className="m-0 truncate font-display text-base font-semibold leading-tight">{title}</h1>
            <MacNameButton name={macName} />
          </div>
        </header>
      ) : (
        <header className="kb-hide-short flex items-center gap-3 py-2.5 pt-[calc(0.625rem+env(safe-area-inset-top))] pl-4">
          <ThreadIcon id="new_thread" size={40} />
          <h1 className="m-0 truncate font-display text-xl font-semibold leading-tight">{title}</h1>
        </header>
      )}
      <Banners />
      <ScrollRegion label={title} className="min-h-0 flex-1 overflow-y-auto">
        <EmptyThread agent={agent} macOnline={macOnline} note={note} />
        {agentNow && !asked && (
          <WhoAnswers
            agents={agents}
            agent={agentNow}
            model={picked?.model}
            onPick={(agent, model) => setPicked({ agent, model })}
          />
        )}
        {projects && !asked && (
          <div className="flex justify-center px-6 pb-8">
            <Link
              to={NEW_PROJECT_PATH}
              data-testid="start-project"
              className="flex min-h-11 items-center gap-2 rounded-button px-3 text-base text-text-2 hover:bg-surface-2 hover:text-text md:text-sm"
            >
              <IconFolder width={18} height={18} aria-hidden="true" />
              Start a project thread
            </Link>
          </div>
        )}
      </ScrollRegion>
      <Composer
        threadId={NEW_THREAD_BOX}
        placeholder={`Message ${chosen?.name ?? macName ?? agent}`}
        starter={starter}
      />
    </DropZone>
  )
}
