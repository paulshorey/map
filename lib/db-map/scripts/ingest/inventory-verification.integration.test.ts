/**
 * File coverage counts a record as verified by the later of its own verify task and its
 * run's whole-scope verification. A sibling's rebuild can re-activate an identical canonical
 * build after the record's verify task; the run verifies after that. Runs against the
 * isolated location-assessment test database only; every fixture row is rolled back.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import pg, { type Pool, type PoolClient } from "pg";
import { getInventory } from "../../sql/ingestion-inventory.js";
import { PIPELINE_VERSIONS } from "./pipeline-versions.js";

const connection = process.env.MAP_LOCATION_ASSESSMENT_TEST_URL;
const EMBEDDING = [0.1, 0.2];
test(
  "a build re-activated between a record's verification and its run's keeps the file complete",
  { skip: !connection },
  async () => {
    const url = new URL(connection!);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
    assert.equal(url.pathname, "/map_location_assessment_test");
    const client = new pg.Client({ connectionString: connection });
    await client.connect();
    const one = async (sql: string, args: unknown[] = []) =>
      (await client.query(sql, args)).rows[0];
    const logical = "data/poi/verification-fixture.json";
    const versions = JSON.stringify(PIPELINE_VERSIONS);
    try {
      await client.query("BEGIN");
      const source = (
        await one(
          "INSERT INTO research_sources(slug,name) VALUES('verification_fixture','Verification fixture') RETURNING id",
        )
      ).id;
      await client.query(
        "INSERT INTO canonical_categories(slug,display_name,is_active) VALUES('music_festival','Music festival',true) ON CONFLICT(slug) DO UPDATE SET is_active=true",
      );
      const file = (
        await one(
          "INSERT INTO research_source_files(source_id,logical_path,category_slug,format,extractor_version) VALUES($1,$2,'music_festival','json','fixture') RETURNING id",
          [source, logical],
        )
      ).id;
      const version = (
        await one(
          "INSERT INTO research_source_file_versions(source_file_id,file_sha256,byte_size,extractor_version,status,record_count) VALUES($1,'fixture-sha',1,'fixture','complete',1) RETURNING id",
          [file],
        )
      ).id;
      await client.query(
        `INSERT INTO research_ingest_inventory(logical_path,format,file_sha256,extractor_version,source_slug,category_slug,disposition)
        VALUES($1,'json','fixture-sha','fixture','verification_fixture','music_festival','import')`,
        [logical],
      );
      const run = (
        await one(
          `INSERT INTO research_ingest_runs(source_file_version_id,source_id,category_slug,managed,status,pipeline_versions,verified_at)
          VALUES($1,$2,'music_festival',true,'succeeded',$3,now()) RETURNING id`,
          [version, source, versions],
        )
      ).id;
      const execution = (
        await one(
          "INSERT INTO research_ingest_executions(run_id,host,pid,options) VALUES($1,'fixture',1,'{}') RETURNING id",
          [run],
        )
      ).id;
      const id = randomUUID(),
        observation = randomUUID(),
        normalization = randomUUID();
      const canonical = (
        await one(
          `INSERT INTO canonical_pois(name,lng,lat,status,attributes,field_provenance,popularity)
          VALUES('Summerfest',-87.9,43.03,'published','{}','{}',1) RETURNING id`,
        )
      ).id;
      await client.query(
        `INSERT INTO research_pois(id,source_id,source_record_id,name,name_normalized,raw,category_slugs,is_poi,normalization_state,lat,lng,coordinate_source,canonical_poi_id)
        VALUES($1::uuid,$2,$1::text,'Summerfest','summerfest','{}',ARRAY['music_festival'],true,'active',43.03,-87.9,'source',$3)`,
        [id, source, canonical],
      );
      await client.query(
        "INSERT INTO research_poi_observations(id,research_poi_id,raw_content_hash,raw,captured) VALUES($1::uuid,$2,$1::text,'{}','{}')",
        [observation, id],
      );
      await client.query(
        `INSERT INTO research_poi_normalizations(id,research_poi_id,observation_id,input_hash,normalizer_version,status,is_poi,activated_at)
        VALUES($1::uuid,$2,$3,$1::text,'fixture','accepted',true,now()-interval '10 minutes')`,
        [normalization, id, observation],
      );
      const embedding = (
        await one(
          `INSERT INTO research_poi_embeddings(normalization_id,input_hash,model,model_version,embedding,activated_at)
          VALUES($1,'fixture','fixture','fixture',$2,now()-interval '10 minutes') RETURNING id`,
          [normalization, EMBEDDING],
        )
      ).id;
      await client.query(
        "UPDATE research_pois SET active_observation_id=$2,active_normalization_id=$3,active_embedding_id=$4,content_embedding=$5 WHERE id=$1",
        [id, observation, normalization, embedding, EMBEDDING],
      );
      const membership = (
        await one(
          "INSERT INTO research_canonical_memberships(research_poi_id,normalization_id,canonical_poi_id,matcher_version) VALUES($1,$2,$3,'fixture') RETURNING id",
          [id, normalization, canonical],
        )
      ).id;
      const build = (
        await one(
          `INSERT INTO canonical_poi_builds(canonical_poi_id,input_hash,builder_version,status,fields,activated_at)
          VALUES($1,'fixture',$2,'accepted','{}',now()-interval '9 minutes') RETURNING id`,
          [canonical, PIPELINE_VERSIONS.canonicalBuilder],
        )
      ).id;
      await client.query(
        "INSERT INTO canonical_poi_build_inputs(build_id,research_poi_id,membership_id,normalization_id,embedding_id) VALUES($1,$2,$3,$4,$5)",
        [build, id, membership, normalization, embedding],
      );
      await client.query("UPDATE canonical_pois SET active_build_id=$2 WHERE id=$1", [canonical, build]);
      await client.query(
        "INSERT INTO research_ingest_run_items(run_id,source_record_id,source_ordinal,research_poi_id,observation_id) VALUES($1,$2::text,0,$2::uuid,$3)",
        [run, id, observation],
      );
      await client.query(
        `INSERT INTO research_ingest_run_records(run_id,source_file_version_id,source_ordinal,source_record_id,research_poi_id,observation_id,extract_state)
        VALUES($1,$2,0,$3::text,$3::uuid,$4,'written')`,
        [run, version, id, observation],
      );
      // The record's own verify task finished eight minutes ago, on the build that is active.
      await client.query(
        `INSERT INTO research_ingest_record_verifications(run_id,source_record_id,execution_id,observation_id,output,pipeline_versions,outcome,verified_at)
        VALUES($1,$2,$3,$4,$5,$6,'ready',now()-interval '8 minutes')`,
        [
          run,
          id,
          execution,
          observation,
          JSON.stringify({
            normalization_id: normalization,
            embedding_id: embedding,
            canonical_id: canonical,
            build_id: build,
          }),
          versions,
        ],
      );
      const coverage = async () => {
        const { files } = await getInventory(client as unknown as Pool, {
          client: client as unknown as PoolClient,
          file: logical,
        });
        assert.equal(files.length, 1);
        return { coverage: files[0]!.coverage, verified: files[0]!.verified };
      };
      assert.deepEqual(await coverage(), { coverage: "complete", verified: 1 });

      // A sibling's rebuild re-activates the identical build after that, before the run verifies.
      await client.query(
        "UPDATE canonical_poi_builds SET activated_at=now()-interval '5 minutes' WHERE id=$1",
        [build],
      );
      assert.deepEqual(await coverage(), { coverage: "complete", verified: 1 });

      // A build activated after the run's verification is unverified by either proof.
      await client.query(
        "UPDATE canonical_poi_builds SET activated_at=now()+interval '5 minutes' WHERE id=$1",
        [build],
      );
      assert.deepEqual(await coverage(), { coverage: "ready_to_verify", verified: 0 });
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.end();
    }
  },
);
