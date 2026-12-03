/**
 * A changed capture leaves its record with a normalization of the older observation until
 * normalize replaces it, and no canonical holding such a member can be rebuilt. The scheduler
 * therefore refreshes those records before any other work, wherever they sit in the file.
 * Also covers the unlocated guard's notion of "in a row". Runs against the isolated
 * location-assessment test database only; every fixture row is rolled back.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import pg, { type Pool, type PoolClient } from "pg";
import {
  claimTasks,
  locatedBetween,
  type TaskClaim,
} from "../../sql/ingestion-tasks.js";
import { ensureLocationAssessment } from "../../sql/location-assessments.js";
import { rebuildCanonicalPoi } from "./merge.js";
import { runRecordScheduler } from "./record-scheduler.js";
import type { Execution } from "./execution.js";

const connection = process.env.MAP_LOCATION_ASSESSMENT_TEST_URL;
test(
  "changed captures are normalized before any other stage, and a stale member still blocks its canonical",
  { skip: !connection },
  async (t) => {
    const url = new URL(connection!);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
    assert.equal(url.pathname, "/map_location_assessment_test");
    // One connection, so the scheduler's overlapping queries queue inside the transaction.
    const client = new pg.Pool({
      connectionString: connection,
      max: 1,
      idleTimeoutMillis: 0,
    });
    const db = client as unknown as Pool;
    const asClient = client as unknown as PoolClient;
    const one = async (sql: string, args: unknown[] = []) =>
      (await client.query(sql, args)).rows[0];
    try {
      await client.query("BEGIN");
      const source = (
        await one(
          "INSERT INTO research_sources(slug,name) VALUES('refresh_fixture','Refresh fixture') RETURNING id",
        )
      ).id;
      const file = (
        await one(
          "INSERT INTO research_source_files(source_id,logical_path,category_slug,format,extractor_version) VALUES($1,'data/poi/refresh.json','music_festival','json','fixture') RETURNING id",
          [source],
        )
      ).id;
      const version = (
        await one(
          "INSERT INTO research_source_file_versions(source_file_id,file_sha256,byte_size,extractor_version) VALUES($1,'fixture',1,'fixture') RETURNING id",
          [file],
        )
      ).id;
      await client.query(
        "INSERT INTO canonical_categories(slug,display_name,is_active) VALUES('music_festival','Music festival',true) ON CONFLICT(slug) DO UPDATE SET is_active=true",
      );
      const canonical = (
        await one(
          `INSERT INTO canonical_pois(name,lng,lat,status,attributes,field_provenance,popularity)
          VALUES('Hamtown Smakdown',-79.87,43.26,'draft','{}','{}',1) RETURNING id`,
        )
      ).id;

      /** A festival record that is an active member of the canonical. */
      async function member(name: string, located = true) {
        const id = randomUUID(),
          observation = randomUUID(),
          normalization = randomUUID();
        await client.query(
          `INSERT INTO research_pois(id,source_id,source_record_id,name,name_normalized,raw,category_slugs,is_poi,normalization_state,lat,lng,canonical_poi_id)
          VALUES($1::uuid,$2,$1::text,$3,lower($3),'{}',ARRAY['music_festival'],true,'active',$4,$5,$6)`,
          [id, source, name, located ? 43.26 : null, located ? -79.87 : null, canonical],
        );
        await client.query(
          "INSERT INTO research_poi_observations(id,research_poi_id,raw_content_hash,raw,captured) VALUES($1::uuid,$2,$1::text,'{}','{}')",
          [observation, id],
        );
        await client.query(
          `INSERT INTO research_poi_normalizations(id,research_poi_id,observation_id,input_hash,normalizer_version,status,is_poi)
          VALUES($1::uuid,$2,$3,$1::text,'fixture','accepted',true)`,
          [normalization, id, observation],
        );
        await client.query(
          "UPDATE research_pois SET active_observation_id=$2,active_normalization_id=$3 WHERE id=$1",
          [id, observation, normalization],
        );
        await client.query(
          "INSERT INTO research_canonical_memberships(research_poi_id,normalization_id,canonical_poi_id,matcher_version) VALUES($1,$2,$3,'fixture')",
          [id, normalization, canonical],
        );
        return { id, observation };
      }
      /** The capture changed: a new active observation, the old normalization still active. */
      async function changeCapture(record: { id: string; observation: string }) {
        record.observation = randomUUID();
        await client.query(
          "INSERT INTO research_poi_observations(id,research_poi_id,raw_content_hash,raw,captured) VALUES($1::uuid,$2,$1::text,'{}','{}')",
          [record.observation, record.id],
        );
        await client.query(
          "UPDATE research_pois SET active_observation_id=$2,normalization_state='active_stale' WHERE id=$1",
          [record.id, record.observation],
        );
      }
      /** What normalize does for a changed capture whose membership is kept. */
      async function normalize(record: { id: string; observation: string }) {
        const normalization = randomUUID();
        await client.query(
          `INSERT INTO research_poi_normalizations(id,research_poi_id,observation_id,input_hash,normalizer_version,status,is_poi)
          VALUES($1::uuid,$2,$3,$1::text,'fixture','accepted',true)`,
          [normalization, record.id, record.observation],
        );
        await client.query(
          "UPDATE research_pois SET active_normalization_id=$2,normalization_state='active' WHERE id=$1",
          [record.id, normalization],
        );
        await client.query(
          "UPDATE research_canonical_memberships SET normalization_id=$2 WHERE research_poi_id=$1 AND active",
          [record.id, normalization],
        );
      }
      async function startRun(records: { id: string; observation: string }[]) {
        const run = (
          await one(
            "INSERT INTO research_ingest_runs(source_file_version_id,source_id,category_slug) VALUES($1,$2,'music_festival') RETURNING id",
            [version, source],
          )
        ).id;
        const execution = (
          await one(
            "INSERT INTO research_ingest_executions(run_id,host,pid,options) VALUES($1,'fixture',1,'{}') RETURNING id",
            [run],
          )
        ).id;
        for (const [ordinal, record] of records.entries())
          await client.query(
            "INSERT INTO research_ingest_run_items(run_id,source_record_id,source_ordinal,research_poi_id,observation_id) VALUES($1,$2::text,$3,$2::uuid,$4)",
            [run, record.id, ordinal, record.observation],
          );
        return { run, execution };
      }
      const fakeExecution = (id: string) =>
        ({
          id,
          stopped: false,
          stopReason: "",
          abortController: new AbortController(),
          check() {},
        }) as unknown as Execution;

      const first = await member("Hamtown Smakdown"),
        day1 = await member("Hamtown Smakdown 2016, Day 1"),
        day2 = await member("Hamtown Smakdown 2016, Day 2");

      await t.test("a canonical with a stale member cannot be rebuilt, and the error says where", async () => {
        await changeCapture(day2);
        await client.query("SAVEPOINT rebuild");
        await assert.rejects(
          rebuildCanonicalPoi(asClient, canonical, { noLlm: true }),
          (error: Error & { code?: string }) =>
            error.code === "lineage_invalid" &&
            error.message.includes(day2.id) &&
            error.message.includes(canonical),
        );
        await client.query("ROLLBACK TO SAVEPOINT rebuild");
      });

      for (const order of ["changed record last", "changed record first"] as const)
        await t.test(`refresh comes first with the ${order}`, async () => {
          await client.query("SAVEPOINT ordering");
          const records =
            order === "changed record last" ? [first, day1, day2] : [day2, day1, first];
          const { run, execution } = await startRun(records);
          const events: string[] = [];
          const result = await runRecordScheduler({
            db,
            ex: fakeExecution(execution),
            run,
            shadow: false,
            concurrency: 4,
            finiteBudget: false,
            execute: async (claim: TaskClaim) => {
              const name = records.findIndex((r) => r.id === claim.research_poi_id);
              events.push(`${claim.stage}:${name}`);
              if (claim.stage === "normalize" && claim.research_poi_id === day2.id) {
                // Nothing else may have been admitted while this member is stale.
                assert.deepEqual(events, [`normalize:${records.indexOf(day2)}`]);
                await normalize(day2);
              }
              // Its siblings can only be assessed, as a rebuild would, once it is current.
              if (claim.stage === "match")
                await ensureLocationAssessment(asClient, day2.id);
              await client.query(
                "UPDATE research_ingest_tasks SET state='succeeded' WHERE run_id=$1 AND source_record_id=$2 AND stage=$3",
                [claim.run_id, claim.source_record_id, claim.stage],
              );
              return { status: "succeeded" };
            },
          });
          assert.equal(events[0], `normalize:${records.indexOf(day2)}`);
          assert.equal(events.length, 18, "every stage of every record ran once");
          assert.ok(result.counts.every((c) => c.state === "succeeded"));
          await client.query("ROLLBACK TO SAVEPOINT ordering");
        });

      await t.test("a refresh-only claim selects just the changed records", async () => {
        await client.query("SAVEPOINT claims");
        const { run, execution } = await startRun([first, day1, day2]);
        await client.query(
          `INSERT INTO research_ingest_tasks(run_id,source_record_id,stage,rank,state)
          SELECT run_id,source_record_id,'normalize',0,'pending' FROM research_ingest_run_items WHERE run_id=$1`,
          [run],
        );
        const refresh = await claimTasks(db, run, execution, "normalize", 4, true);
        assert.deepEqual(
          refresh.map((c) => [c.research_poi_id, c.source_ordinal]),
          [[day2.id, 2]],
        );
        const rest = await claimTasks(db, run, execution, "normalize", 4);
        assert.deepEqual(
          rest.map((c) => c.research_poi_id),
          [first.id, day1.id],
        );
        await client.query("ROLLBACK TO SAVEPOINT claims");
      });

      await t.test("only a located record between two misses breaks an unlocated run", async () => {
        const missA = await member("No place A", false),
          located = await member("Located"),
          missB = await member("No place B", false),
          missC = await member("No place C", false);
        const { run } = await startRun([missA, located, missB, missC]);
        assert.equal(await locatedBetween(db, run, 0, 2), true);
        assert.equal(await locatedBetween(db, run, 2, 0), true, "claims can arrive out of file order");
        assert.equal(await locatedBetween(db, run, 2, 3), false);
        await client.query("UPDATE research_pois SET retired_at=now() WHERE id=$1", [located.id]);
        assert.equal(await locatedBetween(db, run, 0, 2), false, "a retired record is not a located one");
      });
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.end();
    }
  },
);
