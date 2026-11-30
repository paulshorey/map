import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { admitWorker } from "../sql/ingestion-control.js";

const connection = process.env.MAP_LOCATION_ASSESSMENT_TEST_URL;
const runner = fileURLToPath(new URL("./migrate.mjs", import.meta.url));

test(
  "pending migrations exclude late worker admission until the last file commits",
  { skip: !connection },
  async () => {
    const url = new URL(connection!);
    assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
    assert.equal(url.search, "");
    assert.equal(url.pathname, "/map_location_assessment_test");

    const db = new pg.Pool({ connectionString: connection });
    const gate = await db.connect();
    const worker = await db.connect();
    const cwd = await mkdtemp(join(tmpdir(), "map-migration-"));
    const file = `admission-fixture-${randomUUID()}.sql`;
    try {
      await mkdir(join(cwd, "migrations"));
      const {
        rows: [{ pid }],
      } = await gate.query("SELECT pg_backend_pid() AS pid");
      await gate.query("SELECT pg_advisory_lock(71342, $1)", [pid]);
      await writeFile(
        join(cwd, "migrations", file),
        `SELECT pg_advisory_xact_lock(71342, ${pid});`,
      );
      const run = promisify(execFile)(process.execPath, [runner], {
        cwd,
        env: {
          ...process.env,
          DB_MAP_URL: connection,
          MIGRATE_ALLOW_ACTIVE_INGEST: "0",
        },
        timeout: 15000,
      });
      // Attach both handlers now so an early process error is reported when awaited below.
      const result = run.then(
        () => null,
        (error: Error) => error,
      );
      try {
        const deadline = Date.now() + 8000;
        while (true) {
          const waiting = await gate.query(
            "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=71342 AND objid=$1 AND NOT granted",
            [pid],
          );
          if (waiting.rowCount) break;
          assert.ok(
            Date.now() < deadline,
            "migration never reached the pending file",
          );
          await delay(20);
        }
        await worker.query("BEGIN");
        await worker.query("SET LOCAL statement_timeout = '1s'");
        await assert.rejects(admitWorker(worker), /Worker admission is locked/);
        await worker.query("ROLLBACK");
      } finally {
        await gate.query("SELECT pg_advisory_unlock(71342, $1)", [pid]);
        const error = await result;
        if (error) throw error;
      }
      await worker.query("BEGIN");
      await admitWorker(worker);
      await worker.query("COMMIT");
      assert.equal(
        (
          await gate.query(
            "SELECT 1 FROM schema_migrations_cursor WHERE filename=$1",
            [file],
          )
        ).rowCount,
        1,
      );
    } finally {
      worker.release(true);
      await gate.query(
        "DELETE FROM schema_migrations_cursor WHERE filename=$1",
        [file],
      );
      gate.release(true);
      await db.end();
      await rm(cwd, { recursive: true, force: true });
    }
  },
);
