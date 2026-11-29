/**
 * Apply pending SQL migrations, one run at a time per database.
 *
 *   node scripts/migrate.mjs            apply pending files
 *   node scripts/migrate.mjs --deploy   the same, but only when a long-lived branch is deploying
 *
 * migrations/README.md describes the rules this enforces.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { Client } from "pg";

function milliseconds(name, fallback) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < 0)
    throw new Error(`${name} must be a whole number of milliseconds`);
  return value;
}

const deployMode = process.argv.includes("--deploy");
const strict = process.env.MIGRATE_STRICT === "1";
/** How long to wait for another migration run to finish. */
const runLockWaitMs = milliseconds("MIGRATE_LOCK_WAIT_MS", 120_000);
/** How long one migration may wait for a table lock before giving up. */
const tableLockTimeoutMs = milliseconds("MIGRATE_TABLE_LOCK_TIMEOUT_MS", 15_000);

// A deploy migrates only for the branches that own an environment. Pull-request previews
// inherit the dev service's settings and database, and must not apply unreviewed schema.
if (deployMode) {
  const branches = (process.env.MIGRATE_DEPLOY_BRANCHES || "main,prod")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  const branch = process.env.RAILWAY_GIT_BRANCH;
  if (!branch || !branches.includes(branch)) {
    console.log(
      `Skipping migrations: deploying branch ${branch ? `"${branch}"` : "(RAILWAY_GIT_BRANCH is not set)"} is not one of ${branches.join(", ")}.`,
    );
    process.exit(0);
  }
  // A service deployed without a database has nothing to migrate and must still deploy.
  if (!process.env.DB_MAP_URL) {
    console.log("Skipping migrations: DB_MAP_URL is not set for this service.");
    process.exit(0);
  }
}

const connectionString = process.env.DB_MAP_URL;
if (!connectionString) {
  throw new Error("DB_MAP_URL is required");
}

// Advisory lock keys are allocated in one file; this run's key is read from there.
const locksSource = await fs.readFile(
  new URL("../lib/ingestion/locks.ts", import.meta.url),
  "utf8",
);
function lockKey(name) {
  const match = locksSource.match(
    new RegExp(`^export const ${name} = (\\d+);`, "m"),
  );
  if (!match) throw new Error(`${name} not found in lib/ingestion/locks.ts`);
  return Number(match[1]);
}
const lockNamespace = lockKey("INGEST_LOCK_NAMESPACE");
const migrationLock = lockKey("MIGRATION_LOCK");
/** Every admitted ingestion worker holds (namespace, 1) shared: sql/ingestion-control.ts. */
const workerAdmissionLock = 1;

const migrationsDir = path.resolve("migrations");
const files = (await fs.readdir(migrationsDir))
  .filter((name) => name.endsWith(".sql"))
  .sort();

function sanitizeExecutableSql(sql) {
  return sql
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("\\"))
    .filter((line) => line.trim() !== "CREATE SCHEMA public;")
    .filter(
      (line) =>
        line.trim() !== "COMMENT ON SCHEMA public IS 'standard public schema';",
    )
    .join("\n");
}

function shouldUseTransaction(sql) {
  return !sql
    .split(/\r?\n/)
    .some((line) => line.trim() === "-- cursor:no-transaction");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait a bounded time for the run lock; the second of two runs then sees the first one's work. */
async function acquireRunLock(client) {
  const deadline = Date.now() + runLockWaitMs;
  let announced = false;
  for (;;) {
    const { rows } = await client.query(
      "SELECT pg_try_advisory_lock($1::int, $2::int) AS locked",
      [lockNamespace, migrationLock],
    );
    if (rows[0].locked) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `Another migration run still held the lock after ${Math.round(runLockWaitMs / 1000)}s. ` +
          "Nothing was applied. Wait for it to finish, then run again.",
      );
    }
    if (!announced) {
      console.log("Another migration run holds the lock; waiting for it.");
      announced = true;
    }
    await sleep(Math.min(1000, Math.max(50, deadline - Date.now())));
  }
}

/**
 * Ingestion workers hold a shared lock for their whole life. Changing the schema under one
 * is what the process-control runbook forbids, so pending files wait until none is running.
 * This is a check, not a hold: a worker admitted during the migration is not stopped.
 */
async function refuseWhileWorkersRun(client, pending) {
  if (process.env.MIGRATE_ALLOW_ACTIVE_INGEST === "1") return;
  const { rows } = await client.query(
    "SELECT pg_try_advisory_lock($1::int, $2::int) AS idle",
    [lockNamespace, workerAdmissionLock],
  );
  if (rows[0].idle) {
    await client.query("SELECT pg_advisory_unlock($1::int, $2::int)", [
      lockNamespace,
      workerAdmissionLock,
    ]);
    return;
  }
  throw new Error(
    `Refusing to apply ${pending.length} pending migration(s) while an ingestion worker is running: ` +
      `${pending.join(", ")}. Nothing was applied. Enter maintenance and wait for workers to stop ` +
      "(pnpm --filter @lib/db-map ingest:control list --json), then run again. " +
      "Set MIGRATE_ALLOW_ACTIVE_INGEST=1 only for a change no worker can see.",
  );
}

function warnOrFail(message) {
  if (strict) throw new Error(message);
  console.warn(`WARNING: ${message}`);
}

async function applyFile(client, { file, sql, checksum }) {
  const executableSql = sanitizeExecutableSql(sql);
  console.log(`apply ${file}`);
  if (!shouldUseTransaction(sql)) {
    // No lock_timeout: CREATE INDEX CONCURRENTLY waits for older transactions by design,
    // and giving up midway would leave an invalid index behind.
    if (executableSql.trim()) await client.query(executableSql);
    await client.query(
      "INSERT INTO public.schema_migrations_cursor(filename, checksum) VALUES ($1, $2)",
      [file, checksum],
    );
    return;
  }
  await client.query("BEGIN");
  try {
    await client.query(`SET LOCAL lock_timeout = ${tableLockTimeoutMs}`);
    if (executableSql.trim()) await client.query(executableSql);
    await client.query(
      "INSERT INTO public.schema_migrations_cursor(filename, checksum) VALUES ($1, $2)",
      [file, checksum],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (error?.code === "55P03") {
      throw new Error(
        `${file} could not get a table lock within ${Math.round(tableLockTimeoutMs / 1000)}s: another ` +
          "session is using that table. This file was rolled back. Run again when the table is idle.",
        { cause: error },
      );
    }
    throw error;
  }
}

async function migrate(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations_cursor (
      filename text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  const applied = new Map(
    (
      await client.query(
        "SELECT filename, checksum FROM public.schema_migrations_cursor ORDER BY filename",
      )
    ).rows.map((row) => [row.filename, row.checksum]),
  );

  // A database shared between branches can be ahead of this checkout.
  const missing = [...applied.keys()].filter((name) => !files.includes(name));
  if (missing.length > 0) {
    warnOrFail(
      `${missing.length} applied migration(s) are not in this checkout: ${missing.join(", ")}. ` +
        "The database is ahead of this branch, or a file was renamed or deleted.",
    );
  }

  const pending = [];
  for (const file of files) {
    const sql = await fs.readFile(path.join(migrationsDir, file), "utf8");
    const checksum = crypto.createHash("sha256").update(sql).digest("hex");
    if (!applied.has(file)) {
      pending.push({ file, sql, checksum });
    } else if (applied.get(file) !== checksum) {
      throw new Error(
        `Checksum mismatch for applied migration ${file}: the file changed after it was applied. ` +
          "Nothing was applied. Restore the file and add a new migration instead.",
      );
    } else {
      console.log(`skip ${file}`);
    }
  }

  const newestApplied = [...applied.keys()]
    .filter((name) => files.includes(name))
    .pop();
  const outOfOrder = pending
    .map((entry) => entry.file)
    .filter((file) => newestApplied !== undefined && file < newestApplied);
  if (outOfOrder.length > 0) {
    warnOrFail(
      `${outOfOrder.length} pending migration(s) sort before the newest applied one (${newestApplied}): ` +
        `${outOfOrder.join(", ")}. They run after migrations they were written before.`,
    );
  }

  if (pending.length === 0) {
    console.log("Migrations complete (none pending)");
    return;
  }
  await refuseWhileWorkersRun(
    client,
    pending.map((entry) => entry.file),
  );
  for (const entry of pending) await applyFile(client, entry);
  console.log(`Migrations complete (${pending.length} applied)`);
}

const client = new Client({ connectionString, application_name: "db-migrate" });
await client.connect();
try {
  await acquireRunLock(client);
  try {
    await migrate(client);
  } finally {
    await client
      .query("SELECT pg_advisory_unlock($1::int, $2::int)", [
        lockNamespace,
        migrationLock,
      ])
      .catch(() => undefined);
  }
} finally {
  // Closing the session releases the lock even when the unlock above could not run.
  await client.end().catch(() => undefined);
}
