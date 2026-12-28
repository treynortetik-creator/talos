# Relay migrations

Plain SQL, one directory per module:

```
migrations/core/0001_init.sql
migrations/auth/0001_init.sql
migrations/hooks/0001_init.sql
migrations/voice/0001_init.sql
```

Rules:

- Files are named `NNNN_<name>.sql` and applied in lexical order **per module**. Modules run in this order: `core`,
  `auth`, `hooks`, `voice`.
- At startup all pending files run in **one transaction** with a savepoint per file. It commits as soon as they finish.
- Applied files are recorded in `_migrations(module TEXT, name TEXT, applied_at TEXT, PRIMARY KEY (module, name))`.
  The runner is `src/migrate.ts`; it checks the file names and the table prefixes inside each transaction.
- Tables are prefixed with their module: `core_`, `auth_`, `hooks_`, `voice_`. A module never touches another
  module's tables except through that module's exported functions.
- Migrations only move forward and are additive (Railway rollback redeploys the previous build against the newer
  schema). Never edit a file that has shipped; add a new one.
- `voice/` is archived (2026-11-19, docs/archived/voice.md): the module's code is gone, but its migration files stay and still
  run, so the tables (`voice_usage`, `voice_dictation_usage`) exist on every relay and a restored module finds them.

## Snapshots and the way back

On a version change, the relay tries one `VACUUM INTO` before checking for pending migrations. This consistent read
allows the previous server to keep writing. A new database needs no copy. An empty marker in the snapshots folder
records the attempt. Earlier builds clear it when they start. Returning to a version with a retained copy makes
another only if the newest copy is over a day old.

The relay skips this copy and logs why if it finds an interrupted attempt, runs out of space, encounters an error
or estimates more than 20 seconds at 25 MB/s. Older copies except the newest may go first to make room.
The two latest copies stay in `<DATA_DIR>/snapshots/relay-<UTC stamp>-before-v<version>.sqlite`. The version is
the incoming build. The log and `snapshots` show the last migration in the copy. Copies count toward `VOLUME_SOFT_CAP_MB`.

Pending migrations still require a separate copy under SQLite's exclusive lock. The relay waits up to 30 seconds
for the previous server to close, then replaces any copy it just made so rollback includes the last writes.
When making room for this copy, the relay keeps the newest sound copy from before the last migration and the
first sound one for this build unless it matches the live database's last migration. Under the lock, sound copies
that match the live database's last migration can go last. The first copy for a build can survive rotation as an extra
way back if an earlier build stopped between files.

- The relay refuses to migrate, with a log line and a non-zero exit, when another process has the database open (an old deploy
  still draining on the same volume keeps serving), when the volume has too little room for the copy even without the older
  snapshots, or when the copy cannot be made. The database has not changed in any of those cases. The platform's retry picks it
  up, except for lack of space: make the volume bigger first.
- A migration that fails closes the database, moves the snapshot back in its place, logs it and exits non-zero. So does
  a start-up check that fails after the migrations ran (a module's registration, or the DATA_KEY check). The runtime's sweeps and
  timers start only after every registration, so nothing but the migrations wrote since the copy.
- By hand: `node dist/snapshot.js snapshots` lists them with what each holds; `node dist/snapshot.js restore-snapshot [name]`
  restores the newest, or the named one (`DATA_DIR` as for the relay). It takes the same exclusive lock and refuses, changing
  nothing, while the relay or anything else has the database open: stop it first (on Railway, stop the deploy, then use a shell
  on the volume). The live database is replaced and its current state is not kept, so copy it first if you want it. Then start
  the build that ran BEFORE the failed update, the one that matches the snapshot's last migration, not the build named in the file:
  that build would migrate the database again.
- A restore changes only the database, not `media/`. At the next start, blobs the restored rows do not name move to
  `<DATA_DIR>/media/orphans/`. They are deleted 14 days later; if you put the live database back before then, they return to
  `media/` at the next start.
