import type { getDb } from "@lib/db-map/db/postgres";
import { UUID } from "@lib/db-map/sql/ingestion-inventory";

const statuses = [
  "planned",
  "running",
  "paused",
  "waiting_budget",
  "partial",
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
] as const;
type RunStatus = (typeof statuses)[number];
type HistoryPage = {
  status: RunStatus | null;
  before: string | null;
  limit: number;
};

export function historyParams(params: URLSearchParams): HistoryPage | null {
  const status = params.get("status") as RunStatus | null;
  const before = params.get("before");
  const limit = Number(params.get("limit") ?? 10);
  if (
    (status !== null && !statuses.includes(status)) ||
    (before !== null && !UUID.test(before)) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 50
  )
    return null;
  return { status, before, limit };
}

type HistoryRow = {
  id: string;
  source: string;
  logical_path: string;
  status: RunStatus;
  current_stage: string | null;
  stop_reason: string | null;
  created_at: Date;
  managed: boolean;
};

// Use immutable database timestamps at native precision, including across resumes.
export async function listRuns(
  db: ReturnType<typeof getDb>,
  page: HistoryPage,
) {
  const { rows } = await db.query<HistoryRow>(
    `SELECT r.id, s.slug AS source, f.logical_path, r.status, r.current_stage,
            r.stop_reason, r.created_at, r.managed
       FROM research_ingest_runs r
       JOIN research_sources s ON s.id = r.source_id
       JOIN research_source_file_versions v ON v.id = r.source_file_version_id
       JOIN research_source_files f ON f.id = v.source_file_id
      WHERE ($1::text IS NULL OR r.status = $1)
        AND ($2::uuid IS NULL OR (r.created_at, r.id) <
          (SELECT created_at, id FROM research_ingest_runs WHERE id = $2))
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT $3`,
    [page.status, page.before, page.limit + 1],
  );
  const runs = rows.slice(0, page.limit);
  return {
    runs,
    next_before: rows.length > page.limit ? runs.at(-1)!.id : null,
  };
}
