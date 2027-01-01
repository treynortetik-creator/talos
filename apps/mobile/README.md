# @talos-app/mobile

Capacitor 8.5.3 iOS shell. It wraps the Talos web app by loading the relay origin; it ships no web assets
(`www/` holds two pages of its own: "no relay configured" and "Talos can't connect right now").

## Build

```bash
export TALOS_RELAY_URL=https://your-relay.example   # https only (http only for localhost). No default is committed.
pnpm install
pnpm --filter @talos-app/mobile cap:sync            # writes ios/App/App/capacitor.config.json (gitignored)
brew install xcodegen
pnpm --filter @talos-app/mobile xcodegen            # regenerates App.xcodeproj + App/Info.plist from ios/App/project.yml
open apps/mobile/ios/App/App.xcodeproj
```

`ios/App/project.yml` is the single source of truth: never hand-edit `App.xcodeproj` or `App/Info.plist`.
Capacitor is SPM-only (`ios/App/CapApp-SPM`, managed by `cap sync`); no CocoaPods.

## Build and install on your own iPhone (free Personal Team)

The steps are in [`docs/ios.md`](../../docs/ios.md), "Build and install on your own iPhone (free Personal Team)". The web app on the
Home Screen is the default phone path; this native app is optional.

## Security model

- The relay origin is the active relay profile (`RelayRuntime`, `TalosRelayCore`), saved only by the native scan sheet; each relay has its own WebKit data store. A debug build with nothing paired may use the build-time `server.url`; a release build shows the native first-run screen and loads no page. Page content, a deep link or a plugin argument cannot set it.
- `TalosBridgeViewController` wraps Capacitor's `bridge` script-message handler. A plugin call is delivered only from
  the top frame, on the relay origin, at a path outside `/media/` (`ios/BridgeGuard`, unit-tested with `swift test`).
- Top-level `/media/` navigations open in the in-app viewer (`MediaViewerController`, a separate web view with no bridge); files it cannot show, attachments and PDFs download to a temp file and open in the system preview with Share. Any other web link, in the page or a new window, opens outside Talos through the system (`UIApplication.open`). Neither ever loads in the shell.
- Audio: the app's own session is active only while a reply plays (`TalosAudio`). The web view never gets the camera. The microphone is only for the Hands-free page of the verified Mac (`BridgeGuard.allowsMicrophone`): WebKit then asks the owner, and records and plays in a session of its own, so the app gives its session up meanwhile (`setConversation`). Leaving the app, locking the phone, leaving the page or losing the Mac check closes it. `UIBackgroundModes` is `audio` only. The local plugins re-check the web view URL (relay origin, not /media/); the stock haptics plugin relies on the bridge filter alone.
- Attach (+ in the composer): in this app + opens Talos's own menu (Photo library / Camera / Files) and each choice is one tap to a native picker through the local `TalosPicker` plugin. No web file input is used here, so iOS's own sheet never appears.
- Push: the `TalosPush` plugin and notification categories are always built, but the push entitlement is opt-in (`TALOS_APP_ENTITLEMENTS = App/AppPush.entitlements` in `Local.xcconfig`, paid program only), so the free-tier build is unchanged. Associated Domains (passkeys in the web view) is in that same file, with `TALOS_RELAY_HOST` in `Local.xcconfig`. Owner steps: `docs/IOS-PUSH.md`.

## Tests

- `pnpm test` (Node): config and project invariants.
- `pnpm --filter @talos-app/mobile test:swift` (needs Swift on a Mac): the shell's Swift packages.
- Simulator smoke: `test/smoke/i4_diag_server.py` plays the relay on 127.0.0.1 and lists/fires the native plugins (screenshot in `docs/screenshots/ios-shell-native-plugins.png`).
