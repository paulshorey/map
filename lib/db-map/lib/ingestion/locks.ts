/**
 * Database-wide advisory lock allocation. Two-int keys never overlap bigint keys, and every
 * key must be distinct: a session lock and a transaction lock on the same key block each other.
 *
 * Bigint keys:
 * - `CANONICAL_WRITER_LOCK`: per transaction, by every ingestion stage that writes canonical
 *   POIs (not the seed and KML/JSON import helper `insertPois`); also held by the matcher's
 *   session for a consolidation sweep (`holdCanonicalWriters`).
 * - `hashtextextended(source slug, 91831)`: one managed worker per source (execution.ts).
 *
 * Two-int keys in `INGEST_LOCK_NAMESPACE`: 1 worker admission (shared for a worker's
 * lifetime, exclusive for drain verification and cleanup), 2 the mutex for admission and
 * maintenance changes (both in sql/ingestion-control.ts), then the numbered constants below.
 */
export const INGEST_LOCK_NAMESPACE = 91832;
export const INVENTORY_SCAN_LOCK = 3;
/** Taken inside a transaction and waited for; normally held only until that transaction ends. */
export const CANONICAL_WRITER_LOCK = 0x5018a;
/**
 * Held for a whole `runMatch` call so two matchers never interleave; a second matcher fails
 * fast. It is deliberately not the canonical writer lock: another process that is merely
 * inside a canonical transaction (a rebuild, a review-flag refresh, an activation) makes the
 * matcher's own transactions wait their turn, and is not mistaken for a second matcher.
 * It does not keep canonical writers out: every matcher transaction that touches canonicals
 * must take `CANONICAL_WRITER_LOCK` itself.
 */
export const MATCH_GUARD_LOCK = 8;

type LockClient = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

/** Session lock; false when another matcher (any process, any host) already holds it. */
export async function tryMatchGuard(client: LockClient): Promise<boolean> {
  const { rows } = await client.query("SELECT pg_try_advisory_lock($1, $2) AS locked", [
    INGEST_LOCK_NAMESPACE,
    MATCH_GUARD_LOCK,
  ]);
  return rows[0]?.locked === true;
}

export async function releaseMatchGuard(client: LockClient): Promise<void> {
  await client.query("SELECT pg_advisory_unlock($1, $2)", [
    INGEST_LOCK_NAMESPACE,
    MATCH_GUARD_LOCK,
  ]);
}

/**
 * Session hold on the canonical writer lock, for work that reads canonicals and writes them
 * in later transactions (the consolidation sweep plans from one read, then applies). It waits
 * for any open canonical transaction, then keeps writers in other processes out until
 * released. The holder's own transactions still take the transaction lock: one session may
 * hold both. Release it, or close the connection; a pooled connection must not keep it.
 */
export async function holdCanonicalWriters(client: LockClient): Promise<void> {
  await client.query("SELECT pg_advisory_lock($1::bigint)", [CANONICAL_WRITER_LOCK]);
}

export async function releaseCanonicalWriters(client: LockClient): Promise<void> {
  await client.query("SELECT pg_advisory_unlock($1::bigint)", [CANONICAL_WRITER_LOCK]);
}
/** Held for its lifetime by the one import-queue worker (ingest:import-queue), on any host. */
export const IMPORT_QUEUE_LOCK = 4;
/** Set by the queue on the imports it launches; other full imports wait for the queue. */
export const IMPORT_QUEUE_ENV = "INGEST_IMPORT_QUEUE_ID";

/**
 * Whether an import-queue worker (any host) holds the queue lock exclusively in this database.
 * Plain full imports hold the same key in shared mode, so the two can never be admitted together.
 */
/** The queue id whose worker holds the queue lock (its connection's application_name). */
export async function importQueueLockHolder(db: {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<{ name: string | null }> }>;
}): Promise<string | null> {
  const { rows } = await db.query(
    `SELECT a.application_name AS name FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
     WHERE l.locktype='advisory' AND l.granted AND l.mode='ExclusiveLock'
       AND l.classid=$1::int::oid AND l.objid=$2::int::oid AND l.objsubid=2
       AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
     LIMIT 1`,
    [INGEST_LOCK_NAMESPACE, IMPORT_QUEUE_LOCK],
  );
  const name = rows[0]?.name ?? null;
  return name?.startsWith("import-queue:") ? name.slice("import-queue:".length) : name;
}

export async function importQueueActive(db: {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<{ held: boolean }> }>;
}): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted
       AND mode='ExclusiveLock' AND classid=$1::int::oid AND objid=$2::int::oid AND objsubid=2
       AND database=(SELECT oid FROM pg_database WHERE datname=current_database())) AS held`,
    [INGEST_LOCK_NAMESPACE, IMPORT_QUEUE_LOCK],
  );
  return !!rows[0]?.held;
}
/** Held exclusively for its whole run by every full-scope import (plain or queued), any host. */
export const FULL_IMPORT_LOCK = 5;
/** Serializes `ingest:import-queue start`/`resume` until the new worker holds the queue lock. */
export const IMPORT_QUEUE_START_LOCK = 6;
/**
 * Held for its whole life by every live import-queue worker (waiting or running), on a
 * connection named `import-queue:<id>`: the cross-host record of which queue is active.
 */
export const IMPORT_QUEUE_PRESENCE_LOCK = 7;

/** The queue id of the live queue worker (any host), from the presence lock holder. */
export async function importQueuePresenceHolder(db: {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<{ name: string | null }> }>;
}): Promise<string | null> {
  const { rows } = await db.query(
    `SELECT a.application_name AS name FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
     WHERE l.locktype='advisory' AND l.granted AND l.mode='ExclusiveLock'
       AND l.classid=$1::int::oid AND l.objid=$2::int::oid AND l.objsubid=2
       AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
     LIMIT 1`,
    [INGEST_LOCK_NAMESPACE, IMPORT_QUEUE_PRESENCE_LOCK],
  );
  const name = rows[0]?.name ?? null;
  if (!name) return null;
  return name.startsWith("import-queue:") ? name.slice("import-queue:".length) : name;
}

/**
 * Held for its whole run by `db:migrate`, so two runs never apply the same file.
 * `scripts/migrate.mjs` runs under plain Node and cannot import TypeScript, so
 * `scripts/migration-lock.mjs` repeats this number and the namespace; `locks.test.ts`
 * fails when they differ.
 */
export const MIGRATION_LOCK = 9;
