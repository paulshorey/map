import {
  hostInstallationId,
  processStartIdentity,
} from "./host-installation.js";
import { mkdir, readFile, writeFile, rename, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { isLocalHost } from "./host-identity.js";

export const JOBS = fileURLToPath(
  new URL("../../.ingest-jobs/", import.meta.url),
);
export const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export interface Job {
  id: string;
  mode: "runner" | "smoke" | "native";
  argv: string[];
  host: string;
  host_id?: string;
  supervisor_start?: string | null;
  child_start?: string | null;
  supervisor_pid?: number;
  child_pid?: number;
  run_id?: string;
  execution_id?: string;
  /** Only in job files written before the parent callback and model summary were removed. */
  parent_thread?: string;
  runner_model?: string;
  started_at: string;
  status: "queued" | "running" | "finished";
  // Null means continuous operation; old finite-deadline job files remain readable.
  timeout_seconds: number | null;
  health_interval_seconds: number;
  health_checks: number;
  last_health_at?: string;
  last_health_evidence?: Record<string, unknown>;
  /**
   * The latest unhealthy probes (at most ten). A single one only schedules a recheck a
   * minute later; the worker is stopped when two in a row are unhealthy.
   */
  health_problems?: Array<{
    observed_at: string;
    reason: string;
    error?: string;
    consecutive: number;
    stopped: boolean;
  }>;
  finished_at?: string;
  stop_reason?: string;
  result?: Record<string, unknown>;
}
export function jobPath(id: string, file = "job.json") {
  if (!UUID.test(id)) throw new Error("Expected a job UUID");
  return join(JOBS, id, file);
}
export async function atomicJson(path: string, value: unknown) {
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await rename(temp, path);
}
export async function loadJob(id: string): Promise<Job> {
  return JSON.parse(await readFile(jobPath(id), "utf8"));
}
export async function saveJob(job: Job) {
  await atomicJson(jobPath(job.id), job);
}
/**
 * Runs `write` one call at a time, in order. A failed write rejects for the caller that
 * asked for it and nothing else: the next write still runs. (A plain promise chain would
 * stay rejected, so one failed save would fail every later one without attempting it, and
 * every later health probe with them.)
 */
export function serialWrites(write: () => Promise<void>) {
  let last: Promise<void> = Promise.resolve();
  const next = () => {
    last = last.catch(() => undefined).then(write);
    return last;
  };
  /** Resolves once every write requested so far has finished, whatever its result. */
  next.settled = () => last.catch(() => undefined);
  return next;
}
export async function createJob(job: Job) {
  await mkdir(JOBS, { recursive: true, mode: 0o700 });
  await mkdir(jobPath(job.id, ""), { mode: 0o700 });
  await saveJob(job);
}
export function pidPresent(pid?: number) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
export async function listJobs() {
  const entries = await readdir(JOBS).catch(() => [] as string[]);
  const jobs = [];
  for (const id of entries.filter((id) => UUID.test(id))) {
    const job = await loadJob(id);
    const local = job.host_id === hostInstallationId() || isLocalHost(job.host);
    jobs.push({
      ...job,
      supervisor_identity_verified:
        local &&
        Boolean(job.supervisor_start) &&
        processStartIdentity(job.supervisor_pid ?? 0) === job.supervisor_start,
      child_identity_verified:
        local &&
        Boolean(job.child_start) &&
        processStartIdentity(job.child_pid ?? 0) === job.child_start,
      supervisor_present: local ? pidPresent(job.supervisor_pid) : null,
      child_present: local ? pidPresent(job.child_pid) : null,
    });
  }
  return jobs.sort((a, b) => b.started_at.localeCompare(a.started_at));
}
