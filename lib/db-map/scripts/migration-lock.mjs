/**
 * Advisory lock keys used by migrate.mjs, which runs under plain Node and cannot import
 * TypeScript. They are allocated in lib/ingestion/locks.ts; lib/ingestion/locks.test.ts
 * fails when the two files disagree.
 */
export const LOCK_NAMESPACE = 91832;
/** Held for its whole run by `db:migrate`, so two runs never apply the same file. */
export const MIGRATION_LOCK = 9;
/** Held shared by every admitted ingestion worker for its whole life (sql/ingestion-control.ts). */
export const WORKER_ADMISSION_LOCK = 1;
