import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { closeDb, getDb } from "@lib/db-map/db/postgres";
import { listRuns } from "./run-history.js";

// Temporary tables on a dedicated connection. Supply an isolated PostgreSQL database.
test("classify before paging and verify source version, time and cohort before clearing a stop", async (t) => {
  const url = process.env.MAP_RUN_RECOVERY_TEST_URL;
  assert.ok(
    url,
    "Set MAP_RUN_RECOVERY_TEST_URL to a disposable PostgreSQL database",
  );
  process.env.DB_MAP_URL = url;
  process.env.PG_POOL_MAX = "1";
  const db = getDb();
  t.after(closeDb);
  await db.query(`
    CREATE TEMP TABLE research_sources (id int, slug text);
    CREATE TEMP TABLE research_source_files (id int, logical_path text);
    CREATE TEMP TABLE research_source_file_versions (id int, source_file_id int, file_sha256 text, extractor_version text, status text, completed_at date);
    CREATE TEMP TABLE research_ingest_inventory (id int, logical_path text, scan_error text, missing_at date, file_sha256 text, extractor_version text, category_slug text, source_slug text, disposition text);
    CREATE TEMP TABLE research_ingest_runs (id uuid, source_id int default 1, source_file_version_id int, category_slug text default 'event', pipeline_versions jsonb default '{}',
      managed boolean default true, mode text default 'resume', status text, current_stage text, stop_reason text, options jsonb, counters jsonb default '{"scope_frozen":true}',
      created_at date default '2026-01-01', stopped_at date, verified_at date, heartbeat_at date, completed_at date);
    CREATE TEMP TABLE research_ingest_executions (id uuid, run_id uuid, status text, stop_reason text, started_at date, finished_at date);
    CREATE TEMP TABLE research_ingest_run_items (run_id uuid, source_record_id text, observation_id int);
    INSERT INTO research_sources VALUES (1,'source');
    INSERT INTO research_source_files VALUES (1,'capture');
    INSERT INTO research_source_file_versions SELECT i,1,'sha','v1','complete',date '2026-01-01' FROM generate_series(1,5) i;
  `);
  const run = async (
    version: number,
    status: string,
    opts: object,
    reason = "stage_error",
    verified: string | null = null,
  ) => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO research_ingest_runs(id,source_file_version_id,status,stop_reason,options,stopped_at,verified_at) VALUES($1,$2,$3,$4,$5,'2026-01-05',$6)`,
      [id, version, status, reason, opts, verified],
    );
    return id;
  };
  const item = async (id: string, record: string, obs: number) =>
    db.query("INSERT INTO research_ingest_run_items VALUES ($1,$2,$3)", [
      id,
      record,
      obs,
    ]);
  const full = await run(1, "failed", {});
  const missing = await run(1, "failed", { record: "missing" });
  const hit = await run(1, "failed", { record: "found" });
  const checkpoint = await run(1, "paused", {}, "stop_after_extract");
  const verified = await run(
    1,
    "succeeded",
    { limit: 1 },
    "requested_scope_verified",
    "2026-01-10",
  );
  await item(verified, "found", 10);
  const bounded = await run(1, "partial", { limit: 1 });
  await item(bounded, "found", 10);
  const changedObservation = await run(1, "partial", { limit: 1 });
  await item(changedObservation, "found", 11);
  const older = await run(
    2,
    "succeeded",
    {},
    "requested_scope_verified",
    "2026-01-02",
  );
  await item(older, "found", 10);
  const oldStop = await run(2, "failed", {});
  const otherVersion = await run(3, "failed", {});
  const restricted = await run(4, "failed", {});
  const onlyRetries = await run(
    4,
    "succeeded",
    { retryFailed: true },
    "requested_scope_verified",
    "2026-01-10",
  );
  await item(onlyRetries, "found", 10);
  const resumed = await run(
    5,
    "succeeded",
    {},
    "requested_scope_verified",
    "2026-01-10",
  );
  for (const [status, start, finish] of [
    ["failed", "2026-01-03", "2026-01-04"],
    ["succeeded", "2026-01-06", "2026-01-10"],
  ]) {
    await db.query(
      "INSERT INTO research_ingest_executions VALUES ($1,$2,$3,null,$4,$5)",
      [randomUUID(), resumed, status, start, finish],
    );
  }
  async function collect(view: "unresolved" | "recovered") {
    const ids: string[] = [];
    let before: string | null = null;
    do {
      const page = await listRuns(db, { view, status: null, limit: 2, before });
      assert.ok(page);
      ids.push(...page.runs.map((r) => r.id));
      before = page.next_before;
    } while (before);
    return ids.sort();
  }
  assert.deepEqual(
    await collect("unresolved"),
    [
      full,
      missing,
      changedObservation,
      oldStop,
      otherVersion,
      restricted,
    ].sort(),
  );
  assert.deepEqual(await collect("recovered"), [hit, bounded, resumed].sort());
  const complete = await run(
    3,
    "succeeded",
    {},
    "requested_scope_verified",
    "2026-01-10",
  );
  await item(complete, "found", 10);
  assert.ok((await collect("recovered")).includes(otherVersion));
  assert.ok(!(await collect("unresolved")).includes(checkpoint));
});
