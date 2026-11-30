Forward-only SQL migrations. Naming: `YYYYMMDDHHMM__snake_case_description.sql`.

Each file is wrapped in a transaction by `scripts/migrate.mjs` — do not add `BEGIN`/`COMMIT`.

For `CREATE INDEX CONCURRENTLY`, add `-- cursor:no-transaction` at the top of the file. Such a
file is sent as one query, so it must hold exactly one statement: PostgreSQL runs a
multi-statement query in an implicit transaction, where `CONCURRENTLY` is rejected.

## What `db:migrate` guarantees

- **One run at a time.** A run holds the session advisory lock `MIGRATION_LOCK`
  (`lib/ingestion/locks.ts`) from start to finish. A second run, such as another agent or a
  deploy, waits up to two minutes, then sees the first run's work and applies only what is
  still pending. Without the lock both runs would try the same file.
- **Refused while an import is running.** Pending files are refused while an ingestion worker
  is running. The runner holds the exclusive admission lock through the last file. New
  workers fail admission immediately and can retry after the migration finishes. Follow
  [process control](../../../data/poi-ingestion.md#process-control-and-maintenance): enter
  maintenance, wait for workers to stop, then migrate. `MIGRATE_ALLOW_ACTIVE_INGEST=1`
  overrides this for a change no worker can see.
- **Bounded waits for table locks.** A transactional file gives up after 15 seconds when
  another session holds a table it needs, and is rolled back. Otherwise the waiting
  `ALTER TABLE` would queue every later query on that table behind itself.
- **Checked history.** A file that changed after it was applied stops the run before anything
  is applied.

## Deploys

Where the pre-deploy command has been applied, Railway runs `db:migrate:deploy` before each
deployment starts (`.railway/railway.ts`). The
[Railway runbook](../../../.railway/README.md#live-service-contract) records which
environments have it. It migrates only in the Railway environments named `dev` and
`production`. Pull-request previews share the dev database and skip it, so opening a pull
request never applies an unmerged migration. A failed migration fails the deployment and
leaves the previous one serving.
