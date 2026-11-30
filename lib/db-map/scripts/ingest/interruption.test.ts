import { providerGuard } from "./provider-guard.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { test } from "node:test";
import type { Pool, PoolClient } from "pg";
import { Execution, heartbeatFailureTolerated } from "./execution.js";
import {
  IngestInterrupted,
  INTERRUPTED_CODE,
  interruption,
  isInterruption,
  isInterruptionStopReason,
  pausesRun,
} from "./interruption.js";
import { ProviderLimiter } from "./concurrency.js";
import { LlmError } from "./providers/llm.js";

test("only a refused admission or an aborted execution is an interruption", () => {
  const signal = new AbortController();
  assert.equal(interruption(new IngestInterrupted()), "stopped");
  assert.equal(
    interruption(Object.assign(new Error("Provider admission stopped"), { code: INTERRUPTED_CODE })),
    "stopped",
  );
  // A wrapper keeps the classification of its cause.
  assert.equal(
    interruption(new Error("Normalization did not complete", { cause: new IngestInterrupted() })),
    "stopped",
  );
  for (const failure of [
    new Error("record_id mismatch"),
    new LlmError("Rate limited", true, 429),
    Object.assign(new Error("timeout"), { code: "database_pool_checkout_timeout" }),
    null,
    undefined,
    "ingest_paused",
  ]) {
    assert.equal(interruption(failure), null);
    assert.equal(isInterruption(failure, signal.signal), false);
  }
  // Once the execution has aborted, what an in-flight record throws is collateral.
  signal.abort(new Error("heartbeat failed"));
  assert.equal(interruption(new Error("record_id mismatch"), signal.signal), "aborted");
  assert.equal(interruption(signal.signal.reason, signal.signal), "aborted");
  // A refused admission stays "stopped": nothing was sent for it.
  assert.equal(interruption(new IngestInterrupted(), signal.signal), "stopped");
});

test("a refusal pauses a run only while nothing has aborted the execution", () => {
  const signal = new AbortController();
  assert.equal(pausesRun(new IngestInterrupted(), signal.signal), true);
  assert.equal(pausesRun(new IngestInterrupted()), true);
  // A real failure never pauses a run, before or after an abort.
  assert.equal(pausesRun(new Error("Report exited 1"), signal.signal), false);
  assert.equal(
    pausesRun(Object.assign(new Error("runaway"), { code: "provider_runaway_guard" }), signal.signal),
    false,
  );
  // A lost heartbeat stops admission too. The refusal it causes must not turn the failed
  // run into a pause.
  signal.abort(new Error("heartbeat failed"));
  assert.equal(pausesRun(new IngestInterrupted(), signal.signal), false);
  assert.equal(pausesRun(new Error("Report exited 1"), signal.signal), false);
});

test("the provider limiter's refusal is classified by the shared predicate", async () => {
  const limiter = new ProviderLimiter(1);
  let sent = false;
  await assert.rejects(
    limiter.run(
      async () => {
        sent = true;
      },
      () => true,
    ),
    (error) => interruption(error) === "stopped",
  );
  assert.equal(sent, false);
});

test("requested stops are interruptions; budgets, stage targets and failures are not", () => {
  for (const reason of ["pause_requested", "SIGTERM", "SIGINT", "operator_stop", "supervisor_signal"])
    assert.equal(isInterruptionStopReason(reason), true, reason);
  for (const reason of [
    "provider_budget",
    "provider_daily_quota",
    "stop_after_normalize",
    "stage_error",
    "heartbeat_failed",
    "global_stage_failure",
    "operator_reconciled_absent_worker",
    "",
    null,
    undefined,
  ])
    assert.equal(isInterruptionStopReason(reason), false, String(reason));
});

test("one cancelled heartbeat statement is retried; anything else or a second one is not", () => {
  const timeout = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
  assert.equal(heartbeatFailureTolerated(timeout, 1), true);
  assert.equal(heartbeatFailureTolerated(timeout, 2), false);
  // A broken lock connection means the source lock is gone: never continue.
  assert.equal(heartbeatFailureTolerated(new Error("Connection terminated unexpectedly"), 1), false);
  assert.equal(heartbeatFailureTolerated(Object.assign(new Error("reset"), { code: "ECONNRESET" }), 1), false);
});

function execution() {
  const attempts: Array<{ status: string; output?: any; error?: any }> = [];
  const db = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("INSERT INTO research_ingest_attempts")) {
        attempts.push({ status: "running" });
        return { rows: [{ id: String(attempts.length - 1) }] };
      }
      if (sql.includes("SET status='failed'"))
        attempts[Number(params[0])] = { status: "failed", error: JSON.parse(String(params[1])) };
      else if (sql.includes("SET status=$2,output"))
        attempts[Number(params[0])] = {
          status: String(params[1]),
          output: JSON.parse(String(params[2])),
        };
      return { rows: [] };
    },
  } as unknown as Pool;
  const ex = new Execution(db, randomUUID(), randomUUID(), {} as PoolClient);
  return { ex, attempts, cleanup: () => rm(ex.logPath, { force: true }) };
}

test("an interrupted attempt is recorded as paused or interrupted, never as failed", async () => {
  const f = execution();
  try {
    // Refused before anything was sent, as when the run is pausing.
    f.ex.stopped = true;
    f.ex.stopReason = "pause_requested";
    const refused = new IngestInterrupted();
    await assert.rejects(
      f.ex.attempt("report", "run", {}, async () => {
        throw refused;
      }, false),
      (error) => error === refused,
    );
    assert.deepEqual(f.attempts[0], {
      status: "paused",
      output: { status: "paused", reason: "pause_requested", interruption: "stopped" },
    });

    // A real failure is still a failure.
    await assert.rejects(
      f.ex.attempt("report", "run", {}, async () => {
        throw new Error("Report exited 1");
      }, false),
      /Report exited 1/,
    );
    assert.equal(f.attempts[1]!.status, "failed");
    assert.equal(f.attempts[1]!.error.message, "Report exited 1");

    // After the execution aborts, an in-flight record's error is collateral.
    const cause = new Error("heartbeat failed");
    f.ex.stopReason = "heartbeat_failed";
    f.ex.abortController.abort(cause);
    await assert.rejects(
      f.ex.attempt("report", "run", {}, async () => {
        throw cause;
      }, false),
      (error) => error === cause,
    );
    assert.equal(f.attempts[2]!.status, "interrupted");
    assert.equal(f.attempts[2]!.output.interruption, "aborted");
    assert.equal(f.attempts[2]!.output.reason, "heartbeat_failed");

    // What a cut-short record threw by itself is kept in the private journal; the abort's
    // own cause is not repeated on every record.
    await assert.rejects(
      f.ex.attempt("report", "run", {}, async () => {
        throw new Error("record_id mismatch");
      }, false),
      /record_id mismatch/,
    );
    assert.equal(f.attempts[3]!.status, "interrupted");
    const journal = (await readFile(f.ex.logPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.event === "attempt_interrupted");
    assert.deepEqual(
      journal.map((entry) => entry.details.error?.message),
      [undefined, undefined, "record_id mismatch"],
    );
  } finally {
    await f.cleanup();
  }
});

test("a run that lost its heartbeat is never stored as a pause", async () => {
  const finished = async (status: string, reason: string, heartbeat?: Error, error?: Error) => {
    const writes: unknown[][] = [];
    const lock = {
      query: async (_sql: string, params?: unknown[]) => {
        if (params) writes.push(params);
        return { rows: [] };
      },
      release: () => undefined,
    } as unknown as PoolClient;
    const ex = new Execution({} as Pool, randomUUID(), randomUUID(), lock);
    try {
      if (heartbeat) (ex as unknown as { heartbeatError: unknown }).heartbeatError = heartbeat;
      const stored = await ex.finish(status, reason, error);
      // The run row: [id, status, stop_reason, fatal_error]. The caller is told the same.
      assert.deepEqual(stored, { status: writes[1]![1], reason: writes[1]![2] });
      // A second call (the orchestrator's `finally` after its catch) reports the same.
      assert.deepEqual(await ex.finish("paused", "pause_requested"), stored);
      assert.equal(writes.length, 2);
      return writes[1]!.slice(1);
    } finally {
      await rm(ex.logPath, { force: true });
    }
  };
  const lost = new Error("canceling statement due to statement timeout");
  // A stage saw only the stop flag and returned as if the run had been paused.
  assert.deepEqual(await finished("paused", "heartbeat_failed", lost), [
    "failed",
    "heartbeat_failed",
    lost.message,
  ]);
  assert.deepEqual(await finished("waiting_budget", "provider_daily_quota", lost), [
    "failed",
    "heartbeat_failed",
    lost.message,
  ]);
  // The same loss surfacing as a thrown error is stored under the same reason.
  assert.deepEqual(await finished("failed", "stage_error", lost, lost), [
    "failed",
    "heartbeat_failed",
    lost.message,
  ]);
  // A failure already being recorded keeps its own cause; finished work stays finished.
  const stage = new Error("Report exited 1");
  assert.deepEqual(await finished("failed", "stage_error", lost, stage), [
    "failed",
    "stage_error",
    stage.message,
  ]);
  assert.deepEqual(await finished("succeeded", "completed", lost), ["succeeded", "completed", null]);
  // With a healthy heartbeat a pause stays a pause.
  assert.deepEqual(await finished("paused", "pause_requested"), ["paused", "pause_requested", null]);

  providerGuard.reset(1);
  try {
    providerGuard.admit("fireworks").failed();
    assert.deepEqual(await finished("failed", "heartbeat_failed", lost, lost), [
      "failed", "provider_runaway_guard", providerGuard.stopError!.message,
    ]);
  } finally {
    providerGuard.reset();
  }

  // An outcome that could not be stored is not reported as stored.
  const lock = {
    query: async (sql: string) => {
      if (sql.includes("research_ingest_runs")) throw new Error("statement timeout");
      return { rows: [] };
    },
    release: () => undefined,
  } as unknown as PoolClient;
  const ex = new Execution({} as Pool, randomUUID(), randomUUID(), lock);
  try {
    await assert.rejects(ex.finish("failed", "stage_error", stage), /statement timeout/);
    assert.equal(await ex.finish("paused", "pause_requested"), undefined);
  } finally {
    await rm(ex.logPath, { force: true });
  }
});

test("a managed stage refused while pausing leaves a paused attempt, not a failed one", async () => {
  const f = execution();
  try {
    // The stop arrives while the record waits for admission.
    const result = f.ex.attempt("normalize", "record-1", {}, async () => {
      f.ex.stopped = true;
      f.ex.stopReason = "SIGTERM";
      throw new IngestInterrupted();
    });
    await assert.rejects(result, (error) => interruption(error) === "stopped");
    assert.deepEqual(
      f.attempts.map((a) => a.status),
      ["paused"],
    );
  } finally {
    await f.cleanup();
  }
});
