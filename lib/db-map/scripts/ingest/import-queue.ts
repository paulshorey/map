/**
 * Sequential import queue: one full-file import at a time, in order, each through the
 * supervisor (`ingest:supervise watch`). Ordinary Node waiting; no model is invoked.
 *
 * - A file whose inventory coverage is already `complete` is skipped.
 * - The next file starts only after the previous one finished with outcome `succeeded` AND its
 *   inventory coverage is `complete` (whole-file verification, not exit code alone).
 * - A run that stops at the daily geocoding quota (`provider_daily_quota`) is resumed with the
 *   same run UUID after the quota resets (00:00 UTC). Twice in a row with no progress stops.
 * - Any other outcome stops the queue as `needs_attention`; nothing is retried blindly.
 * - Before each launch the pipeline must be quiescent and out of maintenance (waits up to 1 h).
 * - A worker started while a plain full import runs waits for that import to finish, with no
 *   deadline (it was admitted first); `stop` ends the wait.
 * - One queue worker at a time on any host: it holds a database advisory lock for its lifetime.
 *   A queue whose worker died (lock free) is reported interrupted; `resume` continues it.
 *
 * Usage:
 *   ingest:import-queue start --plan <plan.json>        # or: start -- <file>=<category> ...
 *   ingest:import-queue status [--queue <id>] [--json]  # latest queue by default
 *   ingest:import-queue list
 *   ingest:import-queue stop [--queue <id>] [--now]     # after the current file, or stop it now
 *   ingest:import-queue resume [--queue <id>]           # continue an interrupted/stopped queue
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { childEnv } from "./child-env.js";
import { primaryRoot } from "../../sql/ingestion-overview.js";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { Client } from "pg";
import { getDb, closeDb, dedicatedClient } from "../../lib/db/postgres.js";
import { getInventory } from "../../sql/ingestion-inventory.js";
import { inspectControl } from "./control.js";
import { atomicJson, jobPath, UUID } from "./supervisor-state.js";
import { queueItem } from "../../lib/ingestion/queue.js";
import { PIPELINE_VERSIONS, compatibleCheckpointVersions } from "./pipeline-versions.js";
import { assertValidCategory } from "./taxonomy.js";
import { isInterruptionStopReason } from "./interruption.js";
import { PROVIDER_RUNAWAY_CODE } from "./provider-guard.js";
import {
  IMPORT_QUEUE_ENV,
  IMPORT_QUEUE_LOCK,
  INGEST_LOCK_NAMESPACE,
  importQueueActive,
  IMPORT_QUEUE_START_LOCK,
  IMPORT_QUEUE_PRESENCE_LOCK,
  importQueuePresenceHolder,
  importQueueLockHolder,
} from "../../lib/ingestion/locks.js";

const PACKAGE = fileURLToPath(new URL("../../", import.meta.url));
const REPO = resolve(PACKAGE, "../..");
const SELF = fileURLToPath(import.meta.url);
const SUPERVISE = fileURLToPath(new URL("./supervise.ts", import.meta.url));
export const QUEUES = fileURLToPath(new URL("../../.ingest-queues/", import.meta.url));

export type EntryStatus =
  | "pending"
  | "running"
  | "waiting_quota"
  | "succeeded"
  | "skipped_complete"
  | "needs_attention"
  | "stopped";

export interface QueueEntry {
  file: string;
  category: string;
  status: EntryStatus;
  run_id: string | null;
  jobs: string[];
  quota_pauses: number;
  /** Consecutive quota pauses within 5 minutes of launch (persisted across worker restarts). */
  quick_quota_pauses?: number;
  /** Automatic resumes after a lost connection, for this file (at most MAX_CONNECTIVITY_RETRIES). */
  connectivity_retries?: number;
  /** The run recoverFromConnectivityLoss authorised for one relaunch (cleared at launch). */
  connectivity_resume_run?: string | null;
  started_at: string | null;
  finished_at: string | null;
  outcome: string | null;
  reason: string | null;
  resets_at: string | null;
  coverage: string | null;
}

export interface QueueState {
  id: string;
  created_at: string;
  updated_at: string;
  host: string;
  pid: number | null;
  status: "queued" | "running" | "waiting" | "finished" | "stopped" | "needs_attention";
  message: string | null;
  current: number | null;
  entries: QueueEntry[];
}

const queuePath = (id: string, file = "state.json") => {
  if (!UUID.test(id)) throw new Error("Expected a queue UUID");
  return join(QUEUES, id, file);
};
export async function loadQueue(id: string): Promise<QueueState> {
  return JSON.parse(await readFile(queuePath(id), "utf8"));
}
let saveChain: Promise<unknown> = Promise.resolve();
/** Saves are serialized per process (they share a temp file) and snapshot the state now. */
async function saveQueue(q: QueueState) {
  q.updated_at = new Date().toISOString();
  const snapshot = structuredClone(q);
  const next = saveChain.then(() => atomicJson(queuePath(snapshot.id), snapshot));
  saveChain = next.catch(() => undefined);
  await next;
}
export async function listQueues(): Promise<QueueState[]> {
  const ids = await readdir(QUEUES).catch(() => [] as string[]);
  const queues = await Promise.all(
    ids.filter((id) => UUID.test(id)).map((id) => loadQueue(id).catch(() => null)),
  );
  return queues
    .filter((q): q is QueueState => !!q)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}
/**
 * Stop requests are separate, uniquely named files (`stop-<epoch ms>-<rand>.request`), never
 * overwritten: a resume can delete exactly the requests older than itself and no newer one.
 */
async function stopRequests(id: string): Promise<Array<{ file: string; at: number }>> {
  const names = await readdir(join(QUEUES, id)).catch(() => [] as string[]);
  return names.flatMap((name) => {
    const m = name.match(/^stop-(\d+)-[0-9a-f]+\.request$/);
    return m ? [{ file: name, at: Number(m[1]) }] : [];
  });
}
export async function writeStopRequest(id: string, kind: "now" | "next", note = "") {
  const at = Date.now();
  const name = `stop-${at}-${randomUUID().slice(0, 8)}.request`;
  await writeFile(queuePath(id, name), `${kind} ${new Date(at).toISOString()} ${note}`.trim(), {
    mode: 0o600,
  });
}
const stopRequested = async (id: string) => (await stopRequests(id)).length > 0;
const stopNowRequested = async (id: string) => {
  for (const r of await stopRequests(id))
    if ((await readFile(queuePath(id, r.file), "utf8").catch(() => "")).startsWith("now")) return true;
  return false;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * Set when the worker must halt on its own (a lock connection dropped, or it was signalled);
 * it then stops the current import gracefully and heartbeats until it has shut down.
 */
let lockLost = false;
let haltReason = "the queue's lock connection was lost";

/**
 * Session advisory lock on a dedicated connection, held until the worker exits. The connection
 * is named `import-queue:<id>`, so other commands can tell which queue owns ingestion.
 */
async function acquireQueueLock(id: string): Promise<Client | null> {
  // Its own connection, outside the operational pool, held for the worker's lifetime.
  // Losing the lock connection releases ownership: stop this queue and its current import.
  const client = await dedicatedClient(`import-queue:${id}`, () => {
    lockLost = true;
    void writeStopRequest(id, "now", "lock connection lost").catch(() => undefined);
  });
  try {
    const { rows } = await client.query("SELECT pg_try_advisory_lock($1, $2) AS ok", [
      INGEST_LOCK_NAMESPACE,
      IMPORT_QUEUE_LOCK,
    ]);
    if (rows[0]?.ok) return client;
    await client.end();
    return null;
  } catch (error) {
    await client.end().catch(() => undefined);
    throw error;
  }
}

/** Whether any host's queue worker holds the lock right now (plain imports hold it shared). */
const queueLockHeld = async () =>
  (await importQueuePresenceHolder(getDb())) !== null || (await importQueueActive(getDb()));
/** The live queue worker (waiting or running, any host), by its presence lock. */
const queueLockHolder = () => importQueuePresenceHolder(getDb());

/** Wait until `until`, waking every 30 s to honour a stop request. Returns false if stopped. */
async function waitUntil(id: string, until: number): Promise<boolean> {
  while (Date.now() < until) {
    if (lockLost || (await stopRequested(id))) return false;
    await sleep(Math.min(30_000, until - Date.now()));
  }
  return true;
}

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(resolve(REPO, file))) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * The file's inventory state for this entry's category. Coverage counts as `complete` only when
 * the capture on disk still has the scanned hash and the category matches the entry.
 */
async function fileState(entry: Pick<QueueEntry, "file" | "category">) {
  const inventory = (await getInventory(getDb(), { file: entry.file })) as {
    files: Array<Parameters<typeof queueItem>[0]>;
  };
  const row = inventory.files.find((f) => f.logical_path === entry.file) ?? null;
  if (!row)
    return {
      coverage: null,
      continuation: null,
      action: null as string | null,
      verifyArgs: null as string[] | null,
      sha: null as string | null,
      extractorVersion: null as string | null,
      needsDiagnosis: false,
    };
  const item = queueItem(row);
  const sameCategory = row.category_slug === entry.category;
  const sha = await sha256(entry.file).catch(() => null);
  const sameFile = !!row.file_sha256 && row.file_sha256 === sha;
  return {
    coverage: !sameCategory
      ? `category_${row.category_slug ?? "unset"}`
      : !sameFile
        ? "changed_since_scan"
        : row.coverage,
    // An unfinished full-file run keeps its cohort and checkpoints: resume it, never restart.
    continuation: sameCategory && sameFile ? item.continuation_run_id : null,
    action: item.action as string,
    verifyArgs: item.action === "verify" ? (item.run_args as string[] | null) : null,
    sha,
    extractorVersion: ((row as { extractor_version?: string | null }).extractor_version ?? null) as string | null,
    needsDiagnosis:
      !!(row as { invalid?: unknown }).invalid ||
      !!(row as { normalization_failed?: unknown }).normalization_failed ||
      ["running", "suspected_interrupted"].includes(String((row as { execution?: unknown }).execution)),
  };
}

/** Whether a run was made from this capture version (file hash and extractor version). */
async function runMatchesFile(
  runId: string,
  sha: string | null,
  extractorVersion: string | null,
): Promise<boolean> {
  if (!sha) return false;
  const { rows } = await getDb().query(
    `SELECT v.file_sha256, v.extractor_version, r.pipeline_versions FROM research_ingest_runs r
     JOIN research_source_file_versions v ON v.id = r.source_file_version_id WHERE r.id=$1`,
    [runId],
  );
  const saved = (rows[0]?.pipeline_versions ?? {}) as Record<string, unknown>;
  // Only exact current (or reviewed-compatible) pipeline versions can resume.
  const compatible = [PIPELINE_VERSIONS as Record<string, unknown>, ...compatibleCheckpointVersions()].some(
    (versions) =>
      Object.keys(versions).length === Object.keys(saved).length &&
      Object.entries(versions).every(([k, v]) => saved[k] === v),
  );
  return (
    rows[0]?.file_sha256 === sha &&
    (!extractorVersion || rows[0]?.extractor_version === extractorVersion) &&
    compatible
  );
}

/** How often one file is resumed automatically after its import lost its connection. */
export const MAX_CONNECTIVITY_RETRIES = 2;
const CONNECTIVITY_WAIT_MS = 5 * 60_000;

/** The database host and port from DB_MAP_URL, to tell its connection errors from a provider's. */
function databaseEndpoint(): { host: string | null; port: string } {
  try {
    const url = new URL(process.env.DB_MAP_URL ?? "");
    return { host: url.hostname || null, port: url.port || "5432" };
  } catch {
    return { host: null, port: "5432" };
  }
}

/**
 * True when an execution failed because it could not reach the database: a DNS failure, an
 * unreachable network, a dropped or refused connection, or the pool timing out while
 * connecting. Nothing is wrong with the file or the pipeline in that case, and the run's
 * checkpoints are intact. A provider's network error is not counted: provider failures are
 * diagnosed first (provider-recovery owns their bounded retries). An error counts as the
 * database's only when it comes from the pg driver (its stack, the pool checkout code or pg's
 * own messages), names the database host, or names the database port (Node's socket errors
 * give the resolved address and port, e.g. `connect ENETUNREACH 10.0.0.1:5432`). A bare
 * `read ECONNRESET` names neither, so it still needs a person.
 */
export function isConnectivityError(
  error: unknown,
  db: { host: string | null; port: string } = databaseEndpoint(),
): boolean {
  if (!error) return false;
  const text = typeof error === "string" ? error : JSON.stringify(error);
  const network =
    /\b(ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EADDRNOTAVAIL|ECONNRESET|ECONNREFUSED|EPIPE)\b|database_pool_checkout_timeout|timeout exceeded when trying to connect|Connection terminated/i.test(
      text,
    );
  if (!network) return false;
  const fromPg =
    /database_pool_checkout_timeout|timeout exceeded when trying to connect|Connection terminated|node_modules[\\/](?:\.pnpm[\\/])?pg(?:-pool)?[@\\/]/i.test(
      text,
    );
  const namesDb =
    (!!db.host && text.includes(db.host)) || new RegExp(`:${db.port}(?!\\d)`).test(text);
  return fromPg || namesDb;
}

/**
 * Whether a run's saved state is a failure on a lost connection, which the queue may resume
 * by itself. A run the runaway guard stopped never is, whatever error surfaced with the stop:
 * it always needs a person.
 */
export function connectivityFailure(
  run: { status?: string; stop_reason?: string | null; error?: unknown } | undefined,
  db: { host: string | null; port: string } = databaseEndpoint(),
): boolean {
  return (
    run?.status === "failed" &&
    run.stop_reason !== PROVIDER_RUNAWAY_CODE &&
    isConnectivityError(run.error, db)
  );
}

/** The run failed on a lost connection (see connectivityFailure), judged from its last execution. */
async function failedOnConnectivity(runId: string): Promise<boolean> {
  const { rows } = await getDb().query(
    `SELECT r.status, r.stop_reason, e.error FROM research_ingest_runs r
     LEFT JOIN LATERAL (SELECT error FROM research_ingest_executions x WHERE x.run_id=r.id
       ORDER BY x.started_at DESC, x.id DESC LIMIT 1) e ON true WHERE r.id=$1`,
    [runId],
  );
  return connectivityFailure(rows[0]);
}

/**
 * Only runs that stopped for a budget/quota or an operator stop resume without diagnosis.
 * A run that failed on a lost database connection resumes only when this queue authorised
 * it (`allowConnectivity`, set by recoverFromConnectivityLoss within the per-file cap).
 */
async function continuationSafe(
  runId: string,
  allowConnectivity = false,
): Promise<{ safe: boolean; detail: string }> {
  const { rows } = await getDb().query(
    "SELECT status, stop_reason FROM research_ingest_runs WHERE id=$1",
    [runId],
  );
  const r = rows[0];
  if (!r) return { safe: false, detail: "run not found" };
  // A run stopped at its own provider caps (provider_budget) needs an operator decision.
  const safe =
    (r.status === "waiting_budget" && r.stop_reason === "provider_daily_quota") ||
    // Paused on request (ingest:pause, ingest:control stop, maintenance, a handled signal).
    (r.status === "paused" && isInterruptionStopReason(r.stop_reason)) ||
    // A run that only lost its connection keeps its checkpoints and resumes as it was.
    (allowConnectivity && (await failedOnConnectivity(runId)));
  return { safe, detail: `${r.status}${r.stop_reason ? ` (${r.stop_reason})` : ""}` };
}

/**
 * After an import failed, decide whether the queue may resume it by itself: only when the
 * run failed on a lost connection and this file has retries left. Waits a few minutes first
 * and requires the database to answer again. Returns "resume" to relaunch the run,
 * "interrupted" when a stop request or lock loss ended a wait, and "no" when the failure is
 * anything else (or the cap is reached), which still needs a person.
 */
async function recoverFromConnectivityLoss(
  id: string,
  entry: QueueEntry,
): Promise<"resume" | "interrupted" | "no"> {
  if (!entry.run_id || (entry.connectivity_retries ?? 0) >= MAX_CONNECTIVITY_RETRIES) return "no";
  // When the database answers now, any other failure stops at once instead of after a wait.
  try {
    if (!(await failedOnConnectivity(entry.run_id))) return "no";
  } catch {
    // Unreachable right now: that is the case being waited out.
  }
  // Up to an hour for the network to come back: six waits of ten minutes after the first.
  for (let attempt = 0; attempt < 7; attempt++) {
    if (!(await waitUntil(id, Date.now() + (attempt ? 2 : 1) * CONNECTIVITY_WAIT_MS)))
      return "interrupted";
    try {
      return (await failedOnConnectivity(entry.run_id)) ? "resume" : "no";
    } catch {
      // Still unreachable: wait again.
    }
  }
  return "no";
}

async function quotaResetsAt(runId: string): Promise<string | null> {
  const { rows } = await getDb().query(
    "SELECT counters->'providerQuota'->>'resets_at' AS resets_at FROM research_ingest_runs WHERE id=$1",
    [runId],
  );
  return rows[0]?.resets_at ?? null;
}

/**
 * Quiescent and out of maintenance, waiting up to an hour (another operator may be working).
 * This is separate from the startup wait behind a plain full import, which has no deadline.
 */
async function admissionClear(id: string): Promise<string | null> {
  const deadline = Date.now() + 3600_000;
  for (;;) {
    const control = await inspectControl(getDb());
    const blocked = control.maintenance.maintenance
      ? `maintenance is on (${control.maintenance.reason ?? "no reason"})`
      : !control.quiescent
        ? "another ingestion worker, source lock or script is active"
        : null;
    if (!blocked) return null;
    if (Date.now() > deadline) return blocked;
    if (!(await waitUntil(id, Date.now() + 60_000)))
      return lockLost ? `halted: ${haltReason}` : "stop requested";
  }
}

/** Run one supervised import in the foreground; the last JSON line is its terminal result. */
async function superviseWatch(q: QueueState, entry: QueueEntry, args: string[], log: string) {
  const out = await open(log, "a", 0o600);
  const child = spawn(process.execPath, ["--import", "tsx", SUPERVISE, "watch", "--", ...args], {
    cwd: PACKAGE,
    stdio: ["ignore", "pipe", out.fd],
    env: childEnv({ [IMPORT_QUEUE_ENV]: q.id }),
  });
  let result: Record<string, unknown> | null = null;
  // `stop --now` may arrive before the job id is known: forward it once the id is.
  let forwarded = false;
  const jobsBefore = entry.jobs.length;
  let lastBeat = Date.now();
  const forward = setInterval(() => {
    void (async () => {
      // A worker stopping after losing its lock is still alive: keep its state fresh so
      // reconciliation does not treat it as dead while the import winds down.
      if (lockLost && Date.now() - lastBeat > 60_000) {
        lastBeat = Date.now();
        q.message = `Stopping: ${haltReason}`;
        await saveQueue(q).catch(() => undefined);
      }
      // Only the job this launch created (earlier attempts' jobs are terminal).
      const job = entry.jobs.length > jobsBefore ? entry.jobs.at(-1) : undefined;
      if (forwarded || !job || !(lockLost || (await stopNowRequested(q.id)))) return;
      // Marked forwarded only once written: a failed write is retried on the next tick.
      await writeFile(jobPath(job, "stop.request"), new Date().toISOString(), { mode: 0o600 });
      forwarded = true;
    })().catch(() => undefined);
  }, 5000);
  const exited = new Promise<number | null>((resolve) => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    child.once("exit", resolve);
    // A failed spawn (EAGAIN, EMFILE…) may never emit "exit": record it as a failed launch.
    child.once("error", (error) => {
      console.error("Supervisor launch failed:", error);
      resolve(null);
    });
  });
  let completed = false;
  let code: number | null = null;
  try {
    const lines = createInterface({ input: child.stdout! });
    for await (const line of lines) {
      await out.write(`${line}\n`).catch(() => undefined);
      let value: Record<string, unknown> | null = null;
      try {
        value = JSON.parse(line);
      } catch {
        continue; // Non-JSON output is kept in the log only.
      }
      if (value?.event === "ingestion.started" && typeof value.job_id === "string") {
        entry.jobs.push(value.job_id);
        // A failed state write must not abandon the running import.
        await saveQueue(q).catch((error) => console.error("Queue state write failed:", error));
      } else if (value && typeof value === "object" && "outcome" in value) result = value;
    }
    completed = true; // stdout closed: the supervisor has finished
  } finally {
    // Whatever happened above, never leave the supervised import running unsupervised: ask it
    // to stop gracefully (the supervisor handles SIGTERM) and wait for it before returning,
    // so the queue lock is released only after the child has exited.
    if (!completed && child.exitCode === null && child.signalCode === null) {
      const job = entry.jobs.length > jobsBefore ? entry.jobs.at(-1) : undefined;
      if (job)
        await writeFile(jobPath(job, "stop.request"), new Date().toISOString(), { mode: 0o600 }).catch(
          () => undefined,
        );
      child.kill("SIGTERM");
    }
    code = await exited;
    clearInterval(forward);
    await out.close().catch(() => undefined);
  }
  return { code, result };
}

/** What to do after one supervised import. Pure, so the advancement rules are testable. */
export function classifyResult(r: {
  outcome: string;
  stopReason?: string;
  /** The run's stored status, when the supervisor could read it. */
  runStatus?: string;
  coverage: string | null;
  runId: string | null;
  quickQuotaPauses: number;
}):
  | { action: "advance" }
  | { action: "wait_quota" }
  | { action: "stopped"; reason: string }
  | { action: "attention"; reason: string } {
  if (r.outcome === "succeeded")
    return r.coverage === "complete"
      ? { action: "advance" }
      : {
          action: "attention",
          reason: `Run succeeded but file coverage is ${r.coverage}; inspect before advancing`,
        };
  if (r.outcome === "waiting_budget" && r.stopReason === "provider_daily_quota" && r.runId)
    return r.quickQuotaPauses >= 2
      ? {
          action: "attention",
          reason: "Daily geocoding quota was exhausted again right after resuming; check ingest:quota",
        }
      : { action: "wait_quota" };
  // A pause someone asked for (ingest:pause, ingest:control stop, maintenance, a signal the
  // worker handled) is not a failure: the run kept its checkpoints, so the queue stops and
  // `resume` continues the same run. Any other pause (a --stop-after, the run's own provider
  // caps) still needs a decision.
  if (
    r.outcome === "paused" &&
    r.runStatus === "paused" &&
    r.runId &&
    isInterruptionStopReason(r.stopReason)
  )
    return {
      action: "stopped",
      reason: `Paused on request (${r.stopReason}); run ${r.runId} resumes from its checkpoints`,
    };
  return {
    action: "attention",
    reason:
      `Import ended as ${r.outcome}` +
      (r.stopReason ? ` (${r.stopReason})` : "") +
      "; diagnose it before resuming (no automatic retry)",
  };
}

export async function runQueue(id: string) {
  // A signalled worker stops its current import gracefully instead of dying under it (the
  // default exit would skip cleanup and leave the supervised import running untracked).
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.on(signal, () => {
      if (lockLost) process.exit(signal === "SIGINT" ? 130 : 143);
      lockLost = true;
      haltReason = `the queue worker received ${signal}`;
    });
  // Presence: one live queue worker at a time anywhere, visible while it waits or runs.
  const presence = await dedicatedClient(`import-queue:${id}`, () => {
    lockLost = true;
  });
  let present = false;
  try {
    present = !!(
      await presence.query("SELECT pg_try_advisory_lock($1, $2) AS ok", [
        INGEST_LOCK_NAMESPACE,
        IMPORT_QUEUE_PRESENCE_LOCK,
      ])
    ).rows[0]?.ok;
  } catch (error) {
    // Ending the session releases anything it may hold.
    await presence.end().catch(() => undefined);
    await closeDb();
    throw error;
  }
  if (!present) {
    await presence.end().catch(() => undefined);
    const holder = await queueLockHolder();
    if (holder !== id) {
      const q = await loadQueue(id).catch(() => null);
      if (q) {
        q.status = "stopped";
        q.message = `Not started: queue ${holder ?? "another"} is already active`;
        await saveQueue(q).catch(() => undefined);
      }
    }
    await closeDb();
    return;
  }
  const endPresence = async () => {
    await presence
      .query("SELECT pg_advisory_unlock($1, $2)", [INGEST_LOCK_NAMESPACE, IMPORT_QUEUE_PRESENCE_LOCK])
      .catch(() => undefined);
    await presence.end().catch(() => undefined);
  };
  // A plain import may still be running (it holds the queue lock shared): wait for it, like
  // the quiescence wait, up to an hour, honouring stop requests.
  let lock: Client | null;
  try {
    lock = await acquireQueueLock(id);
  } catch (error) {
    await endPresence();
    await closeDb();
    throw error;
  }
  // (Presence guarantees no other queue worker; only a plain import can hold the lock now.)
  // Waits as long as the plain import runs (it was admitted first); stop requests end the wait.
  while (!lock && !lockLost && !(await stopRequested(id))) {
    // Heartbeat: a recently updated `queued` state is a live, waiting worker (see reconcileStale).
    try {
      const waiting = await loadQueue(id);
      waiting.message = "Waiting for a running plain import to finish";
      await saveQueue(waiting); // a failed heartbeat write ends the wait and releases presence
    } catch (error) {
      // Never keep presence (or a lock) if the state cannot be read.
      await endPresence();
      await closeDb();
      throw error;
    }
    await sleep(60_000);
    try {
      lock = await acquireQueueLock(id);
    } catch (error) {
      await endPresence();
      await closeDb();
      throw error;
    }
  }
  let q: QueueState;
  try {
    q = await loadQueue(id);
  } catch (error) {
    // Never keep the global lock if the queue state cannot even be read.
    if (lock) {
      await lock
        .query("SELECT pg_advisory_unlock($1, $2)", [INGEST_LOCK_NAMESPACE, IMPORT_QUEUE_LOCK])
        .catch(() => undefined);
      await lock.end().catch(() => undefined);
    }
    await endPresence();
    await closeDb();
    throw error;
  }
  if (!lock) {
    try {
      if (lockLost) {
        q.status = "needs_attention";
        q.message = `Stopped while waiting to start: ${haltReason}; check it, then resume`;
      } else if (await stopRequested(id)) {
        q.status = "stopped";
        q.message = "Stopped by operator request while waiting to start";
      } else {
        q.status = "needs_attention";
        q.message = "The queue lock could not be acquired; check ingest:control list --json, then resume";
      }
      await saveQueue(q);
    } finally {
      await endPresence();
      await closeDb();
    }
    return;
  }
  const log = queuePath(id, "queue.log");
  try {
    q.pid = process.pid;
    q.status = "running";
    q.message = null;
    await saveQueue(q);
    for (let i = 0; i < q.entries.length; i++) {
      const entry = q.entries[i]!;
      let afterReset = false;
      if (["succeeded", "skipped_complete"].includes(entry.status)) continue;
      q.current = i;
      // An interrupted quota wait (entry reset to pending) still waits for its reset.
      if (entry.run_id && entry.resets_at && Date.parse(entry.resets_at) > Date.now()) {
        entry.status = "waiting_quota";
        q.status = "waiting";
        q.message = `${entry.file}: waiting for the geocoding quota reset (${entry.resets_at})`;
        await saveQueue(q);
        if (await waitUntil(id, Date.parse(entry.resets_at))) {
          afterReset = true;
          q.status = "running";
          q.message = null;
        }
      }
      for (;;) {
        if (lockLost || (await stopRequested(id))) {
          entry.status = "stopped";
          q.status = "stopped";
          q.message = lockLost ? `Stopped: ${haltReason}` : "Stopped by operator request";
          return;
        }
        const state = await fileState(entry);
        entry.coverage = state.coverage;
        // A saved run of an older file version can never finish this one: start afresh.
        if (entry.run_id && !(await runMatchesFile(entry.run_id, state.sha, state.extractorVersion))) {
          entry.run_id = null;
          entry.quota_pauses = 0;
          entry.quick_quota_pauses = 0;
        }
        const stop = (reason: string) => {
          entry.status = "needs_attention";
          entry.reason = reason;
          q.status = "needs_attention";
          q.message = `${entry.file}: ${reason}`;
        };
        if (entry.coverage !== "complete") {
          // Stale or excluded inventory metadata stops the queue, with or without a saved run.
          if (entry.coverage === null)
            return stop("The file is not in the inventory: run ingest:inventory --refresh, then resume");
          if (entry.coverage === "changed_since_scan")
            return stop("The capture changed since the last inventory scan: run ingest:inventory --refresh, then resume");
          if (entry.coverage.startsWith("category_"))
            return stop(
              `The inventory classifies this file as ${entry.coverage.slice(9)}: reclassify it or fix the plan, then resume`,
            );
        }
        // A saved run (e.g. kept after an interrupted worker) resumes only if it stopped safely.
        if (entry.run_id && entry.coverage !== "complete") {
          const check = await continuationSafe(
            entry.run_id,
            entry.connectivity_resume_run === entry.run_id,
          );
          if (!check.safe)
            return stop(
              `Run ${entry.run_id} stopped as ${check.detail}; inspect it with ingest:status --run ${entry.run_id} before resuming`,
            );
        }
        if (
          !entry.run_id &&
          state.continuation &&
          (await runMatchesFile(state.continuation, state.sha, state.extractorVersion))
        ) {
          const check = await continuationSafe(state.continuation);
          if (!check.safe)
            return stop(
              `An unfinished run ${state.continuation} exists (${check.detail}); inspect it with ` +
                `ingest:status --run ${state.continuation} before resuming it`,
            );
          entry.run_id = state.continuation;
          // An adopted quota pause waits for its saved reset before resuming.
          const resets = await quotaResetsAt(state.continuation);
          if (resets && Date.parse(resets) > Date.now()) {
            entry.resets_at = new Date(Date.parse(resets) + 120_000).toISOString();
            entry.status = "waiting_quota";
            q.status = "waiting";
            q.message = `${entry.file}: waiting for the geocoding quota reset (${entry.resets_at})`;
            await saveQueue(q);
            if (!(await waitUntil(id, Date.parse(entry.resets_at)))) continue;
            afterReset = true;
            q.status = "running";
            q.message = null;
          }
        }
        // The operator's classification wins over coverage: never count or run it otherwise.
        if (state.action === "review" || state.action === "blocked")
          return stop(
            `The inventory marks this file ${state.action === "review" ? "needs_review" : "not importable"}: set its disposition to import (dashboard file drawer), then resume`,
          );
        // Invalid output, normalization failures or another live execution need diagnosis first,
        // even when a resumable run exists.
        if (state.needsDiagnosis)
          return stop(
            "The inventory requires inspection of this file's earlier output or execution before more " +
              "imports (see the dashboard file drawer or ingest:status); fix it, then resume",
          );
        if (entry.coverage === "complete") {
          if (entry.status === "pending") entry.status = "skipped_complete";
          else entry.status = "succeeded";
          entry.finished_at ??= new Date().toISOString();
          await saveQueue(q);
          break;
        }
        const waitedFrom = Date.now();
        const blocked = await admissionClear(id);
        if (blocked) {
          entry.status = blocked === "stop requested" ? "stopped" : "needs_attention";
          // A lock loss or signal keeps its reason (it is not an ordinary operator stop).
          entry.reason = `Not launched: ${blocked}`;
          q.status = entry.status === "stopped" ? "stopped" : "needs_attention";
          q.message = entry.reason;
          return;
        }
        // After a wait the inventory may have changed: re-check everything before launching.
        if (Date.now() - waitedFrom > 5_000) {
          const again = await fileState(entry);
          if (
            again.coverage !== state.coverage ||
            again.action !== state.action ||
            again.sha !== state.sha ||
            again.extractorVersion !== state.extractorVersion ||
            again.needsDiagnosis !== state.needsDiagnosis
          )
            continue;
        }
        // Resumes keep the run's saved limits (runs this queue started are unlimited anyway).
        // Ready-to-verify output only needs the report/verification stages.
        const args = entry.run_id
          ? ["--resume", entry.run_id]
          : state.verifyArgs
            ? [...state.verifyArgs, "--unlimited"]
            : [entry.file, "--category", entry.category, "--unlimited"];
        // A stop requested while the checks above ran is honoured before anything launches.
        if (lockLost || (await stopRequested(id))) {
          entry.status = "stopped";
          q.status = "stopped";
          q.message = lockLost
            ? `Stopped before launch: ${haltReason}`
            : "Stopped by operator request before the next launch";
          return;
        }
        entry.status = "running";
        entry.started_at ??= new Date().toISOString();
        entry.reason = null;
        entry.connectivity_resume_run = null;
        await saveQueue(q);
        const launched = Date.now();
        const resumedAfterReset = afterReset;
        afterReset = false;
        const { code, result } = await superviseWatch(q, entry, args, log);
        const evidence = (result?.evidence ?? {}) as { stop_reason?: string; status?: string };
        entry.run_id = (result?.run_id as string | undefined) ?? entry.run_id;
        entry.outcome = (result?.outcome as string | undefined) ?? `exit_${code}`;
        if (entry.outcome === "waiting_budget" && evidence.stop_reason === "provider_daily_quota") {
          entry.quota_pauses++;
          // A pause within 5 minutes of launch made no real progress; twice means the quota is
          // being used elsewhere or the reset did not happen as expected.
          // Only a launch right after a quota reset can be a failed reset; discovering the
          // quota on a fresh launch is not counted.
          if (resumedAfterReset)
            entry.quick_quota_pauses =
              Date.now() - launched < 300_000 ? (entry.quick_quota_pauses ?? 0) + 1 : 0;
        }
        if (entry.outcome === "succeeded") {
          const after = await fileState(entry);
          entry.coverage = after.coverage;
          // A reclassification during the run wins over its coverage.
          if (after.action === "review" || after.action === "blocked") {
            stop(`The inventory marked this file ${after.action === "review" ? "needs_review" : "not importable"} during its import; review it, then resume`);
            entry.finished_at = new Date().toISOString();
            return;
          }
        }
        // A confirmed `stop --now` pauses the import (outcome `paused`): record it as a stop.
        // A plain `stop` (after the current file) never masks a real failure.
        if (
          entry.outcome === "paused" &&
          evidence.status === "paused" &&
          !lockLost &&
          (await stopNowRequested(id))
        ) {
          entry.status = "stopped";
          entry.reason = `Stopped by operator request (run ${entry.run_id ?? "unknown"} can be resumed)`;
          q.status = "stopped";
          q.message = `${entry.file}: ${entry.reason}`;
          return;
        }
        const step = classifyResult({
          outcome: entry.outcome,
          stopReason: evidence.stop_reason,
          runStatus: evidence.status,
          coverage: entry.coverage,
          runId: entry.run_id,
          quickQuotaPauses: entry.quick_quota_pauses ?? 0,
        });
        // A requested pause stops the queue without asking for a diagnosis. A worker that
        // is halting after losing its lock keeps that reason.
        if (step.action === "stopped") {
          entry.status = "stopped";
          entry.reason = lockLost ? `Stopped: ${haltReason} (${step.reason})` : step.reason;
          q.status = "stopped";
          q.message = `${entry.file}: ${entry.reason}`;
          return;
        }
        if (step.action === "advance") {
          entry.status = "succeeded";
          entry.finished_at = new Date().toISOString();
          await saveQueue(q);
          break;
        }
        if (step.action === "wait_quota") {
          const resets = await quotaResetsAt(entry.run_id!);
          const until = (resets ? Date.parse(resets) : Date.now() + 3600_000) + 120_000;
          entry.status = "waiting_quota";
          entry.resets_at = new Date(until).toISOString();
          entry.reason = "Daily geocoding quota reached; resuming the same run after the reset";
          q.status = "waiting";
          q.message = `${entry.file}: waiting for the geocoding quota reset (${entry.resets_at})`;
          await saveQueue(q);
          if (!(await waitUntil(id, until))) continue; // the loop top records the stop
          afterReset = true;
          q.status = "running";
          q.message = null;
          continue;
        }
        // A lost connection is not the file's fault: once the database answers again, the
        // same run is resumed from its checkpoints, a limited number of times per file.
        if (entry.outcome !== "succeeded") {
          q.status = "waiting";
          q.message = `${entry.file}: import failed; checking whether it only lost its connection`;
          await saveQueue(q);
          const recovery = await recoverFromConnectivityLoss(id, entry);
          if (recovery === "resume") {
            entry.connectivity_retries = (entry.connectivity_retries ?? 0) + 1;
            entry.connectivity_resume_run = entry.run_id;
            entry.reason = `Connection was lost; resuming run ${entry.run_id} (automatic retry ${entry.connectivity_retries} of ${MAX_CONNECTIVITY_RETRIES})`;
            q.status = "running";
            q.message = null;
            await saveQueue(q);
            continue;
          }
          if (recovery === "interrupted") continue; // the loop top records the stop
        }
        entry.status = "needs_attention";
        entry.reason = step.reason;
        entry.finished_at = new Date().toISOString();
        q.status = "needs_attention";
        q.message = `${entry.file}: ${entry.reason}`;
        return;
      }
    }
    q.current = null;
    q.status = "finished";
    q.message = "Every file finished with verified complete coverage";
  } catch (error) {
    const message = `Queue worker error: ${error instanceof Error ? error.message : String(error)}`;
    const current = q.current !== null ? q.entries[q.current] : null;
    if (current && ["running", "waiting_quota"].includes(current.status)) {
      current.status = "needs_attention";
      current.reason = message;
      current.finished_at = new Date().toISOString();
    }
    q.status = "needs_attention";
    q.message = message;
  } finally {
    try {
      q.pid = null;
      await saveQueue(q);
    } finally {
      // Always free the global lock, even if the state file cannot be written.
      await lock
        .query("SELECT pg_advisory_unlock($1, $2)", [INGEST_LOCK_NAMESPACE, IMPORT_QUEUE_LOCK])
        .catch(() => undefined);
      await lock.end().catch(() => undefined);
      await endPresence();
      await closeDb();
    }
  }
}

/** Active-status queues whose worker is gone (no host holds the lock) become `stopped`. */
export async function reconcileStale(): Promise<QueueState[]> {
  const queues = await listQueues();
  // A `queued` state updated in the last 2 minutes is a worker starting or waiting for a plain
  // import (it heartbeats every minute); the lock holder is the one running worker.
  // (Also covers a worker heartbeating while it shuts down after losing its lock.)
  const starting = (q: QueueState) => Date.now() - Date.parse(q.updated_at) < 120_000;
  // A worker that lost presence but still owns the exclusive queue lock is alive too.
  const holder = (await queueLockHolder()) ?? (await importQueueLockHolder(getDb()));
  const active = queues.filter(
    (q) => ["queued", "running", "waiting"].includes(q.status) && !starting(q) && q.id !== holder,
  );
  if (!active.length) return queues;
  for (const q of active) {
    q.status = "stopped";
    q.message = `Interrupted: its worker${q.pid ? ` (pid ${q.pid} on ${q.host})` : ""} is gone. Resume it with ingest:import-queue resume --queue ${q.id}`;
    q.pid = null;
    for (const e of q.entries) if (["running", "waiting_quota"].includes(e.status)) e.status = "pending";
    await saveQueue(q);
  }
  return queues;
}

/** Serialize start/resume across processes and hosts until the new worker's handshake. */
async function withStartLock<T>(fn: () => Promise<T>): Promise<T> {
  // Losing this session frees the start lock: abort rather than create a queue unserialized.
  const c = await dedicatedClient("import-queue-start", () => {
    console.error("Start lock connection lost: aborting this start/resume");
    process.exit(1);
  });
  try {
    await c.query("SELECT pg_advisory_lock($1, $2)", [INGEST_LOCK_NAMESPACE, IMPORT_QUEUE_START_LOCK]);
    return await fn();
  } finally {
    await c
      .query("SELECT pg_advisory_unlock($1, $2)", [INGEST_LOCK_NAMESPACE, IMPORT_QUEUE_START_LOCK])
      .catch(() => undefined);
    await c.end().catch(() => undefined);
  }
}

/** Wait (up to a minute) until the worker holds the queue lock or has recorded why it did not. */
async function awaitHandshake(id: string): Promise<string> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    // The presence lock makes the worker visible to every host, waiting or running.
    // Presence alone is discovery; success means the worker owns the queue lock (or is
    // confirmed waiting behind a plain import).
    if ((await importQueueLockHolder(getDb())) === id) return "running";
    if ((await queueLockHolder()) === id) {
      const q = await loadQueue(id).catch(() => null);
      if (q?.message?.startsWith("Waiting for a running plain import"))
        return "waiting for a plain import to finish";
    }
    const q = await loadQueue(id).catch(() => null);
    // A queue whose files were all already complete can finish before the first poll.
    if (q?.status === "finished") return "running";
    if (q && !["queued", "running", "waiting"].includes(q.status)) return `${q.status}: ${q.message ?? ""}`;
    await sleep(1000);
  }
  return "starting (no lock yet after a minute; check status)";
}

function spawnWorker(id: string) {
  return (async () => {
    const log = await open(queuePath(id, "worker.log"), "a", 0o600);
    const child = spawn(process.execPath, ["--import", "tsx", SELF, "worker", "--queue", id], {
      cwd: PACKAGE,
      detached: true,
      stdio: ["ignore", log.fd, log.fd],
      env: childEnv(),
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
    } catch (error) {
      // No worker exists: record the failed launch instead of leaving a phantom queued state.
      const q = await loadQueue(id).catch(() => null);
      if (q) {
        q.status = "needs_attention";
        q.message = `Queue worker could not be launched: ${error instanceof Error ? error.message : String(error)}`;
        await saveQueue(q).catch(() => undefined);
      }
      throw error;
    } finally {
      child.unref();
      await log.close();
    }
  })();
}

export function parseEntries(argv: string[]): Array<{ file: string; category: string }> {
  return argv.map((arg) => {
    const at = arg.lastIndexOf("=");
    if (at <= 0) throw new Error(`Expected <file>=<category>, got ${arg}`);
    return { file: arg.slice(0, at), category: arg.slice(at + 1) };
  });
}

function newEntry(e: { file: string; category: string }): QueueEntry {
  if (!e.file.startsWith("data/poi/")) throw new Error(`Capture paths start with data/poi/: ${e.file}`);
  // The code-owned taxonomy: a misspelled category fails now, not days into the queue.
  assertValidCategory(e.category);
  return {
    file: e.file,
    category: e.category,
    status: "pending",
    run_id: null,
    jobs: [],
    quota_pauses: 0,
    started_at: null,
    finished_at: null,
    outcome: null,
    reason: null,
    resets_at: null,
    coverage: null,
  };
}

/** The active queue if there is one, else the most recently created. */
export async function currentQueue(): Promise<QueueState | null> {
  const queues = await listQueues();
  return queues.find((q) => ["queued", "running", "waiting"].includes(q.status)) ?? queues[0] ?? null;
}

/**
 * For displays: the live queue (a remote placeholder when it runs on another host), otherwise
 * the active-or-latest local queue.
 */
export async function activeOrLocalQueue(): Promise<
  QueueState | { id: string; remote: true; status: "running"; message: string; entries: []; updated_at: string }
  | null
> {
  // Presence, or the exclusive lock of a worker shutting down after losing presence.
  const holder = (await queueLockHolder()) ?? (await importQueueLockHolder(getDb()));
  if (holder && !(await listQueues()).some((q) => q.id === holder))
    return {
      id: holder,
      remote: true,
      status: "running",
      message: "Active on another host; its state is on that host",
      entries: [],
      updated_at: new Date().toISOString(),
    };
  return currentQueue();
}

async function latestId(): Promise<string> {
  const queues = await listQueues();
  // The live queue may run on another host, whose state files only that host has. A worker
  // shutting down after losing presence still holds the exclusive queue lock.
  const holder = (await queueLockHolder()) ?? (await importQueueLockHolder(getDb()));
  if (holder) {
    if (queues.some((q) => q.id === holder)) return holder;
    throw new Error(
      `The active import queue ${holder} runs on another host; run this command there (or pass --queue for a local queue)`,
    );
  }
  const latest = await currentQueue();
  if (!latest) throw new Error("No import queue exists");
  return latest.id;
}

function summary(q: QueueState) {
  const icon: Record<EntryStatus, string> = {
    pending: "·",
    running: "▶",
    waiting_quota: "⏸",
    succeeded: "✔",
    skipped_complete: "✔",
    needs_attention: "✖",
    stopped: "■",
  };
  return [
    `Queue ${q.id}: ${q.status}${q.message ? ` — ${q.message}` : ""}`,
    ...q.entries.map(
      (e) =>
        `  ${icon[e.status]} ${e.status.padEnd(16)} ${e.file} (${e.category})` +
        (e.run_id ? ` run ${e.run_id}` : "") +
        (e.resets_at && e.status === "waiting_quota" ? ` until ${e.resets_at}` : "") +
        (e.reason && e.status !== "waiting_quota" ? `\n      ${e.reason}` : ""),
    ),
  ].join("\n");
}

/**
 * Whole-file imports run the checked-out pipeline code against the shared database and keep
 * their state beside it, so they belong to the primary checkout, never a linked worktree.
 */
export function assertPrimaryCheckout(command: string) {
  const here = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  const primary = primaryRoot();
  if (here !== primary)
    throw new Error(
      `ingest:import-queue ${command} must run from the primary checkout (${primary}), not this worktree (${here})`,
    );
}

async function main() {
  const [command = "help", ...rest] = process.argv.slice(2);
  const allowed: Record<string, string[]> = {
    start: ["--plan"],
    status: ["--queue", "--json"],
    stop: ["--queue", "--now"],
    resume: ["--queue"],
    worker: ["--queue"],
    list: [],
  };
  if (allowed[command]) {
    const dash = rest.indexOf("--");
    // Only `start` takes an inline `-- <file>=<category>` tail.
    if (dash >= 0 && command !== "start")
      throw new Error(`${command} takes no "--" arguments (use --queue <id>)`);
    const own = dash >= 0 ? rest.slice(0, dash) : rest;
    for (let i = 0; i < own.length; i++) {
      const arg = own[i]!;
      // Control commands take no positional arguments (a bare id must be --queue <id>).
      if (!arg.startsWith("--")) throw new Error(`Unexpected argument for ${command}: ${arg} (use --queue <id>)`);
      if (!allowed[command]!.includes(arg)) throw new Error(`Unknown option for ${command}: ${arg}`);
      if (["--plan", "--queue"].includes(arg)) i++;
    }
  }
  const flag = (name: string) => {
    const i = rest.indexOf(name);
    if (i < 0) return undefined;
    const value = rest[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
    return value;
  };
  if (command === "worker") return runQueue(flag("--queue")!);
  if (command === "start" || command === "resume") assertPrimaryCheckout(command);
  if (command === "start") {
    let handshake = "";
    const plan = flag("--plan");
    const dash = rest.indexOf("--");
    if (plan && dash >= 0 && rest.slice(dash + 1).length)
      throw new Error("Pass either --plan <file> or inline -- <file>=<category> entries, not both");
    const entries = plan
      ? (JSON.parse(await readFile(resolve(REPO, plan), "utf8")).entries as Array<{ file: string; category: string }>)
      : parseEntries(dash >= 0 ? rest.slice(dash + 1) : []);
    if (!entries.length) throw new Error("No entries: pass --plan <file> or -- <file>=<category> ...");
    // Every capture must exist and match its inventory category now, not be discovered wrong
    // days into the queue (each launch still re-checks for later changes).
    for (const e of entries) {
      const info = await stat(resolve(REPO, e.file)).catch(() => null);
      if (!info?.isFile()) throw new Error(`Not a capture file: ${e.file}`);
      const state = await fileState(e);
      if (state.coverage === null)
        throw new Error(`${e.file} is not in the inventory: run ingest:inventory --refresh first`);
      if (state.coverage.startsWith("category_"))
        throw new Error(`${e.file} is classified as ${state.coverage.slice(9)} in the inventory, not ${e.category}`);
      if (state.coverage === "changed_since_scan")
        throw new Error(`${e.file} changed since the last inventory scan: run ingest:inventory --refresh first`);
      if (state.continuation && (await runMatchesFile(state.continuation, state.sha, state.extractorVersion))) {
        const check = await continuationSafe(state.continuation);
        if (!check.safe)
          throw new Error(
            `${e.file} has an unfinished run ${state.continuation} (${check.detail}): inspect it with ingest:status --run ${state.continuation} first`,
          );
      }
      if (state.needsDiagnosis)
        throw new Error(
          `${e.file} has invalid output, normalization failures or a running/interrupted execution: ` +
            "inspect it (dashboard file drawer or ingest:status) first",
        );
      // Known blockers fail now, not after earlier files have spent provider quota.
      if (state.action === "review" || state.action === "blocked")
        throw new Error(
          `${e.file} is ${state.action === "review" ? "marked needs_review" : "not importable"} in the inventory: ` +
            "set its disposition to import (dashboard file drawer) first",
        );
    }
    const q: QueueState = await withStartLock(async () => {
      const running = (await reconcileStale()).find((q) => ["queued", "running", "waiting"].includes(q.status));
      if (running) throw new Error(`Queue ${running.id} is already ${running.status}; stop it first`);
      if (await queueLockHeld())
        throw new Error("An import queue worker is running on another host; stop it first");
      const q: QueueState = {
        id: randomUUID(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        host: hostname(),
        pid: null,
        status: "queued",
        message: null,
        current: null,
        entries: entries.map(newEntry),
      };
      await mkdir(join(QUEUES, q.id), { recursive: true, mode: 0o700 });
      await saveQueue(q);
      await spawnWorker(q.id);
      handshake = await awaitHandshake(q.id);
      return q;
    });
    await closeDb();
    if (!["running", "waiting for a plain import to finish"].includes(handshake)) {
      console.error(`Import queue ${q.id} did not start: ${handshake}`);
      process.exitCode = 1;
      return;
    }
    console.log(
      `Started import queue ${q.id} with ${q.entries.length} file(s): ${handshake}.\n` +
        `Status: pnpm --silent --filter @lib/db-map ingest:import-queue status\n` +
        `Stop after the current file: pnpm --silent --filter @lib/db-map ingest:import-queue stop`,
    );
    return;
  }
  if (command === "resume") {
    let handshake = "";
    const resumedAt = Date.now();
    const q = await withStartLock(async () => {
      const all = await reconcileStale();
      const q = await loadQueue(flag("--queue") ?? (await latestId()));
      if (["queued", "running", "waiting"].includes(q.status))
        throw new Error(`Queue ${q.id} is already ${q.status}`);
      const other = all.find((x) => x.id !== q.id && ["queued", "running", "waiting"].includes(x.status));
      if (other) throw new Error(`Queue ${other.id} is already ${other.status}; stop it first`);
      if (await queueLockHeld()) throw new Error("An import queue worker is running; stop it first");
      // Only requests older than this resume are cleared; one written meanwhile is kept.
      for (const r of await stopRequests(q.id))
        if (r.at < resumedAt) await rm(queuePath(q.id, r.file), { force: true });
      for (const e of q.entries)
        if (["stopped", "needs_attention"].includes(e.status)) {
          e.status = "pending";
          e.reason = null;
          e.outcome = null;
          e.finished_at = null;
          // A quota deadline still in the future is kept, so the resumed entry waits for it.
          if (!e.resets_at || Date.parse(e.resets_at) <= Date.now()) e.resets_at = null;
        }
      q.status = "queued";
      q.message = null;
      await saveQueue(q);
      await spawnWorker(q.id);
      handshake = await awaitHandshake(q.id);
      return q;
    });
    await closeDb();
    if (!["running", "waiting for a plain import to finish"].includes(handshake)) {
      console.error(`Import queue ${q.id} did not resume: ${handshake}`);
      process.exitCode = 1;
      return;
    }
    console.log(
      `Resumed import queue ${q.id} (${handshake}); finished files are skipped, unfinished runs resume.`,
    );
    return;
  }
  if (command === "list") {
    await reconcileStale().catch(() => undefined);
    await closeDb();
    for (const q of await listQueues())
      console.log(`${q.id} ${q.status.padEnd(15)} ${q.created_at} ${q.entries.length} file(s)`);
    return;
  }
  if (command === "status") {
    await reconcileStale().catch(() => undefined);
    await closeDb();
    const q = await loadQueue(flag("--queue") ?? (await latestId()));
    console.log(rest.includes("--json") ? JSON.stringify(q, null, 2) : summary(q));
    return;
  }
  if (command === "stop") {
    // Written straight to the queue's files (an explicit --queue needs no database session);
    // a concurrent resume keeps any stop request newer than its own start.
    {
    const q = await loadQueue(flag("--queue") ?? (await latestId()));
    const now = rest.includes("--now");
    await writeStopRequest(q.id, now ? "now" : "next");
    const current = q.current !== null ? q.entries[q.current] : null;
    const job = current?.status === "running" ? current.jobs.at(-1) : undefined;
    if (now && job) {
      await writeFile(jobPath(job, "stop.request"), new Date().toISOString(), { mode: 0o600 });
      console.log(`Stop requested for queue ${q.id} and its current job ${job} (graceful).`);
    } else
      console.log(
        now
          ? `Stop requested for queue ${q.id}; its current import is stopped gracefully as soon as it starts.`
          : `Stop requested for queue ${q.id}; it stops before the next launch.`,
      );
    }
    await closeDb();
    return;
  }
  const usage =
    "Usage: ingest:import-queue start --plan <plan.json> | start -- <file>=<category> ...\n" +
    "       ingest:import-queue status [--queue <id>] [--json] | list | stop [--queue <id>] [--now]\n" +
    "       ingest:import-queue resume [--queue <id>]";
  if (!["help", "--help", "-h"].includes(command)) {
    console.error(`Unknown command: ${command}\n${usage}`);
    process.exitCode = 1;
    return;
  }
  console.log(usage);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main()
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    })
    // Every command outcome closes the pool (the worker closes it itself).
    .finally(() => closeDb());
