import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { superviseProcess, type ProcessOptions } from "./supervisor-process.js";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function run(extra: Partial<ProcessOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "sup-"));
  try {
    return await superviseProcess({
      command: process.execPath,
      args: ["-e", "setTimeout(()=>{},30)"],
      cwd: dir,
      log: join(dir, "log"),
      timeoutMs: 3000,
      graceMs: 100,
      healthIntervalMs: 3600_000,
      health: async () => undefined,
      onStart: async () => {},
      onMessage: async () => {},
      registerStop: () => () => {},
      ...extra,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
test("success/failure and no early hourly health check", async () => {
  let checks = 0;
  assert.equal(
    (
      await run({
        health: async () => {
          checks++;
          return undefined;
        },
      })
    ).code,
    0,
  );
  assert.equal(checks, 0);
  assert.equal((await run({ args: ["-e", "process.exit(3)"] })).code, 3);
});
test("awaits health that is still in flight after child exits", async () => {
  let release!: () => void,
    started!: () => void,
    finished = false;
  const active = new Promise<void>((r) => {
      release = r;
    }),
    start = new Promise<void>((r) => {
      started = r;
    });
  const p = run({
    args: ["-e", "setTimeout(()=>{},80)"],
    healthIntervalMs: 20,
    health: async () => {
      started();
      await active;
      return undefined;
    },
  }).then((r) => {
    finished = true;
    return r;
  });
  await start;
  await sleep(200);
  assert.equal(finished, false);
  release();
  assert.equal((await p).code, 0);
});
test("graceful timeout", async () => {
  const r = await run({
    args: ["-e", "setInterval(()=>{},1000)"],
    timeoutMs: 150,
  });
  assert.equal(r.stopReason, "wall_clock_limit");
  assert.equal(r.forced, false);
});
test("continuous worker has no wall-clock timer and still responds to an operator stop", async () => {
  let stop!: (reason: string) => void;
  const result = await run({
    args: ["-e", "setInterval(()=>{},1000)"],
    timeoutMs: null,
    registerStop: (callback) => {
      stop = callback;
      return () => {};
    },
    onStart: async () => {
      await sleep(100);
      stop("operator_stop");
    },
  });
  assert.equal(result.stopReason, "operator_stop");
  assert.equal(result.forced, false);
});
test("forced timeout of ignoring worker", async () => {
  const r = await run({
    args: ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],
    timeoutMs: 200,
  });
  assert.equal(r.stopReason, "wall_clock_limit");
  assert.equal(r.forced, true);
});
test("leader exits but ignoring descendant is killed after grace", async () => {
  let descendant = 0,
    stop!: (reason: string) => void;
  const script = `const c=require('node:child_process').spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});process.send({ready:true});setInterval(()=>{},1000)"],{stdio:['ignore','ignore','ignore','ipc']});c.on('message',()=>process.send({pid:c.pid}));process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000);`;
  const r = await run({
    args: ["-e", script],
    registerStop: (f) => {
      stop = f;
      return () => {};
    },
    onMessage: async (m: any) => {
      descendant = m.pid;
      stop("test_stop");
    },
  });
  assert.equal(r.stopReason, "test_stop");
  assert.equal(r.forced, true);
  assert.ok(descendant);
  // The OS may briefly retain an exited descendant until it is reaped.
  await sleep(100);
  assert.throws(() => process.kill(descendant, 0), /ESRCH/);
});
test("stop registration failure cannot orphan worker", async () => {
  const r = await run({
    registerStop: () => {
      throw new Error("registration");
    },
  });
  assert.match(r.stopReason ?? "", /stop_registration_failed/);
});
test("one unhealthy probe is rechecked soon and does not stop a healthy worker", async () => {
  const probes: number[] = [];
  const problems: Array<{ reason: string; consecutive: number; stopped: boolean; error?: string }> = [];
  const r = await run({
    args: ["-e", "setTimeout(()=>{},1200)"],
    healthIntervalMs: 200,
    healthRetryMs: 20,
    health: async () => {
      probes.push(Date.now());
      // Unhealthy once (a thrown probe), then healthy, then unhealthy once more (a diagnosis).
      if (probes.length === 1) throw new Error("statement timeout");
      if (probes.length === 3) return "stale_heartbeat_at_hourly_check";
      return undefined;
    },
    onHealthProblem: async (problem) => {
      problems.push(problem);
    },
  });
  assert.equal(r.code, 0);
  assert.equal(r.stopReason, undefined);
  assert.ok(probes.length >= 4, `expected at least four probes, saw ${probes.length}`);
  // The recheck follows the short retry delay, not the full interval.
  assert.ok(probes[1]! - probes[0]! < 150, `recheck took ${probes[1]! - probes[0]!} ms`);
  // A healthy probe resets the count: the later lone diagnosis is again the first in a row.
  assert.deepEqual(
    problems.map((p) => [p.reason, p.consecutive, p.stopped]),
    [
      ["health_probe_failed", 1, false],
      ["stale_heartbeat_at_hourly_check", 1, false],
    ],
  );
  assert.equal(problems[0]!.error, "statement timeout");
});
test("two unhealthy probes in a row stop the worker with the confirmed reason", async () => {
  for (const health of [
    async () => {
      throw new Error("database unreachable");
    },
    async () => "no_progress_for_two_hours",
  ] as Array<() => Promise<string | undefined>>) {
    const problems: Array<{ consecutive: number; stopped: boolean }> = [];
    let expected = "";
    const r = await run({
      args: ["-e", "setInterval(()=>{},1000)"],
      timeoutMs: 5000,
      healthIntervalMs: 40,
      healthRetryMs: 20,
      health,
      onHealthProblem: (problem) => {
        problems.push(problem);
        expected = problem.reason;
      },
    });
    assert.equal(r.stopReason, expected);
    assert.match(expected, /health_probe_failed|no_progress_for_two_hours/);
    assert.equal(r.healthChecks, 2);
    assert.deepEqual(
      problems.map((p) => [p.consecutive, p.stopped]),
      [
        [1, false],
        [2, true],
      ],
    );
  }
});
test("a journal that cannot record the problem does not decide the worker's health", async () => {
  let probes = 0;
  const r = await run({
    args: ["-e", "setTimeout(()=>{},300)"],
    healthIntervalMs: 40,
    healthRetryMs: 20,
    health: async () => (++probes === 1 ? "stale_heartbeat_at_hourly_check" : undefined),
    // Thrown synchronously, as a failing callback that is not async would.
    onHealthProblem: () => {
      throw new Error("disk full");
    },
  });
  assert.equal(r.code, 0);
  assert.equal(r.stopReason, undefined);
});
