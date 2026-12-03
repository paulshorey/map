import type { getDb } from "@lib/db-map/db/postgres";
import { UUID } from "@lib/db-map/sql/ingestion-inventory";

import {
  recoveredFilter,
  recoveryFields,
  recoveryJoins,
  unresolvedFilter,
  readOwners,
  ownerFor,
} from "./recovery.js";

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
  view: "history" | "unresolved" | "recovered";
  status: RunStatus | null;
  before: string | null;
  limit: number;
};

export function historyParams(params: URLSearchParams): HistoryPage | null {
  const view = params.get("view") ?? "history";
  const status = params.get("status") as RunStatus | null;
  const before = params.get("before");
  const limit = Number(params.get("limit") ?? 10);
  if (
    (view !== "history" && view !== "unresolved" && view !== "recovered") ||
    (status !== null && !statuses.includes(status)) ||
    (before !== null && !UUID.test(before)) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 50
  )
    return null;
  return { view, status, before, limit };
}

type HistoryRow = {
  id: string;
  source: string;
  logical_path: string;
  status: RunStatus;
  current_stage: string | null;
  stop_reason: string | null;
  created_at: Date;
  last_execution_started_at: Date | null;
  last_execution_finished_at: Date | null;
  managed: boolean;
  // Additional columns are projected only for the recovery views.
  execution_id?: string | null;
  prior_execution_id?: string | null;
  prior_status?: string | null;
  prior_stop_reason?: string | null;
  verified_run_id?: string | null;
  verified_at?: Date | null;
  source_version_state?: string;
  disposition?: string;
  stale_heartbeat?: boolean;
};

// Use immutable database timestamps at native precision, including across resumes.
export async function listRuns(
  db: ReturnType<typeof getDb>,
  page: HistoryPage,
) {
  const triage = page.view !== "history";
  const filter =
    page.view === "unresolved" ? unresolvedFilter : recoveredFilter;
  const { rows } = await db.query<HistoryRow>(
    `SELECT r.id, s.slug AS source, f.logical_path, r.status, r.current_stage,
            r.stop_reason, r.created_at, r.managed,
            last.started_at AS last_execution_started_at,
            last.finished_at AS last_execution_finished_at
            ${triage ? recoveryFields : ""}
       FROM research_ingest_runs r
       JOIN research_sources s ON s.id = r.source_id
       JOIN research_source_file_versions v ON v.id = r.source_file_version_id
       JOIN research_source_files f ON f.id = v.source_file_id
       LEFT JOIN LATERAL (
         SELECT e.id, e.started_at, e.finished_at, e.heartbeat_at
           FROM research_ingest_executions e WHERE e.run_id = r.id
          ORDER BY e.started_at DESC, e.id DESC LIMIT 1
       ) last ON true
       ${triage ? recoveryJoins : ""}
      WHERE ($1::text IS NULL OR r.status = $1)
        AND ($2::uuid IS NULL OR (r.created_at, r.id) <
          (SELECT created_at, id FROM research_ingest_runs WHERE id = $2))
        ${triage ? "AND " + filter : ""}
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT $3`,
    [page.status, page.before, page.limit + 1],
  );
  if (rows.length === 0 && page.before) {
    const cursor = await db.query(
      "SELECT id FROM research_ingest_runs WHERE id = $1",
      [page.before],
    );
    if (!cursor.rowCount) return null;
  }
  const runs = rows.slice(0, page.limit);
  const owners = triage ? await readOwners(db) : null;
  return {
    ...(owners
      ? {
          local_evidence_incomplete:
            !owners.local || owners.local.errors.length > 0 || !owners.locks,
        }
      : {}),
    runs: owners
      ? runs.map((row) => ({ ...row, owner: ownerFor(row, owners) }))
      : runs,
    next_before: rows.length > page.limit ? runs.at(-1)!.id : null,
  };
}
