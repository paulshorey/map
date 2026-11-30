/**
 * A run that stops while records wait for the model leaves no failure behind, and resumes.
 * Runs against the isolated location-assessment test database only; the model is mocked and
 * every other provider call is refused.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Pool } from "pg";

const connection = process.env.MAP_LOCATION_ASSESSMENT_TEST_URL;
const RECORDS = 8;

/** Remove the temporary source and everything its runs wrote, children first. */
async function removeFixture(db: Pool, slug: string) {
  const client = await db.connect();
  const runs = "(SELECT id FROM research_ingest_runs WHERE source_id=$1)";
  try {
    await client.query("BEGIN");
    const source = (
      await client.query("SELECT id FROM research_sources WHERE slug=$1", [slug])
    ).rows[0]?.id;
    if (source)
      for (const sql of [
        `DELETE FROM research_ingest_record_verifications WHERE run_id IN ${runs}`,
        `DELETE FROM research_ingest_tasks WHERE run_id IN ${runs}`,
        "DELETE FROM research_pois WHERE source_id=$1",
        `DELETE FROM research_normalization_requests WHERE run_id IN ${runs}`,
        `DELETE FROM research_ingest_provider_call_items WHERE call_id IN
           (SELECT id FROM research_ingest_provider_calls WHERE run_id IN ${runs})`,
        `DELETE FROM research_ingest_provider_calls WHERE run_id IN ${runs}`,
        `DELETE FROM research_pipeline_jobs WHERE run_id IN ${runs}`,
        `DELETE FROM research_ingest_attempts WHERE run_id IN ${runs}`,
        `DELETE FROM research_ingest_executions WHERE run_id IN ${runs}`,
        `DELETE FROM research_ingest_run_items WHERE run_id IN ${runs}`,
        `DELETE FROM research_ingest_run_records WHERE run_id IN ${runs}`,
        "DELETE FROM research_ingest_runs WHERE source_id=$1",
        `DELETE FROM research_source_file_versions WHERE source_file_id IN
           (SELECT id FROM research_source_files WHERE source_id=$1)`,
        "DELETE FROM research_source_files WHERE source_id=$1",
        "DELETE FROM research_sources WHERE id=$1",
      ])
        await client.query(sql, [source]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

test(
  "stopping during provider-backed normalization records no failure and the run resumes",
  { skip: !connection },
  async () => {
    const url = new URL(connection!);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
    assert.equal(url.search, "");
    assert.equal(url.pathname, "/map_location_assessment_test");
    // The orchestrator's helpers share the package pool; point it at the test database.
    process.env.DB_MAP_URL = connection!;
    const savedKey = process.env.FIREWORKS_API_KEY;
    process.env.FIREWORKS_API_KEY = "fixture";
    const originalFetch = globalThis.fetch;

    const { getDb, closeDb } = await import("../../lib/db/postgres.js");
    const { runOrchestration } = await import("./orchestrator.js");
    const { POI_ROOT } = await import("./source-file.js");
    const { ingestConfig } = await import("./config.js");
    const db = getDb();
    const slug = `interruption_test_${randomUUID().replaceAll("-", "")}`;
    const dir = await mkdtemp(resolve(POI_ROOT, "interruption-test-"));
    const file = resolve(dir, `${slug}.json`);
    let sourceId: string | undefined;

    const answer = (recordId: string) => ({
      record: {
        record_id: recordId,
        is_poi: true,
        invalid_reason: null,
        entity_kind: "place",
        display_name: "Interruption fixture camp",
        series_name: null,
        edition_year: null,
        aliases: [],
        description: null,
        venue: null,
        address: null,
        city: null,
        region: null,
        country_code: "US",
        website_candidate_id: null,
        phone_candidate_id: null,
        email_candidate_id: null,
        starts_at: null,
        ends_at: null,
        date_precision: null,
        attributes: [],
        warnings: [],
        evidence: [],
      },
    });
    let sent = 0,
      answered = 0,
      busyOnce = true;
    globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
      const target = String(input);
      if (!target.includes("/chat/completions"))
        throw new Error(`Unmocked provider call to ${new URL(target).host}`);
      sent++;
      // One busy reply puts the shared limiter into its cooldown, so the other claimed
      // records wait for admission. A moment later the run is asked to stop, as Ctrl-C would.
      if (busyOnce) {
        busyOnce = false;
        // A real signal passes its name to the listener.
        setTimeout(() => process.emit("SIGTERM", "SIGTERM"), 1500);
        return new Response(JSON.stringify({ error: { message: "busy" } }), {
          status: 429,
          headers: { "retry-after": "30" },
        });
      }
      const body = JSON.parse(String(init!.body));
      const packet = JSON.parse(body.messages.at(-1).content);
      answered++;
      return Response.json({
        model: ingestConfig.llm.model,
        choices: [
          {
            message: { content: JSON.stringify(answer(packet.record_id)) },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    }) as typeof fetch;

    try {
      await db.query(
        "INSERT INTO canonical_categories(slug,display_name,is_active) VALUES('campground','Campground',true) ON CONFLICT(slug) DO UPDATE SET is_active=true",
      );
      await writeFile(
        file,
        JSON.stringify(
          Array.from({ length: RECORDS }, (_, i) => ({
            source_record_id: `r${i + 1}`,
            name: `Interruption fixture camp ${i + 1}`,
            country_code: "US",
            lat: 40 + i / 100,
            lng: -105 - i / 100,
          })),
        ),
      );
      const opts = {
        file,
        category: "campground",
        dryRun: false,
        noLlm: false,
        shadow: false,
        retryFailed: false,
        stopAfter: "normalize" as const,
      };
      await runOrchestration(db, opts);
      process.exitCode = 0;
      // Records already admitted when the provider answered busy finish normally.
      const done = answered;

      const run = (
        await db.query(
          `SELECT r.* FROM research_ingest_runs r JOIN research_sources s ON s.id=r.source_id
           WHERE s.slug=$1 ORDER BY r.created_at DESC LIMIT 1`,
          [slug],
        )
      ).rows[0];
      assert.ok(run);
      sourceId = run.source_id;
      // The stop is a pause with its own reason, not a failure.
      assert.equal(run.status, "paused");
      assert.equal(run.stop_reason, "SIGTERM");
      assert.equal(run.fatal_error, null);

      const attempts = (
        await db.query(
          `SELECT status, error->>'status' AS http_status, error->>'code' AS code, count(*)::int AS n
           FROM research_ingest_attempts WHERE run_id=$1 AND stage='normalize' GROUP BY 1,2,3`,
          [run.id],
        )
      ).rows;
      const count = (status: string) =>
        attempts.filter((a) => a.status === status).reduce((n, a) => n + a.n, 0);
      // The only failed attempt is the request the provider really rejected.
      assert.deepEqual(
        attempts.filter((a) => a.status === "failed").map((a) => [a.http_status, a.n]),
        [["429", 1]],
      );
      assert.equal(count("succeeded"), done);
      // Records refused while waiting for admission are paused, never failed.
      assert.ok(count("paused") >= 1, JSON.stringify(attempts));
      assert.equal(count("interrupted"), 0);

      const states = (
        await db.query(
          `SELECT normalization_state, count(*)::int AS n FROM research_pois
           WHERE source_id=$1 GROUP BY 1`,
          [sourceId],
        )
      ).rows;
      const inState = (state: string) => states.find((s) => s.normalization_state === state)?.n ?? 0;
      // No record is labelled failed: neither the refused ones nor the one in provider recovery.
      assert.equal(inState("failed") + inState("active_stale"), 0, JSON.stringify(states));
      assert.equal(inState("pending"), RECORDS - done, JSON.stringify(states));

      // Every request row is a request that was sent; only the 429 failed.
      const requests = (
        await db.query(
          `SELECT status, count(*)::int AS n FROM research_normalization_requests
           WHERE run_id=$1 GROUP BY 1`,
          [run.id],
        )
      ).rows;
      assert.equal(
        requests.reduce((n, r) => n + r.n, 0),
        sent,
        JSON.stringify(requests),
      );
      assert.equal(requests.find((r) => r.status === "failed")?.n, 1);
      assert.equal(requests.find((r) => r.status === "started"), undefined);

      const tasks = (
        await db.query(
          `SELECT state, count(*)::int AS n FROM research_ingest_tasks
           WHERE run_id=$1 AND stage='normalize' GROUP BY 1`,
          [run.id],
        )
      ).rows;
      const taskState = (state: string) => tasks.find((t) => t.state === state)?.n ?? 0;
      assert.equal(taskState("succeeded"), done, JSON.stringify(tasks));
      assert.equal(taskState("quarantined") + taskState("running"), 0, JSON.stringify(tasks));
      assert.equal(
        (
          await db.query(
            "SELECT count(*)::int AS n FROM research_ingest_issues WHERE run_id=$1",
            [run.id],
          )
        ).rows[0].n,
        0,
      );

      // The same run resumes from its checkpoints and finishes the stage.
      const sentBefore = sent;
      await runOrchestration(db, { ...opts, resume: run.id });
      process.exitCode = 0;
      assert.equal(sent - sentBefore, RECORDS - done);
      const after = (
        await db.query(
          `SELECT r.status, r.stop_reason,
             (SELECT count(*)::int FROM research_pois WHERE source_id=r.source_id
               AND normalization_state IN ('active','degraded','rejected')) AS normalized,
             (SELECT count(*)::int FROM research_ingest_attempts WHERE run_id=r.id AND status='failed') AS failed
           FROM research_ingest_runs r WHERE r.id=$1`,
          [run.id],
        )
      ).rows[0];
      assert.equal(after.status, "paused");
      assert.equal(after.stop_reason, "stop_after_normalize");
      assert.equal(after.normalized, RECORDS);
      assert.equal(after.failed, 1);

      // The database accepted an operator pause after the last heartbeat, just as
      // the final provider call reported quota. Both terminal rows must retain the pause.
      const { Execution, lockSource } = await import("./execution.js");
      const { pauseIngestion } = await import("../../sql/ingestion-inventory.js");
      const execution = await Execution.start(db, run.id, opts, await lockSource(db, slug));
      try {
        await pauseIngestion(db, run.id);
        const outcome = await execution.finish("waiting_budget", "provider_daily_quota");
        assert.deepEqual(outcome, { status: "paused", reason: "pause_requested" });
        const { rows } = await db.query(
          `SELECT status, stop_reason FROM research_ingest_runs WHERE id=$1
           UNION ALL SELECT status, stop_reason FROM research_ingest_executions WHERE id=$2`,
          [run.id, execution.id],
        );
        assert.deepEqual(rows, Array(2).fill({ status: "paused", stop_reason: "pause_requested" }));
      } finally {
        await execution.finish("failed", "test_cleanup");
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (savedKey === undefined) delete process.env.FIREWORKS_API_KEY;
      else process.env.FIREWORKS_API_KEY = savedKey;
      await rm(dir, { recursive: true, force: true });
      await removeFixture(db, slug).catch((error: Error) =>
        console.error("Fixture rows were left in the test database:", error.message),
      );
      await closeDb();
    }
  },
);
