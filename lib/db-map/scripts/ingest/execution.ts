import { providerGuard } from "./provider-guard.js";
import { appendFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import { hostname } from "node:os";
import type { Pool, PoolClient } from "pg";
import { admitWorker } from "../../sql/ingestion-control.js";
import { ProviderRecovery } from "./provider-recovery.js";
import { labelDatabaseConnection } from "./database-telemetry.js";
import {
  hostInstallationId,
  processStartIdentity,
} from "./host-installation.js";
import {
  fenceTask,
  finishTask,
  type TaskClaim,
} from "../../sql/ingestion-tasks.js";
import { interruption, isInterruptionStopReason } from "./interruption.js";

export type Outcome =
  | "succeeded"
  | "reused"
  | "skipped"
  | "blocked"
  | "waiting_budget"
  | "paused";
export interface AttemptResult {
  status: Outcome;
  [key: string]: unknown;
}
const context = new AsyncLocalStorage<{
  runId: string;
  attemptId: string;
  execution: Execution;
  claim?: TaskClaim;
  stage: string;
  committed?: boolean;
  databaseMs?: number;
  databaseQueries?: number;
  providerMs?: number;
  providerQueueMs?: number;
  activationMs?: number;
}>();
export const currentAttempt = () => context.getStore();
export const withAttemptContext = <T>(
  ctx: NonNullable<ReturnType<typeof currentAttempt>>,
  fn: () => Promise<T>,
) => context.run(ctx, fn);
/** Artifact activation, checkpoint and task eligibility share one commit. */
export async function artifactTransaction<T>(
  db: Pool,
  fn: (client: PoolClient) => Promise<{ value: T; output: AttemptResult }>,
) {
  const ctx = currentAttempt();
  const started = performance.now();
  ctx?.execution.check();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    if (ctx?.claim) await fenceTask(client, ctx.claim);
    const result = await fn(client);
    if (ctx?.claim)
      await finishTask(client, ctx.claim, ctx.attemptId, result.output);
    await client.query("COMMIT");
    if (ctx?.claim) ctx.committed = true;
    if (ctx)
      ctx.activationMs = (ctx.activationMs ?? 0) + performance.now() - started;
    return result.value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * A transaction fenced by the current task claim that does not complete the task: for
 * preparatory writes (retiring a membership before a rematch, clearing a rejected point)
 * whose task finishes later. A stale claim aborts before anything is written.
 */
export async function fencedTransaction<T>(
  db: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const ctx = currentAttempt();
  ctx?.execution.check();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    if (ctx?.claim) await fenceTask(client, ctx.claim);
    const value = await fn(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export const errorDetails = (error: unknown) => ({
  name: error instanceof Error ? error.name : "Error",
  message: error instanceof Error ? error.message : String(error),
  stack: error instanceof Error ? error.stack : undefined,
  code: (error as { code?: string })?.code,
  status: (error as { status?: number })?.status,
  retryable: (error as { retryable?: boolean })?.retryable,
  retryAfterMs: (error as { retryAfterMs?: number })?.retryAfterMs,
  reason: (error as { reason?: string })?.reason,
  database: (error as { database?: unknown })?.database,
  provider_call: (error as { provider_call?: unknown })?.provider_call,
  provider_error: (error as { provider_error?: unknown })?.provider_error,
  cause:
    error instanceof Error && error.cause instanceof Error
      ? {
          message: error.cause.message,
          name: error.cause.name,
          code: (error.cause as { code?: string }).code,
          status: (error.cause as { status?: number }).status,
        }
      : undefined,
});

/**
 * Whether one failed heartbeat may be retried at the next beat instead of ending the run.
 * Only a cancelled statement qualifies (PostgreSQL 57014: the 10 s statement timeout on a
 * busy database): the lock connection, and so the source lock, is intact. Any other error,
 * or a second timeout in a row, stops the run as before.
 */
export function heartbeatFailureTolerated(
  error: unknown,
  consecutiveFailures: number,
) {
  return (
    consecutiveFailures < 2 && (error as { code?: string })?.code === "57014"
  );
}

/** Session lock is held for the entire invocation, including provider calls. */
export async function lockSource(
  db: Pool,
  source: string,
): Promise<PoolClient> {
  const lock = await db.connect();
  labelDatabaseConnection(db, lock, "source_lock");
  try {
    await lock.query("SET statement_timeout = '10s'");
    await lock.query("BEGIN");
    await admitWorker(lock);
    const { rows } = await lock.query(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 91831)) AS locked",
      [source],
    );
    if (!rows[0]?.locked)
      throw new Error(`Another managed ingestion owns source ${source}`);
    await lock.query("COMMIT");
    return lock;
  } catch (error) {
    lock.release(true);
    throw error;
  }
}

export class Execution {
  readonly abortController = new AbortController();
  stopped = false;
  stopReason = "";
  private timer?: NodeJS.Timeout;
  private pulse: Promise<void> = Promise.resolve();
  private heartbeatError?: unknown;
  private signals = 0;
  private completed = new Map<string, Map<string, AttemptResult>>();
  private closed = false;
  private outcome?: { status: string; reason: string };
  readonly logPath: string;
  private onSignal = (signal: string) => {
    this.journal("signal", { signal });
    this.stopped = true;
    this.stopReason = signal;
    console.warn(
      `${signal}: stopping after the current record; resume run ${this.runId}`,
    );
    if (++this.signals > 1) process.exit(signal === "SIGINT" ? 130 : 143);
  };
  constructor(
    readonly db: Pool,
    readonly runId: string,
    readonly id: string,
    private lock: PoolClient,
    private readonly providerRecovery = new ProviderRecovery(),
  ) {
    const directory = fileURLToPath(
      new URL("../../.ingest-logs/", import.meta.url),
    );
    this.logPath = `${directory}${runId}-${id}.jsonl`;
    try {
      mkdirSync(directory, { recursive: true });
    } catch (error) {
      console.warn(
        "Could not create local ingest journal:",
        errorDetails(error).message,
      );
    }
    this.journal("execution_started", { host: hostname(), pid: process.pid });
  }
  journal(event: string, details: unknown) {
    try {
      appendFileSync(
        this.logPath,
        JSON.stringify({
          at: new Date().toISOString(),
          run_id: this.runId,
          execution_id: this.id,
          event,
          details,
        }) + "\n",
      );
    } catch (error) {
      console.warn(
        "Could not write local ingest journal:",
        errorDetails(error).message,
      );
    }
  }
  /** Raw unusable model output stays in the private ignored execution journal. */
  recordProviderOutputFailure(details: {
    operation: string;
    pass: number;
    provider_call_id?: string;
    content: string;
    finish_reason: string | null;
    error: string;
  }) {
    this.journal("provider_output_invalid", details);
  }
  /** No URLs, request bodies, SQL or credentials; survives database bookkeeping failure. */
  recordProviderLifecycle(details: Record<string, unknown>) {
    this.journal("provider_lifecycle", details);
  }

  static async start(
    db: Pool,
    runId: string,
    options: unknown,
    lock: PoolClient,
  ): Promise<Execution> {
    let executionId: string;
    await lock.query("BEGIN");
    try {
      // Owning the source session lock proves no other managed execution can still run it.
      await lock.query(
        `UPDATE research_ingest_attempts SET status='interrupted', finished_at=now(),
      error=jsonb_build_object('message','Previous execution lost its source lock; exact termination cause unknown')
      WHERE run_id=$1 AND status='running'`,
        [runId],
      );
      await lock.query(
        `UPDATE research_ingest_executions SET status='interrupted', finished_at=now(),
      stop_reason='source_lock_recovered' WHERE run_id=$1 AND status='running'`,
        [runId],
      );
      const { rows } = await lock.query(
        `INSERT INTO research_ingest_executions(run_id,host,pid,options,host_id,process_start)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
        [
          runId,
          hostname(),
          process.pid,
          JSON.stringify(options),
          hostInstallationId(),
          processStartIdentity(),
        ],
      );
      await lock.query(
        `UPDATE research_ingest_runs SET status='running', stop_requested=false,
      stop_reason=NULL, fatal_error=NULL, completed_at=NULL, stopped_at=NULL, verified_at=NULL, heartbeat_at=now()
      WHERE id=$1`,
        [runId],
      );
      executionId = rows[0].id;
      await lock.query("COMMIT");
    } catch (error) {
      await lock.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    const execution = new Execution(db, runId, executionId, lock);
    // Losing this connection means the source lock is gone: never continue writing unlocked.
    lock.on("error", (error) => {
      const details = errorDetails(error);
      execution.abortController.abort(error);
      execution.journal("source_lock_lost", details);
      console.error(
        "Ingestion source lock lost; exiting for recovery",
        details,
      );
      process.exit(1);
    });
    let heartbeatFailures = 0;
    execution.timer = setInterval(() => {
      execution.pulse = execution.pulse
        .then(async () => {
          await execution.heartbeat();
          heartbeatFailures = 0;
        })
        .catch((error) => {
          if (heartbeatFailureTolerated(error, ++heartbeatFailures)) {
            execution.journal("heartbeat_retry", errorDetails(error));
            return;
          }
          execution.journal("heartbeat_failed", errorDetails(error));
          // The first loss is the cause; later beats still queued must not replace it.
          execution.heartbeatError ??= error;
          execution.abortController.abort(error);
          execution.stopped = true;
          execution.stopReason = "heartbeat_failed";
        });
    }, 5000);
    execution.timer.unref();
    process.on("SIGINT", execution.onSignal);
    process.on("SIGTERM", execution.onSignal);
    // A detached supervisor receives identity directly, without parsing logs or polling the DB.
    if (process.send && process.connected) {
      process.send(
        { type: "ingest.execution", run_id: runId, execution_id: executionId },
        () => {
          // Supervisor disconnection must not crash a checkpointed worker.
        },
      );
    }
    return execution;
  }
  async heartbeat() {
    const { rows } = await this.lock.query(
      `UPDATE research_ingest_runs SET heartbeat_at=now()
      WHERE id=$1 RETURNING stop_requested OR
        (SELECT maintenance FROM research_ingest_control WHERE singleton) AS stop_requested`,
      [this.runId],
    );
    await this.lock.query(
      "UPDATE research_ingest_executions SET heartbeat_at=now() WHERE id=$1",
      [this.id],
    );
    if (rows[0]?.stop_requested) {
      this.stopped = true;
      this.stopReason ||= "pause_requested";
    }
  }
  check() {
    if (this.heartbeatError) throw this.heartbeatError;
  }

  /** One durable append per reused record, inserted together without re-running its stage. */
  async reuseBatch(
    stage: string,
    items: Array<{ input: Record<string, unknown>; output: AttemptResult }>,
  ) {
    this.check();
    if (!items.length) return 0;
    this.journal("reuse_batch_start", { stage, count: items.length });
    const { rowCount } = await this.db.query(
      `INSERT INTO research_ingest_attempts(run_id,execution_id,stage,target_key,research_poi_id,source_record_id,input,output,status,finished_at)
      SELECT $1,$2,$3,x.input->>'source_record_id',(x.input->>'research_poi_id')::uuid,
        x.input->>'source_record_id',x.input,x.output,x.output->>'status',clock_timestamp()
      FROM jsonb_to_recordset($4::jsonb) x(input jsonb,output jsonb)
      JOIN research_ingest_run_items i ON i.run_id=$1 AND i.source_record_id=x.input->>'source_record_id'
      JOIN research_pois rp ON rp.id=i.research_poi_id AND rp.active_observation_id=i.observation_id AND rp.retired_at IS NULL
      WHERE ($3 <> 'normalize' OR (rp.active_normalization_id::text=x.output->>'normalization_id'
        AND rp.normalization_state IN ('active','degraded','rejected')))`,
      [this.runId, this.id, stage, JSON.stringify(items)],
    );
    this.completed.delete(stage);
    this.journal("reuse_batch_finished", { stage, count: rowCount });
    return rowCount ?? 0;
  }

  async attempt(
    stage: string,
    target: string,
    input: Record<string, unknown>,
    fn: () => Promise<AttemptResult>,
    reuse = true,
    canReuse?: (result: AttemptResult) => Promise<boolean>,
    claim?: TaskClaim,
  ): Promise<AttemptResult> {
    const attempt = () =>
      this.attemptOnce(stage, target, input, fn, reuse, canReuse, claim);
    if (
      !["normalize", "geocode", "embed", "match", "canonical"].includes(stage)
    )
      return attempt();
    return this.providerRecovery.run({
      attempt,
      stopped: () => {
        this.check();
        return this.stopped;
      },
      paused: () => ({ status: "paused", reason: this.stopReason }),
      resultStatus: (result) => result.status,
      event: async (event) => {
        const details = {
          ...event,
          stage,
          target,
          executionId: this.id,
          at: new Date().toISOString(),
        };
        this.journal("provider_recovery", details);
        await this.db.query(
          `UPDATE research_ingest_runs SET counters=jsonb_set(COALESCE(counters,'{}'::jsonb),
            '{providerRecovery}',$2::jsonb) WHERE id=$1`,
          [this.runId, JSON.stringify(details)],
        );
        console.log(
          `provider recovery ${event.state}: ${stage} ${target}; retry=${event.retry}; execution_retries=${event.executionRetries}${event.retryAt ? `; retry_at=${event.retryAt}` : ""}${event.reason ? `; reason=${event.reason}` : ""}`,
        );
      },
    });
  }

  private async attemptOnce(
    stage: string,
    target: string,
    input: Record<string, unknown>,
    fn: () => Promise<AttemptResult>,
    reuse = true,
    canReuse?: (result: AttemptResult) => Promise<boolean>,
    claim?: TaskClaim,
  ): Promise<AttemptResult> {
    this.check();
    if (reuse && !claim) {
      if (!this.completed.has(stage)) {
        const { rows } = await this.db.query(
          `SELECT * FROM (SELECT DISTINCT ON(target_key) target_key,status,output
          FROM research_ingest_attempts WHERE run_id=$1 AND stage=$2 ORDER BY target_key,started_at DESC,id DESC) latest
          WHERE status IN ('succeeded','reused','skipped')`,
          [this.runId, stage],
        );
        this.completed.set(
          stage,
          new Map(rows.map((row) => [row.target_key, row.output])),
        );
      }
      const result = this.completed.get(stage)?.get(target);
      if (result && (!canReuse || (await canReuse(result)))) return result;
    }
    this.journal("attempt_start", { stage, target, input });
    const { rows } = await this.db.query(
      `INSERT INTO research_ingest_attempts
      (run_id,execution_id,stage,target_key,research_poi_id,source_record_id,input)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [
        this.runId,
        this.id,
        stage,
        target,
        input.research_poi_id ?? null,
        input.source_record_id ?? null,
        JSON.stringify(input),
      ],
    );
    const id = rows[0].id;
    if (claim)
      await this.db.query(
        `UPDATE research_ingest_tasks SET attempt_id=$6 WHERE run_id=$1 AND source_record_id=$2 AND stage=$3 AND claim_token=$4 AND execution_id=$5`,
        [
          claim.run_id,
          claim.source_record_id,
          claim.stage,
          claim.claim_token,
          claim.execution_id,
          id,
        ],
      );
    if (!claim)
      await this.db.query(
        "UPDATE research_ingest_runs SET current_stage=$2 WHERE id=$1",
        [this.runId, stage],
      );
    const ctx: NonNullable<ReturnType<typeof currentAttempt>> = {
      runId: this.runId,
      attemptId: id,
      execution: this,
      stage,
      claim,
      committed: false,
    };
    try {
      const result = await context.run(ctx, fn);
      result.metrics = {
        database_ms: Math.round(ctx.databaseMs ?? 0),
        database_queries: ctx.databaseQueries ?? 0,
        provider_ms: Math.round(ctx.providerMs ?? 0),
        provider_queue_ms: Math.round(ctx.providerQueueMs ?? 0),
        activation_ms: Math.round(ctx.activationMs ?? 0),
      };
      this.journal("attempt_result", { id, stage, target, result });
      if (claim && !ctx.committed) {
        const client = await this.db.connect();
        try {
          await client.query("BEGIN");
          await finishTask(client, claim, id, result);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw error;
        } finally {
          client.release();
        }
      } else if (!ctx.committed) {
        await this.db.query(
          `UPDATE research_ingest_attempts SET status=$2,output=$3,finished_at=now() WHERE id=$1 AND status='running'`,
          [id, result.status, JSON.stringify(result)],
        );
      } else {
        await this.db.query(
          `UPDATE research_ingest_attempts SET output=output||$2::jsonb,status=$3 WHERE id=$1`,
          [id, JSON.stringify(result), result.status],
        );
        if (claim)
          await this.db.query(
            `UPDATE research_ingest_tasks SET output=output||$6::jsonb,state=$7 WHERE run_id=$1 AND source_record_id=$2 AND stage=$3 AND claim_token=$4 AND execution_id=$5 AND state IN ('succeeded','reused','skipped')`,
            [
              claim.run_id,
              claim.source_record_id,
              claim.stage,
              claim.claim_token,
              claim.execution_id,
              JSON.stringify(result),
              result.status,
            ],
          );
      }
      if (["succeeded", "reused", "skipped"].includes(result.status))
        this.completed.get(stage)?.set(target, result);
      return result;
    } catch (error) {
      this.completed.get(stage)?.delete(target);
      const interrupted = interruption(error, this.abortController.signal);
      if (interrupted) {
        // The record did not fail: it was refused or cut short because the execution is
        // stopping. No failure row; the caller returns its task to the resumable state.
        const reason =
          this.stopReason ||
          (interrupted === "aborted" ? "execution_aborted" : "stopped");
        this.journal("attempt_interrupted", {
          id,
          stage,
          target,
          interruption: interrupted,
          reason,
          // What a cut-short record threw may be a failure of its own that the abort hid.
          // It is kept here, in the private journal, and shows again when the record is
          // retried on resume; the abort's cause itself is recorded once, on the execution.
          error:
            interrupted === "aborted" &&
            error !== this.abortController.signal.reason
              ? errorDetails(error)
              : undefined,
        });
        await this.db
          .query(
            `UPDATE research_ingest_attempts SET status=$2,output=$3,finished_at=now()
            WHERE id=$1 AND status='running'`,
            [
              id,
              interrupted === "stopped" ? "paused" : "interrupted",
              JSON.stringify({ status: "paused", reason, interruption: interrupted }),
            ],
          )
          // An abort can follow a lost database. The next execution then labels the row
          // interrupted; the error that matters is the one being rethrown.
          .catch((failure) =>
            this.journal("attempt_interruption_unrecorded", errorDetails(failure)),
          );
        throw error;
      }
      this.journal("attempt_failed", {
        id,
        stage,
        target,
        error: errorDetails(error),
      });
      await this.db.query(
        `UPDATE research_ingest_attempts SET status='failed',error=$2,finished_at=now()
        WHERE id=$1 AND status='running'`,
        [id, JSON.stringify(errorDetails(error))],
      );
      throw error;
    }
  }
  /**
   * Stores the terminal status once and returns what was stored, which differs from what
   * was asked when the heartbeat had failed. A later call changes nothing and returns the
   * same outcome, or undefined when the first call could not store it.
   */
  async finish(status: string, reason: string, error?: unknown) {
    if (this.closed) return this.outcome;
    this.closed = true;
    clearInterval(this.timer);
    await this.pulse;
    // A heartbeat that failed for good aborted the execution. A stage can see only the stop
    // flag and return as if it had been paused; the run did not pause, it lost its
    // heartbeat, and must not be stored as a resumable pause. However the loss surfaced, it
    // is stored under one reason. Another failure keeps its own cause; finished work stays
    // finished.
    const guardStop = providerGuard.stopError;
    if (guardStop) {
      // A reconnect starts a new process and clears its failure streak. Keep the manual
      // stop even when a simultaneous heartbeat loss would otherwise trigger a retry.
      status = "failed";
      reason = guardStop.code;
      error = guardStop;
    } else if (
      this.heartbeatError &&
      status !== "succeeded" &&
      (!error || error === this.heartbeatError)
    ) {
      status = "failed";
      reason = "heartbeat_failed";
      error = this.heartbeatError;
    }
    try {
      await this.lock.query("BEGIN");
      if (status === "waiting_budget") {
        // A pause can commit between the last heartbeat and the quota response. Serialize
        // this decision with pauseIngestion so an acknowledged pause cannot auto-resume.
        const { rows } = await this.lock.query(
          "SELECT stop_requested FROM research_ingest_runs WHERE id=$1 FOR UPDATE",
          [this.runId],
        );
        if (isInterruptionStopReason(this.stopReason) || rows[0]?.stop_requested) {
          status = "paused";
          reason = isInterruptionStopReason(this.stopReason) ? this.stopReason : "pause_requested";
        }
      }
      await this.lock.query(
        `UPDATE research_ingest_executions SET status=$2,stop_reason=$3,
        error=$4,finished_at=now(),heartbeat_at=now() WHERE id=$1`,
        [
          this.id,
          status,
          reason,
          error ? JSON.stringify(errorDetails(error)) : null,
        ],
      );
      await this.lock.query(
        `UPDATE research_ingest_runs SET status=$2,stop_reason=$3,
        fatal_error=$4,stopped_at=now(),completed_at=now(),heartbeat_at=now() WHERE id=$1`,
        [
          this.runId,
          status,
          reason,
          error ? errorDetails(error).message : null,
        ],
      );
      await this.lock.query("COMMIT");
      // Only a committed outcome is reported as stored.
      this.outcome = { status, reason };
      this.journal("execution_finished", {
        status,
        reason,
        error: error ? errorDetails(error) : undefined,
      });
    } catch (failure) {
      this.journal("execution_finish_failed", { status, reason, error: errorDetails(failure) });
      await this.lock.query("ROLLBACK").catch(() => undefined);
      throw failure;
    } finally {
      process.off("SIGINT", this.onSignal);
      process.off("SIGTERM", this.onSignal);
      // Destroying the connection releases all its session locks even after an error.
      this.lock.release(true);
    }
    return this.outcome;
  }
}
