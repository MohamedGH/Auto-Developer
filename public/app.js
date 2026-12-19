const $ = id => document.getElementById(id);
let sessionToken = "";
let lastState = null;
let historyBusy = false;

const examples = [
  "Inspect this repository before changing anything. Identify its architecture, framework, main user workflows, existing tests, and the five most valuable improvements. Do not modify code in this analysis step. Return a prioritized implementation plan.",
  "Implement the highest-priority functional improvement from the approved plan. Follow existing project conventions, preserve working behavior, and add or update regression tests.",
  "Improve the most important user-facing workflow. Make the interface responsive on small screens, accessible by keyboard, and clear in loading, empty, success, and error states.",
  "Review security, validation, authorization, error handling, and data consistency. Fix concrete vulnerabilities or defects and add focused tests.",
  "Run the project's available tests, lint, type checks, and production build. Fix regressions introduced by the changes. Report the exact commands run and any remaining failures."
];

function parsePrompts(value) {
  return value.split(/^\s*---\s*$/m).map(part => part.trim()).filter(Boolean);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[character]));
}

async function ensureSessionToken() {
  if (sessionToken) return;
  const response = await fetch("/api/state", { cache: "no-store" });
  const state = await response.json();
  if (!response.ok || !state.sessionToken) throw new Error("Could not establish a local dashboard session.");
  sessionToken = state.sessionToken;
}

async function api(url, body) {
  if (url !== "/api/state") await ensureSessionToken();
  const isRead = body === undefined;
  const headers = sessionToken ? { "X-Auto-Developer-Token": sessionToken } : {};
  if (!isRead) headers["Content-Type"] = "application/json";
  const response = await fetch(url, {
    method: isRead ? "GET" : "POST",
    headers,
    cache: "no-store",
    body: isRead ? undefined : JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  if (data.sessionToken) sessionToken = data.sessionToken;
  if (!response.ok) throw new Error(data.error || "Request failed (" + response.status + ").");
  return data;
}

function setNotice(message, type) {
  const node = $("notice");
  node.className = "notice " + (type || "");
  node.textContent = message;
}

function statusLabel(status) {
  const labels = { pending: "Pending", running: "Running", completed: "Completed", error: "Failed" };
  return labels[status] || status || "Unknown";
}

function renderQueue(queue) {
  const opened = new Set(Array.from($("queueList").querySelectorAll("details[open]")).map(node => node.dataset.itemId));
  const existingPatchBoxes = Array.from($("queueList").querySelectorAll(".patch-checkbox"));
  const selectedPatches = new Set(existingPatchBoxes.filter(input => input.checked).map(input => input.value));
  const hadPatchBoxes = existingPatchBoxes.length > 0;
  if (!queue.length) {
    $("queueList").innerHTML = '<div class="empty-state">Load a prompt queue to see its steps here.</div>';
    return;
  }
  $("queueList").innerHTML = queue.map((item, index) => {
    const badge = '<span class="task-status ' + escapeHtml(item.status) + '">' + escapeHtml(statusLabel(item.status)) + '</span>';
    let detail = "";
    if (item.kind === "fix") {
      if (item.patchStatus === "ready") {
        const checked = hadPatchBoxes ? selectedPatches.has(item.id) : true;
        detail += '<label class="patch-select"><input class="patch-checkbox" type="checkbox" value="' + escapeHtml(item.id) + '"' + (checked ? " checked" : "") + '> Include this generated patch</label>';
        detail += '<div class="patch-ready">Unified diff ready · ' + escapeHtml((item.patchFiles || []).length) + ' file(s)</div>';
        detail += '<details class="patch-preview"><summary>Preview generated diff</summary><pre>' + escapeHtml(item.patch || "") + '</pre></details>';
      } else if (item.status === "completed") {
        detail += '<div class="task-error"><strong>No valid patch extracted</strong><p>' + escapeHtml(item.patchError || "The response did not contain a valid unified patch.") + '</p></div>';
      }
    }
    if (item.response) detail += '<div class="task-output"><strong>ChatGPT response</strong><pre>' + escapeHtml(item.response) + '</pre></div>';
    if (item.error) detail += '<div class="task-error"><strong>Needs attention</strong><p>' + escapeHtml(item.error) + '</p></div>';
    const retry = item.status === "error"
      ? '<button class="tiny-button" data-retry-id="' + escapeHtml(item.id) + '">Retry this step</button>'
      : "";
    const isOpen = opened.has(item.id) ? " open" : "";
    return '<details class="queue-item ' + escapeHtml(item.status) + '"' +
      ' data-item-id="' + escapeHtml(item.id) + '"' + isOpen + '>' +
      '<summary><span class="step-index">' + String(index + 1).padStart(2, "0") + '</span>' +
      '<span class="task-prompt">' + escapeHtml(item.label || String(item.text).slice(0, 220)) + '</span>' + badge + '</summary>' +
      '<div class="task-detail">' + detail + retry + '</div></details>';
  }).join("");

  $("queueList").querySelectorAll("[data-retry-id]").forEach(button => {
    button.addEventListener("click", async event => {
      event.preventDefault();
      try {
        render(await api("/api/retry", { itemId: button.dataset.retryId }));
        setNotice("Failed step reset. Check the ChatGPT conversation, then start the queue.", "success");
      } catch (error) {
        setNotice(error.message, "error");
      }
    });
  });
}

function renderFixPipeline(pipeline, queue) {
  const panel = $("fixPipelinePanel");
  const fixItems = (queue || []).filter(item => item.kind === "fix");
  panel.hidden = !fixItems.length && !pipeline;
  if (panel.hidden) return;

  const readyItems = fixItems.filter(item => item.status === "completed" && item.patchStatus === "ready");
  const patchInputs = Array.from($("queueList").querySelectorAll(".patch-checkbox"));
  const currentSelection = patchInputs.filter(input => input.checked).map(input => input.value);
  const selectedIds = patchInputs.length ? currentSelection : readyItems.map(item => item.id);
  $("selectedPatchCount").textContent = selectedIds.length + " valid patch(es) selected";
  $("applyPatchesBtn").disabled = !selectedIds.length || Boolean(pipeline && pipeline.status !== "none" && pipeline.status !== "patch_failed");
  $("applyPatchesBtn").textContent = pipeline && pipeline.status === "applied"
    ? "Patches applied locally"
    : "Apply selected patches locally";
  $("applyPatchesBtn").disabled = $("applyPatchesBtn").disabled || !readyItems.length || (pipeline && ["applied","checks_passed","checks_failed","checks_skipped","pushed"].includes(pipeline.status));

  const statusLabels = {
    applied: "Patch applied locally. Review changed files and choose validation checks.",
    checks_passed: "All selected automated checks passed. The repository is ready for explicit publication.",
    checks_failed: "One or more checks failed. Fix the issue or regenerate the correction before publishing.",
    checks_skipped: "You explicitly accepted publication without automated checks.",
    pushed: "Changes were committed and pushed successfully.",
    patch_failed: "Patch application failed. The local repository was not changed."
  };
  if (!pipeline) {
    $("fixPipelineBadge").textContent = readyItems.length ? "Patches ready" : "Awaiting patches";
    $("fixPipelineStatus").textContent = readyItems.length
      ? "ChatGPT returned " + readyItems.length + " valid unified diff(s). Select the patches you want to apply."
      : "Complete one or more correction tasks in ChatGPT. Each response must contain an AUTO_DEVELOPER_PATCH unified diff.";
    $("validationSection").hidden = true;
    $("publishSection").hidden = true;
    return;
  }

  $("fixPipelineBadge").textContent = String(pipeline.status || "pending").replace(/_/g, " ");
  const repairLoop = pipeline.repairLoop || null;
  $("fixPipelineStatus").textContent = repairLoop && repairLoop.status === "running"
    ? "Automatic repair in progress · attempt " + (repairLoop.currentIteration || 1) + "/" + repairLoop.maxIterations + "."
    : repairLoop && repairLoop.status === "completed"
      ? "Automatic repair completed. All authorized checks passed."
      : statusLabels[pipeline.status] || pipeline.checkError || pipeline.pushError || "Patch workflow status: " + pipeline.status;
  $("pipelineFiles").innerHTML = (pipeline.changedFiles || []).map(file =>
    '<div class="pipeline-file"><span class="task-status completed">changed</span><code>' + escapeHtml(file) + '</code></div>'
  ).join("");

  const showValidation = ["applied","checks_passed","checks_failed","checks_skipped","pushed"].includes(pipeline.status);
  $("validationSection").hidden = !showValidation;
  const checks = (pipeline.availableChecks || []).filter(command => !command.unavailable);
  $("validationChecks").innerHTML = checks.length
    ? checks.map(command => '<div class="validation-command"><icon name="terminal" size="xs"></icon><code>' + escapeHtml(command.label) + '</code></div>').join("")
    : '<div class="empty-state">No recognized test, lint, type-check or build command was found.</div>';
  const repairRunning = Boolean(repairLoop && repairLoop.status === "running");
  $("runChecksBtn").hidden = checks.length === 0;
  $("runChecksBtn").disabled = repairRunning || !["applied","checks_failed"].includes(pipeline.status);
  $("skipChecksArea").hidden = checks.length > 0 || !["applied","checks_failed"].includes(pipeline.status);

  const showRepairLoop = pipeline.status === "checks_failed" || Boolean(repairLoop);
  $("repairLoopSection").hidden = !showRepairLoop;
  $("repairLoopConsent").disabled = repairRunning || pipeline.testsPassed === true;
  $("repairLoopMax").disabled = repairRunning || pipeline.testsPassed === true;
  $("repairLoopBtn").hidden = !showRepairLoop || repairRunning || pipeline.testsPassed === true;
  $("repairLoopBtn").disabled = !showRepairLoop || repairRunning || pipeline.testsPassed === true ||
    !$("repairLoopConsent").checked || !(lastState && lastState.browserStatus === "ready") ||
    Boolean(lastState && ["running","paused","stopping"].includes(lastState.status));
  $("repairLoopStatus").textContent = repairLoop
    ? (repairLoop.status === "running"
      ? "ChatGPT is diagnosing the latest failures. Each accepted patch is applied locally and the approved checks are rerun."
      : repairLoop.summary || repairLoop.error || ("Last automatic repair status: " + repairLoop.status))
    : "The last validation failed. Choose an attempt limit and explicitly authorize sending its output to ChatGPT.";
  $("repairLoopHistory").innerHTML = repairLoop && Array.isArray(repairLoop.iterations)
    ? repairLoop.iterations.map(record =>
      '<details class="repair-attempt"><summary>Attempt ' + escapeHtml(record.iteration) + ' · ' + escapeHtml(record.status) + '</summary>' +
      (record.patchFiles ? '<p>Patch files: ' + escapeHtml(record.patchFiles.join(", ")) + '</p>' : '') +
      (record.response ? '<details><summary>ChatGPT response and proposed patch</summary><pre>' + escapeHtml(record.response) + '</pre></details>' : '') +
      (record.validation ? '<details><summary>Validation result</summary><pre>' + escapeHtml(JSON.stringify(record.validation, null, 2)) + '</pre></details>' : '') +
      (record.error ? '<p class="task-error">' + escapeHtml(record.error) + '</p>' : '') +
      '</details>'
    ).join("")
    : "";

  const results = pipeline.checkResults || [];
  $("validationResults").innerHTML = results.map(result =>
    '<div class="validation-result"><span class="task-status ' + (result.status === "passed" ? "completed" : "error") + '">' +
    escapeHtml(result.status) + '</span><b>' + escapeHtml(result.label) + '</b>' +
    (result.output ? '<details><summary>Show output</summary><pre>' + escapeHtml(result.output) + '</pre></details>' : '') +
    '</div>'
  ).join("");

  const canPublish = pipeline.status === "checks_passed" || pipeline.status === "checks_skipped";
  $("publishSection").hidden = !canPublish && pipeline.status !== "pushed";
  const branch = (lastState && lastState.analysis && lastState.analysis.branch) || "main";
  const phrase = pipeline.status === "checks_skipped" ? "PUSH WITHOUT TESTS TO " + branch : "PUSH TO " + branch;
  $("pushPhrase").textContent = phrase;
  $("pushConfirmation").placeholder = phrase;
  if (document.activeElement !== $("pushConfirmation")) $("pushConfirmation").value = "";
  $("pushFixesBtn").disabled = !canPublish || $("pushConfirmation").value !== phrase;
  if (pipeline.status === "pushed" && pipeline.push) {
    $("featurePushResult").textContent = "Commit " + pipeline.push.commit + " pushed to " + pipeline.push.branch + ".";
    $("pushFeatureChangesBtn").disabled = true;
    const workflow = pipeline.workflowStatus || null;
    $("featureWorkflowArea").hidden = false;
    $("featureWorkflowCommit").textContent = "Commit vérifié : " + String(pipeline.push.commit).slice(0, 12);
    $("checkFeatureWorkflowBtn").disabled = Boolean(lastState && lastState.workflowCheckBusy);
    $("featureWorkflowStatus").className = "workflow-status " + (workflow ? workflow.status : pipeline.workflowCheckError ? "failure" : "waiting");
    $("featureWorkflowStatus").textContent = workflow
      ? workflow.message + (workflow.checkedAt ? " Vérifié le " + new Date(workflow.checkedAt).toLocaleString() + "." : "") +
        (workflow.action ? " " + workflow.action : "")
      : pipeline.workflowCheckError || "Le push est effectué. Vérifiez maintenant si GitHub Actions a bien lancé et terminé les workflows associés à ce commit.";
    $("featureWorkflowRuns").innerHTML = workflow && workflow.runs.length ? workflow.runs.map(run =>
      '<article class="workflow-run"><div class="workflow-run-head"><b>' + escapeHtml(run.name) + '</b><span class="task-status ' +
      (run.status === "completed" && run.conclusion === "success" ? "completed" :
        run.status === "completed" ? "error" : "running") + '">' +
      escapeHtml(run.status === "completed" ? run.conclusion : run.status) + '</span></div>' +
      '<small>Run #' + escapeHtml(run.run_number) + ' · ' + escapeHtml(run.event || "event") + '</small>' +
      (run.jobs || []).map(job =>
        '<div class="workflow-job"><b>' + escapeHtml(job.name) + '</b><span>' +
        escapeHtml(job.status === "completed" ? (job.conclusion || "completed") : job.status) + '</span></div>' +
        (job.steps || []).map(step => '<div class="workflow-step"><span>' + escapeHtml(step.name) +
          '</span><span>' + escapeHtml(step.status === "completed" ? (step.conclusion || "completed") : step.status) + '</span></div>'
        ).join("")
      ).join("") +
      (run.jobsError ? '<small class="workflow-error">' + escapeHtml(run.jobsError) + '</small>' : '') +
      '<a href="' + escapeHtml(run.html_url) + '" target="_blank" rel="noopener noreferrer">Ouvrir le workflow sur GitHub</a></article>'
    ).join("") : workflow && workflow.status === "waiting"
      ? '<div class="empty-state">Aucun workflow trouvé pour ce commit précis.</div>' : "";
  } else {
    $("featureWorkflowArea").hidden = true;
    $("featurePushResult").textContent = pipeline.pushError || "";
  }
}

$("featureMode").addEventListener("change", () => {
  const isNew = $("featureMode").value === "new";
  $("featureExistingFields").hidden = isNew;
  $("featureNewFields").hidden = !isNew;
});

$("prepareFeaturesBtn").addEventListener("click", async () => {
  const features = $("featureRequests").value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!features.length) { setNotice("Enter at least one feature request, one per line.", "warning"); return; }
  const mode = $("featureMode").value;
  const body = {
    mode, description: $("featureProjectDescription").value.trim(), features,
    ...(mode === "new" ? { name: $("featureProjectName").value.trim() }
      : { repoUrl: $("featureRepoUrl").value.trim(), branch: $("featureRepoBranch").value.trim() })
  };
  $("prepareFeaturesBtn").disabled = true;
  try {
    const result = await api("/api/features/prepare", body);
    render(result);
    setNotice("Project prepared and feature plan added to the ChatGPT queue. Connect a conversation and start the queue.", "success");
    $("featureManagerPanel").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) { setNotice(error.message, "error"); }
  finally { $("prepareFeaturesBtn").disabled = false; }
});

$("buildFeatureQueueBtn").addEventListener("click", async () => {
  if (!confirm("Generate one ChatGPT implementation task for each requested feature? Each task returns a unified Git patch; no files are changed until you apply selected patches.")) return;
  try {
    const result = await api("/api/features/queue", {});
    render(result);
    setNotice("Implementation queue created. Run the tasks in ChatGPT, then review the generated patches.", "success");
  } catch (error) { setNotice(error.message, "error"); }
});

$("featurePatchList").addEventListener("change", () => {
  if (lastState && lastState.featureProject) renderFeatureProject(lastState.featureProject, lastState.queue || []);
});

$("applyFeaturePatchesBtn").addEventListener("click", async () => {
  const itemIds = Array.from($("featurePatchList").querySelectorAll(".feature-patch-checkbox:checked")).map(input => input.value);
  if (!itemIds.length) return;
  if (!confirm("Apply " + itemIds.length + " selected feature patch(es) to the local repository? All selected diffs will be checked and applied as one transaction.")) return;
  try {
    const result = await api("/api/features/apply", { itemIds });
    render(result);
    setNotice("Feature patches applied locally. Review changed files and authorize the detected checks.", "success");
  } catch (error) { setNotice(error.message, "error"); }
});

$("runFeatureChecksBtn").addEventListener("click", async () => {
  const commands = lastState && lastState.featureProject && lastState.featureProject.pipeline
    ? (lastState.featureProject.pipeline.availableChecks || []).filter(command => !command.unavailable) : [];
  if (!commands.length) return;
  if (!confirm("These repository-defined commands may execute code:\n\n" + commands.map(command => command.label).join("\n") + "\n\nRun all detected checks now?")) return;
  try {
    const result = await api("/api/features/checks", { confirm: true });
    render(result);
    const passed = result.featureProject.pipeline.testsPassed === true;
    setNotice(passed ? "All feature validation checks passed." : "Feature validation failed. Review the command output before proceeding.", passed ? "success" : "error");
  } catch (error) { setNotice(error.message, "error"); refreshState(); }
});

$("skipFeatureChecksBtn").addEventListener("click", async () => {
  if (!confirm("No automated validation command was detected. Accept the risk of publishing without automated tests?")) return;
  try {
    const result = await api("/api/features/checks", { confirm: true, skipNoChecks: true, confirmation: "I ACCEPT NO AUTOMATED TESTS" });
    render(result);
    setNotice("No-tests override recorded. Publication still requires exact branch confirmation.", "warning");
  } catch (error) { setNotice(error.message, "error"); }
});

$("connectFeatureRemoteBtn").addEventListener("click", async () => {
  const repoUrl = $("featureRemoteUrlAfter").value.trim() || $("featureRemoteUrl").value.trim();
  if (!repoUrl) return;
  if (!confirm("Attach this GitHub URL as origin? The repository must already exist and be empty. No code will be pushed yet.")) return;
  try {
    const result = await api("/api/features/connect-remote", { repoUrl });
    render(result);
    setNotice("GitHub remote attached. Changes will be pushed only after validation and exact confirmation.", "success");
  } catch (error) { setNotice(error.message, "error"); }
});

$("featurePushConfirmation").addEventListener("input", () => {
  if (lastState && lastState.featureProject) renderFeatureProject(lastState.featureProject, lastState.queue || []);
});

$("checkFeatureWorkflowBtn").addEventListener("click", async () => {
  const button = $("checkFeatureWorkflowBtn");
  button.disabled = true;
  button.textContent = "Vérification…";
  try {
    const result = await api("/api/features/workflow-status", {});
    render(result);
    setNotice("Résultat GitHub Actions actualisé pour le commit poussé.", "success");
  } catch (error) {
    $("featureWorkflowStatus").className = "workflow-status failure";
    $("featureWorkflowStatus").textContent = error.message;
    setNotice(error.message, "error");
    refreshState();
  } finally {
    button.disabled = false;
    button.textContent = "Vérifier à nouveau";
  }
});

$("pushFeatureChangesBtn").addEventListener("click", async () => {
  const phrase = $("featurePushPhrase").textContent;
  if ($("featurePushConfirmation").value !== phrase) return;
  const project = lastState && lastState.featureProject;
  if (!project) return;
  if (!confirm("Commit only the validated feature files and push to " + (project.remoteUrl || project.repoUrl || "origin") + " on " + project.branch + "?")) return;
  try {
    const result = await api("/api/features/push", { confirmation: phrase });
    render(result);
    setNotice("Feature changes committed and pushed.", "success");
  } catch (error) { setNotice(error.message, "error"); refreshState(); }
});


$("featureRepairConsent").addEventListener("change", () => {
  if (lastState && lastState.featureProject) renderFeatureProject(lastState.featureProject, lastState.queue || []);
});
$("featureRepairMax").addEventListener("change", () => {
  if (lastState && lastState.featureProject) renderFeatureProject(lastState.featureProject, lastState.queue || []);
});
$("featureRepairBtn").addEventListener("click", async () => {
  if (!$("featureRepairConsent").checked) return;
  const maxIterations = Number($("featureRepairMax").value);
  if (!confirm(
    "Start up to " + maxIterations + " automatic Feature Development repair attempt(s)?\n\n" +
    "The latest failed test output will be sanitized and sent to the active ChatGPT conversation. Each returned unified diff will be checked against protected paths, the approved patch files and current file hashes, then applied locally. Auto Developer will rerun only the validation commands you already authorized.\n\n" +
    "No commit or GitHub push will happen automatically."
  )) return;
  $("featureRepairBtn").disabled = true;
  try {
    const result = await api("/api/features/repair-loop", { confirm: true, maxIterations });
    $("featureRepairConsent").checked = false;
    render(result);
    setNotice("Feature Development automatic repair started. The dashboard will update after each patch and test run.", "info");
  } catch (error) {
    setNotice(error.message, "error");
    refreshState();
  }
});
