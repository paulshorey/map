# POI ingestion: operation and recovery

To run imports as an agent, use [agent operations](ingestion-agents.md): the import queue for
whole files, time-limited smokes for checks, and model-free supervision throughout.
The process-control and maintenance rules in this runbook still apply.

This is the shared reference for humans and agents. [README](../README.md#poi-ingestion)
owns human setup and full-run commands. [AGENTS.md](../AGENTS.md) owns agent execution
budgets and working rules. The [database guide](../lib/db-map/AGENTS.md) maps implementation
files. Keep pipeline facts here rather than copying them into both entry points.

For a new fixture database, run the ingestion taxonomy seed after migration:
`pnpm --filter @lib/db-map ingest:taxonomy:seed`. Publication looks up the ingest
category in `canonical_categories`; the optional sample POI seed requires that
taxonomy as well.

## Operating model

Humans usually launch long imports manually. Agents own development, debugging and operation
of **every stage**, including stopping human-started workers, migrations and experimental data
repairs. Small fixed selections remain the default for debugging; full execution is appropriate
when the requested task requires it. Both use the same managed `ingest:run` and `ingest:control`
interfaces. Stop and confirm quiescence before runtime/schema changes.
All examples run from the repository root; replace angle-bracket placeholders.

```text
file → extract → fixed record cohort → normalize → geocode → embed → match → canonical check
                                                                           ↓
                                              optional global consolidation → report → verify
```

Canonical builds happen transactionally inside matching/merging and normalization refresh;
`canonical` checks their existence. It is not a separate rebuild algorithm. Extraction finishes
and freezes the cohort before the record scheduler starts. Records whose capture changed are
normalized first, before any other stage runs and regardless of backpressure: until then their
old normalization and canonical membership stay active, and rebuilding a canonical that holds
such a member fails with `lineage_invalid` (the error names the member and the canonical).
Independent records then progress
through their own dependencies; ready downstream work has priority. Matching runs up to three records' read-only passes and model
calls at once; canonical writes stay one at a time. Shared Fireworks admission
defaults to four requests in flight (`--llm-concurrency 1..16`), across normalization, matching
and fusion. The selected normalization model, prompt and thinking mode are unchanged: every
eligible POI still uses the LLM. Explicit `--no-llm` remains a diagnostic option.

Run **one full import process at a time**, queuing additional files. Record concurrency and
provider admission operate inside that process. `canonicalLane` is a process-local semaphore;
the matcher separately uses a database-wide, fail-fast advisory lock (the match guard). Two
full workers with different source locks can therefore both extract/normalize, then collide at
matching with `Another ingest:match process is already running.` This is a coordination
failure, not evidence of a provider outage or a pool checkout timeout. Preserve both
cohorts/artifacts and diagnose before resuming. Queue the next file until the first run is
verified and its process/locks exit. Cross-process waiting/serialization between matchers
would require a separate stop-aware implementation and multi-process validation; removing the
matching guard is unsafe.

The match guard has its own key, separate from the canonical writer lock that every canonical
transaction of the ingestion pipeline takes. The sample seed and direct KML/JSON imports take the same lock. Only a second matcher trips the guard. Another process that is inside a
canonical transaction (a review-flag refresh, a canonical rebuild, an activation of a linked
record) does not: the matcher's transactions wait for that transaction to end, and the other
process waits for the matcher's current transaction, not for its whole run. The exception is
a consolidation sweep, which plans merges from one read and applies them in later
transactions: it holds the writer lock from its first read to its last merge, so writers in
other processes wait for the whole sweep. Lock keys are registered in
[`lib/ingestion/locks.ts`](../lib/db-map/lib/ingestion/locks.ts).

A record that cannot be located from its own data is dropped automatically and does not
hold up its file; see [unlocatable records](#unlocatable-records-are-dropped).
Recognized record validation failures are quarantined with durable issues; independent records
continue and the run ends partial. Ten consecutive validation failures in one stage trip a
systemic circuit breaker. Authentication, billing, unexpected provider shapes, database, schema,
source-lock and lineage faults stop globally. Non-POIs are explicitly skipped downstream.
All canonical mutations use one process lane and the existing database-wide canonical lock.
Linked embedding/geocode activation refreshes canonical build inputs in that same transaction;
unlinked records activate independently.
Geocoding stays at one request per second. Embeddings batch up to 32 records, with a two-second
maximum collection wait and one embedding request in flight. At 1,000 normalized records waiting
for downstream verification, normalization pauses until the backlog drops below 500.

Scheduler idleness requires a stable dependency pass: if work finishes during a claim query,
the scheduler scans dependencies again before exiting. Before report/global verification it
also checks that every selected task outside quarantined or operator-excluded records has
finished. Remaining work with no active/ready tasks stops with `scheduler_stalled`, including
stage/state counts for diagnosis; it never establishes completion. Limited stop points and
provider-budget pauses retain their normal incomplete outcomes.

Database failures retain structured `error.database` evidence: checkout versus query operation,
pool capacity, total/idle/waiting clients and up to 20 oldest connection holders with stage,
record/attempt identity and hold duration. The managed source-lock connection is labeled.
No SQL, parameters or credentials are retained. A local pool checkout timeout has code
`database_pool_checkout_timeout`; it stops globally and does not enter provider cooldown or
automatic query replay. A pending provider request aborted by a systemic failure preserves
that original error. See the [pool API](https://node-postgres.com/apis/pool) and
[Node abort semantics](https://nodejs.org/api/globals.html#abortsignalreason) for the client behavior.

Terminal packets include structured `execution_error` and recent attempt errors. Their
`current_stage` is the earliest unfinished cohort stage, which may differ from the last failed
record attempt. Use both when locating the failure. A historical connection timeout without
pool evidence does not prove a leak or an infrastructure outage; check current admission and
database availability, then validate the pinned affected record before deciding to resume.

Three distinct questions need distinct evidence:

1. **What happened in this invocation?** Execution and attempt history, provider requests,
   timestamps, errors, and local journal.
2. **Did this selected run finish?** All requested stages completed, report and global lineage
   verification and selected-record output checks passed, and the run has `status=succeeded` with `verified_at`.
3. **Is the category complete?** Every expected source/file is accounted for, intended records
   reached acceptable outputs, exclusions are reviewed, and quality checks pass. A successful
   sample or zero match-ready rows does not answer this question.

## Durable state

| Object                                                       | Meaning                                                                                                                                          |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `research_ingest_runs`                                       | Logical task: source, category, file version/hash, options, pipeline versions, current stage, stop reason, verification time.                    |
| `research_ingest_executions`                                 | One process invocation of a run: host, PID, options, start/finish, five-second heartbeat, outcome and error. A resume creates another execution. |
| `research_ingest_control` / `research_ingest_control_events` | Persistent maintenance gate, ownership token/reason, and append-only operator actions.                                                           |
| `research_ingest_run_items`                                  | Fixed source-record IDs and observation IDs selected after extraction; resume never expands a sample.                                            |
| `research_ingest_attempts`                                   | One attempt at a stage/target: execution, input IDs, output IDs, timing, structured error. Retries append rows; old errors remain.               |
| `research_ingest_run_records`                                | Extraction ordinals, identities, payload hashes and outcomes. The original file is the replayable extraction input.                              |
| `research_normalization_requests`                            | Provider request/response, tokens, cost and latency, linked to exact run and attempt for managed work.                                           |
| `research_pipeline_jobs`                                     | Older mutable normalization job state. Useful diagnostic evidence, but not the execution history or managed resume authority.                    |

Attempts are inserted as `running` before work. They finish as `succeeded`, `reused`,
`skipped`, `failed`, `blocked`, `waiting_budget`, or `paused`. A record refused or cut short
because the run was stopping finishes as `paused` or `interrupted`, never `failed` (see
[interruptions](#interruptions-are-not-failures)). When a replacement worker
owns the source lock, unfinished attempts of the resumed run become `interrupted` and retries
append new attempts. Completed record attempts are skipped on resume while their outputs remain valid; missing or changed downstream outputs are checked again, then recomputed where supported or reported as blocked. Report/verify rerun.
The JSON output from an attempt identifies its normalization, geocode, embedding, canonical,
or build artifact where applicable. Location enrichment binds an artifact to the exact normalized source point, including when no provider call is needed.

Normalization activation persists the deterministic coordinate result, including clearing
invalid `(0,0)` or out-of-range pairs and applying detected swaps or URL coordinates.
A geocode is retained only for the same normalization artifact with a valid coordinate pair
and a matching geocode artifact. A changed point retires the old membership before matching
again. Exact normalization-cache reuse checks this projection too: a mismatched projection
reactivates the saved normalization without another LLM call. This repairs activation rather
than changing the immutable model-output contract or invalidating all older normalizations.

`research_pois` holds current projections and active artifact pointers. Immutable observations,
normalizations, geocodes and embeddings preserve provenance. Active
`research_canonical_memberships` are authoritative; `canonical_poi_id` is a lookup cache.
`canonical_poi_builds` / `canonical_poi_build_inputs` show how map output was built.
`research_match_decisions`, overrides, consolidation memos and redirects preserve match history.

## Command scope and limits

File paths resolve from the repository root and must be under `data/poi/`. Categories must
exist in the code-owned taxonomy and are explicit on new runs. Known files use the source
registry; other flat JSON/JSONL/CSV files use a derived source slug and generic extractor.
Inspect the printed source. Wrapper/nested formats need extractor configuration. See the
[capture spec](poi-research/capture-spec.md) before adding sources.

| Control                                    | Behavior                                                                                                                                                                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--limit N`                                | Positive integer; caps extraction selection and freezes at most N records for every record stage. Not a time limit; hashing/parsing can still scan a large file.                                                                                 |
| `--record ID`                              | Exact **source record ID**, not research UUID; defaults to a one-record limit. Useful for a failure late in a file.                                                                                                                              |
| `--stop-after STAGE`                       | Pause after extract, normalize, geocode, embed, match, canonical, consolidate, or report. Verify is the final stage. Exit code 2 indicates deliberate incomplete work.                                                                           |
| `--resume UUID`                            | Same managed run/cohort; new execution. Preserves original options; clears the old stop point. Only a new stop point, dry-run, `--unlimited`, and optional provider limits may be supplied.                                                      |
| `--from STAGE`                             | New run starting record-stage processing at that stage; extraction and scope selection still happen. Skipped prerequisites must already exist. Prefer resume for failures.                                                                       |
| `--dry-run`                                | Resolve/hash file and print effective options, without writes/provider calls. Does not parse/validate all rows or simulate the pipeline.                                                                                                         |
| `--reprocess normalize`                    | New run with a stable run-specific normalization generation; recomputes once, then resumes using that generation's cached result.                                                                                                                |
| `--reprocess extract` / `all`              | Replay extraction; `all` also forces normalization. Other forced stage values are rejected. Downstream work follows invalidation/readiness, not a blanket reset.                                                                                 |
| `--retry-failed`                           | Freeze records currently in failed/stale normalization state. It is a new repair selection, not a substitute for resuming the failed run.                                                                                                        |
| `--shadow`                                 | Evaluate normalization without activating its output; pause after normalization. Original shadow option persists on resume.                                                                                                                      |
| `--no-llm`                                 | Deterministic normalization, matching and descriptions. Does not disable geocoder or embedding calls. Degraded output does not validate the LLM path.                                                                                            |
| `--max-llm-requests N`, `--max-cost-usd N` | Normalization budgets per execution, checked between records. Cached/deterministic results remain usable at zero budget. Repair/fallback within a record may exceed the threshold. Not a hard monetary cap and not a budget for matching/fusion. |
| `--unlimited`                              | Removes request, cost and geocoder caps, including inherited caps on a resume. Cannot be combined with finite provider limits. Does not change the pinned file/record cohort. The [provider runaway guard](#provider-runaway-guard) still applies. |
| `--geocode-limit N`                        | Optional geocoder-call cap per managed execution; cache hits do not consume it. Managed runs have no default cap. Standalone `ingest:geocode` retains its 4500-call default. No shared daily-quota enforcement.                                  |
| `--consolidate`                            | Explicit global canonical sweep, with audited pair adjudications and merge groups. Incompatible with limited/record runs. Usually a manually launched long job; agents may operate it when required by the task.                                 |

A paused/blocked/budget-limited run exits 2 (pnpm prints its nonzero-exit banner); failure
exits 1; successful verified work exits 0. An empty selection is `partial`, not success.
A run beginning with `--from` only certifies its requested suffix and the integrity checks,
not that it regenerated all upstream data. A `--no-llm` success can contain degraded output.

## Continuing efficiently

`ingest:run <file> --category <category>` creates a **new logical run**. To continue interrupted
work, use the exact UUID printed by that process:

```bash
pnpm --filter @lib/db-map ingest:run --resume <uuid>
```

Resume preserves the original cohort, options and successful checkpoints. For a capture moved
within the repository, it reads the current path from that run's source-file identity while
retaining the originally submitted path in historical run options. A path-only move must
reconcile the inventory and source-file identities before resume; a new file path alone starts
a separate file history. Resume selects unfinished stage items in PostgreSQL instead of
visiting each completed item in application code. This is
per-record completion, not a highest-ID cursor: earlier failed or invalidated items remain eligible
when later items have already completed. Source IDs need not be numeric or sequential.

New runs reuse existing normalization caches through the normalizer's exact identity checks.
Resumes adopt valid normalization attempts only when their observation and active artifact IDs
still match. `research_ingest_tasks` holds record/stage dependencies, claims and outcomes.
Claims use `FOR UPDATE SKIP LOCKED`; activation checks the claim token, execution and observation
inside the same transaction as artifact, attempt and task writes. Abandoned tasks can be reclaimed
after the predecessor has stopped. Successful artifacts survive a stopped invocation; external
provider delivery is at least once, so a lost response can still be billed again.

Record verification certifies the exact observation, normalization, coordinates, embedding,
membership and canonical build. File completion additionally requires a successful full-cohort
global verification at least as recent as the active artifacts and record proofs. A later sample
cannot hide a compatible full-file continuation or certify an entire file. Shadow normalization
never activates its output. Optional finite normalization budgets serialize admission to preserve
threshold behavior; full imports and resumes use `--unlimited` and have no mandatory deadline.

### Shared agent and human observability

`ingest:overview --json` and loopback `GET /api/overview` consume the same versioned assessment.
The CLI works without the dashboard. Database evidence is read in one repeatable-read, read-only
transaction; local job/intent/process evidence has its own observation time. Unknown evidence
blocks launch recommendations. Missing components never become an empty healthy summary.

```sh
pnpm --silent --filter @lib/db-map ingest:overview --json
pnpm --silent --filter @lib/db-map ingest:overview --run <run-uuid> --detail --json
pnpm --silent --filter @lib/db-map ingest:overview --file <logical-path> --json
pnpm --silent --filter @lib/db-map ingest:overview --limit 100 --offset 100 --json
pnpm --silent --filter @lib/db-map ingest:doctor --run <run-uuid> --json
pnpm --silent --filter @lib/db-map ingest:issues list --run <run-uuid> --json
```

The default returns 20 files, reconciled worker and queue evidence, eight recent terminal
executions, coverage totals, and scan receipts. The [status triage](ingestion-agents.md#inspect-ingestion-status)
explains how the coverage totals handle missing files and how to pin evidence to an ID. Queue receipt
coverage and current inventory coverage are shown separately. The overview reads journals without rewriting them.
Metrics cover the latest 1,000 attributed calls and completed attempts. Check the pinned execution and
job receipt for earlier failures and recovery.
Provider calls include admission wait, response latency, requests, batch size, known/unknown cost,
model, prompt/cache/completion/reasoning tokens when supplied, HTTP status and quota headers.
Attempt timing separates provider, database round trips and remaining local work. Batch calls
are attributed to all participating attempts without counting one call repeatedly. No credentials,
raw provider payloads or SQL parameters are included. Legacy normalization telemetry is labeled
separately. Measured findings and optimization hypotheses have different confidence labels.

The payload's TypeScript contract and JSON Schema live in `lib/db-map/contracts/ingestion-*`.
API filters are `run`, `file`, `limit`, `offset`, `detail=1`; `inventory=1` includes the original
inventory projection so the dashboard can refresh both panels with one database snapshot.
Detail/doctor also returns five pending/paused/quarantined/budget-held task samples per stage/state.
Focused status, control and trace interfaces remain the drill-down tools.
Hourly Node checks persist committed progress separately from latest attempted work and task counts
in each job journal; they do not invoke a model for healthy progress.

`research_ingest_inventory_scans` records checkout, commit, stable host ID, scan start/end,
outcome and errors. Its exclusive advisory key `(91832,3)` is distinct from the shared worker /
exclusive maintenance key `(91832,1)` and admission mutex `(91832,2)`. New workers and jobs also
record a persistent installation UUID plus process start time. Legacy hostname reconciliation
remains conservative. A stored PID alone never authorizes signaling.

`data/poi-research/expected-captures.json` accounts for the audited 248 captures, required imports,
supporting captures and explicit review/exclusion reasons. It holds expectations, not progress.
Structural completion, degraded output, sampled quality acceptance and category completeness
are separate. No quality acceptance is inferred from an exit code or a few valid coordinates.

After inspecting an issue, repairs require quiescent owned maintenance. Retry clears the affected
stage and descendants while retaining attempts and earlier successful artifacts. Explicit exclusion
retires the record/membership, rebuilds affected canonical output and records the operator reason;
no automatic exclusion is performed. Quality review is an auditable statement about inspected
current-capture sample records, not proof that an entire category is complete.

```sh
pnpm --silent --filter @lib/db-map ingest:issues resolve --issue <issue-uuid> \
  --maintenance-token <owned-token> --action retry --reason '<diagnosis and repair>' --json
pnpm --silent --filter @lib/db-map ingest:issues resolve --issue <issue-uuid> \
  --maintenance-token <owned-token> --action exclude --reason '<reviewed exclusion>' --json
pnpm --silent --filter @lib/db-map ingest:quality review --file <logical-path> \
  --decision accepted --records <source-id,source-id> --reason '<sample evidence>' --json
```

### Recover one reviewed exclusion

When a repaired normalizer is ready to retry an excluded record, check the issue,
current capture hash, extractor version, natural ID and exclusion reason first. Use
a fresh supervised cohort with `--record` set to the reviewed ID. A normal run can
reuse the completed extraction and still find the old row retired. Explicit
extraction replays the captured row and reactivates it. A limit alone selects by
file order and can reactivate other retired rows. Use `--reprocess all` when the
failed normalization also needs a fresh attempt. For the reviewed BGCI GardenSearch
case, run:

```sh
pnpm --silent --filter @lib/db-map ingest:supervise smoke --timeout-seconds 60 -- \
  data/poi/botanical_gardens_data/bgci_gardens_full.json --category botanical_garden \
  --record 3903 --reprocess all --max-llm-requests 2 --max-cost-usd 0.10 --geocode-limit 4
```

A bounded replay of a completed file writes its own extraction attempts and run
items. The file keeps its whole-file status, row count and completion time. Read
those values back, confirm the original exclusion and the disposition of other
retired records, then check the new record's verification, provider calls and
published fields. Extraction clears retirement before normalization and verification.
If the run stops downstream, check the record's current state and diagnose the
pinned execution before resuming. A fresh whole-file run includes the other retired
members and cannot reuse another run's operator exclusions. Account for every
remaining retired member before starting fresh whole-file verification.

## Bounded stage diagnostics

```bash
# Choose the failing record directly; validate normalization with a small provider budget.
pnpm --filter @lib/db-map ingest:run <file> --category <category> --record <id> --stop-after normalize --max-llm-requests 3 --max-cost-usd 0.05

# Continue the SAME record through geocoding/embedding, then matching and verification.
pnpm --filter @lib/db-map ingest:run --resume <uuid> --stop-after embed
pnpm --filter @lib/db-map ingest:run --resume <uuid>

# A deterministic sample; embedding/geocoding can still call providers if continued.
pnpm --filter @lib/db-map ingest:run <file> --category <category> --limit 3 --no-llm --stop-after normalize

# Validate a normalizer change against an exact record without activating the result.
pnpm --filter @lib/db-map ingest:run <file> --category <category> --record <id> --reprocess normalize --shadow
```

Resuming a sample does not drain the remaining source. After validation, the operator starts a
new full file run. Do not loop small batches as a disguised full background import.

## Investigating the latest attempted run

```bash
pnpm --filter @lib/db-map ingest:status
pnpm --filter @lib/db-map ingest:status --source <source> --category <category>
pnpm --filter @lib/db-map ingest:status --run <uuid> --json --limit 10
pnpm --filter @lib/db-map ingest:trace --source <source> --record <id>
pnpm --filter @lib/db-map ingest:trace --canonical <uuid>
```

`latest` orders by the latest execution start (including resuming an older run), falling back
to run creation for legacy records. Pin the returned UUID before investigating further.
The compact view shows scope, execution identity, stage outcomes, recent work, unresolved
attempts, stop reason and resume command. JSON adds exact input/output IDs, errors and source
state/artifact samples. Samples are capped at 1–20 per section, not a full history export.
Queries use a consistent read-only snapshot and timeouts.

1. Inspect the latest execution and unresolved attempt. Distinguish **started work** from
   **committed results**. A stale heartbeat (over 30 seconds) is suspicion, not proof of death.
2. Read the error, input IDs, output IDs and prior attempts for that target. Trace its raw
   observation, provider response, active artifacts, membership and canonical build.
3. Fix the earliest broken stage. A schema/evidence rejection differs from a provider outage,
   a remembered geocode miss, or an intentional budget/stop limit.
4. Resume the pinned UUID. The worker acquires its source lock before recovering unfinished
   attempts; it refuses if another managed worker owns the source. File hash, extractor and
   pipeline version changes require a new run. Replaced/deleted pinned observations or changed
   active normalization output also refuse resume rather than silently mixing data.
5. Recheck status, trace representative output, and report category coverage separately.

When bounded status is insufficient, follow the shared agent setup's
`~/.agents/skills/database-query/SKILL.md` and use its read-only role on the registered target
for the pinned run. On a host with that setup, save the query below to a private file, replace
`<execution-uuid>`, and run
`~/.agents/bin/agents-sql query map-dev --timeout 15 -f /path/to/query.sql --csv` for a
development run. If the shared tooling or read-only target is unavailable in this checkout's
environment, use an approved host with the registered target to run the query.

```sql
-- Execution totals, including failures outside the rolling overview window.
SELECT provider, operation, status, http_status, count(*) AS calls,
       min(started_at) AS first_call, max(started_at) AS last_call,
       sum(estimated_cost_usd) AS known_cost_usd,
       count(*) FILTER (WHERE estimated_cost_usd IS NULL) AS unknown_cost_calls
FROM research_ingest_provider_calls
WHERE execution_id = '<execution-uuid>'::uuid
GROUP BY provider, operation, status, http_status
ORDER BY provider, operation, status, http_status
LIMIT 50;
```

`first_seen_at` means insertion and `last_seen_at` means source observation, not a general
update time. Use stage artifacts and attempt output IDs for downstream write evidence.
Source-wide sections of status/report include other runs; they do not prove run attribution.

## Process control and maintenance

Use the same typed CLI from terminals, agents and automation. JSON output is the machine
interface; operator actions are recorded in `research_ingest_control_events`.

```bash
# Discover recorded workers, host/PIDs, source locks and local script candidates.
pnpm --filter @lib/db-map ingest:control list --json

# Gracefully stop one run or all currently recorded managed runs, and wait for evidence.
pnpm --filter @lib/db-map ingest:control stop --run <run-uuid> --wait-seconds 30
pnpm --filter @lib/db-map ingest:control stop --all --wait-seconds 30

# BEFORE changing ingestion runtime code, profiles, in-use inputs, schema or shared data:
pnpm --filter @lib/db-map ingest:control maintenance enter --reason 'Describe the change' --wait-seconds 30
pnpm --filter @lib/db-map ingest:control list --json
# Proceed only when quiescent=true; retain the printed maintenance token.

# Optional: repair an abandoned LOCAL execution label after proving absence and released locks.
pnpm --filter @lib/db-map ingest:control reconcile --execution <execution-uuid>

# After edits/static checks, reopen admission for bounded validation or an intended resume.
pnpm --filter @lib/db-map ingest:control maintenance exit --token <maintenance-token>
pnpm --filter @lib/db-map ingest:run --resume <run-uuid>
```

Maintenance is persistent, database-wide, and independent of the operator process. It rejects
new managed workers, requests existing workers to pause, and is also checked on heartbeats.
Admission and gate changes share a transaction mutex; each admitted worker holds a shared
lifetime lock even before creating its run. This closes the startup/discovery race. A source
session lock still excludes overlapping work for that source. Exit requires the current gate's
token, preventing accidental replacement of another operator's maintenance session. Tokens are
coordination identifiers, not secrets or authentication. Inspect owner/reason before reopening.

Entering maintenance or stopping exits 0 only when the requested stop is confirmed; exit 2 means
not confirmed within the wait budget (0–60 seconds). The gate and stop requests remain active on
timeout; never start editing just because a pause was requested. Inspect again with `list`,
allow the current provider request to finish, or investigate a stuck worker. The old `ingest:pause`
command and dashboard pause button only request a pause; they do not wait for process exit.
Stopping all is a snapshot operation; maintenance additionally prevents new admission.

Evidence is deliberately separate: stored `running`, stale heartbeat, source locks, admitted
workers and local PID presence can disagree. A local PID may have been reused, so the CLI never
signals a process just because its PID matches a database row. For necessary targeted termination,
verify host, PID, command and process start time with host tools first; use SIGTERM before forced
termination. Never kill all Node/pnpm processes. Reconcile only accepts an absent local worker
while maintenance is enabled and locks are released; it preserves errors and marks unfinished
attempts interrupted without claiming to know why the worker exited. Remote/unknown PIDs require
host inspection; no forced termination or remote process supervision is hidden in this CLI.
Host identity checks accept case differences and a single `.local` mDNS suffix on the same short
name, including a trailing DNS dot. Other fully qualified names must match in full; a shared
first label alone is insufficient evidence that a remote host is local. PID presence still does
not establish process identity or authorize a signal.

Managed admission covers connected hosts using the updated runtime. Local `ps` discovery also
flags standalone ingestion/import scripts conservatively, but cannot discover arbitrary wrappers,
other checkouts or remote standalone writers reliably. Stop those explicitly on their host; a
maintenance flag cannot fence old code that does not honor it. Prefer managed orchestration for
writable work. Read-only diagnostics remain available during maintenance. Dashboard inventory
shows the gate's reason; lifecycle commands run in the terminal, without a web shell endpoint.

On macOS, a non-dry-run managed worker holds `caffeinate -i -s -w <worker PID>` while it runs.
This prevents idle sleep and, on AC power, system sleep that could drop its PostgreSQL session
and source advisory lock. The guard has its own process group so supervisor SIGTERM or
terminal SIGINT leaves the assertion active while the worker finishes its current record.
Normal cleanup stops the guard; `-w` releases it after abrupt worker death. Battery power, lid closure,
explicit sleep, and network/database outages can still interrupt a connection. If the lock
client errors, the worker journals the PostgreSQL error and exits immediately; it never
continues writing without the session lock. Inspect the worker log and local journal, confirm
process/lock quiescence, then resume the pinned run rather than starting a new cohort.

For implementation changes, keep maintenance on through edits, migrations and static checks.
Reopen for bounded integration/provider validation only after code is ready; re-enter before
further edits if validation fails. Resume old runs only when stored file/pipeline versions and
artifact semantics remain compatible. A performance/control-only change need not discard the
cohort; input/prompt/schema changes may require version bumps and a new run. Do not automatically
restart all previously running jobs. Report final gate state and which runs remain paused.

## Pausing and crash recovery

### Fireworks GLM configuration

The shared LLM client defaults to Fireworks serverless
`accounts/fireworks/models/glm-5p3-flash` at
`https://api.fireworks.ai/inference/v1`, using shell-injected `FIREWORKS_API_KEY`.
This covers normalization, prose dates, match adjudication, and description fusion.
There is no separate thinking model ID. `LLM_PROVIDER` and `LLM_BASE_URL` accept
only the Fireworks values, and `LLM_MODEL` must start with `accounts/`, the prefix of a
Fireworks resource ID; the client rejects anything else before accessing a key or sending
a request.
See [.env.example](../.env.example) for the non-secret configuration catalog.

`LLM_THINKING_BUDGET_TOKENS` defaults to 256 for GLM and must be a positive integer.
The client sends the integer as `reasoning_effort`; GLM 5.3 is a thinking-only
model and rejects disabling thinking. It never also sends `thinking`, because
Fireworks rejects both controls together. Each call adds this allowance to its
final-answer allowance to form total `max_tokens`: normalization uses 1800 + 256
= 2056; short date answers use 64 + 256 = 320. The cap leaves room for a final
answer but does not guarantee valid or complete JSON. An explicit
`accounts/fireworks/models/deepseek-v4p1-flash` override defaults to 2048 and
requires at least 1024 for a hard cap; smaller V4.1 values do not enforce a cap.
See the [chat API](https://docs.fireworks.ai/api-reference/post-chatcompletions).

Only final `message.content` is parsed/stored; separate reasoning content is not
added to JSON or retained in the request journal. The supported OpenAI-style
`json_schema` wrapper is retained; see [structured outputs](https://docs.fireworks.ai/structured-responses/structured-response-formatting).
A JSON-object fallback only follows an explicit unsupported-format 400/422,
not authentication, credit, thinking configuration, or invalid-schema errors.
A `length` finish reason stops without repeating the same inadequate token cap;
the failed request retains any returned usage/cost. Review the output/thinking
allowance before resuming instead of treating truncation as a provider outage.

`LLM_SERVICE_TIER` defaults to `priority`, sent as `service_tier: "priority"` on
all shared Fireworks chat calls. Set it to `default` to explicitly select Standard;
other values fail configuration validation. A rejected Priority request never silently
downgrades. [Priority admission](https://docs.fireworks.ai/serverless/serverless-modes)
reduces load shedding during congestion; it shares rate limits with Standard and does
not guarantee recovery from an infrastructure outage or faster generation. Keep existing
token caps, structured output and bounded recovery regardless of tier.

The fallback estimate uses [serverless prices](https://docs.fireworks.ai/serverless/pricing),
checked 2026-10-14: GLM Standard costs $0.15 input, $0.03 cached input, and $0.50
output per million tokens; Priority costs $0.1875 / $0.0375 / $0.625. An explicit
DeepSeek V4.1 override retains its own $0.30 / $0.006 / $1.20 Standard rates; Priority
is also 1.25 times those rates. Completion tokens include thinking and are counted once.
Provider-reported cost takes precedence, including zero. Fallback pricing uses the
response's `service_tier` when supplied, otherwise the requested tier; it remains an
estimate. Unknown models/served tiers or missing/malformed usage remain unknown cost.
Managed provider-call `concurrency` metadata records `service_tier_requested` and
`service_tier_returned`; the latter is null when the response omits it, so requesting
Priority is not reported as proof of the tier actually served. Per-record repair,
fallback, lost-response and non-normalization spending retain the limits in the budget
table above.

Captured primitive attributes are authoritative in the resolver even if the
model omits or contradicts them. Zero and false survive. Known rating, review-count,
price, vehicle-length/site-count and campground boolean strings are typed by code;
hookup amperage, big-rig/pull-through/back-in flags are included. Opaque IDs and other text
remain intact. Each retained captured attribute receives its exact source path.
Additional model attributes need an exact primitive value at a cited input path;
the evidence field must identify that attribute key (`attributes.<key>` or the key itself).
Generic `attributes` evidence cannot donate a matching scalar to an unrelated extra.
container-only, missing or contradictory evidence cannot activate an invented value.
Discarded extras retain `attribute_dropped_*` diagnostics without degrading an otherwise
valid record. Unsupported core fields still degrade it; source conflicts retain the captured value.
Nested captured data remains in immutable raw observations and may support such
additional scalar attributes. Malformed attribute/evidence arrays fail validation
and use the existing bounded JSON repair path.

Unusable normalization output (invalid JSON/schema, empty final answer or truncation) gets
one contextual repair; truncated/empty output uses a final-answer allowance four times the
first (7,200 tokens), which is not part of the normalization cache identity.
If a provider rejected `json_schema`, the separately audited `json_object` compatibility fallback
also remains the format for output repair. A failed repair never starts another repair.
After that repair, malformed JSON or invalid normalization fields become a quarantined
record-validation issue. Provider/authentication and audit/database failures retain their
global recovery or stop behavior; they are never relabeled as a bad record.
For BGCI GardenSearch, a provider `finish_reason` of `length` can select
`bgci-survey-repair-v2` for that repair. The recorded request retains all captured
fields and the original area, visitors, staff, policy, organization type and education
resources survey entries. The last two help distinguish a visitor destination from an
institution. Other survey entries and the truncated reply are omitted from the retry.
Each cited path must resolve in the reduced packet. Classification may also cite the
declared category as context alongside source evidence. Candidate IDs and array
positions stay stable. The retry omits candidate path hints that do not resolve.
The resolver preserves numeric survey facts and an
explicit Accessibility policy topic with paths into the original source. The policy
topic records what the garden says its policy covers.
Successful first-pass artifacts keep their cache identity. A previously excluded
BGCI record requires a new reviewed run pinned to its source ID. The prior exclusion
remains part of the run history. Follow [managed maintenance](#process-control-and-maintenance)
before changing worker code or repairing shared records.

Matching now requests a strict two-field JSON schema (`same_place`, `reason`) and validates
both fields in code. It allows 512 final-answer tokens initially and 1,024 for its one output
repair, plus the configured thinking allowance. A second invalid match becomes an explicit
record validation issue, never an implicit match decision. Authentication, unsupported-schema,
database and transport failures are not output repairs; existing transient recovery remains
separate. Invalid matching replies are retained in the private execution journal with provider
call IDs; every real managed request uses the shared provider telemetry and limiter.
Use `pnpm --filter @lib/db-map ingest:test-output-repair` for provider-free failure injection.

Provider-backed normalization cache identity includes provider, endpoint, model,
thinking allowance, output allowance and semantic request settings. Admission tier is
excluded from semantic identity: the historical `service_tier: "default"` key is retained
in the hash for compatibility, while the actual wire tier is recorded separately. Switching
Priority/Standard therefore preserves existing cache hashes and successful checkpoints.
Changes to semantic settings produce a new cache identity for unfinished/newly selected
records. Managed resume still preserves
already completed checkpoints and their original provenance; it does not rewrite
the entire prior run using a new provider. Current resolver/prompt versions are
hybrid-v6 / poi-normalize-v4; both are in the cache key, so older resolver cache results
cannot be reused for pending work. Only a run whose stored pipeline versions all equal the
current ones can resume (`compatibleCheckpointVersions()` is empty); any version drift
requires a new run, and records from older logic are handled as
[outdated data](#outdated-data-re-ingest-never-upgrade). Use an explicit new reprocessing run
only when a reviewed quality issue requires that extra work. Deterministic-only
cache keys retain their existing shape. Normalization request rows record the full
non-secret request body, including effective thinking and output limits.

Final successful scope verification records its effective pipeline versions and execution ID
in `research_ingest_runs.counters.verification`. Inventory uses this verification version for
whole-file proof while preserving the original run/artifact versions. A run from other
pipeline versions never advertises a resume command.

Run `pnpm --filter @lib/db-map ingest:test-llm` and
`pnpm --filter @lib/db-map ingest:test-provider-recovery` for mocked provider checks.
Run `pnpm --filter @lib/db-map ingest:test-normalization` for source-attribute and
version guards, and `pnpm --filter @lib/db-map ingest:test-normalization:integration`
for an isolated provider-free resume check against the development database.
Management account/model reads can verify key validity and model availability without
inference billing; they do not prove sufficient credits, successful inference, JSON
quality or end-to-end ingestion. Before unattended imports, validate a new 1–5 record
managed smoke through the necessary stages. Full imports require no spending allowance, unknown-cost approval, ETA or overall deadline.
Follow [agent operations](ingestion-agents.md) for execution.

### Transient provider recovery

Managed normalization, geocoding, embedding, matching and canonical work automatically retry the **same record**, within the same execution,
for HTTP 429/5xx, network errors and request timeouts. Ordinary code owns the cooldown; it does
not invoke an agent, restart ingestion, expand the frozen cohort, or bypass a record dependency.
Authentication/configuration errors, invalid
model output, and database errors do not enter this recovery loop.

The default allows five additional attempts per record, with delays of 30, 60, 120, 240 and
300 seconds plus up to one second of jitter. `Retry-After` (seconds or HTTP date) is a minimum,
even for a non-JSON 429/5xx response. No retry starts after the record's 15-minute recovery
window; an in-flight record can finish afterward, subject to existing 180-second timeouts per
HTTP call (including format fallback/repair). The window bounds retry scheduling, not a hard kill.
A requested delay that cannot fit ends recovery rather than retrying early. There is no
lifetime execution retry cap that a long healthy import can exhaust. Exhaustion fails with stop reason
`provider_recovery_exhausted`; successful checkpoints remain resumable.

Each managed retry appends a new stage attempt and rechecks the execution's normalization
optional provider limits. Hidden HTTP retries are disabled for managed requests. The shared limiter halves concurrency
and applies a provider-wide cooldown on 429/503, honors Retry-After and observed quota headers,
then restores one slot after 15 healthy minutes. Failed requests, repair
requests and JSON-format fallbacks all count as request rows. Existing per-record repair and
fallback calls can still exceed a threshold within a record; these are not universal hard
billing limits. A response lost in transit may have unknown cost and may be billed twice on
retry. Unknown cost is not proof of zero spend.

During cooldown the source/admission locks and five-second heartbeat remain active. Pause,
maintenance and signal requests end the wait within one second of being observed (remote
requests first need a heartbeat); no new provider attempt starts afterward. The smoke
supervisor's original deadline still applies, so a smoke interrupted during recovery is
incomplete, not successful. Use mocked failure injection to test long cooldowns without
provider spend: `pnpm --filter @lib/db-map ingest:test-provider-recovery`.

`ingest:status` prints the current execution's recovery state. JSON includes
`run.counters.providerRecovery` (target, retry time, counts and last state); the local journal
retains every recovery event, and stage attempts retain HTTP status, retryability and
Retry-After. Terminal supervisor evidence includes recovery state and normalization usage
joined to the exact execution ID. Unrestricted executions suggest `--resume UUID --unlimited`,
which clears historical provider caps while preserving checkpoints. Unknown costs are telemetry,
not an admission or approval requirement. If an operator explicitly selects finite caps, the
suggested resume subtracts recorded usage from those optional caps. A bare resume of an old
capped run retains its original limits; pass `--unlimited` for continuous execution.

```bash
pnpm --filter @lib/db-map ingest:pause --run <uuid>
pnpm --filter @lib/db-map ingest:control stop --run <uuid> --wait-seconds 30
pnpm --filter @lib/db-map ingest:run --resume <uuid> --unlimited
```

The first Ctrl-C or SIGTERM requests a stop after the current unit. A remote pause is noticed
on the next five-second heartbeat. The current provider request/transaction is allowed to
finish; this is not instantaneous cancellation. A second signal exits immediately.
Provider adapters have request timeouts, but retries may extend the total wait.

#### Interruptions are not failures

A record is interrupted when the execution stops admitting its provider call (a pause,
maintenance, a handled signal, a supervisor stop, a quota or budget stop, or a stop caused by
a failure elsewhere) or when the execution aborts while the record is in flight.
`scripts/ingest/interruption.ts` is the one classifier; stages do not match error text.

- The record keeps the state it had: `normalization_state` is untouched, its task becomes
  `paused` (pending again on resume) and it is never quarantined or counted toward the
  ten-in-a-row systemic stop.
- Its attempt finishes as `paused` (refused before anything was sent) or `interrupted` (cut
  short by an abort), not `failed`. A normalization request that was never sent leaves no
  request row, so it is neither a failed request nor part of `--max-llm-requests`. A
  request aborted in flight was sent and keeps its row.
- A run whose whole-run stage (consolidation) was refused ends `paused` with the stop's
  reason. An abort still fails the run once, for the abort's own cause.
- A run paused on request (`pause_requested`, `SIGTERM`, `SIGINT`) is resumable without
  diagnosis. The import queue stops as `stopped`, not `needs_attention`, and `resume`
  continues the same run after maintenance has ended. The queue never resumes by itself a
  run it watched being paused. A queue that is started on, or later reaches, a file whose
  earlier full run is paused on request adopts that run and resumes it, because listing the
  file asks for it to be imported; remove the file from the plan to keep it paused. A pause
  at the run's own provider caps or a `--stop-after` target still needs a decision.
- A supervisor stopped on request (`ingest:supervise stop` or a signal) reports `paused`
  only when the run is stored as `paused`; a worker that had to be killed, or whose run
  cannot be read, is `needs_attention`.
- A run that lost its heartbeat for good ends `failed` with reason `heartbeat_failed`, also
  when the stage that was running only saw the stop and returned as if paused. Another
  failure that ended the run first keeps its own reason.

One failed heartbeat statement (a 10 s statement timeout on a busy database) is retried at
the next beat; a second in a row, or any connection error, still ends the run.

Each managed invocation owns a PostgreSQL session advisory lock for its source. Heartbeats
use that connection; losing it terminates the worker. The matcher also holds its
global match guard during match/consolidation work. Locks protect managed workers; avoid
concurrent standalone mutations or cleanup, which do not share the managed source lock.

On an abrupt kill, the database may still say running. After acquiring the source lock,
a resumed worker marks abandoned execution/attempt rows interrupted, records that the exact
termination cause is unknown, and retries unfinished work. It does not invent an OOM, timeout,
or user-cancellation explanation. Historical legacy runs are not retroactively rewritten.

The printed `lib/db-map/.ingest-logs/<run>-<execution>.jsonl` journal preserves process-local
starts, outcomes, errors and signals when database writes fail. It is ignored by git and
best-effort: retain it with terminal output when investigating an outage. Database history is
the shared authority; a local result entry alone does not prove its audit update committed.

Recovery is **at least once**. Stage transactions and artifact caches make replay safe, but
process death between a provider response/data commit and saving the attempt outcome may
repeat a provider call. Do not promise exactly-once billing. Successful artifacts are reused;
failed attempts stay visible. Run/execution start and final states are updated transactionally, as is freezing the record cohort.

Legacy runs lack execution/attempt history. Status labels their weaker evidence explicitly;
mutable jobs and source-wide timestamps can suggest the stopping point but cannot reconstruct
missing history. `--resume <legacy-uuid>` creates a new managed run linked via
`resumed_from_run_id`, reusing valid data under the original file/options. It does not invent
legacy attempt records.

## Stage behavior and invalidation

- **Extract:** stable `(source_id, source_record_id)` identities; immutable raw observations.
  Each record commits separately and is replayable. Collisions and write failures stop
  advancement. A row with no ID field and no name or no location to derive one from is
  dropped (`rejected`, `missing_source_record_id`); more than half of a file in that state
  means the file was misread and stops it. A capture without an ID field gets a synthetic ID from name and locality; when
  several records would share one (the same market on four dates), each that carries a start
  date or year is re-keyed with it (a date read into one spelling, or a year; never
  free-text wording), whatever the record order. Records whose synthetic ID is
  unique in the file are untouched. A record that still shares a dated synthetic ID (same
  name, locality and date, different content) is dropped as a duplicate
  (`synthetic_identity_repeat`) instead of failing the file; undated records that share a
  name and locality, and records with their own IDs that collide, still stop it.
  Snapshot removals retire only after an unlimited successful extraction, never
  a sample or interrupted pass. That pass also retires identities an earlier stopped attempt at
  the same file version wrote and the capture no longer produces. The earlier attempt's extraction
  records for those identities are marked `duplicate` (`superseded_identity`), so coverage
  and later runs count only what the complete pass produced. Do not resume a failed run
  across a change to how IDs are derived; start a fresh run. File completion is recorded after retirement/finalization.
  Observation identity includes the raw SHA and a database-generated captured-field/POI-hint
  hash. An extractor mapping change creates a new immutable observation even when raw JSON is
  unchanged, refreshes staging and invalidates normalization. Identical mappings reuse their
  existing observation; old captured snapshots remain available. Bump the extractor version
  for a new extraction pass. Apply the mapping-identity migration only under quiescent
  maintenance and synchronize its matching INSERT conflict target before opening admission.
  MusicBrainz festival extractor v2 fills a missing street address from a single
  forward event-to-place `held at` relation when the event lacks a coordinate pair.
  The captured observation carries the linked place MBID and retains the original
  relation. A conflicting listed city or several venue relations leave the address
  unresolved. A point lookup needs a matching street and house number, or a matching
  venue name corroborated by the listed address or city. A conflicting house number,
  street or country is retained as rejected evidence. A lookup by venue name and
  city can then supply a precise point, followed by ordinary locality fallback.
  A linked-venue policy change can recheck a prior `venue_address_unconfirmed`
  rejection using the cached provider responses. For Hamilton, the regression
  starts with a v10 city marker and checks both outcomes through the map query.
  A confirmed venue replaces the city marker. A rejected namesake keeps the city
  evidence. A repeat run reuses the refreshed artifact in either case.
  Existing v1 runs resume on their original checkout. Switch versions under
  maintenance and use a fresh run for the v2 file version. [MusicBrainz relationship definition](https://musicbrainz.org/relationship/e2c6f697-07dc-38b1-be0b-83d740165532)
  Extractor v3 fills the location of an event that has none of its own (no coordinates,
  address, city, region or country) from the same dump, so a day or stage no longer drops
  when only its festival records the venue. It takes the nearest located parent event's
  location through `parts` relations, else the event's own `held in` area when its ISO code
  names a country (a subdivision also supplies its name as the region), else the city,
  region and country all its located child events share, without any child's point or
  address. `attributes.musicbrainz_location_from` records the relation and MBIDs; the raw
  event is unchanged. A festival and its days can sit in different shards, so extraction
  reads all 16 shards and stops if one is missing; replacing any shard therefore needs a new
  extractor version. Records with a location of their own keep their observation. A region
  or country lookup publishes with the `general_location` review flag.
- **Normalize:** deterministic facts plus evidence-validated model interpretation. Source/URL
  coordinates are authoritative; models cannot invent coordinates, contacts, or identifiers.
  Cache inputs come from immutable captured evidence, never derived projections. Keys include model, prompt/schema/examples/profile/normalizer versions.
  A profile's `listingDomains` drop directory pages from the official `website` (warning
  `listing_url_not_official`). `event-v2` adds `biennialfoundation.org`, whose records list
  their own directory page as the website. A source's own official site (Aurillac's
  `aurillac.net` is both `source_url` and website) stays official.
  Failed refresh keeps prior valid output and marks it stale. Accepted changes clear derived
  embeddings/geocode pointers, invalidate old geocoded coordinates, and refresh or retire
  memberships/builds according to match changes. Prompt output must retain the input UUID.
- **Geocode:** missing points use a forward provider lookup; a point's missing country, region and city come
  from the offline gazetteer, with no provider call. Forward queries and misses are cached. Missing locality or a remembered miss is `blocked`; rerunning cannot fix bad input.
  Successful/reused managed geocode completion requeues completed embed/match/canonical/verify
  checkpoints in the activation transaction, including on compatible older-geocoder resumes.
  Unchanged artifacts may be reused on reevaluation. City, region or country changes clear both
  the embedding vector and active embedding ID; address-only enrichment preserves them.
- **Embed:** normalized POIs need a stored embedding in the managed pipeline. Managed
  execution collects up to 32 records per request, waiting at most two seconds, and still
  checkpoints each record. Records arrive from the geocode stage about one a second, so
  batches are usually small (the mean was 1 in the last measured run). Standalone embedding
  also batches, but does not provide the managed execution ledger.
- **Match/build:** source coordinates, normalized name/category and embedding stage completion
  feed matching. Decisions, memberships and canonical rebuilds commit together. Managed LLM
  adjudication/fusion errors propagate as failures instead of silently falling back to success.
- **Consolidate:** optional global sweep; pair requests and group merges have nested attempts.
  Existing verdict memos and committed groups support resuming. Reaching the ten-pass bound fails explicitly; resume continues from committed merges and checks convergence. It can be expensive even when
  row matching is limited, so limited managed runs cannot request it.
- **Report/verify:** report failure captures the child output tail. Lineage checks cover
  membership caches, visible canonical membership, build-input counts, dangling artifacts,
  and redirect targets. Success is recorded only afterward. These are structural checks,
  not proof of geographic or editorial quality; they are global and may expose unrelated faults.

Standalone `ingest:extract`, `normalize`, `geocode`, `embed`, and `match` remain compatibility
and maintenance tools. They have their own flags and weaker audit semantics. Prefer managed
runs for new work and record-specific repairs; inspect each parser before using standalone
commands. Their dry-run/provider behavior is not the same as managed `ingest:run --dry-run`.

## File inventory and dashboard

Run `pnpm --filter @lib/db-map ingest:inventory --refresh` after adding or changing captures,
then `pnpm dev:ingestion` to open the local operations app on port 5001. The same assessment
is available as `ingest:inventory --json` or `--file <path> --json` for agent diagnostics.
See the [dashboard guide](../apps/ingestion/README.md) for setup and exact completion rules.

Inventory scans discover untouched files independently of ingestion, hash content, retain old
hashes and missing paths, and preserve operator notes, explicit category, disposition and priority.
They do not call providers or start ingestion. New inventory entries inherit
`needs_review`, `alternate`, `supporting` and `ignored` decisions and reasons from the
[versioned capture catalog](poi-research/expected-captures.json). Existing inventory entries
keep their operator decisions. To hold an existing capture, update its inventory disposition
with the reason as well as the catalog. Use `needs_review` when new evidence could make the
capture usable. Keep a capture-specific row audit when only part of the data is inadequate.

The dashboard derives current progress from extraction records, active artifacts, memberships,
build inputs and verification. Retries are deduplicated by source record ID. A completed
sample applies only to its selected scope. A file can go from `complete` to `ready_to_verify`
when later imports rebuild shared canonicals. The old receipt still records what was verified
at the time. When admission allows it, use the inventory's `--from report` command to verify
current outputs. Changed hash, extractor or category requires a new run. Sampled quality review
is tracked separately from structural coverage.

The inventory tables are `research_ingest_inventory`, `research_ingest_inventory_versions`,
and `research_ingest_inventory_edits`. Current progress is computed, never hand-edited. File
hash state reflects the last scan of this checkout; database progress refreshes independently.
Full histories remain in PostgreSQL; dashboard drill-downs show bounded recent samples.

### Bot queue and classification

`pnpm --silent --filter @lib/db-map ingest:queue --json` returns a compact, versioned snapshot
with admission evidence, action counts, `next`, and per-file actions/argument arrays. It calls
no providers and launches no work. Maintenance or uncertain process evidence suppresses `next`.
Resolve an `inspect` action using its pinned status command; unfinished full-file work takes
precedence over a later smoke selection. A sample resume never appears as full-file continuation.
The queue keeps review/exclusion, progress and execution separate. Fresh inventory is required
after changes; worker locks and file/pipeline/input checks still arbitrate actual admission.

Bots can make the same audited, optimistic classification edits as the dashboard:

```sh
pnpm --silent --filter @lib/db-map ingest:inventory --file data/poi/example.json --json
pnpm --silent --filter @lib/db-map ingest:inventory --file data/poi/example.json --edit-file /absolute/edit.json --json
```

The edit object contains `category_slug` (or null), `disposition`, `priority` (0–3), `notes`,
and the exact `expected_updated_at` from the fresh file snapshot. Exclusions require a reason.
Conflicting edits fail; reread and reconcile rather than overwriting. Scans preserve these
operator fields and batch metadata writes to avoid a database round trip per capture.
Do not maintain a second mutable status file in `data/poi`; database evidence is authoritative.

The [import queue](#sequential-import-queue) owns launching whole files in order;
[agent operations](ingestion-agents.md) covers running and recovering it. `ingest:status --json` exposes exact per-execution normalization
usage for diagnostics, including failed requests and costs that are still unknown. This telemetry
does not block uncapped imports or require spending approval.

### Live monitor

The worker summary above the live monitor shows confirmed and unconfirmed workers, with
links to their pinned runs. See the [dashboard run history guide](../apps/ingestion/README.md#run-history-and-operator-roadmap)
to find previous runs by recorded outcome.

The live monitor (`GET /api/monitor`, refreshed every 10 seconds) shows:

- the running (or latest) run: per-stage done/total bars, active, quota-waiting and quarantined
  records, the finish rate (over the last 15 minutes, or the stage's age if younger), and
  per-stage and whole-file ETAs;
- today's LocationIQ requests against the daily limit, and when it resets;
- the active (or latest) import queue with each file's status (`ingest:import-queue`);
- published POIs (precise vs general), review-flag counts, unlocated, failed and degraded
  source records, and a per-source quality table (cached for two minutes).

Run progress is one bounded read-only snapshot (`sql/ingestion-monitor.ts`).

## Assessing category completeness

```bash
pnpm --filter @lib/db-map ingest:report --category <category>
pnpm --filter @lib/db-map ingest:report --source <source> --category <category>
pnpm --filter @lib/db-map ingest:verify
```

Compare expected files under `data/poi/` and source research notes with
`research_source_files` / `research_source_file_versions`. Unimported files have no database
rows; a database-only report cannot prove inventory completeness. Distinguish partial
extraction, intended exclusions, failed/stale normalization, blocked coordinates/embeddings,
match-ready unlinked records, and linked published/hidden output. Counts alone do not prove
artifact freshness or quality. Report includes source-scoped sections and global canonical/cache
sections; read the labels before attributing counts to the selected file/run.

Handoff should state source/file coverage, selected vs remaining records, failure/block reasons,
linked/pending counts, degraded or excluded output, verification results, and the exact next
command. A successful sample must be described as a sample.

## Troubleshooting and optimization

### Database connection acquisition evidence

`pnpm --silent --filter @lib/db-map ingest:database-probe` runs a fixed read-only
matrix: three fresh `pg.Client` connections and nine instrumented pool acquisitions,
including callbacks, three simultaneous clients and two actual 30-second idle expiry
cycles. It requires the reviewed 10-second connection/30-second idle defaults, allows
at most three clients at once, has a 120-second deadline, closes handles on failure,
and calls no providers. Redirect its JSON output to a private ignored receipt. It
does not open maintenance or modify server/network settings. A successful matrix
does not prove prolonged availability or resolve an intermittent failure.

Managed database errors retain their original identity/code/cause. Pool acquisition
metadata adds elapsed time, counts at request start, a caller stack, a code-owned
operation label and the last 64 lifecycle events (no SQL, parameters or endpoints).
`pool_wait` identifies pg-pool's pending-item timeout; it does **not** prove pool or
server saturation. A queued item can subsequently start a new connection.
`connection_establishment` identifies its new-client timeout. Public `connect`
events mean connection establishment finished; these diagnostics do not measure
DNS/TCP/TLS/authentication individually. Event counts are instantaneous: `release`
fires before the driver returns a client to its idle list. Source-lock leases are
expected for the invocation's lifetime, including provider waits.

The private execution journal's `provider_lifecycle` events distinguish preflight
ledger writes, request invocation, observed HTTP response and terminal bookkeeping.
Forward/reverse LocationIQ calls record these HTTP boundaries. Other adapters may
have `request_started=null`, meaning unobserved rather than unsent. Invocation is
not proof of remote delivery or billing. A scheduler DB failure can cancel an active
HTTP call with the same error; inspect the original database caller/label before
attributing a failed provider row to the provider or to its bookkeeping.
Failed terminal bookkeeping is attempted once; its first DB error and any preceding
provider error/HTTP status survive locally. No SQL or provider request is automatically
replayed. A partial preflight/unknown terminal commit requires read/reconciliation.

Description-fusion calls use provider operation `description_fusion`, even when
triggered during a match-stage rebuild. `research_ingest_provider_call_items`
still links them to their actual owning attempts and stages. This purpose label
does not change prompts, provider request bodies, admission, cache keys, or budgets.

Use `ingest:test-database` and `ingest:test-scheduler` for provider-free injection of
pool waiting, actual stalled connection establishment, idle disconnect/removal,
callback/promise cleanup, preflight/result failure and cross-operation cancellation.
Keep systemic holds in place until the diagnostic owner deliberately opens a bounded
validation window. Successful connection probes or one record never authorize a full
import or certify a source/category.

| Evidence                                | Action                                                                                                                                                         |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Extraction collision or wrong count | Check the file hash, wrapper, rejection classes and both collision ordinals. Identical rows can be duplicates. Different undated rows with the same derived ID may be distinct listings. Use a stable source ID or a source-specific rule backed by evidence. Missing identity is logged as a rejection. Review rejected counts for lost coverage. |
| Truncated or invalid normalization | Inspect the exact request and its repair. For truncation (`finish_reason: length`), compare token usage, request limits and input size. Normalization has one repair attempt with a larger output allowance for incomplete output. If repair also fails, test a smaller prompt or a source-specific profile on the pinned record. Check issue disposition before retrying an exclusion. |
| Provider fetch failure or cooldown | Check the provider call, database lifecycle evidence, and recovery state. A healthy heartbeat during bounded recovery is expected. Daily geocoding quota has a separate queue wait and same-run resume. Authentication and invalid output need diagnosis. |
| `could not resize shared memory segment … No space left on device` (SQLSTATE 53100) | The database server's shared memory (`/dev/shm`) ran out during a parallel query; the server itself stays up. On December 3 the cause was concurrent matches each running a parallel scan of every research row. Confirm the run's inputs are unchanged and resume the same run with `PGOPTIONS='-c max_parallel_workers_per_gather=0'` on the command, which turns off parallel query for that worker's connections. If it recurs, check the failing query's plan and the server's shared-memory capacity before retrying again. A query that scans every research row per record needs an index lookup instead. |
| Blocked geocode | Check normalized locality, source coordinates, the exact query or cached miss, and quota. Correct the source evidence or query, or invalidate the specific cache result when justified. |
| Failed embed/match/build                | Inspect attempt error and artifact pointers; repair the provider/configuration or responsible algorithm, then resume.                                          |
| Wrong canonical/merge                   | Trace members, decisions, overrides, coordinate election and build inputs; validate known same/different pairs.                                                |
| Old run refuses resume                  | Its pinned input/output or pipeline version changed; start a new run with an explicit repair selection and review cached artifacts.                            |
| Slow run                                | Compare attempt duration, provider latency/tokens/cost, query plans and cache hits on the same sample. Distinguish warm-cache speedups from code improvements. |

Current tradeoffs: canonical writes remain serialized (one record at a time behind the
canonical lane), so the database work of matching bounds throughput. Model calls are no longer
part of that serial section; see [model calls outside the canonical lock](#model-calls-outside-the-canonical-lock).
Provider quota headers and reasoning/cost fields may be absent; unknown values stay explicit.
Optional budgets are stage thresholds, not a universal quota service. Standalone legacy scripts
do not gain managed lifecycle registration. Recommendations are advisory and never auto-relaunch,
change models, reduce reasoning or expand scope.
Validation commands:

```bash
pnpm --filter @lib/db-map check-types
pnpm --filter @lib/db-map ingest:normalize:golden
pnpm --filter @lib/db-map ingest:test-recovery
pnpm --filter @lib/db-map ingest:test-work-queue
pnpm --filter @lib/db-map ingest:test-control
pnpm --filter @lib/db-map ingest:test-scheduler
pnpm --filter @lib/db-map ingest:test-inventory
```

The control integration test (`ingest:test-control:integration`) exercises the global gate and
requires quiescence. If maintenance is already enabled, pass `--maintenance-token <token>` to
authorize temporarily reopening it for its isolated one-record fixture. It restores the prior
on/off state, prints the new token when left enabled, and never calls paid providers. Run it
alone, not concurrently with ingestion tests or operator work.

The recovery integration test requires `DB_MAP_URL`, creates an isolated temporary source,
and cleans up its rows. It exercises a fixed cohort, resume without repeated completed work,
real SIGKILL recovery, periodic heartbeat, graceful SIGTERM, source-lock exclusion, retained
failure history, remote pause, latest-execution selection, changed-file refusal, stable cache
inputs, missing-output recovery, and success only after verification. It uses non-POI fixtures and no paid providers. Live provider and output
quality checks remain separate, bounded validation.

## Match and Merge Rules

The matcher uses a cascade:

1. Manual overrides from `research_match_overrides`.
2. Strong IDs, such as Wikidata QIDs and OSM identifiers.
3. Aggressive proximity rules for same-category nearby features.
4. Candidate scoring from name, stored embedding similarity, distance, locality, contact
   fields, coordinate precision, and date compatibility. Websites compare by full URL
   identity (`websiteIdentity`: host without `www.`, path, query without tracking
   parameters), never by domain: `fs.usda.gov` alone is shared by thousands of
   campgrounds, and a directory's listing pages share its domain. The LLM adjudicator sees
   the same full URLs (`matcher-v4`). Paths keep their case and are not decoded; hash
   routes (`#/event/a`, `#!/…`) are kept, in-page anchors dropped.
   Ports other than the default are part of the identity. A membership is valid only for
   the current matcher version; after a matcher change the whole matching layer is rebuilt
   at once, never one record at a time (see [Outdated data](#outdated-data-re-ingest-never-upgrade)).
5. LLM adjudication for ambiguous gray-zone pairs when LLM is enabled.

Each non-dry-run decision writes `research_match_decisions`.

When a row links to a canonical, `rebuildCanonicalPoi` recomputes the published canonical
from all linked research rows. This prevents description text from being appended repeatedly across reruns. When LLMs are
enabled, ambiguous matching and canonical description fusion can make provider calls;
matching itself does not geocode records or create embeddings.

### Model calls outside the canonical lock

Matching asks a model two questions: whether a record and a candidate are the same place,
and how to merge several descriptions. Both answers depend only on the text sent. A managed
match therefore runs in two steps (`llm-memo.ts`):

1. **Read-only pass, no lock.** It decides the match and asks for the description the
   canonical would get. Up to three records do this at once. Answers are kept in a
   per-record memo keyed by a hash of the exact request.
2. **Locked pass.** It takes the canonical lock, decides again against current data and
   writes. Each model question is answered from the memo.

If the data changed between the passes (another record created or changed a candidate), the
request differs and the memo has no answer. The locked pass then rolls back, releasing the
lock, the call is made, and the pass runs again. After three such rollbacks for one record
the remaining calls are made inside the lock, as before, so a record always finishes. An
answer is never reused for a different request, so decisions are the same as when the calls
were made inside the transaction. The canonical-stage rebuild of a stale build uses the same
mechanism. Standalone `ingest:match`, `--no-llm` runs and consolidation are unchanged.

## Aggressive Conflation

The implemented product stance is to prefer over-grouping for close same-category features,
especially botanical gardens and similar grounds where source data often maps sub-features
as separate POIs.

Important concepts:

- **Anchor**: a stronger canonical, such as one with multiple sources, high source trust, or
  an official website.
- **Satellite**: a weaker nearby feature, often one source and no website.
- **Satellite + anchor**: same-category satellites inside the proximity box merge into the
  anchor.
- **Satellite + satellite**: nearby satellite groups consolidate around a deterministic
  leader/medoid.
- **Anchor + anchor**: proximity alone is not enough; LLM decides when enabled.
- **Same-name block**: distinctive exact-name matches can merge even when coordinates differ
  enough that ordinary spatial blocking would miss them.

Coordinate election prefers corroborated point coordinates over a single high-trust outlier.
Canonical descriptions are rebuilt from source rows and may include contained feature
sections plus `attributes.contained_features`.

## Event POIs

Permanent POIs have no dates. Temporal categories, such as music festivals, use typed date
columns:

- `starts_at`
- `ends_at`
- `date_precision`
- generated `event_range`
- `canonical_poi_occurrences` for recurring editions

The canonical row stores the representative occurrence: next upcoming when available,
otherwise the most recent. Status such as upcoming, ongoing, or past is derived at read time.

## Sequential import queue

`ingest:import-queue` runs a list of whole-file imports one at a time through the supervisor
(`ingest:supervise watch`), with ordinary Node waiting and no model calls:

- a file whose inventory coverage is already `complete` is skipped;
- the next file starts only after the previous one finished `succeeded` **and** its inventory
  coverage is `complete`;
- a run stopped by the daily geocoding quota (`provider_daily_quota`) is resumed with the same
  run UUID two minutes after the reset; two immediate re-exhaustions stop the queue;
- a run that failed only because it lost its database connection (a DNS failure, an
  unreachable network, a dropped or refused connection, or a pool checkout timeout
  attributed to PostgreSQL) can be resumed with the same run UUID after the database
  answers again. The queue waits five minutes before rechecking, for up to about an hour,
  and retries at most twice per file. See [checkout evidence](#database-connection-acquisition-evidence)
  to distinguish a pool wait from failed connection establishment. Provider recovery runs
  inside the worker. A new queue does not adopt a previous connectivity failure automatically.
  After diagnosis, use `ingest:supervise start -- --resume <uuid> --unlimited` when safe;
- any other outcome stops the queue as `needs_attention` with the run UUID; nothing else is
  retried, so diagnose it (see the troubleshooting sections) and start a new queue;
- before each launch the pipeline must be quiescent and out of maintenance (it waits up to an
  hour, then stops).
- a file counts as complete only when its inventory category matches the entry and the file on
  disk still has the scanned SHA-256; an unfinished full-file run of that file is resumed with
  its UUID (cohort and checkpoints kept), never restarted;
- one queue worker is live at a time on any host: it holds a presence lock for life, waiting
  or running, and an exclusive queue lock while it owns ingestion;
  a queue whose worker died is marked `stopped` as interrupted, and `resume` continues it.
- every full-scope import (`ingest:run`/`ingest:extract` without `--limit`, `--record`,
  `--shadow` or `--dry-run`), plain or queued, holds a database lock for its whole run, so only
  one full-file import runs at a time on any host, even if a queue worker dies; bounded
  diagnostics are not blocked. A plain import also holds the queue lock in shared mode while
  the queue worker holds it exclusively, so a plain import refuses while a queue runs, and a
  queue started during a plain import waits until it finishes (reported as "waiting for a
  plain import to finish"); a plain full import is refused while a queue is active or waiting. If an import's lock connection drops,
  the import exits at once (resume it later) rather than run unfenced. A confirmed `stop --now`
  is recorded as an operator stop;
- a run paused on request during its import (`ingest:pause`, `ingest:control stop`,
  maintenance, a handled signal) stops the queue as `stopped`; `resume` continues the same run;
- an unfinished earlier run of a file is adopted automatically only if it stopped at the daily
  geocoding quota or by an operator stop (and resumes with its saved limits); anything else,
  including a run stopped at its own provider caps, stops the queue for a decision. Files the
  inventory marks `needs_review` or not importable also stop it (set the disposition first);
- an entry whose file changed since the last inventory scan, is missing from the inventory or
  is classified under another category stops the queue before launching (refresh or reclassify,
  then `resume`).

```bash
cd ~/git/map
pnpm --silent --filter @lib/db-map ingest:import-queue start --plan data/import-plans/reset-20261105.json
pnpm --silent --filter @lib/db-map ingest:import-queue status          # latest queue
pnpm --silent --filter @lib/db-map ingest:import-queue stop            # before the next launch
pnpm --silent --filter @lib/db-map ingest:import-queue stop --now      # also stop the current import gracefully
pnpm --silent --filter @lib/db-map ingest:import-queue resume          # continue a stopped/interrupted queue
# or ad hoc: ingest:import-queue start -- data/poi/x.json=art_fair data/poi/y.json=hostel
```

Queue state is in `lib/db-map/.ingest-queues/<id>/` (`state.json`, `queue.log`, ignored by Git);
each file's supervisor job keeps its usual journal under `.ingest-jobs/`. Only one queue runs
at a time, and the queue counts as a supervisor (not a worker) for quiescence checks.

## Review flags

Canonical POIs carry `review_flags` (text array, GIN-indexed), a filterable list of content to
troubleshoot later. Flags never block publication. They are derived, not part of a build:
`rebuildCanonicalPoi` refreshes them for its POI, and `ingest:review-flags --refresh`
recomputes all of them (run it after reclassifying a capture in the inventory; it refuses
while ingestion is active, and takes the canonical writer lock so it never races a rebuild).

| Flag | Meaning |
| --- | --- |
| `general_location` | Only a country, region or city is known (`location_specificity = 'general'`) |
| `generated_name` | No member has a real name; the shown name is generated (see [Nameless places](#nameless-places)) |
| `source_needs_review` | A member's active observation comes from a capture whose inventory disposition is still `needs_review` |
| `missing_address` | No active member has a source street address (reverse-geocoded addresses and PO boxes alone do not count); a manually curated POI with its own address is not flagged. The POI is still mapped |

Rules live in `lib/db-map/sql/review-flags.ts` (`REVIEW_FLAG_RULES`, one SQL predicate per
flag); add a flag there and a label in `apps/map/src/map/usePoiReviewFilter.ts`. The map API
filters with `/api/pois?review=<flag>`, the map's review dropdown does the same, and the drawer
lists a POI's flags.

```bash
pnpm --filter @lib/db-map ingest:review-flags            # published POIs per flag
pnpm --filter @lib/db-map ingest:review-flags --refresh  # recompute every POI's flags
```

## Nameless places

A missing source name can be a display problem. A missing site type or position is an
eligibility problem. The generated-label policy starts with the registered `osm_camp` capture.

- **Real names first.** Treat blanks and placeholders such as `unnamed` and `N/A` as missing.
  Use a real alternate name from an OSM name tag when present. Keep the typed OSM ID, name field
  and original tags in the observation.
- **Eligibility.** An unnamed row needs explicit `tourism=camp_site` or `tourism=caravan_site`
  and a valid captured coordinate pair. City-only records, URL coordinates and points needing
  an obvious axis swap do not qualify. All rows in this OSM capture are excluded from publication
  for explicit `access=private` / `access=no` or inactive lifecycle tags. Keep customer, permit
  and seasonal sites eligible. Absence of an access tag carries no claim about access.
- **Audit.** Normalization preserves the capture and records the reason in `invalid_reason`:
  `osm_unnamed_missing_site_type`, `osm_unnamed_missing_source_point`,
  `osm_campground_restricted_access`, or `osm_campground_inactive`. An eligible unnamed row
  carries `source_name_missing_generated_name`. Use a bounded sample to verify these outcomes
  before changing the capture's [inventory disposition](ingestion-agents.md#inspect-ingestion-status).
- **Display.** The pipeline builds a label from the kind, source qualifiers and locality or
  coordinates. The canonical rebuild prefers a real name, otherwise it can attach the resolved
  locality to the label. Generated labels carry `attributes.name_generated` and
  `field_provenance.name.generated`. The drawer and review filter say **Unnamed in source**.
- **Matching.** Generated labels and their embeddings carry no identity weight. Proximity alone
  cannot auto-merge them into an anchor. Matching still considers IDs, contacts, location and
  anchor adjudication. The embed stage still produces vectors for these records.

The OSM campground capture has a source-specific normalization cache version. For older artifacts,
inspect the active state and start a fresh scoped run if a repair is needed. Resuming a checkpoint
retains its completed stages. The full OSM
capture defaults to `needs_review` on its first inventory scan. A refresh preserves an
existing inventory decision, so check the live disposition before queueing. Record a
bounded normalization-to-publication sample before approving the
[whole-file queue](ingestion-agents.md#whole-file-imports).

## Unlocatable records are dropped

Owner policy (2026-11-16): a record with no usable point, which the geocoder cannot place
from the record's own listed text even after its city and country fallbacks, is dropped.
Nobody researches it by hand, and it never stops an import or leaves a file partial.

The geocode stage finishes such a record as `skipped` with reason `unlocated_dropped`, and
in the same transaction:

- retires the research record (its raw observation and listed text stay stored);
- skips its embed, match, canonical and verify tasks;
- records an excluded issue with code `unlocated_dropped` and actor `policy`, and a record
  verification with outcome `operator_excluded`, so the inventory counts the record as
  excluded and the file can reach `complete`.

`ingest:issues list --run <uuid>` shows what was dropped. Twenty-five such records in a row
stop the run with `systemic_unlocated`: that many is a sign of a broken source mapping or
geocoder, not of unlucky records. A located record of the run between two of them in file
order breaks the row, including one a resume reused without geocoding it again. A source
that records the location only on a related record (a MusicBrainz festival day) needs its
extractor to carry it over; see the MusicBrainz v3 extractor above. To bring a dropped record back, fix its capture or the
lookup and import the file again as a new run.

## Provider runaway guard

Full imports run without a spending allowance, so a retry storm or a failing loop could
otherwise keep paying for requests that achieve nothing. The guard
([`provider-guard.ts`](../lib/db-map/scripts/ingest/provider-guard.ts)) sits in the three
provider adapters (Fireworks, Jina, LocationIQ), immediately before every HTTP request, in
managed runs and standalone stage commands alike.

It has one rule: after 500 requests in a row to one provider have ended without a usable
answer, the process sends nothing more. Any usable answer resets the count to zero, so it only
grows while nothing is working and a healthy import never reaches it. A geocoder "no match" or
"invalid request" is an answer about that query; a daily-quota stop, an aborted request and a
request that was never sent count for nothing. Bounded managed recovery sends at most about
190 failed requests during an outage. `INGEST_PROVIDER_GUARD_FAILURE_STREAK` changes the
limit; `0` disables the guard.

A trip throws `ProviderRunawayError` before the request is sent, and the guard stays tripped
for the rest of that process. It is not retried, not treated as a provider outage or an
interruption, and not quarantined as a record failure. A managed run fails with stop reason
`provider_runaway_guard`, the remaining records stay pending, and the import queue reports
`needs_attention` without resuming by itself. Find out why requests were failing before
resuming: a new process starts counting from zero.

It does not catch a loop whose requests keep succeeding, and a completion that arrives but
fails the caller's validation counts as a success here. Finite `--max-llm-requests` and
`--max-cost-usd` are budgets for normalization only, checked between records, and
`--geocode-limit` counts completed geocoder lookups only; matching, description-fusion and
embedding requests have no limit.

Standalone `ingest:geocode` and `ingest:embed` also reject unknown or valueless flags, as
`ingest:normalize`, `ingest:match` and `ingest:run` already did: a mistyped `--limit` stops the
command instead of running with the defaults.

## Daily geocoding quota

If a pause is acknowledged while the last request reports its daily quota, the worker stores
the run as paused. The import queue waits for an explicit resume.

LocationIQ's free plan allows 5,000 requests a day (2 a second, 60 a minute) and resets at
00:00 UTC; unsuccessful requests are not charged. Every real forward request is
reserved first in `research_provider_daily_usage`, shared by all managed and standalone
processes and kept by `ingest:purge`. Set `LOCATIONIQ_DAILY_LIMIT` for another plan (`0`
disables the local limit). Every unsuccessful request (network error, 400, 404 "Unable to
geocode", per-second 429, 5xx) releases its reservation; only a successful result counts.

When the local count reaches the limit, or LocationIQ answers `429 Rate Limited Day`, no
further request is sent. The geocode stage treats it like a budget stop: nothing is cached
or settled for the interrupted record, earlier paid lookups stay cached, and the run ends as
`waiting_budget` with stop reason `provider_daily_quota` (exit code 2; supervisor outcome
`waiting_budget`). The run's `counters.providerQuota` and journal record the reset time, and
the run prints the resume command. Per-second and per-minute 429s keep the bounded retry.

```bash
pnpm --filter @lib/db-map ingest:quota                      # today's count, limit and reset
pnpm --filter @lib/db-map ingest:quota --clear-rate-limit   # after upgrading the plan today
# After 00:00 UTC, resume the same run (completed work and saved operator limits are kept):
pnpm --silent --filter @lib/db-map ingest:supervise start -- --resume <run-id>
```

Only forward lookups spend this quota. A record makes one when it has listed text to look
up (its name, venue, address or locality), **whether or not it also has a source point**:
the lookup supplies the inferred slot. One record can spend up to three uncached requests:
the first lookup, a listed-city lookup when the result lands in another city, and the city
and country fallbacks after a miss. The number of records with listed text is therefore a
lower bound for a file, not an estimate. The cache makes repeats free, so the reliable
number is the `apiCalls` a bounded sample reports. A file needing more than 5,000 uncached
lookups takes several days on the free plan: start it, let it pause at the quota, and
resume it each day.

## Outdated data: re-ingest, never upgrade

`ingest:staleness` reports, per source, the records produced by older pipeline logic. What
to do depends on what is outdated.

| What is older than the current code | Meaning | Remedy |
| --- | --- | --- |
| Normalizer, prompt, schema or profile; location enrichment; geocoder; embedding | The record itself is outdated | Re-ingest: `ingest:clean <file>` for each of the source's files (or `ingest:purge`), then import again |
| Only the matcher or the canonical builder | The record is current; only its grouping or published build is old | Rebuild the canonicals once, for the whole database: `ingest:rebuild-canonicals` |

Records are **never upgraded in place**. The raw captures are kept and paid geocode lookups
are cached, so an outdated record is removed and imported again.

Memberships and research-derived canonical POIs are different: they are derived wholly from
stored records. After a matcher or canonical-builder change, `ingest:rebuild-canonicals` drops
that layer and matches every record again. No capture is re-read and no record is normalized,
geocoded or embedded again; the only provider calls are the matcher's own (same-place
verdicts and description merges).

- **Kept:** manually curated POIs (`origin = 'manual'`), manual match overrides, and earlier
  match decisions, which stay as history.
- **Not kept:** canonical IDs and the redirects between them, as after a purge.
- **While it runs,** the map shows only the POIs already rebuilt. It is not a build-aside
  swap; plan it like a purge and re-import, which it replaces and is far shorter than.

```bash
pnpm --filter @lib/db-map ingest:staleness            # per-source counts and the remedy (read-only)

# Records outdated: re-ingest the source.
pnpm --filter @lib/db-map ingest:clean <file> --dry-run   # one file: review, then without --dry-run
pnpm --filter @lib/db-map ingest:purge --dry-run          # everything
pnpm --filter @lib/db-map ingest:purge --maintenance-token <owned-token> --confirm purge-all-imports

# Only matcher or canonical builder outdated: rebuild, under owned maintenance.
pnpm --filter @lib/db-map ingest:control maintenance enter --reason 'Rebuild canonicals' --wait-seconds 30
pnpm --filter @lib/db-map ingest:rebuild-canonicals --dry-run
pnpm --filter @lib/db-map ingest:rebuild-canonicals --maintenance-token <owned-token>   # add --consolidate if the dry run says so
pnpm --filter @lib/db-map ingest:rebuild-canonicals --maintenance-token <owned-token> --continue   # only after a stopped rebuild
pnpm --filter @lib/db-map ingest:control maintenance exit --token <owned-token>
```

The rebuild refuses while any record is itself outdated (re-ingest those sources first). It
stops on a failed model call: it never records "different place" or publishes a fallback
description in its place. If it stops, run it again with `--continue` under the same
maintenance: the records left unlinked are matched, with the same strictness, and nothing
is reset again. Do not continue with plain `ingest:match`, which tolerates model failures.
The dry run reports whether the database holds verdicts from an earlier global
consolidation; if it does, pass `--consolidate` so that sweep is redone after matching. Afterwards each file's verification is older than its new builds, so the
inventory lists it as `ready_to_verify`; run its `--from report` command.

When both kinds are present, the order matters: `ingest:clean` the outdated sources' files,
then rebuild the canonicals, and only then import the cleaned sources again. An import is
refused while any source still holds an outdated matching layer, because matching reads
every source's canonicals.

Known limits of a rebuild, accepted for now:

- A chain of `force_same` overrides (A–B, B–C) can leave one edge unmet, depending on the
  order records are matched; the matcher resolves one linked neighbour. The same happens
  on any re-import.
- A manual POI that had research members keeps publishing its previous build until those
  members rejoin it.
- A description merge whose output fails validation (a URL not in the sources) falls back
  to the unmerged description, as it does in managed imports; only a failed call stops the
  rebuild.

New runs refuse a source in either state (`assertSourceCurrent`): error code `outdated_data`
names the re-ingest, `outdated_canonicals` names the rebuild. The standalone
`ingest:normalize` (except `--shadow`), `ingest:geocode` and `ingest:embed` (except
`--dry-run`) and `ingest:match` refuse too; `ingest:match --recluster`, which the rebuild uses, refuses only
when records themselves are outdated. Every
normalization artifact records its profile version (`profile_version`), including
deterministic `--no-llm` ones; an artifact with no known profile version counts as outdated.
Embeddings record `PIPELINE_VERSIONS.embedding` in `model_version`. Only exact
current-version checkpoints resume (`compatibleCheckpointVersions()` is empty by policy).
`ingest:purge` truncates every import, run and canonical table and keeps the geocode query
cache, category taxonomy, users, ingestion controls, capture inventory and centroid
references; `purge.test.ts` keeps its table list aligned with `schema/current.sql`. When a
change bumps a record-level version, purge (or clean) the affected sources before re-running
them; when it bumps only the matcher or canonical builder, rebuild the canonicals.

## Targeted cleanup

`ingest:clean` removes selected source-record lineage. Use it when removal is part of the task,
not as routine resume or a substitute for fixing failed stages. Capture relevant traces/errors
first. It uses the same file resolver/extractor as `ingest:run`, including synthesized IDs.

```bash
# Review the exact first five parsed records and their impact.
pnpm --filter @lib/db-map ingest:clean <file> --limit 5 --dry-run
# Apply that targeted removal when needed for the task.
pnpm --filter @lib/db-map ingest:clean <file> --limit 5
```

Cleanup deletes selected research rows, observations, normalization/provider artifacts, match
history/memberships, run-record entries, and stale jobs. Orphan canonicals are deleted; shared
canonicals rebuild from remaining research rows. Review that downstream work too: a small
input limit is not a bound on all affected memberships/builds.

Colliding source IDs are grouped: cleanup removes the coalesced database lineage and every
stored observation under it, reporting coalesced input counts. Shared source-file/run metadata
and the shared geocode cache remain. Cleanup does **not** filter by category; its compatibility
`--category` argument is ignored. Do not use it expecting a category-only deletion.

## Standardized location enrichment

### All known locations (`research_poi_locations`, `canonical_poi_locations`)

Each geocode activation stores **every location its artifact knows** for the record in
`research_poi_locations`, in the same transaction: the supplied point (`source_coordinates` /
`url_coordinates`), the listed-text lookup or its `city_fallback` / `country_fallback`, and each
rejected lookup (`status = rejected`, with its reason; never mapped). Rows are immutable per
artifact and carry `kind`, `origin`, `role` (venue, address, locality, region, country),
`precision`, query, basis and `logic_version`; the active set is the one for the record's
`active_geocode_id`.

Each canonical build writes `canonical_poi_locations`: the accepted locations of all active
members, de-duplicated by point (~1 cm), each with the merged kinds/origins/roles, contributing
research records and sources, a per-location `specificity` (`precise` only where a member places
a venue or address at point precision) and `is_primary` for the canonical's lat/lng. The map
API renders **one marker per row** (`marker_id` `<poi>:<location id>`), admits a POI to a
viewport through any of its locations, and returns them all in the detail; a POI without rows
(manual or legacy) falls back to its stored point (`<poi>:legacy`). The two-slot
`coordinate_evidence` below still selects the primary point and the POI-level
`location_specificity`. Future multi-venue captures add more `research_poi_locations` rows
per record; the canonical and map side already handle any number.

Future processing stores a fixed `coordinate_evidence` object with two independently
nullable fields:

- `source_coordinates`: one validated coordinate pair extracted from the listing
  (including a source URL coordinate when that is the source's evidence).
- `inferred_coordinates`: one coordinate pair generated from the original listed
  country/region/city/address text by forward geocoding.

These are provenance categories, not physical roles or two arbitrary candidates.
A second original/source point cannot occupy the inferred field. Source-native
multiple points/roles remain raw evidence; choosing physical launch/landing/entrance
locations is outside this contract. With several linked sources, canonical selection
chooses one value independently per evidence category, preserving each selected
member/artifact's identity. The source slot uses the existing anchor/trust ordering.
The inferred slot first ranks evidence: a lookup whose result contradicts its listed
city ranks last, a supplied street address beats venue/name text, then finer
precision (point, city, region, country); ties keep anchor/trust order. The listed
city falls back to `source_location_hints.city`, as the lookup does. Only a captured
street address (`address`, `venue_address`, `street_address`) earns address priority
or `query_basis: address`: `source_location_hints.location` holds listing labels such
as "Melbourne, VIC" or "Australia", so a lookup built from it is `locality`. At canonical
build a stored `address` basis counts only when the artifact's `listed.address` holds a
captured street address, so no artifact needs reflowing for this rule. A city-only fallback gets no address
priority from its rejected venue/address lookup, and is not re-tested as a venue
conflict: it is the listed city's own lookup, even when named in another script. A newly
linked venue-name lookup therefore cannot replace another member's address lookup.
The builder version is unchanged: existing builds are not swept, and the ranking
applies at each canonical's next rebuild.

Either slot can be absent. A record with only an address-derived point keeps
`source_coordinates=null`. Equal coordinate pairs retain **both named observations**;
only duplicate rendered markers collapse. Different pairs are mapped separately,
without averaging or distance-based suppression. One usable point is required to
publish. Legacy points with insufficient origin evidence keep their existing point
and an explicit legacy/unknown classification rather than an invented source claim.

Queries over 190 UTF-8 bytes drop leading comma-separated parts (institution names) until
they fit, keeping street, city, region and country: LocationIQ answers HTTP 400 "Invalid
Request" above about 200 bytes (a 188-character Cyrillic address is 280). Any remaining 400 is cached as an invalid-request miss for that
query (so a resume continues at the fallback without a call), recorded in
`validation.forward.invalid_queries`, and the fallback chain continues. A retained geocoded
point that was this pipeline's own earlier inferred result takes a refreshed result and its
precision; pre-slot legacy points and source/URL points are kept.

Forward queries use immutable captured text and source location hints, never fields
filled by reverse lookup or model coordinate proposals. Supplied address/locality
wins over composite venue names for lookup; recognized listed countries constrain
search. Hits and misses are cached by query policy/country. If the budget expires between calls, activation waits
and resume reuses cached results; a miss preserves a usable source point.

Listing filler such as `Various`, `Various venues`, `Various (England)`, `TBA`, `Online` or
`Multiple locations` is not locality and never enters a forward query or the projected
`city`/`region`/`address`; the captured text itself is preserved. Quantifiers (`Multiple`, `Several`, `Many`) are filler only with a noun
such as `venues`, so a town named Many is kept. When a source point exists and the only remaining listed locality is
the country, no forward lookup runs: a country centroid beside a supplied point adds
a marker, not evidence. Only points with `coordinate_source=source` or `url` qualify
for this suppression. A record with legacy geocoded or unclassified coordinates
still looks up its country and can acquire country-level inferred evidence.

A supplied point that repeats a published country centroid (Google DSPL
`countries.csv`, vendored in `scripts/ingest/supplied-centroids.ts`) has `country`
precision. Each axis must equal the centroid rounded or truncated to that axis's own
decimals (at least two), and a listed country (captured, or `source_location_hints.country`)
other than the centroid's rules the match out, so a full-precision venue near a
microstate centroid stays a point. A match gets the `source_point_country_centroid` warning and `supplied_centroid` evidence; it
is never an anchor for the 50 km checks below. A centroid's country fills a missing listed country only
when it is a current ISO code (not the vendored `GZ`/`AN`). A reverse lookup is trusted only to the
point's precision: a `country` point keeps only the country, a `region` point drops the
city, and any coarse or unknown-precision point drops the street address and postcode. A country centroid
otherwise reverse-geocodes to whatever village lies under it. A reverse lookup runs only when
a field that precision can still supply is missing, and a centroid match fills a missing
country itself (provenance `supplied_centroid`), so Adelaide needs no provider call.

A venue/name/address lookup is suspect unless one of its city-level fields (city, town,
village, hamlet, municipality, suburb or city district) equals the listed city's whole
name, folded for accents and `St`/`Saint`-style abbreviations, with any qualifier after
a comma (`Portland, OR`) ignored. State, county, country and the display label never
confirm a city: `Kansas City` is never reduced to `Kansas`, and a Wichita, Kansas
result does not name it. A suspect result within 50 km of the record's source point is
kept; otherwise (or with no source point) it is verified by the city lookup below. A suspect result triggers one locality-only retry
(`Nagoya, JP`). If that city lookup lands within 50 km of the first result, the first
result is the listed city under another name (Venice/Venezia) and is kept. This
confirmation is stored in `validation.forward.city_confirmation`, bound into the
artifact hash, and reused by canonical ranking so it cannot flag the exonym again. Otherwise
it is rejected (for example `Aichi Arts Center, Nagoya` → Urayasu, Chiba), kept in
`validation.forward.rejected` with reason `forward_locality_conflict`, and the city
result supplies the inferred value. A definitive city miss cannot confirm the first
result: a usable source point is retained without an inferred point, or the record
stays unresolved when it has no usable point. Both the rejected hit and city miss
remain cached for provider-free retries. Names compare in any script
(`名古屋市` matches `名古屋市`); a listed name and result in different scripts (`Nagoya` vs
`名古屋市`), or a result with no city-level field, is not a match and follows the same
distance verification. Only a record with no listed city skips this check. Both lookups share the call budget.

Two plausibility checks follow (`forwardImplausible`, `location.ts`). A lookup of only
region/country text, with no listed city (`England`, `East Africa`, `USA / Mexico`), may
locate at most a region or country: a city, village, shop or restaurant it returns is a
name coincidence and is rejected as `locality_result_too_specific`. A lookup by the POI's
name alone must return a place whose own name agrees: every distinctive word of the
provider's name (generic words such as Biennale, Festival, Art are ignored) must appear
in the listed name, otherwise `name_result_mismatch` (Ray-Ban for "RAY Fotografieprojekte").
The rejected hit is kept in `validation.forward.rejected` (an earlier rejection nests under
`previous`). Whenever a record with no point at all is left without a plausible result
(a rejection or a plain miss), lookups fall back to the listed city, then the recognized
listed country's English name, skipping queries already tried. The fallback is
`query_basis: locality` (so `general`) and records `validation.forward.fallback_from`
`{reason: miss|rejected, query}`; canonical ranking gives such a fallback no address priority. When
query fitting drops the address, venue or name, the basis is what survived (`basisAfterFit`). Any locality-only result that comes back as a `point` (a business that
shares the city's name) is labelled `city` (`locality_query_cap`). A record with a supplied or retained point keeps it.
An unrecognized country text with no city (`East Africa`) leaves the record unlocated. An unlocated record is dropped from its run
(see [unlocatable records](#unlocatable-records-are-dropped)), and `attributes.location_unresolved` records why (query, basis, rejected
results, invalid queries). A later successful geocode removes it; canonicals never publish it.

Each canonical build writes `attributes.location_specificity`: `precise` when a
point-precision source coordinate exists, or a point-precision lookup used an address,
venue or name (`validation.forward.query_basis`); otherwise `general`. General covers
country/region/city-only lookups, the city fallback after a rejected venue/address hit,
and coarse supplied coordinates. Builds without slotted evidence carry no flag. The map
API filters on it (`/api/pois?location=general|precise`); member raw attributes cannot set
it. Existing canonicals are not backfilled; they gain the flag at their next rebuild.

`locationReviewSql()` (`sql/location-assessments.ts`) derives an advisory review flag
from stored evidence: `missing_location` when no candidate is plottable, and
`coarse_location_only` when every candidate is city, region or country precision.
Stored slots count only while the enrichment's version, normalization and point match
the row and at least one slot is present. Otherwise the current coordinate columns
decide: cleared coordinates show as `missing_location`, and a retained legacy point
whose new lookup missed stays plottable and is judged by its stored precision.
`ingest:report` counts these per source/category. They never gate matching or
publication. A supplied point that repeats a published country centroid (for example
Google's Australia centroid) is stored as `country` precision, so it counts as coarse.

The `location-v10` / `locationiq-location-v5` artifact binds `validation.coordinate_evidence`
to its normalization/primary point, alongside separate listed text, forward query/result
and reverse lookup, and records every known location in `research_poi_locations`.
Canonical builder `canonical-build-v8` writes `canonical_poi_locations` (with the members'
lookup `queries`; a member linked before geocoding contributes its supplied point) and
`attributes.coordinate_evidence` with source/research/normalization/geocode IDs for
each value. Legacy lat/lng is the selected source point when available, otherwise the
inferred point or retained legacy point. Raw/model attributes cannot publish these
reserved fields. The query policy remains `listed-location-v1`; unchanged provider
queries reuse the `location-v2` cache namespace, so a representation upgrade does
not repeat already-paid geocoding. There is no automatic historical sweep, but the
location version is part of readiness (`locationReadySql()`, also required for batch
geocode reuse). Records from an older location version are not re-enriched in place: the
staleness guard requires purging and re-ingesting the source; the `location-v2` query cache
makes that re-ingestion mostly free of provider calls. v5 added coarse-point reverse
trimming and supplied-centroid precision; v6 plausibility checks and precision v3; v7 the
no-point fallback chain and precision v4; v8 caps locality-only results at `city` (above); v10
(with geocoder `locationiq-location-v5`) replaces the LocationIQ reverse call with the offline
gazetteer (below). The
additive country-precision migration widens the two storage constraints; it does
not reclassify stored points or rebuild existing artifacts.

Forward results now retain the complete selected provider row as `raw_response`
inside the query-cache hit and geocode artifact's `validation.forward.result`.
Compact `precision_evidence` (`geocode-precision-v4`) records the operational
value, its derivation, provider class/type, and diagnostic warnings. A provider
`country` type, or a result whose address holds only country fields (OSM country
boundaries arrive as `boundary`/`administrative`), is `country`; v1 called these
`region` or `city`. v3 reads an `administrative`/`boundary` result's precision from
its own address: a city-level field makes it `city`, a state/region/province/county/island
field `region`, otherwise `country` (`England` is a region, not a city; Mexico, Missouri
is a city). Island, archipelago, county and similar types are `region`. v4: a row with
no class/type and no street, house number or place name in its address takes the finest
of city/region/country from its address (`Zongolica, Veracruz` is a city) instead of `point`. Other type/class
rules produce the existing city/region values;
remaining results keep the point fallback with `point_precision_default`, plus
`provider_granularity_missing` when neither field exists. These are diagnostics,
not venue-accuracy claims or matching/publication gates. The selected response
row contains no request URL or client credential. Full raw responses stay out
of canonical coordinate slots; compact evidence survives canonical/API selection.
v1 evidence remains readable.

Existing paid query keys and matcher/builder versions stay unchanged by the
precision metadata; the location version changes as described above. A cached hit that saved its provider row is reclassified from that row with the
current classifier, without a refetch. Replaying an older parsed cache hit without
a row keeps its coordinates and stored precision,
marks derivation `legacy_cache` / `precision_derivation_not_recorded`, and does
not rewrite or refetch that cache. Adding precision metadata alone never sweeps
artifacts; only a location-version change (as in v5) makes old artifacts stale. `ingest:location-assess --records <UUID,...>`
adds a read-only `precision_diagnostics` supplement, marking old artifacts
`legacy_artifact` and stating whether the original provider row is available.
This supplement does not alter immutable assessment policy, hashes, or status.

The map API exposes `coordinate_evidence` plus a rendered `locations` array. Markers
use stable `<POI>:source`, `<POI>:inferred`, or `<POI>:legacy` IDs and a shared POI detail
ID. Missing source data never renumbers an inferred marker into the source identity.
Each point is filtered by viewport; entity limits precede marker expansion. Details
show both named evidence values (even if equal), their origin, query and precision.
The ordinal `location_index` is presentation order, not provenance. Cluster counts
count markers. Approximate locality points do not establish venue/entrance precision.
A future source/inferred/both display policy can select these fields without rerunning
ingestion or losing the other observation.

The managed geocode stage also fills a valid point's missing country, region and city offline
(`scripts/ingest/offline-reverse.ts`), from data vendored in `lib/db-map/data/geonames`. It
makes no provider call, spends no quota and writes no cache entry; `--geocode-limit` and the
daily quota now cover forward lookups only.

- **Country and region** come from the boundary that contains the point (Natural Earth 1:10m
  units, each labelled with its GeoNames first-level region, so Paris is `Île-de-France` and
  Old Faithful is `Wyoming`). Boundaries are accurate to a few hundred metres; a point that
  close to a border can land on the wrong side.
- **City** is the largest GeoNames place whose built-up area plausibly covers the point,
  otherwise the nearest place within 15 km, always in the point's country. In open country
  this is the nearest town, as it was with the provider.
- A point outside every boundary (a pier, a small island) takes country and region from the
  places within 25 km, only when they all agree on the country; otherwise nothing is filled.
- A dependent territory has its own ISO code (`YT`, `RE`, `PR`), not its sovereign's.
- Region names are English, so a listed region is compared with the lookup's only where an
  ISO region code exists (`TX` against `US-TX`). Elsewhere a different spelling (`愛知県`,
  `Bayern`) raises no `coordinate_region_conflict`; country conflicts are detected everywhere.
- Natural Earth predates some region splits (Indonesia's Papua provinces, Kazakhstan's
  Abai). A boundary whose places belong to several regions takes the region the places
  around the point agree on.
- The town must lie in the boundary's region as well as its country (Hoboken, not New York
  City). A place of another country at the point itself (within 300 m) means the boundary
  is wrong there, and nothing is filled; a foreign town merely nearby is normal at a border.
- The town's other GeoNames names come with the result, so a listing that says `München`
  agrees with `Munich` in the location assessment.
- Known gaps: a city carved out of a province as its own region (Gwangju, Shymkent) takes
  the province's name, and Kosovo gets no result because `XK` is not an ISO 3166-1 code.
- The lookup also runs when nothing is missing: it is the independent check that a complete
  listing's point lies in the listed country and city.
- **Street address and postcode** are never inferred. They come from the listing or stay empty.

Source addresses/locality win; country values use the pinned ISO country dataset. The lookup
never moves a source point. Country/region conflicts and missing fields remain visible in
`research_pois.attributes.location_enrichment` and the bound geocode artifact, whose
`reverse.provider` is `geonames` (`locationiq` on artifacts from `location-v9` and earlier).
A miss (open sea) does not fail the geocode stage: the assessment records the missing
evidence and the source point still publishes. The 2,884 LocationIQ reverse results in the
query cache are no longer read.

Canonical builds publish selected `attributes.country_code`, `city`, and `region` with
member/derivation provenance. A versioned location artifact binds normalization and point;
old coordinate-only geocode checkpoints do not establish enrichment. Existing completed
cohorts are preserved; deploying this code does not mass-backfill historical records.

### Location assessment

`location-assessment-v1` appends an input-hashed diagnostic after location evidence
exists. It binds the observation, normalization, geocode, and point/provenance
snapshot. `research_pois.active_location_assessment_id` selects the current row.
Outcomes are `accepted`, `needs_review`, and `unlocated`. When both coordinate
slots exist, `evidence.distance_m` stores their separation. Reasons, the forward
country filter, and the snapshot remain available through `ingest:trace`. Accepted
means the diagnostic found agreement. It is not a publication requirement and it
does not verify a venue or an edition.

The matcher scores the research row's stored point (since `matcher-v3`; current
`matcher-v4`). The canonical builder publishes every plottable candidate (since
`canonical-build-v7`; current `canonical-build-v8`). A source point with no inferred point, reverse result,
or country text still publishes. Far-apart and cross-country candidates publish
both markers. Equal coordinates keep both evidence records and one marker. A
record with no plottable point stays unpublished and its assessment is
`unlocated`; the raw observation and listed text remain. Member disagreement does
not hide the canonical or quarantine the record.

Build inputs still store the current assessment ID, including `needs_review`.
Checkpoint reuse requires that current snapshot binding and the current builder. It
does not require `status=accepted`. An inactive membership on a live research row
keeps the previous serving snapshot during a normalization refresh. Explicit
retirement, exclusion, and cleanup still withdraw output. Paid provider query
caches stay reusable. Deploy the additive assessment migration before running
this ingestion code. Deploying it does not backfill historical rows.

A normalization refresh may retain its previous serving snapshot while the live record
has no active membership. Once rematching creates a replacement membership and publishes
its canonical, rebuild and hide the old canonical when it has no active members; a
completed rematch is not a pending refresh. The lineage verifier must flag a stale
published duplicate.

The [implementation record](../working/location-assessments.md) has the 94-case
diagnostic regression and the correction that removed the #62 acceptance gates.

That Festival Site's split listing labels mix cities, regions and countries. Its version-4
extractor retains them in `source_location_hints` and the original observation, while
leaving administrative columns for the coordinate lookup. The normalization resolver
enforces `location_admin_policy=coordinate_lookup` against both model proposals and
deterministic fallbacks, so raw labels cannot be promoted back into these fields.
The captured policy revision participates in observation and normalization cache identity.
A label such as `California`
is not asserted as a country, and `Australia` is not asserted as a city. Source points,
supplied street addresses, natural IDs and captured edition dates remain unchanged.
Its code-owned normalization context omits the opaque `lineup` array from raw and
captured attributes while retaining `lineup_count`. The full lineup stays in immutable
observations/research attributes. This prevents thousands of performer names being
echoed into a scalar response; the actual curated packet participates in cache identity.
Use `pnpm --silent --filter @lib/db-map ingest:location-audit --json` for a read-only current
completeness/conflict/inference audit. See [location rollout](../working/location-standardization.md)
for the baseline findings, field contract, limitations and staged historical repair plan.

### Reviewing location evidence on completed records

`ingest:location-review` is a separate read-only diagnostic. It neither repairs data nor
imports the ingestion worker/provider clients, and can run while an import is healthy.
Export defaults to **40 current published canonical-build/source-member pairs**, capped at
100, with a repeatable seed and optional source/run filters. A source/record must have a
successful record-verification checkpoint in a succeeded, verified run. The packet states
whether that checkpoint binds the current normalization, observation, or record identity
only; a newer build is not claimed to have been verified by an older checkpoint. Manual
canonicals without managed completion evidence are outside this sample.

From `lib/db-map` (or through `pnpm --filter @lib/db-map`):

```sh
pnpm ingest:location-review export --limit 40 --seed first-location-review \
  --out .ingest-jobs/location-review-first
# Optional narrower scope: --source jambase --run <completed-run-uuid>

# Pin mandatory POIs and include every linked build member (up to 100 rows).
# Manifest: {"version":"location-review-selection-v1","canonical_ids":["<uuid>"]}
pnpm ingest:location-review export --selection /absolute/selection.json --limit 100 \
  --seed coordinate-review --out .ingest-jobs/location-review-selected

# Copy decisions.template.json to a dated file, enter field judgments, then:
pnpm ingest:location-review summarize \
  --packet .ingest-jobs/location-review-first/packet.json \
  --decisions .ingest-jobs/location-review-first/decisions.YYYYMMDD.json \
  --out .ingest-jobs/location-review-first-summary
```

The single repeatable-read database snapshot has a 10-second statement timeout, 1-second
lock timeout, and no provider calls or database writes. Each output directory must be new.
`review.md` lists candidate inconsistencies and comparison/coverage cases: event/edition,
listed country, listed address/locality, and stored reverse address. `field-lineage.md` and
`packet.json` add context, raw/captured/normalized/canonical values, exact artifact IDs,
physical tables/columns/JSON paths, point binding, canonical field provenance and hashes.
Missing bound reverse evidence stays unassessed. No extra lookup is silently performed.

New exports use `location-review-v2`. They include independently nullable source/inferred
coordinate evidence from geocode validation and canonical attributes, each point's saved
owner/query/precision, builder/provider versions, listed/forward evidence, and normalization
venue/edition context. These values participate in the evidence hash. Equal points retain
both records. Missing historical slots are coverage gaps, not automatic repair instructions.
Offline summarization still accepts immutable v1 packets and their original labels.

`--selection` accepts 1–100 unique canonical UUIDs and cannot combine with `--source` or
`--run`, which could hide another member's provenance. Its default member limit is 100;
the limit counts source/build pairs, not unique POIs. Export fails rather than truncating
members, omitting unavailable requested POIs, or silently losing a member with missing
normalization/observation evidence. Explicitly selected members without a successful
managed checkpoint are marked `missing_verification`; they are not presented as verified.
In this mode population counts describe only the selected canonical IDs. Seeded sampling
retains its original verified-record eligibility and source/stratum balancing.

For a read-only browser review, use the merged-main app with read-only database sessions.
Intercept mutation requests: map movement normally saves guest viewport preferences.
Use a local/cached basemap and block external provider requests. Keep live API responses,
browser evidence and isolated SQL/browser fixtures separately identified; unavailable
live equal-point or single-slot examples must not be replaced by shared-database writes.

Selection alternates source/stratum slots across prioritized risk cases, baseline cases,
and records with no bound reverse evidence. It surfaces existing country/region/distance
warnings and city differences only when the resolved geocode and saved reverse point
bind the build's normalization and valid coordinates. Stale, rejected, missing or
otherwise unbound evidence enters the no-bound-reverse group with no risk priority.
Baseline cases can reveal new address or extraction
differences. Country disagreement, lexical city/address differences, and missing evidence
are distinct findings, not adjudicated errors. This diagnostic sample is deliberately
biased toward useful cases; its counts must not be presented as population error rates.

Field judgments bind packet ID, case ID and the saved evidence hash. Use `correct`,
`incorrect`, `uncertain` or `not_applicable`; record a note or evidence URL for positive
correct/incorrect judgments. Review scope is `event_location`, or `coordinate_lookup`
for a reverse field. A reverse result can be right for the query point and wrong for
the event. Offline summaries group judgments by source, sampling stratum, step, physical
field and scope. They reject stale evidence/unknown fields/duplicate judgments, preserve
dated decisions, and never change precedence or write a repair. See the
[review workflow](../working/location-review-workflow.md) for human review and follow-up.

Unbound reverse findings identify the failed binding fields: artifact normalization,
saved validation normalization, status, or the artifact/saved query-point comparison.
`geocode.status` includes its physical table/row/column locator. Country-name findings
likewise cite the raw field or captured country-name fallback that supplied the value.
Existing packets and decisions remain immutable; after integrating a diagnostic fix,
export into a new directory to obtain corrected evidence references. Keep prior human
judgments with their original packet ID and evidence hash.

Run `pnpm --filter @lib/db-map ingest:test-location-review` for the offline tests.
To include the SQL sampling regression, set `LOCATION_REVIEW_TEST_DATABASE_URL` to
an isolated PostgreSQL database named `map_location_review_test` on `127.0.0.1` or
`localhost`. It uses only session-local temporary fixture tables. With that
variable unset, the SQL test is explicitly skipped; no shared database is used.

### Canonical origin repair and resume

Since `canonical-build-v7` the builder preserves fixed source/inferred coordinate provenance and legacy origins, and publishes conflicting candidates (current: `canonical-build-v8`). Deploying a new builder does not
rewrite historical data. Older builders are not resumable (outdated data is re-ingested). On a new run or exact-version resume,
completed downstream tasks and batch/attempt caches reject older builders. The
match stage rebuilds the existing canonical from its active members when its build
is stale; it retains memberships and does not repeat match adjudication. Current
normalization, geocodes and embeddings remain reusable. Canonical/verify tasks then
record the new build, and a second resume reuses it. Existing location-version
upgrades still follow their own readiness rules. Use the normal managed scope and
maintenance procedure for any deliberate repair; this is not a background backfill.

Validation: `MAP_CANONICAL_TEST_URL` may explicitly select a disposable loopback
PostgreSQL database named `map_canonical_cache_test` for
`pnpm --filter @lib/db-map ingest:test-canonical-cache`. The test creates temporary
tables only, refuses other hosts/database names and ignores `DB_MAP_URL`; without
that dedicated variable the SQL test is skipped. It exercises stale task/checkpoint
and batch-reuse rejection, retained geocode/embedding checkpoints, and reuse after
a fixture builder refresh. It does not execute a live repair or assert provider quality.
