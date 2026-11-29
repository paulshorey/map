import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Pool } from "pg";
import {
  ProviderGuard,
  ProviderRunawayError,
  isProviderRunaway,
  providerGuard,
  readProviderGuardLimits,
} from "./provider-guard.js";
import { errorDetails, withAttemptContext } from "./execution.js";
import { EmbeddingBatcher } from "./embedding-batcher.js";
import { ingestConfig } from "./config.js";
import { isInterruption } from "./interruption.js";
import { embedTexts } from "./providers/jina.js";
import { geocode } from "./providers/locationiq.js";
import { chat, LlmError } from "./providers/llm.js";
import {
  ProviderQuotaExhausted,
  resetProviderQuotaState,
  useProviderQuotaLedger,
} from "./providers/quota.js";
import { isTransientProviderError } from "./provider-recovery.js";
import { recordFailure } from "./record-scheduler.js";
import { failureStopReason } from "./orchestrator.js";
import { connectivityFailure, isConnectivityError } from "./import-queue.js";
import {
  discardUnsentRequest,
  releaseInterruptedNormalization,
} from "./normalize/runner.js";
import { parseArgs as parseGeocodeArgs } from "./geocode.js";
import { parseArgs as parseEmbedArgs } from "./embed.js";

const limits = { failureStreak: 4, repeatedRequest: 2, recordRequests: 3 };
const off = { failureStreak: 0, repeatedRequest: 0, recordRequests: 0 };
const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };
afterEach(() => {
  globalThis.fetch = originalFetch;
  providerGuard.reset();
  resetProviderQuotaState();
  for (const key of ["FIREWORKS_API_KEY", "JINA_API_KEY", "LOCATIONIQ_API_KEY", "LOCATIONIQ_DAILY_LIMIT"])
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
});

/** A claimed record-stage attempt, as the record scheduler creates one. */
const attempt = (record: string, attemptId = `attempt:${record}`) =>
  ({
    runId: "run",
    attemptId,
    execution: { abortController: new AbortController() },
    stage: "match",
    claim: { source_record_id: record },
  }) as never;
/** The same, with the execution database that provider-call telemetry writes to. */
const recordedAttempt = (record: string) =>
  ({
    runId: "run",
    attemptId: `attempt:${record}`,
    execution: {
      id: "execution",
      db: { query: async () => ({ rows: [] }) },
      abortController: new AbortController(),
      stopped: false,
    },
    stage: "embed",
    claim: { source_record_id: record },
  }) as never;
const globalAttempt = {
  runId: "run",
  attemptId: "global",
  execution: { abortController: new AbortController() },
  stage: "consolidate",
} as never;

function trips(fn: () => unknown, rule: string) {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ProviderRunawayError);
    assert.equal(error.rule, rule);
    assert.equal(error.code, "provider_runaway_guard");
    return true;
  });
}

test("a healthy run of any length never trips, even when every request is identical", () => {
  const guard = new ProviderGuard(limits);
  for (let i = 0; i < 1_000; i++) guard.admit("fireworks", [{ request: "same" }]).answered();
  assert.equal(guard.snapshot().failure_streak.fireworks, 0);
});

test("requests that keep failing stop after the limit", () => {
  const guard = new ProviderGuard(limits);
  for (let i = 0; i < 4; i++) guard.admit("fireworks", [{ request: i }]).failed();
  trips(() => guard.admit("fireworks", [{ request: "next" }]), "failure_streak");
});

test("any usable answer resets the failure count: it only grows while nothing works", () => {
  const guard = new ProviderGuard(limits);
  for (let round = 0; round < 50; round++) {
    for (let i = 0; i < 3; i++) guard.admit("locationiq", [{ request: `miss ${round}:${i}` }]).failed();
    guard.admit("locationiq", [{ request: `hit ${round}` }]).answered();
  }
  assert.equal(guard.snapshot().failure_streak.locationiq, 0);
});

test("providers are counted separately, and a request that was never sent counts for nothing", () => {
  const guard = new ProviderGuard(limits);
  for (let i = 0; i < 3; i++) guard.admit("fireworks", [{ request: i }]).failed();
  for (let i = 0; i < 3; i++) guard.admit("jina", [{ request: i }]).failed();
  // Admitted but aborted or refused before sending: the ticket is left unsettled.
  for (let i = 0; i < 20; i++) guard.admit("fireworks", [{ request: `unsent ${i}` }]);
  assert.deepEqual(guard.snapshot().failure_streak, { fireworks: 3, jina: 3 });
});

test("once tripped, the guard refuses every later request in the process", () => {
  const guard = new ProviderGuard(limits);
  const inFlight = guard.admit("fireworks", [{ request: "slow" }]);
  for (let i = 0; i < 4; i++) guard.admit("fireworks", [{ request: i }]).failed();
  trips(() => guard.admit("fireworks", [{ request: "next" }]), "failure_streak");
  // A late success must not reopen the provider, and other providers are refused too.
  inFlight.answered();
  trips(() => guard.admit("fireworks", [{ request: "after" }]), "failure_streak");
  trips(() => guard.admit("jina", [{ request: "other provider" }]), "failure_streak");
  assert.equal(guard.snapshot().tripped?.rule, "failure_streak");
});

test("one record re-buying the same answer is a loop; different records asking the same thing are not", async () => {
  const guard = new ProviderGuard({ ...limits, recordRequests: 0 });
  // Every member joining a canonical re-fuses the same descriptions; same-named places embed
  // the same text. Many records, one identical request each: never a repeat.
  for (let i = 0; i < 200; i++)
    await withAttemptContext(attempt(`record-${i}`), async () =>
      guard.admit("fireworks", [{ request: "fuse these two descriptions" }]).answered(),
    );
  // The same record, across attempts (a re-processing loop), is.
  for (let pass = 0; pass < 2; pass++)
    await withAttemptContext(attempt("looping", `pass-${pass}`), async () =>
      guard.admit("fireworks", [{ request: "normalize this record" }]).answered(),
    );
  await withAttemptContext(attempt("looping", "pass-2"), async () =>
    trips(() => guard.admit("fireworks", [{ request: "normalize this record" }]), "repeated_request"),
  );
});

test("requests outside a claimed record task are not compared at all", async () => {
  const guard = new ProviderGuard(limits);
  for (let i = 0; i < 500; i++) guard.admit("fireworks", [{ request: "standalone" }]).answered();
  await withAttemptContext(globalAttempt, async () => {
    for (let i = 0; i < 500; i++) guard.admit("fireworks", [{ request: "consolidation" }]).answered();
  });
});

test("one record attempt is capped; a global stage attempt is not", async () => {
  const guard = new ProviderGuard({ ...limits, repeatedRequest: 0 });
  await withAttemptContext(attempt("busy"), async () => {
    for (let i = 0; i < 3; i++) guard.admit("fireworks", [{ request: i }]).answered();
    trips(() => guard.admit("fireworks", [{ request: "one more" }]), "record_requests");
  });
});

test("a batch counts once for each record in it, not for the record whose context flushed it", async () => {
  // The embedding batcher chains flushes from one record's async context for as long as its
  // queue stays busy. Six hundred batches later that record has still sent one request.
  const guard = new ProviderGuard({ ...limits, repeatedRequest: 0 });
  await withAttemptContext(attempt("first-in-queue"), async () => {
    for (let batch = 0; batch < 600; batch++)
      guard
        .admit("jina", [
          { request: `text ${batch}a`, context: attempt(`record-${batch}a`) },
          { request: `text ${batch}b`, context: attempt(`record-${batch}b`) },
        ])
        .answered();
  });
});

test("the embedding batcher charges each record once, however long its flushes chain", async () => {
  process.env.JINA_API_KEY = "fixture";
  providerGuard.reset({ ...off, recordRequests: 3 });
  let sent = 0;
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    sent++;
    const texts = JSON.parse(init.body).input as string[];
    const embedding = Array.from({ length: ingestConfig.embeddings.dim }, () => 0.1);
    return new Response(
      JSON.stringify({ data: texts.map((_, index) => ({ index, embedding })) }),
      { status: 200 },
    );
  }) as typeof fetch;
  // Storing a vector is not under test: it fails here, one record at a time.
  const db = {
    query: async () => {
      throw new Error("no database in this test");
    },
  } as unknown as Pool;
  const batcher = new EmbeddingBatcher(db, 4, 60_000);
  // Forty records queued at once: the fourth starts the first flush, and the other nine
  // batches are flushed from that record's async context.
  const outcomes = await Promise.allSettled(
    Array.from({ length: 40 }, (_, i) =>
      withAttemptContext(recordedAttempt(`record-${i}`), () =>
        batcher.add(`poi-${i}`, `place ${i}`),
      ),
    ),
  );
  assert.equal(sent, 10, "every batch was sent");
  for (const outcome of outcomes) {
    assert.equal(outcome.status, "rejected");
    assert.match(String((outcome as PromiseRejectedResult).reason), /no database in this test/);
  }
  assert.equal(providerGuard.snapshot().tripped, null);
});

test("limits come from the environment; 0 disables a rule; bad values are rejected", () => {
  assert.deepEqual(readProviderGuardLimits({}), {
    failureStreak: 500,
    repeatedRequest: 10,
    recordRequests: 200,
  });
  assert.equal(readProviderGuardLimits({ INGEST_PROVIDER_GUARD_FAILURE_STREAK: "0" }).failureStreak, 0);
  assert.throws(
    () => readProviderGuardLimits({ INGEST_PROVIDER_GUARD_REPEATED_REQUEST: "many" }),
    /non-negative integer/,
  );
  const disabled = new ProviderGuard(off);
  for (let i = 0; i < 1_000; i++) disabled.admit("fireworks", [{ request: "same" }]).failed();
});

test("a guard stop is terminal: not retried, not quarantined, not an interruption, not a connectivity loss", () => {
  const error = new ProviderRunawayError("fireworks", "failure_streak", 500, 500);
  assert.equal(error instanceof LlmError, false);
  assert.equal(isTransientProviderError(error), false);
  assert.equal(recordFailure(error), false);
  assert.equal(isInterruption(error), false);
  assert.equal(isConnectivityError(JSON.stringify(error), { host: "db.example", port: "5432" }), false);
  assert.match(error.message, /INGEST_PROVIDER_GUARD_FAILURE_STREAK/);
  // The run is saved under the guard's own stop reason, also when the error was wrapped.
  assert.equal(failureStopReason(error), "provider_runaway_guard");
  assert.equal(failureStopReason(new Error("stage failed", { cause: error })), "provider_runaway_guard");
  assert.equal(isProviderRunaway(new Error("unrelated")), false);
  assert.equal(failureStopReason(new Error("unrelated")), "stage_error");
});

test("a guard stop survives a database failure while the stop is being recorded", () => {
  const db = { host: "db.example", port: "5432" };
  const lost = () => new Error("timeout exceeded when trying to connect");
  // Provider telemetry replaces the guard's error with the database error it hit while
  // recording the refused call, keeping the guard only as `provider_error`.
  const recordingFailed = Object.assign(lost(), {
    provider_error: { name: "ProviderRunawayError", code: "provider_runaway_guard" },
  });
  assert.equal(isProviderRunaway(recordingFailed), true);
  assert.equal(failureStopReason(recordingFailed), "provider_runaway_guard");

  // A later write (the attempt row, the task state) can fail the same way and leaves no
  // trace of the guard on the error at all. The tripped guard itself then decides.
  assert.equal(failureStopReason(lost()), "stage_error");
  providerGuard.reset({ ...off, failureStreak: 1 });
  providerGuard.admit("fireworks", [{ request: "failing" }]).failed();
  assert.throws(() => providerGuard.admit("fireworks", [{ request: "next" }]), ProviderRunawayError);
  assert.equal(failureStopReason(lost()), "provider_runaway_guard");

  // The queue resumes a run that only lost its connection; never one the guard stopped.
  const saved = { status: "failed", error: errorDetails(lost()) };
  assert.equal(connectivityFailure({ ...saved, stop_reason: "stage_error" }, db), true);
  assert.equal(connectivityFailure({ ...saved, stop_reason: "provider_runaway_guard" }, db), false);
  assert.equal(connectivityFailure({ ...saved, status: "paused", stop_reason: "stage_error" }, db), false);
});

test("a normalization request the guard refused is unsent: no failed request row, job handed back", async () => {
  const queries: string[] = [];
  const db = {
    query: async (sql: string) => {
      queries.push(sql);
      return { rows: [], rowCount: 1 };
    },
  } as unknown as Pool;
  const error = new ProviderRunawayError("fireworks", "failure_streak", 500, 500);
  assert.equal(await discardUnsentRequest(db, "request", error), true);
  assert.equal(await releaseInterruptedNormalization(db, "job", error), true);
  assert.match(queries[0]!, /DELETE FROM research_normalization_requests/);
  assert.match(queries[1]!, /UPDATE research_pipeline_jobs SET status='pending'/);
});

test("the LLM adapter stops a failing loop before sending and does not retry the stop", async () => {
  process.env.FIREWORKS_API_KEY = "fixture";
  providerGuard.reset({ ...off, failureStreak: 3 });
  let sent = 0;
  globalThis.fetch = (async () => {
    sent++;
    return new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 });
  }) as typeof fetch;
  const ask = (n: number) => chat({ system: "s", user: `question ${n}`, maxTokens: 64, retries: 0 });
  for (let i = 0; i < 3; i++) await assert.rejects(ask(i), LlmError);
  await assert.rejects(ask(3), ProviderRunawayError);
  assert.equal(sent, 3, "the fourth request was never sent");
});

test("every LLM retry is counted, and one good completion clears the count", async () => {
  process.env.FIREWORKS_API_KEY = "fixture";
  providerGuard.reset({ ...off, failureStreak: 5 });
  let sent = 0;
  let healthy = false;
  globalThis.fetch = (async () => {
    sent++;
    return healthy
      ? new Response(
          JSON.stringify({
            model: "m",
            choices: [{ message: { content: "answer" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200 },
        )
      : new Response(JSON.stringify({ error: { message: "unavailable" } }), { status: 503 });
  }) as typeof fetch;
  const ask = () => chat({ system: "s", user: "q", maxTokens: 64, retries: 1, timeoutMs: 5_000 });
  await assert.rejects(ask(), LlmError); // two requests: the call and its retry
  assert.equal(providerGuard.snapshot().failure_streak.fireworks, 2);
  healthy = true;
  assert.equal(await ask(), "answer");
  assert.equal(providerGuard.snapshot().failure_streak.fireworks, 0);
  assert.equal(sent, 3);
});

test("the embeddings and geocoder adapters are guarded too", async () => {
  process.env.JINA_API_KEY = "fixture";
  process.env.LOCATIONIQ_API_KEY = "fixture";
  providerGuard.reset({ ...off, failureStreak: 2 });
  let sent = 0;
  globalThis.fetch = (async () => {
    sent++;
    return new Response(JSON.stringify({ detail: "server error" }), { status: 500 });
  }) as typeof fetch;
  for (let i = 0; i < 2; i++) await assert.rejects(embedTexts([`text ${i}`]), LlmError);
  await assert.rejects(embedTexts(["text 2"]), ProviderRunawayError);
  assert.equal(sent, 2);
  providerGuard.reset({ ...off, failureStreak: 2 });
  for (let i = 0; i < 2; i++) await assert.rejects(geocode(`place ${i}`), LlmError);
  await assert.rejects(geocode("place 2"), ProviderRunawayError);
  assert.equal(sent, 4);
});

test("geocoder answers about one query (no match, invalid request) are answers, not failures", async () => {
  process.env.LOCATIONIQ_API_KEY = "fixture";
  providerGuard.reset({ ...off, failureStreak: 2 });
  let status = 404;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: status === 404 ? "Unable to geocode" : "Invalid Request" }), {
      status,
    })) as typeof fetch;
  for (let i = 0; i < 3; i++) assert.equal(await geocode(`nowhere ${i}`), null);
  status = 400;
  for (let i = 0; i < 3; i++) await assert.rejects(geocode(`??? ${i}`), LlmError);
  assert.equal(providerGuard.snapshot().failure_streak.locationiq, 0);
});

test("a daily-quota stop is not a provider failure", async () => {
  process.env.LOCATIONIQ_API_KEY = "fixture";
  process.env.LOCATIONIQ_DAILY_LIMIT = "1";
  providerGuard.reset({ ...off, failureStreak: 2 });
  useProviderQuotaLedger({ query: async () => ({ rows: [] }) } as never);
  globalThis.fetch = (async () => {
    throw new Error("must not be sent");
  }) as typeof fetch;
  for (let i = 0; i < 5; i++) await assert.rejects(geocode(`place ${i}`), ProviderQuotaExhausted);
  assert.equal(providerGuard.snapshot().failure_streak.locationiq ?? 0, 0);
});

test("a daily-quota refusal is not charged to the record either", async () => {
  process.env.LOCATIONIQ_API_KEY = "fixture";
  process.env.LOCATIONIQ_DAILY_LIMIT = "1";
  providerGuard.reset({ ...off, recordRequests: 1 });
  useProviderQuotaLedger({ query: async () => ({ rows: [] }) } as never);
  globalThis.fetch = (async () => {
    throw new Error("must not be sent");
  }) as typeof fetch;
  await withAttemptContext(recordedAttempt("out-of-quota"), async () => {
    for (let i = 0; i < 3; i++) await assert.rejects(geocode(`place ${i}`), ProviderQuotaExhausted);
  });
  assert.equal(providerGuard.snapshot().tripped, null);
});

test("a geocoder request is not sent when the guard trips while its quota slot is reserved", async () => {
  process.env.LOCATIONIQ_API_KEY = "fixture";
  providerGuard.reset({ ...off, failureStreak: 1 });
  const ledger: string[] = [];
  useProviderQuotaLedger({
    query: async (sql: string) => {
      ledger.push(sql);
      if (/^\s*INSERT/.test(sql)) {
        // Meanwhile another provider fails to its limit and trips the process-wide guard.
        providerGuard.admit("fireworks", [{ request: "failing" }]).failed();
        assert.throws(() => providerGuard.admit("fireworks", [{ request: "next" }]), ProviderRunawayError);
      }
      return { rows: [{ day: "2026-01-01", requests: 1 }] };
    },
  } as never);
  let sent = 0;
  globalThis.fetch = (async () => {
    sent++;
    return new Response("[]", { status: 200 });
  }) as typeof fetch;
  await assert.rejects(geocode("anywhere"), ProviderRunawayError);
  assert.equal(sent, 0, "the request was never sent");
  assert.equal(ledger.length, 2);
  assert.match(ledger[1]!, /requests = GREATEST\(requests - 1, 0\)/, "the reserved slot was given back");
});

test("stage commands reject mistyped and valueless flags instead of running with defaults", () => {
  assert.deepEqual(parseGeocodeArgs(["--source", "ridb", "--limit", "5", "--dry-run"]), {
    source: "ridb",
    limit: 5,
    geocodeLimit: 4500,
    throttleMs: 1000,
    dryRun: true,
  });
  assert.throws(() => parseGeocodeArgs(["--limt", "5"]), /Unknown argument: --limt/);
  assert.throws(() => parseGeocodeArgs(["--limit"]), /Missing value for --limit/);
  assert.throws(() => parseGeocodeArgs(["--limit", "--dry-run"]), /Missing value for --limit/);
  assert.throws(() => parseGeocodeArgs(["ridb"]), /Unknown argument: ridb/);
  assert.equal(parseEmbedArgs(["--limit", "5"]).limit, 5);
  assert.throws(() => parseEmbedArgs(["--limt", "5"]), /Unknown argument: --limt/);
  assert.throws(() => parseEmbedArgs(["--batch-size"]), /Missing value for --batch-size/);
});
