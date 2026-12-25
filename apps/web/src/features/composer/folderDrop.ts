// A folder dropped on a thread: in a Mac app that can say where it is, the thread's message box asks whether Talos gets a copy
// (FolderCard.tsx). Everywhere else a folder can't be added, and the box says so.
import { FILES_FOLDER_WORDING } from '@talos-app/protocol'
import { canDropFolder, droppedFolder } from '../../lib/native/folderDrop.ts'
import { composerResets, useComposerStore } from './composerStore.ts'
import { FOLDER_WORDS } from './uploadError.ts'

export const FOLDER_DROP_WORDS = {
  one: 'One folder at a time. Drop them one after the other.',
  body: "Talos gets a copy in this thread's folder. Your own folder stays as it is.",
  changed: 'This folder has changed. Here is the new count.',
  out: 'Some things stay out, such as hidden files, key files and links.',
  give: 'Give it to Talos',
  lost: 'The connection to your Mac was lost. Drop the folder again.',
  // the copy may have been made although no answer came
  unknown: "Talos couldn't reach your Mac to finish. Look in this thread's files before you try again.",
} as const

export async function dropFolder(threadId: string, folders: number): Promise<void> {
  const s = useComposerStore.getState()
  s.setNotice(threadId, '') // what the box said about the drop before this one goes
  if (!canDropFolder()) return s.setNotice(threadId, FOLDER_WORDS)
  if (folders > 1) return s.setNotice(threadId, FOLDER_DROP_WORDS.one)
  if (s.folders[threadId]?.phase === 'copying') return s.setNotice(threadId, FILES_FOLDER_WORDING.busy)
  const resets = composerResets()
  const r = await droppedFolder()
  if (composerResets() !== resets) return
  if (r.name === null) {
    if (r.why === 'bad_name') return s.setNotice(threadId, FILES_FOLDER_WORDING.badName)
    if (r.why === 'not_local') return s.setNotice(threadId, FILES_FOLDER_WORDING.notLocal)
    // "drop it again" stands for a Mac app that said not now and for one that said nothing
    return s.setNotice(threadId, `${FILES_FOLDER_WORDING.again}\nThe Mac app: ${r.why ?? 'no answer'}`)
  }
  s.setFolder(threadId, { drop: r.drop, name: r.name, phase: 'new' })
}
