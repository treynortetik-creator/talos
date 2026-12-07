# Hand-off of Main's session id to the Mac app

With Main on the SDK there is no pane to report Main's conversation id, so `desktop.json`'s `session` would keep naming an old
conversation and the next pane start would resume it. The SDK host leaves the new id for the Mac app in one file, and the app adopts it.
The bridge never edits `desktop.json`.

## The file

`<Talos home>/desktop-session-handoff.json`, mode `0600`, written whole and atomically (a temp file in the same folder renamed
over it); a newer file replaces an older one:

```json
{
  "v": 1,
  "id": "0b6f6e0e-1c4e-4a39-9d7a-3f2f0c1d9a11",
  "previous_ids": ["7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5"],
  "conversation_seen": "0b6f6e0e-1c4e-4a39-9d7a-3f2f0c1d9a11",
  "at": "2026-12-06T10:00:00.000Z"
}
```

- `v` is 1. `id` and every `previous_ids` entry are lowercase UUIDs. `conversation_seen` is `null` or equal to `id`. All five keys
  are present. `at` must parse as an ISO 8601 time.
- A file that does not fit this is deleted and audited (`session_handoff_bad`); it is never applied.

## What the Mac app does

The app looks at the file at launch and once a second, with the same guards as the settings hand-off
(`docs/desktop-settings-handoff.md`): after setup, and not while `desktop.json` could not be read (the file waits). It takes the file
aside (`.taken`, a leftover is finished by the next look), reads it, applies it and deletes it. It never writes the file.

- A new `id`: it goes through the one function that also follows a pane's reported id (`Supervisor.adoptSessionId`). The old id goes to
  the end of `previous_ids` (the file's own list merged in first, no repeats, the last five kept), the first-start confirmation is
  cleared, `conversation_seen` is taken from the file, `desktop.json` is saved and `session_id_changed` is audited. Because the
  supervisor's config holds the id, a later save of any other setting keeps it.
- The same `id` as now: only `conversation_seen` changes; no audit line.
- A pane is running on another id (Main on the CLI runtime): the file is deleted, audited `session_handoff_stale` with reason
  `pane_live`. The pane's own id is the truth, and a file kept would roll Main back to the SDK's id when the pane stops. Only the SDK
  host writes this file, so one seen while a pane hosts Main is old.
- The file's `at` is older than the later of the last applied file's `at` and the time a pane last reported a new id: deleted, reason
  `older`. Those times are kept in memory only; after an app restart a file left from before it is applied.
