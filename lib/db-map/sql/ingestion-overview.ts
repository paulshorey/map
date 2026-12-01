import {
  assertOverview,
  type OperationsOverview,
} from "../contracts/ingestion-operations.js";
import { expectedCaptures } from "../lib/ingestion/expected-captures.js";
import { PIPELINE_VERSIONS } from "../scripts/ingest/pipeline-versions.js";
import { INTERRUPTED_CODE } from "../scripts/ingest/interruption.js";
import type { Pool } from "pg";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getInventory } from "./ingestion-inventory.js";
import { inspectControl } from "../scripts/ingest/control.js";
import { buildImportQueue } from "../lib/ingestion/queue.js";
import {
  assessJournals,
  assessQueue,
  assessWorkers,
  currentCapturePresence,
  readCoverageChanges,
  readExecutionReceipts,
  readOverviewJournals,
  readQueueLocks,
} from "./ingestion-overview-evidence.js";
export interface OverviewOptions {
  run?: string;
  file?: string;
  detail?: boolean;
  limit?: number;
  offset?: number;
  includeInventory?: boolean;
}
type OverviewFile = Awaited<ReturnType<typeof getInventory>>["files"][number];
type SummaryFile = Pick<
  OverviewFile,
  "missing_at" | "disposition" | "coverage" | "execution" | "degraded"
>;

export function summarizeInventory(files: SummaryFile[]) {
  const present = files.filter((file) => !file.missing_at);
  const classified = present.filter((file) => file.disposition === "import");
  return {
    discovered: files.length,
    present: present.length,
    missing: files.length - present.length,
    intended: classified.length,
    complete: classified.filter((f) => f.coverage === "complete").length,
    active: classified.filter((f) => f.execution === "running").length,
    ready_to_verify: classified.filter((f) => f.coverage === "ready_to_verify")
      .length,
    coverage_counts: Object.fromEntries(
      ["unstarted", "partial", "ready_to_verify", "complete", "unknown"].map(
        (coverage) => [
          coverage,
          classified.filter((file) => file.coverage === coverage).length,
        ],
      ),
    ),
    partial: classified.filter(
      (f) => f.coverage === "partial" && f.execution !== "running",
    ).length,
    unstarted: classified.filter((f) => f.coverage === "unstarted").length,
    review: present.filter((f) => f.disposition === "needs_review").length,
    excluded: present.filter(
      (f) => !["import", "needs_review"].includes(f.disposition),
    ).length,
    degraded_records: classified.reduce((n, f) => n + f.degraded, 0),
  };
}

export function summarizeCategoryCoverage(
  catalog: Pick<
    Awaited<ReturnType<typeof expectedCaptures>>[number],
    "file" | "category" | "required"
  >[],
  files: Pick<OverviewFile, "id" | "logical_path" | "missing_at" | "coverage">[],
  quality: ReadonlyMap<string, { decision: string }>,
  fileFilter?: string,
) {
  const required = catalog.filter(
    (capture) => capture.required && (!fileFilter || capture.file === fileFilter),
  );
  const present = new Map(
    files.filter((file) => !file.missing_at).map((file) => [file.logical_path, file]),
  );
  const categories = new Set(required.map((capture) => capture.category));
  return [...categories].map((category) => {
    const known = required
      .filter((capture) => capture.category === category)
      .map((capture) => present.get(capture.file));
    return {
      category,
      filtered: Boolean(fileFilter),
      expected_files: known.length,
      missing: known.filter((file) => !file).length,
      structural_complete: known.filter((file) => file?.coverage === "complete")
        .length,
      quality_reviewed: known.filter(
        (file) => file && quality.get(file.id)?.decision === "accepted",
      ).length,
      complete: known.every(
        (file) => file?.coverage === "complete" && quality.get(file.id)?.decision === "accepted",
      ),
    };
  });
}

export function performanceOpportunities(
  metrics: any[],
  concurrency: number,
  remaining: number,
  taskMetrics: any[] = [],
) {
  const suggestions: Array<{
    code: string;
    evidence: unknown;
    recommendation: string;
    experiment: string;
    confidence: string;
  }> = [];
  const norm = metrics.find(
    (x) => x.operation === "normalize" && Number(x.mean_latency_ms) > 0,
  );
  if (norm && concurrency < 4 && remaining > 0)
    suggestions.push({
      code: "serial_provider_wait",
      evidence: {
        mean_provider_ms: norm.mean_latency_ms,
        remaining,
        concurrency,
      },
      confidence: "measured",
      recommendation:
        "Use shared LLM concurrency 4; preserve model/prompt and checkpoints",
      experiment:
        "ingest:supervise smoke --timeout-seconds 60 -- <source-file> --category <category> --limit 3 --llm-concurrency 3 --shadow --reprocess normalize",
    });
  if (norm && concurrency >= 4 && concurrency < 16 && remaining > 1000)
    suggestions.push({
      code: "evaluate_more_concurrency",
      evidence: { concurrency, remaining, failed_requests: norm.failed },
      confidence: "conditional",
      recommendation:
        "Inspect quota headers and throttling before evaluating concurrency 8",
      experiment:
        "Compare a fixed three-record shadow selection; do not change quality settings",
    });
  const emb = metrics.find(
    (x) => x.operation === "embed" && Number(x.mean_batch_size) < 8,
  );
  const matching = taskMetrics.find(
    (m) =>
      m.stage === "match" &&
      m.records >= 10 &&
      m.mean_database_ms > m.mean_elapsed_ms * 0.5,
  );
  if (matching)
    suggestions.push({
      code: "matching_database_time",
      evidence: matching,
      confidence: "measured",
      recommendation:
        "Inspect candidate-query plans and database round trips before increasing matching concurrency; canonical activation must remain serialized",
      experiment:
        "Read-only EXPLAIN on the pinned candidate selection, then compare the same bounded cohort with warm-cache effects labeled",
    });
  if (emb)
    suggestions.push({
      code: "embedding_batch_fill",
      evidence: { mean_batch_size: emb.mean_batch_size },
      confidence: "measured",
      recommendation:
        "Compare ready embedding backlog against the batch-fill deadline",
      experiment:
        "Use recorded batches and mocked throughput; avoid extra provider calls",
    });
  if (norm)
    suggestions.push({
      code: "reasoning_quality_experiment",
      evidence: {
        reasoning_tokens: norm.mean_reasoning_tokens,
        completion_tokens: norm.mean_completion_tokens,
        latency_ms: norm.mean_latency_ms,
      },
      confidence: "hypothesis",
      recommendation:
        "Keep current settings; a lower thinking allowance or leaner prompt requires a separate quality comparison",
      experiment:
        "One fixed three-record shadow cohort with source-grounded and adversarial golden checks",
    });
  return suggestions;
}
/** The primary checkout of this repository, also when called from a linked worktree. */
export function primaryRoot() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const common = execFileSync(
    "git",
    ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8", timeout: 3000 },
  ).trim();
  return dirname(common);
}
export async function getOverview(
  db: Pool,
  options: OverviewOptions = {},
): Promise<OperationsOverview> {
  const root = (() => {
    try {
      return primaryRoot();
    } catch {
      return null;
    }
  })();
  const { observed_at, journals, queues, errors } = root
    ? await readOverviewJournals(root)
    : {
        observed_at: new Date().toISOString(),
        journals: [],
        queues: [],
        errors: ["Primary checkout unavailable"],
      };
  const local = {
    observed_at,
    jobs: assessJournals(journals, [], []),
    claims: [],
    errors,
  };
  const client = await db.connect().catch(() => null);
  if (!client)
    return {
      schema_version: 1,
      observed_at: new Date().toISOString(),
      components: {
        database: {
          status: "unknown",
          message: "Database connection unavailable",
        },
        local,
      },
      decision: { action: "inspect", reason: "Database evidence unavailable" },
      interventions: [
        {
          code: "database_evidence_unknown",
          scope: "global",
          severity: "blocking",
        },
      ],
      improvements: [],
      summary: null,
      worker_liveness: null,
      import_queue: null,
      recent_executions: [],
      files: [],
    };
  let data: OperationsOverview;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout='15s'");
    await client.query("SET LOCAL lock_timeout='1s'");
    const inventory = await getInventory(db, { client, file: options.file });
    const control = await inspectControl(client);
    const worker_liveness = assessWorkers(control);
    const receipts = await readExecutionReceipts(
      client,
      journals,
      options.run,
      options.file,
    );
    local.jobs = assessJournals(
      journals,
      worker_liveness.workers,
      receipts.exact,
    );
    const import_queue = assessQueue(
      queues,
      await readQueueLocks(client),
      journals,
      worker_liveness.workers,
      new Map(
        inventory.files.map((file) => [file.logical_path, file.coverage]),
      ),
    );
    const recent_executions = receipts.recent.map((receipt) => {
      const job = journals.find(
        (job) =>
          job.execution_id === receipt.execution_id &&
          job.run_id === receipt.run_id,
      );
      return {
        ...receipt,
        job_id: job?.id ?? null,
        supervisor_result: job?.result ?? null,
      };
    });
    const executions = (
      await client.query(
        `SELECT e.*,r.current_stage,r.status AS run_status,r.counters,r.category_slug,s.slug AS source,f.logical_path
      FROM research_ingest_executions e JOIN research_ingest_runs r ON r.id=e.run_id JOIN research_sources s ON s.id=r.source_id
      JOIN research_source_file_versions v ON v.id=r.source_file_version_id JOIN research_source_files f ON f.id=v.source_file_id
      WHERE ($1::uuid IS NULL OR r.id=$1) AND ($2::text IS NULL OR f.logical_path=$2)
      ORDER BY (e.id=ANY($3::uuid[])) DESC,(e.status='running') DESC,e.started_at DESC,e.id DESC LIMIT 5`,
        [
          options.run ?? null,
          options.file ?? null,
          worker_liveness.workers
            .filter((worker) => worker.liveness === "confirmed")
            .map((worker) => worker.execution_id),
        ],
      )
    ).rows;
    const run = options.run ?? executions[0]?.run_id ?? null;
    const tasks = run
      ? (
          await client.query(
            `SELECT stage,state,count(*)::int AS records,max(finished_at) AS last_commit_at,
      max(extract(epoch from clock_timestamp()-started_at)) FILTER(WHERE state='running') AS oldest_active_seconds
      FROM research_ingest_tasks WHERE run_id=$1 GROUP BY stage,state ORDER BY stage,state`,
            [run],
          )
        ).rows
      : [];
    const issues = (
      await client.query(
        `SELECT id,run_id,source_record_id,stage,code,scope,severity,message,retryable,status,first_seen_at,last_seen_at,evidence
      FROM research_ingest_issues WHERE status='open' AND ($1::uuid IS NULL OR run_id=$1) ORDER BY last_seen_at DESC LIMIT 20`,
        [options.run ?? null],
      )
    ).rows;
    const active_tasks = run
      ? (
          await client.query(
            `SELECT source_record_id,stage,execution_id,attempt_id,started_at,
      extract(epoch from clock_timestamp()-started_at)::float AS active_seconds FROM research_ingest_tasks
      WHERE run_id=$1 AND state='running' ORDER BY started_at LIMIT 100`,
            [run],
          )
        ).rows
      : [];
    const scans = (
      await client.query(
        `SELECT * FROM research_ingest_inventory_scans ORDER BY started_at DESC LIMIT 5`,
      )
    ).rows;
    const metrics = run
      ? (
          await client.query(
            `SELECT provider,operation,count(*)::int AS requests,count(*) FILTER(WHERE status='failed')::int AS failed,
      round(avg(latency_ms))::int AS mean_latency_ms,round(avg(queue_ms))::int AS mean_queue_ms,round(avg(records),1)::float AS mean_batch_size,
      percentile_cont(0.95) WITHIN GROUP(ORDER BY latency_ms) AS p95_latency_ms,round(avg(completion_tokens))::int AS mean_completion_tokens,
      round(avg(reasoning_tokens))::int AS mean_reasoning_tokens,sum(estimated_cost_usd)::float AS known_cost_usd,
      count(*) FILTER(WHERE estimated_cost_usd IS NULL AND status='succeeded')::int AS unknown_cost_calls,
      max(started_at) AS last_request_at
      FROM (SELECT * FROM research_ingest_provider_calls WHERE run_id=$1
        -- A call refused before it was sent (the run was stopping) is neither a request nor a failure.
        AND error->>'code' IS DISTINCT FROM $2
        ORDER BY started_at DESC LIMIT 1000) q
      GROUP BY provider,operation`,
            [run, INTERRUPTED_CODE],
          )
        ).rows
      : [];
    const task_metrics = run
      ? (
          await client.query(
            `SELECT stage,count(*)::int AS records,
      round(avg(extract(epoch from finished_at-started_at)*1000))::int AS mean_elapsed_ms,
      round(avg((output->'metrics'->>'database_ms')::numeric))::int AS mean_database_ms,
      round(avg((output->'metrics'->>'database_queries')::numeric))::int AS mean_database_queries,
      round(avg((output->'metrics'->>'provider_ms')::numeric))::int AS mean_provider_ms,
      round(avg((output->'metrics'->>'provider_queue_ms')::numeric))::int AS mean_provider_queue_ms
      FROM (SELECT * FROM research_ingest_attempts WHERE run_id=$1 AND finished_at IS NOT NULL AND target_key NOT IN ('file','run','lineage') ORDER BY started_at DESC LIMIT 1000) a
      GROUP BY stage`,
            [run],
          )
        ).rows
      : [];
    const legacy = run
      ? (
          await client.query(
            `SELECT count(*)::int AS requests,round(avg(latency_ms))::int AS mean_latency_ms,
      round(avg(completion_tokens))::int AS mean_completion_tokens,sum(estimated_cost_usd)::float AS known_cost_usd
      FROM (SELECT * FROM research_normalization_requests WHERE run_id=$1 AND provider_call_id IS NULL ORDER BY created_at DESC LIMIT 1000) q`,
            [run],
          )
        ).rows[0]
      : null;
    const quota = run
      ? (
          await client.query(
            `SELECT provider,operation,http_status,quota,concurrency,started_at FROM research_ingest_provider_calls
      WHERE run_id=$1 AND error->>'code' IS DISTINCT FROM $2 ORDER BY started_at DESC LIMIT 5`,
            [run, INTERRUPTED_CODE],
          )
        ).rows
      : [];
    const current = executions[0],
      concurrency =
        current?.scheduler_version === 2
          ? (current.options.llmConcurrency ?? 4)
          : 1;
    const file = inventory.files.find(
      (f) => f.logical_path === current?.logical_path,
    );
    const remaining = file ? Math.max(0, file.records - file.normalized) : 0;
    const summary = summarizeInventory(inventory.files);
    const page = inventory.files.slice(
      options.offset ?? 0,
      (options.offset ?? 0) + (options.limit ?? 20),
    );
    const visiblePaths = new Set([
      ...page.map((file) => file.logical_path),
      ...(import_queue.current ? [import_queue.current.file] : []),
      ...import_queue.recent_finished.map((file) => file.file),
    ]);
    const coverageChanges = new Map(
      (
        await readCoverageChanges(
          client,
          inventory.files
            .filter(
              (file) =>
                file.coverage === "ready_to_verify" &&
                visiblePaths.has(file.logical_path),
            )
            .map((file) => file.logical_path),
        )
      ).map((change) => [change.file, change]),
    );
    const catalog = await expectedCaptures();
    const reviews = (
      await client.query(
        `SELECT DISTINCT ON(inventory_id) inventory_id,decision,reason,sample_records,reviewed_at FROM research_ingest_quality_reviews q
      JOIN research_ingest_inventory i ON i.id=q.inventory_id AND i.file_sha256=q.file_sha256 WHERE q.pipeline_versions=$1::jsonb ORDER BY inventory_id,reviewed_at DESC`,
        [JSON.stringify(PIPELINE_VERSIONS)],
      )
    ).rows;
    const quality = new Map(reviews.map((r) => [r.inventory_id, r]));
    const category_coverage = summarizeCategoryCoverage(
      catalog,
      inventory.files,
      quality,
      options.file,
    );
    const queue = buildImportQueue(inventory, control);
    const interventions: any[] = issues.map((x) => ({
      ...x,
      inspect_args: ["ingest:doctor", "--run", x.run_id, "--json"],
    }));
    for (const file of inventory.files.filter(
      (f) =>
        !f.missing_at &&
        f.disposition === "import" &&
        f.normalization_failed > 0,
    )) {
      interventions.push({
        code: "normalization_outputs_invalid",
        scope: "file",
        severity: "warning",
        file: file.logical_path,
        run_id: file.resume_run?.id ?? file.latest_run?.id,
        records: file.normalization_failed,
        message:
          "Failed or stale normalization is recorded. Check issue dispositions before retrying.",
        inspect_args: [
          "ingest:status",
          "--run",
          file.resume_run?.id ?? file.latest_run?.id,
          "--json",
        ],
      });
    }
    for (const w of control.workers) {
      if (w.heartbeat_stale)
        interventions.push({
          code: "heartbeat_stale",
          scope: "source",
          severity: "blocking",
          run_id: w.run_id,
          execution_id: w.execution_id,
          message:
            "Inspect process, lock and committed progress; staleness is not proof of death",
        });
      if (w.local_process === "remote_unknown")
        interventions.push({
          code: "identity_unknown",
          scope: "source",
          severity: "warning",
          run_id: w.run_id,
          message: "Host identity is unknown; do not signal a saved PID",
        });
      if (
        !local.jobs.some(
          (j) => j.run_id === w.run_id && j.execution_id === w.execution_id,
        )
      )
        interventions.push({
          code: "job_evidence_missing",
          scope: "source",
          severity: "warning",
          run_id: w.run_id,
          message:
            "Database worker lacks matching local supervisor evidence; inspect its host",
        });
    }
    const latestSuccessfulScan = scans.find(
      (scan) => scan.status === "succeeded",
    );
    for (const capture of catalog.filter((c) => c.required)) {
      const actual = inventory.files.find(
        (f) => f.logical_path === capture.file,
      );
      if (options.file && capture.file !== options.file) continue;
      if (!actual || actual.missing_at) {
        const presence = root
          ? await currentCapturePresence(root, capture.file)
          : "unknown";
        const present = presence === "present";
        interventions.push({
          code: present
            ? "expected_capture_scan_stale"
            : presence === "missing"
              ? "expected_capture_missing"
              : "expected_capture_presence_unknown",
          scope: "file",
          severity: "blocking",
          file: capture.file,
          capture_presence: presence,
          scan_git_commit: latestSuccessfulScan?.git_commit ?? null,
          scan_finished_at: latestSuccessfulScan?.finished_at ?? null,
          message: present
            ? "Required capture is on disk. Refresh inventory before queueing it."
            : presence === "missing"
              ? "Required capture is absent from the primary checkout. Restore it or record an approved replacement."
              : "Check the required capture in the primary checkout.",
        });
      } else if (
        actual.category_slug !== capture.category ||
        actual.disposition !== "import"
      )
        interventions.push({
          code: "catalog_classification_mismatch",
          scope: "file",
          severity: "warning",
          file: capture.file,
          message:
            "Reconcile audited inventory classification with the expected-source catalog",
        });
    }
    const cooldown = quota.find(
      (q) =>
        q.concurrency?.cooldown_until &&
        Date.parse(q.concurrency.cooldown_until) > Date.now(),
    );
    if (cooldown)
      interventions.push({
        code: "provider_cooldown",
        scope: "source",
        severity: "info",
        provider: cooldown.provider,
        retry_at: cooldown.concurrency.cooldown_until,
        message:
          "Ordinary provider recovery owns waiting; do not relaunch this worker",
      });
    if (local.errors.length)
      interventions.push({
        code: "local_evidence_unknown",
        scope: "global",
        severity: "blocking",
        message: local.errors.join("; "),
      });
    if (local.claims.length)
      interventions.push({
        code: "launch_unresolved",
        scope: "global",
        severity: "blocking",
        message: "Reconcile launch intents before another start",
        evidence: local.claims,
      });
    const decision = control.maintenance.maintenance
      ? { action: "maintenance", reason: control.maintenance.reason }
      : interventions.some(
            (x) => x.scope === "global" && x.severity === "blocking",
          )
        ? { action: "inspect", reason: "Unresolved global evidence" }
        : worker_liveness.unconfirmed
          ? {
              action: "inspect",
              reason: "Managed worker evidence is unconfirmed",
            }
          : worker_liveness.confirmed
            ? {
                action: "wait_for_active_run",
                run_id: worker_liveness.workers[0].run_id,
                reason:
                  "Managed worker has a current heartbeat and admission locks",
              }
            : import_queue.active
              ? {
                  action: "wait_for_import_queue",
                  reason: "Import queue has admission or is starting",
                }
              : queue.admission.launch_allowed
                ? { action: queue.next?.action ?? "none", item: queue.next }
                : { action: "inspect", reason: queue.admission.reason };
    data = {
      schema_version: 1,
      observed_at: new Date().toISOString(),
      components: {
        database: { status: "available", observed_at: inventory.inspectedAt },
        local,
      },
      summary,
      worker_liveness,
      import_queue: {
        ...import_queue,
        current: import_queue.current && {
          ...import_queue.current,
          verification_evidence:
            coverageChanges.get(import_queue.current.file) ?? null,
        },
        recent_finished: import_queue.recent_finished.map((file) => ({
          ...file,
          verification_evidence: coverageChanges.get(file.file) ?? null,
        })),
      },
      recent_executions,
      control,
      decision,
      interventions,
      improvements: performanceOpportunities(
        metrics.length ? metrics : [{ operation: "normalize", ...legacy }],
        concurrency,
        remaining,
        task_metrics,
      ),
      execution: current ?? null,
      tasks,
      active_tasks,
      task_metrics,
      file_count: inventory.files.length,
      file_page: {
        offset: options.offset ?? 0,
        limit: options.limit ?? 20,
        total: inventory.files.length,
      },
      metrics_scope: "latest 1000 attributed calls / completed record attempts",
      provider_metrics: metrics,
      legacy_normalization_metrics: legacy,
      provider_limits: quota,
      scans,
      category_coverage,
      quality_reviews: reviews,
      files: page.map((f) => ({
        id: f.id,
        file: f.logical_path,
        source: f.source_slug,
        category: f.category_slug,
        disposition: f.disposition,
        coverage: f.coverage,
        verification_evidence: coverageChanges.get(f.logical_path) ?? null,
        execution: f.execution,
        freshness: f.freshness,
        total: f.total,
        normalized: f.normalized,
        embedded: f.embedded,
        linked: f.linked,
        verified: f.verified,
        excluded: f.excluded,
        degraded: f.degraded,
        scanned_at: f.scanned_at,
        next: f.next,
        commands: f.commands,
        quality: quality.get(f.id)?.decision ?? "unreviewed",
      })),
    };
    if (options.includeInventory) data.inventory = inventory;
    if (options.detail && run) {
      data.task_samples = (
        await client.query(
          `SELECT source_record_id,stage,state,input,output,attempt_id,execution_id,started_at,finished_at
       FROM (SELECT t.*,row_number() OVER(PARTITION BY stage,state ORDER BY i.source_ordinal,i.source_record_id) AS sample_rank
        FROM research_ingest_tasks t JOIN research_ingest_run_items i USING(run_id,source_record_id)
        WHERE t.run_id=$1 AND state IN ('pending','paused','quarantined','waiting_budget')) sampled
       WHERE sample_rank<=5 ORDER BY stage,state,sample_rank`,
          [run],
        )
      ).rows;
      data.recent_attempts = (
        await client.query(
          `SELECT id,execution_id,stage,target_key,status,started_at,finished_at,input,output,error FROM research_ingest_attempts WHERE run_id=$1 ORDER BY started_at DESC LIMIT 20`,
          [run],
        )
      ).rows;
    }
    await client.query("ROLLBACK");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    data = {
      schema_version: 1,
      observed_at: new Date().toISOString(),
      components: {
        database: {
          status: "unknown",
          message: error instanceof Error ? error.message : String(error),
        },
        local: { ...local, jobs: assessJournals(journals, [], []) },
      },
      decision: {
        action: "inspect",
        reason: "Database evidence unavailable; no launch is recommended",
      },
      interventions: [
        {
          code: "database_evidence_unknown",
          scope: "global",
          severity: "blocking",
        },
      ],
      improvements: [],
      summary: null,
      worker_liveness: null,
      import_queue: null,
      recent_executions: [],
      files: [],
    };
  } finally {
    client.release();
  }
  assertOverview(data);
  return data;
}
