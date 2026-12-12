import { writeCanonicalLocations } from "./canonical-locations.js";
import { refreshReviewFlags } from "../../sql/review-flags.js";
import {
  ensureLocationAssessments,
  publicationAwaitingLocationSql,
} from "../../sql/location-assessments.js";
import { LOCATION_ASSESSMENT_VERSION } from "./location-assessment.js";
import { canonicalLocation } from "./canonical-location.js";
import {
  canonicalPoints,
  canonicalCoordinateEvidence,
  locationSpecificity,
} from "./canonical-points.js";
import { PIPELINE_VERSIONS } from "./pipeline-versions.js";
import { CANONICAL_WRITER_LOCK } from "../../lib/ingestion/locks.js";
import { currentAttempt } from "./execution.js";
import { isProviderRunaway } from "./provider-guard.js";
import type { PoolClient } from "pg";
import { chat, LlmError, type ChatOptions } from "./providers/llm.js";
import { memoizedLlm } from "./llm-memo.js";
import { getSourceDefinition } from "./sources.js";
import { isWithinProximityBox, proximityDegFor } from "./match/anchors.js";
import { nameSimilarity, normalizeComparable } from "./match/text.js";
import { stableHash } from "./hash.js";
import {
  composeGeneratedName,
  GENERATED_NAME_KEYS,
  localityLabel,
} from "./normalize/generated-name.js";

interface MergeRow {
  id: string;
  membership_id: string;
  active_location_assessment_id?: string;
  active_normalization_id: string | null;
  active_geocode_id: string | null;
  active_embedding_id: string | null;
  source_id: string;
  source_slug: string;
  source_trust: number;
  name: string | null;
  description: string | null;
  website: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  region: string | null;
  country_code: string | null;
  lng: number | null;
  lat: number | null;
  coordinate_precision: string | null;
  coordinate_source: string | null;
  hours: string | null;
  photo_url: string | null;
  starts_at: Date | null;
  ends_at: Date | null;
  date_precision: string | null;
  category_slugs: string[] | null;
  attributes: Record<string, unknown> | null;
  location_validation: Record<string, unknown> | null;
}

interface FieldChoice<T> {
  value: T | null;
  row: MergeRow | null;
}

interface OccurrenceChoice {
  starts_at: Date;
  ends_at: Date | null;
  date_precision: string | null;
  row: MergeRow;
}

export interface RebuildOptions {
  noLlm: boolean;
  /** A failed description merge throws instead of publishing the verbatim fallback. */
  strictLlm?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function provenance(row: MergeRow | null): Record<string, unknown> | null {
  if (!row) return null;
  return {
    source: row.source_slug,
    source_id: row.source_id,
    research_id: row.id,
  };
}

function chooseText(
  rows: MergeRow[],
  getter: (row: MergeRow) => string | null,
  opts: { preferLonger?: boolean; preferShorter?: boolean } = {},
): FieldChoice<string> {
  const candidates = rows
    .map((row) => ({ row, value: nonEmpty(getter(row)) }))
    .filter((c): c is { row: MergeRow; value: string } => c.value !== null)
    .sort((a, b) => {
      const trust = b.row.source_trust - a.row.source_trust;
      if (trust !== 0) return trust;
      if (opts.preferShorter) return a.value.length - b.value.length;
      if (opts.preferLonger) return b.value.length - a.value.length;
      return 0;
    });
  return {
    value: candidates[0]?.value ?? null,
    row: candidates[0]?.row ?? null,
  };
}

function hasGeneratedName(row: MergeRow): boolean {
  return asRecord(row.attributes).name_generated === true;
}

/**
 * A nameless canonical's display name: the most trusted generated member's subject ("Caravan
 * site (Operator)") with the canonical's resolved locality, which reverse geocoding may have
 * filled after normalization. Only used when no member has a real name.
 */
function generatedCanonicalName(
  rows: MergeRow[],
  location: ReturnType<typeof canonicalLocation>,
  coords: { lat: number; lng: number } | null,
): FieldChoice<string> {
  const row = rows.find(hasGeneratedName) ?? null;
  if (!row) return { value: null, row: null };
  const attrs = asRecord(row.attributes);
  const subject =
    nonEmpty(attrs.generated_name_subject as string | null) ??
    nonEmpty(attrs.generated_name as string | null);
  if (!subject) return { value: null, row: null };
  const locality = localityLabel({
    city: location.city.value,
    region: location.region.value,
    countryCode: location.country_code.value,
  });
  return {
    value: composeGeneratedName(subject, locality, coords?.lat ?? null, coords?.lng ?? null),
    row,
  };
}

function coordinateRank(value: string | null): number {
  if (value === "point") return 3;
  if (value === null) return 2;
  if (value === "city") return 1;
  return 0;
}

function coordTrust(row: MergeRow): number {
  return (
    getSourceDefinition(row.source_slug)?.meta.coord_trust ?? row.source_trust
  );
}

function coordinateSlugs(rows: MergeRow[]): string[] {
  const slugs = [...new Set(rows.flatMap((row) => row.category_slugs ?? []))];
  return slugs.length > 0 ? slugs : ["__default__"];
}

function chooseCorroboratedPoint(rows: MergeRow[]): MergeRow | null {
  const pointRows = rows.filter(
    (row) =>
      row.coordinate_precision === "point" &&
      row.lat !== null &&
      row.lng !== null,
  );
  if (pointRows.length < 2) return null;

  const slugs = coordinateSlugs(rows);
  if (proximityDegFor(slugs) <= 0) return null;

  const groups = pointRows.map((center) => {
    const members = pointRows.filter((row) =>
      isWithinProximityBox(
        { lat: center.lat!, lng: center.lng! },
        { lat: row.lat!, lng: row.lng! },
        slugs,
      ),
    );
    return {
      center,
      members,
      sourceSupport: new Set(members.map((row) => row.source_id)).size,
    };
  });

  groups.sort(
    (a, b) =>
      b.sourceSupport - a.sourceSupport || b.members.length - a.members.length,
  );
  const best = groups[0];
  const second = groups[1];
  if (!best || best.sourceSupport < 2) return null;
  if (second && second.sourceSupport === best.sourceSupport) return null;

  return (
    [...best.members].sort(
      (a, b) =>
        coordTrust(b) - coordTrust(a) || b.source_trust - a.source_trust,
    )[0] ?? null
  );
}

function chooseCoordinates(
  rows: MergeRow[],
): FieldChoice<{ lat: number; lng: number }> {
  const corroborated = chooseCorroboratedPoint(rows);
  if (corroborated && corroborated.lat !== null && corroborated.lng !== null) {
    return {
      value: { lat: corroborated.lat, lng: corroborated.lng },
      row: corroborated,
    };
  }

  const candidates = rows
    .filter((row) => row.lat !== null && row.lng !== null)
    .sort((a, b) => {
      const precision =
        coordinateRank(b.coordinate_precision) -
        coordinateRank(a.coordinate_precision);
      if (precision !== 0) return precision;
      return coordTrust(b) - coordTrust(a) || b.source_trust - a.source_trust;
    });
  const row = candidates[0] ?? null;
  return {
    value:
      row && row.lat !== null && row.lng !== null
        ? { lat: row.lat, lng: row.lng }
        : null,
    row,
  };
}

function extractUrls(value: string): Set<string> {
  return new Set(value.match(/https?:\/\/[^\s)]+/g) ?? []);
}

function descriptionFallback(rows: MergeRow[]): FieldChoice<string> {
  return chooseText(rows, (row) => row.description, { preferLonger: true });
}

function featureRows(rows: MergeRow[], anchorName: string | null): MergeRow[] {
  const anchorNorm = normalizeComparable(anchorName);
  if (!anchorNorm) return [];
  return rows.filter((row) => {
    const hasContent =
      nonEmpty(row.name) !== null || nonEmpty(row.description) !== null;
    if (!hasContent) return false;
    if (normalizeComparable(row.name) === anchorNorm) return false;
    return nameSimilarity(anchorName, row.name) < 0.9;
  });
}

function containedFeatureNames(
  rows: MergeRow[],
  anchorName: string | null,
): string[] {
  const names = featureRows(rows, anchorName)
    .map((row) => nonEmpty(row.name))
    .filter((name): name is string => name !== null)
    .sort(
      (a, b) =>
        normalizeComparable(a).localeCompare(normalizeComparable(b)) ||
        a.localeCompare(b),
    );
  return [...new Set(names)];
}

function proximityDescription(
  rows: MergeRow[],
  anchorName: string | null,
): { value: string | null; provenance: Record<string, unknown> | null } | null {
  const features = featureRows(rows, anchorName);
  if (features.length === 0) return null;

  const anchorNorm = normalizeComparable(anchorName);
  const anchorRows = rows.filter(
    (row) => normalizeComparable(row.name) === anchorNorm,
  );
  const anchorDescription = descriptionFallback(
    anchorRows.length > 0 ? anchorRows : rows,
  );

  const byName = new Map<string, MergeRow[]>();
  for (const row of features) {
    const key = normalizeComparable(row.name) || row.id;
    byName.set(key, [...(byName.get(key) ?? []), row]);
  }

  const sections = [...byName.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, group]) => {
      const title = chooseText(group, (row) => row.name, {
        preferShorter: true,
      }).value;
      const body = chooseText(group, (row) => row.description, {
        preferLonger: true,
      }).value;
      if (title && body) return `**${title}**\n${body}`;
      if (title) return `**${title}**`;
      return body ?? "";
    })
    .filter((section) => section.length > 0);

  if (sections.length === 0) return null;

  const parts = [anchorDescription.value, ...sections].filter(
    (part): part is string => Boolean(part),
  );
  return {
    value: parts.join("\n\n"),
    provenance: {
      source: "proximity_aggregate",
      research_ids: [
        ...(anchorDescription.row ? [anchorDescription.row.id] : []),
        ...features.map((row) => row.id),
      ],
      sources: [...new Set(rows.map((row) => row.source_slug))],
    },
  };
}

async function chooseDescription(
  rows: MergeRow[],
  noLlm: boolean,
  anchorName: string | null,
  strict = false,
): Promise<{
  value: string | null;
  provenance: Record<string, unknown> | null;
}> {
  const aggregated = proximityDescription(rows, anchorName);
  if (aggregated) return aggregated;

  const descriptions = rows
    .map((row) => ({ row, value: nonEmpty(row.description) }))
    .filter((d): d is { row: MergeRow; value: string } => d.value !== null);
  if (descriptions.length === 0) return { value: null, provenance: null };

  const unique = new Map<string, { row: MergeRow; value: string }>();
  for (const d of descriptions) {
    unique.set(normalizeComparable(d.value), d);
  }
  if (unique.size === 1) {
    const only = descriptions.sort(
      (a, b) => b.row.source_trust - a.row.source_trust,
    )[0]!;
    return { value: only.value, provenance: provenance(only.row) };
  }

  if (noLlm) {
    const fallback = descriptionFallback(rows);
    return { value: fallback.value, provenance: provenance(fallback.row) };
  }

  const allowedUrls = new Set<string>();
  for (const d of descriptions) {
    for (const url of extractUrls(d.value)) allowedUrls.add(url);
  }

  try {
    const request: ChatOptions = {
      purpose: "description_fusion",
      system:
        "Combine multiple source descriptions for one POI into concise factual Markdown. Preserve useful links and basic formatting. Do not invent details or URLs.",
      user: JSON.stringify({
        descriptions: descriptions.map((d) => ({
          source: d.row.source_slug,
          text: d.value,
        })),
      }),
      maxTokens: 700,
    };
    // The answer depends only on this request, so it may be fetched before the lock is taken.
    const fused = await memoizedLlm("description_fusion", request, async () => {
      try {
        return await chat(request);
      } catch (error) {
        if (!(error instanceof LlmError) || error.result?.finishReason !== "length")
          throw error;
        // Retry within the deferred call so both requests run outside the writer lock.
        return chat({ ...request, maxTokens: 2800 });
      }
    });
    const introduced = [...extractUrls(fused)].filter(
      (url) => !allowedUrls.has(url),
    );
    if (introduced.length === 0 && fused.trim().length > 0) {
      return {
        value: fused.trim(),
        provenance: {
          source: "llm_fusion",
          research_ids: descriptions.map((d) => d.row.id),
          source_ids: descriptions.map((d) => d.row.source_id),
          sources: descriptions.map((d) => d.row.source_slug),
        },
      };
    }
  } catch (err) {
    // A guard stop means "stop the process", never "use the fallback and keep going".
    if (currentAttempt() || strict || isProviderRunaway(err)) throw err;
    console.warn(
      `Description fusion failed; using verbatim fallback: ${(err as Error).message}`,
    );
  }

  const fallback = descriptionFallback(rows);
  return { value: fallback.value, provenance: provenance(fallback.row) };
}

function mergeAttributes(rows: MergeRow[]): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  const ordered = [...rows].sort((a, b) => a.source_trust - b.source_trust);
  for (const row of ordered) {
    const attrs = asRecord(row.attributes);
    for (const [key, value] of Object.entries(attrs)) {
      if (
        value === undefined ||
        value === null ||
        key.startsWith("_") ||
        key === "location_enrichment" ||
        key === "location_unresolved" ||
        key === "map_locations" ||
        key === "coordinate_evidence"
      )
        continue;
      if (Array.isArray(value)) {
        const current = Array.isArray(merged[key])
          ? (merged[key] as unknown[])
          : [];
        merged[key] = [...new Set([...current, ...value])];
      } else if (typeof value === "object" && !Array.isArray(value)) {
        merged[key] = { ...asRecord(merged[key]), ...asRecord(value) };
      } else {
        merged[key] = value;
      }
    }
  }
  return merged;
}

async function syncCategories(
  client: PoolClient,
  canonicalId: string,
  rows: MergeRow[],
): Promise<string | null> {
  const slugs = [...new Set(rows.flatMap((row) => row.category_slugs ?? []))];
  await client.query(`DELETE FROM canonical_poi_categories WHERE poi_id = $1`, [
    canonicalId,
  ]);
  if (slugs.length === 0) return null;

  const { rows: categories } = await client.query<{
    id: string;
    slug: string;
    sort_order: number;
  }>(
    `SELECT id, slug, sort_order
     FROM canonical_categories
     WHERE slug = ANY($1)
     ORDER BY sort_order, display_name`,
    [slugs],
  );
  if (categories.length === 0) return null;

  const bestRow = [...rows].sort((a, b) => b.source_trust - a.source_trust)[0];
  const preferredSlug = bestRow?.category_slugs?.find((slug) =>
    categories.some((c) => c.slug === slug),
  );
  const primary =
    categories.find((c) => c.slug === preferredSlug) ?? categories[0]!;

  for (const category of categories) {
    await client.query(
      `INSERT INTO canonical_poi_categories (poi_id, category_id, is_primary)
       VALUES ($1, $2, $3)
       ON CONFLICT (poi_id, category_id) DO UPDATE SET is_primary = EXCLUDED.is_primary`,
      [canonicalId, category.id, category.id === primary.id],
    );
  }

  return primary.id;
}

function validDate(value: Date | null): Date | null {
  return value && !Number.isNaN(value.getTime()) ? value : null;
}

function occurrenceFromRow(row: MergeRow): OccurrenceChoice | null {
  const start = validDate(row.starts_at);
  if (!start) return null;
  const parsedEnd = validDate(row.ends_at);
  return {
    starts_at: start,
    ends_at: parsedEnd && parsedEnd >= start ? parsedEnd : null,
    date_precision: row.date_precision,
    row,
  };
}

function buildOccurrences(rows: MergeRow[]): OccurrenceChoice[] {
  const byStart = new Map<number, OccurrenceChoice>();
  for (const row of rows) {
    const occurrence = occurrenceFromRow(row);
    if (!occurrence) continue;
    const key = occurrence.starts_at.getTime();
    const existing = byStart.get(key);
    if (!existing || row.source_trust > existing.row.source_trust) {
      byStart.set(key, occurrence);
    }
  }

  return [...byStart.values()].sort(
    (a, b) =>
      a.starts_at.getTime() - b.starts_at.getTime() ||
      b.row.source_trust - a.row.source_trust,
  );
}

function chooseRepresentativeOccurrence(
  occurrences: OccurrenceChoice[],
): OccurrenceChoice | null {
  if (occurrences.length === 0) return null;
  const now = new Date();
  const todayUtc = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const activeOrUpcoming = occurrences
    .filter(
      (occurrence) =>
        (occurrence.ends_at ?? occurrence.starts_at).getTime() >= todayUtc,
    )
    .sort(
      (a, b) =>
        a.starts_at.getTime() - b.starts_at.getTime() ||
        b.row.source_trust - a.row.source_trust,
    );
  if (activeOrUpcoming[0]) return activeOrUpcoming[0];

  return [...occurrences].sort(
    (a, b) =>
      b.starts_at.getTime() - a.starts_at.getTime() ||
      b.row.source_trust - a.row.source_trust,
  )[0]!;
}

async function syncOccurrences(
  client: PoolClient,
  canonicalId: string,
  rows: MergeRow[],
): Promise<OccurrenceChoice[]> {
  const occurrences = buildOccurrences(rows);
  await client.query(
    `DELETE FROM canonical_poi_occurrences WHERE poi_id = $1`,
    [canonicalId],
  );
  // One statement. buildOccurrences already keeps one occurrence per start; typed arrays
  // keep the driver's date handling, which JSON would not for years outside 1-9999.
  if (occurrences.length)
    await client.query(
      `INSERT INTO canonical_poi_occurrences (poi_id, starts_at, ends_at, date_precision)
       SELECT $1, s, e, p FROM unnest($2::timestamptz[], $3::timestamptz[], $4::text[]) AS t(s, e, p)`,
      [
        canonicalId,
        occurrences.map((o) => o.starts_at),
        occurrences.map((o) => o.ends_at),
        occurrences.map((o) => o.date_precision),
      ],
    );
  return occurrences;
}

/** Member columns a canonical build reads; `m` is the membership, `rp` the research record. */
const MEMBER_COLUMNS = `rp.id, m.id AS membership_id, rp.active_normalization_id, rp.active_geocode_id,
       rp.active_embedding_id, rp.source_id, rs.slug AS source_slug, rs.trust AS source_trust,
       rp.name, rp.description, rp.website, rp.phone, rp.address, rp.city, rp.region, rp.country_code,
       rp.lng, rp.lat, rp.coordinate_precision, rp.coordinate_source,
       COALESCE(rp.attributes->>'opening_hours', rp.attributes->>'hours') AS hours,
       COALESCE(rp.attributes->>'photo_url', rp.attributes->>'image') AS photo_url,
       rp.starts_at, rp.ends_at, rp.date_precision,
       rp.category_slugs, rp.attributes, g.validation AS location_validation`;
const MEMBER_JOINS = `JOIN research_sources rs ON rs.id = rp.source_id
     LEFT JOIN research_poi_geocodes g ON g.id=rp.active_geocode_id AND g.normalization_id=rp.active_normalization_id AND g.status='resolved'`;
const MEMBER_SELECT = `SELECT
       ${MEMBER_COLUMNS}
     FROM research_canonical_memberships m
     JOIN research_pois rp ON rp.id = m.research_poi_id
     ${MEMBER_JOINS}`;
// The id breaks ties (a bulk import shares one last_seen_at), so every query shape lists
// members, and therefore descriptions, in the same order.
const MEMBER_ORDER = "ORDER BY rs.trust DESC, rp.last_seen_at DESC, rp.id";

/**
 * Ask for the description a build would write if `joiningId` joined `canonicalId` (or
 * started a new canonical when null), without writing anything. Its only purpose is to
 * make the model call before the canonical lock is taken: inside an LLM memo, the later
 * locked build finds the answer waiting. A wrong guess costs nothing; the build asks again.
 * Members are looked up by index: an OR across the join made every match scan all research
 * rows in a parallel hash join, whose shared memory ran out under concurrent matches.
 */
export async function prefetchDescription(
  client: Pick<PoolClient, "query">,
  canonicalId: string | null,
  joiningId: string,
): Promise<void> {
  const { rows } = await client.query<MergeRow>(
    `SELECT
       ${MEMBER_COLUMNS}
     FROM research_pois rp
     LEFT JOIN research_canonical_memberships m
       ON m.research_poi_id = rp.id AND m.active AND m.canonical_poi_id = $1
     ${MEMBER_JOINS}
     WHERE rp.is_poi AND rp.retired_at IS NULL AND rp.id IN (
       SELECT research_poi_id FROM research_canonical_memberships
       WHERE canonical_poi_id = $1 AND active
       UNION SELECT $2::uuid)
     ${MEMBER_ORDER}`,
    [canonicalId, joiningId],
  );
  if (rows.length < 2) return;
  const name = chooseText(rows, (row) => row.name, { preferShorter: true });
  await chooseDescription(rows, false, name.value);
}

export async function rebuildCanonicalPoi(
  client: PoolClient,
  canonicalId: string,
  opts: RebuildOptions,
): Promise<{ published: boolean; reason?: string }> {
  await client.query("SELECT pg_advisory_xact_lock($1)", [
    CANONICAL_WRITER_LOCK,
  ]);
  // Explicit retirement/exclusion/cleanup must not keep serving removed members.
  // An uncertain refresh of a live member retains its previous accepted snapshot.
  await client.query(
    `UPDATE canonical_pois cp SET status='hidden',updated_at=now()
    WHERE cp.id=$1 AND cp.status<>'hidden' AND (cp.active_build_id IS NULL OR EXISTS(
      SELECT 1 FROM canonical_poi_build_inputs bi JOIN research_pois rp ON rp.id=bi.research_poi_id
      WHERE bi.build_id=cp.active_build_id AND (rp.retired_at IS NOT NULL OR NOT rp.is_poi)))`,
    [canonicalId],
  );
  const { rows } = await client.query<MergeRow>(
    `${MEMBER_SELECT}
     WHERE m.canonical_poi_id = $1 AND m.active AND rp.is_poi AND rp.retired_at IS NULL
     ${MEMBER_ORDER}`,
    [canonicalId],
  );

  if (rows.length === 0) {
    const held = await client.query(
      `SELECT ${publicationAwaitingLocationSql()} AS held FROM canonical_pois cp WHERE cp.id=$1`,
      [canonicalId],
    );
    if (held.rows[0]?.held)
      return { published: false, reason: "location_refresh_pending" };
    await client.query(
      `DELETE FROM canonical_poi_occurrences WHERE poi_id = $1`,
      [canonicalId],
    );
    await client.query(
      `UPDATE canonical_pois SET status = 'hidden', updated_at = now() WHERE id = $1`,
      [canonicalId],
    );
    return { published: false, reason: "no_active_members" };
  }

  // Record the advisory assessment, then publish every plottable candidate.
  const assessments = await ensureLocationAssessments(
    client,
    rows.map((row) => row.id),
  ).catch((error) => {
    // The failed transaction rolls back, so the error is the only record of where it was.
    if (error?.code === "lineage_invalid")
      error.message += ` (active member of canonical POI ${canonicalId})`;
    throw error;
  });
  for (const row of rows)
    row.active_location_assessment_id = assessments.get(row.id)!;

  // A member with a real name always wins over a generated one.
  let name = chooseText(rows, (row) => (hasGeneratedName(row) ? null : row.name), {
    preferShorter: true,
  });
  const description = await chooseDescription(
    rows,
    opts.noLlm,
    name.value,
    opts.strictLlm,
  );
  const website = chooseText(rows, (row) => row.website);
  const phone = chooseText(rows, (row) => row.phone);

  const hours = chooseText(rows, (row) => row.hours);
  const photo = chooseText(rows, (row) => row.photo_url);
  let coords = chooseCoordinates(rows);
  const evidence = canonicalCoordinateEvidence(rows, coords.row);
  const preferred =
    evidence.source_coordinates ?? evidence.inferred_coordinates;
  if (preferred)
    coords = {
      value: { lat: preferred.lat, lng: preferred.lng },
      row: rows.find((row) => row.id === preferred.research_id) ?? coords.row,
    };
  const points = canonicalPoints(rows, coords.row);
  const location = canonicalLocation(rows, coords.row);
  const address = location.address;
  const occurrences = await syncOccurrences(client, canonicalId, rows);
  const dates = chooseRepresentativeOccurrence(occurrences);
  const primaryCategoryId = await syncCategories(client, canonicalId, rows);
  const popularity = new Set(rows.map((row) => row.source_id)).size;
  let nameGenerated = false;
  if (!name.value) {
    const generated = generatedCanonicalName(rows, location, coords.value);
    if (generated.value) {
      name = generated;
      nameGenerated = true;
    }
  }
  const attributes = mergeAttributes(rows);
  // Reserved: members' generated-name facts never carry over; the canonical states its own.
  for (const key of GENERATED_NAME_KEYS) delete attributes[key];
  if (nameGenerated) attributes.name_generated = true;
  attributes.coordinate_evidence = evidence;
  // Reserved: a member's raw attributes can never set this flag.
  const specificity = locationSpecificity(evidence, rows);
  if (specificity) attributes.location_specificity = specificity;
  else delete attributes.location_specificity;
  attributes.location_assessment = {
    advisory: true,
    policy_version: LOCATION_ASSESSMENT_VERSION,
    venue_verified: false,
    edition_verified: false,
    members: rows.map((row) => ({
      research_id: row.id,
      assessment_id: row.active_location_assessment_id ?? null,
    })),
  };
  for (const field of ["country_code", "city", "region"] as const) {
    if (location[field].value) attributes[field] = location[field].value;
    else delete attributes[field];
  }
  const features = containedFeatureNames(rows, name.value);
  if (features.length > 0) attributes.contained_features = features;

  const fieldProvenance = {
    name: nameGenerated
      ? { ...provenance(name.row), generated: true }
      : provenance(name.row),
    description: description.provenance,
    website: provenance(website.row),
    phone: provenance(phone.row),
    address: address.provenance,
    country_code: location.country_code.provenance,
    city: location.city.provenance,
    region: location.region.provenance,
    hours: provenance(hours.row),
    photo_url: provenance(photo.row),
    coordinates: provenance(coords.row),
    coordinate_evidence: Object.fromEntries(
      Object.entries(evidence).map(([slot, p]) => [
        slot,
        p
          ? {
              research_id: p.research_id,
              source_id: p.source_id,
              normalization_id: p.normalization_id,
              geocode_id: p.geocode_id,
              kind: p.kind,
              origin: p.origin,
            }
          : null,
      ]),
    ),
    coordinate_precision: coords.row?.coordinate_precision ?? null,
    coordinate_source: coords.row?.coordinate_source ?? null,
    starts_at: provenance(dates?.row ?? null),
    occurrences: {
      count: occurrences.length,
      research_ids: occurrences.map((occurrence) => occurrence.row.id),
      sources: [
        ...new Set(occurrences.map((occurrence) => occurrence.row.source_slug)),
      ],
    },
    attributes: {
      sources: [...new Set(rows.map((row) => row.source_slug))],
      research_ids: rows.map((row) => row.id),
    },
  };

  const finalName = name.value ?? rows[0]!.id;
  const finalCoords = coords.value;
  if (!finalCoords) {
    await client.query(
      `UPDATE canonical_pois
       SET name = $2, status = 'hidden', popularity = $3, field_provenance = $4::jsonb,
           updated_at = now()
       WHERE id = $1`,
      [canonicalId, finalName, popularity, JSON.stringify(fieldProvenance)],
    );
    return { published: false, reason: "unlocated" };
  }

  await client.query(
    `UPDATE canonical_pois SET
       name = $2,
       description = $3,
       photo_url = $4,
       address = $5,
       website = $6,
       hours = $7,
       phone = $8,
       lng = $9,
       lat = $10,
       attributes = $11::jsonb,
       field_provenance = $12::jsonb,
       popularity = $13,
       status = $14,
       primary_category_id = $15,
       starts_at = $16,
       ends_at = $17,
       date_precision = $18,
       updated_at = now()
     WHERE id = $1`,
    [
      canonicalId,
      finalName,
      description.value,
      photo.value,
      address.value,
      website.value,
      hours.value,
      phone.value,
      finalCoords.lng,
      finalCoords.lat,
      JSON.stringify(attributes),
      JSON.stringify(fieldProvenance),
      popularity,
      // Coarse locality results are usable discovery markers; retain their precision.
      primaryCategoryId && points.length > 0 ? "published" : "hidden",
      primaryCategoryId,
      dates?.starts_at ?? null,
      dates?.ends_at ?? null,
      dates?.date_precision ?? null,
    ],
  );

  const buildFields = {
    name: finalName,
    description: description.value,
    photo_url: photo.value,
    address: address.value,
    website: website.value,
    hours: hours.value,
    phone: phone.value,
    lng: finalCoords.lng,
    lat: finalCoords.lat,
    attributes,
    popularity,
    primary_category_id: primaryCategoryId,
    starts_at: dates?.starts_at ?? null,
    ends_at: dates?.ends_at ?? null,
    date_precision: dates?.date_precision ?? null,
  };
  const buildHash = stableHash({
    builder: PIPELINE_VERSIONS.canonicalBuilder,
    research_ids: rows.map((row) => row.id).sort(),
    inputs: rows
      .map((row) => ({
        research_id: row.id,
        normalization_id: row.active_normalization_id,
        geocode_id: row.active_geocode_id,
        embedding_id: row.active_embedding_id,
        membership_id: row.membership_id,
        location_assessment_id: row.active_location_assessment_id,
      }))
      .sort((a, b) => a.research_id.localeCompare(b.research_id)),
    fields: buildFields,
  });
  const { rows: builds } = await client.query<{ id: string }>(
    `INSERT INTO canonical_poi_builds (
       canonical_poi_id, input_hash, builder_version, status,
       fields, field_provenance, activated_at
     ) VALUES ($1,$2,$5,'accepted',$3::jsonb,$4::jsonb,now())
     ON CONFLICT (canonical_poi_id, input_hash) DO UPDATE SET
       activated_at = now()
     RETURNING id`,
    [
      canonicalId,
      buildHash,
      JSON.stringify(buildFields),
      JSON.stringify(fieldProvenance),
      PIPELINE_VERSIONS.canonicalBuilder,
    ],
  );
  await client.query(
    `DELETE FROM canonical_poi_build_inputs WHERE build_id = $1`,
    [builds[0]!.id],
  );
  // One statement per table: a rebuild of a large canonical otherwise makes a round trip
  // per member while it holds the canonical writer lock.
  await client.query(
    `INSERT INTO canonical_poi_build_inputs (
       build_id, research_poi_id, normalization_id, geocode_id, embedding_id, membership_id, location_assessment_id
     ) SELECT $1, r.research_poi_id, r.normalization_id, r.geocode_id, r.embedding_id, r.membership_id, r.location_assessment_id
     FROM json_populate_recordset(NULL::canonical_poi_build_inputs, $2::json) r`,
    [
      builds[0]!.id,
      JSON.stringify(
        rows.map((row) => ({
          research_poi_id: row.id,
          normalization_id: row.active_normalization_id,
          geocode_id: row.active_geocode_id,
          embedding_id: row.active_embedding_id,
          membership_id: row.membership_id,
          location_assessment_id: row.active_location_assessment_id,
        })),
      ),
    ],
  );
  // Every accepted location of every member, mapped (the primary point first).
  await writeCanonicalLocations(client, canonicalId, builds[0]!.id, rows, finalCoords);
  await client.query(
    `UPDATE canonical_pois SET active_build_id = $2 WHERE id = $1`,
    [canonicalId, builds[0]!.id],
  );
  // Derived troubleshooting flags; not part of the build identity.
  await refreshReviewFlags(client, [canonicalId]);
  return { published: !!primaryCategoryId && points.length > 0 };
}
