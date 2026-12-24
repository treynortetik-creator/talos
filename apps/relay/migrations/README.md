# Relay migrations

Plain SQL, one directory per module:

```
migrations/core/0001_init.sql
migrations/auth/0001_init.sql
migrations/hooks/0001_init.sql
migrations/voice/0001_init.sql
```

Rules (spec section 9, WP0 seam; frozen):

- Files are named `NNNN_<name>.sql` and applied in lexical order **per module**. Modules run in this order: `core`,
  `auth`, `hooks`, `voice`.
- Each file runs in **one transaction**. A failing file aborts boot and leaves the database as it was.
- Applied files are recorded in `_migrations(module TEXT, name TEXT, applied_at TEXT, PRIMARY KEY (module, name))`.
  The runner is `src/migrate.ts` (a WP0 seam, already written and tested; WP1 calls `migrate(db)` at boot). It creates
  that table itself, checks the file names and checks the table prefixes inside each transaction. Tests get the same
  runner through `test/helpers/fake-services.ts`.
- Tables are prefixed with their module: `core_`, `auth_`, `hooks_`, `voice_`. A module never touches another
  module's tables except through that module's exported functions.
- Migrations only move forward and are additive (Railway rollback redeploys the previous build against the newer
  schema). Never edit a file that has shipped; add a new one.
- Each module owns its directory: WP1 `core/`, WP2 `auth/`, WP3 `hooks/`, WP4 `voice/`.
- `voice/` is archived (2026-11-19, docs/archived/voice.md): the module's code is gone, but its migration files stay and still
  run, so the tables (`voice_usage`, `voice_dictation_usage`) exist on every relay and a restored module finds them.

## Snapshots and the way back

Before the first pending migration of a boot, the relay takes SQLite's exclusive lock on its database and copies it to
`<DATA_DIR>/snapshots/relay-<UTC stamp>-before-v<version>.sqlite` (`VACUUM INTO`: one consistent read; the file is written
under a temporary name and renamed, so a snapshot is always whole). `<version>` is the NEW build, the one about to migrate.
What a snapshot holds is its last applied migration (`module/name`): the log line and `snapshots` print it. The newest 3 are
kept, and the one just written is never deleted. A brand-new database, or a boot with nothing pending, takes none. The
snapshots directory counts toward `VOLUME_SOFT_CAP_MB`.

When the next snapshot does not fit, the relay deletes older ones first, oldest first and only until it fits. Three sound ones
always stay (one file can be more than one of them): the newest, the newest from before the database's last migration, and the
oldest named `before-v<version>` for the build that is now starting. If deleting the others would not make enough room, it
deletes none.

- The relay refuses to migrate, with a log line and a non-zero exit, when another process has the database open (an old deploy
  still draining on the same volume keeps serving), when the volume has too little room for the copy even without the older
  snapshots, or when the copy cannot be made. The database has not changed in any of those cases. The platform's retry picks it
  up, except for lack of space: make the volume bigger first.
- A migration that fails closes the database, moves the snapshot back in its place, logs it and exits non-zero. So does
  a start-up check that fails after the migrations ran (a module's registration, or the DATA_KEY check). The runtime's sweeps and
  timers start only after every registration, so nothing but the migrations wrote since the copy. The restore takes the exclusive
  lock again first and does nothing if another process has opened the database since. If the restore itself fails, that is logged
  and the original error is still the one the process dies with.
- By hand: `node dist/snapshot.js snapshots` lists them with what each holds; `node dist/snapshot.js restore-snapshot [name]`
  restores the newest, or the named one (`DATA_DIR` as for the relay). It takes the same exclusive lock and refuses, changing
  nothing, while the relay or anything else has the database open: stop it first (on Railway, stop the deploy, then use a shell
  on the volume). The live database is replaced and its current state is not kept, so copy it first if you want it. Then start
  the build that ran BEFORE the failed update, the one that matches the snapshot's last migration, not the build named in the file:
  that build would migrate the database again.
- A restore changes only the database, not `media/`. At the next start, blobs the restored rows do not name move to
  `<DATA_DIR>/media/orphans/`. They are deleted 14 days later; if you put the live database back before then, they return to
  `media/` at the next start. This holds only if the build you start has that change (it came after 0.1.43). An older build with
  the media sweep deletes those blobs for good, so copy `media/` first. Builds before #2190 used `<DATA_DIR>/media-orphans/`
  instead: this build still returns or deletes what is in there, but those builds do not look in `media/orphans/`.
- Design after T3 Code's service launcher (back up before an update, restore when the new version fails, drop the backup once it
  holds). Not built: a trial run of the new version after it listens.
