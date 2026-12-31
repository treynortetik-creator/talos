// Settings sections owned by WP6: Account, Notifications, Appearance (8.5). Connection moved into Health.

import {
  type GreekTile,
  PHONE_NEEDS_SERVER,
  PHONE_SERVER_BUTTON,
  PHONE_SERVER_PAGE,
  PUSH_TEXT_DEFAULT,
  type RouteRes,
  SWITCH_NAMES,
} from '@talos-app/protocol'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { useConnectionMeta } from '../../lib/connectionMeta.ts'
import { deleteDeviceKey } from '../../lib/deviceKey.ts'
import { type Failure, failure } from '../../lib/failure.ts'
import { capital, phoneLinkStep } from '../../lib/hostWords.ts'
import { createHttp, HttpError, sessionOver } from '../../lib/http.ts'
import { detectShell } from '../../lib/native/detect.ts'
import { type MacNotifyPermission, useMacNotifyPermission } from '../../lib/native/notifyPermission.ts'
import { isNativeShell } from '../../lib/native.ts'
import { onIphone } from '../../lib/onIphone.ts'
import { setOriginalPhotos, useOriginalPhotos } from '../../lib/originalPhotos.ts'
import { onOwnServer } from '../../lib/ownServer.ts'
import { getPlatform, setChatSounds, useChatSounds } from '../../lib/platform.ts'
import { setPrivateDetailsHidden, usePrivateDetailsHidden } from '../../lib/privateDetails.ts'
import { useStorage } from '../../lib/storageContext.tsx'
import {
  CODE_FONTS,
  CODE_SIZES,
  type CodeFont,
  resetCodeType,
  setCodeFont,
  setCodeSize,
  setTextSize,
  setTheme,
  type TextSize,
  type ThemeChoice,
  useCodeType,
  useTextSize,
  useTheme,
} from '../../lib/theme.ts'
import { buttonVariants } from '../../ui/button.tsx'
import { cn } from '../../ui/cn.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { GreekIcon } from '../../ui/GreekIcon.tsx'
import { setIconTile, useIconTile } from '../../ui/greekIcons.ts'
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle, Input, Switch } from '../../ui/index.ts'
import { lazyPage, loadingPanel } from '../../ui/lazyPanel.tsx'
import { Link } from '../../ui/link.tsx'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { setSeasonalLooks, useSeasonalLooks } from '../../ui/useMascotLook.ts'
import { clearLocalData, useSession } from '../auth/session.ts'
import type { SettingsSectionProps } from '../contracts.ts'
import { useConnections } from '../integrations/data.ts'
import { FollowRow } from '../pwa/FollowRow.tsx'
import { NativePushRow } from '../pwa/NativePushRow.tsx'
import { disablePush, enablePush, resubscribeOnOpen, sendTestPush, usePushState } from '../pwa/push.ts'
import { knownRefusal, patchFailure, SAVE_FAILED } from '../threads/manage/useThreadPatch.ts'
import { ThreadName } from '../threads/ThreadName.tsx'
import { NOTIFY_LABEL } from '../threads/threadMeta.ts'
import { useAgentName } from '../threads/useThreads.ts'
import { AlwaysAllowedSection } from './AlwaysAllowedSection.tsx'
import { ChatWidthRow } from './ChatWidthRow.tsx'
import { PausedConnections, RemovalConnections } from './DeviceConnections.tsx'
import { DeviceRow } from './DeviceRow.tsx'
import { ExtraLockSwitch } from './ExtraLockSwitch.tsx'
import { RestoreDeviceDefaults } from './RestoreDeviceDefaults.tsx'
import { SavedKeysSection } from './SavedKeysSection.tsx'
import { SettingsLockSwitch } from './SettingsLockSwitch.tsx'
import { SwitchMacRow } from './SwitchMacRow.tsx'
import { ThemePicker } from './ThemePicker.tsx'
import { TrustModeSwitch } from './TrustModeSwitch.tsx'
import { PHONE_QUERY, useMediaQuery } from './useMedia.ts'

// the Look row is its own small chunk: most people never open Appearance
const LookRow = lazyPage(async () => (await import('../look/LookRow.tsx')).LookRow, loadingPanel)

const http = createHttp()
const FAKE = import.meta.env.VITE_FAKE === '1'
type Device = RouteRes<'devicesList'>[number]

const H = ({ children }: { children: React.ReactNode }) => (
  <h2 className="m-0 mb-3 font-display text-xl font-semibold">{children}</h2>
)
const Row = ({ children }: { children: React.ReactNode }) => (
  <div className="flex min-h-11 items-center justify-between gap-3 border-b border-line py-2">{children}</div>
)

// Revoking a device ends its device key and its sessions. A passkey is a separate thing: when another device signs in with the
// same one (a synced keychain), it stays valid for everyone who can unlock it.
const SHARED_PASSKEY_BEFORE =
  'This device shares its passkey with another device of yours. Removing the device does not remove that passkey: it keeps working for the other device, and for anyone who can unlock it. To remove the passkey, remove every device that uses it, then set them up again.'
const SHARED_PASSKEY_AFTER =
  'Removed. Its passkey is shared with another device and still works. To remove the passkey, remove every device that uses it, then set them up again.'
const SIGN_OUT_ALL_REFUSED = 'Your other devices are still signed in. Do this from the Mac.'

// ---- Account ------------------------------------------------------------------------------------------------------
export function ApprovalsSection() {
  return (
    <section aria-label="Approvals" className="flex flex-col gap-4">
      <h2 className="m-0 font-display text-xl font-semibold">Approvals</h2>
      <div>
        <h3 className="m-0 mb-1 text-base font-medium">Fewer questions</h3>
        <TrustModeSwitch />
      </div>
      <SettingsLockSwitch />
      <ExtraLockSwitch />
      <AlwaysAllowedSection />
      <SavedKeysSection />
    </section>
  )
}

export function AccountSection(_props: SettingsSectionProps) {
  const client = useTalosClient()
  const connections = useConnections()
  const nav = useNavigate()
  const agent = useAgentName()
  // The device the relay attached to THIS session, not the key stored in the browser and never a name: it is what the
  // relay itself will act on (a revoke of this id ends this session).
  const myId = useSession((s) => s.me?.device_id ?? null)
  // Only for what must never be skipped: when the relay names no device (an older relay, or a cached `me` from before it
  // did), revoking the row that holds this browser's own key still confirms and signs this browser out. The "This device"
  // marker keeps using the relay's answer alone.
  const localId = useTalos((s) => s.deviceId)
  // The outbox can also hold a message queued by another tab since this one connected.
  const [stored, setStored] = useState(false)
  const queued = useConnectionMeta((s) => s.queuedIds.length > 0)
  const waiting = useTalos((s) => Object.keys(s.waitingFiles ?? {}).length > 0) || queued || stored
  const selfId = myId ?? localId
  const storage = useStorage()
  useEffect(() => {
    if (queued) return
    let gone = false
    void storage.all<{ kind?: string }>('outbox').then(
      (rows) => {
        if (!gone) setStored(rows.some((row) => row.kind === 'message'))
      },
      () => {
        if (!gone) setStored(true)
      },
    )
    return () => {
      gone = true
    }
  }, [storage, queued])
  const [loadFailed, setLoadFailed] = useState(false)
  const listRequest = useRef(0)
  const [devices, setDevices] = useState<Device[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  // The one confirmation open at a time: revoking THIS device, or signing out of every device.
  const [confirm, setConfirm] = useState<
    | { kind: 'revoke-self'; device: Device }
    | { kind: 'revoke-other'; device: Device }
    | { kind: 'sign-out-all' }
    | { kind: 'sign-out-here' }
    | null
  >(null)
  // Shown after a revoke of a device whose passkey other devices still use: the passkey itself stays valid.
  const [sharedNotice, setSharedNotice] = useState(false)
  // The button that opened the confirmation: focus goes back to it when the dialog closes (the dialog has no trigger element).
  const opener = useRef<HTMLElement | null>(null)
  const load = useCallback(async () => {
    if (FAKE) {
      setDevices([])
      return
    }
    const request = ++listRequest.current
    setLoadFailed(false)
    try {
      const list = await http.get<Device[]>('/api/devices')
      if (request === listRequest.current) setDevices(list)
    } catch {
      if (request === listRequest.current) setLoadFailed(true)
    }
  }, [])
  useEffect(() => {
    void load()
    return () => {
      listRequest.current++
    }
  }, [load])
  useEffect(() => {
    if (!loadFailed) return
    const retry = () => void load()
    window.addEventListener('online', retry)
    return () => window.removeEventListener('online', retry)
  }, [loadFailed, load])
  // A link to /settings/account#devices lands on the list: once per link, after it has loaded (or failed), not on every refresh.
  const { hash } = useLocation()
  const devicesBlock = useRef<HTMLDivElement | null>(null)
  // After another device is removed its row loses its button, so focus goes to the list's heading instead of the page body.
  const devicesHeading = useRef<HTMLHeadingElement | null>(null)
  const scrolled = useRef(false)
  const settled = devices !== null || loadFailed || err !== null
  useEffect(() => {
    if (hash !== '#devices') {
      scrolled.current = false // a later #devices link lands again
      return
    }
    if (!settled || scrolled.current) return
    scrolled.current = true
    const calm = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
    devicesBlock.current?.scrollIntoView({ block: 'start', behavior: calm ? 'auto' : 'smooth' })
  }, [hash, settled])

  /** This device is signed out for good: stop the client, empty what it cached, go to the sign-in page (audit D21). */
  const leaveThisDevice = async (opts: { dropDeviceKey: boolean }) => {
    client.close()
    // This browser stops taking Talos pushes: the relay keeps web-push subscriptions apart from sessions, so without this
    // a signed-out browser keeps showing notifications.
    await getPlatform()
      .push.unsubscribe()
      .catch(() => {})
    // A failed wipe must not keep the owner on a screen that looks signed in; the cache is rewritten at the next sign-in.
    await clearLocalData(storage).catch(() => {})
    if (opts.dropDeviceKey) await deleteDeviceKey(storage).catch(() => {})
    useSession.getState().setAnon()
    nav('/login')
  }
  const revoke = async (d: Device) => {
    setErr(null)
    // The sheet closing hands focus back to the opener; the removed row loses that button, so it goes to the heading.
    if (d.id !== selfId) opener.current = devicesHeading.current
    setConfirm(null)
    setSharedNotice(false)
    try {
      // nothing else to confirm (owner ruling 2026-11-14): the sheet above is the check for this device or a shared one
      await http.json('POST', `/api/devices/${d.id}/revoke`, {})
    } catch {
      setErr('Talos couldn’t confirm removal. Check the device list before trying again.')
      return
    }
    // Revoking this very device ends its session at the relay: leave, and drop the key the relay will never accept again.
    if (d.id === selfId) return void (await leaveThisDevice({ dropDeviceKey: true }))
    setSharedNotice(d.shared_passkey === true)
    connections.reload()
    await load()
    devicesHeading.current?.focus()
  }
  // An already-ended session (the relay's 401) is what sign-out wants anyway; any other failure means the relay still has it.
  const signOut = async (path: '/api/auth/logout' | '/api/auth/logout-all') => {
    setErr(null)
    setConfirm(null)
    try {
      if (!FAKE) {
        await http.json('POST', path)
      }
    } catch (e) {
      // "Everywhere" is for devices the Mac has confirmed. A device still waiting for the Mac stays signed in, and is told so.
      if (path === '/api/auth/logout-all' && e instanceof HttpError && e.status === 403) {
        setErr(SIGN_OUT_ALL_REFUSED)
        return
      }
      if (!(e instanceof HttpError && sessionOver(e.status, e.body))) {
        setErr("Couldn't sign out. Check your connection and try again.")
        return
      }
    }
    await leaveThisDevice({ dropDeviceKey: false })
  }
  return (
    <section aria-labelledby="acct" className="flex flex-col gap-4">
      <SwitchMacRow />
      <div id="devices" ref={devicesBlock} className="scroll-mt-4">
        <h2 id="acct" ref={devicesHeading} tabIndex={-1} className="m-0 mb-3 font-display text-xl font-semibold">
          Your devices
        </h2>
        {loadFailed && (
          <div>
            <p role="alert" className="m-0 text-danger">
              Couldn't load your devices.
            </p>
            <Button variant="ghost" onClick={() => void load()}>
              Retry
            </Button>
          </div>
        )}
        {devices === null && !loadFailed && !err && <p className="m-0 text-text-2">Loading…</p>}
        {err && (
          <p role="alert" className="m-0 text-danger">
            {err}
          </p>
        )}
        {sharedNotice && (
          <p role="status" className="m-0 text-text-2">
            {SHARED_PASSKEY_AFTER}
          </p>
        )}
        <PausedConnections connections={connections} />
        {devices?.length === 0 && (
          <p className="m-0 text-text-2">{FAKE ? 'This is a demo device.' : 'No devices yet.'}</p>
        )}
        <ul className="m-0 list-none p-0">
          {devices?.map((d) => (
            <li key={d.id}>
              <DeviceRow
                device={d}
                isThisDevice={d.id === myId}
                onRevoke={(e) => {
                  opener.current = e.currentTarget
                  connections.reload()
                  return d.id === selfId
                    ? setConfirm({ kind: 'revoke-self', device: d })
                    : setConfirm({ kind: 'revoke-other', device: d }) // a revoke can't be undone: always the sheet
                }}
              />
            </li>
          ))}
        </ul>
      </div>
      <div id="connect-phone">
        <h3 className="m-0 mb-1 text-base font-medium">Connect a phone</h3>
        <p className="m-0 text-text-2">
          {onOwnServer() ? (
            <>
              {PHONE_NEEDS_SERVER}{' '}
              <Link to={PHONE_SERVER_PAGE} className="text-accent-text underline">
                {PHONE_SERVER_BUTTON}
              </Link>
            </>
          ) : (
            <>
              {capital(phoneLinkStep())}, then open the setup link it shows on the new device. {agent} asks you to
              confirm the device on your Mac before it can send anything.
            </>
          )}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          id="sign-out-device"
          variant="outline"
          // On the iPhone app a signed-out phone can only come back through a new setup link from the Mac, so it asks first (U10)
          onClick={(e) => {
            opener.current = e.currentTarget
            if (onIphone() || waiting) setConfirm({ kind: 'sign-out-here' })
            else void signOut('/api/auth/logout')
          }}
        >
          Sign out of this device
        </Button>
        <Button
          id="sign-out-all"
          variant="outline"
          onClick={(e) => {
            opener.current = e.currentTarget
            setConfirm({ kind: 'sign-out-all' })
          }}
        >
          Sign out everywhere
        </Button>
      </div>
      <Dialog open={confirm !== null} onOpenChange={(o) => !o && setConfirm(null)}>
        <DialogContent
          aria-describedby="acct-confirm-desc"
          onCloseAutoFocus={(e) => {
            e.preventDefault()
            opener.current?.focus()
          }}
        >
          <DialogTitle className="break-words text-lg font-medium text-text">
            {confirm?.kind === 'revoke-self'
              ? 'Remove this device?'
              : confirm?.kind === 'revoke-other'
                ? `Remove ${confirm.device.name}?`
                : confirm?.kind === 'sign-out-here'
                  ? 'Sign out of this device?'
                  : 'Sign out everywhere?'}
          </DialogTitle>
          <DialogDescription id="acct-confirm-desc" className="mt-2 space-y-2 text-sm text-text-2">
            {waiting && confirm?.kind !== 'revoke-other' && (
              <span className="block">Signing out removes waiting messages and their files from this device.</span>
            )}
            {confirm?.kind === 'revoke-other' ? (
              <>
                <span className="block">It is signed out and stops getting notifications.</span>
                {confirm.device.shared_passkey && <span className="block">{SHARED_PASSKEY_BEFORE}</span>}
                <span className="block">
                  To use it again, {phoneLinkStep()} to get a new link, and open it on that device.
                </span>
              </>
            ) : confirm?.kind === 'revoke-self' ? (
              <>
                <span className="block break-words">
                  You are on this device right now. Removing “{confirm.device.name}” signs you out here.
                </span>
                {confirm.device.shared_passkey && <span className="block">{SHARED_PASSKEY_BEFORE}</span>}
                <span className="block">To use it again, {phoneLinkStep()} to get a new link, and open it here.</span>
              </>
            ) : confirm?.kind === 'sign-out-here' ? (
              !onIphone() ? (
                <span className="block">You’ll need to sign in again to use this device.</span>
              ) : (
                <>
                  <span className="block">This signs this iPhone out and turns off its notifications.</span>
                  <span className="block">
                    To sign back in you need a new setup link: {phoneLinkStep()} to get one. Nothing is deleted from
                    your Mac.
                  </span>
                </>
              )
            ) : (
              <>
                <span className="block">
                  This signs out every phone, browser and Mac app you have set up, and turns off their notifications.
                </span>
                <span className="block">
                  Browsers sign back in with your passkey. The iPhone and Mac apps need a new setup link:{' '}
                  {phoneLinkStep()} to get one. Nothing is deleted from your Mac.
                </span>
              </>
            )}
            {confirm && 'device' in confirm && (
              <RemovalConnections deviceId={confirm.device.id} connections={connections} />
            )}
          </DialogDescription>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                if (confirm?.kind === 'revoke-self' || confirm?.kind === 'revoke-other') void revoke(confirm.device)
                else if (confirm?.kind === 'sign-out-here') void signOut('/api/auth/logout')
                else void signOut('/api/auth/logout-all')
              }}
            >
              {confirm?.kind === 'sign-out-all'
                ? 'Sign out everywhere'
                : confirm?.kind === 'sign-out-here'
                  ? 'Sign out'
                  : confirm?.kind === 'revoke-other'
                    ? `Remove ${confirm.device.name}`
                    : 'Remove this device'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  )
}

// ---- Notifications ------------------------------------------------------------------------------------------------
type NoteAt = 'master' | 'quiet' | 'names' | 'text' | 'push'

/**
 * A failed save in plain words. The Mac's own reason matters only where it changes what to do next: its settings file must be
 * repaired there first. Otherwise a refusal of one of these switches is nothing the owner can act on but by trying again.
 */
function saveFailed(e: unknown): Failure {
  if (!(e instanceof TalosClientError)) return failure(e, SAVE_FAILED)
  if (e.code === 'bad_frame') return failure(e, knownRefusal(e.message) ?? SAVE_FAILED)
  return patchFailure(e)
}

/** The Talos server took the change and keeps it for the Mac, which has not answered yet: nothing has failed. */
const stillOnItsWay = (e: unknown) => e instanceof TalosClientError && e.code === 'mac_offline'

export function NotificationsSection({ readOnly }: SettingsSectionProps) {
  const client = useTalosClient()
  const config = useTalos((s) => s.config)
  const threads = useTalos((s) => s.threads)
  const sounds = useChatSounds()
  const push = usePushState()
  const install = getPlatform().installState()
  const ios = getPlatform().isIos()
  const inShell = isNativeShell()
  const onMac = detectShell() === 'desktop'
  const macPermission = useMacNotifyPermission()
  // A note is shown under the control it is about: a section-wide note at the bottom was off-screen on a phone, so a refused
  // switch looked like a tap that did nothing.
  const [note, setNote] = useState<({ at: NoteAt; bad?: boolean } & Failure) | null>(null)
  // The saves still waiting for the Mac, by control: a waiting control is dimmed and says it is busy. It is never disabled:
  // a disabled control drops keyboard focus.
  const [waiting, setWaiting] = useState<readonly NoteAt[]>([])
  const busy = (at: NoteAt) => waiting.includes(at)
  // The choice made in "Show thread names" while it is not saved yet. The box shows it, so a newer one never vanishes.
  const [namesChoice, setNamesChoice] = useState<string | null>(null)
  const namesWanted = useRef<string | null>(null)
  useEffect(() => {
    void resubscribeOnOpen()
  }, [])
  const patch = async (p: Record<string, unknown>, at: NoteAt) => {
    setNote(null)
    setWaiting((w) => [...w, at])
    try {
      await client.patchConfig(p)
      return true
    } catch (e) {
      setNote({ at, ...saveFailed(e), bad: !stillOnItsWay(e) })
      return false
    } finally {
      // one entry, not every one: two quiet-hours saves can overlap
      setWaiting((w) => w.filter((_, i) => i !== w.indexOf(at)))
    }
  }
  // A choice made while one is being saved goes out when that one settles (only the newest): two at once would be signed
  // against the same revision, and the Mac would refuse the second.
  const chooseNames = async (choice: string) => {
    const saving = namesWanted.current !== null
    namesWanted.current = choice
    setNamesChoice(choice)
    if (saving) return
    let sent: string
    do {
      sent = namesWanted.current
      await patch({ notifications: { show_thread_names: sent } }, 'names')
    } while (namesWanted.current !== sent)
    namesWanted.current = null
    setNamesChoice(null)
  }
  const noteFor = (at: NoteAt) =>
    note?.at === at ? (
      <FailureNote
        said={note}
        role={note.bad ? 'alert' : 'status'}
        data-testid="notifications-note"
        className={note.bad ? 'm-0 text-sm text-danger' : 'm-0 text-sm text-text-2'}
      />
    ) : null
  return (
    <section aria-labelledby="notif" className="flex flex-col gap-3">
      <H>
        <span id="notif">Notifications</span>
      </H>
      <Row>
        <span>
          <label htmlFor="chat-sounds" className="block">
            Chat sounds
          </label>
          <span className="block text-xs text-text-2">
            On this device. A tap when you send and a pluck when Talos replies in your open thread.
          </span>
        </span>
        <Switch id="chat-sounds" checked={sounds} onCheckedChange={setChatSounds} />
      </Row>
      {ios && !inShell && install !== 'installed' && (
        <p className="m-0 rounded-card border border-line bg-surface p-3 text-sm">
          On iPhone, notifications work from the Home Screen app. Tap Share, then Add to Home Screen, and open it from
          there.
        </p>
      )}
      <Row>
        <span className="min-w-0">
          <label htmlFor="master" className="block">
            {SWITCH_NAMES['notifications.master']}
          </label>
          <span className="block text-xs text-text-2">
            One switch for every device. Alarms about your Mac or the server still come through.
          </span>
        </span>
        <Switch
          id="master"
          checked={config?.notifications.master ?? true}
          disabled={readOnly || !config}
          aria-busy={busy('master')}
          onCheckedChange={(v) => !busy('master') && void patch({ notifications: { master: v } }, 'master')}
        />
      </Row>
      {noteFor('master')}
      <QuietWindow readOnly={readOnly} saving={busy('quiet')} onPatch={(p) => patch(p, 'quiet')} />
      {noteFor('quiet')}
      <div>
        <h3 className="m-0 mb-1 text-base font-medium">Per thread</h3>
        <p className="m-0 mb-2 text-sm text-text-2">Set in each thread's settings. Tap a thread to change it there.</p>
        <ul className="m-0 list-none p-0" data-testid="notify-summary">
          {threads
            .filter((t) => !t.archived)
            .map((t) => (
              <li key={t.id}>
                <Link
                  to={`/t/${t.id}/overview?settings=1`}
                  className="flex min-h-11 items-center justify-between gap-3 border-b border-line py-2"
                >
                  <span className="min-w-0 truncate">
                    <ThreadIcon id={t.id} icon={t.icon} color={t.color} size={20} className="mr-1 align-text-bottom" />
                    <ThreadName thread={t} />
                  </span>
                  <span className="shrink-0 text-sm text-text-2">
                    {NOTIFY_LABEL[t.notify]}
                    <span className="sr-only">. Open this thread's settings to change it.</span>
                  </span>
                </Link>
              </li>
            ))}
        </ul>
      </div>
      <Row>
        <span className="min-w-0">
          <label htmlFor="names" className="block">
            Show thread names
          </label>
          <span className="block text-xs text-text-2">On all your devices.</span>
        </span>
        <select
          id="names"
          value={namesChoice ?? config?.notifications.show_thread_names ?? 'fixed_only'}
          disabled={readOnly || !config}
          aria-busy={busy('names')}
          onChange={(e) => void chooseNames(e.target.value)}
          className="min-h-11 rounded-button border border-line bg-surface px-2 disabled:opacity-50 aria-busy:cursor-progress aria-busy:opacity-50"
        >
          <option value="fixed_only">Main threads</option>
          <option value="all">All threads</option>
          <option value="none">Never</option>
        </select>
      </Row>
      {noteFor('names')}
      {!inShell && !onOwnServer() && (
        <p className="m-0 text-xs text-text-2">
          This setting applies to browser notifications and iPhone message previews. Without a preview, the iPhone app
          names only General and Inbox.
        </p>
      )}
      {!onOwnServer() && (
        <Row>
          <span className="min-w-0">
            <label htmlFor="message-text" className="block">
              Show message text in browser notifications
            </label>
            <span className="block text-xs text-text-2">
              On all your devices, and on by default: browser and Home Screen notifications show up to 80 characters of
              a reply (passwords, keys and link codes are hidden). Turned off, they can still name the thread and say
              whether the work finished, failed or needs you. The iPhone app has its own switch, also on by default.
            </span>
          </span>
          <Switch
            id="message-text"
            checked={config?.notifications.web_message_text ?? PUSH_TEXT_DEFAULT}
            disabled={readOnly || !config}
            aria-busy={busy('text')}
            onCheckedChange={(v) => !busy('text') && void patch({ notifications: { web_message_text: v } }, 'text')}
          />
        </Row>
      )}
      {noteFor('text')}
      {inShell ? (
        <>
          <NativePushRow />
          <FollowRow names={namesChoice ?? config?.notifications.show_thread_names ?? 'fixed_only'} />
        </>
      ) : onMac ? (
        <MacBannersRow permission={macPermission} />
      ) : (
        <div id="push-device" className="flex flex-col gap-2">
          <h3 className="m-0 text-base font-medium">Push on this device</h3>
          <p className="m-0 text-text-2" data-testid="push-status">
            {push.permission === 'granted'
              ? push.off
                ? 'Off'
                : push.refreshFailed
                  ? 'Unavailable'
                  : 'On'
              : push.permission === 'denied'
                ? 'Blocked. Turn notifications back on in your device settings for this app.'
                : push.permission === 'unsupported'
                  ? 'Not supported here.'
                  : 'Off'}
          </p>
          {(push.permission === 'default' || (push.permission === 'granted' && push.off)) && (
            <Button onClick={() => void enablePush()} disabled={push.busy} className="self-start">
              Turn on notifications
            </Button>
          )}
          {push.permission === 'granted' && !push.off && (
            <div className="flex flex-wrap gap-2">
              {push.refreshFailed ? (
                <Button variant="outline" disabled={push.busy} onClick={() => void resubscribeOnOpen()}>
                  Retry notifications
                </Button>
              ) : (
                <Button
                  variant="outline"
                  onClick={async () => {
                    const sent = await sendTestPush()
                    setNote({
                      at: 'push',
                      bad: !sent,
                      text: sent
                        ? 'Test sent to this browser. Tests skip chat rules and quiet hours.'
                        : "Couldn't confirm the test for this browser. Turn notifications off and back on, then try again.",
                    })
                  }}
                >
                  Send a test notification
                </Button>
              )}
              <Button variant="outline" disabled={push.busy} onClick={() => void disablePush()}>
                Turn off
              </Button>
            </div>
          )}
          {push.message && <p className="m-0 text-sm text-text-2">{push.message}</p>}
          {noteFor('push')}
        </div>
      )}
    </section>
  )
}

/**
 * Quiet hours (moved here from Settings -> Agent). Saves at once. They hold back pushes and Mac alerts between the two
 * times, in the timezone set under Agent.
 */
function QuietWindow({
  readOnly,
  saving,
  onPatch,
}: {
  readOnly: boolean
  /** A change to quiet hours is waiting for the Mac. */
  saving: boolean
  onPatch: (p: Record<string, unknown>) => Promise<boolean>
}) {
  const quiet = useTalos((s) => s.config?.quiet_window ?? null)
  const zone = useTalos((s) => s.config?.timezone ?? 'UTC')
  const ready = useTalos((s) => s.config !== null)
  const [times, setTimes] = useState<{ start?: string; end?: string } | null>(null)
  const [issue, setIssue] = useState<string | null>(null)
  const start = times?.start ?? quiet?.start ?? '22:00'
  const end = times?.end ?? quiet?.end ?? '07:00'
  // Typing only edits the draft. A time is saved when the box is left (or Enter is pressed), never per keystroke:
  // every patch is signed against the revision on screen, so patches fired mid-typing would refuse each other and an
  // in-between value could be the one that stays. Saves also run one after another.
  const chain = useRef<Promise<unknown>>(Promise.resolve())
  const latest = useRef(0)
  const inFlight = useRef('')
  const commit = (edits: { start?: string; end?: string }) => {
    // Only the fields the owner edited are theirs; the other follows the saved window as it is now.
    const next = { start: edits.start ?? quiet?.start ?? '22:00', end: edits.end ?? quiet?.end ?? '07:00' }
    const valid = /^([01]\d|2[0-3]):[0-5]\d$/
    if (!valid.test(next.start) || !valid.test(next.end)) {
      setTimes(null)
      return setIssue(null)
    }
    if (next.start === next.end) return setIssue('Start and end must differ.')
    if (!inFlight.current && next.start === quiet?.start && next.end === quiet?.end) {
      setTimes(null)
      return setIssue(null)
    }
    setIssue(null)
    const key = `${next.start}-${next.end}`
    if (inFlight.current === key) return // Enter, then the blur that follows it: one save
    inFlight.current = key
    const mine = ++latest.current
    chain.current = chain.current.then(async () => {
      await onPatch({ quiet_window: next })
      // saved: follow the config again. Refused: go back to the saved times, never keep showing the unsaved ones.
      // Only if the boxes still show what was sent: a time typed since the save began stays, and is saved when left.
      if (mine === latest.current) {
        inFlight.current = ''
        setTimes((cur) =>
          cur && ((cur.start ?? next.start) !== next.start || (cur.end ?? next.end) !== next.end) ? cur : null,
        )
      }
      // refused: the note under quiet hours says why (one message, from the section's patch)
    })
  }
  const leave = () => times && commit(times)
  // A second tap while the first one waits would send the same change again. A tap while a time is being saved still counts:
  // leaving the box is what started that save.
  const turning = useRef(false)
  const turn = async (on: boolean) => {
    if (turning.current) return
    turning.current = true
    setIssue(null)
    setTimes(null)
    await onPatch({ quiet_window: on ? { start, end } : null }) // refused: the note under quiet hours says why
    turning.current = false
  }
  return (
    <div className="flex flex-col gap-2" data-testid="quiet-window">
      <Row>
        <span className="min-w-0">
          <label htmlFor="quiet-on" className="block">
            Quiet hours
          </label>
          <span className="block text-xs text-text-2">
            On all your devices. Holds back pushes and Mac alerts between these times ({zone}).
            <Link
              to="/settings/agent-threads?section=agent"
              className="flex min-h-11 w-fit items-center text-accent-text underline"
            >
              Change timezone
            </Link>
          </span>
        </span>
        <Switch
          id="quiet-on"
          checked={quiet !== null}
          disabled={readOnly || !ready}
          aria-busy={saving}
          onCheckedChange={(v) => void turn(v)}
        />
      </Row>
      {quiet !== null && (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="time"
            className="min-w-0 flex-1 basis-36"
            aria-label="Quiet hours start"
            disabled={readOnly}
            value={start}
            onChange={(e) => setTimes({ ...times, start: e.target.value })}
            onBlur={leave}
            onKeyDown={(e) => e.key === 'Enter' && leave()}
          />
          <span className="text-text-2">to</span>
          <Input
            type="time"
            className="min-w-0 flex-1 basis-36"
            aria-label="Quiet hours end"
            disabled={readOnly}
            value={end}
            onChange={(e) => setTimes({ ...times, end: e.target.value })}
            onBlur={leave}
            onKeyDown={(e) => e.key === 'Enter' && leave()}
          />
        </div>
      )}
      {issue && (
        <p role="alert" className="m-0 text-sm text-danger">
          {issue}
        </p>
      )}
    </div>
  )
}

const MAC_PERMISSION_TEXT: Record<MacNotifyPermission, string> = {
  unknown: 'Waiting for the Mac app to report the macOS setting. Update the Mac app if this stays.',
  granted: 'Allowed in macOS.',
  denied: 'Blocked. Turn Talos back on in System Settings > Notifications.',
  not_asked: 'Not asked yet. macOS asks the first time Talos has something to show.',
}
/** The Mac app shows its own banners (the web view has no push). Shown only while the Talos window isn't in front. */
function MacBannersRow({ permission }: { permission: MacNotifyPermission }) {
  return (
    <div className="flex flex-col gap-2" id="mac-banners" data-testid="mac-banners">
      <h3 className="m-0 text-base font-medium">Banners on this Mac</h3>
      <p className="m-0 text-text-2">Talos shows a banner when something needs you and its window isn't in front.</p>
      <p
        className={permission === 'denied' ? 'm-0 font-medium text-danger' : 'm-0 text-text-2'}
        data-testid="mac-banner-status"
        data-permission={permission}
      >
        {MAC_PERMISSION_TEXT[permission]}
      </p>
    </div>
  )
}

// ---- Appearance ---------------------------------------------------------------------------------------------------
const THEMES: Array<{ id: ThemeChoice; label: string }> = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
]
const TEXT_SIZES: Array<{ id: TextSize; label: string }> = [
  { id: 'default', label: 'Default' },
  { id: 'large', label: 'Large' },
  { id: 'larger', label: 'Larger' },
  { id: 'largest', label: 'Largest' },
]
const TILES: Array<{ id: GreekTile; label: string }> = [
  { id: 'terracotta', label: 'Terracotta' },
  { id: 'cream', label: 'Cream' },
]
function AppearanceChoice({
  name,
  checked,
  onChange,
  children,
}: {
  name: string
  checked: boolean
  onChange: () => void
  children: ReactNode
}) {
  return (
    <label
      className={cn(
        buttonVariants({ variant: checked ? 'primary' : 'outline' }),
        'relative has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus',
      )}
    >
      <input
        type="radio"
        name={name}
        checked={checked}
        onChange={onChange}
        className="absolute inset-0 size-full opacity-0"
      />
      {children}
    </label>
  )
}

function CodeTypeRow() {
  const { font, size } = useCodeType()
  return (
    <div className="flex flex-col gap-2" data-testid="code-type">
      <h3 className="m-0 mt-2 text-base font-medium">Code font and size</h3>
      <div className="flex flex-wrap items-center gap-2">
        <select
          id="code-font"
          aria-label="Code font"
          value={font}
          onChange={(e) => setCodeFont(e.target.value as CodeFont)}
          className="min-h-11 rounded-button border border-line bg-bg px-2 py-1"
        >
          {CODE_FONTS.map((f) => (
            <option key={f.id} value={f.id}>
              {f.label}
            </option>
          ))}
        </select>
        <select
          aria-label="Code size"
          value={size}
          onChange={(e) => setCodeSize(Number(e.target.value))}
          className="min-h-11 rounded-button border border-line bg-bg px-2 py-1"
        >
          {CODE_SIZES.map((n) => (
            <option key={n} value={n}>
              {n}px
            </option>
          ))}
        </select>
        <Button variant="outline" onClick={resetCodeType}>
          Reset
        </Button>
      </div>
      <pre
        data-testid="code-preview"
        className="m-0 overflow-x-auto rounded-button border border-line bg-bg p-2"
        style={{ fontFamily: 'var(--code-font, var(--font-mono))', fontSize: 'var(--code-size, 12px)' }}
      >
        {'const answer = 42 // 0O 1lI'}
      </pre>
      <p className="m-0 text-sm text-text-2">
        On this device. For source files and code blocks in chat; message text keeps the size above.
      </p>
    </div>
  )
}
function NextMessageRow({ readOnly }: SettingsSectionProps) {
  const client = useTalosClient()
  const config = useTalos((s) => s.config)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<Failure | null>(null)
  const save = async (on: boolean) => {
    if (saving) return
    setSaving(true)
    setError(null)
    try {
      await client.patchConfig({ prompt_suggestions: on })
    } catch (e) {
      setError(patchFailure(e))
    } finally {
      setSaving(false)
    }
  }
  return (
    <>
      <Row>
        <label htmlFor="next-message">Suggest my next message</label>
        <Switch
          id="next-message"
          checked={config?.prompt_suggestions === true}
          disabled={readOnly || !config}
          aria-busy={saving}
          onCheckedChange={(on) => void save(on)}
        />
      </Row>
      <p className="m-0 text-sm text-text-2">
        After an answer, a gray suggestion stands in the message box. Each one reads the whole chat again and uses your
        plan. Chats that are open now change after their next restart.
      </p>
      {error && <FailureNote said={error} />}
    </>
  )
}

export function AppearanceSection(p: SettingsSectionProps) {
  const theme = useTheme()
  const size = useTextSize()
  const tile = useIconTile()
  const seasonal = useSeasonalLooks()
  const original = useOriginalPhotos()
  const hidden = usePrivateDetailsHidden()
  // Offered only where a look can show: not on a phone (no seasonal clip plays there).
  const phone = useMediaQuery(PHONE_QUERY)
  const seasonalOffered = !phone
  return (
    <section aria-labelledby="appearance" className="flex flex-col gap-3">
      <H>
        <span id="appearance" tabIndex={-1}>
          Appearance
        </span>
      </H>
      <div id="theme" role="radiogroup" aria-label="Theme" className="flex flex-wrap gap-2">
        {THEMES.map((t) => (
          <AppearanceChoice key={t.id} name="theme" checked={theme === t.id} onChange={() => setTheme(t.id)}>
            {t.label}
          </AppearanceChoice>
        ))}
      </div>
      <ThemePicker />
      {seasonalOffered && (
        <Row>
          <span>
            <label htmlFor="seasonal-looks" className="block">
              Seasonal looks
            </label>
            <span className="block text-xs text-text-2">On this device.</span>
          </span>
          <Switch id="seasonal-looks" checked={seasonal} onCheckedChange={setSeasonalLooks} />
        </Row>
      )}
      <h3 className="m-0 mt-2 text-base font-medium">Text size</h3>
      <div id="text-size" role="radiogroup" aria-label="Text size" className="flex flex-wrap gap-2">
        {TEXT_SIZES.map((t) => (
          <AppearanceChoice key={t.id} name="text-size" checked={size === t.id} onChange={() => setTextSize(t.id)}>
            {t.label}
          </AppearanceChoice>
        ))}
      </div>
      <p className="m-0 text-sm text-text-2">On this device. Makes the whole app bigger or smaller.</p>
      {!phone && <ChatWidthRow />}
      <CodeTypeRow />
      <NextMessageRow {...p} />
      <Row>
        <label htmlFor="original-photos">Send photos at original size</label>
        <Switch id="original-photos" checked={original} onCheckedChange={setOriginalPhotos} />
      </Row>
      <p className="m-0 text-sm text-text-2">
        On this device. Off: large photos are made smaller before they are sent, so they go faster. Text in them stays
        readable.
      </p>
      <h3 className="m-0 mt-2 text-base font-medium">Icon tiles</h3>
      <div id="icon-tiles" role="radiogroup" aria-label="Icon tiles" className="flex flex-wrap gap-2">
        {TILES.map((t) => (
          <AppearanceChoice key={t.id} name="icon-tiles" checked={tile === t.id} onChange={() => setIconTile(t.id)}>
            <GreekIcon
              name="mascot"
              size={24}
              tile={t.id}
              className={cn(
                'rounded-[22%]',
                tile === t.id ? 'shadow-[0_0_0_2px_var(--on-accent)]' : 'shadow-[0_0_0_1px_var(--line)]',
              )}
            />
            {t.label}
          </AppearanceChoice>
        ))}
      </div>
      <p className="m-0 text-sm text-text-2">The color behind the black-figure icons, on this device only.</p>
      <LookRow />
      <RestoreDeviceDefaults />
      <Row>
        <span>
          <label htmlFor="hide-private-details" className="block">
            Hide private details
          </label>
          <span className="block text-xs text-text-2">
            For when you share your screen: blurs names, previews and account details on this device.
          </span>
        </span>
        <Switch id="hide-private-details" checked={hidden} onCheckedChange={setPrivateDetailsHidden} />
      </Row>
    </section>
  )
}
