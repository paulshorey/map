import { primaryRoot } from "@lib/db-map/sql/ingestion-overview";
import {
  readOverviewJournals,
  readQueueLocks,
} from "@lib/db-map/sql/ingestion-overview-evidence";
import type { getDb } from "@lib/db-map/db/postgres";
import { isInterruptionStopReason } from "@lib/db-map/ingest/interruption";

// Planned checkpoints and completed shadow runs are normal diagnostic outcomes.
function stoppedUnexpectedly(alias: "r" | "e") {
  return `(${alias}.status IN ('failed','partial','interrupted','waiting_budget')
    OR (${alias}.status='paused' AND COALESCE(${alias}.stop_reason,'') !~ '^(stop_after_|shadow_complete$)'))`;
}

export const recoveryJoins = `
  LEFT JOIN research_ingest_inventory scan ON scan.logical_path=f.logical_path
  LEFT JOIN LATERAL (
    SELECT e.id, e.stop_reason, e.status FROM research_ingest_executions e
    WHERE e.run_id=r.id AND ${stoppedUnexpectedly("e")}
      AND e.finished_at IS NOT NULL AND e.id <> last.id AND e.finished_at <= last.started_at
    ORDER BY e.finished_at DESC, e.id DESC LIMIT 1
  ) prior ON r.status IN ('running','succeeded')
  LEFT JOIN LATERAL (
    SELECT n.id, n.verified_at FROM research_ingest_runs n
    WHERE ${stoppedUnexpectedly("r")} AND r.managed AND n.id <> r.id
      AND n.managed AND n.status='succeeded' AND n.mode <> 'shadow'
      AND n.source_file_version_id=r.source_file_version_id AND n.category_slug=r.category_slug
      AND COALESCE(n.counters->'verification'->'pipeline_versions',n.pipeline_versions)=r.pipeline_versions
      AND n.verified_at > greatest(r.created_at,r.heartbeat_at,r.stopped_at,r.completed_at,last.finished_at)
      AND n.counters->>'scope_frozen'='true'
      AND EXISTS (SELECT 1 FROM research_ingest_run_items ni WHERE ni.run_id=n.id)
      AND (r.options->>'consolidate' IS DISTINCT FROM 'true' OR EXISTS (
        SELECT 1 FROM research_ingest_attempts a WHERE a.run_id IN (r.id,n.id)
          AND a.stage='consolidate' AND a.target_key='global' AND a.status='succeeded'
          AND a.finished_at <= n.verified_at))
      AND (r.counters->>'scope_frozen' IS DISTINCT FROM 'true' OR NOT EXISTS (
        SELECT 1 FROM research_ingest_run_items ri WHERE ri.run_id=r.id AND NOT EXISTS (
          SELECT 1 FROM research_ingest_run_items ni WHERE ni.run_id=n.id
            AND ni.source_record_id=ri.source_record_id AND ni.observation_id=ri.observation_id)))
      AND CASE
        WHEN r.options->>'record' IS NOT NULL AND r.counters->>'scope_frozen' IS DISTINCT FROM 'true' THEN EXISTS (
          SELECT 1 FROM research_ingest_run_items ni WHERE ni.run_id=n.id
          AND ni.source_record_id=r.options->>'record')
        WHEN r.options->>'record' IS NOT NULL OR r.options->>'limit' IS NOT NULL
          OR r.options->>'retryFailed'='true' THEN
          r.counters->>'scope_frozen'='true' AND
          EXISTS (SELECT 1 FROM research_ingest_run_items ri WHERE ri.run_id=r.id)
        ELSE n.options->>'record' IS NULL AND n.options->>'limit' IS NULL
          AND COALESCE(n.options->>'retryFailed','false')='false'
          -- A successful file extract, or documented reuse of one, remains evidence
          -- even if a later extraction changes the shared file-version status.
          AND EXISTS (SELECT 1 FROM research_ingest_attempts a WHERE a.run_id=n.id
            AND a.stage='extract' AND a.target_key='file' AND a.status IN ('succeeded','reused')
            AND a.finished_at <= n.verified_at)
      END
    ORDER BY n.verified_at DESC, n.id DESC LIMIT 1
  ) replacement ON true`;

// Use the run monitor's two-minute threshold. Heartbeat age is a prompt to check
// the current worker evidence; it cannot establish that its locks were released.
const staleHeartbeat = `(r.status='running' AND
  COALESCE(last.heartbeat_at,r.heartbeat_at,last.started_at,r.created_at) <= now() - interval '2 minutes')`;

export const unresolvedFilter = `((${stoppedUnexpectedly("r")} AND replacement.id IS NULL)
  OR (r.status='running' AND prior.id IS NOT NULL) OR ${staleHeartbeat})`;
export const recoveredFilter = `(replacement.id IS NOT NULL OR
  (r.managed AND r.status='succeeded' AND r.verified_at IS NOT NULL AND prior.id IS NOT NULL))`;

export const recoveryFields = `, CASE
    WHEN scan.id IS NULL OR scan.scan_error IS NOT NULL THEN 'unknown'
    WHEN scan.missing_at IS NOT NULL THEN 'missing'
    WHEN scan.file_sha256 <> v.file_sha256 THEN 'file_changed'
    WHEN scan.extractor_version <> v.extractor_version THEN 'extractor_changed'
    WHEN scan.file_sha256=v.file_sha256 AND scan.extractor_version=v.extractor_version
      AND scan.category_slug=r.category_slug AND scan.source_slug=s.slug THEN 'matches_scan'
    ELSE 'unknown' END AS source_version_state,
  scan.disposition, ${staleHeartbeat} AS stale_heartbeat,
  last.id AS execution_id, prior.id AS prior_execution_id,
  prior.status AS prior_status, prior.stop_reason AS prior_stop_reason,
  COALESCE(replacement.id, CASE WHEN prior.id IS NOT NULL AND r.status='succeeded' THEN r.id END) AS verified_run_id,
  COALESCE(replacement.verified_at, r.verified_at) AS verified_at`;

export async function readOwners(db: ReturnType<typeof getDb>) {
  const [local, locks] = await Promise.all([
    Promise.resolve()
      .then(() => readOverviewJournals(primaryRoot()))
      .catch(() => null),
    db
      .connect()
      .then(async (client) => {
        try {
          return await readQueueLocks(client);
        } finally {
          client.release();
        }
      })
      .catch(() => null),
  ]);
  return { local, locks };
}

type Evidence = Awaited<ReturnType<typeof readOwners>>;
type Incident = {
  id: string;
  execution_id?: string | null;
  source_version_state?: string;
  disposition?: string;
  status: string;
  stop_reason: string | null;
  verified_run_id?: string | null;
};
export function ownerFor(row: Incident, { local, locks }: Evidence) {
  const job = local?.journals.find(
    (j) =>
      j.run_id === row.id &&
      j.execution_id === row.execution_id &&
      row.execution_id,
  );
  // A run may have older queue entries. Prefer the lock holder, then newest journal.
  const queues = local?.queues ?? [];
  const matches = (q: (typeof queues)[number]) =>
    q.entries.some(
      (e) => e.run_id === row.id || (job && e.jobs.includes(job.id)),
    );
  const q =
    queues.find((q) => q.id === locks?.holder && matches(q)) ??
    queues.find(matches);
  const currentEntry = q && q.current !== null ? q.entries[q.current] : undefined;
  const entry = currentEntry?.run_id === row.id ? currentEntry : q?.entries.find(
    (e) => e.run_id === row.id || (job && e.jobs.includes(job.id)),
  );
  const waiting =
    row.status === "waiting_budget" &&
    row.stop_reason === "provider_daily_quota" &&
    locks?.held &&
    locks.holder === q?.id &&
    q?.status === "waiting" &&
    currentEntry === entry &&
    entry?.run_id === row.id &&
    entry?.status === "waiting_quota";
  const stoppedQueue =
    row.source_version_state === "matches_scan" &&
    row.disposition === "import" &&
    q &&
    q === queues[0] &&
    !local?.errors.length &&
    locks?.held === false &&
    currentEntry === entry &&
    entry?.run_id === row.id &&
    ["stopped", "needs_attention"].includes(q.status) &&
    (["stopped", "needs_attention"].includes(entry.status) ||
      (q.status === "stopped" && entry.status === "pending")) &&
    !queues.some((other) =>
      ["queued", "running", "waiting"].includes(other.status),
    );
  const operatorPaused = row.status === "paused" && isInterruptionStopReason(row.stop_reason);
  const continuationRecorded = Boolean(row.verified_run_id) || operatorPaused ||
    (row.status === "waiting_budget" && row.stop_reason === "provider_daily_quota");
  return {
    // The queue worker refuses a failed pinned run before launching it. Once
    // verification is recorded, the operator checks current inventory coverage.
    queue_resume_id: stoppedQueue && continuationRecorded ? q.id : null,
    queue_needs_review: Boolean(stoppedQueue && !continuationRecorded && row.status !== "running"),
    operator_paused: operatorPaused,
    queue_id: q?.id ?? null,
    queue_status: q?.status ?? null,
    entry_status: entry?.status ?? null,
    job_id: job?.id ?? null,
    job_outcome: job?.result?.outcome ?? null,
    automatic_quota_wait: Boolean(waiting),
    resumes_at: waiting ? (entry?.resets_at ?? null) : null,
  };
}
