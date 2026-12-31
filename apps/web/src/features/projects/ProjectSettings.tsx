// A project's settings: who answers, its folder, notifications, and what it may look up. Each saves at once through the owner's signed
// thread change. Everything else a thread has (name, icon, tools, schedules, archive) is on the thread's full page, under "More".
import { projectOf, type ThreadT, tildePath } from '@talos-app/protocol'
import { type ReactNode, useId, useState } from 'react'
import { useNavigate } from 'react-router'
import { cn } from '../../ui/cn.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { IconChevron } from '../../ui/icons.tsx'
import { Switch } from '../../ui/index.ts'
import { Link } from '../../ui/link.tsx'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { folderName, useFolderInfo } from '../thread-sessions/folders.ts'
import { saveSessionOpts } from '../thread-sessions/OwnSession.tsx'
import { useThreadAgent } from '../thread-sessions/threadAgent.ts'
import { NotifyField } from '../threads/manage/ThreadFields.tsx'
import { useThreadForm } from '../threads/manage/useThreadForm.ts'
import { allSettingsPath } from '../threads/overview/paths.ts'
import { PhonePermissions } from '../threads/ThreadPermissions.tsx'
import { NOTIFY_SHORT } from '../threads/threadMeta.ts'
import { useAgentName } from '../threads/useThreads.ts'
import { PickFolder } from './ProjectFolder.tsx'
import { ProjectScreen } from './ProjectScreen.tsx'

const line = 'border-b border-line/60'

/** One row that opens what is under it. */
function OpenRow({ label, value, children }: { label: string; value: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  return (
    <div className={line}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-14 w-full items-center justify-between gap-4 text-left text-base"
      >
        <span className="shrink-0">{label}</span>
        <span className="flex min-w-0 items-center gap-1 text-text-2">
          <span className="truncate">{value}</span>
          <IconChevron width={16} height={16} aria-hidden="true" className={cn('shrink-0', open && 'rotate-90')} />
        </span>
      </button>
      <div id={id} hidden={!open} className="pb-4">
        {open && children}
      </div>
    </div>
  )
}

function SwitchRow({
  label,
  note,
  checked,
  disabled,
  onChange,
}: {
  label: string
  note: string
  checked: boolean
  disabled: boolean
  onChange: (on: boolean) => void
}) {
  const id = useId()
  return (
    <div className={cn('flex items-center justify-between gap-4 py-4', line)}>
      <div className="min-w-0">
        <label htmlFor={id} className="text-base">
          {label}
        </label>
        <p id={`${id}-note`} className="m-0 mt-0.5 text-sm text-text-2">
          {note}
        </p>
      </div>
      <Switch
        id={id}
        aria-describedby={`${id}-note`}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        className="shrink-0"
      />
    </div>
  )
}

export function ProjectSettings({ thread }: { thread: ThreadT }) {
  const nav = useNavigate()
  const agent = useAgentName()
  const other = useThreadAgent(thread.id)
  const answers = other?.name ?? 'Claude'
  const form = useThreadForm(thread)
  const { macOnline, busy, err, apply } = form
  const { home } = useFolderInfo()
  const [more, setMore] = useState(false)
  const may = projectOf(thread)
  const cwd = thread.session_opts?.cwd ?? ''
  const locked = !macOnline || busy
  const save = (change: Partial<NonNullable<ThreadT['session_opts']>>) => void saveSessionOpts(apply, thread.id, change)
  return (
    <ProjectScreen
      privateTitle
      title={thread.name}
      testId="project-settings"
      onBack={() => nav(`/t/${encodeURIComponent(thread.id)}`)}
    >
      <div className="-mt-2 flex items-center gap-3 pb-3">
        <ThreadIcon id={thread.id} icon={thread.icon} color={thread.color} size={44} />
        <div className="min-w-0">
          <div data-mask className="truncate text-base font-semibold">
            {thread.name}
          </div>
          <div className="text-sm text-text-2">Project thread</div>
        </div>
      </div>
      <div className={cn('flex min-h-14 items-center justify-between gap-4 text-base', line)}>
        <span>Who answers</span>
        <span className="text-text-2">{answers}</span>
      </div>
      <PhonePermissions thread={thread} />
      <OpenRow label="Folder" value={cwd ? <span data-mask>{folderName(cwd)}</span> : 'None yet'}>
        {cwd && (
          <p data-mask className="m-0 break-words text-sm">
            {tildePath(cwd, home ?? '')}
          </p>
        )}
        <p className="m-0 pt-1 text-sm text-text-2">
          In another folder {answers} starts fresh. Your messages stay, and the files stay where they are.
        </p>
        <PickFolder words="Use another folder" disabled={locked} onPick={(path) => save({ cwd: path })} />
      </OpenRow>
      <OpenRow label="Notifications" value={NOTIFY_SHORT[thread.notify]}>
        <NotifyField form={form} named />
      </OpenRow>
      <SwitchRow
        label={`May look things up in ${agent}’s memory`}
        note={`It can ask ${agent}’s memory. You can turn it off. Personal notes stay out of it.`}
        checked={may?.lookup === true}
        disabled={locked}
        onChange={(memory_lookup) => save({ memory_lookup })}
      />
      <button
        type="button"
        aria-expanded={more}
        onClick={() => setMore((m) => !m)}
        className="mt-2 flex min-h-11 items-center gap-1 text-base text-text-2 hover:text-text"
      >
        More
        <IconChevron width={16} height={16} aria-hidden="true" className={more ? '-rotate-90' : 'rotate-90'} />
      </button>
      {more && (
        <>
          {(!other || other.agent_folder) && (
            <SwitchRow
              label={`May open ${agent}’s folder`}
              note={`For work that needs ${agent}’s files; your notes are there too. While this is off, the folder is closed to this project’s file tools and commands. Some tools, such as Homebrew, also need this.`}
              checked={may?.agentFolder === true}
              disabled={locked}
              onChange={(agent_folder) => save({ agent_folder })}
            />
          )}
          <Link
            to={allSettingsPath(thread.id)}
            className="flex min-h-14 items-center justify-between gap-4 text-base text-text"
          >
            Name, icon, archive and the rest
            <IconChevron width={16} height={16} aria-hidden="true" className="shrink-0 text-text-2" />
          </Link>
        </>
      )}
      {!macOnline && <p className="m-0 pt-2 text-sm text-text-2">Changes need your Mac online.</p>}
      {err && <FailureNote said={err} className="m-0 pt-2 text-sm text-danger" />}
    </ProjectScreen>
  )
}
