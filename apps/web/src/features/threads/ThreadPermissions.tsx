import {
  otherAgent,
  projectOf,
  type ShownThreadPermissionsT,
  THREAD_PERMISSIONS_FEATURE,
  type ThreadPermissionsT,
  type ThreadT,
} from '@talos-app/protocol'
import { Check, Shield } from 'lucide-react'
import { type ReactNode, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useStore } from 'zustand'
import { useTalos } from '../../lib/client.ts'
import { cn } from '../../ui/cn.ts'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../ui/dialog.tsx'
import { IconChevron } from '../../ui/icons.tsx'
import { Button } from '../../ui/index.ts'
import { PHONE_QUERY, useMediaQuery } from '../settings/useMedia.ts'
import { useThreadSessionsController } from '../thread-sessions/store.ts'

const choices = [
  ['auto', 'Auto', 'Does everyday work on its own and asks you about anything risky.'],
  ['ask', 'Ask me', 'Checks with you before it changes anything.'],
  ['bypass', 'Bypass all', 'Asks almost nothing.'],
] as const

/** Only this connection's report of a running, changeable chat counts. `asleep`: it has none before the next message. */
function usePermissions(thread: ThreadT, watching: boolean) {
  const ctl = useThreadSessionsController()
  const hello = useTalos((s) =>
    watching &&
    s.connection === 'online' &&
    s.devicePinned &&
    s.presence.bridge_online &&
    s.relayFeatures.includes(THREAD_PERMISSIONS_FEATURE) &&
    !s.config?.settings_lock
      ? s.presence.features_at
      : null,
  )
  return useStore(ctl.store, ({ status, statusHello }) => {
    if (
      hello === null ||
      thread.archived ||
      (thread.session !== 'dedicated' && !projectOf(thread)) ||
      (thread.runtime && thread.runtime !== 'sdk') ||
      otherAgent(thread) ||
      statusHello !== hello ||
      !status?.supervisor_online
    )
      return
    const row = status.threads.find((t) => t.thread_id === thread.id)
    if (row?.runtime !== 'sdk') return
    const running = row.state === 'live' || row.state === 'busy'
    return (running && row.permissions) || (status.permissions && 'asleep') || undefined
  })
}

export function usePermissionMenu(
  thread: ThreadT,
  closeMenu: () => void,
  row?: { open: boolean; showCard: () => void },
  /** The menu's own row is gone when the choices close: gives the focus back to what opened the menu. */
  onCloseAutoFocus?: (e: Event) => void,
) {
  const [shown, setShown] = useState<{ id: string; choice: ShownThreadPermissionsT }>()
  const now = usePermissions(thread, !row || row.open || !!shown)
  const current = now === 'asleep' ? undefined : now
  if (shown && shown.id !== thread.id) setShown(undefined)
  const named = current && (choices.find(([mode]) => mode === current.mode)?.[1] ?? 'Accept edits')
  const label = named ?? 'Send a message first'
  const item = (className: string, menu = true, after?: ReactNode) =>
    now && (
      <button
        type="button"
        role={menu ? 'menuitem' : undefined}
        aria-haspopup="dialog"
        disabled={!current}
        className={cn(className, !current && 'text-text-2')}
        onClick={() => {
          if (!current) return
          setShown({ id: thread.id, choice: current })
          closeMenu()
        }}
      >
        {menu && <Shield size={18} strokeWidth={1.75} aria-hidden="true" />}
        Permissions
        <span className={cn('ml-auto text-text-2', !after && 'text-sm')}>{label}</span>
        {current && after}
      </button>
    )
  const dialog = shown && shown.id === thread.id && (
    <PermissionsDialog
      thread={thread}
      shown={shown.choice}
      current={current}
      onCloseAutoFocus={onCloseAutoFocus}
      close={(card) => {
        setShown(undefined)
        if (card) row?.showCard()
      }}
    />
  )
  return { available: !!now, item, dialog }
}

/** On a phone the three dots open the settings at once, so the row stands there; a computer has it in the thread's menu. */
export function PhonePermissions({ thread }: { thread: ThreadT }) {
  const nav = useNavigate()
  const phone = useMediaQuery(PHONE_QUERY)
  const showCard = () => nav(`/t/${encodeURIComponent(thread.id)}`)
  const { item, dialog } = usePermissionMenu(thread, () => {}, { open: phone, showCard })
  return (
    <>
      {phone &&
        item(
          'flex min-h-14 w-full items-center gap-1 border-b border-line/60 text-left text-base',
          false,
          <IconChevron width={16} height={16} aria-hidden="true" className="shrink-0 text-text-2" />,
        )}
      {dialog}
    </>
  )
}

function PermissionsDialog({
  thread,
  shown,
  current,
  onCloseAutoFocus,
  close,
}: {
  thread: ThreadT
  shown: ShownThreadPermissionsT
  current: ShownThreadPermissionsT | undefined
  onCloseAutoFocus: ((e: Event) => void) | undefined
  close: (card?: boolean) => void
}) {
  const ctl = useThreadSessionsController()
  const content = useRef<HTMLDivElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Auto only spares a project's own folder its cards (the bridge's no-card.ts): in another chat it would change nothing
  const offered = choices.filter(
    ([mode]) => mode !== 'auto' || current?.mode === 'auto' || projectOf(thread)?.since !== undefined,
  )
  const same = current?.session === shown.session && current.started === shown.started
  const choose = async (mode: ThreadPermissionsT['mode']) => {
    if (!same || busy || mode === current.mode) return
    setBusy(true)
    setError('')
    const result = await ctl.control(thread.id, 'permissions', { ...shown, mode })
    if (!content.current) return
    if (result.ok) close(mode !== 'ask')
    else {
      setError(result.text)
      setBusy(false)
    }
  }
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent ref={content} onCloseAutoFocus={onCloseAutoFocus}>
        <DialogTitle className="text-balance break-words">
          Permissions for <span data-mask>{thread.name}</span>
        </DialogTitle>
        <DialogDescription>This choice lasts until the chat stops or restarts.</DialogDescription>
        <div className="mt-4 flex flex-col gap-2">
          {offered.map(([mode, name, description]) => {
            const active = same && current.mode === mode
            return (
              <button
                key={mode}
                type="button"
                aria-pressed={active}
                disabled={!same || busy || active}
                onClick={() => void choose(mode)}
                className={cn(
                  'flex items-center gap-3 rounded-button border px-4 py-3 text-left text-sm',
                  active ? 'border-accent bg-accent/10' : 'border-line enabled:hover:bg-surface-2',
                )}
              >
                <span className="flex-1">
                  <span className="block font-semibold">{name}</span>
                  <span className="block text-balance text-text-2">{description}</span>
                </span>
                {active && <Check size={20} className="shrink-0 text-accent-text" aria-hidden="true" />}
              </button>
            )
          })}
        </div>
        {!busy && (!same || error) && (
          <p role="alert" className="mt-3 text-sm">
            {same ? error : 'This chat’s permissions are no longer available.'}
          </p>
        )}
        <div className="mt-4 flex items-center justify-end gap-3">
          {busy && (
            <span role="status" className="text-sm text-text-2">
              Sending…
            </span>
          )}
          <Button variant="outline" onClick={() => close()}>
            Close
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
