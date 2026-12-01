/**
 * Repeated occurrences in a capture with no ID field: each gets its own identity, a
 * same-date repeat is dropped, the file completes, and an identity left by an earlier
 * attempt at the same file version is retired. Runs against the isolated
 * location-assessment test database only.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";
import { runOrchestration } from "./orchestrator.js";
import { POI_ROOT } from "./source-file.js";

const connection = process.env.MAP_LOCATION_ASSESSMENT_TEST_URL;
test(
  "occurrences are separated, same-date repeats dropped, and leftovers of a stopped attempt retired",
  { skip: !connection },
  async () => {
    const url = new URL(connection!);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
    assert.equal(url.pathname, "/map_location_assessment_test");
    assert.equal(
      process.env.DB_MAP_URL,
      connection,
      "the pipeline must use the test database",
    );
    const db = new pg.Pool({ connectionString: connection, max: 4 });
    const slug = `occurrence_test_${randomUUID().slice(0, 8)}`;
    const dir = await mkdtemp(resolve(POI_ROOT, "occurrence-test-"));
    const file = resolve(dir, `${slug}.json`);
    const market = (start_date: string, booth_fee: number) => ({
      name: "Farmers Market",
      city: "Clinton Township",
      state: "MI",
      country: "US",
      start_date,
      booth_fee,
    });
    await writeFile(
      file,
      JSON.stringify([
        market("2026-05-09", 10),
        market("2026-06-13", 10),
        market("2026-06-13", 25),
        {
          name: "Art Fair",
          city: "Austin",
          state: "TX",
          country: "US",
          start_date: "2026-05-09",
        },
        // Nothing to identify or place this row by: dropped, and the file still completes.
        { name: "Somewhere Festival", start_date: "2026-07-01" },
      ]),
    );
    const options = {
      file,
      category: "art_fair",
      noLlm: true,
      dryRun: false,
      shadow: false,
      retryFailed: false,
      stopAfter: "extract" as const,
    };
    const active = async () =>
      (
        await db.query<{ source_record_id: string; edition: string | null }>(
          `SELECT rp.source_record_id, rp.identity_inputs->>'edition' AS edition
           FROM research_pois rp JOIN research_sources s ON s.id=rp.source_id
           WHERE s.slug=$1 AND rp.retired_at IS NULL ORDER BY 2 NULLS FIRST, 1`,
          [slug],
        )
      ).rows;
    try {
      await runOrchestration(db, options);
      process.exitCode = 0;
      const first = await active();
      assert.deepEqual(
        first.map((row) => row.edition),
        [null, "2026-05-09", "2026-06-13"],
        "two dated markets and the undated-identity art fair",
      );
      const { rows: dropped } = await db.query(
        `SELECT rr.last_error_class FROM research_ingest_run_records rr
         JOIN research_ingest_runs r ON r.id=rr.run_id JOIN research_sources s ON s.id=r.source_id
         WHERE s.slug=$1 AND rr.extract_state='duplicate'`,
        [slug],
      );
      assert.deepEqual(dropped, [
        { last_error_class: "synthetic_identity_repeat" },
      ]);
      const { rows: rejected } = await db.query(
        `SELECT rr.last_error_class FROM research_ingest_run_records rr
         JOIN research_ingest_runs r ON r.id=rr.run_id JOIN research_sources s ON s.id=r.source_id
         WHERE s.slug=$1 AND rr.extract_state='rejected'`,
        [slug],
      );
      assert.deepEqual(rejected, [
        { last_error_class: "missing_source_record_id" },
      ]);
      const { rows: version } = await db.query(
        `SELECT v.status FROM research_source_file_versions v
         JOIN research_ingest_runs r ON r.source_file_version_id=v.id
         JOIN research_sources s ON s.id=r.source_id WHERE s.slug=$1`,
        [slug],
      );
      assert.deepEqual(
        version,
        [{ status: "complete" }],
        "the file's extraction is complete",
      );

      // An earlier attempt at this same file version left an identity the capture no longer
      // produces (the pre-fix base ID). A complete pass retires it.
      const moved = first.find((row) => row.edition === "2026-05-09")!;
      await db.query(
        `UPDATE research_pois SET source_record_id=$2
         WHERE source_record_id=$1 AND source_id=(SELECT id FROM research_sources WHERE slug=$3)`,
        [moved.source_record_id, "leftover-base-id", slug],
      );
      await db.query(
        `UPDATE research_ingest_run_records SET source_record_id=$2
         WHERE source_record_id=$1 AND run_id IN (
           SELECT r.id FROM research_ingest_runs r JOIN research_sources s ON s.id=r.source_id
           WHERE s.slug=$3)`,
        [moved.source_record_id, "leftover-base-id", slug],
      );
      await runOrchestration(db, { ...options, reprocess: "extract" as const });
      process.exitCode = 0;
      const second = await active();
      assert.deepEqual(
        second.map((row) => row.source_record_id).sort(),
        first.map((row) => row.source_record_id).sort(),
        "the leftover identity is retired and the occurrence is back under its own ID",
      );
      const { rows: scope } = await db.query<{
        leftovers: number;
        items: number;
      }>(
        `SELECT count(*) FILTER (WHERE i.source_record_id='leftover-base-id')::int AS leftovers,
                count(*)::int AS items
         FROM research_ingest_run_items i
         WHERE i.run_id=(SELECT r.id FROM research_ingest_runs r JOIN research_sources s ON s.id=r.source_id
                         WHERE s.slug=$1 ORDER BY r.created_at DESC LIMIT 1)`,
        [slug],
      );
      assert.deepEqual(
        scope,
        [{ leftovers: 0, items: 3 }],
        "the run works on what it extracted",
      );
      const { rows: earlier } = await db.query(
        `SELECT rr.extract_state, rr.last_error_class FROM research_ingest_run_records rr
         JOIN research_ingest_runs r ON r.id=rr.run_id JOIN research_sources s ON s.id=r.source_id
         WHERE s.slug=$1 AND rr.source_record_id='leftover-base-id'`,
        [slug],
      );
      assert.deepEqual(
        earlier,
        [
          {
            extract_state: "duplicate",
            last_error_class: "superseded_identity",
          },
        ],
        "the earlier attempt's record no longer counts as part of the file",
      );

      // A reviewed replay of one retired record must not replace the extraction
      // receipt or drop a different retired member from the next whole-file cohort.
      const versionReceipt = async () => (await db.query(
        `SELECT v.id,v.status,v.record_count,v.completed_at,f.active_version_id
         FROM research_source_file_versions v JOIN research_source_files f ON f.id=v.source_file_id
         JOIN research_sources s ON s.id=f.source_id WHERE s.slug=$1`, [slug],
      )).rows;
      const before = await versionReceipt();
      const pinned = second[0]!.source_record_id;
      const untouched = second[1]!.source_record_id;
      await db.query(
        `UPDATE research_pois SET retired_at=now() WHERE source_id=(SELECT id FROM research_sources WHERE slug=$1)
         AND source_record_id=ANY($2::text[])`, [slug, [pinned, untouched]],
      );
      await runOrchestration(db, { ...options, record: pinned, limit: 1, reprocess: "extract" });
      process.exitCode = 0;
      assert.deepEqual(await versionReceipt(), before);
      assert.deepEqual(await active(), second.filter(row => row.source_record_id !== untouched));
      const replayScope = (await db.query(
        `SELECT i.source_record_id FROM research_ingest_run_items i JOIN research_ingest_runs r ON r.id=i.run_id
         JOIN research_sources s ON s.id=r.source_id WHERE s.slug=$1 AND r.options->>'record'=$2`,
        [slug, pinned],
      )).rows;
      assert.deepEqual(replayScope, [{ source_record_id: pinned }]);
      await assert.rejects(
        runOrchestration(db, { ...options, record: "absent", limit: 1, reprocess: "extract" }),
        /not found in the completed capture/,
      );
      process.exitCode = 0;
      assert.deepEqual(await versionReceipt(), before);

      // A fresh run reuses the completed extraction. It must still account for the
      // retired input and stop before normalization.
      await assert.rejects(
        runOrchestration(db, { ...options, stopAfter: "normalize" }),
        (error: Error) =>
          error.message ===
          `Pinned input/output changed for ${untouched}; start a new run`,
      );
      process.exitCode = 0;
      const { rows: reused } = await db.query<{
        leftovers: number;
        items: number;
      }>(
        `SELECT count(*) FILTER (WHERE i.source_record_id='leftover-base-id')::int AS leftovers,
                count(*)::int AS items
         FROM research_ingest_run_items i
         WHERE i.run_id=(SELECT r.id FROM research_ingest_runs r JOIN research_sources s ON s.id=r.source_id
                         WHERE s.slug=$1 ORDER BY r.created_at DESC LIMIT 1)`,
        [slug],
      );
      assert.deepEqual(
        reused,
        [{ leftovers: 0, items: 3 }],
        "a later run that reuses the extraction leaves the leftover out too",
      );
    } finally {
      // The rows stay in the isolated test database under a unique source slug.
      await rm(dir, { recursive: true, force: true });
      await db.end();
    }
  },
);
