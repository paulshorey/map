import { test } from "node:test";
import assert from "node:assert/strict";
import type { QueueState } from "@lib/db-map/ingest/import-queue";
import { ownerFor } from "./recovery.js";

const incident = {
  id: "run",
  execution_id: "exec",
  source_version_state: "matches_scan",
  disposition: "import",
  status: "waiting_budget",
  stop_reason: "provider_daily_quota",
};
const queue: QueueState = {
  id: "queue",
  status: "waiting",
  current: 0,
  entries: [
    {
      run_id: "run",
      status: "waiting_quota",
      resets_at: "2026-12-04T00:00:00Z",
      jobs: [],
      file: "capture",
      category: "event",
      quota_pauses: 1,
      started_at: null,
      finished_at: null,
      coverage: null,
      outcome: null,
      reason: null,
    },
  ],
  created_at: "",
  updated_at: "",
  host: "",
  pid: null,
  message: null,
};
const local = { queues: [queue], errors: [], journals: [], observed_at: "" };
test("automatic quota waits require a lock and the exact current run entry", () => {
  const locks = { held: true, holder: queue.id };
  assert.equal(ownerFor(incident, { local, locks }).automatic_quota_wait, true);
  for (const holder of [null, "another"]) {
    assert.equal(
      ownerFor(incident, { local, locks: { held: true, holder } })
        .automatic_quota_wait,
      false,
    );
  }
  assert.equal(
    ownerFor(incident, {
      local: { ...local, queues: [{ ...queue, current: null }] },
      locks,
    }).automatic_quota_wait,
    false,
  );
  assert.equal(ownerFor(incident, { local: null, locks }).queue_id, null);
});

test("recovery commands require the current stopped queue, matching capture and available ownership evidence", () => {
  const stopped: QueueState = {
    ...queue,
    status: "needs_attention",
    entries: [{ ...queue.entries[0]!, status: "needs_attention" }],
  };
  const evidence = {
    local: { ...local, queues: [stopped] },
    locks: { held: false, holder: null },
  };
  assert.equal(
    ownerFor(incident, evidence).queue_resume_id,
    stopped.id,
  );
  assert.equal(
    ownerFor(incident, { ...evidence, locks: null })
      .queue_resume_id,
    null,
  );
  assert.equal(
    ownerFor(
      { ...incident, source_version_state: "extractor_changed" },
      evidence,
    ).queue_resume_id,
    null,
  );
  assert.equal(
    ownerFor(incident, {
      ...evidence,
      local: { ...evidence.local, errors: ["unreadable"] },
    }).queue_resume_id,
    null,
  );
  const failed = { ...incident, status: "failed", stop_reason: "stage_error" };
  assert.equal(ownerFor(failed, evidence).queue_resume_id, null);
  assert.equal(ownerFor(failed, evidence).queue_needs_review, true);
  const verified = { ...failed, status: "succeeded", verified_run_id: failed.id };
  assert.equal(ownerFor(verified, evidence).queue_resume_id, stopped.id);
  assert.equal(ownerFor(verified, evidence).queue_needs_review, false);
  const paused = { ...incident, status: "paused", stop_reason: "operator_stop" };
  assert.equal(ownerFor(paused, evidence).queue_resume_id, stopped.id);
  assert.equal(ownerFor(paused, evidence).queue_needs_review, false);
  assert.equal(ownerFor(paused, evidence).operator_paused, true);
  const interrupted = { ...stopped, status: "stopped", entries: [{ ...stopped.entries[0]!, status: "pending" }] } satisfies QueueState;
  const interruptedEvidence = { ...evidence, local: { ...local, queues: [interrupted] } };
  assert.equal(ownerFor(failed, interruptedEvidence).queue_resume_id, null);
  const recordedRunning = { ...incident, status: "running", stop_reason: null };
  assert.equal(ownerFor(recordedRunning, interruptedEvidence).queue_resume_id, null);
  assert.equal(ownerFor(recordedRunning, interruptedEvidence).queue_needs_review, false);
  assert.equal(ownerFor(verified, interruptedEvidence).queue_resume_id, interrupted.id);
});
