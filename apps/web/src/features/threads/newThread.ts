// A thread that is not made yet: + opens an empty one, and its first message makes it, named by that message's first words.
// Left without a message there is nothing to tidy up. Words typed and not sent wait in its box for the next +.
import {
  type AttachmentRefT,
  AUTO_NAME_KEY,
  freeThreadName,
  NEW_THREAD_NAME,
  type OfferedAgentT,
  ownValue,
  shortThreadName,
  THREADS_FEATURE,
  type ThreadT,
  withoutKeys,
} from '@talos-app/protocol'
import { useEffect, useMemo, useRef } from 'react'
import { useNavigate } from 'react-router'
import { create } from 'zustand'
import { type ClientState, type TalosClient, TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { macWords } from '../../lib/hostWords.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { newThread } from '../agent-config/patch.ts'
import { composerResets } from '../composer/composerStore.ts'
import { ThreadNotMade, type ThreadStarter } from '../composer/threadStarter.ts'
import { useThreadLimit } from './manage/threadLimit.ts'
import { connectionRefusal, friendlyPatchError, sortThreads, wireThreads } from './manage/useThreadPatch.ts'

export const NEW_THREAD_PATH = '/new'
/** "New project thread" (projects/NewProjectScreen.tsx). */
export const NEW_PROJECT_PATH = '/new/project'
/** What the box of the thread not made yet is kept under. Never a thread's id: those start with a letter. */
export const NEW_THREAD_BOX = '#new'
const STARTING = 'Starting your thread…'

/** The first words of the message, or what its first file is. Never a key or a piece of one: every device shows the name. */
export function firstName(words: string, attachments: readonly AttachmentRefT[]): string {
  const [file] = attachments
  const ofFile = !file
    ? ''
    : file.kind === 'image'
      ? 'Photo'
      : shortThreadName(withoutKeys(file.name.replace(/\.[^.]*$/, '')))
  return shortThreadName(withoutKeys(words)) || ofFile || NEW_THREAD_NAME
}

/** A thread is being made. Shared, so a second + while it runs shows it too and cannot make another. */
const useMaking = create(() => ({ starting: false }))

/**
 * The thread of a Send the Mac did not answer: it may still come. The next Send uses it, or asks for the same one again, so one
 * message never makes two. `names`: what each try called it (the words can change in between). It outlives the screen and is
 * forgotten at sign-out (`resets`).
 */
let late: { client: TalosClient; resets: number; thread: ThreadT; names: string[] } | null = null

/** Why no thread can be made now, as the page says it. Read from the link as it is: nothing may wait at the relay for a Mac that is away. */
function awayNote(s: Pick<ClientState, 'connection' | 'presence'>): string {
  if (s.connection !== 'online') return 'You can start a thread once you’re connected.'
  return s.presence.bridge_online ? '' : macWords('You can start a thread when your Mac is back.')
}

const notMade = (e: unknown): string =>
  e instanceof TalosClientError && (e.code === 'mac_offline' || connectionRefusal(e))
    ? "Your Mac didn't answer. Your message is still here. Check the thread list before trying again."
    : friendlyPatchError(e, 'threads')

const modelOf = (t: ThreadT) => t.session_opts?.model ?? 'inherit'

/** A thread made for this ask: the same agent and model, and a side chat only for a side chat (a late one must never take an ordinary message, or the reverse). */
export const sameAsk = (
  t: ThreadT,
  a: { agent?: string | undefined; model?: string | undefined; side?: string | undefined },
) =>
  t.agent === a.agent &&
  modelOf(t) === (a.model ?? 'inherit') &&
  // the Mac files a chat of another agent under a parent of its own: only a side chat's parent counts
  (a.side === undefined ? t.drops !== true : t.drops === true && t.parent_id === a.side)

/**
 * `agent`: who answers it, when not Claude. `model`: the one chosen for it, when not the default. `side`: the thread it goes under,
 * as a side chat that drops after a day (subThreads.ts `sideChatPath`). `note`: what the empty thread says about it, '' when there is nothing to say.
 */
export function useThreadStarter(
  agent: OfferedAgentT | null = null,
  model?: string,
  side?: ThreadT,
): { starter: ThreadStarter; note: string } {
  const client = useTalosClient()
  const nav = useNavigate()
  const rich = useFeature(THREADS_FEATURE) === 'on'
  const limit = useThreadLimit()
  const link = useTalos(awayNote)
  const away = link || (agent && !agent.ready ? `${agent.name} isn’t ready on your Mac. Choose another agent.` : '')
  const wanted = agent?.id
  const wantedName = agent?.name
  const starting = useMaking((s) => s.starting)
  const here = useRef(false) // a person who went elsewhere while the thread was made is left where they are
  useEffect(() => {
    here.current = true
    return () => {
      here.current = false
    }
  }, [])
  const { full, note } = limit
  const can = !away && !starting
  const starter = useMemo((): ThreadStarter => {
    const find = (t: ThreadT) =>
      client.store.getState().threads.find((x) => x.id === t.id && x.created_at === t.created_at)
    return {
      can,
      async make(words, attachments) {
        const { config, threads, messages, ...link } = client.store.getState()
        const no = awayNote(link)
        if (!can || no || useMaking.getState().starting) throw new ThreadNotMade(no || away || STARTING)
        const base = sortThreads(threads)
        const deleted = config?.deleted_threads ?? []
        const tried = late?.client === client && late.resets === composerResets() ? late : null
        const asWanted = (t: ThreadT) => sameAsk(t, { agent: wanted, model, side: side?.id })
        // one asked for with another agent or model is not this one
        let again = tried && asWanted(tried.thread) ? tried.thread : undefined
        const came = again && find(again)
        if (came) {
          late = null
          // still as it was made: nobody wrote in it, renamed it or put it away
          if (
            !came.archived &&
            asWanted(came) &&
            tried?.names.includes(came.name) &&
            !ownValue(messages, came.id)?.length
          )
            return came.id
        }
        if (again && (base.some((t) => t.id === again?.id) || deleted.includes(again.id))) again = undefined
        if (full) throw new ThreadNotMade(note)
        const thread: ThreadT = {
          // the id says nothing of the message: it outlives the name and shows in links and logs
          ...newThread(NEW_THREAD_NAME, base, new Date().toISOString(), deleted),
          ...(again ? { id: again.id, created_at: again.created_at } : {}),
          name: freeThreadName(base, firstName(words, attachments)),
          ...(wanted ? { agent: wanted } : model ? { session: 'dedicated' as const } : {}),
          ...(model ? { session_opts: { model } as ThreadT['session_opts'] } : {}),
          ...(side ? { parent_id: side.id, session: 'dedicated' as const, drops: true as const } : {}),
        }
        const marked: ThreadT = Object.assign({ ...thread }, { [AUTO_NAME_KEY]: true })
        const resets = composerResets()
        let why = 'Another change reached your Mac first. Send it again.' // which can settle this save without the thread
        useMaking.setState({ starting: true })
        try {
          await client.patchConfig({ threads: wireThreads([...base, marked], rich, { base }) })
        } catch (e) {
          why = notMade(e)
        } finally {
          useMaking.setState({ starting: false })
        }
        const made = find(thread)
        if (made) {
          late = null
          // a Mac that does not know the choice made another thread than the one asked for: the message does not go there
          if (!asWanted(made))
            throw new ThreadNotMade(
              `Your Mac can’t start a thread with ${wantedName ?? 'that model'}. Nothing was sent. Choose another option.`,
            )
          return thread.id
        }
        late = { client, resets, thread, names: [...(again && tried ? tried.names : []), thread.name] }
        throw new ThreadNotMade(why)
      },
      open(id) {
        if (here.current) nav(`/t/${id}`, { replace: true })
      },
    }
  }, [client, nav, rich, full, note, can, away, wanted, wantedName, model, side])
  return { starter, note: starting ? STARTING : full ? note : away }
}
