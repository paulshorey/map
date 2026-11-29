/**
 * Apply pending SQL migrations, one run at a time per database.
 *
 *   node scripts/migrate.mjs            apply pending files
 *   node scripts/migrate.mjs --deploy   the same, but only in a Railway environment that owns a database
 *
 * migrations/README.md describes the rules this enforces.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { Client } from "pg";
import {
  LOCK_NAMESPACE,
  MIGRATION_LOCK,
  WORKER_ADMISSION_LOCK,
} from "./migration-lock.mjs";

function milliseconds(name, fallback, minimum) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < minimum)
    throw new Error(
      `${name} must be a whole number of milliseconds, at least ${minimum}`,
    );
  return value;
}

const deployMode = process.argv.includes("--deploy");

// A deploy migrates only in the environments that own a database. Pull-request previews
// (named like `map-pr-113`) clone dev's settings, database URL included, and must not apply
// unmerged schema to that database. Railway sets the environment name for every deployment,
// however it was triggered; a deploy that cannot tell where it is fails instead of skipping.
const migratingEnvironments = ["dev", "production"];
if (deployMode) {
  const environment = process.env.RAILWAY_ENVIRONMENT_NAME;
  if (!environment) {
    throw new Error(
      "RAILWAY_ENVIRONMENT_NAME is not set, so this deploy cannot tell whether it owns a database. " +
        "Nothing was applied. See the Deploys section of lib/db-map/migrations/README.md.",
    );
  }
  if (!migratingEnvironments.includes(environment)) {
    console.log(
      `Skipping migrations: environment "${environment}" is not one of ${migratingEnvironments.join(", ")}.`,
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

/** How long to wait for another migration run to finish. */
const runLockWaitMs = milliseconds("MIGRATE_LOCK_WAIT_MS", 120_000, 0);
/** How long one migration may wait for a table lock before giving up. Zero would mean no limit. */
const tableLockTimeoutMs = milliseconds(
  "MIGRATE_TABLE_LOCK_TIMEOUT_MS",
  15_000,
  1,
);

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
      [LOCK_NAMESPACE, MIGRATION_LOCK],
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
 * is what the process-control runbook forbids, so pending files are refused while one is
 * running.
 *
 * This is a check and not a hold; maintenance mode is what keeps a new worker from starting.
 * Holding the lock for the run was tried: a worker that starts meanwhile then waits on this
 * session while CREATE INDEX CONCURRENTLY waits on that worker's snapshot, and PostgreSQL
 * ends the deadlock by failing the index build, leaving an invalid index.
 */
async function refuseWhileWorkersRun(client, pending) {
  if (process.env.MIGRATE_ALLOW_ACTIVE_INGEST === "1") return;
  const { rows } = await client.query(
    "SELECT pg_try_advisory_lock($1::int, $2::int) AS idle",
    [LOCK_NAMESPACE, WORKER_ADMISSION_LOCK],
  );
  if (rows[0].idle) {
    await client.query("SELECT pg_advisory_unlock($1::int, $2::int)", [
      LOCK_NAMESPACE,
      WORKER_ADMISSION_LOCK,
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

/** Run `work` in a transaction whose waits for table locks are bounded; undo it on failure. */
async function boundedTransaction(client, work) {
  await client.query("BEGIN");
  try {
    await client.query(`SET LOCAL lock_timeout = ${tableLockTimeoutMs}`);
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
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
  try {
    await boundedTransaction(client, async () => {
      if (executableSql.trim()) await client.query(executableSql);
      await client.query(
        "INSERT INTO public.schema_migrations_cursor(filename, checksum) VALUES ($1, $2)",
        [file, checksum],
      );
    });
  } catch (error) {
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
  const history = await boundedTransaction(client, async () => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations_cursor (
        filename text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    return client.query(
      "SELECT filename, checksum FROM public.schema_migrations_cursor ORDER BY filename",
    );
  });
  const applied = new Map(
    history.rows.map((row) => [row.filename, row.checksum]),
  );

  // Every applied file is checked before anything runs. Applied files that are not in this
  // checkout are left alone: a database shared between branches is often ahead of one of them.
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
      .query("SELECT pg_advisory_unlock_all()")
      .catch(() => undefined);
  }
} finally {
  // Closing the session releases the lock even when the unlock above could not run.
  await client.end().catch(() => undefined);
}
