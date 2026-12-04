import { currentAttempt, artifactTransaction, errorDetails } from "../execution.js";
import { interruption, isInterruption } from "../interruption.js";
import { isTransientProviderError } from "../provider-recovery.js";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { ingestConfig } from "../config.js";
import { canonicalLane } from "../concurrency.js";
import { isProviderRunaway } from "../provider-guard.js";
import { CANONICAL_WRITER_LOCK } from "../../../lib/ingestion/locks.js";
import { rebuildCanonicalPoi } from "../merge.js";
import {
  completeChat,
  buildChatRequest,
  isUnsupportedResponseFormat,
  LlmError,
  type ChatOptions,
  type ChatMessage,
  type ChatResult,
} from "../providers/llm.js";
import { getSourceDefinition } from "../sources.js";
import {
  EXAMPLES_VERSION,
  NORMALIZATION_JSON_SCHEMA,
  NORMALIZER_VERSION,
  parseNormalizationOutput,
  PROMPT_VERSION,
  SCHEMA_VERSION,
  type LlmNormalizationOutput,
} from "./contracts.js";
import {
  buildDeterministicFacts,
  type DeterministicInput,
} from "./deterministic.js";
import { BGCI_REPAIR_INSTRUCTIONS, bgciRepairPacket, normalizeRepairEvidence, restoreBgciSurveyFacts } from "./bgci-repair.js";
import { fewShotMessages } from "./examples.js";
import { getNormalizationProfile } from "./profiles.js";
import { NORMALIZATION_SYSTEM_PROMPT } from "./prompt.js";
import { activationCoordinates, type CoordinateProjection } from "./activation-coordinates.js";
import { resolveNormalization, type ResolvedNormalization } from "./resolve.js";
import { GENERATED_NAME_KEYS } from "./generated-name.js";
import {
  normalizationInputHash,
  NORMALIZATION_MAX_OUTPUT_TOKENS,
} from "./cache.js";

export interface NormalizeOptions {
  runId?: string;
  recordId?: string;
  recordIds?: string[];
  activeOnly?: boolean;
  generation?: string;
  source?: string;
  limit?: number;
  noLlm: boolean;
  shadow: boolean;
  reprocess: boolean;
  retryFailed: boolean;
  maxRequests?: number;
  maxCostUsd?: number;
}

export interface NormalizeRunStats {
  artifactId?: string;
  selected: number;
  processed: number;
  cacheHits: number;
  llmRequests: number;
  accepted: number;
  degraded: number;
  rejected: number;
  failed: number;
  costUsd: number;
  stoppedByBudget: boolean;
}

interface NormalizeRow extends CoordinateProjection {
  id: string;
  source_slug: string;
  source_record_id: string;
  ingest_category: string;
  active_observation_id: string;
  active_normalization_id: string | null;
  active_input_hash: string | null;
  normalization_state: string;
  active_status: string | null;
  normalization_observation_id: string | null;
  active_match_fingerprint: string | null;
  canonical_poi_id: string | null;
  coordinate_source: string | null;
  name: string | null;
  description: string | null;
  website: string | null;
  source_url: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  city: string | null;
  region: string | null;
  country_code: string | null;
  lat: number | null;
  lng: number | null;
  raw_category: string | null;
  attributes: Record<string, unknown> | null;
  raw: unknown;
  source_is_poi_hint: boolean | null;
  raw_content_hash: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseJsonContent(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    const start = content.indexOf("{");
    const end = content.lastIndexOf("}");
    if (start >= 0 && end > start)
      return JSON.parse(content.slice(start, end + 1));
    throw new Error("LLM normalization response was not valid JSON");
  }
}

function deterministicInput(row: NormalizeRow): DeterministicInput {
  return {
    name: row.name,
    description: row.description,
    website: row.website,
    source_url: row.source_url,
    phone: row.phone,
    email: row.email,
    address: row.address,
    city: row.city,
    region: row.region,
    country_code: row.country_code,
    lat: row.lat,
    lng: row.lng,
    attributes: row.attributes ?? {},
    raw: row.raw,
    sourceIsPoiHint: row.source_is_poi_hint,
  };
}

export function requestPacket(
  row: NormalizeRow,
  profileId: string,
  deterministic: ReturnType<typeof buildDeterministicFacts>,
): Record<string, unknown> {
  const omitted = getSourceDefinition(row.source_slug)?.normalizationOmitFields ?? [];
  const context = (value: unknown): unknown =>
    omitted.length && value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter(([key]) => !omitted.includes(key)))
      : value;
  return {
    record_id: row.id,
    source: {
      slug: row.source_slug,
      profile: profileId,
    },
    source_record_id: row.source_record_id,
    ingest_category: row.ingest_category,
    captured: {
      name: row.name,
      description: row.description,
      website: row.website,
      source_url: row.source_url,
      phone: row.phone,
      email: row.email,
      address: row.address,
      city: row.city,
      region: row.region,
      country_code: row.country_code,
      lat: row.lat,
      lng: row.lng,
      raw_category: row.raw_category,
      attributes: context(row.attributes),
    },
    raw: context(row.raw),
    ...(omitted.length ? { omitted_context_fields: omitted } : {}),
    deterministic,
    allowed_category_slugs: [row.ingest_category],
  };
}

async function fetchRows(
  db: Pool,
  opts: NormalizeOptions,
): Promise<NormalizeRow[]> {
  const values: unknown[] = [];
  let sourceClause = "";
  if (opts.source) {
    values.push(opts.source);
    sourceClause = `AND rs.slug = $${values.length}`;
  }
  if (opts.recordId) {
    values.push(opts.recordId);
    sourceClause += ` AND rp.id = $${values.length}`;
  }
  if (opts.recordIds) {
    values.push(opts.recordIds);
    sourceClause += ` AND rp.id = ANY($${values.length}::uuid[])`;
  }
  if (opts.activeOnly)
    sourceClause +=
      " AND rp.active_normalization_id IS NOT NULL AND rp.normalization_state IN ('active','degraded','rejected')";
  if (opts.retryFailed)
    sourceClause += " AND rp.normalization_state = 'failed'";
  const { rows } = await db.query<NormalizeRow>(
    `SELECT
       rp.id, rs.slug AS source_slug, rp.source_record_id, rp.ingest_category,
       rp.active_observation_id, rp.active_normalization_id,
       rp.normalization_state, active.status AS active_status,
       active.observation_id AS normalization_observation_id,
       active.input_hash AS active_input_hash,
       active.match_fingerprint AS active_match_fingerprint,
       rp.canonical_poi_id, rp.coordinate_source, rp.coordinate_precision,
       rp.lat AS projected_lat, rp.lng AS projected_lng, rp.active_geocode_id,
       geo.normalization_id AS geocode_normalization_id,
       o.captured->>'name' AS name,
       o.captured->>'description' AS description,
       o.captured->>'website' AS website,
       o.captured->>'source_url' AS source_url,
       o.captured->>'phone' AS phone,
       o.captured->>'email' AS email,
       o.captured->>'address' AS address,
       o.captured->>'city' AS city,
       o.captured->>'region' AS region,
       o.captured->>'country_code' AS country_code,
       (o.captured->>'lat')::double precision AS lat,
       (o.captured->>'lng')::double precision AS lng,
       o.captured->>'raw_category' AS raw_category,
       COALESCE(o.captured->'attributes', '{}'::jsonb) AS attributes,
       o.raw, o.source_is_poi_hint, o.raw_content_hash
     FROM research_pois rp
     JOIN research_sources rs ON rs.id = rp.source_id
     JOIN research_poi_observations o ON o.id = rp.active_observation_id
     LEFT JOIN research_poi_normalizations active ON active.id = rp.active_normalization_id
     LEFT JOIN research_poi_geocodes geo ON geo.id = rp.active_geocode_id
     WHERE rp.retired_at IS NULL
       AND rp.ingest_category IS NOT NULL
       ${sourceClause}
     ORDER BY rp.first_seen_at, rp.id`,
    values,
  );
  return rows;
}

async function insertRequest(
  db: Pool,
  row: NormalizeRow,
  inputHash: string,
  profileVersion: string,
  requestJson: unknown,
  repairedFromId?: string,
): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO research_normalization_requests (
       id, research_poi_id, observation_id, input_hash,
       prompt_version, schema_version, profile_version, examples_version,
       provider, requested_model, status, request_json, repaired_from_id, attempt, run_id, ingest_attempt_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'started',$11::jsonb,$12,$13,$14,$15)`,
    [
      id,
      row.id,
      row.active_observation_id,
      inputHash,
      PROMPT_VERSION,
      SCHEMA_VERSION,
      profileVersion,
      EXAMPLES_VERSION,
      ingestConfig.llm.provider,
      ingestConfig.llm.model,
      JSON.stringify(requestJson),
      repairedFromId ?? null,
      repairedFromId ? 2 : 1,
      currentAttempt()?.runId ?? null,
      currentAttempt()?.attemptId ?? null,
    ],
  );
  return id;
}

async function finishRequest(
  db: Pool,
  id: string,
  result: ChatResult | null,
  parsed: unknown,
  error?: unknown,
): Promise<void> {
  result ??= error instanceof LlmError ? (error.result ?? null) : null;
  await db.query(
    `UPDATE research_normalization_requests SET
       returned_model = $2,
       status = $3,
       response_json = $4::jsonb,
       response_text = $5,
       finish_reason = $6,
       prompt_tokens = $7,
       cached_tokens = $8,
       completion_tokens = $9,
       total_tokens = $10,
       estimated_cost_usd = $11,
       latency_ms = $12,
       error = $13,
       provider_call_id = $14,
       completed_at = now()
     WHERE id = $1`,
    [
      id,
      result?.model ?? null,
      error ? "failed" : "succeeded",
      parsed === undefined ? null : JSON.stringify(parsed),
      result?.content ?? null,
      result?.finishReason ?? null,
      result?.usage.promptTokens ?? null,
      result?.usage.cachedTokens ?? null,
      result?.usage.completionTokens ?? null,
      result?.usage.totalTokens ?? null,
      result?.usage.estimatedCost ?? null,
      result?.latencyMs ?? null,
      error instanceof Error ? error.message : error ? String(error) : null,
      result?.providerCallId ??
        (error instanceof LlmError ? error.providerCallId : null) ??
        null,
    ],
  );
}

/**
 * A request refused before it was sent (the execution had stopped admitting provider
 * calls) never happened: remove its audit row instead of recording a failed request, so it
 * neither counts as a failure nor uses the run's request allowance. Returns whether it did.
 * A request aborted in flight was sent and keeps its row.
 */
export async function discardUnsentRequest(
  db: Pool,
  requestId: string,
  error: unknown,
): Promise<boolean> {
  // The runaway guard also refuses a request before it is sent.
  if (interruption(error) !== "stopped" && !isProviderRunaway(error)) return false;
  await db.query(
    `DELETE FROM research_normalization_requests WHERE id = $1 AND status = 'started'`,
    [requestId],
  )
    // A cleanup that fails must not replace the interruption with a database error, which
    // would label this record failed. The row then stays `started`, which is not a failure.
    .catch((failure) =>
      currentAttempt()?.execution.journal("unsent_request_not_discarded", {
        request_id: requestId,
        error: errorDetails(failure),
      }),
    );
  return true;
}

/**
 * When normalizing a record was interrupted rather than failed, hand its job back
 * unattempted and leave `normalization_state` exactly as it was. Returns whether the error
 * was an interruption; the caller rethrows it so the task waits for the resume.
 */
export async function releaseInterruptedNormalization(
  db: Pool,
  jobId: string,
  error: unknown,
  abort: AbortSignal | undefined = currentAttempt()?.execution.abortController
    .signal,
): Promise<boolean> {
  // A guard stop refused this record's request: the record did not fail either, though the
  // process stops for it (the caller rethrows, and nothing treats it as an interruption).
  if (!isInterruption(error, abort) && !isProviderRunaway(error)) return false;
  await db
    .query(
      `UPDATE research_pipeline_jobs SET status='pending', attempts=GREATEST(attempts-1,0),
         claim_token=NULL, lease_owner=NULL, lease_expires_at=NULL,
         error_class=NULL, error=NULL, completed_at=NULL, next_retry_at=NULL
       WHERE id=$1 AND status='leased'`,
      [jobId],
    )
    // After an abort the database may be unreachable; the lease then simply expires.
    .catch(() => undefined);
  return true;
}

export async function callNormalizer(
  db: Pool,
  row: NormalizeRow,
  inputHash: string,
  profileId: string,
  profileVersion: string,
  packet: Record<string, unknown>,
): Promise<{
  output: LlmNormalizationOutput;
  result: ChatResult;
  requestId: string;
  compactBgciRepair: boolean;
}> {
  const messages: ChatMessage[] = [
    { role: "system", content: NORMALIZATION_SYSTEM_PROMPT },
    ...fewShotMessages(profileId),
    { role: "user", content: JSON.stringify(packet) },
  ];
  const requestOptions = {
    messages,
    maxTokens: NORMALIZATION_MAX_OUTPUT_TOKENS,
    responseFormat: {
      type: "json_schema" as const,
      json_schema: {
        name: "poi_normalization",
        strict: true,
        schema: NORMALIZATION_JSON_SCHEMA,
      },
    },
  };
  let effectiveResponseFormat: ChatOptions["responseFormat"] =
    requestOptions.responseFormat;
  let requestId = await insertRequest(
    db,
    row,
    inputHash,
    profileVersion,
    buildChatRequest(requestOptions),
  );
  let result: ChatResult | null = null;
  let parsed: unknown;
  let validating = false;
  try {
    try {
      result = await completeChat({
        retries: currentAttempt() ? 0 : undefined,
        ...requestOptions,
      });
    } catch (error) {
      if (!isUnsupportedResponseFormat(error)) throw error;
      // The compatibility fallback is another HTTP request and must retain its own budget/audit row.
      await finishRequest(db, requestId, null, undefined, error);
      effectiveResponseFormat = { type: "json_object" };
      const fallbackOptions = {
        ...requestOptions,
        responseFormat: effectiveResponseFormat,
      };
      requestId = await insertRequest(
        db,
        row,
        inputHash,
        profileVersion,
        buildChatRequest(fallbackOptions),
      );
      result = await completeChat({
        retries: currentAttempt() ? 0 : undefined,
        ...fallbackOptions,
      });
    }
    validating = true;
    parsed = parseJsonContent(result.content);
    const output = parseNormalizationOutput(parsed, row.id);
    validating = false;
    await finishRequest(db, requestId, result, parsed);
    return { output, result, requestId, compactBgciRepair: false };
  } catch (error) {
    if (await discardUnsentRequest(db, requestId, error)) throw error;
    await finishRequest(db, requestId, result, parsed, error);
    const incompleteOutput = error instanceof LlmError && !error.status && !error.retryable &&
      /Completion truncated|Empty final/.test(error.message) && error.result;
    result ??= incompleteOutput ? error.result ?? null : null;
    if (!result || (!validating && !incompleteOutput)) throw error;

    const compactPacket = incompleteOutput && result.finishReason === "length" && row.source_slug === "bgci"
      ? bgciRepairPacket(packet)
      : null;
    // Restart from the projected source. The partial answer can cite omitted survey fields.
    const repairMessages: ChatMessage[] = compactPacket ? [
      { role: "system", content: NORMALIZATION_SYSTEM_PROMPT + "\n\n" + BGCI_REPAIR_INSTRUCTIONS },
      ...messages.slice(1, -1),
      { role: "user", content: JSON.stringify(compactPacket) },
    ] : [
      ...messages,
      ...(result.content ? [{ role: "assistant" as const, content: result.content }] : []),
      {
        role: "user",
        content:
          `The response failed validation: ${(error as Error).message}. ` +
          `Return one corrected JSON object matching the schema. record.record_id must be exactly ${row.id}, not source_record_id. Do not explain.`,
      },
    ];
    const repairOptions = {
      ...requestOptions,
      responseFormat: effectiveResponseFormat,
      // The repair restates the whole answer. MusicBrainz events that cite many attributes
      // can exceed twice the first allowance; the repair limit is not part of cache identity.
      maxTokens: incompleteOutput
        ? NORMALIZATION_MAX_OUTPUT_TOKENS * 4
        : requestOptions.maxTokens,
    };
    const repairId = await insertRequest(
      db,
      row,
      inputHash,
      profileVersion,
      buildChatRequest({ ...repairOptions, messages: repairMessages }),
      requestId,
    );
    let repairResult: ChatResult | null = null;
    let repairParsed: unknown;
    let repairValidating = false;
    try {
      repairResult = await completeChat({
        retries: currentAttempt() ? 0 : undefined,
        messages: repairMessages,
        maxTokens: repairOptions.maxTokens,
        responseFormat: repairOptions.responseFormat,
      });
      repairValidating = true;
      repairParsed = parseJsonContent(repairResult.content);
      const repaired = parseNormalizationOutput(repairParsed, row.id);
      const output = compactPacket
        ? { record: { ...repaired.record, evidence: normalizeRepairEvidence(compactPacket, repaired.record.evidence) } }
        : repaired;
      repairValidating = false;
      await finishRequest(db, repairId, repairResult, repairParsed);
      await db.query(
        `UPDATE research_normalization_requests SET status='repaired' WHERE id=$1`,
        [repairId],
      );
      return { output, result: repairResult, requestId: repairId, compactBgciRepair: Boolean(compactPacket) };
    } catch (repairError) {
      if (await discardUnsentRequest(db, repairId, repairError))
        throw repairError;
      await finishRequest(
        db,
        repairId,
        repairResult,
        repairParsed,
        repairError,
      );
      // Provider and audit failures keep their original class. A second bad
      // JSON object is record validation, same as match adjudication.
      if (repairValidating) {
        const reason =
          repairError instanceof Error
            ? repairError.message
            : String(repairError);
        throw new LlmError(
          `LLM normalization output validation failed after one repair: ${reason}`,
          false,
          undefined,
          undefined,
          repairResult ?? undefined,
        );
      }
      throw repairError;
    }
  }
}

async function loadCached(
  db: Pool,
  rowId: string,
  inputHash: string,
): Promise<{ id: string; resolved: ResolvedNormalization } | null> {
  const { rows } = await db.query<{
    id: string;
    status: ResolvedNormalization["status"];
    is_poi: boolean;
    invalid_reason: string | null;
    entity_kind: string | null;
    display_name: string | null;
    match_name: string | null;
    edition_year: number | null;
    aliases: string[];
    description: string | null;
    website: string | null;
    website_domain: string | null;
    phone: string | null;
    email: string | null;
    address: string | null;
    venue: string | null;
    city: string | null;
    region: string | null;
    country_code: string | null;
    category_slugs: string[];
    starts_at: Date | null;
    ends_at: Date | null;
    date_precision: "day" | "month" | "year" | null;
    attributes: Record<string, string | number | boolean>;
    field_evidence: Record<string, string[]>;
    warnings: string[];
    match_fingerprint: string;
  }>(
    `SELECT * FROM research_poi_normalizations
     WHERE research_poi_id = $1 AND input_hash = $2
       AND status IN ('accepted','degraded','rejected')
     LIMIT 1`,
    [rowId, inputHash],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    resolved: {
      status: row.status,
      isPoi: row.is_poi,
      invalidReason: row.invalid_reason,
      entityKind: row.entity_kind,
      displayName: row.display_name,
      matchName: row.match_name,
      editionYear: row.edition_year,
      aliases: row.aliases ?? [],
      description: row.description,
      website: row.website,
      websiteDomain: row.website_domain,
      phone: row.phone,
      email: row.email,
      address: row.address,
      venue: row.venue,
      city: row.city,
      region: row.region,
      countryCode: row.country_code,
      categorySlugs: row.category_slugs ?? [],
      startsAt: row.starts_at?.toISOString().slice(0, 10) ?? null,
      endsAt: row.ends_at?.toISOString().slice(0, 10) ?? null,
      datePrecision: row.date_precision,
      attributes: row.attributes ?? {},
      fieldEvidence: row.field_evidence ?? {},
      warnings: row.warnings ?? [],
      matchFingerprint: row.match_fingerprint,
    },
  };
}

async function startJob(
  db: Pool,
  row: NormalizeRow,
  inputHash: string,
  runId?: string,
): Promise<string> {
  const claimToken = randomUUID();
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO research_pipeline_jobs (
       run_id, target_kind, target_id, stage, desired_input_hash,
       stage_version, status, claim_token, lease_owner, lease_expires_at,
       attempts, started_at
     ) VALUES (
       $1,'observation',$2,'normalize',$3,$4,'leased',$5,$6,now()+interval '10 minutes',1,now()
     )
     ON CONFLICT (target_kind, target_id, stage, desired_input_hash) DO UPDATE SET
       run_id = COALESCE(EXCLUDED.run_id, research_pipeline_jobs.run_id),
       status = 'leased',
       claim_token = EXCLUDED.claim_token,
       lease_owner = EXCLUDED.lease_owner,
       lease_expires_at = EXCLUDED.lease_expires_at,
       attempts = research_pipeline_jobs.attempts + 1,
       started_at = now(),
       error_class = NULL,
       error = NULL
     RETURNING id`,
    [
      runId ?? null,
      row.active_observation_id,
      inputHash,
      NORMALIZER_VERSION,
      claimToken,
      `${process.pid}`,
    ],
  );
  return rows[0]!.id;
}

async function finishJob(
  db: Pool,
  jobId: string,
  status: "succeeded" | "retryable" | "failed" | "quarantined",
  outputArtifactId?: string,
  error?: unknown,
): Promise<void> {
  await db.query(
    `UPDATE research_pipeline_jobs SET
       status=$2,
       output_artifact_id=$3,
       error_class=$4,
       error=$5,
       claim_token=NULL,
       lease_owner=NULL,
       lease_expires_at=NULL,
       completed_at=CASE WHEN $2 IN ('succeeded','failed','quarantined') THEN now() ELSE NULL END,
       next_retry_at=CASE WHEN $2='retryable' THEN now()+interval '1 minute' ELSE NULL END
     WHERE id=$1`,
    [
      jobId,
      status,
      outputArtifactId ?? null,
      error instanceof LlmError
        ? error.retryable
          ? "llm_transient"
          : "llm_error"
        : error
          ? "normalization_error"
          : null,
      error instanceof Error
        ? error.message.slice(0, 2000)
        : error
          ? String(error).slice(0, 2000)
          : null,
    ],
  );
}

async function insertNormalization(
  db: Pool,
  row: NormalizeRow,
  inputHash: string,
  requestId: string | null,
  resolved: ResolvedNormalization,
  modelOutput: unknown,
  profileVersion: string,
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO research_poi_normalizations (
       research_poi_id, observation_id, request_id, input_hash, normalizer_version,
       status, is_poi, invalid_reason, entity_kind, display_name, match_name,
       edition_year, aliases, description, website, website_domain, phone, email,
       address, venue, city, region, country_code, category_slugs,
       starts_at, ends_at, date_precision, attributes, field_evidence,
       model_output, warnings, match_fingerprint, profile_version
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
       $19,$20,$21,$22,$23,$24,$25,$26,$27,$28::jsonb,$29::jsonb,$30::jsonb,$31,$32,$33
     )
     ON CONFLICT (research_poi_id, input_hash) DO UPDATE SET
       request_id = EXCLUDED.request_id
     RETURNING id`,
    [
      row.id,
      row.active_observation_id,
      requestId,
      inputHash,
      NORMALIZER_VERSION,
      resolved.status,
      resolved.isPoi,
      resolved.invalidReason,
      resolved.entityKind,
      resolved.displayName,
      resolved.matchName,
      resolved.editionYear,
      resolved.aliases,
      resolved.description,
      resolved.website,
      resolved.websiteDomain,
      resolved.phone,
      resolved.email,
      resolved.address,
      resolved.venue,
      resolved.city,
      resolved.region,
      resolved.countryCode,
      resolved.categorySlugs,
      resolved.startsAt,
      resolved.endsAt,
      resolved.datePrecision,
      JSON.stringify(resolved.attributes),
      JSON.stringify(resolved.fieldEvidence),
      JSON.stringify(modelOutput ?? {}),
      resolved.warnings,
      resolved.matchFingerprint,
      profileVersion,
    ],
  );
  const id = rows[0]!.id;
  if (resolved.startsAt) {
    await db.query(
      `INSERT INTO research_poi_normalization_occurrences (
         normalization_id, starts_at, ends_at, date_precision, edition_year,
         derivation, evidence
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
       ON CONFLICT (normalization_id, starts_at) DO UPDATE SET
         ends_at = EXCLUDED.ends_at,
         date_precision = EXCLUDED.date_precision`,
      [
        id,
        resolved.startsAt,
        resolved.endsAt,
        resolved.datePrecision,
        resolved.editionYear,
        requestId ? "llm_interpretation" : "structured_parse",
        JSON.stringify(resolved.fieldEvidence),
      ],
    );
  }
  return id;
}

async function activateNormalization(
  db: Pool,
  row: NormalizeRow,
  normalizationId: string,
  inputHash: string,
  resolved: ResolvedNormalization,
  deterministic: ReturnType<typeof buildDeterministicFacts>,
  shadow: boolean,
): Promise<void> {
  if (shadow) return;
  await canonicalLane.run(() =>
    artifactTransaction(db, async (client) => {
      if (row.canonical_poi_id)
        await client.query("SELECT pg_advisory_xact_lock($1)", [
          CANONICAL_WRITER_LOCK,
        ]);
      const coordinates = activationCoordinates(row, normalizationId, deterministic);
      const shouldRematch = coordinates.changed ||
        (row.active_match_fingerprint !== null &&
          row.active_match_fingerprint !== resolved.matchFingerprint) ||
        (row.active_normalization_id !== normalizationId &&
          row.coordinate_source === "geocode");
      await client.query(
        `UPDATE research_pois SET
         active_normalization_id = $2::uuid,
         normalization_input_hash = $3,
         normalization_state = $4,
         normalized_at = now(),
         -- research_pois.name holds only a real source name; a generated one lives on the
         -- normalization and in attributes.generated_name (see normalize/generated-name.ts).
         name = CASE WHEN ($26::jsonb->>'name_generated') = 'true' THEN NULL ELSE COALESCE($5, name) END,
         name_normalized = $6,
         description = COALESCE($7, description),
         website = $8,
         website_domain = $9,
         phone = $10,
         email = $11,
         address = COALESCE($12, address),
         city = COALESCE($13, city),
         region = COALESCE($14, region),
         country_code = COALESCE($15, country_code),
         is_poi = $16,
         category_slugs = $17,
         starts_at = $18,
         ends_at = $19,
         date_precision = $20,
         lat = $21,
         lng = $22,
         coordinate_source = $23,
         coordinate_precision = $24,
         content_embedding = CASE WHEN active_normalization_id IS DISTINCT FROM $2::uuid THEN NULL ELSE content_embedding END,
         active_geocode_id = CASE WHEN $27 THEN active_geocode_id ELSE NULL END,
         active_embedding_id = CASE WHEN active_normalization_id IS DISTINCT FROM $2::uuid THEN NULL ELSE active_embedding_id END,
         canonical_poi_id = CASE WHEN $25 THEN NULL ELSE canonical_poi_id END,
         matched_normalization_id = CASE WHEN $25 THEN NULL ELSE $2::uuid END,
         attributes = (COALESCE(attributes, '{}'::jsonb) - $28::text[]) || $26::jsonb
       WHERE id = $1`,
        [
          row.id,
          normalizationId,
          inputHash,
          resolved.status === "rejected"
            ? "rejected"
            : resolved.status === "degraded"
              ? "degraded"
              : "active",
          resolved.displayName,
          resolved.matchName,
          resolved.description,
          resolved.website,
          resolved.websiteDomain,
          resolved.phone,
          resolved.email,
          resolved.address,
          resolved.city,
          resolved.region,
          resolved.countryCode,
          resolved.isPoi,
          resolved.categorySlugs,
          resolved.startsAt,
          resolved.endsAt,
          resolved.datePrecision,
          coordinates.lat,
          coordinates.lng,
          coordinates.source,
          coordinates.precision,
          shouldRematch,
          JSON.stringify({
            ...resolved.attributes,
            ...(resolved.venue ? { venue: resolved.venue } : {}),
            normalization: {
              id: normalizationId,
              input_hash: inputHash,
              warnings: resolved.warnings,
            },
          }),
          coordinates.keepGeocode,
          // Generated-name facts belong to the active normalization only.
          [...GENERATED_NAME_KEYS],
        ],
      );
      await client.query(
        `UPDATE research_poi_normalizations SET activated_at = now() WHERE id = $1`,
        [normalizationId],
      );
      if (row.canonical_poi_id && shouldRematch) {
        await client.query(
          `UPDATE research_canonical_memberships SET active=false, retired_at=now(),
        retirement_reason='normalization_changed' WHERE research_poi_id=$1 AND active`,
          [row.id],
        );
      } else if (row.canonical_poi_id) {
        await client.query(
          `WITH retired AS (
        UPDATE research_canonical_memberships SET active=false, retired_at=now(), retirement_reason='normalization_refreshed'
        WHERE research_poi_id=$1 AND active AND normalization_id IS DISTINCT FROM $2::uuid
        RETURNING research_poi_id,canonical_poi_id,match_decision_id,matcher_version
      ) INSERT INTO research_canonical_memberships(research_poi_id,normalization_id,canonical_poi_id,match_decision_id,matcher_version,run_id)
        SELECT research_poi_id,$2,canonical_poi_id,match_decision_id,matcher_version,$3 FROM retired`,
          [row.id, normalizationId, currentAttempt()?.runId ?? null],
        );
      }
      // Hold the previous serving snapshot until the refreshed location is assessed.
      if (row.canonical_poi_id && !resolved.isPoi) {
        await rebuildCanonicalPoi(client as PoolClient, row.canonical_poi_id, {
          noLlm: true,
        });
      }

      return {
        value: undefined,
        output: {
          status: "succeeded",
          normalization_id: normalizationId,
          active: true,
        },
      };
    }),
  );
}

function prepareNormalization(
  row: NormalizeRow,
  opts: Pick<NormalizeOptions, "noLlm">,
  reprocessGeneration: string | null,
) {
  const source = getSourceDefinition(row.source_slug);
  const fallbackProfile = [
    "music_festival",
    "carnival",
    "art_fair",
    "art_parade",
  ].includes(row.ingest_category)
    ? "event"
    : row.ingest_category === "campground"
      ? "campground"
      : row.ingest_category === "botanical_garden" ||
          row.ingest_category === "arboretum"
        ? "garden"
        : "place";
  const profile = getNormalizationProfile(
    source?.normalizationProfile ?? fallbackProfile,
  );
  const captured = {
    ...deterministicInput(row),
    osmCampgroundSource: row.source_slug === "osm_camp" && row.ingest_category === "campground",
  };
  const deterministic = buildDeterministicFacts(captured);
  const packet = requestPacket(row, profile.id, deterministic);
  const inputHash = normalizationInputHash(
    {
      rawContentHash: row.raw_content_hash,
      packet,
      normalizerVersion: NORMALIZER_VERSION,
      promptVersion: PROMPT_VERSION,
      schemaVersion: SCHEMA_VERSION,
      profileVersion: profile.version,
      examplesVersion: EXAMPLES_VERSION,
      model: ingestConfig.llm.model,
      llmMode: opts.noLlm ? "deterministic_only" : "provider",
      reprocessGeneration,
    },
    opts.noLlm,
  );
  return { profile, captured, deterministic, packet, inputHash };
}

/** Read-only exact-cache probe. Never reactivate an already-current artifact. */
export async function findReusableNormalizations(
  db: Pool,
  opts: NormalizeOptions,
  recordIds: string[],
) {
  if (!recordIds.length || opts.shadow) return [];
  const rows = await fetchRows(db, {
    ...opts,
    recordId: undefined,
    recordIds,
    activeOnly: true,
  });
  const generation = opts.reprocess ? opts.generation : null;
  if (opts.reprocess && !generation) return [];
  return rows.flatMap((row) => {
    if (
      !row.active_normalization_id ||
      !["active", "degraded", "rejected"].includes(row.normalization_state) ||
      row.normalization_observation_id !== row.active_observation_id ||
      !["accepted", "degraded", "rejected"].includes(row.active_status ?? "")
    )
      return [];
    const { inputHash, deterministic } = prepareNormalization(row, opts, generation ?? null);
    if (inputHash !== row.active_input_hash) return [];
    // Reuse the immutable normalization, but repair its projection before downstream reuse.
    if (activationCoordinates(row, row.active_normalization_id, deterministic).needsActivation) return [];
    return [
      {
        research_poi_id: row.id,
        source_record_id: row.source_record_id,
        observation_id: row.active_observation_id,
        normalization_id: row.active_normalization_id,
        input_hash: inputHash,
        normalization_status: row.active_status,
      },
    ];
  });
}

export async function runHybridNormalize(
  db: Pool,
  opts: NormalizeOptions,
): Promise<NormalizeRunStats> {
  const rows = await fetchRows(db, opts);
  const reprocessGeneration = opts.reprocess
    ? (opts.generation ?? randomUUID())
    : null;
  const stats: NormalizeRunStats = {
    selected: rows.length,
    processed: 0,
    cacheHits: 0,
    llmRequests: 0,
    accepted: 0,
    degraded: 0,
    rejected: 0,
    failed: 0,
    costUsd: 0,
    stoppedByBudget: false,
  };

  for (const row of rows) {
    if (opts.limit !== undefined && stats.processed >= opts.limit) break;
    const { profile, captured, deterministic, packet, inputHash } =
      prepareNormalization(row, opts, reprocessGeneration);
    const jobId = await startJob(db, row, inputHash, opts.runId);

    try {
      {
        const cached = await loadCached(db, row.id, inputHash);
        if (cached) {
          await activateNormalization(
            db,
            row,
            cached.id,
            inputHash,
            cached.resolved,
            deterministic,
            opts.shadow || (opts.noLlm && row.active_normalization_id !== null),
          );
          stats.artifactId = cached.id;
          stats.cacheHits++;
          stats.processed++;
          stats[cached.resolved.status]++;
          await finishJob(db, jobId, "succeeded", cached.id);
          console.log(
            `normalize ok cached ${row.source_record_id}${row.name ? ` "${row.name.replace(/"/g, "'")}"` : ""} (${cached.resolved.status})`,
          );
          continue;
        }
      }

      if (
        opts.maxRequests !== undefined &&
        stats.llmRequests >= opts.maxRequests &&
        deterministic.hardIsPoi !== false &&
        !opts.noLlm
      ) {
        await finishJob(
          db,
          jobId,
          "retryable",
          undefined,
          new Error("LLM request budget reached"),
        );
        stats.stoppedByBudget = true;
        break;
      }
      if (
        opts.maxCostUsd !== undefined &&
        stats.costUsd >= opts.maxCostUsd &&
        deterministic.hardIsPoi !== false &&
        !opts.noLlm
      ) {
        await finishJob(
          db,
          jobId,
          "retryable",
          undefined,
          new Error("LLM cost budget reached"),
        );
        stats.stoppedByBudget = true;
        break;
      }

      let output: LlmNormalizationOutput | null = null;
      let requestId: string | null = null;
      let compactBgciRepair = false;
      if (!opts.noLlm && deterministic.hardIsPoi !== false) {
        const completion = await callNormalizer(
          db,
          row,
          inputHash,
          profile.id,
          profile.version,
          packet,
        );
        output = completion.output;
        requestId = completion.requestId;
        compactBgciRepair = completion.compactBgciRepair;
        stats.llmRequests++;
        stats.costUsd += completion.result.usage.estimatedCost ?? 0;
      }
      const resolved = resolveNormalization({
        output,
        deterministic,
        captured,
        ingestCategory: row.ingest_category,
        profile,
      });
      if (compactBgciRepair) restoreBgciSurveyFacts(captured.raw, captured.attributes, resolved);
      const normalizationId = await insertNormalization(
        db,
        row,
        inputHash,
        requestId,
        resolved,
        output,
        profile.version,
      );
      stats.artifactId = normalizationId;
      await activateNormalization(
        db,
        row,
        normalizationId,
        inputHash,
        resolved,
        deterministic,
        opts.shadow || (opts.noLlm && row.active_normalization_id !== null),
      );
      await finishJob(
        db,
        jobId,
        resolved.status === "rejected" ? "succeeded" : "succeeded",
        normalizationId,
      );
      stats.processed++;
      stats[resolved.status]++;
      console.log(
        `normalize ok ${row.source_record_id}${row.name ? ` "${row.name.replace(/"/g, "'")}"` : ""} (${resolved.status})`,
      );
    } catch (error) {
      // Interrupted, not failed: the record keeps its state and waits for the resume.
      if (await releaseInterruptedNormalization(db, jobId, error)) throw error;
      stats.failed++;
      stats.processed++;
      // A managed run retries a transient provider error for this same record. Until that
      // recovery gives up the record has not failed, and a run that stops during the
      // cooldown must not leave it labelled failed.
      const recovering =
        Boolean(currentAttempt()) && isTransientProviderError(error);
      if (
        !recovering &&
        !opts.shadow &&
        !(opts.noLlm && row.active_normalization_id)
      )
        await db.query(
          `UPDATE research_pois SET normalization_state = CASE WHEN active_normalization_id IS NULL THEN 'failed' ELSE 'active_stale' END WHERE id = $1`,
          [row.id],
        );
      await finishJob(
        db,
        jobId,
        error instanceof LlmError && error.retryable ? "retryable" : "failed",
        undefined,
        error,
      );
      if (opts.recordId && currentAttempt()) throw error;
      console.log(
        `normalize failed ${row.source_record_id}${row.name ? ` "${row.name.replace(/"/g, "'")}"` : ""} (${(error as Error).message.slice(0, 500)})`,
      );
    }
  }
  return stats;
}
