# Hand-offs to the Mac app's desktop.json

The Mac app holds `desktop.json` in memory and saves the whole of it, so the bridge never edits that file. It leaves new values in a
small file in the Talos home (`$TALOS_APP_HOME`, `~/.config/talos/app` by default), and the app applies them. Both files are mode `0600` and written whole
and atomically (a temp file renamed over the target); the app takes one by renaming it to `.taken`, reads it, applies it and deletes it, at launch and once
a second. It never writes either file.

## Four switches (`desktop-settings-handoff.json`)

`sdk_default`, `auto_update`, `unstick_main` and `keep_awake_on_ac`: the phone and the agent change them through the ordinary signed settings flow.

```json
{ "v": 1, "at": "2026-12-05T10:00:00.000Z", "set": { "auto_update": true, "keep_awake_on_ac": false } }
```

- `ConfigFile.applyPatch` (`apps/bridge/src/config-file.ts`) splits the keys out of a patch (`apps/bridge/src/desktop-handoff.ts`). A value that is not `true` or `false` refuses the
  patch; so does a computer that does not run the Mac app (`config_field_forbidden`).
- `set` holds only the keys the owner just changed. A newer value for a key not yet picked up replaces the old one; keys not yet picked up stay in the file.
- The app writes each value through the same code its toggles use (`DesktopHandoff.swift`), and ignores keys it does not know and a file it cannot read.
- The bridge reports the change as handed over, not as applied, and the current values are not in `config.json`.

## Main's session id (`desktop-session-handoff.json`)

With Main on the SDK there is no pane to report Main's conversation id, so the supervisor leaves the new one here, or marks a conversation seen. Only the app's own
home gets this file.

- The schema is `DesktopSessionHandoff` in `packages/protocol/src/desktop-session-handoff.ts`; the fixtures in
  `packages/protocol/fixtures/desktop-session-handoff/` are for the app's tests. A file that does not fit it is deleted and audited (`session_handoff_bad`).
- The app adopts a new `id` through the function that also follows a pane's reported id (`Supervisor.adoptSessionId`): the old id goes to `previous_ids`, and the first-start
  confirmation is cleared.
- It drops the file, audited `session_handoff_stale`, when a pane is running on another id (`pane_live`: the pane's own id is the truth) or when the file is older than the
  last one applied or the last id a pane reported (`older`).
