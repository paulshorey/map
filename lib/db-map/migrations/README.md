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
- **Refused while an import is running.** Pending files are refused while an ingestion worker
  is running, because a worker must not see the schema change beneath it. Follow
  [process control](../../../data/poi-ingestion.md#process-control-and-maintenance): enter
  maintenance, wait for workers to stop, then migrate. `MIGRATE_ALLOW_ACTIVE_INGEST=1`
  overrides this for a change no worker can see. The check runs once, before the first file,
  and does not keep a worker from starting afterwards; maintenance does that. A deploy runs
  without maintenance, so a worker started during those seconds can see the change.
- **Bounded waits for table locks.** A transactional file gives up after 15 seconds
  (`MIGRATE_TABLE_LOCK_TIMEOUT_MS`) when another session holds a table it needs, and is
  rolled back. Otherwise the waiting `ALTER TABLE` would queue every later query on that
  table behind itself. `-- cursor:no-transaction` files have no such limit: a
  `CREATE INDEX CONCURRENTLY` that gave up midway would leave an invalid index.
- **Checked history.** A file that changed after it was applied stops the run before anything
  is applied.

The run lock is a session lock, so `DB_MAP_URL` must be a direct connection, not a
transaction-mode pooler.

A `-- cursor:no-transaction` file and its history row are two separate commits. If the run
stops between them, or the statement fails partway, the file is still pending and the next
run sends it again. First look at the index that file names (`\d <name>` in `psql`). If it
is this file's index, left invalid or fully built, drop it
(`DROP INDEX CONCURRENTLY <name>`) so the file can run from the start. If it is on another
table or has other columns, the name was already taken: leave it and rename the new index.

## Deploys

Where the pre-deploy command has been applied, Railway runs `db:migrate:deploy` before each
deployment starts (`.railway/railway.ts`). The
[Railway runbook](../../../.railway/README.md#live-service-contract) records which
environments have it. It migrates only in the Railway environments named `dev` and `production`
(`RAILWAY_ENVIRONMENT_NAME`). Pull-request previews are separate environments named like
`map-pr-113` that share the dev database; they skip it, so opening a pull request never
applies an unmerged migration. A service with no `DB_MAP_URL` skips it too. Each skip logs
its reason, and a successful run ends with `Migrations complete`. If Railway does not
provide the environment name the command fails rather than skipping, so a deploy cannot
quietly stop migrating.

A failed migration fails the deployment and leaves the previous one serving. Because the old
deployment keeps running during the migration, make each change compatible with the code
already deployed.

## Keep data backfills out of migrations

A migration changes structure. A statement that rewrites every row of a large table holds
its locks for the whole rewrite, runs again on every fresh database, and duplicates rules
that already live in code. Put the backfill in a script and run it after migrating, for
example `ingest:review-flags --refresh`, which updates only the rows that changed. The three
`20261106…review_flags…backfill` files predate this rule; applied files are never edited.
