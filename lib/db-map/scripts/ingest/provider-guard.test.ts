import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  ProviderGuard,
  ProviderRunawayError,
  providerGuard,
  readProviderGuardLimits,
} from "./provider-guard.js";
import { withAttemptContext } from "./execution.js";
import { embedTexts } from "./providers/jina.js";
import { geocode } from "./providers/locationiq.js";
import { chat, LlmError } from "./providers/llm.js";
import { resetProviderQuotaState } from "./providers/quota.js";
import { isTransientProviderError } from "./provider-recovery.js";
import { recordFailure } from "./record-scheduler.js";
import { isConnectivityError } from "./import-queue.js";
import { parseArgs as parseGeocodeArgs } from "./geocode.js";
import { parseArgs as parseEmbedArgs } from "./embed.js";

const limits = { noNewResults: 4, repeatedRequest: 2, recordRequests: 3 };
const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };
afterEach(() => {
  globalThis.fetch = originalFetch;
  providerGuard.reset();
  resetProviderQuotaState();
  for (const key of ["FIREWORKS_API_KEY", "JINA_API_KEY", "LOCATIONIQ_API_KEY"])
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
});

function trip(fn: () => unknown, rule: string) {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ProviderRunawayError);
    assert.equal(error.rule, rule);
    assert.equal(error.code, "provider_runaway_guard");
    return true;
  });
}

test("a healthy run of any length never trips: each new answer resets the count", () => {
  const guard = new ProviderGuard(limits);
  for (let i = 0; i < 1_000; i++) guard.admit("fireworks", { prompt: i }).answered();
  assert.equal(guard.snapshot().since_new_result.fireworks, 0);
});

test("requests that keep failing stop after the limit, then recover only in a new process", () => {
  const guard = new ProviderGuard(limits);
  for (let i = 0; i < 4; i++) guard.admit("fireworks", { prompt: i }); // never answered
  trip(() => guard.admit("fireworks", { prompt: "next" }), "no_new_results");
  // Another provider is counted separately.
  guard.admit("jina", ["text"]).answered();
});

test("one new answer in between is enough to reset a streak of failures", () => {
  const guard = new ProviderGuard(limits);
  for (let round = 0; round < 50; round++) {
    for (let i = 0; i < 3; i++) guard.admit("locationiq", `miss ${round}:${i}`);
    guard.admit("locationiq", `hit ${round}`).answered();
  }
});

test("a request that was already answered is refused after its limit", () => {
  const guard = new ProviderGuard({ ...limits, noNewResults: 0 });
  guard.admit("fireworks", { prompt: "same" }).answered();
  guard.admit("fireworks", { prompt: "same" }).answered();
  trip(() => guard.admit("fireworks", { prompt: "same" }), "repeated_request");
  // The same text sent to a different provider is a different request.
  guard.admit("jina", { prompt: "same" }).answered();
});

test("a loop over requests that were all answered before trips the no-new-results rule", () => {
  // Re-processing a cohort repeats every request once: none is new, so the count never resets.
  const guard = new ProviderGuard({ ...limits, repeatedRequest: 0 });
  for (let i = 0; i < 4; i++) guard.admit("fireworks", { prompt: i }).answered();
  for (let i = 0; i < 4; i++) guard.admit("fireworks", { prompt: i }).answered();
  trip(() => guard.admit("fireworks", { prompt: 0 }), "no_new_results");
});

test("one record attempt is capped; a global stage attempt is not", async () => {
  const guard = new ProviderGuard({ ...limits, noNewResults: 0, repeatedRequest: 0 });
  const context = (claim: boolean) =>
    ({
      runId: "run",
      attemptId: claim ? "record-attempt" : "global-attempt",
      execution: {},
      stage: "match",
      ...(claim ? { claim: {} } : {}),
    }) as never;
  await withAttemptContext(context(true), async () => {
    for (let i = 0; i < 3; i++) guard.admit("fireworks", i).answered();
    trip(() => guard.admit("fireworks", "one more"), "record_requests");
  });
  await withAttemptContext(context(false), async () => {
    for (let i = 0; i < 50; i++) guard.admit("fireworks", `global ${i}`).answered();
  });
});

test("limits come from the environment; 0 disables a rule; bad values are rejected", () => {
  assert.deepEqual(readProviderGuardLimits({}), {
    noNewResults: 200,
    repeatedRequest: 5,
    recordRequests: 100,
  });
  assert.equal(
    readProviderGuardLimits({ INGEST_PROVIDER_GUARD_NO_NEW_RESULTS: "0" }).noNewResults,
    0,
  );
  assert.throws(
    () => readProviderGuardLimits({ INGEST_PROVIDER_GUARD_REPEATED_REQUEST: "many" }),
    /non-negative integer/,
  );
  const off = new ProviderGuard({ noNewResults: 0, repeatedRequest: 0, recordRequests: 0 });
  for (let i = 0; i < 500; i++) off.admit("fireworks", "same");
});

test("a guard stop is terminal: not retried, not quarantined, not a connectivity loss", () => {
  const error = new ProviderRunawayError("fireworks", "no_new_results", 200, 200);
  assert.equal(error instanceof LlmError, false);
  assert.equal(isTransientProviderError(error), false);
  assert.equal(recordFailure(error), false);
  assert.equal(isConnectivityError(JSON.stringify(error), { host: "db.example", port: "5432" }), false);
  assert.match(error.message, /INGEST_PROVIDER_GUARD_NO_NEW_RESULTS/);
});

test("the LLM adapter stops a failing loop before sending and does not retry the stop", async () => {
  process.env.FIREWORKS_API_KEY = "fixture";
  providerGuard.reset({ noNewResults: 3, repeatedRequest: 0, recordRequests: 0 });
  let sent = 0;
  globalThis.fetch = (async () => {
    sent++;
    return new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 });
  }) as typeof fetch;
  const ask = (n: number) =>
    chat({ system: "s", user: `question ${n}`, maxTokens: 64, retries: 0 });
  for (let i = 0; i < 3; i++) await assert.rejects(ask(i), LlmError);
  await assert.rejects(ask(3), ProviderRunawayError);
  assert.equal(sent, 3, "the fourth request was never sent");
});

test("the LLM adapter refuses to re-buy an answer it already has", async () => {
  process.env.FIREWORKS_API_KEY = "fixture";
  providerGuard.reset({ noNewResults: 0, repeatedRequest: 2, recordRequests: 0 });
  let sent = 0;
  globalThis.fetch = (async () => {
    sent++;
    return new Response(
      JSON.stringify({
        model: "m",
        choices: [{ message: { content: "answer" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  const ask = () => chat({ system: "s", user: "same question", maxTokens: 64, retries: 0 });
  assert.equal(await ask(), "answer");
  assert.equal(await ask(), "answer");
  await assert.rejects(ask(), ProviderRunawayError);
  assert.equal(sent, 2);
});

test("the embeddings and geocoder adapters are guarded too", async () => {
  process.env.JINA_API_KEY = "fixture";
  process.env.LOCATIONIQ_API_KEY = "fixture";
  providerGuard.reset({ noNewResults: 2, repeatedRequest: 0, recordRequests: 0 });
  let sent = 0;
  globalThis.fetch = (async () => {
    sent++;
    return new Response(JSON.stringify({ detail: "server error" }), { status: 500 });
  }) as typeof fetch;
  for (let i = 0; i < 2; i++) await assert.rejects(embedTexts([`text ${i}`]), LlmError);
  await assert.rejects(embedTexts(["text 2"]), ProviderRunawayError);
  for (let i = 0; i < 2; i++) await assert.rejects(geocode(`place ${i}`), LlmError);
  await assert.rejects(geocode("place 2"), ProviderRunawayError);
  assert.equal(sent, 4);
});

test("a geocoder 'no match' counts as an answer", async () => {
  process.env.LOCATIONIQ_API_KEY = "fixture";
  providerGuard.reset({ noNewResults: 2, repeatedRequest: 0, recordRequests: 0 });
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: "Unable to geocode" }), { status: 404 })) as typeof fetch;
  for (let i = 0; i < 5; i++) assert.equal(await geocode(`nowhere ${i}`), null);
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
