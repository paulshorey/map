import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Extractor, RawRecord } from "../types.js";
import {
  mapGenericRecord,
  parseGenericRecords,
  separateOccurrences,
} from "./generic.js";

// MusicBrainz event → place "held at" relationship.
const HELD_AT = "e2c6f697-07dc-38b1-be0b-83d740165532";
// MusicBrainz event → event "parts": forward from a festival to its days or stages.
const PARTS = "65742183-b25c-469e-b094-ff6739e6699c";
// MusicBrainz event → area "held in".
const HELD_IN = "542f8484-8bc7-3ce5-a022-747850b2b928";

interface PlaceRelation {
  "target-type"?: string;
  "type-id"?: string;
  direction?: string;
  place?: {
    id?: string;
    name?: string;
    address?: string;
    area?: { type?: string; name?: string };
  };
}

interface Relation {
  "target-type"?: string;
  "type-id"?: string;
  direction?: string;
  event?: { id?: string; name?: string };
  area?: {
    id?: string;
    name?: string;
    type?: string;
    "iso-3166-1-codes"?: string[];
    "iso-3166-2-codes"?: string[];
  };
}

export function withVenueAddress(record: RawRecord): RawRecord {
  if (
    record.address ||
    record.attributes?.venue_address ||
    record.attributes?.street_address ||
    (record.lat !== undefined && record.lng !== undefined)
  )
    return record;
  const { relations } = record.raw as { relations?: (PlaceRelation | null)[] };
  if (!Array.isArray(relations)) return record;
  const venues = relations.filter(
    (r) =>
      r?.["target-type"] === "place" &&
      r.direction === "forward" &&
      r["type-id"] === HELD_AT,
  );
  // A multi-site event has no single address, even if only one venue lists one.
  if (venues.length !== 1) return record;
  const place = venues[0]?.place;
  if (
    typeof place?.address !== "string" ||
    !place.address.trim() ||
    typeof place.id !== "string" ||
    !place.id.trim()
  )
    return record;
  const area = place.area;
  if (
    area?.type === "City" &&
    typeof area.name === "string" &&
    record.city &&
    area.name.trim().toLowerCase() !== record.city.toLowerCase()
  )
    return record;
  return {
    ...record,
    address: place.address.trim(),
    attributes: {
      ...record.attributes,
      musicbrainz_venue_mbid: place.id,
      ...(typeof place.name === "string" && place.name.trim()
        ? { musicbrainz_venue_name: place.name.trim() }
        : {}),
    },
  };
}

/** The location fields a record carries itself. */
interface Location {
  lat?: number;
  lng?: number;
  address?: string;
  city?: string;
  region?: string;
  country_code?: string;
  country_name?: string;
}
const LOCALITY = ["city", "region", "country_code", "country_name"] as const;

/** Null when the record has no location of its own. */
export function ownLocation(record: RawRecord): Location | null {
  const location: Location = {};
  if (record.lat !== undefined && record.lng !== undefined) {
    location.lat = record.lat;
    location.lng = record.lng;
  }
  if (record.address) location.address = record.address;
  if (record.city) location.city = record.city;
  if (record.region) location.region = record.region;
  if (record.country_code) location.country_code = record.country_code;
  const countryName = record.attributes?.country_name;
  if (typeof countryName === "string" && countryName)
    location.country_name = countryName;
  return Object.keys(location).length ? location : null;
}

/** One event of the dump: its parent and child events and its own location. */
export interface RelatedEvent {
  parents: string[];
  children: string[];
  location: Location | null;
}
export type RelatedIndex = ReadonlyMap<string, RelatedEvent>;

function relationsOf(record: RawRecord): Relation[] {
  const { relations } = (record.raw ?? {}) as { relations?: unknown };
  return Array.isArray(relations)
    ? relations.filter((r): r is Relation => !!r && typeof r === "object")
    : [];
}

export function relatedEvent(record: RawRecord): RelatedEvent {
  const parts = (direction: string) =>
    relationsOf(record)
      .filter(
        (r) =>
          r["target-type"] === "event" &&
          r["type-id"] === PARTS &&
          r.direction === direction &&
          typeof r.event?.id === "string",
      )
      .map((r) => r.event!.id!);
  return {
    parents: parts("backward"),
    children: parts("forward"),
    location: ownLocation(record),
  };
}

/** The nearest parent event with a location of its own, through single-parent links. */
function parentLocation(record: RawRecord, index: RelatedIndex) {
  const seen = new Set([record.source_record_id]);
  let parents = relatedEvent(record).parents;
  while (parents.length === 1 && !seen.has(parents[0]!)) {
    const id = parents[0]!;
    seen.add(id);
    const parent = index.get(id);
    if (!parent) return null;
    if (parent.location)
      return {
        location: parent.location,
        from: { relation: "parent", mbids: [id] },
      };
    parents = parent.parents;
  }
  return null;
}

/** The event's own area, when its ISO code names a country. */
function areaLocation(record: RawRecord) {
  for (const r of relationsOf(record)) {
    if (r["target-type"] !== "area" || r["type-id"] !== HELD_IN) continue;
    const area = r.area;
    const subdivision = area?.["iso-3166-2-codes"]?.[0];
    const country =
      subdivision?.split("-")[0] ?? area?.["iso-3166-1-codes"]?.[0];
    if (!area?.id || !country || !/^[A-Z]{2}$/.test(country)) continue;
    const location: Location = { country_code: country };
    if (subdivision && area.name) location.region = area.name;
    return { location, from: { relation: "area", mbids: [area.id] } };
  }
  return null;
}

/** The locality every located child event shares; never a child's point or address. */
function childrenLocation(record: RawRecord, index: RelatedIndex) {
  const located = relatedEvent(record)
    .children.map((id) => [id, index.get(id)?.location] as const)
    .filter((entry): entry is readonly [string, Location] => !!entry[1]);
  const localities = new Set(
    located.map(([, l]) =>
      JSON.stringify(LOCALITY.map((key) => l[key] ?? null)),
    ),
  );
  if (localities.size !== 1) return null;
  const location: Location = {};
  for (const key of LOCALITY) {
    const value = located[0]![1][key];
    if (value) location[key] = value;
  }
  if (!Object.keys(location).length) return null;
  return {
    location,
    from: { relation: "children", mbids: located.map(([id]) => id).sort() },
  };
}

/**
 * An event with no location of its own takes one from the dump: its nearest located parent
 * event (the festival a day or stage belongs to), else its own area when that names a
 * country, else the locality all its located child events share. The source of the
 * location is recorded; the raw event is unchanged.
 */
export function withRelatedLocation(
  record: RawRecord,
  index: RelatedIndex,
): RawRecord {
  if (ownLocation(record)) return record;
  const found =
    parentLocation(record, index) ??
    areaLocation(record) ??
    childrenLocation(record, index);
  if (!found) return record;
  const { country_name, ...columns } = found.location;
  return {
    ...record,
    ...columns,
    attributes: {
      ...record.attributes,
      ...(country_name ? { country_name } : {}),
      musicbrainz_location_from: found.from,
    },
  };
}

/** Every shard of the dump the file belongs to; a missing shard is an error. */
export async function dumpFiles(file: string): Promise<string[]> {
  const shard = /^(.*)_\d+_of_(\d+)\.json$/i.exec(basename(file));
  if (!shard) return [file];
  const [, prefix, total] = shard;
  const pattern = new RegExp(
    `^${prefix!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}_\\d+_of_${total}\\.json$`,
    "i",
  );
  const files = (await readdir(dirname(file)))
    .filter((name) => pattern.test(name))
    .sort()
    .map((name) => join(dirname(file), name));
  if (files.length !== Number(total))
    throw new Error(
      `MusicBrainz dump is incomplete: ${files.length} of ${total} shards beside ${basename(file)}`,
    );
  return files;
}

export async function buildRelatedIndex(
  files: string[],
): Promise<RelatedIndex> {
  const index = new Map<string, RelatedEvent>();
  // One shard at a time; parsing whole is about ten times faster than streaming.
  for (const file of files)
    for (const raw of JSON.parse(await readFile(file, "utf8")) as unknown[]) {
      const record = mapGenericRecord(raw, { sourceSlug: "musicbrainz" });
      if (record && !index.has(record.source_record_id))
        index.set(
          record.source_record_id,
          relatedEvent(withVenueAddress(record)),
        );
    }
  return index;
}

export const musicBrainzExtractor: Extractor = {
  slug: "musicbrainz",
  genericOccurrenceIdentity: true,
  async *parse(file) {
    // A festival and its days or stages can sit in different shards of the same dump.
    const index = await buildRelatedIndex(await dumpFiles(file));
    const read = () => parseGenericRecords(file, { sourceSlug: "musicbrainz" });
    for await (const record of separateOccurrences(read, "musicbrainz")) {
      yield withRelatedLocation(withVenueAddress(record), index);
    }
  },
};
