import { childEnv } from "./child-env.js";
import { spawn } from "node:child_process";
import { open } from "node:fs/promises";

export interface ProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  log: string;
  timeoutMs: number | null;
  graceMs: number;
  healthIntervalMs: number;
  /**
   * How soon an unhealthy probe is repeated. One unhealthy probe never stops the worker: a
   * failed query, a heartbeat observed just after the machine woke, or an execution seen in
   * the moment it finished all look unhealthy once. Defaults to one minute.
   */
  healthRetryMs?: number;
  health: () => Promise<string | undefined>;
  /** Told about every unhealthy probe, including the first one that only schedules a recheck. */
  onHealthProblem?: (problem: HealthProblem) => Promise<void> | void;
  onStart: (pid: number) => Promise<void>;
  onMessage: (message: unknown) => Promise<void>;
  registerStop: (stop: (reason: string) => void) => () => void;
}

export interface HealthProblem {
  /** The probe's diagnosis, or `health_probe_failed` when the probe itself threw. */
  reason: string;
  /** The probe's own error message when it threw. */
  error?: string;
  /** Unhealthy probes in a row, this one included. The worker is stopped at two. */
  consecutive: number;
  stopped: boolean;
}

/** Unhealthy probes in a row that stop the worker. */
export const HEALTH_FAILURES_TO_STOP = 2;

/** Owns only the group created by this live ChildProcess, never a persisted PID. */
export async function superviseProcess(opts: ProcessOptions) {
  const log = await open(opts.log, "a", 0o600);
  const child = spawn(opts.command, opts.args, {
    cwd: opts.cwd,
    detached: true,
    stdio: ["ignore", log.fd, log.fd, "ipc"],
    env: childEnv(),
  });
  let reason: string | undefined,
    forced = false,
    exited = false,
    healthChecks = 0;
  let forceTimer: NodeJS.Timeout | undefined,
    healthTimer: NodeJS.Timeout | undefined;
  let forceFinished = () => {};
  let forceWork: Promise<void> | undefined;
  let messageWork = Promise.resolve(),
    healthWork = Promise.resolve();
  const groupPresent = () => {
    if (!child.pid) return false;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  };
  const signal = (value: NodeJS.Signals) => {
    if (!child.pid) return false;
    try {
      process.kill(-child.pid, value);
      return true;
    } catch {
      return false;
    }
  };
  const stop = (why: string) => {
    if (reason || (exited && !groupPresent())) return;
    reason = why;
    signal("SIGTERM");
    forceWork = new Promise<void>((resolve) => {
      forceFinished = resolve;
    });
    forceTimer = setTimeout(() => {
      if (groupPresent()) forced = signal("SIGKILL");
      forceFinished();
    }, opts.graceMs);
  };
  const terminal = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    error?: string;
  }>((resolve) => {
    child.once("error", (error) => {
      exited = true;
      resolve({ code: null, signal: null, error: error.message });
    });
    child.once("exit", (code, exitSignal) => {
      exited = true;
      resolve({ code, signal: exitSignal });
    });
  });
  child.on("message", (message) => {
    messageWork = messageWork
      .then(() => opts.onMessage(message))
      .catch((error) => stop(`identity_capture_failed: ${error.message}`));
  });
  let unregister = () => {};
  try {
    unregister = opts.registerStop(stop);
  } catch (error) {
    stop(`stop_registration_failed: ${(error as Error).message}`);
  }
  const deadline =
    opts.timeoutMs === null
      ? undefined
      : setTimeout(() => stop("wall_clock_limit"), opts.timeoutMs);
  const healthRetryMs = Math.min(
    opts.healthRetryMs ?? 60_000,
    opts.healthIntervalMs,
  );
  let unhealthy = 0;
  const tick = async () => {
    if (exited) return;
    let problem: string | undefined, error: string | undefined;
    try {
      healthChecks++;
      problem = await opts.health();
    } catch (failure) {
      problem = "health_probe_failed";
      error = failure instanceof Error ? failure.message : String(failure);
    }
    // The worker may have exited while the probe ran; its exit is then the result.
    if (exited) return;
    if (problem) {
      unhealthy++;
      const stopping = unhealthy >= HEALTH_FAILURES_TO_STOP;
      // Reporting is best effort: a journal that cannot be written must not decide health.
      try {
        await opts.onHealthProblem?.({
          reason: problem,
          error,
          consecutive: unhealthy,
          stopped: stopping,
        });
      } catch {
        /* The probe result stands without its journal entry. */
      }
      if (stopping) stop(problem);
    } else unhealthy = 0;
    if (!exited && !reason)
      healthTimer = setTimeout(
        () => {
          healthWork = tick();
        },
        unhealthy ? healthRetryMs : opts.healthIntervalMs,
      );
  };
  healthTimer = setTimeout(() => {
    healthWork = tick();
  }, opts.healthIntervalMs);
  try {
    if (child.pid)
      await opts
        .onStart(child.pid)
        .catch((error) => stop(`startup_tracking_failed: ${error.message}`));
    const result = await terminal;
    clearTimeout(deadline);
    clearTimeout(healthTimer);
    await messageWork;
    await healthWork;
    if (groupPresent()) {
      // The leader can exit on TERM while its descendant ignores it. Finish the owned group.
      stop("orphan_descendants_after_exit");
      await forceWork;
    } else {
      clearTimeout(forceTimer);
      forceFinished();
    }
    return { ...result, stopReason: reason, forced, healthChecks };
  } finally {
    clearTimeout(deadline);
    clearTimeout(healthTimer);
    clearTimeout(forceTimer);
    unregister();
    await log.close();
  }
}
