# Hand-off of desktop.json settings to the Mac app

Four switches live in the Mac app's own settings file, `desktop.json`: `sdk_default`, `auto_update`, `unstick_main` and
`keep_awake_on_ac`. The phone and the agent may now change them through the ordinary signed settings flow (`config.patch`, and
the agent's settings proposal). The bridge does not edit `desktop.json` and does not store these keys in `config.json`: it
leaves the new values for the Mac app in one file, and the app applies them.

## Where the bridge decides

`ConfigFile.applyPatch` (`apps/bridge/src/config-file.ts`) is the one path for phone patches and agent writes. It splits the
four keys out of the patch (`apps/bridge/src/desktop-handoff.ts`) and then:

- a value that is not `true` or `false` (including `null`) refuses the patch; an unknown key refuses it too (the allowlist);
- a stale `base_rev` is refused as a conflict;
- on a computer that does not run the Mac app, the patch is refused with `config_field_forbidden` and the sentence "this
  setting belongs to the Mac app, and this computer does not run it" (the phone and the agent both see it);
- any ordinary settings in the same patch are written to `config.json` first; then the four keys are handed over. A patch that
  carries only these keys does not change `config.json` or its `rev`.

## The file

`<Talos home>/desktop-settings-handoff.json` (the Talos home is `$TALOS_APP_HOME`, `~/.talos-app` by default), mode `0600`,
written atomically (a temp file in the same folder renamed over it):

```json
{ "v": 1, "at": "2026-12-05T10:00:00.000Z", "set": { "auto_update": true, "keep_awake_on_ac": false } }
```

- `set` holds only the keys the owner just changed; every value is a JSON boolean. A key not in `set` is not to be touched.
- A newer value for a key not yet picked up replaces the old one; keys not yet picked up stay in the file.
- `v` is 1. A file the app cannot read (torn, wrong types, unknown `v`) is ignored and deleted: the bridge writes a whole file.

## What the Mac app must do

1. Watch the file (and read it once at launch, since the bridge may have written it while the app was quit).
2. Take the file by renaming it aside (an atomic rename), read it, and for each key in `set` that it knows, write that value to
   `desktop.json` through the same code the Advanced-settings toggles use, so the toggles and everything that follows the
   value (the SDK default moving threads, the updater, keep-awake, unsticking Main) change as if the owner tapped them.
3. Ignore keys it does not know and values that are not booleans, then delete the renamed file.
4. Never write the file; it is the bridge's.

The bridge does not wait for the app: it reports the change as handed over, not as applied. The current values are not echoed
back through `config.json`; the Mac app's toggles show them.

## Main's session id (the same pattern)

On the Mac app's own home the app keeps Main's session (`session.id`, `previous_ids`, `conversation_seen`) in `desktop.json`, and the
app holds its config in memory and saves the whole of it, so a session id the bridge wrote there would be overwritten at the next
save. When the SDK path reports a new id, or marks a conversation seen, the supervisor therefore leaves
`<Talos home>/desktop-session-handoff.json` (mode `0600`, written atomically, whole) and still writes `supervisor.json` as before.
Only the app's own home gets one: Linux and a second Talos home on a Mac write none.

```json
{ "v": 1, "id": "<uuid>", "previous_ids": ["<uuid>"], "conversation_seen": "<uuid>", "at": "2026-12-06T10:00:00.000Z" }
```

- The schema is `DesktopSessionHandoff` in `packages/protocol/src/desktop-session-handoff.ts`; the fixtures in
  `packages/protocol/fixtures/desktop-session-handoff/` are for the app's tests. `conversation_seen` is the id seen, or `null`.
  `previous_ids` is at most 5, oldest first, and already holds the old id.
- A newer file replaces an older one that was not applied yet, and carries its values, so neither write drops what the other left.
- The app (not yet built; the Swift half) validates the file, adopts the session into `desktop.json`, saves, and deletes it. A file
  that fails the schema is ignored and deleted.
