import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { withAttemptContext } from "./execution.js";
import { prefetchDescription } from "./merge.js";
import { LlmDeferred, withLlmMemo, withLlmOutsideLock } from "./llm-memo.js";

const client = {
  query: async () => ({
    rows: [
      {
        id: "first",
        source_slug: "musicbrainz",
        name: "Festival",
        description: "Started in 1985.",
      },
      {
        id: "second",
        source_slug: "musicbrainz",
        name: "Festival",
        description: "Held annually in June.",
      },
    ],
  }),
} as unknown as PoolClient;

test("truncated description fusion retries once outside the writer lock and replays from the memo", async (t) => {
  const oldKey = process.env.FIREWORKS_API_KEY;
  process.env.FIREWORKS_API_KEY = "fixture";
  t.after(() => {
    if (oldKey === undefined) delete process.env.FIREWORKS_API_KEY;
    else process.env.FIREWORKS_API_KEY = oldKey;
  });
  let locked = false;
  let truncated = 1;
  const limits: number[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: unknown, options: RequestInit) => {
      assert.equal(locked, false);
      limits.push(JSON.parse(String(options.body)).max_tokens);
      const length = truncated-- > 0;
      return Response.json({
        choices: [
          {
            message: { content: "An annual June festival since 1985." },
            finish_reason: length ? "length" : "stop",
          },
        ],
        usage: { prompt_tokens: 40, completion_tokens: 50 },
      });
    },
  );
  const prefetch = () => prefetchDescription(client, "canonical", "incoming");
  const ctx = {
    runId: "run",
    attemptId: "attempt",
    stage: "match",
    execution: {
      id: "execution",
      stopped: false,
      abortController: new AbortController(),
      db: { query: async () => ({ rows: [] }) },
    },
  } as unknown as Parameters<typeof withAttemptContext>[0];
  await withAttemptContext(ctx, async () => {
    await assert.rejects(
      () => withLlmMemo(new Map(), true, prefetch),
      LlmDeferred,
    );
    assert.deepEqual(limits, []);
    await withLlmOutsideLock(async () => {
      locked = true;
      try {
        await prefetch();
      } finally {
        locked = false;
      }
    });
    assert.equal(limits.length, 2);
    assert.equal(limits[1]! - limits[0]!, 2100);

    truncated = 2;
    await assert.rejects(
      () => withLlmOutsideLock(prefetch),
      /Completion truncated/,
    );
    assert.equal(limits.length, 4);
  });
});
