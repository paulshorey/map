/**
 * Direct POI inserts (the sample seed and the KML/JSON imports) may replace only what they
 * created. Runs against the isolated location-assessment test database only.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { insertPois, type NewPoi } from "./pois.js";

const connection = process.env.MAP_LOCATION_ASSESSMENT_TEST_URL;
const skip = !connection;
const tag = `fixture-${randomUUID().slice(0, 8)}`;
const category = `Manual Fixture ${tag}`;
let pool: pg.Pool;

const poi = (name: string, overrides: Partial<NewPoi> = {}): NewPoi => ({
  name: `${tag} ${name}`,
  category,
  lng: 10,
  lat: 20,
  ...overrides,
});
const names = async (origin: string) =>
  (
    await pool.query(
      "SELECT name FROM canonical_pois WHERE origin = $1 AND name LIKE $2 ORDER BY name",
      [origin, `${tag} %`],
    )
  ).rows.map((row) => (row.name as string).slice(tag.length + 1));

before(async () => {
  if (skip) return;
  const url = new URL(connection!);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  assert.ok(!url.searchParams.has("host"));
  assert.equal(url.pathname, "/map_location_assessment_test");
  pool = new pg.Pool({ connectionString: connection, max: 2 });
  await pool.query(
    "INSERT INTO canonical_categories(slug, display_name, is_active) VALUES($1, $2, true)",
    [tag.replace(/-/g, "_"), category],
  );
});

after(async () => {
  if (skip) return;
  await pool.query("DELETE FROM research_pois WHERE name LIKE $1", [`${tag} %`]);
  await pool.query("DELETE FROM research_sources WHERE slug = $1", [tag]);
  await pool.query("DELETE FROM canonical_pois WHERE name LIKE $1", [`${tag} %`]);
  await pool.query("DELETE FROM canonical_categories WHERE display_name = $1", [category]);
  await pool.end();
});

test("replacing manual POIs leaves pipeline-built POIs and their children alone", { skip }, async () => {
  const pipeline = (
    await pool.query(
      "INSERT INTO canonical_pois(name, lng, lat, origin) VALUES($1, 1, 2, 'research') RETURNING id",
      [`${tag} pipeline`],
    )
  ).rows[0].id as string;
  const categoryId = (
    await pool.query("SELECT id FROM canonical_categories WHERE display_name = $1", [category])
  ).rows[0].id as string;
  await pool.query(
    "INSERT INTO canonical_poi_categories(poi_id, category_id, is_primary) VALUES($1, $2, true)",
    [pipeline, categoryId],
  );

  const first = await insertPois(pool, [poi("old a"), poi("old b")], { log: () => {} });
  assert.deepEqual([first.inserted, first.failed.length, first.deletedManual], [2, 0, 0]);

  const messages: string[] = [];
  const second = await insertPois(pool, [poi("new")], {
    replaceManual: true,
    log: (message) => messages.push(message),
  });
  assert.equal(second.inserted, 1);
  assert.ok(second.deletedManual >= 2);
  assert.match(messages.join("\n"), /deleting \d+ directly inserted POIs .* pipeline-built POIs are not touched/);
  assert.deepEqual(await names("manual"), ["new"]);
  assert.deepEqual(await names("research"), ["pipeline"]);
  const kept = await pool.query(
    "SELECT count(*)::int AS n FROM canonical_poi_categories WHERE poi_id = $1",
    [pipeline],
  );
  assert.equal(kept.rows[0].n, 1);
  const linked = await pool.query(
    `SELECT p.primary_category_id = c.category_id AS same FROM canonical_pois p
     JOIN canonical_poi_categories c ON c.poi_id = p.id AND c.is_primary WHERE p.name = $1`,
    [`${tag} new`],
  );
  assert.equal(linked.rows[0].same, true);
});

test("an unknown category or a failing row leaves no POI behind", { skip }, async () => {
  const before = await names("manual");
  const result = await insertPois(
    pool,
    [
      poi("unknown category", { category: `No Such Category ${tag}` }),
      poi("bad precision", { date_precision: "century" }),
      poi("good"),
    ],
    { log: () => {} },
  );
  assert.equal(result.inserted, 1);
  assert.deepEqual(result.failed.map((failure) => failure.index), [0, 1]);
  assert.match(result.failed[0]!.error, /Unknown POI category/);
  assert.deepEqual(await names("manual"), [...before, "good"].sort());
});

test("a replacement that cannot insert every POI deletes nothing", { skip }, async () => {
  await insertPois(pool, [poi("kept")], { log: () => {} });
  const before = await names("manual");
  const refused = (batch: NewPoi[]) =>
    insertPois(pool, batch, { replaceManual: true, log: () => {} });

  await assert.rejects(
    refused([poi("ok"), poi("unknown category", { category: `No Such Category ${tag}` })]),
    /Refusing to replace manual POIs: 1 of 2 POIs cannot be inserted .*Unknown POI category.* Nothing was deleted/,
  );
  await assert.rejects(
    refused([poi("ok"), poi("bad precision", { date_precision: "century" })]),
    /Refusing to replace manual POIs: 1 of 2 POIs cannot be inserted .*bad precision/,
  );
  await assert.rejects(refused([]), /there are no POIs to insert/);
  assert.deepEqual(await names("manual"), before);
});

test("replacement is refused, deleting nothing, while a manual POI has ingestion history", { skip }, async () => {
  await insertPois(pool, [poi("touched")], { log: () => {} });
  const touched = (
    await pool.query("SELECT id FROM canonical_pois WHERE name = $1", [`${tag} touched`])
  ).rows[0].id as string;
  const pipeline = (
    await pool.query(
      "INSERT INTO canonical_pois(name, lng, lat, origin) VALUES($1, 1, 2, 'research') RETURNING id",
      [`${tag} pipeline neighbour`],
    )
  ).rows[0].id as string;
  const source = (
    await pool.query("INSERT INTO research_sources(slug, name) VALUES($1, $1) RETURNING id", [tag])
  ).rows[0].id;
  const record = randomUUID();
  await pool.query(
    `INSERT INTO research_pois(id, source_id, source_record_id, name, name_normalized, raw,
       category_slugs, is_poi, normalization_state)
     VALUES($1::uuid, $2, $1::text, $3, $3, '{}', ARRAY[]::text[], true, 'active')`,
    [record, source, `${tag} record`],
  );
  const before = await names("manual");

  // Each link on its own is pipeline output that deleting the manual POI would cascade away
  // or orphan, including decisions and memberships from earlier matches.
  const links: Array<[link: string, add: string, undo: string, params: unknown[]]> = [
    [
      "linked research record",
      "UPDATE research_pois SET canonical_poi_id = $2 WHERE id = $1",
      "UPDATE research_pois SET canonical_poi_id = NULL WHERE id = $1 AND canonical_poi_id = $2",
      [record, touched],
    ],
    [
      "active membership",
      `INSERT INTO research_canonical_memberships(research_poi_id, canonical_poi_id, matcher_version)
       VALUES($1, $2, 'fixture')`,
      `UPDATE research_canonical_memberships SET active = false, retired_at = now()
       WHERE research_poi_id = $1 AND canonical_poi_id = $2`,
      [record, touched],
    ],
    [
      "retired membership",
      `UPDATE research_canonical_memberships SET active = false, retired_at = now()
       WHERE research_poi_id = $1 AND canonical_poi_id = $2`,
      "DELETE FROM research_canonical_memberships WHERE research_poi_id = $1 AND canonical_poi_id = $2",
      [record, touched],
    ],
    [
      "rejected match candidate",
      `INSERT INTO research_match_decisions(research_id, candidate_poi_id, decision, method)
       VALUES($1, $2, 'new', 'auto')`,
      "DELETE FROM research_match_decisions WHERE research_id = $1 AND candidate_poi_id = $2",
      [record, touched],
    ],
    [
      "rejected consolidation",
      `INSERT INTO research_consolidation_decisions(canonical_a, canonical_b, same_place)
       VALUES(least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid), false)`,
      "DELETE FROM research_consolidation_decisions WHERE canonical_a = least($1::uuid, $2::uuid) AND canonical_b = greatest($1::uuid, $2::uuid)",
      [touched, pipeline],
    ],
    [
      "canonical build",
      `INSERT INTO canonical_poi_builds(canonical_poi_id, input_hash, builder_version, status, fields)
       VALUES($1, 'fixture', 'fixture', 'accepted', '{}')`,
      "DELETE FROM canonical_poi_builds WHERE canonical_poi_id = $1",
      [touched],
    ],
    [
      "redirect from the manual POI",
      "INSERT INTO canonical_poi_redirects(from_poi_id, to_poi_id, reason) VALUES($1, $2, 'fixture')",
      "DELETE FROM canonical_poi_redirects WHERE from_poi_id = $1 AND to_poi_id = $2",
      [touched, pipeline],
    ],
    [
      "redirect to the manual POI",
      "INSERT INTO canonical_poi_redirects(from_poi_id, to_poi_id, reason) VALUES($1, $2, 'fixture')",
      "DELETE FROM canonical_poi_redirects WHERE from_poi_id = $1 AND to_poi_id = $2",
      [pipeline, touched],
    ],
  ];
  for (const [link, add, undo, params] of links) {
    await pool.query(add, params);
    await assert.rejects(
      insertPois(pool, [poi("never inserted")], { replaceManual: true, log: () => {} }),
      /Refusing to replace manual POIs: ingestion history references 1 of the \d+ .*Nothing was deleted/,
      link,
    );
    assert.deepEqual(await names("manual"), before, link);
    await pool.query(undo, params);
  }

  const retried = await insertPois(pool, [poi("after")], { replaceManual: true, log: () => {} });
  assert.ok(retried.deletedManual >= before.length);
  assert.deepEqual(await names("manual"), ["after"]);
  assert.deepEqual(await names("research"), ["pipeline", "pipeline neighbour"]);
});
