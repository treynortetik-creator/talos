# Chronos 0.3 API goldens

The exact stdout of four `chronos api` calls, recorded by Chronos's own golden generator (`tests/golden.py`, also
`tests/run.sh --golden`) against a throwaway HOME with `TZ=America/New_York` and `CHRONOS_NOW=2026-10-05T07:45`. The
temp HOME is printed as `$HOME`.

- **Source:** Chronos (https://github.com/treynortetik-creator/chronos), tag `v0.3.0` (commit `eafbb85ec129cc036b51879e8dc99dbcc08796dd`),
  `tests/golden/api/*.json`, copied byte for byte (`git show v0.3.0:tests/golden/api/<file>`). The code the tests run
  is `apps/chronos`, which is newer than these recordings.
- **Refresh:** copy only the four files below from the next tag.
- **Licence:** MIT, from the upstream repository's `LICENSE`.
- `packages/protocol/scripts/gen-fixtures.ts` builds schedule frames from `snapshot-three-jobs.json`,
  `detail.json` and `validate-create.json`. The bridge schedule tests replay `health.json`.
