# Chronos "times and meta" fixtures

The exact stdout of `chronos api <verb>` from Talos's Chronos (`apps/chronos`; it prints
`"chronos": "0.5.1"`), run against a throwaway HOME with `TZ=America/New_York` and a fixed
`CHRONOS_NOW` (Monday 2026-10-05). Everything is fictional. The temp HOME is `$HOME`.

- **Regenerate:** from the repo root, `python3 packages/testkit/fixtures/chronos-0.4/generate.py apps/chronos packages/testkit/fixtures/chronos-0.4`
  (checkout first, output folder second). Use a short `TMPDIR`.
- `packages/protocol/test/chronos.test.ts` checks the snapshot, including an unreadable row.
  The bridge schedule tests replay the version, snapshot, job details and proposed change.
