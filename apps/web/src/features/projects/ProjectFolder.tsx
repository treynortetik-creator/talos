// Where a project works: a new folder in Documents with the project's name, or a folder the person already has. Nothing is made or saved
// here: the Mac checks the folder, and makes a new one, when the project is saved (apps/bridge/src/folders/project-folder.ts).

import { dialogVisibleText, FOLDERS_FEATURE, proposedProjectFolder } from '@talos-app/protocol'
import { type ReactNode, useEffect, useId, useState } from 'react'
import { useTalosClient } from '../../lib/client.ts'
import type { Said } from '../../lib/failure.ts'
import { canPickNative, pickFolderNative } from '../../lib/native/folderPick.ts'
import { usePrivateDetailsHidden } from '../../lib/privateDetails.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { IconFolder } from '../../ui/icons.tsx'
import { FolderBrowser } from '../thread-sessions/FolderBrowser.tsx'
import { FOLDER_TEXT, folderName, useFolderInfo } from '../thread-sessions/folders.ts'

const quiet =
  'min-h-11 self-start text-left text-base text-accent-text underline underline-offset-2 disabled:opacity-50'

/** "Use a folder I already have", and "Choose another folder" after that: the Mac's own panel in the Mac app, the list of folders everywhere else. */
export function PickFolder({
  words,
  disabled,
  onPick,
}: {
  words: string
  disabled?: boolean
  onPick: (path: string) => void
}) {
  const native = canPickNative()
  const listed = useFeature(FOLDERS_FEATURE) !== 'off'
  const { home } = useFolderInfo()
  const [browsing, setBrowsing] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  if (!native && !listed) return null
  const open = async () => {
    setProblem(null)
    if (!native) return setBrowsing((b) => !b)
    const picked = await pickFolderNative(home)
    if (picked.why) setProblem(picked.why === 'not_now' ? FOLDER_TEXT.notNow : FOLDER_TEXT.badName)
    else if (picked.path) onPick(picked.path)
  }
  return (
    <>
      <button type="button" disabled={disabled} onClick={() => void open()} className={quiet}>
        {words}
      </button>
      {browsing && (
        <FolderBrowser
          onUse={(path) => {
            setBrowsing(false)
            onPick(path)
          }}
          onCancel={() => setBrowsing(false)}
        />
      )}
      {problem && (
        <p role="alert" className="m-0 text-sm text-danger">
          {problem}
        </p>
      )}
    </>
  )
}

/** The folders that are in Documents, or in the home folder, already: a proposed one among them is not called new. Null until the Mac says. */
function useFoldersIn(home: string | undefined, inHome: boolean, look: boolean): ReadonlySet<string> | null {
  const folders = useTalosClient().folders
  const [names, setNames] = useState<ReadonlySet<string> | null>(null)
  useEffect(() => {
    if (!folders || !home || !look) return
    let live = true
    setNames(null)
    const base = home.replace(/\/+$/, '')
    folders.list(inHome ? base : `${base}/Documents`, false).then(
      (r) => live && setNames(new Set(r.entries.map((n) => n.normalize('NFC').toLowerCase()))),
      () => {}, // the Mac says it when the project is saved
    )
    return () => {
      live = false
    }
  }, [folders, home, inHome, look])
  return names
}

export type ProjectPlace = {
  /** The full path; null while the Mac has not said where its Documents folder is. */
  path: string | null
  field: ReactNode
}

/** `said`: why the last try failed; `onChange`: another folder was chosen, so that no longer holds. */
export function useProjectPlace(
  name: string,
  disabled: boolean,
  said: Said | null,
  onChange: () => void,
): ProjectPlace {
  const { home } = useFolderInfo()
  const [own, setOwnPath] = useState<string | null>(null)
  const [inHome, setInHome] = useState(false)
  const setOwn = (path: string | null) => {
    setOwnPath(path)
    onChange()
  }
  const hidden = usePrivateDetailsHidden()
  const labelId = useId()
  const typed = name.trim()
  const documents = home ? proposedProjectFolder(home, typed) : null
  const proposed = documents && inHome ? documents.replace(/\/Documents\/([^/]+)$/, '/$1') : documents
  const there = useFoldersIn(home, inHome, own === null && typed !== '')
  // the Mac's own words when a new folder can't be made in Documents
  const refused = /choose another folder/i.test(typeof said === 'string' ? said : (said?.text ?? ''))
  const path = own ?? proposed
  const shown = own ? folderName(own) : proposed ? folderName(proposed) : typed || 'Project'
  const isThere = there?.has(shown.normalize('NFC').toLowerCase())
  const where = own
    ? 'A folder you already have'
    : inHome
      ? isThere
        ? 'Already in your home folder'
        : 'In your home folder'
      : isThere
        ? 'Already in Documents'
        : 'New folder in Documents'
  const field = (
    <fieldset className="m-0 min-w-0 border-0 p-0" aria-labelledby={labelId}>
      <div id={labelId} className="pb-2 text-base font-medium">
        Folder
      </div>
      <div
        className="flex min-h-12 items-center gap-2.5 rounded-button border border-line bg-surface px-3 py-2 text-base"
        data-testid="project-folder"
      >
        <IconFolder aria-hidden="true" className="shrink-0 text-text-2" />
        <div className="min-w-0" title={hidden ? undefined : (path ?? undefined)}>
          <div data-mask className="truncate">
            {dialogVisibleText(shown)}
          </div>
          <div className="text-sm text-text-2">{where}</div>
        </div>
      </div>
      <div className="mt-1 flex flex-col">
        {refused && !own && !inHome && proposed && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              setInHome(true)
              onChange()
            }}
            className={quiet}
          >
            Make it in your home folder instead
          </button>
        )}
        <PickFolder
          words={own ? 'Choose another folder' : 'Use a folder I already have'}
          disabled={disabled}
          onPick={setOwn}
        />
        {own && (
          <button type="button" disabled={disabled} onClick={() => setOwn(null)} className={quiet}>
            Make a new folder instead
          </button>
        )}
      </div>
    </fieldset>
  )
  return { path, field }
}
