import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { musicBrainzVenueResultIssue } from "../geocode.js";
import {
  genericRecordsFor,
  recordsFor,
  runOrchestration,
} from "../orchestrator.js";
import { resolveSourceFile } from "../source-file.js";
import { mapGenericRecord } from "./generic.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRelatedIndex,
  dumpFiles,
  withRelatedLocation,
  type RelatedEvent,
  withVenueAddress,
} from "./musicbrainz.js";

const address = "1 Victoria Street, Hamilton, New Zealand 3204";
const heldAt = {
  "target-type": "place",
  direction: "forward",
  "type-id": "e2c6f697-07dc-38b1-be0b-83d740165532",
  place: {
    id: "565357f7-9b84-4206-b180-f892c1ea0c3f",
    name: "The Meteor",
    address,
    area: { type: "City", name: "Hamilton" },
  },
};
const event = {
  mbid: "512acc4a-d123-4347-9e19-4e4d6c100a00",
  name: "Hamtown Smakdown 2018, Day 1",
  city: "Hamilton",
  country: "New Zealand",
  relations: [heldAt],
};

const sourceFile =
  "data/poi/music-festivals/apis/musicbrainz_festivals_01_of_16.json";

// Saved shard 1 events: a festival day whose festival has a point, and an event held in Dorset.
const bloodstockDay2 = "7a5a115b-676a-4be9-b370-f8dd3b1219d9";
const bloodstock2009 = "8fc7ff1b-165e-4788-b087-45943102fb15";
const dorsetEvent = "ade74290-c722-4555-ba0f-7b7cb7ed003b";

test("registered MusicBrainz v3 preserves identity and raw evidence from the saved capture", async () => {
  const source = await resolveSourceFile(sourceFile, "music_festival");
  assert.equal(source.extractorVersion, "3");
  const collect = async (records: ReturnType<typeof recordsFor>) => {
    const wanted = new Map<string, import("../types.js").RawRecord>();
    for await (const record of records)
      if (
        [event.mbid, bloodstockDay2, dorsetEvent].includes(
          record.source_record_id,
        )
      )
        wanted.set(record.source_record_id, record);
    return wanted;
  };
  const before = await collect(genericRecordsFor(source));
  const after = await collect(recordsFor(source));
  const previous = before.get(event.mbid);
  const current = after.get(event.mbid);
  assert.ok(
    previous && current,
    "Hamilton event is missing from the saved shard",
  );
  assert.equal(previous.address, undefined);
  assert.equal(previous.attributes?.musicbrainz_venue_mbid, undefined);
  assert.equal(current.source_record_id, previous.source_record_id);
  assert.equal(current.source_record_id_kind, previous.source_record_id_kind);
  assert.equal(current.address, address);
  assert.equal(current.attributes?.musicbrainz_venue_mbid, heldAt.place.id);
  assert.equal(current.attributes?.musicbrainz_venue_name, heldAt.place.name);
  assert.equal(current.attributes?.musicbrainz_location_from, undefined);
  assert.deepEqual(current.raw, previous.raw);

  const day = after.get(bloodstockDay2)!;
  assert.equal(before.get(bloodstockDay2)!.lat, undefined);
  assert.deepEqual(
    { lat: day.lat, lng: day.lng, city: day.city },
    { lat: 52.732, lng: -1.696, city: "Walton-on-Trent" },
  );
  assert.deepEqual(day.attributes?.musicbrainz_location_from, {
    relation: "parent",
    mbids: [bloodstock2009],
  });
  const dorset = after.get(dorsetEvent)!;
  assert.deepEqual(
    { region: dorset.region, country: dorset.country_code, lat: dorset.lat },
    { region: "Dorset", country: "GB", lat: undefined },
  );
  assert.deepEqual(dorset.raw, before.get(dorsetEvent)!.raw);
});

test("a saved v1 run fails before writes when resumed from the v2 checkout", async () => {
  let queries = 0;
  const db = {
    on() {},
    async query(sql: string) {
      queries++;
      assert.match(
        sql,
        /^SELECT r\.\*,f\.logical_path,v\.file_sha256,v\.extractor_version/,
      );
      return {
        rows: [
          {
            id: "v1-run",
            logical_path: sourceFile,
            extractor_version: "1",
            options: { file: sourceFile, category: "music_festival" },
          },
        ],
      };
    },
  } as unknown as Pool;
  await assert.rejects(
    runOrchestration(db, {
      file: sourceFile,
      category: "music_festival",
      resume: "v1-run",
      dryRun: false,
      noLlm: true,
      retryFailed: false,
      shadow: false,
    }),
    /Extractor version changed; start a new run/,
  );
  assert.equal(queries, 1);
});

test("leave existing locations and ambiguous or unrelated place relations alone", () => {
  for (const override of [
    { address: "Original address" },
    { attributes: { street_address: "Original address" } },
    { lat: 1, lng: 2 },
    { city: "Auckland" },
    { relations: [heldAt, { ...heldAt, place: { id: "another" } }] },
    { relations: [{ ...heldAt, "type-id": "other" }] },
    { relations: [{ ...heldAt, direction: "backward" }] },
    { relations: [{ ...heldAt, "target-type": "area" }] },
    { relations: [null, { ...heldAt, place: null }] },
  ]) {
    const record = mapGenericRecord(
      { ...event, ...override },
      { sourceSlug: "musicbrainz" },
    )!;
    assert.equal(withVenueAddress(record), record);
  }
});

const meteor = {
  address,
  venue: "The Meteor",
  city: "Hamilton",
  country_code: "NZ",
};
const point = (details: Record<string, unknown>) => ({
  precision: "point" as const,
  raw_response: { address: details },
});

test("linked venue accepts a whole street and house number or a corroborated venue name", () => {
  for (const details of [
    { house_number: "1", road: "Victoria St." },
    { amenity: "Meteor Theatre", road: "Victoria Street" },
    { name: "Meteor Theatre", city: "Hamilton" },
  ]) {
    assert.equal(musicBrainzVenueResultIssue(meteor, point(details)), null);
  }
  assert.equal(
    musicBrainzVenueResultIssue(
      { ...meteor, address: "Europalaan 26, Genk" },
      point({ road: "Europalaan", house_number: "26" }),
    ),
    null,
  );
});

test("a venue name cannot override address or country contradictions", () => {
  const named = { name: "Meteor Theatre", city: "Hamilton" };
  for (const [details, reason] of [
    [
      { ...named, house_number: "1/657", road: "Victoria Street" },
      "venue_house_number_mismatch",
    ],
    [
      { ...named, house_number: "1", road: "Victoria Avenue" },
      "venue_road_mismatch",
    ],
    [{ ...named, country_code: "ca" }, "venue_country_mismatch"],
    [{ ...named, city: "Cambridge" }, "venue_address_unconfirmed"],
    [{ ...named, name: "Meteor Coffee" }, "venue_address_unconfirmed"],
  ] as const) {
    assert.equal(musicBrainzVenueResultIssue(meteor, point(details)), reason);
  }
  assert.equal(
    musicBrainzVenueResultIssue(
      { ...meteor, venue: "Main Stage" },
      point({ name: "Stage", city: "Hamilton" }),
    ),
    "venue_address_unconfirmed",
  );
  for (const hit of [
    { precision: "city" as const },
    { precision: "point" as const },
    {
      ...point({ ...named, road: "Victoria Street" }),
      raw_response: { class: "highway", address: named },
    },
  ] as const) {
    assert.equal(
      musicBrainzVenueResultIssue(meteor, hit),
      "venue_address_unconfirmed",
    );
  }
});

test("different saved addresses for Output in Naha require more than the same venue and city", () => {
  // The saved shards contain two place MBIDs for Output in the same city.
  const oldVenue = {
    address: "沖縄県那覇市久米2-5-7 久米ビル地下一階",
    venue: "Output",
    city: "Naha",
    country_code: "JP",
  };
  const otherVenue = point({
    name: "Output",
    city: "Naha",
    country_code: "jp",
  });
  assert.equal(
    musicBrainzVenueResultIssue(oldVenue, otherVenue),
    "venue_address_unconfirmed",
  );
});

test("range endpoints can agree while compound house numbers stay intact", () => {
  const venue = {
    address: "Weteringschans 6-8, Amsterdam",
    venue: "Paradiso",
    city: "Amsterdam",
  };
  assert.equal(
    musicBrainzVenueResultIssue(
      venue,
      point({ name: "Paradiso", road: "Weteringschans", house_number: "6" }),
    ),
    null,
  );
  assert.equal(
    musicBrainzVenueResultIssue(
      { ...venue, address: "Weteringschans 6–8, Amsterdam" },
      point({ road: "Weteringschans", house_number: "8" }),
    ),
    null,
  );
  for (const [address, road, house_number] of [
    ["52-19 Flushing Ave, Queens", "Flushing Avenue", "52"],
    ["2/323 William St, Northbridge", "William Street", "323"],
  ] as const) {
    assert.equal(
      musicBrainzVenueResultIssue(
        { ...venue, address },
        point({ road, house_number }),
      ),
      "venue_house_number_mismatch",
    );
  }
});

test("address prefixes and a missing comma before the city do not create false conflicts", () => {
  for (const [address, city, road, house_number] of [
    ["422 E 6th St Austin, TX 78701", "Austin", "East 6th Street", "422"],
    [
      "618 W 6th St Ste 200 Austin, TX 78701",
      "Austin",
      "West 6th Street",
      "618",
    ],
    ["484 Queen Street W Toronto", "Toronto", "Queen Street West", "484"],
    ["Pier 17, 89 South St", "New York", "South Street", "89"],
  ] as const) {
    assert.equal(
      musicBrainzVenueResultIssue(
        { address, venue: null, city },
        point({ road, house_number }),
      ),
      null,
      address,
    );
  }
  assert.equal(
    musicBrainzVenueResultIssue(
      { ...meteor, address: "1 Victoria Street Hamilton" },
      point({
        name: "Meteor Theatre",
        city: "Hamilton",
        road: "Other Street",
        house_number: "1",
      }),
    ),
    "venue_road_mismatch",
  );
  assert.equal(
    musicBrainzVenueResultIssue(
      { address: "Pier 17", venue: "Pier 17", city: "New York" },
      point({
        name: "Pier 17",
        city: "New York",
        road: "South Street",
        house_number: "89",
      }),
    ),
    "venue_address_unconfirmed",
  );
});

test("direction abbreviations keep letter-named streets distinct", () => {
  assert.equal(
    musicBrainzVenueResultIssue(
      { ...meteor, address: "1 E Street" },
      point({ road: "East Street", house_number: "1" }),
    ),
    "venue_road_mismatch",
  );
});

test("comma-separated MusicBrainz house numbers remain part of the street address", () => {
  const sala = {
    address: "Avinguda Isaac Albéniz, 8-10, 08391 Tiana, Barcelona, Spain",
    venue: "Sala Albéniz",
    city: "Tiana",
  };
  const hit = (house_number: string, postcode?: string) =>
    point({
      name: sala.venue,
      road: "Avinguda Isaac Albéniz",
      city: sala.city,
      house_number,
      postcode,
    });
  assert.equal(musicBrainzVenueResultIssue(sala, hit("8")), null);
  assert.equal(
    musicBrainzVenueResultIssue(sala, hit("99")),
    "venue_house_number_mismatch",
  );
  assert.equal(
    musicBrainzVenueResultIssue(
      { ...sala, address: "Avinguda Isaac Albéniz, 8, 08391 Tiana" },
      hit("99"),
    ),
    "venue_house_number_mismatch",
  );
  for (const houseNumber of ["1234", "10-120"]) {
    assert.equal(
      musicBrainzVenueResultIssue(
        {
          address: `Avenida Corrientes, ${houseNumber}, Buenos Aires`,
          venue: null,
          city: "Buenos Aires",
        },
        point({
          house_number: houseNumber,
          road: "Avenida Corrientes",
          postcode: "C1043",
        }),
      ),
      null,
    );
  }
  for (const address of [
    "Avinguda Isaac Albéniz 8, 08391, Tiana",
    "Avinguda Isaac Albéniz, 08391, Tiana",
  ]) {
    for (const postcode of ["08391", "08390", undefined]) {
      assert.equal(
        musicBrainzVenueResultIssue({ ...sala, address }, hit("8", postcode)),
        null,
      );
    }
  }
});

test("linked venue corroborates a central district with the enclosing city and country", () => {
  const location = {
    name: "Meteor Theatre",
    city: "Hamilton Central",
    county: "Hamilton City",
    country_code: "nz",
  };
  assert.equal(musicBrainzVenueResultIssue(meteor, point(location)), null);
  for (const changes of [
    { county: undefined },
    { county: "Waikato County" },
    { county: "Hamilton County" },
    { city: "Cambridge" },
    { country_code: undefined },
    { name: "Other Theatre" },
  ]) {
    assert.equal(
      musicBrainzVenueResultIssue(meteor, point({ ...location, ...changes })),
      "venue_address_unconfirmed",
    );
  }
  assert.equal(
    musicBrainzVenueResultIssue(
      meteor,
      point({ ...location, country_code: "us" }),
    ),
    "venue_country_mismatch",
  );
  assert.equal(
    musicBrainzVenueResultIssue(
      meteor,
      point({ ...location, house_number: "1/657" }),
    ),
    "venue_house_number_mismatch",
  );
});

const parts = (id: string, direction: "forward" | "backward") => ({
  "target-type": "event",
  "type-id": "65742183-b25c-469e-b094-ff6739e6699c",
  direction,
  event: { id, name: id },
});
const heldIn = (area: Record<string, unknown>) => ({
  "target-type": "area",
  "type-id": "542f8484-8bc7-3ce5-a022-747850b2b928",
  direction: "backward",
  area: { id: "area-" + String(area.name), ...area },
});
const mb = (mbid: string, fields: Record<string, unknown> = {}) =>
  mapGenericRecord(
    { mbid, name: mbid, relations: [], ...fields },
    { sourceSlug: "musicbrainz" },
  )!;

async function dump(...shards: Record<string, unknown>[][]) {
  const dir = await mkdtemp(join(tmpdir(), "musicbrainz-dump-"));
  const files: string[] = [];
  for (const [i, rows] of shards.entries()) {
    const file = join(
      dir,
      `musicbrainz_festivals_0${i + 1}_of_0${shards.length}.json`,
    );
    await writeFile(file, JSON.stringify(rows));
    files.push(file);
  }
  return { dir, files };
}

test("an event without a location takes its nearest located parent's, across shards", async () => {
  const festival = {
    mbid: "fest",
    name: "Fest 2009",
    lat: 52.7,
    lng: -1.7,
    city: "Walton",
    country: "United Kingdom",
    relations: [parts("day2", "forward")],
  };
  const day = {
    mbid: "day2",
    name: "Fest 2009, Day 2",
    relations: [parts("fest", "backward"), parts("stage", "forward")],
  };
  const stage = {
    mbid: "stage",
    name: "Fest 2009, Day 2: Main Stage",
    relations: [parts("day2", "backward")],
  };
  const { dir, files } = await dump([stage], [day, festival]);
  try {
    assert.deepEqual(await dumpFiles(files[0]!), files);
    const index = await buildRelatedIndex(files);
    const located = withRelatedLocation(mb("stage", stage), index);
    assert.deepEqual(
      [
        located.lat,
        located.lng,
        located.city,
        located.attributes?.country_name,
      ],
      [52.7, -1.7, "Walton", "United Kingdom"],
    );
    assert.deepEqual(located.attributes?.musicbrainz_location_from, {
      relation: "parent",
      mbids: ["fest"],
    });
    assert.deepEqual(located.raw, mb("stage", stage).raw);
    // A record with any location of its own is left alone, and so is its own country.
    const own = mb("stage", { ...stage, country: "Ireland" });
    assert.equal(withRelatedLocation(own, index), own);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("a missing shard stops extraction instead of silently losing related locations", async () => {
  const { dir, files } = await dump([], []);
  try {
    await rm(files[1]!);
    await assert.rejects(
      dumpFiles(files[0]!),
      /dump is incomplete: 1 of 02 shards/,
    );
    assert.deepEqual(await dumpFiles(join(dir, "single.json")), [
      join(dir, "single.json"),
    ]);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("an own area supplies a country, and a subdivision its name as region", () => {
  const index = new Map();
  const dorset = withRelatedLocation(
    mb("a", {
      relations: [
        heldIn({
          name: "Dorset",
          type: "Subdivision",
          "iso-3166-2-codes": ["GB-DOR"],
        }),
      ],
    }),
    index,
  );
  assert.deepEqual(
    [dorset.region, dorset.country_code, dorset.city, dorset.lat],
    ["Dorset", "GB", undefined, undefined],
  );
  assert.deepEqual(dorset.attributes?.musicbrainz_location_from, {
    relation: "area",
    mbids: ["area-Dorset"],
  });
  const country = withRelatedLocation(
    mb("b", {
      relations: [
        heldIn({ name: "Japan", type: "Country", "iso-3166-1-codes": ["JP"] }),
      ],
    }),
    index,
  );
  assert.deepEqual([country.region, country.country_code], [undefined, "JP"]);
  // A county without an ISO code names no country: "Adams County" exists in a dozen states.
  const county = mb("c", {
    relations: [heldIn({ name: "Adams County", type: "County" })],
  });
  assert.equal(withRelatedLocation(county, index), county);
});

test("a festival takes only the locality its located days share, never one day's point", () => {
  const day = (
    id: string,
    city: string,
    lat: number,
  ): [string, RelatedEvent] => [
    id,
    {
      parents: ["sxsw"],
      children: [],
      location: { city, country_name: "United States", lat, lng: -97.7 },
    },
  ];
  const sxsw = mb("sxsw", {
    relations: ["d1", "d2", "d3"].map((id) => parts(id, "forward")),
  });
  const agreed = withRelatedLocation(
    sxsw,
    new Map([
      day("d1", "Austin", 30.26),
      day("d2", "Austin", 30.27),
      ["d3", { parents: ["sxsw"], children: [], location: null }] as [
        string,
        RelatedEvent,
      ],
    ]),
  );
  assert.deepEqual(
    [agreed.city, agreed.attributes?.country_name, agreed.lat, agreed.address],
    ["Austin", "United States", undefined, undefined],
  );
  assert.deepEqual(agreed.attributes?.musicbrainz_location_from, {
    relation: "children",
    mbids: ["d1", "d2"],
  });
  const split = new Map([
    day("d1", "Austin", 30.26),
    day("d2", "Dallas", 32.8),
  ]);
  assert.equal(withRelatedLocation(sxsw, split), sxsw);
});

test("ambiguous or circular parent links give no location", () => {
  const located: RelatedEvent = {
    parents: [],
    children: [],
    location: { city: "Roskilde" },
  };
  const twoParents = mb("x", {
    relations: [parts("p1", "backward"), parts("p2", "backward")],
  });
  assert.equal(
    withRelatedLocation(
      twoParents,
      new Map([
        ["p1", located],
        ["p2", located],
      ]),
    ),
    twoParents,
  );
  const loop = mb("x", { relations: [parts("p1", "backward")] });
  const cycle = new Map<string, RelatedEvent>([
    ["p1", { parents: ["p2"], children: [], location: null }],
    ["p2", { parents: ["p1"], children: [], location: null }],
  ]);
  assert.equal(withRelatedLocation(loop, cycle), loop);
  // A parent missing from the dump ends the search; an area can still answer.
  const orphan = mb("y", {
    relations: [
      parts("gone", "backward"),
      heldIn({
        name: "Bavaria",
        type: "Subdivision",
        "iso-3166-2-codes": ["DE-BY"],
      }),
    ],
  });
  assert.equal(withRelatedLocation(orphan, new Map()).region, "Bavaria");
});
