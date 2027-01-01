import { isHandsfreePath } from '@talos-app/protocol'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import { useSession } from './features/auth/session.ts'
import { armCard } from './features/cards/arm.tsx'
import { getDrive } from './features/drive/instance.ts'
import { prefetchFirstScreen, prefetchOnReconnect, prefetchThreadScreens } from './features/launch/prefetch.ts'
import { openTappedPath } from './features/launch/pushRef.ts'
import { attachShell } from './features/native/attach.ts'
import { startNativeBadge } from './features/native/badge.ts'
import { setFakePages } from './features/pages/pagesData.ts'
import { installProblems } from './features/problems/controller.ts'
import { startReadSync } from './features/pwa/readSync.ts'
import { audioPlayer } from './features/threads/audioPlayer.ts'
import { RUNNING_VERSION } from './lib/appUpdate.ts'
import { installNativePlatform } from './lib/capacitorPlatform.ts'
import { watchClassicScrollbars } from './lib/classicScrollbars.ts'
import { readClientPlatform } from './lib/clientPlatform.ts'
import { createFakeClient } from './lib/fakeClient.ts'
import { installShell } from './lib/native/shell.ts'
import { onNativePushAction } from './lib/nativePush.ts'
import { openPath } from './lib/openPath.ts'
import { getPlatform } from './lib/platform.ts'
import { createSocketClient } from './lib/socketClient.ts'
import { createIdbStorage } from './lib/storage.ts'
import { applyTheme, resetThemeFromUrl } from './lib/theme.ts'
import { guardTranslatedText } from './lib/translatedText.ts'
import './theme/app.css'

// The iPhone shell swaps in its adapter before anything reads the platform (haptics, audio session, install state).
installNativePlatform()
// The Mac app swaps in its adapter (null in a browser and in the iPhone shell).
const shell = installShell()

document.documentElement.dataset.brand = import.meta.env.VITE_BRAND || 'talos'
// `?theme=default` is the way back from a theme the owner cannot read, before anything is drawn.
resetThemeFromUrl()
applyTheme()
watchClassicScrollbars()

// CC-C3: `?fake_mod=offline|absent` starts the fake Claude Code session without a live mod (screenshots, e2e).
// Agents panel: `?fake_agents=demo|empty` makes the fake mod send a scripted roster or an empty snapshot.
// `?fake_host=none` plays an older bridge that names no computer (a Mac by default): the app's words follow it.
// `?fake_voice=pieces` gives the fake Mac a voice that reads a message in pieces (read aloud, lib/fakeV2.ts createFakeSpeak).
function fakeMod(): {
  mod?: 'offline' | 'absent'
  agents?: 'demo' | 'empty'
  host?: 'none'
  macOffline?: boolean
  ready?: boolean
  voice?: 'pieces'
} {
  const q = new URLSearchParams(location.search)
  const m = q.get('fake_mod')
  const a = q.get('fake_agents')
  const h = q.get('fake_host')
  return {
    ...(m === 'offline' || m === 'absent' ? { mod: m } : {}),
    ...(a === 'demo' || a === 'empty' ? { agents: a } : {}),
    ...(h === 'none' ? { host: h } : {}),
    ...(q.get('fake_offline') === '1' ? { macOffline: true } : {}),
    ...(q.get('fake_ready') === '1' ? { ready: true } : {}),
    ...(q.get('fake_voice') === 'pieces' ? { voice: 'pieces' as const } : {}),
  }
}

const storage = createIdbStorage()
const client =
  import.meta.env.VITE_FAKE === '1'
    ? createFakeClient({ replyDelayMs: 200, ...fakeMod() })
    : createSocketClient({
        storage,
        clientInfo: {
          version: RUNNING_VERSION,
          standalone: getPlatform().installState() === 'installed',
          platform: readClientPlatform(),
        },
      })

// Test hook for the fake client (Playwright reads `sent` and flips the fake session).
if (import.meta.env.VITE_FAKE === '1') {
  client.attachmentStorage = storage
  ;(window as unknown as { __talos: unknown }).__talos = client
  ;(window as unknown as { __talosSession: unknown }).__talosSession = useSession // so a spec can say what /api/me said
  ;(window as unknown as { __talosAudio: unknown }).__talosAudio = audioPlayer // so a spec can load a clip
  ;(window as unknown as { __talosPages: unknown }).__talosPages = setFakePages // the made-up relay's org pages
}

if (shell) attachShell(shell, client, { storage })

// Errors become problem reports: queued on this device, sent when there is a connection (docs/ERRORS.md).
installProblems({ storage, client })

// iPhone app: a tap on a notification (or its Open / Approve button) opens the path the relay put in it. Approve opens
// the card armed (in memory, not in the URL): its button gets focus and waits for a tap in the app. Only an Approve tap that
// carries the shell's one-time token can approve a plain high-risk card at once (CardView, pushApprove.ts).
startNativeBadge(client)
// Read state follows the notifications: a read thread or a decided card leaves the tray, and the web app badge follows the open cards.
startReadSync(client)
onNativePushAction((path, opts) => {
  if (opts?.arm) armCard(opts.arm, Date.now(), opts.approve)
  openTappedPath(path, openPath)
})

// Driving mode: the controller follows the config from app start, so a relaunch mid-drive still speaks.
if (!isHandsfreePath(location.pathname)) getDrive(client)

// The first screen's code comes in beside the sign-in check, not after it; the thread screens' once the app is idle.
prefetchFirstScreen(location.pathname)
addEventListener(
  'load',
  () => {
    prefetchThreadScreens()
    prefetchOnReconnect(client)
  },
  { once: true },
)

const root = document.getElementById('root')
if (root) {
  guardTranslatedText()
  createRoot(root).render(
    <StrictMode>
      <App client={client} storage={storage} />
    </StrictMode>,
  )
}
