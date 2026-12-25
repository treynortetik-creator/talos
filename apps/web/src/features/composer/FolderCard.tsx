// The question after a folder was dropped on the thread (Mac app only): its name and place as the Mac counted it, how many files, and
// "Give it to Talos". Nothing is copied before that press. Afterwards the message box has a mention of the copy.
import { FILES_FOLDER_WORDING, ownValue } from '@talos-app/protocol'
import { useEffect } from 'react'
import { NoAnswerError, NotSentError, TalosClientError, useTalos } from '../../lib/client.ts'
import type { FilesClient } from '../../lib/v2Client.ts'
import { Button } from '../../ui/button.tsx'
import { IconFolder } from '../../ui/icons.tsx'
import { mentionText } from '../files/mention.ts'
import { useBridgeFolderDrop } from '../thread-sessions/store.ts'
import { useLinkableThreads } from '../threads/ThreadMentionText.tsx'
import { composerResets, type FolderDrop, prefillComposer, useComposerStore } from './composerStore.ts'
import { FOLDER_DROP_WORDS } from './folderDrop.ts'
import { FOLDER_WORDS } from './uploadError.ts'

/** The Mac says what it can do right after it connects; past this the card is not left at "Counting…". */
const STATUS_MS = 20_000

type Said = Awaited<ReturnType<NonNullable<FilesClient['folder']>>>
/**
 * Shows what the Mac counted, never what the page believes: the yes is for that. A folder of another name than the one dropped is refused.
 */
function showCount(threadId: string, f: FolderDrop, r: Said, changed: boolean) {
  const s = useComposerStore.getState()
  if (r.name.normalize('NFC') !== f.name.normalize('NFC')) {
    s.setFolder(threadId, undefined)
    return s.setNotice(threadId, FILES_FOLDER_WORDING.again)
  }
  s.setFolder(threadId, {
    ...f,
    phase: 'ask',
    name: r.name,
    place: r.place,
    files: r.files,
    leftOut: r.leftOut,
    changed,
  })
}

/** Asks the Mac, and puts what it said into the same card, if that is still the one on screen and the session the same. */
async function ask(files: FilesClient | undefined, threadId: string, f: FolderDrop, op: 'count' | 'copy') {
  const s = useComposerStore.getState()
  const resets = composerResets()
  s.setFolder(threadId, { ...f, phase: op === 'count' ? 'counting' : 'copying' })
  const mine = () =>
    composerResets() === resets && ownValue(useComposerStore.getState().folders, threadId)?.drop === f.drop
  try {
    if (!files?.folder) throw new TalosClientError('bad_frame', FILES_FOLDER_WORDING.notReady)
    const r = await files.folder(threadId, op, f.drop)
    return mine() ? r : null
  } catch (e) {
    if (!mine()) return null
    s.setFolder(threadId, undefined)
    // no answer to a copy: the Mac may be finishing it. A count changes nothing there, so the folder is simply dropped again.
    const told = e instanceof TalosClientError && !(e instanceof NoAnswerError) ? e : null
    const maybeCopied = op === 'copy' && (!told || (told.code === 'mac_offline' && !(told instanceof NotSentError)))
    console.warn('folder drop:', op, e)
    const why = e instanceof TalosClientError ? `${e.name} ${e.code}` : String(e)
    // a sentence from the Mac is the exact reason already
    const said = !maybeCopied && told ? told.message : null
    s.setNotice(threadId, said ?? `${maybeCopied ? FOLDER_DROP_WORDS.unknown : FOLDER_DROP_WORDS.lost}\n${op}: ${why}`)
    return null
  }
}

export function FolderCard({ threadId, files }: { threadId: string; files: FilesClient | undefined }) {
  const f = useComposerStore((s) => ownValue(s.folders, threadId))
  const threads = useLinkableThreads(threadId)
  const can = useBridgeFolderDrop()
  const online = useTalos((s) => s.presence.bridge_online)
  useEffect(() => {
    if (f?.phase !== 'new') return
    const s = useComposerStore.getState()
    if (can === 'on')
      void ask(files, threadId, f, 'count').then((r) => {
        if (r) showCount(threadId, f, r, false)
      })
    else {
      const end = (words: string) => {
        s.setFolder(threadId, undefined)
        s.setNotice(threadId, words)
      }
      if (can === 'old') return end(FOLDER_WORDS)
      if (!online) return end(FILES_FOLDER_WORDING.notReady)
      const t = setTimeout(() => end(FILES_FOLDER_WORDING.notReady), STATUS_MS) // its status is on its way
      return () => clearTimeout(t)
    }
  }, [f, can, online, files, threadId])
  if (!f) return null
  const give = async () => {
    const r = await ask(files, threadId, f, 'copy')
    if (!r) return
    if (!r.copied) return showCount(threadId, f, r, true)
    useComposerStore.getState().setFolder(threadId, undefined)
    prefillComposer(threadId, mentionText(r.name, threads), 'mention')
  }
  return (
    <section
      aria-label={`The folder ${f.name}`}
      data-testid="folder-card"
      data-talos-protected=""
      className="mb-3 rounded-card border border-line bg-surface p-4"
    >
      <div className="flex items-center gap-2">
        <IconFolder width={22} height={22} className="shrink-0" />
        <span className="min-w-0 truncate font-semibold">{f.name}</span>
        <span role="status" className="shrink-0 text-text-2">
          {f.phase === 'copying'
            ? 'Copying…'
            : f.files === undefined
              ? 'Counting…'
              : `${f.files.toLocaleString('en-US')} ${f.files === 1 ? 'file' : 'files'}`}
        </span>
      </div>
      {f.place !== undefined && (
        <p className="m-0 mt-1 text-sm text-text-2 [overflow-wrap:anywhere]">
          {f.place ? `In ${f.place}` : 'In your home folder'}
        </p>
      )}
      {f.changed && f.phase === 'ask' && (
        <p role="status" className="m-0 mt-2">
          {FOLDER_DROP_WORDS.changed}
        </p>
      )}
      <p className="m-0 mt-2">{FOLDER_DROP_WORDS.body}</p>
      {(f.leftOut ?? 0) > 0 && <p className="m-0 mt-1 text-sm text-text-2">{FOLDER_DROP_WORDS.out}</p>}
      <div className="mt-3 flex items-center justify-between gap-3">
        {f.phase === 'copying' ? (
          <span />
        ) : (
          <Button variant="outline" onClick={() => useComposerStore.getState().setFolder(threadId, undefined)}>
            Cancel
          </Button>
        )}
        <Button disabled={f.phase !== 'ask'} onClick={() => void give()}>
          {FOLDER_DROP_WORDS.give}
        </Button>
      </div>
    </section>
  )
}
