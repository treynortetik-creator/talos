import { HANDSFREE_PATH, isHandsfreePath } from '@talos-app/protocol'
import { type ReactNode, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate, useParams } from 'react-router'
import type { StoreApi } from 'zustand/vanilla'
import { proveDeviceInPlace } from './features/auth/proveDeviceInPlace.ts'
import { onAppFront } from './features/auth/reread.ts'
import { StorageRecovery } from './features/auth/StorageRecovery.tsx'
import { clearAfterSessionEnd, pendingWipe, retryPendingWipe, useSession } from './features/auth/session.ts'
import { startOwnerClient } from './features/auth/startClient.ts'
import { BugCornerButton } from './features/bugreport/BugButton.tsx'
import { spendArm } from './features/cards/arm.tsx'
import { CHECK_SERVER, ConnectionDiagnosis } from './features/health/ConnectionDiagnosis.tsx'
import { SERVER_DOWN, useServerHint } from './features/health/serverHint.ts'
import { HelpLoading } from './features/help/HelpLoading.tsx'
import { HELP_PATH } from './features/help/path.ts'
import { cardGoneState } from './features/home/CardGoneNotice.tsx'
import { SnoozeSync } from './features/home/SnoozeSync.tsx'
import { BootScreen } from './features/launch/BootScreen.tsx'
import { dropTap, signInFrom } from './features/launch/pushRef.ts'
import { RouteTracker } from './features/problems/routes.ts'
import { startFollowOnOpen } from './features/pwa/followActivity.ts'
import { refreshNativeOnOpen, startNativeResume } from './features/pwa/nativePush.ts'
import { PushRefRoute } from './features/pwa/PushRefRoute.tsx'
import { resubscribeOnOpen } from './features/pwa/push.ts'
import { registerServiceWorker } from './features/pwa/register.ts'
import {
  DriveScreen,
  HandsfreeScreen,
  MemoryScreen,
  NyxScreen,
  SearchScreen,
  ShareScreen,
  ThreadScreen,
  ThreadView,
} from './features/registry.ts'
import { useSessionController } from './features/session/store.ts'
import { ThemeSync } from './features/settings/ThemeSync.tsx'
import { StartRoute } from './features/start/StartRoute.tsx'
import { useThreadSessionsController } from './features/thread-sessions/store.ts'
import { AudioOnLeave } from './features/threads/AudioOnLeave.tsx'
import { startWidgetsOnOpen } from './features/widgets/homeScreen.ts'
import { ClientProvider, initialClientState, type TalosClient, useTalos, useTalosClient } from './lib/client.ts'
import { type ConnectionMeta, createMetaStore, MetaProvider } from './lib/connectionMeta.ts'
import { useHasMacList } from './lib/macInfo.ts'
import { inShell } from './lib/native/shell.ts'
import { getPlatform } from './lib/platform.ts'
import { GONE_GRACE_MS } from './lib/socket-constants.ts'
import type { SocketClient } from './lib/socketClient.ts'
import type { Storage } from './lib/storage.ts'
import { StorageProvider, useStorage } from './lib/storageContext.tsx'
import { noteOpen } from './lib/threadOpens.ts'
import { keepsUnsent } from './lib/unsent.ts'
import { Shell } from './Shell.tsx'
import { AppErrorBoundary } from './ui/ErrorBoundary.tsx'
import { lazyPage, lazyScreen, PageCover } from './ui/lazyPanel.tsx'
import { Mascot } from './ui/Mascot.tsx'

const EnrollPage = lazyPage(
  async () => (await import('./features/auth/EnrollPage.tsx')).EnrollPage,
  <BootScreen />,
  PageCover,
)
const LoginPage = lazyPage(
  async () => (await import('./features/auth/LoginPage.tsx')).LoginPage,
  <BootScreen />,
  PageCover,
)
const JoinInvitePage = lazyPage(
  async () => (await import('./features/onboarding/JoinInvitePage.tsx')).JoinInvitePage,
  <BootScreen />,
  PageCover,
)
const NewMacPage = lazyPage(
  async () => (await import('./features/new-mac/NewMacPage.tsx')).NewMacPage,
  <BootScreen />,
  PageCover,
)
const PdfRoute = lazyPage(
  async () => (await import('./features/threads/PdfPreview.tsx')).PdfRoute,
  <BootScreen />,
  PageCover,
)

const NewThreadScreen = lazyScreen(async () => (await import('./features/threads/NewThreadScreen.tsx')).NewThreadScreen)

const SettingsScreen = lazyScreen(async () => (await import('./features/settings/SettingsScreen.tsx')).SettingsScreen)
const HeartbeatSetupScreen = lazyScreen(
  async () => (await import('./features/schedules/heartbeat/Setup.tsx')).HeartbeatSetupScreen,
)
const NewScheduleScreen = lazyScreen(
  async () => (await import('./features/schedules/ScheduleForm.tsx')).NewScheduleScreen,
)
const ScheduleDetailScreen = lazyScreen(
  async () => (await import('./features/schedules/ScheduleDetail.tsx')).ScheduleDetailScreen,
)
const SchedulesScreen = lazyScreen(
  async () => (await import('./features/schedules/SchedulesScreen.tsx')).SchedulesScreen,
)
const TerminalScreen = lazyScreen(async () => (await import('./features/terminal/TerminalScreen.tsx')).TerminalScreen)
const ThreadList = lazyScreen(async () => (await import('./features/threads/ThreadList.tsx')).ThreadList)
const ThreadFilesScreen = lazyScreen(async () => (await import('./features/files/ThreadFiles.tsx')).ThreadFilesScreen)
const ThreadOverviewScreen = lazyScreen(
  async () => (await import('./features/threads/overview/ThreadOverview.tsx')).ThreadOverviewScreen,
)
const NewProjectScreen = lazyScreen(
  async () => (await import('./features/projects/NewProjectScreen.tsx')).NewProjectScreen,
)
const MakeProjectScreen = lazyScreen(
  async () => (await import('./features/projects/MakeProjectScreen.tsx')).MakeProjectScreen,
)
const BrowserScreen = lazyScreen(async () => (await import('./features/browser/BrowserScreen.tsx')).default)
const HelpScreen = lazyPage(
  async () => (await import('./features/help/HelpScreen.tsx')).HelpScreen,
  <HelpLoading />,
  PageCover,
)
const FAKE = import.meta.env.VITE_FAKE === '1'
const isSocket = (c: TalosClient): c is SocketClient => 'ensureDevice' in c

/** Cold start with no network and nothing cached: say so, with a way to try again (never an endless splash). */
function OfflineStart({ onRetry }: { onRetry: () => void }) {
  const at = useSession((s) => s.serverHintAt)
  const hint = useServerHint(at !== undefined, at)
  useEffect(() => {
    const reset = () => useSession.setState({ serverHintAt: undefined })
    window.addEventListener('offline', reset)
    return () => window.removeEventListener('offline', reset)
  }, [])
  return (
    <main className="grid min-h-dvh place-items-center bg-bg p-6">
      <div className="flex w-full max-w-[420px] flex-col items-center gap-4 text-center">
        <Mascot state="worried" size={120} name="Talos" decorative />
        <h1 className="m-0 font-display text-2xl font-semibold">{hint ? SERVER_DOWN : "You're offline"}</h1>
        {!hint && <p className="m-0 text-text-2">Talos can't reach your server yet.</p>}
        <ConnectionDiagnosis connection="unreachable" step={hint ?? CHECK_SERVER} onRetry={onRetry} />
      </div>
    </main>
  )
}

/**
 * Session gate: loads /api/me, starts the socket, and sends the owner to /login or /enroll when needed. A `soft` gate does
 * the same work (so a signed-in reader gets a live connection) but never sends anyone away or holds the page back: signed
 * out, offline or still loading, the children render anyway. Talos Help is the one page that needs that.
 */
function Gate({ children, soft = false }: { children: ReactNode; soft?: boolean }) {
  const client = useTalosClient()
  const nav = useNavigate()
  const loc = useLocation()
  const status = useSession((s) => s.status)
  const me = useSession((s) => s.me)
  const starts = useSession((s) => s.starts)
  const [hasKey, setHasKey] = useState<boolean | null>(FAKE ? true : null)
  const [startFailed, setStartFailed] = useState<false | 'key' | 'storage' | 'wipe'>(false)
  const [startAttempt, setStartAttempt] = useState(0)
  const [openingHelp, setOpeningHelp] = useState(false)
  const authFailed = useMetaAuthFailed(client)
  const storage = useStorage()
  const sessionOffline = useSession((s) => s.offline)
  const nativeRefreshedFor = useRef<TalosClient | null>(null)
  const answer = useRef<Promise<unknown>>(Promise.resolve('authed'))
  const retry = useCallback(() => {
    answer.current = useSession.getState().refresh(storage, (opts) => {
      if (!isSocket(client)) return
      client.close(opts)
      // The chats may have been shown before the no came: whoever signs in next on this page starts without them.
      client.store.setState(initialClientState(), true)
    })
  }, [storage, client])
  useHasMacList(status === 'authed' && hasKey === true && !startFailed)
  // `useNavigate` returns a new function on every location change. Reading it through a ref keeps a route change from
  // re-running /api/me (a new `me` object) and, through that, the whole sign-in effect below.
  const navRef = useRef(nav)
  navRef.current = nav

  useEffect(() => {
    if (!FAKE) retry()
    void registerServiceWorker((url) => {
      noteOpen(url)
      navRef.current(url)
    })
  }, [retry])

  // Offline start (cached identity or the Retry screen): re-read /api/me when the network or the tab comes back.
  useEffect(() => {
    if (FAKE || !sessionOffline) return
    const again = () => {
      if (!document.hidden) retry()
    }
    window.addEventListener('online', again)
    document.addEventListener('visibilitychange', again)
    return () => {
      window.removeEventListener('online', again)
      document.removeEventListener('visibilitychange', again)
    }
  }, [sessionOffline, retry])

  // `starts`, not `me`: an answer that confirms the saved identity must not start a client that is still starting.
  // biome-ignore lint/correctness/useExhaustiveDependencies: startAttempt ("Try again") and starts only run this again
  useEffect(() => {
    if (FAKE || status !== 'authed' || !isSocket(client)) return
    let offResume: (() => void) | null = null
    let gone = false
    void (async () => {
      // The saved chats show at once; nothing leaves this device before the server said who is signed in.
      const known = answer.current
      const pinned = me?.device_pinned ?? false
      const result = await startOwnerClient({ client, storage, pinned, known, isGone: () => gone })
      if (result === 'gone') return
      if (result === 'key' || result === 'storage' || result === 'wipe') {
        // Storage refused to open, the saved key cannot be read or a wipe cannot finish: never an endless splash. The owner sees why and has a way out.
        setStartFailed(result)
        return
      }
      setStartFailed(false)
      setHasKey(result === 'started')
      if (result !== 'started') return
      if ((await known) !== 'authed' || gone) return
      void resubscribeOnOpen()
      // Once per page load: this runs again after a re-read, and each pass posts a signed token registration
      // that counts against `push_apns`.
      if (nativeRefreshedFor.current !== client) {
        nativeRefreshedFor.current = client
        void refreshNativeOnOpen({ client })
        void startWidgetsOnOpen() // the widget on the Home Screen (iPhone app only; a no-op anywhere else)
        void startFollowOnOpen({ client }) // the Lock Screen box (iPhone app only; a no-op anywhere else)
        // Also once per page load: an open browser proves its device key in place (it never signs in again to do it).
        if (me?.device_pinned) void proveDeviceInPlace(storage)
      }
      offResume = startNativeResume({ client })
    })()
    return () => {
      gone = true
      offResume?.()
    }
  }, [client, status, starts, storage, startAttempt])

  // What could not be read may read now: a storage or key failure is tried again each time the app comes to the front.
  useEffect(() => {
    if (startFailed !== 'key' && startFailed !== 'storage') return
    return onAppFront(() => setStartAttempt((n) => n + 1))
  }, [startFailed])

  // Signed out by any path (401 on refresh, setAnon): the client must not outlive the session.
  useEffect(() => {
    if (status === 'anon' && isSocket(client)) client.close()
  }, [status, client])

  useEffect(() => {
    if (!authFailed) return
    useSession.getState().setAnon()
    // Why it ended is read before close(), which resets the flag. Only a session that ran out of time keeps the unsent
    // messages and voice notes (they go out after the owner signs back in). Revoked, signed out everywhere, or a relay
    // that did not say why: everything goes, queue included.
    const reason = isSocket(client) ? client.meta.getState().authReason : null
    // The session is gone: stop the client so it cannot write another snapshot, then the chats cached on this device
    // go with it (audit D21).
    if (isSocket(client)) client.close({ keepQueue: keepsUnsent(reason) })
    void clearAfterSessionEnd(storage, reason).catch(() => {})
  }, [authFailed, storage, client])

  if (FAKE || soft) return <>{children}</>
  if (status === 'loading') return <BootScreen />
  if (status === 'error') return <OfflineStart onRetry={retry} />
  if (status === 'anon') return <ToLogin shown={loc.pathname + loc.search} />
  if (startFailed || (hasKey === null && openingHelp)) {
    return (
      <StorageRecovery
        kind={startFailed || 'opening'}
        wipeMode={pendingWipe()}
        onPairAgain={() => navRef.current('/enroll')}
        onRetry={() => {
          setOpeningHelp(false)
          setStartFailed(false)
          setStartAttempt((n) => n + 1)
        }}
      />
    )
  }
  if (hasKey === null) return <BootScreen onTrouble={() => setOpeningHelp(true)} />
  if (!hasKey) return <Navigate to="/enroll" replace />
  return <>{children}</>
}

/**
 * Leaves for the sign-in page. Where to come back to is read once: this redirect changes the address itself. Talos opened from an
 * iPhone's Home Screen with no key on it was never connected, or was signed out: only a link connects it, so it asks for that.
 */
function ToLogin({ shown }: { shown: string }) {
  const [state] = useState(() => ({ from: signInFrom(shown) }))
  const client = useTalosClient() as { deviceKey?: () => Promise<unknown> }
  const storage = useStorage()
  const [fresh, setFresh] = useState(() => (onHomeScreenIphone() ? null : false))
  useEffect(dropTap, [])
  useEffect(() => {
    if (fresh !== null) return
    const signIn = () => setFresh(false)
    const giveUp = setTimeout(signIn, KEY_WAIT_MS) // storage that never answers must not hold the page
    let live = true
    void (async () => {
      // chats that could not be removed: the sign-in page says so and tries again
      if (pendingWipe() && !(await retryPendingWipe(storage))) return false
      return !(await (client.deviceKey?.() ?? true))
    })().then(
      (none) => live && setFresh(none),
      () => live && signIn(), // a key that cannot be read may be there
    )
    return () => {
      live = false
      clearTimeout(giveUp)
    }
  }, [fresh, client, storage])
  if (fresh === null) return <BootScreen />
  if (fresh) return <Navigate to="/enroll" replace />
  return <Navigate to="/login" state={state} replace />
}

const KEY_WAIT_MS = 3000

function onHomeScreenIphone(): boolean {
  const p = getPlatform()
  return p.isIos() && p.installState() === 'installed' && !inShell()
}

function useMetaAuthFailed(client: TalosClient): boolean {
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!isSocket(client)) return
    const check = (m: ConnectionMeta) => setFailed(m.authFailed)
    check(client.meta.getState())
    return client.meta.subscribe(check)
  }, [client])
  return failed
}

// Keyed by id: a warm tap from one card to another reuses this route, and the "has a ready landed" check below must start
// again for the new card.
function CardRoute() {
  const { id = '' } = useParams()
  return <CardScreen key={id} id={id} />
}

function CardScreen({ id }: { id: string }) {
  const card = useTalos((s) => s.cards.find((c) => c.id === id))
  const connection = useTalos((s) => s.connection)
  const readySeq = useTalos((s) => s.readySeq)
  // A cached snapshot never decides that a card is gone: a push usually fires while the app is closed, so the card is
  // normally not on the phone yet. Only a `ready` that landed after this screen opened can say so. After a warm resume the
  // connection may still read a stale 'online' until the socket notices, so with no new `ready` the verdict waits a moment.
  const readyAtMount = useRef(readySeq)
  const [waited, setWaited] = useState(false)
  const online = connection === 'online'
  useEffect(() => {
    if (card || !online) return
    const t = setTimeout(() => setWaited(true), GONE_GRACE_MS)
    return () => clearTimeout(t)
  }, [card, online])
  const gone = !card && online && (readySeq === undefined || readySeq !== readyAtMount.current || waited)
  useEffect(() => {
    if (gone) spendArm(id) // decided elsewhere: the Approve tap has nothing to start
  }, [gone, id])
  if (!card)
    return gone ? (
      <Navigate to="/" state={cardGoneState(id)} replace />
    ) : (
      <div className="relative flex-1 p-6 text-text-2">
        Loading…
        <BugCornerButton />
      </div>
    )
  return <ThreadView key={card.thread_id} threadId={card.thread_id} highlightCard={id} />
}

/** CC-C3: subscribes the session store at the root so `ready` and the state frames are never missed. */
function SessionBoot() {
  useSessionController()
  useThreadSessionsController() // from the root too: `ready.workers_status` arrives once, before any screen opens
  return null
}

// Permissions-Policy and CSP belong to the document. Even an in-app push or sign-out must cross this boundary by navigation.
function PageRoutes({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  const allowed = useRef(isHandsfreePath(pathname))
  const reload = allowed.current !== isHandsfreePath(pathname)
  useEffect(() => {
    if (reload) location.reload()
  }, [reload])
  return reload ? null : <Routes>{children}</Routes>
}

export function App({ client, storage }: { client: TalosClient; storage: Storage }) {
  const metaStore: StoreApi<ConnectionMeta> = isSocket(client) ? client.meta : fallbackMeta
  return (
    <StorageProvider storage={storage}>
      <ClientProvider client={client}>
        <ThemeSync />
        <SnoozeSync />
        <SessionBoot />
        <MetaProvider store={metaStore}>
          <AppErrorBoundary>
            <BrowserRouter>
              <RouteTracker />
              <AudioOnLeave />
              <PageRoutes>
                <Route
                  path={HANDSFREE_PATH}
                  element={
                    <Gate>
                      <Suspense fallback={<BootScreen />}>
                        <HandsfreeScreen />
                      </Suspense>
                    </Gate>
                  }
                />
                <Route path="/join" element={<JoinInvitePage />} />
                <Route path="/new-mac" element={<NewMacPage />} />
                <Route path="/enroll" element={FAKE ? <Navigate to="/" replace /> : <EnrollPage />} />
                <Route path="/login" element={FAKE ? <Navigate to="/" replace /> : <LoginPage />} />
                <Route
                  path="/pdf/:id"
                  element={
                    <Gate>
                      <PdfRoute />
                    </Gate>
                  }
                />
                {/* A soft gate on purpose: someone signed out or locked out can still read Help. */}
                <Route
                  path={HELP_PATH}
                  element={
                    <Gate soft>
                      <HelpScreen />
                    </Gate>
                  }
                />
                <Route
                  element={
                    <Gate>
                      <Shell />
                    </Gate>
                  }
                >
                  {/* No Suspense boundary of their own: a new one would show its fallback at once, where the shell's keeps the
                      view being left on screen until the next one's code is here. */}
                  <Route index element={<StartRoute />} />
                  {/* old ways in, from before the bell took the place of the start page */}
                  <Route path="home" element={<StartRoute bell />} />
                  <Route path="needs-you" element={<StartRoute bell />} />
                  <Route path="threads" element={<ThreadList />} />
                  <Route path="new" element={<NewThreadScreen />} />
                  <Route path="new/project" element={<NewProjectScreen />} />
                  <Route path="t/:thread" element={<ThreadScreen />} />
                  <Route path="t/:thread/overview" element={<ThreadOverviewScreen />} />
                  <Route path="t/:thread/project" element={<MakeProjectScreen />} />
                  <Route path="card/:id" element={<CardRoute />} />
                  <Route path="open/:ref" element={<PushRefRoute />} />
                  <Route path="schedules" element={<SchedulesScreen />} />
                  <Route path="schedules/new" element={<NewScheduleScreen />} />
                  <Route path="schedules/heartbeat/new" element={<HeartbeatSetupScreen />} />
                  <Route path="schedules/:id" element={<ScheduleDetailScreen />} />
                  <Route path="settings" element={<SettingsScreen />} />
                  <Route path="settings/:section" element={<SettingsScreen />} />
                  <Route path="search" element={<SearchScreen />} />
                  <Route path="memory" element={<MemoryScreen />} />
                  <Route path="memory/nyx" element={<NyxScreen />} />
                  {/* paths of the memory browser before this one (/memory/graph) */}
                  <Route path="memory/*" element={<Navigate to="/memory" replace />} />
                  <Route path="files" element={<ThreadFilesScreen />} />
                  <Route path="terminal" element={<TerminalScreen />} />
                  <Route path="browser" element={<BrowserScreen />} />
                  <Route path="drive" element={<DriveScreen />} />
                  <Route path="share" element={<ShareScreen />} />
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Route>
              </PageRoutes>
            </BrowserRouter>
          </AppErrorBoundary>
        </MetaProvider>
      </ClientProvider>
    </StorageProvider>
  )
}

const fallbackMeta = createMetaStore()
