/**
 * A canonical rebuild writes each table in one statement and reassesses only members whose
 * inputs changed, so adding an edition to a festival with hundreds of records costs a fixed
 * number of round trips while the canonical writer lock is held. Runs against the isolated
 * location-assessment test database only; every fixture row is rolled back.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import pg, { type PoolClient } from "pg";
import { rebuildCanonicalPoi } from "./merge.js";

const connection = process.env.MAP_LOCATION_ASSESSMENT_TEST_URL;
test(
  "rebuilding a large canonical makes a fixed number of round trips and writes every member",
  { skip: !connection },
  async () => {
    const url = new URL(connection!);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
    assert.equal(url.pathname, "/map_location_assessment_test");
    const client = new pg.Client({ connectionString: connection });
    await client.connect();
    let queries = 0;
    const counted = {
      query: (...args: Parameters<typeof client.query>) => {
        queries++;
        return (client.query as (...a: unknown[]) => unknown)(...args);
      },
    } as unknown as PoolClient;
    const one = async (sql: string, args: unknown[] = []) =>
      (await client.query(sql, args)).rows[0];
    try {
      await client.query("BEGIN");
      const source = (
        await one(
          "INSERT INTO research_sources(slug,name) VALUES('batching_fixture','Batching fixture') RETURNING id",
        )
      ).id;
      await client.query(
        "INSERT INTO canonical_categories(slug,display_name,is_active) VALUES('music_festival','Music festival',true) ON CONFLICT(slug) DO UPDATE SET is_active=true",
      );
      const canonical = (
        await one(
          `INSERT INTO canonical_pois(name,lng,lat,status,attributes,field_provenance,popularity)
          VALUES('Summerfest',-87.9,43.03,'draft','{}','{}',1) RETURNING id`,
        )
      ).id;
      async function edition(year: number) {
        const id = randomUUID(),
          observation = randomUUID(),
          normalization = randomUUID();
        await client.query(
          `INSERT INTO research_pois(id,source_id,source_record_id,name,name_normalized,raw,category_slugs,is_poi,
             normalization_state,lat,lng,coordinate_source,coordinate_precision,starts_at,ends_at,date_precision,canonical_poi_id)
          VALUES($1::uuid,$2,$1::text,$3,lower($3),'{}',ARRAY['music_festival'],true,'active',43.03,-87.9,'source','point',
            make_date($4,7,1),make_date($4,7,3),'day',$5)`,
          [id, source, `Summerfest ${year}`, year, canonical],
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
      }
      const count = async (sql: string) =>
        Number((await one(sql, [canonical])).n);
      for (let year = 1990; year < 2030; year++) await edition(year);

      const first = await rebuildCanonicalPoi(counted, canonical, { noLlm: true });
      assert.equal(first.published, true);
      assert.equal(
        await count(
          "SELECT count(*) n FROM canonical_poi_build_inputs bi JOIN canonical_pois cp ON cp.active_build_id=bi.build_id WHERE cp.id=$1",
        ),
        40,
      );
      assert.equal(
        await count("SELECT count(*) n FROM canonical_poi_occurrences WHERE poi_id=$1"),
        40,
      );
      assert.equal(
        await count(
          "SELECT count(*) n FROM research_pois rp JOIN research_canonical_memberships m ON m.research_poi_id=rp.id AND m.active WHERE m.canonical_poi_id=$1 AND rp.active_location_assessment_id IS NULL",
        ),
        0,
      );

      // One more edition: only it is assessed, and nothing else grows with the member count.
      await edition(2030);
      queries = 0;
      await rebuildCanonicalPoi(counted, canonical, { noLlm: true });
      assert.ok(queries < 40, `rebuild of 41 members made ${queries} queries`);
      assert.equal(
        await count(
          "SELECT count(*) n FROM canonical_poi_build_inputs bi JOIN canonical_pois cp ON cp.active_build_id=bi.build_id WHERE cp.id=$1",
        ),
        41,
      );
      assert.equal(
        await count("SELECT count(*) n FROM canonical_poi_occurrences WHERE poi_id=$1"),
        41,
      );
      assert.ok(
        (await count(
          "SELECT count(*) n FROM canonical_poi_locations l JOIN canonical_pois cp ON cp.active_build_id=l.build_id WHERE cp.id=$1",
        )) >= 1,
      );
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.end();
    }
  },
);
