# Review fixtures

`packages/protocol/test/chronos.test.ts` checks that the app can still read snapshots and job details
from upgraded or hand-edited schedules.

- `probe/`: `{exit, out}` of the real `chronos api snapshot` or `chronos api detail` in a temp HOME (`TZ=America/New_York`,
  `CHRONOS_NOW=2026-10-05T07:45`). `c1-*` = tag `v0.3.0-rc1` (f39d660), `c2-*` = `feat/0.3-runs`. The inputs are
  hand-written `jobs.json` records and 0.2-era state (a `ran-<id>-<ds>` marker with no runs.jsonl row), the shapes an
  upgraded install or a hand edit holds. The temp HOME is printed as `$HOME`.

Kept outside `fixtures/` so the path-pinned America/New_York allowance in `scripts/denylist.generic.txt` doesn't fire.
