import { assertNoOutdatedSources } from "./staleness.js";
import { pathToFileURL } from "node:url";
/**
 * Embed research_pois rows missing content_embedding (M7).
 *
 * Resumable loop over rows where content_embedding IS NULL (also reset when
 * content_hash changes on re-extract). Only normalized POI rows are selected.
 *
 * Usage:
 *   pnpm --filter @lib/db-map ingest:embed [--source <slug>] [--limit N]
 *       [--batch-size N] [--throttle-ms N] [--dry-run]
 */
import type { Pool } from "pg";
import { getDb } from "../../lib/db/postgres.js";
import { ingestConfig } from "./config.js";
import { embedTexts, EmbedError } from "./providers/jina.js";
import { artifactTransaction } from "./execution.js";
import { canonicalLane } from "./concurrency.js";
import { CANONICAL_WRITER_LOCK } from "../../lib/ingestion/locks.js";
import { rebuildCanonicalPoi } from "./merge.js";
import { stableHash } from "./hash.js";
import { PIPELINE_VERSIONS } from "./pipeline-versions.js";

const DEFAULT_THROTTLE_MS = 200;

export interface CliOptions {
  recordId?: string;
  runId?: string;
  source?: string;
  limit?: number;
  batchSize: number;
  throttleMs: number;
  dryRun: boolean;
}

interface EmbedStats {
  selected: number;
  embedded: number;
  apiCalls: number;
  skippedEmpty: number;
}

interface EmbedRow {
  id: string;
  name: string | null;
  name_normalized: string | null;
  city: string | null;
  region: string | null;
  category_slugs: string[] | null;
}

/** Exported for tests. */
export function parseArgs(argv: string[]): CliOptions {
  let source: string | undefined;
  let limit: number | undefined;
  let batchSize = ingestConfig.embed.batchSize;
  let throttleMs = DEFAULT_THROTTLE_MS;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const next = argv[++i];
      if (!next || next.startsWith("--")) throw new Error(`Missing value for ${a}`);
      return next;
    };
    if (a === "--dry-run") dryRun = true;
    else if (a === "--source") source = value();
    else if (a === "--limit") limit = Number(value());
    else if (a === "--batch-size") batchSize = Number(value());
    else if (a === "--throttle-ms") throttleMs = Number(value());
    // A mistyped flag must not fall back to the defaults and embed every pending record.
    else throw new Error(`Unknown argument: ${a}`);
  }

  for (const [name, val] of [
    ["--limit", limit],
    ["--batch-size", batchSize],
    ["--throttle-ms", throttleMs],
  ] as const) {
    if (val !== undefined && (!Number.isFinite(val) || val < 1)) {
      throw new Error(`Invalid ${name}: ${val}`);
    }
  }

  return { source, limit, batchSize, throttleMs, dryRun };
}

async function resolveSourceId(db: Pool, slug: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM research_sources WHERE slug = $1`,
    [slug],
  );
  if (rows.length === 0) throw new Error(`Unknown source slug: ${slug}`);
  return rows[0]!.id;
}

/** Compose embed text: name + locality + primary category slug. */
export function buildEmbedText(row: EmbedRow): string | null {
  const primaryCategory = row.category_slugs?.[0] ?? null;
  const parts = [row.name_normalized, row.city, row.region, primaryCategory]
    .map((p) => (p ? p.trim() : ""))
    .filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  return parts.join(" ");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function writeEmbedding(
  db: Pool,
  id: string,
  text: string,
  vector: number[],
): Promise<void> {
  const inputHash = stableHash({
    text,
    model: ingestConfig.embeddings.model,
    dim: ingestConfig.embeddings.dim,
    // A version change creates a new artifact; older artifacts are never relabelled.
    version: PIPELINE_VERSIONS.embedding,
  });
  const linked = (
    await db.query("SELECT canonical_poi_id FROM research_pois WHERE id=$1", [
      id,
    ])
  ).rows[0]?.canonical_poi_id;
  const activate = () =>
    artifactTransaction(db, async (client) => {
      if (linked)
        await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [
          CANONICAL_WRITER_LOCK,
        ]);
      const { rows } = await client.query(
        `WITH artifact AS (
       INSERT INTO research_poi_embeddings (
       normalization_id, input_hash, model, model_version, embedding, activated_at
       )
       SELECT active_normalization_id, $2, $3, $5, $4, now()
       FROM research_pois
       WHERE id = $1 AND active_normalization_id IS NOT NULL
       ON CONFLICT (normalization_id, input_hash) DO UPDATE SET
         embedding = EXCLUDED.embedding, activated_at = now()
       RETURNING id
     )
     UPDATE research_pois SET content_embedding = $4,
       active_embedding_id = (SELECT id FROM artifact)
     WHERE id = $1 RETURNING active_embedding_id,canonical_poi_id`,
        [id, inputHash, ingestConfig.embeddings.model, vector, PIPELINE_VERSIONS.embedding],
      );
      if (rows[0]?.canonical_poi_id) {
        if (!linked)
          throw Object.assign(
            new Error("Canonical link changed during artifact activation"),
            { code: "lineage_invalid" },
          );
        await rebuildCanonicalPoi(client, rows[0].canonical_poi_id, {
          noLlm: true,
        });
      }
      return {
        value: undefined,
        output: {
          status: "succeeded",
          embedding_id: rows[0].active_embedding_id,
        },
      };
    });
  await (linked ? canonicalLane.run(activate) : activate());
}

async function fetchRows(db: Pool, opts: CliOptions): Promise<EmbedRow[]> {
  const params: unknown[] = [];
  let where = `(content_embedding IS NULL OR active_embedding_id IS NULL) AND is_poi AND name_normalized IS NOT NULL`;
  if (opts.source) {
    params.push(await resolveSourceId(db, opts.source));
    where += ` AND source_id = $${params.length}`;
  }
  if (opts.recordId) {
    params.push(opts.recordId);
    where += ` AND id = $${params.length}`;
  }
  where += " AND retired_at IS NULL";
  let limitClause = "";
  if (opts.limit !== undefined) {
    params.push(opts.limit);
    limitClause = ` LIMIT $${params.length}`;
  }

  const { rows } = await db.query<EmbedRow>(
    `SELECT id, name, name_normalized, city, region, category_slugs
     FROM research_pois
     WHERE ${where}
     ORDER BY first_seen_at${limitClause}`,
    params,
  );
  return rows;
}

export async function runEmbed(
  db: Pool,
  opts: CliOptions,
): Promise<EmbedStats> {
  const stats: EmbedStats = {
    selected: 0,
    embedded: 0,
    apiCalls: 0,
    skippedEmpty: 0,
  };

  const rows = await fetchRows(db, opts);
  stats.selected = rows.length;

  for (let i = 0; i < rows.length; i += opts.batchSize) {
    const batch = rows.slice(i, i + opts.batchSize);
    const work: { row: EmbedRow; text: string }[] = [];

    for (const row of batch) {
      const text = buildEmbedText(row);
      if (!text) {
        stats.skippedEmpty++;
        console.warn(
          `Skipped - ${row.name ?? `(id ${row.id})`} - nothing to embed`,
        );
        continue;
      }
      work.push({ row, text });
    }

    if (work.length === 0) continue;

    if (opts.dryRun) {
      stats.apiCalls++;
      stats.embedded += work.length;
      continue;
    }

    if (stats.apiCalls > 0) await sleep(opts.throttleMs);

    let vectors: number[][];
    try {
      vectors = await embedTexts(work.map((w) => w.text));
    } catch (err) {
      if (err instanceof EmbedError) {
        throw err;
      }
      throw err;
    }
    stats.apiCalls++;

    for (let j = 0; j < work.length; j++) {
      await writeEmbedding(db, work[j]!.row.id, work[j]!.text, vectors[j]!);
      stats.embedded++;
      console.log(`✓ ${work[j]!.row.name ?? work[j]!.row.name_normalized}`);
    }
  }

  return stats;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const db = getDb();
  // Activating an embedding rebuilds a linked record's canonical with the current builder,
  // so a writable run must not start while any matching layer is outdated.
  if (!opts.dryRun) await assertNoOutdatedSources(db, opts.source ?? null);
  const stats = await runEmbed(db, opts);
  await db.end();

  const mode = opts.dryRun ? " (dry-run)" : "";
  console.log(
    `Embed${mode}${opts.source ? ` ${opts.source}` : ""}: selected=${stats.selected} ` +
      `embedded=${stats.embedded} api_calls=${stats.apiCalls} skipped_empty=${stats.skippedEmpty}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((err) => {
    console.error("Embed failed:", err);
    process.exit(1);
  });
