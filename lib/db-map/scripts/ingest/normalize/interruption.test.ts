import { test, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  callNormalizer,
  discardUnsentRequest,
  releaseInterruptedNormalization,
} from "./runner.js";
import { ingestConfig, readLlmConfig } from "../config.js";
import { withAttemptContext, type Execution } from "../execution.js";
import { IngestInterrupted, interruption } from "../interruption.js";
import { LlmError } from "../providers/llm.js";

const originalFetch = globalThis.fetch,
  originalConfig = { ...ingestConfig.llm },
  originalKey = process.env.FIREWORKS_API_KEY;
let queries: { sql: string; args: unknown[] }[], fetches: number;
const db = {
  query: async (sql: string, args: unknown[] = []) => {
    queries.push({ sql, args });
    return { rows: [], rowCount: 1 };
  },
} as unknown as Pool;
const row = {
  id: "fixture",
  active_observation_id: "observation",
} as Parameters<typeof callNormalizer>[1];
beforeEach(() => {
  Object.assign(ingestConfig.llm, readLlmConfig({}));
  process.env.FIREWORKS_API_KEY = "fixture";
  queries = [];
  fetches = 0;
  globalThis.fetch = async () => {
    fetches++;
    throw new Error("Unmocked inference is forbidden");
  };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.assign(ingestConfig.llm, originalConfig);
  if (originalKey === undefined) delete process.env.FIREWORKS_API_KEY;
  else process.env.FIREWORKS_API_KEY = originalKey;
});
const wrote = (pattern: RegExp) => queries.filter((q) => pattern.test(q.sql));

/** A managed attempt whose execution has stopped admitting provider calls. */
function stoppedAttempt() {
  const execution = {
    id: randomUUID(),
    db,
    stopped: true,
    stopReason: "pause_requested",
    abortController: new AbortController(),
    check() {},
  } as unknown as Execution;
  return {
    runId: randomUUID(),
    attemptId: randomUUID(),
    execution,
    stage: "normalize",
  };
}

test("a normalization request refused while pausing is never sent and leaves no failed request", async () => {
  await assert.rejects(
    withAttemptContext(stoppedAttempt(), () =>
      callNormalizer(db, row, "hash", "generic", "v1", {}),
    ),
    (error) => interruption(error) === "stopped",
  );
  assert.equal(fetches, 0);
  const inserted = wrote(/INSERT INTO research_normalization_requests/);
  assert.equal(inserted.length, 1);
  const removed = wrote(/DELETE FROM research_normalization_requests/);
  assert.equal(removed.length, 1);
  assert.equal(removed[0]!.args[0], inserted[0]!.args[0]);
  // No audit row says the request failed.
  assert.equal(wrote(/UPDATE research_normalization_requests/).length, 0);
});

test("only a request that was never sent is discarded", async () => {
  assert.equal(await discardUnsentRequest(db, "request", new IngestInterrupted()), true);
  assert.equal(queries.length, 1);
  assert.match(queries[0]!.sql, /status = 'started'/);
  queries = [];
  for (const sent of [
    new LlmError("Rate limited", true, 429),
    new LlmError("Completion truncated", false),
    new Error("This operation was aborted"),
  ])
    assert.equal(await discardUnsentRequest(db, "request", sent), false);
  assert.equal(queries.length, 0);
});

test("a request row that cannot be removed does not turn the interruption into a failure", async () => {
  const down = {
    query: async () => {
      throw new Error("Connection terminated unexpectedly");
    },
  } as unknown as Pool;
  // The caller rethrows the interruption itself, never the cleanup's database error.
  assert.equal(await discardUnsentRequest(down, "request", new IngestInterrupted()), true);
});

test("an interrupted record keeps its normalization state and gets its job attempt back", async () => {
  const aborted = new AbortController();
  aborted.abort(new Error("heartbeat failed"));
  for (const [error, signal] of [
    [new IngestInterrupted(), undefined],
    [new Error("fetch failed"), aborted.signal],
  ] as Array<[Error, AbortSignal | undefined]>) {
    queries = [];
    assert.equal(await releaseInterruptedNormalization(db, "job", error, signal), true);
    assert.equal(queries.length, 1);
    assert.match(queries[0]!.sql, /UPDATE research_pipeline_jobs SET status='pending'/);
    assert.match(queries[0]!.sql, /attempts=GREATEST\(attempts-1,0\)/);
    // The caller rethrows before its failure bookkeeping, so the record is never marked.
    assert.equal(wrote(/normalization_state/).length, 0);
  }
  // A real failure is left to the failure path.
  queries = [];
  assert.equal(
    await releaseInterruptedNormalization(db, "job", new LlmError("Completion truncated", false)),
    false,
  );
  assert.equal(queries.length, 0);
});

test("a job that cannot be released after an abort does not hide the interruption", async () => {
  const aborted = new AbortController();
  aborted.abort(new Error("database lost"));
  const down = {
    query: async () => {
      throw new Error("Connection terminated unexpectedly");
    },
  } as unknown as Pool;
  assert.equal(
    await releaseInterruptedNormalization(down, "job", new Error("fetch failed"), aborted.signal),
    true,
  );
});
