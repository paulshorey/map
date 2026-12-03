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
    CREATE TEMP TABLE research_source_file_versions (id int, source_file_id int, file_sha256 text, extractor_version text, status text, completed_at timestamptz);
    CREATE TEMP TABLE research_ingest_inventory (id int, logical_path text, scan_error text, missing_at timestamptz, file_sha256 text, extractor_version text, category_slug text, source_slug text, disposition text);
    CREATE TEMP TABLE research_ingest_runs (id uuid, source_id int default 1, source_file_version_id int, category_slug text default 'event', pipeline_versions jsonb default '{}',
      managed boolean default true, mode text default 'resume', status text, current_stage text, stop_reason text, options jsonb, counters jsonb default '{"scope_frozen":true}',
      created_at timestamptz default '2026-01-01', stopped_at timestamptz, verified_at timestamptz, heartbeat_at timestamptz, completed_at timestamptz);
    CREATE TEMP TABLE research_ingest_executions (id uuid, run_id uuid, status text, stop_reason text, started_at timestamptz, finished_at timestamptz, heartbeat_at timestamptz);
    CREATE TEMP TABLE research_ingest_attempts (run_id uuid, stage text, target_key text, status text, finished_at timestamptz);
    CREATE TEMP TABLE research_ingest_run_items (run_id uuid, source_record_id text, observation_id int);
    INSERT INTO research_sources VALUES (1,'source');
    INSERT INTO research_source_files VALUES (1,'capture');
    INSERT INTO research_source_file_versions SELECT i,1,'sha-' || (CASE WHEN i=3 THEN 1 ELSE i END),
      CASE WHEN i=3 THEN 'old-extractor' ELSE 'v1' END,'complete','2026-01-01' FROM generate_series(1,7) i;
    INSERT INTO research_ingest_inventory VALUES (1,'capture',null,null,'sha-1','v1','event','source','import');
  `);
  const run = async (
    version: number,
    status: string,
    opts: object,
    reason = "stage_error",
    verified: string | null = null,
    frozen = true,
  ) => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO research_ingest_runs(id,source_file_version_id,status,stop_reason,options,stopped_at,verified_at,counters)
       VALUES($1,$2,$3,$4,$5,'2026-01-05',$6,jsonb_build_object('scope_frozen',$7::boolean))`,
      [id, version, status, reason, opts, verified, frozen],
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
  const hit = await run(1, "failed", { record: "found" }, "stage_error", null, false);
  const changedExplicit = await run(1, "failed", { record: "found" });
  await item(changedExplicit, "found", 11);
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
  const retry = await run(1, "partial", { retryFailed: true });
  await item(retry, "found", 10);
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
  await db.query("UPDATE research_ingest_runs SET verified_at='2026-01-05 09:00Z' WHERE id=$1", [older]);
  await db.query("UPDATE research_ingest_runs SET stopped_at='2026-01-05 10:00Z' WHERE id=$1", [oldStop]);
  await db.query("INSERT INTO research_ingest_attempts VALUES($1,'extract','file','succeeded','2026-01-05 08:00Z')", [older]);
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
  const fullFrozen = await run(6, "failed", {});
  await item(fullFrozen, "found", 11);
  const fullUnfrozen = await run(6, "failed", {}, "stage_error", null, false);
  const consolidate = await run(6, "failed", { consolidate: true }, "stage_error", null, false);
  const fullReplacement = await run(6, "succeeded", {}, "requested_scope_verified", "2026-01-10");
  await item(fullReplacement, "found", 10);
  await db.query("INSERT INTO research_ingest_attempts VALUES($1,'extract','file','reused','2026-01-06')", [fullReplacement]);
  const noWholeFileProof = await run(7, "failed", {}, "stage_error", null, false);
  const noExtractionReceipt = await run(7, "succeeded", {}, "requested_scope_verified", "2026-01-10");
  await item(noExtractionReceipt, "found", 10);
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
      "INSERT INTO research_ingest_executions VALUES ($1,$2,$3,null,$4,$5,$5)",
      [randomUUID(), resumed, status, start, finish],
    );
  }
  const staleFirst = await run(5, "running", {});
  const activeFirst = await run(5, "running", {});
  const activeRetry = await run(5, "running", {});
  await db.query(`INSERT INTO research_ingest_executions VALUES
    ($1,$2,'running',null,now()-interval '5 minutes',null,now()-interval '4 minutes'),
    ($3,$4,'running',null,now()-interval '5 minutes',null,now()),
    ($5,$6,'failed','stage_error',now()-interval '10 minutes',now()-interval '6 minutes',now()-interval '6 minutes'),
    ($7,$6,'running',null,now()-interval '2 minutes',null,now())`,
    [randomUUID(),staleFirst,randomUUID(),activeFirst,randomUUID(),activeRetry,randomUUID()]);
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
      changedExplicit,
      changedObservation,
      oldStop,
      otherVersion,
      restricted,
      fullFrozen,
      consolidate,
      noWholeFileProof,
      staleFirst,
      activeRetry,
    ].sort(),
  );
  assert.deepEqual(await collect("recovered"), [hit, bounded, retry, resumed, fullUnfrozen].sort());
  await db.query("INSERT INTO research_ingest_attempts VALUES($1,'consolidate','global','succeeded','2026-01-07')", [fullReplacement]);
  assert.ok((await collect("recovered")).includes(consolidate));
  const triage = await listRuns(db, { view: "unresolved", status: null, limit: 50, before: null });
  assert.equal(triage?.runs.find((r) => r.id === staleFirst)?.stale_heartbeat, true);
  assert.equal(triage?.runs.find((r) => r.id === activeRetry)?.stale_heartbeat, false);
  assert.equal(triage?.runs.find((r) => r.id === otherVersion)?.source_version_state, "extractor_changed");
  const complete = await run(
    3,
    "succeeded",
    {},
    "requested_scope_verified",
    "2026-01-10",
  );
  await item(complete, "found", 10);
  await db.query("INSERT INTO research_ingest_attempts VALUES($1,'extract','file','succeeded','2026-01-06')", [complete]);
  await db.query("UPDATE research_ingest_runs SET mode='shadow' WHERE id=$1", [complete]);
  assert.ok((await collect("unresolved")).includes(otherVersion));
  await db.query("UPDATE research_ingest_runs SET mode='resume', category_slug='other' WHERE id=$1", [complete]);
  assert.ok((await collect("unresolved")).includes(otherVersion));
  await db.query("UPDATE research_ingest_runs SET category_slug='event',pipeline_versions='{\"extractor\":\"other\"}' WHERE id=$1", [complete]);
  assert.ok((await collect("unresolved")).includes(otherVersion));
  await db.query("UPDATE research_ingest_runs SET pipeline_versions='{}' WHERE id=$1", [complete]);
  // A subsequent extraction attempt may change the file version's latest status.
  await db.query("UPDATE research_source_file_versions SET status='partial',completed_at=NULL WHERE id=3");
  assert.ok((await collect("recovered")).includes(otherVersion));
  assert.ok(!(await collect("unresolved")).includes(checkpoint));
});
