const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const label = (s) => String(s ?? "unknown").replaceAll("_", " ");
const number = (n) => Number(n ?? 0).toLocaleString();
const date = (s) =>
  s
    ? new Date(s).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "No recorded activity";
const badge = (s) => `<span class="badge ${esc(s)}">${esc(label(s))}</span>`;
let snapshot,
  view = "all",
  currentId = null,
  selectedRun = null,
  dirty = false,
  loading = false,
  detailEpoch = 0,
  runEpoch = 0;
let errorTimer;
async function api(path, method = "GET", data) {
  const response = await fetch(path, {
    method,
    headers:
      method === "GET"
        ? {}
        : {
            "Content-Type": "application/json",
            "X-Ingestion-Client": "dashboard",
          },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok)
    throw new Error(result.error || `Request failed (${response.status})`);
  return result;
}
function error(e) {
  $("error").textContent = e.message || String(e);
  $("error").hidden = false;
}
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => ($("toast").hidden = true), 3500);
}
function isUnfinished(f) {
  return ["partial", "ready_to_verify"].includes(f.coverage);
}
function chooseView(next) {
  view = next;
  render();
}
function render() {
  if (!snapshot) return;
  $("maintenance").hidden = !snapshot.control?.maintenance;
  $("maintenance").textContent = snapshot.control?.maintenance
    ? `Maintenance: new managed runs are blocked. ${snapshot.control.reason || ""} Use ingest:control list --json to inspect workers and gate ownership.`
    : "";
  const present = snapshot.files.filter((f) => !f.missing_at);
  const attention = snapshot.files.filter(
    (f) => f.attention && (!f.missing_at || snapshot.requiredMissing.has(f.logical_path)),
  );
  const { summary } = snapshot;
  const files = view === "missing"
    ? snapshot.files.filter((f) => f.missing_at)
    : view === "attention"
      ? attention
      : present;
  $("nav-count").textContent = number(summary.present);
  $("attention-count").textContent = number(attention.length);
  $("stat-total").textContent = number(summary.present);
  $("stat-complete").textContent = number(summary.complete);
  $("stat-partial").textContent = number(summary.coverage_counts.partial + summary.ready_to_verify);
  $("stat-unstarted").textContent = number(summary.unstarted);
  document
    .querySelectorAll(".tabs [data-view]")
    .forEach((b) => b.classList.toggle("selected", b.dataset.view === view));
  $("all-nav").classList.toggle("active", view !== "attention");
  $("attention-nav").classList.toggle("active", view === "attention");
  const counts = new Map();
  for (const f of files) {
    const cat = f.category_slug || "unassigned";
    const c = counts.get(cat) || { total: 0, complete: 0 };
    c.total++;
    if (f.coverage === "complete") c.complete++;
    counts.set(cat, c);
  }
  $("category-nav").innerHTML = [...counts]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([cat, c]) =>
        `<button class="category-button ${$("category").value === cat ? "active" : ""}" data-category="${esc(cat)}"><span>${esc(label(cat))}</span><small>${c.complete}/${c.total}</small></button>`,
    )
    .join("");
  const categories = new Set(snapshot.files.map((f) => f.category_slug || "unassigned"));
  const categoryValue = categories.has($("category").value) ? $("category").value : "";
  $("category").innerHTML =
    '<option value="">All categories</option>' +
    [...categories]
      .sort()
      .map((cat) => `<option value="${esc(cat)}">${esc(label(cat))}</option>`)
      .join("");
  $("category").value = categoryValue;
  const search = $("search").value.trim().toLowerCase();
  const filtered = files.filter((f) => {
    if (
      search &&
      ![f.logical_path, f.source_slug, f.notes, f.category_slug]
        .join(" ")
        .toLowerCase()
        .includes(search)
    )
      return false;
    if (categoryValue && (f.category_slug || "unassigned") !== categoryValue)
      return false;
    if ($("disposition").value && f.disposition !== $("disposition").value)
      return false;
    return (
      ["all", "missing", "attention"].includes(view) ||
      (view === "unfinished" && f.disposition === "import" && isUnfinished(f)) ||
      (view === "review" && f.disposition === "needs_review") ||
      (f.coverage === view &&
        (!["unstarted", "complete"].includes(view) || f.disposition === "import"))
    );
  });
  $("filtered-count").textContent = number(filtered.length);
  $("missing-count").textContent = number(summary.missing);
  $("table-caption").textContent = view === "missing"
    ? "Historical entries absent at the last inventory scan"
    : `${number(summary.intended)} intended imports · ${number(summary.review)} need classification · ${number(summary.excluded)} supporting or excluded · Counts reflect current file versions`;
  $("files").innerHTML = filtered.length
    ? filtered
        .map((f) => {
          const poi = f.records - f.excluded;
          const stages = [
            ["Extraction", f.extraction_complete ? 1 : 0, 1],
            ["Normalization", f.normalized, f.records],
            ["Coordinates", f.coordinates, poi],
            ["Embedding", f.embedded, poi],
            ["Linked", f.linked, poi],
            ["Verified", f.verified, f.records],
          ];
          const stageBars = stages
            .map(
              ([name, n, total]) =>
                `<span class="stage-segment ${total > 0 && n >= total ? "done" : n > 0 ? "some" : ""}" title="${name}: ${number(n)} / ${number(total)}"></span>`,
            )
            .join("");
          const filename = f.logical_path.split("/").at(-1),
            folder = f.logical_path
              .replace(/^data\/poi\//, "")
              .split("/")
              .slice(0, -1)
              .join(" / ");
          return `<tr><td><button class="file-button" data-file="${f.id}" title="${esc(f.logical_path)}">${f.priority ? "↑ " : ""}${esc(filename)}</button><span class="subtext">${esc(folder)}</span><span class="subtext">${esc(f.source_slug || "Source not resolved")} · ${esc(label(f.category_slug || "unassigned"))}</span></td><td>${badge(f.coverage)}<span class="subtext">${f.freshness === "current" ? esc(label(f.disposition)) : esc(label(f.freshness))}</span></td><td><div class="stages" aria-label="${esc(stages.map(([n, x, t]) => `${n}: ${x}/${t}`).join("; "))}">${stageBars}</div><span class="stage-caption">${number(f.verified)} / ${f.total === null ? "?" : number(f.total)} verified</span></td><td>${f.latest_run ? badge(f.execution) : '<span class="subtext">No tracked runs</span>'}<span class="subtext">${f.last_commit_at ? date(f.last_commit_at) : f.latest_run ? date(f.latest_run.execution_started_at) : "—"}</span></td><td><div class="next-action">${esc(f.next)}</div><button class="text-button" data-file="${f.id}">Inspect file ↗</button></td></tr>`;
        })
        .join("")
    : '<tr><td colspan="5" class="empty">' +
      (snapshot.files.length
        ? "No files match these filters."
        : "Discover your raw dumps with “Scan source files.”") +
      "</td></tr>";
  $("scanned").textContent = snapshot.files.length
    ? "Inventory scanned " +
      date(snapshot.files.reduce((a, f) => (f.scanned_at > a ? f.scanned_at : a), ""))
    : "No scan yet";
  $("updated").textContent = "Evidence checked " + date(snapshot.inspectedAt);
  $("connection").textContent = snapshot.refreshing
    ? "Scanning source files…"
    : "Auto-refresh · 10s";
  $("scan").disabled = snapshot.refreshing;
  $("scan").textContent = snapshot.refreshing
    ? "Scanning…"
    : "↻  Scan source files";
  if (snapshot.refreshError) {
    error(new Error("Inventory scan failed: " + snapshot.refreshError));
  } else if (snapshot.refreshResult) {
    $("notice").textContent =
      `Last scan: ${snapshot.refreshResult.discovered} files discovered · ${snapshot.refreshResult.missing} missing · ${snapshot.refreshResult.errors.length} scan errors. No ingestion was started.`;
    $("notice").hidden = false;
  }
}
function renderWorkers(o) {
  const workers = o.worker_liveness;
  if (!workers) {
    $("workers").innerHTML = "<h2>Worker status unavailable</h2><p>Worker identity and locks could not be checked.</p>";
    return;
  }
  const queue = o.import_queue;
  let queueSummary = "";
  if (queue?.journal_available) {
    const statuses = { pending: "pending", running: "running", waiting_quota: "waiting for quota", needs_attention: "need attention", stopped: "stopped" };
    const unfinished = Object.entries(statuses)
      .filter(([status]) => queue.counts[status])
      .map(([status, name]) => `${number(queue.counts[status])} ${name}`);
    const queueLabel = queue.active ? "Active queue" : `Last recorded queue (${label(queue.recorded_status)})`;
    queueSummary = `<p>${esc(queueLabel)} · ${esc(unfinished.join(" · ") || "0 unfinished")}</p>`;
  } else if (queue?.active) {
    queueSummary = "<p>Active queue · journal unavailable on this host</p>";
  }
  $("workers").innerHTML = `<h2>${number(workers.confirmed)} confirmed ingestion worker${workers.confirmed === 1 ? "" : "s"}</h2>
    <p>${number(workers.unconfirmed)} unconfirmed · Checked ${date(o.observed_at)}</p>${queueSummary}
    ${workers.workers.map((w) => `<p>${badge(w.liveness)} <strong>${esc(w.source)}</strong> · ${esc(label(w.current_stage))} · heartbeat ${date(w.heartbeat_at)}
      ${w.stop_requested ? " · pause requested" : ""} <button class="small-button" data-inspect="${esc(w.run_id)}">Inspect run</button></p>`).join("")}`;
}

let historyCursors = [null], historyNext = null, historyEpoch = 0;

function recoveryEvidence(r) {
  if (!r.owner) return "";
  const o = r.owner;
  const verified = r.verified_run_id;
  let assessment = verified
    ? (verified === r.id ? "Verified on resume" : "Covered by a later verified run")
    : r.stale_heartbeat ? "Stale heartbeat · check current worker evidence"
    : r.status === "running" ? "Retry recorded · verification pending"
    : o.automatic_quota_wait ? "Queue waiting for quota"
    : r.status === "waiting_budget" && r.stop_reason === "provider_daily_quota" ? "Quota stop · check queue ownership"
    : ({ extractor_changed: "Extractor changed · review current capture", file_changed: "File changed · review current capture", missing: "Capture missing at last scan" })[r.source_version_state]
      || (o.operator_paused ? "Paused on request" : "No equivalent verification recorded");
  if (o.automatic_quota_wait && o.resumes_at) assessment += " · reset " + date(o.resumes_at);
  const queueCommand = o.queue_id ? "pnpm --filter @lib/db-map ingest:import-queue status --queue " + o.queue_id : null;
  const jobCommand = o.job_id ? "pnpm --filter @lib/db-map ingest:supervise status --job " + o.job_id : null;
  const resume = o.queue_resume_id
    ? "pnpm --filter @lib/db-map ingest:import-queue resume --queue " + o.queue_resume_id : null;
  const resumeHint = verified
    ? "Continue this queue after the inventory shows complete coverage for this file."
    : o.operator_paused
      ? "Confirm the worker has exited and maintenance is off before continuing from the saved checkpoints."
      : "Confirm the quota reset and check the current worker evidence before resuming the stopped queue.";
  return `<strong>${esc(assessment)}</strong>
    ${verified && verified !== r.id ? `<button class="small-button" data-inspect="${esc(verified)}">Inspect verifying run</button>` : ""}
    ${r.prior_execution_id ? `<span class="subtext">Earlier execution: ${esc(label(r.prior_status))} · ${esc(label(r.prior_stop_reason))}</span>` : ""}
    <details><summary>Recovery evidence</summary>
      <p>Source at last scan: ${esc(label(r.source_version_state))} · ${esc(label(r.disposition))}</p>
      ${verified ? `<p>Verified ${date(r.verified_at)} · <code>${esc(verified)}</code></p>` : ""}
      <p>${o.queue_id ? `Queue <code>${esc(o.queue_id)}</code> · recorded ${esc(label(o.queue_status))} · entry ${esc(label(o.entry_status))}` : "No matching local queue receipt."}</p>
      ${o.job_id ? `<p>Supervisor job <code>${esc(o.job_id)}</code>${o.job_outcome ? " · " + esc(label(o.job_outcome)) : ""}</p>` : ""}
      ${[queueCommand, jobCommand].filter(Boolean).map(cmd => `<p><code>${esc(cmd)}</code> <button class="small-button" data-copy="${esc(cmd)}">Copy status command</button></p>`).join("")}
      ${o.queue_needs_review ? `<p>Review the pinned run and resolve its stop before returning to this queue. Check file coverage in the inventory.</p>` : ""}
      ${resume ? `<p>${resumeHint}</p><code>${esc(resume)}</code> <button class="small-button" data-copy="${esc(resume)}">Copy queue resume command</button>` : ""}
    </details>`;
}

async function loadHistory() {
  const epoch = ++historyEpoch;
  const before = historyCursors.at(-1);
  const mode = $("run-view").value;
  const status = $("run-status").value;
  $("recovery-caption").textContent = {
    unresolved: "Stops awaiting verification, including quota waits and retries. Planned checkpoints stay in run history.",
    recovered: "Previous stops with a verified resume or a later run covering the same work.",
    history: "All recorded outcomes, newest created first. Check the worker summary to confirm live activity.",
  }[mode];
  const params = new URLSearchParams();
  params.set("view", mode);
  if (status) params.set("status", status);
  if (before) params.set("before", before);
  $("history-message").textContent = "Loading runs…";
  $("history-newer").disabled = $("history-older").disabled = true;
  historyNext = null;
  $("run-rows").replaceChildren();
  try {
    const page = await api("/api/runs?" + params);
    if (epoch !== historyEpoch) return;
    historyNext = page.next_before;
    $("run-rows").innerHTML = page.runs.map((r) => `<tr>
      <td><strong>${esc(r.source)}</strong><span class="subtext">${esc(r.logical_path)}</span></td>
      <td>${badge(r.status)}${recoveryEvidence(r)}${r.managed ? "" : '<span class="subtext">Legacy run</span>'}</td>
      <td>${esc(label(r.current_stage))}<span class="subtext">${esc(r.stop_reason ? label(r.stop_reason) : "—")}</span></td>
      <td>${date(r.created_at)}${r.last_execution_started_at ? `<span class="subtext">${r.last_execution_finished_at ? `Last execution finished ${date(r.last_execution_finished_at)}` : `Last execution started ${date(r.last_execution_started_at)}`}</span>` : ""}</td>
      <td><button class="small-button" data-inspect="${esc(r.id)}">Inspect</button></td>
    </tr>`).join("");
    $("history-message").textContent = page.runs.length
      ? `Page ${historyCursors.length} · ${page.runs.length} runs` : "No tracked runs match this selection.";
    if (page.local_evidence_incomplete) $("history-message").textContent += " · Some queue or supervisor evidence is unavailable.";
  } catch (e) {
    if (epoch === historyEpoch) $("history-message").textContent = e.message;
  } finally {
    if (epoch === historyEpoch) {
      $("history-older").disabled = !historyNext;
      $("history-newer").disabled = historyCursors.length === 1;
    }
  }
}

$("run-view").onchange = () => { historyCursors = [null]; $("run-status").value = ""; void loadHistory(); };
$("run-status").onchange = () => { historyCursors = [null]; void loadHistory(); };
$("history-older").onclick = () => { if (historyNext) { historyCursors.push(historyNext); void loadHistory(); } };
$("history-newer").onclick = () => { if (historyCursors.length > 1) { historyCursors.pop(); void loadHistory(); } };
void loadHistory();

function inspectFromList(id) {
  if (dirty) return;
  detailEpoch++;
  currentId = null;
  $("drawer-label").textContent = "RUN DETAILS";
  $("detail-name").textContent = "Ingestion run";
  $("detail-body").innerHTML = '<section id="run-evidence" class="detail-section"></section>';
  if (!$("detail").open) $("detail").showModal();
  void openRun(id);
}

function renderQueueEvidence(queue) {
  if (!queue || queue.evidence === "none") return "";
  const current = queue.current;
  const evidence = { lock: "Queue lock held", starting: "Starting", journal_only: "Local history" }[queue.evidence];
  return `<h3>Import queue</h3>
    <p>${queue.id ? `<code>${esc(queue.id)}</code> · ` : ""}${esc(evidence)}${queue.recorded_status ? ` · recorded ${esc(label(queue.recorded_status))}` : ""}</p>
    ${queue.active && !queue.journal_available ? "<p>Queue journal unavailable on this host.</p>" : ""}
    ${current ? `<p>${esc(current.file)} · ${esc(label(current.status))}${current.run_id ? ` · run <code>${esc(current.run_id)}</code>` : ""}${current.execution_id ? ` · execution <code>${esc(current.execution_id)}</code>` : ""}</p>` : ""}
    ${queue.recent_finished.length ? `<details><summary>Recent queue results</summary><ul>${queue.recent_finished.map((file) => {
      const newer = file.verification_evidence?.newer_canonical_build_records;
      return `<li>${esc(file.file)} · ${esc(label(file.outcome || file.status))}${file.recorded_coverage ? ` · recorded ${esc(label(file.recorded_coverage))}` : ""}${file.current_coverage ? ` · current ${esc(label(file.current_coverage))}` : ""}${newer ? ` · ${number(newer)} records with newer canonical builds` : ""}</li>`;
    }).join("")}</ul></details>` : ""}`;
}
function renderOperations(o) {
  const panel = $("operations");
  if (o.components.database.status !== "available") {
    panel.innerHTML =
      "<h2>Pipeline evidence unavailable</h2><p>Inspect database connectivity. The displayed inventory may be older.</p>";
    return;
  }
  const active = o.tasks.filter((t) => t.state === "running");
  const stages = o.tasks.reduce((all, t) => {
    (all[t.stage] ??= { done: 0, pending: 0, active: 0, blocked: 0 })[
      t.state === "running"
        ? "active"
        : t.state === "quarantined"
          ? "blocked"
          : ["succeeded", "reused", "skipped"].includes(t.state)
            ? "done"
            : "pending"
    ] += t.records;
    return all;
  }, {});
  const metrics = o.provider_metrics
    .map(
      (m) =>
        `<li>${esc(label(m.provider))} / ${esc(label(m.operation))}: ${number(m.requests)} calls, ${m.mean_latency_ms === null ? "unknown" : (m.mean_latency_ms / 1000).toFixed(1)}s mean, ${m.mean_batch_size} records/call, ${number(m.failed)} failed</li>`,
    )
    .join("");
  panel.innerHTML = `<h2>${esc(label(o.decision.action))}</h2><p>${esc(o.decision.reason || o.decision.item?.reason || o.execution?.logical_path || "No active worker")}</p>
    <p>${number(o.summary.ready_to_verify)} files ready to verify</p>
    ${o.components.local.jobs.some((job) => job.assessment === "terminal_execution") ? `<p class="muted-note">${number(o.components.local.jobs.filter((job) => job.assessment === "terminal_execution").length)} unfinished journals reference terminal executions.</p>` : ""}
    ${renderQueueEvidence(o.import_queue)}
    ${o.recent_executions?.length ? `<details><summary>Recent executions</summary><ul>${o.recent_executions.map((execution) => `<li>${esc(execution.file)} · ${esc(label(execution.status))} · ${date(execution.finished_at)}${execution.stop_reason ? ` · ${esc(label(execution.stop_reason))}` : ""}</li>`).join("")}</ul></details>` : ""}
    ${o.execution ? `<p class="muted-note">Run <code>${esc(o.execution.run_id)}</code> · ${esc(label(o.execution.status))} · scheduler ${o.execution.scheduler_version} · heartbeat ${date(o.execution.heartbeat_at)}</p>` : ""}
    ${o.active_tasks?.length ? `<p>Active records: ${o.active_tasks.map((t) => `${esc(t.source_record_id)} (${esc(t.stage)}, ${Math.round(t.active_seconds)}s)`).join(" · ")}</p>` : ""}
    <div class="stage-overview">${Object.entries(stages)
      .map(
        ([name, t]) =>
          `<div><strong>${esc(label(name))}</strong><span>${number(t.done)} done · ${number(t.active)} active · ${number(t.pending)} pending · ${number(t.blocked)} blocked</span></div>`,
      )
      .join("")}</div>
    <h3>Interventions (${o.interventions.length})</h3>${o.interventions.length ? "<ul>" + o.interventions.map((x) => `<li><strong>${esc(label(x.code))}</strong> · ${esc(x.scope)}${x.source_record_id ? " · record " + esc(x.source_record_id) : ""}<br>${esc(x.message || "Inspect pinned evidence")}</li>`).join("") + "</ul>" : "<p>No current interventions.</p>"}
    <details><summary>Provider performance and improvement opportunities</summary><ul>${metrics}</ul>${o.improvements.map((x) => `<p><strong>${esc(label(x.code))}</strong> · ${esc(x.confidence)}<br>${esc(x.recommendation)}<br><small>${esc(x.experiment)}</small></p>`).join("")}</details>
    <p class="muted-note">Scan: ${o.scans.length ? date(o.scans[0].started_at) + " · " + esc(o.scans[0].status) + (o.scans[0].git_commit ? " · " + esc(o.scans[0].git_commit.slice(0, 8)) : "") : "No durable scan receipt yet"} · Database evidence ${date(o.observed_at)} · ${number(o.summary.degraded_records)} degraded source records require quality review.</p>`;
}
async function refresh() {
  if (loading) return;
  loading = true;
  try {
    const operations = await api("/api/overview?inventory=1");
    const requiredMissing = new Set(
      operations.interventions
        .filter((x) => [
          "expected_capture_missing",
          "expected_capture_scan_stale",
          "expected_capture_presence_unknown",
        ].includes(x.code))
        .map((x) => x.file),
    );
    snapshot = operations.inventory && {
      ...operations.inventory,
      summary: operations.summary,
      requiredMissing,
    };
    $("error").hidden = true;
    render();
    if (currentId) updateSummary();
    renderWorkers(operations);
    try {
      renderOperations(operations);
    } catch (e) {
      $("operations").innerHTML =
        "<h2>Worker evidence unavailable</h2><p>Inventory remains visible. Inspect ingest:overview for the current error.</p>";
    }
  } catch (e) {
    $("workers").innerHTML = "<h2>Worker status unavailable</h2><p>The latest check failed. Refresh to retry.</p>";
    error(e);
    $("connection").textContent = "Refresh failed · showing last evidence";
  } finally {
    loading = false;
  }
}
function summary(f) {
  return `<div class="detail-path">${esc(f.logical_path)}</div><div class="detail-badges">${badge(f.coverage)}${badge(f.execution)}${badge(f.freshness)}</div><p>${esc(f.next)}</p>
  <div class="detail-grid">${[
    ["Observed", f.records],
    ["Normalized", f.normalized],
    ["Coordinates", f.coordinates],
    ["Embedded", f.embedded],
    ["Linked", f.linked],
    ["Published", f.published],
    ["Excluded", f.excluded],
    ["Verified", f.verified],
  ]
    .map(
      ([k, n]) => `<div><strong>${number(n)}</strong><span>${k}</span></div>`,
    )
    .join("")}</div>
  <p class="muted-note">${f.extraction_complete ? `Full extraction recorded. ${number(f.source_rows)} source rows; ${number(f.records)} distinct records.` : "Full extraction has not been established. The total is unknown; observed records may be a sample."} ${f.degraded ? `${number(f.degraded)} degraded normalizations need quality review.` : ""} ${f.invalid ? `${number(f.invalid)} pinned inputs have changed or disappeared.` : ""}</p>
  <p class="muted-note">SHA-256 <code>${esc(f.file_sha256 || "not available")}</code><br>Last successful unit: ${date(f.last_commit_at)}${f.scan_error ? "<br>" + esc(f.scan_error) : ""}</p>`;
}
function commands(f) {
  return (
    Object.entries(f.commands)
      .sort(
        ([a], [b]) =>
          ["resume", "status", "verify", "start"].indexOf(a) -
          ["resume", "status", "verify", "start"].indexOf(b),
      )
      .filter(([, cmd]) => cmd)
      .map(
        ([key, cmd]) =>
          `<div class="command"><code><label>${esc({ start: "Start NEW full run (checks existing caches)", resume: "Continue existing run (keeps checkpoints)", verify: "Verify current outputs (manual)", status: "Inspect run evidence" }[key])}</label>${esc(cmd)}</code><button class="small-button" data-copy="${esc(cmd)}">Copy</button></div>`,
      )
      .join("") ||
    "<p>Classify this file and choose a category to get an ingestion command. Unsupported or missing files need attention first.</p>"
  );
}
function updateSummary() {
  const f = snapshot.files.find((f) => f.id === currentId);
  if (f && $("file-summary")) {
    $("file-summary").innerHTML = summary(f);
    $("file-commands").innerHTML = commands(f);
  }
}
async function openFile(id) {
  const epoch = ++detailEpoch;
  runEpoch++;
  currentId = id;
  selectedRun = null;
  dirty = false;
  const f = snapshot.files.find((f) => f.id === id);
  if (!f) return;
  let editVersion = f.updated_at;
  $("drawer-label").textContent = "FILE WORKSPACE";
  $("detail-name").textContent = f.logical_path.split("/").at(-1);
  $("detail-body").innerHTML =
    `<section class="detail-section" id="file-summary">${summary(f)}</section>
  <section class="detail-section"><h3>Pick up the work</h3><div id="file-commands">${commands(f)}</div><p class="muted-note">Run these in the repository root. Resume preserves the original scope, including sample limits. A new full-file run is needed to process the rest.</p></section>
  <section class="detail-section"><h3>Operator notes & classification</h3><form id="file-form"><div class="form-grid"><label>Category<select name="category"><option value="">Choose explicitly…</option>${snapshot.categories.map((c) => `<option value="${esc(c)}" ${f.category_slug === c ? "selected" : ""}>${esc(label(c))}</option>`).join("")}</select></label><label>Disposition<select name="disposition">${["needs_review", "import", "alternate", "supporting", "ignored"].map((d) => `<option value="${d}" ${f.disposition === d ? "selected" : ""}>${esc(label(d))}</option>`).join("")}</select></label><label>Priority<select name="priority">${[0, 1, 2, 3].map((n) => `<option value="${n}" ${f.priority === n ? "selected" : ""}>${["Normal", "Low", "Medium", "High"][n]}</option>`).join("")}</select></label></div><label class="notes-label">Next step, decisions, or reason to exclude<textarea name="notes" maxlength="10000" placeholder="Leave a clear next step for yourself or an agent…">${esc(f.notes)}</textarea></label><div class="form-actions"><span id="save-state" class="muted-note">Notes persist across scans.</span><span><button class="small-button" type="button" id="discard-draft">Discard draft</button> <button class="primary" type="submit">Save notes</button></span></div></form></section>
  <section class="detail-section"><h3>Recorded runs</h3><div id="runs">Loading runs…</div></section>
  <section class="detail-section"><h3>Attempt evidence</h3><div id="run-evidence">Select a run to inspect attempts.</div></section>
  <section class="detail-section"><h3>File history & provider usage</h3><div id="history">Loading history…</div></section>`;
  if (!$("detail").open) $("detail").showModal();
  $("discard-draft").onclick = () => {
    dirty = false;
    closeDetail();
  };
  $("file-form").addEventListener("input", () => {
    dirty = true;
    $("save-state").textContent = "Unsaved changes";
  });
  $("file-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    const submit = event.target.querySelector("button[type=submit]");
    submit.disabled = true;
    try {
      const saved = await api(`/api/files/${id}`, "PATCH", {
        category_slug: form.get("category") || null,
        disposition: form.get("disposition"),
        priority: Number(form.get("priority")),
        notes: form.get("notes"),
        expected_updated_at: editVersion,
      });
      editVersion = saved.updated_at;
      dirty = false;
      $("save-state").textContent = "Saved";
      toast("Notes and classification saved");
      await refresh();
    } catch (e) {
      $("save-state").textContent = e.message;
    } finally {
      submit.disabled = false;
    }
  });
  try {
    const detail = await api(`/api/files/${id}`);
    if (epoch !== detailEpoch) return;
    $("runs").innerHTML = detail.runs.length
      ? detail.runs
          .map(
            (r) =>
              `<div class="run-card"><button class="small-button" data-run="${r.id}">Inspect</button>${badge(r.status)} <span class="subtext">${r.scope_records} fixed records · ${r.managed ? "managed" : "legacy evidence"} · ${esc(r.current_stage || "planned")}</span><code>${r.id}</code><p>${date(r.last_execution_at || r.created_at)} · ${esc(r.stop_reason || "No stop reason recorded")}</p>${r.fatal_error ? `<p class="error-text">${esc(r.fatal_error)}</p>` : ""}</div>`,
          )
          .join("")
      : "<p>No tracked runs. Older direct imports cannot be attributed from file history.</p>";
    const m = detail.metrics;
    $("history").innerHTML =
      `<p>${number(m.requests)} attributed normalization requests · ${number(m.failed_requests)} failed · ${number(m.repair_requests)} repair requests · $${Number(m.cost_usd || 0).toFixed(4)} recorded cost${m.mean_seconds ? " · " + Number(m.mean_seconds).toFixed(1) + "s mean latency" : ""}</p><p class="muted-note">All tracked runs for this path. Legacy unattributed calls and matching/fusion costs are not included.</p><table><thead><tr><th>STAGE</th><th>ATTEMPTS</th><th>FAILED</th><th>REUSED</th><th>MEAN TIME</th></tr></thead><tbody>${detail.stageMetrics.map((s) => `<tr><td>${esc(s.stage)}</td><td>${number(s.attempts)}</td><td>${number(s.failed)}</td><td>${number(s.reused)}</td><td>${Number(s.mean_seconds || 0).toFixed(1)}s</td></tr>`).join("")}</tbody></table><p class="muted-note">Historical attempts include retries and resolved failures; reused attempts measure cache reuse, not provider requests avoided across all resumes.</p><h3 class="json-summary">${detail.discoveredVersions.length} discovered content version(s)</h3><table><thead><tr><th>HASH</th><th>SIZE</th><th>LAST SEEN</th></tr></thead><tbody>${detail.discoveredVersions.map((v) => `<tr><td><code title="${v.file_sha256}">${v.file_sha256.slice(0, 12)}</code></td><td>${number(v.byte_size)} B</td><td>${date(v.last_seen_at)}</td></tr>`).join("")}</tbody></table><details class="json-summary"><summary>Extraction versions & operator edit history (bounded)</summary><pre>${esc(JSON.stringify({ versions: detail.versions, edits: detail.edits }, null, 2))}</pre></details>`;
    if (detail.runs[0]) await openRun(detail.runs[0].id);
  } catch (e) {
    if (epoch === detailEpoch) $("runs").textContent = e.message;
  }
}
async function openRun(id, quiet = false) {
  const epoch = ++runEpoch;
  selectedRun = id;
  const container = $("run-evidence");
  if (!container) return;
  if (!quiet) container.textContent = "Loading attempt history…";
  try {
    const d = await api(`/api/runs/${id}`);
    if (epoch !== runEpoch || !$("detail").open) return;
    const r = d.run;
    const attempts = [
      ...new Map(
        [...d.attemptProblems, ...d.recentAttempts].map((a) => [a.id, a]),
      ).values(),
    ];
    const failedAttempt = r.status === "failed" && d.attemptProblems.find(a =>
      a.execution_id === d.executions[0]?.id && a.status === "failed");
    const inspectCommand = `pnpm --filter @lib/db-map ingest:status --run ${id} --json`;
    container.innerHTML = `<p><strong>${esc(r.source)}</strong> · ${esc(r.logical_path)}</p>
    <p>${badge(r.status)} · ${esc(label(r.current_stage))}${r.fatal_error ? ` · ${esc(r.fatal_error)}` : ""}</p>
    ${failedAttempt ? `<p><strong>Failed record attempt in latest execution</strong> · ${esc(label(failedAttempt.stage))} · <code>${esc(failedAttempt.source_record_id || failedAttempt.target_key)}</code></p>` : ""}
    <p><code>${esc(inspectCommand)}</code> <button class="small-button" data-copy="${esc(inspectCommand)}">Copy diagnostic command</button></p>
    <button class="small-button" data-run="${esc(id)}">Refresh attempt evidence</button><p class="muted-note">Snapshot: ${date(r.inspected_at)}</p><p><code>${esc(id)}</code></p><p class="muted-note">${esc(r.stop_reason || r.status)} · ${r.managed ? number(d.scopeRecords) + " records in scope" : "Legacy scope unavailable"} · ${r.verified_at ? "Verified " + date(r.verified_at) : "No verification recorded"}</p>
    ${r.managed && r.status === "running" ? `<button class="small-button" data-pause="${esc(r.id)}" ${r.stop_requested ? "disabled" : ""}>${r.stop_requested ? "Pause already requested" : "Request graceful pause"}</button>` : ""}
    <div class="detail-badges">${d.attempts.map((a) => badge(a.stage + ": " + a.status + " " + a.targets)).join("")}</div>
    <h3>Execution attempts</h3>
    ${d.executions.length ? d.executions.map((e) => `<p><code>${esc(e.id)}</code> · ${badge(e.status)} · ${esc(e.host)}:${esc(e.pid)}<br>
      Started ${date(e.started_at)} · ${e.finished_at ? "finished " + date(e.finished_at) : "heartbeat " + date(e.heartbeat_at)}
      ${e.heartbeat_stale ? " · stale heartbeat" : ""}${e.stop_reason ? " · " + esc(label(e.stop_reason)) : ""}</p>`).join("") : "<p>No execution attempts recorded.</p>"}
    ${!r.managed ? `<p class="muted-note">Legacy run: immutable attempt history is unavailable. Inspect legacy jobs and source-wide evidence below.</p>` : ""}
    ${attempts.map((a) => `<details class="attempt-card"><summary>${esc(a.stage)} · ${esc(a.source_record_id || a.target_key)} · ${esc(a.status)}</summary><p>${date(a.started_at)} → ${date(a.finished_at)}</p>${a.error?.message ? `<p class="error-text">${esc(a.error.message)}</p>` : ""}<pre>${esc(JSON.stringify({ input: a.input, output: a.output, error: a.error }, null, 2))}</pre>${a.source_record_id && r.source ? `<button class="small-button" data-copy="${esc("pnpm --filter @lib/db-map ingest:trace --source " + quote(r.source) + " --record " + quote(a.source_record_id))}">Copy record trace command</button>` : ""}</details>`).join("")}
    <details class="json-summary"><summary>Full diagnostic snapshot (includes legacy evidence)</summary><pre>${esc(JSON.stringify(d, null, 2))}</pre></details><p class="muted-note">Latest 10 entries per diagnostic section. Attempt history remains in PostgreSQL; samples are not the full history. A stale heartbeat does not prove why a process stopped.</p>`;
  } catch (e) {
    if (epoch === runEpoch) container.textContent = e.message;
  }
}
function quote(s) {
  return "'" + String(s).replaceAll("'", "'\\''") + "'";
}
function closeDetail() {
  if (dirty) {
    toast("Save your notes or choose Discard draft before closing.");
    return;
  }
  $("detail").close();
  currentId = null;
  selectedRun = null;
  detailEpoch++;
  runEpoch++;
  dirty = false;
}
$("close-detail").onclick = closeDetail;
$("detail").addEventListener("cancel", (e) => {
  e.preventDefault();
  closeDetail();
});
$("all-nav").onclick = () => chooseView("all");
$("attention-nav").onclick = () => chooseView("attention");
$("search").oninput = render;
$("category").onchange = render;
$("disposition").onchange = render;
$("refresh-data").onclick = async () => {
  await Promise.all([refresh(), refreshMonitor(), loadHistory()]);
  if (selectedRun) await openRun(selectedRun, true);
};
$("scan").onclick = async () => {
  try {
    $("scan").disabled = true;
    await api("/api/refresh", "POST", {});
    toast("Scanning local files. No ingestion or provider calls.");
    await refresh();
  } catch (e) {
    error(e);
    $("scan").disabled = false;
  }
};
document.addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.view) chooseView(b.dataset.view);
  if (b.dataset.category) {
    $("category").value = b.dataset.category;
    render();
  }
  if (b.dataset.file) await openFile(b.dataset.file);
  if (b.dataset.inspect) inspectFromList(b.dataset.inspect);
  if (b.dataset.run) await openRun(b.dataset.run);
  if (b.dataset.copy) {
    try {
      await navigator.clipboard.writeText(b.dataset.copy);
      toast("Command copied");
    } catch {
      toast("Clipboard unavailable. Select and copy the command.");
    }
  }
  if (b.dataset.pause) {
    const runId = b.dataset.pause;
    try {
      b.disabled = true;
      await api(`/api/runs/${runId}/pause`, "POST", {});
      toast(`Pause requested for run ${runId}. The current unit may still be finishing.`);
      if (selectedRun === runId) await openRun(runId);
      await refresh();
    } catch (e) {
      toast(`Pause request for run ${runId} failed. ${e.message}`);
      b.disabled = false;
    }
  }
});
window.addEventListener("beforeunload", (e) => {
  if (dirty) {
    e.preventDefault();
    e.returnValue = "";
  }
});
setInterval(() => {
  if (!document.hidden) void refresh();
}, 10000);
void refresh();

/* Live monitor: current run progress, import queue, geocoding quota and data quality. */
const minutes = (m) =>
  m === null || m === undefined
    ? "unknown"
    : m < 1
      ? "under a minute"
      : m < 120
        ? `${Math.round(m)} min`
        : m < 2880
          ? `${(m / 60).toFixed(1)} h`
          : `${(m / 1440).toFixed(1)} days`;
const bar = (value, max, title) =>
  `<progress value="${Number(value) || 0}" max="${Math.max(1, Number(max) || 0)}" title="${esc(title)}"></progress>`;
const QUEUE_ICON = {
  pending: "·",
  running: "▶",
  waiting_quota: "⏸",
  succeeded: "✔",
  skipped_complete: "✔",
  needs_attention: "✖",
  stopped: "■",
};
const FLAG_LABEL = {
  general_location: "General location",
  source_needs_review: "Source needs review",
  generated_name: "Generated name",
  missing_address: "Missing address",
};

function renderMonitor(m) {
  const run = m.run;
  const runHtml = run
    ? `<div class="monitor-card wide">
        <h3>${esc(run.source)} · ${badge(run.status)}</h3>
        <p class="muted-note">${esc(run.file ?? "")} · run <code>${esc(run.run_id)}</code>${
          run.stop_reason
            ? run.status === "succeeded"
              ? ` · result: ${esc(label(run.stop_reason))}`
              : ` · stopped: ${esc(label(run.stop_reason))}`
            : ""
        } · heartbeat ${date(run.heartbeat_at)}</p>
        <table class="monitor-stages"><tbody>${run.stages
          .map(
            (s) => `<tr><th>${esc(label(s.stage))}</th>
              <td>${bar(s.done, s.total, `${s.done} of ${s.total}`)}</td>
              <td>${number(s.done)} / ${number(s.total)}</td>
              <td>${s.running ? `${number(s.running)} active · ` : ""}${
                s.waiting_budget ? `${number(s.waiting_budget)} waiting for quota · ` : ""
              }${s.quarantined ? `${number(s.quarantined)} quarantined · ` : ""}${s.per_minute}/min</td>
              <td>${s.done + s.quarantined >= s.total ? "done" : run.status === "running" ? `ETA ${minutes(s.eta_minutes)}` : ""}</td></tr>`,
          )
          .join("")}</tbody></table>
        <p>${number(run.records)} records in scope${
          run.status === "running" ? ` · whole file ETA ${minutes(run.eta_minutes)} (last ${m.window_minutes} min rate)` : ""
        }${run.verified_at ? ` · verified ${date(run.verified_at)}` : ""}${
          run.status === "waiting_budget" && run.stop_reason === "provider_daily_quota" && run.provider_quota?.resets_at
            ? ` · paused for the geocoding quota until ${date(run.provider_quota.resets_at)}`
            : ""
        }</p>
      </div>`
    : `<div class="monitor-card wide"><h3>No run yet</h3><p>Start an import or an import queue.</p></div>`;
  const quota = m.quota;
  const quotaHtml = quota
    ? `<div class="monitor-card"><h3>LocationIQ today</h3>
        ${bar(quota.requests, quota.limit ?? quota.requests, `${quota.requests} requests`)}
        <p><strong>${number(quota.requests)}</strong>${quota.limit ? ` of ${number(quota.limit)} · ${number(quota.remaining)} left` : " requests (no local limit)"}</p>
        <p class="muted-note">${quota.exhausted ? "Quota reached: geocoding pauses runs" : "Available"} · resets ${date(quota.resets_at)}</p></div>`
    : `<div class="monitor-card"><h3>LocationIQ today</h3><p>Unavailable</p></div>`;
  const queue = m.queue;
  const queueHtml = queue
    ? `<div class="monitor-card"><h3>Import queue · ${badge(queue.status)}</h3>
        ${queue.message ? `<p>${esc(queue.message)}</p>` : ""}
        ${
          queue.entry_counts
            ? `<p class="muted-note">${Object.entries(queue.entry_counts)
                .map(([s, n]) => `${number(n)} ${esc(label(s))}`)
                .join(" · ")}${
                queue.entries_total > queue.entries.length
                  ? ` · showing ${number(queue.entries_offset + 1)}–${number(queue.entries_offset + queue.entries.length)} of ${number(queue.entries_total)}`
                  : ""
              }</p>`
            : ""
        }
        <ol class="queue-list">${queue.entries
          .map(
            (e) =>
              `<li class="${esc(e.status)}" title="${esc(e.reason ?? e.status)}"><span>${QUEUE_ICON[e.status] ?? "·"}</span> ${esc(
                e.file.split("/").pop(),
              )} <small>${esc(label(e.status))}${e.status === "waiting_quota" && e.resets_at ? ` until ${date(e.resets_at)}` : ""}</small></li>`,
          )
          .join("")}</ol>
        <p class="muted-note">Queue <code>${esc(queue.id)}</code> · updated ${date(queue.updated_at)}</p></div>`
    : `<div class="monitor-card"><h3>Import queue</h3><p>No queue. Start one with <code>ingest:import-queue start --plan …</code></p></div>`;
  const q = m.quality;
  const flags = q ? Object.entries(q.review_flags) : [];
  const qualityHtml = !q
    ? `<div class="monitor-card"><h3>Published data</h3><p>Unavailable right now (the quality query failed); retrying.</p></div>`
    : `<div class="monitor-card"><h3>Published data</h3>
      <p class="muted-note">As of ${date(m.quality_observed_at)}${
        m.quality_stale ? " · <strong>stale: the latest refresh failed, retrying</strong>" : ""
      }</p>
      <p><strong>${number(q.published_pois)}</strong> POIs · ${number(q.precise_pois)} precise · ${number(q.general_pois)} general${
        q.unknown_specificity_pois ? ` · ${number(q.unknown_specificity_pois)} unknown` : ""
      }</p>
      ${bar(q.precise_pois, q.published_pois, "precise share")}
      <p class="muted-note">${number(q.research_records)} source records · ${number(q.unlocated_records)} unlocated · ${number(q.normalization_failed)} normalization failed · ${number(q.degraded)} degraded</p>
      <h4>Review flags</h4>${
        flags.length
          ? `<ul>${flags.map(([f, n]) => `<li>${esc(FLAG_LABEL[f] ?? label(f))}: ${number(n)}</li>`).join("")}</ul>`
          : "<p>None flagged.</p>"
      }</div>`;
  const sources = q?.by_source?.length
    ? `<details class="monitor-sources"><summary>Per-source quality (${
        q.sources_total > q.by_source.length
          ? `largest ${number(q.by_source.length)} of ${number(q.sources_total)} sources; totals above cover all`
          : number(q.by_source.length)
      })</summary>
        <table><thead><tr><th>Source</th><th>Records</th><th>Published POIs</th><th>Unlocated</th><th>Failed</th><th>Degraded</th><th>Non-POI</th></tr></thead><tbody>${q.by_source
          .map(
            (s) =>
              `<tr><td>${esc(s.source)}</td><td>${number(s.records)}</td><td>${number(s.published_pois)}</td><td>${number(s.unlocated)}</td><td>${number(s.normalization_failed)}</td><td>${number(s.degraded)}</td><td>${number(s.non_poi)}</td></tr>`,
          )
          .join("")}</tbody></table></details>`
    : "";
  $("monitor").innerHTML = `<h2>Live monitor <small class="muted-note">${date(m.observed_at)}</small></h2>
    <div class="monitor-grid">${runHtml}${quotaHtml}${queueHtml}${qualityHtml}</div>${sources}`;
}

let monitorLoading = false;
async function refreshMonitor() {
  if (monitorLoading) return;
  monitorLoading = true;
  try {
    renderMonitor(await api("/api/monitor"));
  } catch (e) {
    $("monitor").innerHTML = `<h2>Live monitor</h2><p>Monitor unavailable: ${esc(e.message ?? e)}</p>`;
  } finally {
    monitorLoading = false;
  }
}
setInterval(() => {
  if (!document.hidden) void refreshMonitor();
}, 10000);
void refreshMonitor();
