import {
  hostInstallationId,
  processStartIdentity,
} from "./host-installation.js";
/** Detached process owner. Waiting, health probes and terminal results use no model. */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { watch } from "node:fs";
import { open, readFile, writeFile, mkdir, rm, access } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getDb, closeDb } from "../../lib/db/postgres.js";
import { controlState } from "../../sql/ingestion-control.js";
import {
  createJob,
  loadJob,
  saveJob,
  serialWrites,
  listJobs,
  jobPath,
  atomicJson,
  UUID,
  type Job,
} from "./supervisor-state.js";
import { superviseProcess } from "./supervisor-process.js";
import { childEnv } from "./child-env.js";

const PACKAGE = fileURLToPath(new URL("../../", import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const RUN = fileURLToPath(new URL("./run.ts", import.meta.url));
const HOUR = 3600;
const USAGE = `ingest:supervise start [--max-hours N] -- <ingest:run arguments>
ingest:supervise watch [--max-hours N] -- <ingest:run arguments>
ingest:supervise smoke [--timeout-seconds 45] -- <ingest:run arguments with --limit 1..5 or --record>
ingest:supervise list
ingest:supervise status|stop --job <uuid>

start detaches and returns a job receipt; watch stays in the foreground until the worker exits
(the import queue uses it). Neither calls a model or notifies anyone: read the durable result
with status, or let ingest:import-queue run whole files in sequence.
Health checks are hourly ordinary code. Full runs have no completion deadline by default.
Use --unlimited to clear saved provider limits on a resume. Provider limits and --max-hours
are optional operator controls. --local-only is accepted and ignored (it is now the only mode).
smoke stops after its deadline, then force-kills its owned process group after 10s grace.`;

export function parseSupervisorArgs(argv: string[]) {
  const args = [...argv];
  const command = args.shift() ?? "help";
  if (
    ![
      "start",
      "watch",
      "smoke",
      "list",
      "status",
      "stop",
      "worker",
      "help",
      "--help",
    ].includes(command)
  )
    throw new Error(USAGE);
  const opts = {
    command,
    runArgs: [] as string[],
    job: "",
    timeout: 45,
    maxHours: null as number | null,
  };
  const seen = new Set<string>();
  while (args.length) {
    const key = args.shift();
    if (seen.has(key!)) throw new Error(`Duplicate option ${key}`);
    seen.add(key!);
    if (key === "--") {
      opts.runArgs = args.splice(0);
      break;
    }
    // Formerly chose between a parent callback and none; there is no callback any more.
    if (key === "--local-only") continue;
    const value = args.shift();
    if (!value || value.startsWith("--"))
      throw new Error(`Missing value for ${key}`);
    if (key === "--job") opts.job = value;
    else if (key === "--timeout-seconds") opts.timeout = Number(value);
    else if (key === "--max-hours") opts.maxHours = Number(value);
    else throw new Error(`Unknown option ${key}`);
  }
  if (!Number.isInteger(opts.timeout) || opts.timeout < 1 || opts.timeout > 60)
    throw new Error("Smoke timeout must be 1..60 seconds");
  if (
    opts.maxHours !== null &&
    (!Number.isInteger(opts.maxHours) ||
      opts.maxHours < 1 ||
      opts.maxHours > 168)
  )
    throw new Error("Optional long-run deadline must be 1..168 hours");
  if (["status", "stop", "worker"].includes(command) && !UUID.test(opts.job))
    throw new Error("--job UUID required");
  if (["start", "watch", "smoke"].includes(command) && !opts.runArgs.length)
    throw new Error("Managed run arguments must follow --");
  if (command === "watch") {
    for (const flag of [
      "--max-llm-requests",
      "--max-cost-usd",
      "--geocode-limit",
    ]) {
      const index = opts.runArgs.indexOf(flag);
      if (index < 0) continue;
      const value = Number(opts.runArgs[index + 1]);
      if (
        opts.runArgs.filter((a) => a === flag).length !== 1 ||
        !Number.isFinite(value) ||
        value < 0 ||
        (flag !== "--max-cost-usd" && !Number.isSafeInteger(value))
      )
        throw new Error(`Invalid optional ${flag} limit`);
    }
    if (
      opts.runArgs.includes("--unlimited") &&
      opts.runArgs.some((arg) =>
        ["--max-llm-requests", "--max-cost-usd", "--geocode-limit"].includes(
          arg,
        ),
      )
    )
      throw new Error("--unlimited cannot be combined with provider limits");
    if (opts.runArgs.includes("--consolidate"))
      throw new Error("Global consolidation is outside the native file queue");
  }
  if (command === "smoke") {
    if (
      opts.runArgs.filter((a) => a === "--limit").length > 1 ||
      opts.runArgs.filter((a) => a === "--record").length > 1
    )
      throw new Error("Duplicate cohort option");
    const ix = opts.runArgs.indexOf("--limit"),
      limit = ix < 0 ? undefined : Number(opts.runArgs[ix + 1]);
    if (
      opts.runArgs.includes("--resume") ||
      opts.runArgs.includes("--consolidate") ||
      (limit !== undefined &&
        (!Number.isInteger(limit) || limit < 1 || limit > 5)) ||
      (limit === undefined && !opts.runArgs.includes("--record"))
    )
      throw new Error(
        "Smoke requires a NEW --limit 1..5 or --record cohort; no --resume or --consolidate",
      );
  }
  if (!["start", "watch", "smoke"].includes(command) && opts.runArgs.length)
    throw new Error("Run arguments only apply to start/watch/smoke");
  if (seen.has("--timeout-seconds") && command !== "smoke")
    throw new Error("Timeout seconds only apply to smoke");
  if (seen.has("--max-hours") && !["start", "watch"].includes(command))
    throw new Error("Max hours only apply to start/watch");
  return opts;
}

async function tail(path: string) {
  const f = await open(path, "r");
  try {
    const s = await f.stat();
    const b = Buffer.alloc(Math.min(s.size, 3000));
    await f.read(b, 0, b.length, Math.max(0, s.size - b.length));
    return b
      .toString("utf8")
      .replace(/postgres(?:ql)?:\/\/\S+/gi, "[database URL redacted]")
      .replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  } finally {
    await f.close();
  }
}

export async function evidence(job: Job) {
  if (!job.run_id || !job.execution_id) return null;
  const db = await getDb().connect();
  try {
    await db.query("BEGIN READ ONLY");
    await db.query("SET LOCAL statement_timeout = '10s'");
    const r = (
      await db.query(
        `SELECT r.id,r.status,r.current_stage,r.stop_reason,left(r.fatal_error,1200) AS fatal_error,
    r.verified_at,e.status AS execution_status,e.heartbeat_at,e.options AS execution_options,
    CASE WHEN e.error IS NOT NULL THEN jsonb_build_object('name',e.error->'name',
      'message',left(e.error->>'message',1200),'code',e.error->'code','database',e.error->'database')
      ELSE NULL END AS execution_error,
    CASE WHEN r.counters->'providerRecovery'->>'executionId'=e.id::text
      THEN r.counters->'providerRecovery' ELSE NULL END AS provider_recovery,
    (SELECT jsonb_build_object('requests',count(*),'estimated_cost_usd',COALESCE(sum(q.estimated_cost_usd),0),
      'unknown_cost_requests',count(*) FILTER (WHERE q.estimated_cost_usd IS NULL))
      FROM research_normalization_requests q JOIN research_ingest_attempts a ON a.id=q.ingest_attempt_id
      WHERE a.execution_id=e.id) AS normalization_usage,
    extract(epoch FROM now()-e.heartbeat_at)::float AS heartbeat_age_seconds,
    (SELECT count(*)::int FROM research_ingest_run_items WHERE run_id=r.id) AS scope_records,
    (SELECT max(greatest(started_at,finished_at)) FROM research_ingest_attempts WHERE execution_id=e.id) AS last_progress_at
    ,GREATEST((SELECT max(finished_at) FROM research_ingest_attempts WHERE execution_id=e.id AND status IN ('succeeded','reused','skipped')),
       (SELECT max(last_attempt_at) FROM research_ingest_run_records WHERE run_id=r.id AND extract_state IN ('written','unchanged'))) AS last_committed_at
    ,(SELECT COALESCE(jsonb_agg(t),'[]'::jsonb) FROM (SELECT stage,state,count(*)::int AS records FROM research_ingest_tasks WHERE run_id=r.id GROUP BY stage,state) t) AS task_counts
    FROM research_ingest_runs r JOIN research_ingest_executions e ON e.run_id=r.id
    WHERE r.id=$1 AND e.id=$2`,
        [job.run_id, job.execution_id],
      )
    ).rows[0];
    if (!r) throw new Error("Pinned run/execution no longer exists");
    const attempts = (
      await db.query(
        `SELECT stage,target_key,status,left(error->>'message',1200) AS error,
    error->'status' AS http_status,error->'retryable' AS retryable,error->'retryAfterMs' AS retry_after_ms,
    error->>'code' AS error_code,error->'database' AS database,
    output->>'reason' AS reason,started_at,finished_at FROM research_ingest_attempts
    WHERE execution_id=$1 ORDER BY greatest(started_at,finished_at) DESC LIMIT 3`,
        [job.execution_id],
      )
    ).rows;
    return {
      ...r,
      current_stage_meaning:
        "Earliest unfinished stage in the cohort; use recent_attempts and execution_error for failure origin",
      recent_attempts: attempts,
    };
  } finally {
    await db.query("ROLLBACK").catch(() => undefined);
    db.release();
  }
}

/** Continuous resumes clear historic caps; explicitly capped executions retain their limits. */
export function budgetedResume(
  runId: string,
  options: {
    unlimited?: boolean;
    maxLlmRequests?: number;
    maxCostUsd?: number;
  },
  usage: { requests: number; estimated_cost_usd: number },
) {
  let command = `pnpm --filter @lib/db-map ingest:run --resume ${runId}`;
  if (options.unlimited) return `${command} --unlimited`;
  if (options.maxLlmRequests !== undefined)
    command += ` --max-llm-requests ${Math.max(0, options.maxLlmRequests - usage.requests)}`;
  if (options.maxCostUsd !== undefined) {
    // Round down, never round the remaining allowance up.
    const remaining = Math.max(
      0,
      Math.floor((options.maxCostUsd - usage.estimated_cost_usd) * 1e9) / 1e9,
    );
    command += ` --max-cost-usd ${remaining}`;
  }
  return command;
}

export function terminalOutcome(
  code: number | null,
  stopReason: string | undefined,
  status?: string,
  verified?: unknown,
) {
  // An operator stop or a signal to the supervisor asks the worker to pause; that is not a
  // failure. A run that had already failed keeps its failure, and a signalled supervisor
  // reports a pause only when the run is stored as paused: a worker that had to be killed,
  // or whose run cannot be read, was not paused cleanly. Every other supervisor stop (a
  // health diagnosis, a deadline, lost tracking) still needs a person.
  if (stopReason === "operator_stop")
    return status !== "failed" ? "paused" : "needs_attention";
  if (stopReason === "supervisor_signal")
    return status === "paused" ? "paused" : "needs_attention";
  if (stopReason) return "needs_attention";
  if (code === 0 && status === "succeeded" && verified) return "succeeded";
  if (
    code === 2 &&
    ["paused", "partial", "waiting_budget"].includes(status ?? "")
  )
    return status!;
  return "needs_attention";
}

async function worker(id: string) {
  const job = await loadJob(id);
  if (job.status !== "queued")
    throw new Error("Job already started; never relaunch an existing job");
  // Atomic ownership survives duplicate worker launches. An abandoned claim requires inspection.
  await writeFile(jobPath(id, "worker.claim"), String(process.pid), {
    flag: "wx",
    mode: 0o600,
  });
  job.supervisor_pid = process.pid;
  job.supervisor_start = processStartIdentity();
  await saveJob(job);
  const persist = serialWrites(() => saveJob(job));
  const child = await superviseProcess({
    command: process.execPath,
    args: ["--import", "tsx", RUN, ...job.argv],
    cwd: PACKAGE,
    log: jobPath(id, "worker.log"),
    timeoutMs: job.timeout_seconds === null ? null : job.timeout_seconds * 1000,
    graceMs: job.mode === "smoke" ? 10_000 : 210_000,
    healthIntervalMs: job.health_interval_seconds * 1000,
    onStart: async (pid) => {
      job.child_pid = pid;
      job.child_start = processStartIdentity(pid);
      job.status = "running";
      await persist();
      if (process.send && process.connected)
        process.send({ type: "supervisor.ready" }, () => undefined);
    },
    onMessage: async (message) => {
      const m = message as {
        type?: string;
        run_id?: string;
        execution_id?: string;
      };
      if (
        m?.type === "ingest.execution" &&
        UUID.test(m.run_id ?? "") &&
        UUID.test(m.execution_id ?? "")
      ) {
        job.run_id = m.run_id;
        job.execution_id = m.execution_id;
        await persist();
      }
    },
    health: async () => {
      job.health_checks++;
      job.last_health_at = new Date().toISOString();
      await persist();
      const e = await evidence(job);
      if (!e) return "startup_not_registered_at_hourly_check";
      job.last_health_evidence = {
        observed_at: job.last_health_at,
        run_id: job.run_id,
        execution_id: job.execution_id,
        last_committed_at: e.last_committed_at,
        last_progress_at: e.last_progress_at,
        heartbeat_age_seconds: e.heartbeat_age_seconds,
        task_counts: e.task_counts,
        provider_recovery: e.provider_recovery,
      };
      await persist();
      if (e.execution_status !== "running")
        return "worker_alive_after_terminal_execution";
      if (e.heartbeat_age_seconds > 120)
        return "stale_heartbeat_at_hourly_check";
      if (
        e.last_progress_at &&
        Date.now() - new Date(e.last_progress_at).getTime() > 2 * HOUR * 1000
      )
        return "no_progress_for_two_hours";
      return undefined;
    },
    onHealthProblem: async (problem) => {
      job.health_problems = [
        ...(job.health_problems ?? []),
        { observed_at: new Date().toISOString(), ...problem },
      ].slice(-10);
      console.error(
        `health probe unhealthy (${problem.consecutive} in a row): ${problem.reason}` +
          (problem.error ? `: ${problem.error}` : "") +
          (problem.stopped
            ? "; stopping the worker"
            : "; rechecking in a minute before deciding"),
      );
      await persist();
    },
    registerStop: (stop) => {
      const requested = () =>
        void access(jobPath(id, "stop.request"))
          .then(() => stop("operator_stop"))
          .catch(() => undefined);
      const watcher = watch(jobPath(id, ""), (_event, file) => {
        if (file === "stop.request") requested();
      });
      const signal = () => stop("supervisor_signal");
      process.on("SIGTERM", signal);
      process.on("SIGINT", signal);
      requested();
      return () => {
        watcher.close();
        process.off("SIGTERM", signal);
        process.off("SIGINT", signal);
      };
    },
  });
  await persist.settled();
  let dbEvidence = null,
    probeError: string | undefined;
  try {
    dbEvidence = await evidence(job);
  } catch (error) {
    probeError = (error as Error).message;
  }
  job.stop_reason = child.stopReason;
  job.finished_at = new Date().toISOString();
  job.status = "finished";
  job.result = {
    event_id: `ingestion:${id}:terminal`,
    job_id: id,
    run_id: job.run_id,
    execution_id: job.execution_id,
    outcome: terminalOutcome(
      child.code,
      child.stopReason,
      dbEvidence?.status,
      dbEvidence?.verified_at,
    ),
    exit_code: child.code,
    signal: child.signal,
    forced: child.forced,
    stop_reason: child.stopReason,
    spawn_error: child.error,
    probe_error: probeError,
    health_checks: child.healthChecks,
    health_problems: job.health_problems,
    evidence: dbEvidence,
    log: jobPath(id, "worker.log"),
    error_tail:
      child.code === 0 ? undefined : await tail(jobPath(id, "worker.log")),
    resume:
      job.run_id && dbEvidence
        ? budgetedResume(
            job.run_id,
            dbEvidence.execution_options,
            dbEvidence.normalization_usage,
          )
        : null,
  };
  await atomicJson(jobPath(id, "result.json"), job.result);
  await saveJob(job);
  await closeDb();
  return job;
}

async function start(opts: ReturnType<typeof parseSupervisorArgs>) {
  const db = getDb();
  try {
    if ((await controlState(db)).maintenance)
      throw new Error("Maintenance is enabled; do not launch a job");
  } finally {
    await closeDb();
  }
  const job: Job = {
    id: randomUUID(),
    mode:
      opts.command === "smoke"
        ? "smoke"
        : opts.command === "watch"
          ? "native"
          : "runner",
    argv: opts.runArgs,
    host: hostname(),
    host_id: hostInstallationId(),
    started_at: new Date().toISOString(),
    status: "queued",
    timeout_seconds:
      opts.command === "smoke"
        ? opts.timeout
        : opts.maxHours === null
          ? null
          : opts.maxHours * HOUR,
    health_interval_seconds: HOUR,
    health_checks: 0,
  };
  await createJob(job);
  if (opts.command === "watch") {
    console.log(
      JSON.stringify({
        event: "ingestion.started",
        job_id: job.id,
        result: jobPath(job.id, "result.json"),
        notification: "native_exec_completion",
        instruction:
          "Record the native process handle and end the agent turn; do not poll.",
      }),
    );
    const finished = await worker(job.id);
    console.log(JSON.stringify(finished.result));
    if (finished.result?.outcome !== "succeeded") process.exitCode = 2;
    return;
  }
  const log = await open(jobPath(job.id, "supervisor.log"), "a", 0o600);
  const child = spawn(
    process.execPath,
    ["--import", "tsx", SELF, "worker", "--job", job.id],
    {
      cwd: PACKAGE,
      detached: true,
      stdio: ["ignore", log.fd, log.fd, "ipc"],
      env: childEnv(),
    },
  );
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      void writeFile(
        jobPath(job.id, "stop.request"),
        "startup acknowledgement timed out",
        { mode: 0o600 },
      );
      reject(
        new Error(
          `Supervisor did not acknowledge startup; stop requested. Inspect job ${job.id}.`,
        ),
      );
    }, 15_000);
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.off("message", message);
      child.off("exit", exit);
      child.off("error", fail);
      error ? reject(error) : resolve();
    };
    const message = (m: unknown) => {
      if ((m as { type?: string })?.type === "supervisor.ready") finish();
    };
    const exit = () =>
      finish(
        new Error(
          `Supervisor exited before launch acknowledgement; inspect ${jobPath(job.id, "supervisor.log")}`,
        ),
      );
    const fail = (e: Error) => finish(e);
    child.on("message", message);
    child.once("exit", exit);
    child.once("error", fail);
  });
  // Attach rejection handling immediately, including failure before the spawn event.
  void ready.catch(() => undefined);
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  } finally {
    await log.close();
  }
  try {
    await ready;
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
  if (opts.command === "smoke") {
    child.ref();
    // One bounded OS wait. No repeated agent calls or progress output.
    await exited;
    const result = await loadJob(job.id);
    console.log(JSON.stringify(result.result ?? result, null, 2));
    if (result.result?.outcome !== "succeeded") process.exitCode = 2;
  } else {
    child.unref();
    console.log(
      JSON.stringify(
        {
          job_id: job.id,
          supervisor_pid: child.pid,
          result: jobPath(job.id, "result.json"),
          next_health_check_seconds: HOUR,
          instruction: "Setup complete. End the agent turn; do not poll.",
        },
        null,
        2,
      ),
    );
  }
}

async function main() {
  const opts = parseSupervisorArgs(process.argv.slice(2));
  if (["help", "--help"].includes(opts.command)) {
    console.log(USAGE);
    return;
  }
  if (["start", "watch", "smoke"].includes(opts.command)) {
    await start(opts);
    return;
  }
  if (opts.command === "worker") {
    await worker(opts.job);
    return;
  }
  if (opts.command === "list") {
    console.log(
      JSON.stringify(
        (await listJobs()).map(
          ({
            id,
            status,
            run_id,
            execution_id,
            supervisor_present,
            child_present,
            started_at,
            result,
          }) => ({
            id,
            status,
            run_id,
            execution_id,
            supervisor_present,
            child_present,
            started_at,
            outcome: result?.outcome,
          }),
        ),
        null,
        2,
      ),
    );
    return;
  }
  if (opts.command === "status") {
    console.log(JSON.stringify(await loadJob(opts.job), null, 2));
    return;
  }
  if (opts.command === "stop") {
    await loadJob(opts.job);
    await writeFile(
      jobPath(opts.job, "stop.request"),
      new Date().toISOString(),
      { mode: 0o600 },
    );
    console.log(
      "Stop requested. Use ingest:control for confirmation; this is not proof of exit.",
    );
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(async (error) => {
    console.error(error.message);
    await closeDb();
    process.exitCode = 1;
  });
