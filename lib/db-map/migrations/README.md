Forward-only SQL migrations. Naming: `YYYYMMDDHHMM__snake_case_description.sql`.

Each file is wrapped in a transaction by `scripts/migrate.mjs` — do not add `BEGIN`/`COMMIT`.

For `CREATE INDEX CONCURRENTLY`, add `-- cursor:no-transaction` at the top of the file. Such a
file is sent as one query, so it must hold exactly one statement: PostgreSQL runs a
multi-statement query in an implicit transaction, where `CONCURRENTLY` is rejected.

## What `db:migrate` guarantees

- **One run at a time.** A run holds the session advisory lock `MIGRATION_LOCK`
  (`lib/ingestion/locks.ts`) from start to finish. A second run, such as another agent or a
  deploy, waits up to two minutes (`MIGRATE_LOCK_WAIT_MS`), then sees the first run's work and
  applies only what is still pending. Without the lock both runs would try the same file.
- **Never under a running import.** Pending files are refused while an ingestion worker is
  running, because a worker must not see the schema change beneath it. Follow
  [process control](../../../data/poi-ingestion.md#process-control-and-maintenance): enter
  maintenance, wait for workers to stop, then migrate. `MIGRATE_ALLOW_ACTIVE_INGEST=1`
  overrides this for a change no worker can see. The check runs once, before the first file.
- **Bounded waits for table locks.** A transactional file gives up after 15 seconds
  (`MIGRATE_TABLE_LOCK_TIMEOUT_MS`) when another session holds a table it needs, and is
  rolled back. Otherwise the waiting `ALTER TABLE` would queue every later query on that
  table behind itself. `-- cursor:no-transaction` files have no such limit.
- **Checked history.** A changed file that was already applied stops the run. An applied file
  missing from the checkout, or a pending file that sorts before the newest applied one, is
  reported as a warning: the shared database is often ahead of a branch. `MIGRATE_STRICT=1`
  turns both warnings into errors.

## Deploys

Railway runs `db:migrate:deploy` before each deployment starts (`.railway/railway.ts`). It
migrates only when `main` or `prod` is the deploying branch (`RAILWAY_GIT_BRANCH`,
override with `MIGRATE_DEPLOY_BRANCHES`). Pull-request previews share the dev database and
skip it, so an unmerged migration is never applied by opening a pull request. A service with
no `DB_MAP_URL` skips it too. A failed
migration fails the deployment and leaves the previous one serving. Because the old
deployment keeps running during the migration, make each change compatible with the code
already deployed.

## Keep data backfills out of migrations

A migration changes structure. A statement that rewrites every row of a large table holds
its locks for the whole rewrite, runs again on every fresh database, and duplicates rules
that already live in code. Put the backfill in a script and run it after migrating, for
example `ingest:review-flags --refresh`, which updates only the rows that changed. The three
`20261106…review_flags…backfill` files predate this rule; applied files are never edited.
