const $ = id => document.getElementById(id);
let sessionToken = "";
let lastState = null;
let historyBusy = false;
let stateRefreshBusy = false;
let detectedChatTabs = [];
let browserFlow = {
  discover: { status: "pending", message: "Waiting to scan Chrome / Edge." },
  review: { status: "pending", message: "Waiting for tab discovery." },
  connect: { status: "pending", message: "Waiting for a selection." },
  verify: { status: "pending", message: "Check the page and prompt composer." }
};
let parallelSelectionInitialized = false;
let parallelActionBusy = false;
let parallelCardIndex = 0;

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

function initializeDashboardCards() {
  const main = document.querySelector("main");
  if (!main) return;

  const sources = Array.from(main.children).filter(node =>
    node.tagName === "SECTION" && (node.classList.contains("panel") || node.classList.contains("grid"))
  );
  const icons = {
    "connect-chatgpt": "🔌",
    "browser-attach": "🌐",
    parallelExecutionPanel: "💬",
    featureManagerPanel: "🛠️",
    "analysis-panel": "🔎",
    "prompt-workspace": "📝",
    "queue-panel": "☷",
    fixPipelinePanel: "🧩",
    "chatgpt-debug-panel": "⚙️",
    "execution-history": "🕘"
  };
  const cards = [];

  sources.forEach((source, index) => {
    const isGrid = source.classList.contains("grid");
    const key = source.id ||
      (source.classList.contains("setup-strip") ? "connect-chatgpt" :
      source.classList.contains("browser-attach-panel") ? "browser-attach" :
      source.classList.contains("analysis-panel") ? "analysis-panel" :
      source.classList.contains("queue-panel") ? "queue-panel" :
      source.classList.contains("chatgpt-debug-panel") ? "chatgpt-debug-panel" :
      isGrid ? "prompt-workspace" : "execution-history");

    const card = document.createElement("details");
    card.className = (isGrid ? "panel dashboard-card dashboard-grid-card" : source.className + " dashboard-card");
    card.dataset.dashboardCard = key;
    if (source.id) card.id = source.id;
    if (source.hidden) card.hidden = true;
    card.open = index === 0;

    const summary = document.createElement("summary");
    summary.className = "dashboard-card-summary";

    const icon = document.createElement("span");
    icon.className = "dashboard-card-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = icons[key] || "▣";

    const heading = document.createElement("div");
    heading.className = "dashboard-card-heading";

    const body = document.createElement("div");
    body.className = isGrid
      ? "dashboard-card-content dashboard-card-grid-content grid"
      : "dashboard-card-content";

    if (isGrid) {
      const eyebrow = document.createElement("div");
      eyebrow.className = "eyebrow";
      eyebrow.textContent = "AUTOMATION WORKSPACE";
      const title = document.createElement("h2");
      title.textContent = "Prompt queue & live overview";
      const description = document.createElement("p");
      description.textContent = "Prepare instructions, control the run and monitor progress.";
      heading.append(eyebrow, title, description);
      while (source.firstChild) body.append(source.firstChild);
    } else {
      const setupCopy = source.querySelector(":scope > .setup-copy");
      const sectionHead = source.querySelector(":scope > .section-head");
      const titleNode = setupCopy || (sectionHead && sectionHead.firstElementChild);
      if (titleNode) {
        heading.append(titleNode.cloneNode(true));
      } else {
        const title = document.createElement("h2");
        title.textContent = "Dashboard section " + (index + 1);
        heading.append(title);
      }

      if (sectionHead) {
        const badge = Array.from(sectionHead.children).find(node => node.classList.contains("analysis-badge"));
        if (badge) {
          const badgeClone = badge.cloneNode(true);
          badgeClone.classList.add("dashboard-card-badge");
          summary.append(icon, heading, badgeClone);
        } else {
          summary.append(icon, heading);
        }

        const actions = Array.from(sectionHead.children).filter(node => node !== titleNode && node !== badge);
        if (actions.length) {
          const actionRow = document.createElement("div");
          actionRow.className = "dashboard-card-header-actions";
          actions.forEach(node => actionRow.append(node));
          body.append(actionRow);
        }
        sectionHead.remove();
      } else {
        summary.append(icon, heading);
      }

      if (setupCopy) setupCopy.remove();
      while (source.firstChild) body.append(source.firstChild);
    }

    if (isGrid) summary.append(icon, heading);
    const caret = document.createElement("span");
    caret.className = "dashboard-card-caret";
    caret.setAttribute("aria-hidden", "true");
    caret.textContent = "›";
    summary.append(caret);

    summary.addEventListener("click", () => {
      if (!card.open) {
        cards.forEach(other => {
          if (other !== card) other.open = false;
        });
      }
    });
    card.append(summary, body);
    source.replaceWith(card);
    card.addEventListener("toggle", () => {
      if (!card.open) return;
      cards.forEach(other => {
        if (other !== card) other.open = false;
      });
    });
    cards.push(card);
  });
}

initializeDashboardCards();

function initializeDashboardWorkflowNavigation() {
  const main = document.querySelector("main");
  if (!main) return;

  const cards = Array.from(main.querySelectorAll(":scope > details.dashboard-card"));
  if (!cards.length) return;

  const labels = {
    "connect-chatgpt": "Connect",
    "browser-attach": "Browser",
    parallelExecutionPanel: "Multi-Chat",
    featureManagerPanel: "Feature Dev",
    "analysis-panel": "Analysis",
    "prompt-workspace": "Prompt queue",
    "queue-panel": "Run queue",
    fixPipelinePanel: "Fix Pipeline",
    "chatgpt-debug-panel": "Diagnostics",
    "execution-history": "History"
  };

  const nav = document.createElement("nav");
  nav.className = "dashboard-workflow-nav";
  nav.setAttribute("aria-label", "Dashboard workflow navigation");

  const heading = document.createElement("div");
  heading.className = "dashboard-workflow-nav-heading";
  const eyebrow = document.createElement("span");
  eyebrow.className = "eyebrow";
  eyebrow.textContent = "WORKSPACE";
  const title = document.createElement("strong");
  title.textContent = "Quick navigation";
  heading.append(eyebrow, title);

  const track = document.createElement("div");
  track.className = "dashboard-workflow-nav-track";
  track.setAttribute("role", "group");
  track.setAttribute("aria-label", "Open a dashboard section");

  const counter = document.createElement("span");
  counter.className = "dashboard-workflow-nav-counter";
  counter.setAttribute("aria-live", "polite");

  const buttons = cards.map((card, index) => {
    const key = card.dataset.dashboardCard;
    const label = labels[key] || card.querySelector(":scope > summary h2")?.textContent?.trim() || "Section " + (index + 1);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "dashboard-workflow-nav-item";
    button.dataset.dashboardNav = key;
    button.dataset.dashboardLabel = label;
    button.disabled = card.hidden;
    button.title = card.hidden
      ? "Available when Fix Pipeline tasks are created"
      : "Open " + label + " section";
    button.setAttribute("aria-label", card.hidden
      ? label + " section is not currently available"
      : "Open " + label + " section");

    const number = document.createElement("span");
    number.className = "dashboard-workflow-nav-number";
    number.textContent = String(index + 1).padStart(2, "0");

    const icon = document.createElement("span");
    icon.className = "dashboard-workflow-nav-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = card.querySelector(":scope > summary .dashboard-card-icon")?.textContent || "•";

    const text = document.createElement("span");
    text.className = "dashboard-workflow-nav-label";
    text.textContent = label;
    button.append(number, icon, text);

    button.addEventListener("click", () => {
      cards.forEach(other => { other.open = other === card; });
      syncActiveCard();
      card.scrollIntoView({
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
        block: "start"
      });
    });

    track.append(button);
    return button;
  });

  function syncActiveCard() {
    const activeCard = cards.find(card => card.open && !card.hidden);
    const activeIndex = activeCard ? cards.indexOf(activeCard) : -1;
    buttons.forEach((button, index) => {
      const card = cards[index];
      const unavailable = card.hidden;
      const label = button.dataset.dashboardLabel;
      button.disabled = unavailable;
      button.title = unavailable
        ? "Available when Fix Pipeline tasks are created"
        : "Open " + label + " section";
      button.setAttribute("aria-label", unavailable
        ? label + " section is not currently available"
        : "Open " + label + " section");
      const active = index === activeIndex;
      button.classList.toggle("is-active", active);
      if (active) button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
    });
    counter.textContent = activeIndex < 0
      ? "Choose a section"
      : String(activeIndex + 1).padStart(2, "0") + " / " + String(cards.length).padStart(2, "0");
  }

  cards.forEach(card => card.addEventListener("toggle", syncActiveCard));
  const availabilityObserver = new MutationObserver(syncActiveCard);
  cards.forEach(card => availabilityObserver.observe(card, {
    attributes: true,
    attributeFilter: ["hidden"]
  }));
  nav.append(heading, track, counter);
  main.insertBefore(nav, cards[0]);
  syncActiveCard();
}

initializeDashboardWorkflowNavigation();

function initializeDashboardTutorialNavigation() {
  document.querySelectorAll("[data-open-dashboard-card]").forEach(button => {
    button.addEventListener("click", () => {
      const key = button.getAttribute("data-open-dashboard-card");
      const cards = Array.from(document.querySelectorAll("main > details.dashboard-card"));
      const target = cards.find(card => card.dataset.dashboardCard === key);
      if (!target) return;
      cards.forEach(card => { card.open = card === target; });
      const summary = target.querySelector(":scope > summary");
      if (summary) summary.focus({ preventScroll: true });
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });
}

initializeDashboardTutorialNavigation();

async function ensureSessionToken() {
  if (sessionToken) return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch("/api/state", { cache: "no-store", signal: controller.signal });
    const state = await response.json();
    if (!response.ok || !state.sessionToken) throw new Error("Could not establish a local dashboard session.");
    sessionToken = state.sessionToken;
  } catch (error) {
    if (error.name === "AbortError") throw new Error("Le serveur local ne répond pas. Vérifiez que le terminal Auto Developer est toujours ouvert.");
    throw error;
  } finally { clearTimeout(timeout); }
}
function requestTimeoutFor(url) {
  if (/^\/api\/(features|analysis)\/prepare$/.test(url)) return 260000;
  if (/^\/api\/(features|fixes)\/(checks|push)$/.test(url)) return 7200000;
  if (/^\/api\/(features|fixes)\/repair-loop$/.test(url)) return 30000;
  if (url === "/api/browser/open") return 260000;
  if (url === "/api/browser/extension/connect") return 75000;
  if (/^\/api\/browser\/(attach|extension\/select)$/.test(url)) return 35000;
  if (url === "/api/features/workflow-status") return 45000;
  return 45000;
}

async function api(url, body) {
  if (url !== "/api/state") await ensureSessionToken();
  const isRead = body === undefined;
  const headers = sessionToken ? { "X-Auto-Developer-Token": sessionToken } : {};
  if (!isRead) headers["Content-Type"] = "application/json";
  const controller = new AbortController();
  const timeoutMs = requestTimeoutFor(url);
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: isRead ? "GET" : "POST", headers, cache: "no-store",
      signal: controller.signal,
      body: isRead ? undefined : JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (data.sessionToken) sessionToken = data.sessionToken;
    if (!response.ok) throw new Error(data.error || "Request failed (" + response.status + ").");
    return data;
  } catch (error) {
    if (error.name === "AbortError") {
      const minutes = Math.round(timeoutMs / 60000);
      throw new Error("Délai maximal dépassé (" + minutes + " min) pendant " + url + ". Vérifiez l'état avant de relancer : l'opération côté serveur peut encore terminer.");
    }
    if (error instanceof TypeError) throw new Error("Connexion au serveur local perdue. L'état n'a pas été effacé : vérifiez le terminal puis actualisez.");
    throw error;
  } finally { clearTimeout(timeout); }
}

function setNotice(message, type) {
  const node = $("notice");
  node.className = "notice " + (type || "");
  node.textContent = message;
}

function statusLabel(status) {
  const labels = { pending: "Pending", running: "Running", completed: "Completed", error: "Failed", interrupted: "Interrupted · resumable", needs_review: "Review required" };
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
    const retry = ["error", "needs_review"].includes(item.status)
      ? '<button class="tiny-button" data-retry-id="' + escapeHtml(item.id) + '">Retry after manual check</button>'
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
    $("pushResult").innerHTML = 'Commit <code>' + escapeHtml(pipeline.push.commit) + '</code> pushed to <b>' + escapeHtml(pipeline.push.branch) + '</b>.';
    $("pushFixesBtn").disabled = true;
  } else {
    $("pushResult").textContent = pipeline.pushError || "";
  }
}


function renderAnalysis(analysis) {
  const panel = $("analysisSummary");
  const findingsPanel = $("findingsPanel");
  if (!analysis) {
    panel.hidden = true;
    findingsPanel.hidden = true;
    $("analysisState").textContent = "No repository scanned yet.";
    $("queueAnalysisBtn").disabled = true;
    return;
  }

  panel.hidden = false;
  const summary = analysis.summary || {};
  const stack = (summary.stack || []).join(", ") || "Unknown";
  const counts = summary.heuristicCountsByCategory || {};
  const detectorSummary = ["bugs", "security", "performance"]
    .map(category => category + ": " + (counts[category] || 0))
    .join(" · ");
  const statusText = {
    scanning: "Cloning and scanning repository…",
    prepared: "Scan complete. Ready to send the audit to ChatGPT.",
    queued: "Audit prompt is queued. Open ChatGPT and start the queue.",
    review: "AI review complete. Select findings to build a correction queue.",
    fixes_queued: "Correction queue created. Review the selected tasks below.",
    unparsed: "ChatGPT answered, but the structured findings block could not be parsed.",
    error: analysis.error || "Repository scan failed."
  };
  $("analysisState").textContent = statusText[analysis.status] || analysis.status || "Analysis available";
  $("queueAnalysisBtn").disabled = analysis.status !== "prepared";
  $("analysisSummary").innerHTML =
    '<div class="analysis-metrics">' +
      '<div><strong>' + escapeHtml(summary.fileCount || 0) + '</strong><span>Files inspected</span></div>' +
      '<div><strong>' + escapeHtml(summary.contextFilesCount || 0) + '</strong><span>Files in AI context</span></div>' +
      '<div><strong>' + escapeHtml((analysis.indicators || []).length) + '</strong><span>Static review leads</span></div>' +
      '<div><strong>' + escapeHtml(summary.sensitiveFilesCount || 0) + '</strong><span>Credential files excluded</span></div>' +
    '</div>' +
    '<div class="analysis-meta"><b>' + escapeHtml(analysis.repository || analysis.repoUrl || "Repository") + '</b>' +
      ' · branch ' + escapeHtml(analysis.branch || "default") + ' · ' + escapeHtml(stack) + '</div>' +
    '<div class="analysis-meta"><b>Static signals v' + escapeHtml(summary.detectionVersion || "1") + ':</b> ' + escapeHtml(detectorSummary) +
      ' · ' + escapeHtml(summary.heuristicFindingsCount || 0) + ' prioritized signal(s)</div>' +
    (summary.truncated ? '<p class="analysis-warning">File scan reached its configured limit. Some files may not have been inspected.</p>' : '') +
    (summary.skippedLarge ? '<p class="analysis-warning">' + escapeHtml(summary.skippedLarge) + ' large files were skipped.</p>' : '') +
    (summary.skippedBudget ? '<p class="analysis-warning">' + escapeHtml(summary.skippedBudget) + ' files skipped to stay within the scan memory budget.</p>' : '') +
    ((analysis.indicators || []).length ? '<details class="indicator-list"><summary>Static indicators requiring verification (' + analysis.indicators.length + ')</summary>' +
      analysis.indicators.slice(0, 40).map(item =>
        '<div class="indicator-item"><span class="task-status ' + escapeHtml(item.severity) + '">' + escapeHtml(item.severity) + '</span>' +
        '<span><b>' + escapeHtml(item.title) + '</b><small>' + escapeHtml(item.category) + ' · confidence: ' + escapeHtml(item.confidence) + ' · ' + escapeHtml(item.file) + ':' + escapeHtml(item.line) + ' · ' + escapeHtml(item.note) + '</small></span></div>'
      ).join("") + '</details>' : '<p class="analysis-meta">No static indicators detected. This does not prove that the repository is defect-free.</p>');

  const findings = Array.isArray(analysis.findings) ? analysis.findings : [];
  findingsPanel.hidden = !["review", "fixes_queued", "unparsed"].includes(analysis.status);
  if (analysis.status === "unparsed") {
    $("findingSummary").textContent = "Could not read the structured findings from ChatGPT. Open the completed analysis response above and run the audit prompt again, asking it to return the required AUTO_DEVELOPER_FINDINGS JSON block.";
    $("findingsList").innerHTML = "";
    $("buildFixQueueBtn").disabled = true;
    return;
  }
  $("findingSummary").textContent = analysis.reportSummary || (findings.length + " actionable findings returned. Verify each finding before implementing it.");
  renderFindings(findings);
}

function renderFindings(findings) {
  const previouslySelected = new Set(
    Array.from($("findingsList").querySelectorAll(".finding-checkbox:checked")).map(input => input.value)
  );
  const hasPreviousSelection = $("findingsList").querySelectorAll(".finding-checkbox").length > 0;
  if (!findings.length) {
    $("findingsList").innerHTML = '<div class="empty-state">No actionable findings were returned for this audit. Review the AI response and category coverage.</div>';
    $("buildFixQueueBtn").disabled = true;
    return;
  }
  $("findingsList").innerHTML = findings.map((finding, index) => {
    const checked = hasPreviousSelection ? previouslySelected.has(finding.id) : true;
    return '<label class="finding-card">' +
      '<input class="finding-checkbox" type="checkbox" value="' + escapeHtml(finding.id) + '"' + (checked ? " checked" : "") + '>' +
      '<span class="finding-body">' +
        '<span class="finding-heading"><b>' + escapeHtml(finding.title) + '</b>' +
          '<span class="task-status ' + escapeHtml(finding.severity) + '">' + escapeHtml(finding.severity) + '</span>' +
        '</span>' +
        '<span class="finding-tags"><i>' + escapeHtml(finding.category) + '</i><i>' + escapeHtml(finding.status) + '</i><i>confidence: ' + escapeHtml(finding.confidence) + '</i></span>' +
        (finding.file ? '<span class="finding-location">' + escapeHtml(finding.file) + (finding.line ? ':' + escapeHtml(finding.line) : '') + '</span>' : '') +
        '<span class="finding-description">' + escapeHtml(finding.impact || finding.recommendation || finding.evidence || "No description supplied.") + '</span>' +
        (finding.evidence ? '<span class="finding-evidence">' + escapeHtml(finding.evidence) + '</span>' : '') +
      '</span></label>';
  }).join("");
  updateSelectedFindingCount();
}

function updateSelectedFindingCount() {
  const count = $("findingsList").querySelectorAll(".finding-checkbox:checked").length;
  $("buildFixQueueBtn").disabled = count === 0;
  $("buildFixQueueBtn").textContent = count ? "Build correction queue (" + count + ")" : "Build correction queue";
}

function normalizeChatTabUrl(value) {
  try {
    const url = new URL(String(value || ""));
    if (url.protocol !== "https:" ||
        !["chatgpt.com", "chat.openai.com"].includes(url.hostname.toLowerCase()) ||
        url.username || url.password || (url.port && url.port !== "443")) return "";
    url.search = "";
    url.hash = "";
    return url.origin + (url.pathname.replace(/\/$/, "") || "/");
  } catch {
    return "";
  }
}

function isChatGptTab(tab) {
  return Boolean(normalizeChatTabUrl(tab && tab.url));
}

function rememberedTabIndex(tabs) {
  const remembered = lastState && lastState.lastBrowserTab;
  if (!remembered || !remembered.url) return -1;
  const exact = tabs.findIndex(tab => tab.url === remembered.url);
  if (exact >= 0) return exact;
  try {
    const oldUrl = new URL(remembered.url);
    const oldPath = oldUrl.pathname.replace(/\/$/, "");
    return tabs.findIndex(tab => {
      try {
        const url = new URL(tab.url || "");
        return url.hostname === oldUrl.hostname && url.pathname.replace(/\/$/, "") === oldPath;
      } catch {
        return false;
      }
    });
  } catch {
    return -1;
  }
}

const browserFlowOrder = ["discover", "review", "connect", "verify"];
const browserFlowLabels = {
  pending: "Waiting", running: "In progress", success: "Done", error: "Failed", skipped: "Skipped"
};
function updateBrowserFlow(step, status, message, title) {
  if (step && browserFlow[step]) browserFlow[step] = { status, message: message || "" };
  const completed = browserFlowOrder.filter(key => browserFlow[key].status === "success").length;
  const active = browserFlowOrder.find(key => browserFlow[key].status === "running");
  const failed = browserFlowOrder.find(key => browserFlow[key].status === "error");
  const percent = Math.round(completed / browserFlowOrder.length * 100);
  const titleNode = $("browserProgressTitle");
  if (!titleNode) return;
  titleNode.textContent = title || (failed ? "Browser connection needs attention" :
    active ? "Working: " + ({ discover: "finding browser tabs", review: "reviewing ChatGPT tabs", connect: "connecting selected tab", verify: "verifying ChatGPT" }[active]) :
    completed === browserFlowOrder.length ? "ChatGPT tab connected and verified" :
    completed ? "Browser setup in progress" : "Browser connection not started");
  $("browserProgressMessage").textContent = failed
    ? browserFlow[failed].message
    : active ? browserFlow[active].message
    : browserFlow.verify.status === "success" ? browserFlow.verify.message
    : browserFlow.review.message;
  $("browserProgressPercent").textContent = percent + "%";
  $("browserProgressFill").style.width = percent + "%";
  $("browserProgressBar").setAttribute("aria-valuenow", String(percent));
  $("browserProgressSteps").querySelectorAll("[data-step]").forEach(node => {
    const key = node.dataset.step;
    const state = browserFlow[key];
    node.className = state.status;
    node.querySelector(".browser-step-icon").textContent =
      state.status === "success" ? "✓" : state.status === "error" ? "!" : browserFlowOrder.indexOf(key) + 1;
    node.querySelector("small").textContent = state.message;
    node.querySelector(".browser-step-state").textContent = browserFlowLabels[state.status];
  });
}
function renderDetectedBrowserTabs(tabs) {
  const host = $("browserDetectedTabCards");
  if (!host) return;
  if (!tabs.length) {
    host.innerHTML = '<p class="browser-tabs-empty">No ChatGPT conversations found in the detected browser tabs.</p>';
    return;
  }
  host.innerHTML = tabs.map((tab, index) => {
    const key = tab.contextIndex + ":" + tab.pageIndex;
    const selected = $("browserTabSelect").value === key;
    return '<article class="browser-detected-tab' + (selected ? ' selected' : '') + '">' +
      '<span class="browser-tab-number">' + (index + 1) + '</span><div class="browser-tab-copy"><strong>' +
      escapeHtml(tab.title || "ChatGPT conversation") + '</strong><small>' + escapeHtml(tab.url || "") +
      '</small></div><span class="browser-tab-status">' + (selected ? "Selected" : "Detected") + '</span></article>';
  }).join("");
}
function renderParallelTabCard() {
  const host = $("parallelTabCard");
  if (!host) return;
  const tabs = detectedChatTabs || [];
  const previous = $("parallelCardPrev");
  const next = $("parallelCardNext");
  if (!tabs.length) {
    host.innerHTML = '<div class="parallel-card-empty">No ChatGPT conversations detected yet.</div>';
    $("parallelCardPosition").textContent = "No conversations detected";
    previous.disabled = true; next.disabled = true;
    return;
  }
  parallelCardIndex = Math.max(0, Math.min(parallelCardIndex, tabs.length - 1));
  const tab = tabs[parallelCardIndex];
  const key = tab.contextIndex + ":" + tab.pageIndex;
  const option = Array.from($("parallelTabsSelect").options).find(item => item.value === key);
  const selected = Boolean(option && option.selected);
  const queue = lastState && Array.isArray(lastState.queue) ? lastState.queue : [];
  const prompts = queue.filter(item => item.status === "pending" && (!item.kind || item.kind === "parallel") && String(item.text || "").trim());
  const selectedOptions = Array.from($("parallelTabsSelect").selectedOptions).filter(item => item.value);
  const selectedIndex = selectedOptions.findIndex(item => item.value === key);
  const prompt = selectedIndex >= 0 ? prompts[selectedIndex] : prompts[selectedOptions.length];
  const preview = prompt ? String(prompt.text || "").trim() : "No pending prompt available for this conversation.";
  const excerpt = preview.length > 420 ? preview.slice(0, 417) + "…" : preview;
  host.innerHTML = '<div class="parallel-tab-card-head"><div class="parallel-tab-card-title"><strong>' +
    escapeHtml(tab.title || "ChatGPT conversation") + '</strong>' +
    (tab.isNewConversation ? '<span class="parallel-new-chat-label">New headless chat</span>' : '') +
    '<small>' + escapeHtml(tab.url || "") + '</small></div><span class="task-status ' + (selected ? "completed" : "pending") + '">' +
    (selected ? "Selected" : "Not selected") + '</span></div><div class="parallel-tab-card-prompt">' +
    escapeHtml(excerpt) + '</div><div class="parallel-tab-card-actions"><small>' +
    (selected ? "This conversation receives one prompt in this run." : "Select this conversation to assign it one prompt.") +
    '</small><button class="' + (selected ? "secondary" : "primary") + '" id="toggleParallelTabCard">' +
    (selected ? "Remove from run" : "Add this conversation") + '</button></div>';
  $("parallelCardPosition").textContent = "Conversation " + (parallelCardIndex + 1) + " of " + tabs.length;
  previous.disabled = parallelCardIndex === 0;
  next.disabled = parallelCardIndex === tabs.length - 1;
  host.querySelector("#toggleParallelTabCard").addEventListener("click", () => {
    if (!option) return;
    if (selected) option.selected = false;
    else {
      const current = selectedOptions.length;
      if (current >= 8) { setNotice("Maximum 8 conversations per run.", "warning"); return; }
      if (current >= prompts.length) { setNotice("Add another pending prompt before selecting another conversation.", "warning"); return; }
      option.selected = true;
    }
    parallelSelectionInitialized = true;
    renderParallelTabCard();
    updateParallelSelectionFeedback();
  });
}

function populateChatGptTabs(tabs, options = {}) {
  const select = $("browserTabSelect");
  const parallelSelect = $("parallelTabsSelect");
  const previousSelectedKeys = Array.from(parallelSelect.selectedOptions || [])
    .map(option => option.value).filter(Boolean);
  const previousSelectedUrls = previousSelectedKeys.map(key => {
    const previousTab = detectedChatTabs.find(tab => tab.contextIndex + ":" + tab.pageIndex === key);
    return normalizeChatTabUrl(previousTab && previousTab.url);
  }).filter(Boolean);
  const preservePreviousSelection = parallelSelectionInitialized;
  const chatTabs = (Array.isArray(tabs) ? tabs : []).filter(isChatGptTab);
  detectedChatTabs = chatTabs;
  renderDetectedBrowserTabs(chatTabs);
  select.innerHTML = "";
  parallelSelect.innerHTML = "";
  if (!chatTabs.length) {
    parallelSelectionInitialized = false;
    select.add(new Option("No ChatGPT tabs found", ""));
    parallelSelect.add(new Option("No ChatGPT tabs found", ""));
    select.disabled = true;
    parallelSelect.disabled = true;
    renderParallelTabCard();
    $("connectBrowserTabBtn").disabled = true;
    setNotice("No ChatGPT tab was detected. Open a conversation on chatgpt.com and run detection again.", "warning");
    updateParallelSelectionFeedback();
    updateBrowserFlow("review", "error", "Browser scan completed, but no ChatGPT conversation tabs were found.", "No ChatGPT tabs found");
    return 0;
  }
  const availableCount = window.AutoDeveloperParallelUI.selectParallelTabKeys(chatTabs, [], false).size;
  const selectedKeys = options.selectAll
    ? new Set(chatTabs.map(tab => tab.contextIndex + ":" + tab.pageIndex))
    : window.AutoDeveloperParallelUI.selectParallelTabKeys(
        chatTabs, previousSelectedUrls, preservePreviousSelection, previousSelectedKeys
      );
  chatTabs.forEach(tab => {
    const label = (tab.title || "ChatGPT") + " — " + (tab.url || "");
    const value = tab.contextIndex + ":" + tab.pageIndex;
    select.add(new Option(label, value));
    const parallelOption = new Option(label, value);
    parallelOption.selected = selectedKeys.has(value);
    parallelSelect.add(parallelOption);
  });
  parallelSelect.disabled = availableCount < 2;
  parallelSelectionInitialized = preservePreviousSelection || availableCount >= 2 || Boolean(options.selectAll);
  const rememberedIndex = rememberedTabIndex(chatTabs);
  if (rememberedIndex >= 0) {
    select.selectedIndex = rememberedIndex;
    setNotice("Last selected ChatGPT tab restored automatically.", "success");
  } else {
    select.selectedIndex = 0;
    setNotice(chatTabs.length + " ChatGPT tab(s) detected. Choose the conversations for parallel execution below.", "success");
  }
  select.disabled = false;
  $("connectBrowserTabBtn").disabled = false;
  renderDetectedBrowserTabs(chatTabs);
  parallelCardIndex = 0;
  renderParallelTabCard();
  updateBrowserFlow("review", "success", chatTabs.length + " ChatGPT tab(s) found. Select the conversation to connect.");
  updateParallelSelectionFeedback();
  return chatTabs.length;
}

function updateParallelSelectionFeedback() {
  const select = $("parallelTabsSelect");
  const feedback = $("parallelSelectionFeedback");
  const startButton = $("startParallelBtn");
  if (!select || !feedback || !startButton) return;

  const selected = Array.from(select.selectedOptions).filter(option => option.value);
  const tabByKey = new Map(detectedChatTabs.map(tab => [tab.contextIndex + ":" + tab.pageIndex, tab]));
  const selectedTabs = selected.map(option => tabByKey.get(option.value));
  const hasDuplicateConversations = !window.AutoDeveloperParallelUI.hasUniqueParallelTabs(selectedTabs);
  const queue = lastState && Array.isArray(lastState.queue) ? lastState.queue : [];
  const queueSummary = window.AutoDeveloperParallelUI.summarizeParallelQueue(queue);
  const runIntegrity = window.AutoDeveloperParallelUI.getParallelRunIntegrity(lastState && lastState.parallelRun, queue);
  const pending = queueSummary.eligiblePending;
  const failed = queueSummary.failedItems;
  const connected = lastState && ["ready", "selecting"].includes(lastState.browserStatus) &&
    ["extension", "attached", "managed"].includes(lastState.browserMode);
  const active = lastState && ["running", "paused", "stopping"].includes(lastState.status);
  const parallelRun = lastState && lastState.parallelRun;
  const interrupted = Boolean(parallelRun &&
    ["interrupted", "stopped", "error"].includes(parallelRun.status) &&
    window.AutoDeveloperParallelUI.hasIncompleteParallelRun(parallelRun, queue));
  const uniqueAvailable = window.AutoDeveloperParallelUI.selectParallelTabKeys(detectedChatTabs, [], false).size;
  let message = selected.length + " conversation(s) selected · " + pending + " valid general prompt(s) pending.";
  let ready = true;

  if (selected.length < 2) { message += " Select at least 2 distinct conversations."; ready = false; }
  if (selected.length > 8) { message += " Maximum: 8 conversations."; ready = false; }
  if (selected.length > pending) { message += " Add more prompts or remove conversations: one prompt is required per selected tab."; ready = false; }
  if (hasDuplicateConversations) { message += " Remove duplicate tabs pointing to the same ChatGPT conversation."; ready = false; }
  if (!connected) { message += " Connect the browser first."; ready = false; }
  if (pending < 2) { message += " Load at least 2 valid pending general prompts."; ready = false; }
  if (selected.length >= 2 && selected.length <= pending) message += " Each selected tab will receive exactly one prompt; extra prompts remain pending.";
  if (queueSummary.specializedPending) {
    message += " " + queueSummary.specializedPending + " specialized task(s) cannot run in Multi-Chat; use their dedicated pipeline.";
    ready = false;
  }
  if (queueSummary.blockedStatuses) {
    message += " Resolve " + queueSummary.blockedStatuses + " non-pending task(s) before starting.";
    ready = false;
  }
  if (failed) {
    message += " Retry or review " + failed + " failed task(s) first.";
    ready = false;
  }
  if (queueSummary.oversizedPending) {
    message += " Shorten " + queueSummary.oversizedPending + " prompt(s) exceeding 30,000 characters.";
    ready = false;
  }
  if (queueSummary.missingIds || queueSummary.duplicateIds || queueSummary.invalidItems) {
    message += " Reload the queue: " + queueSummary.missingIds + " missing IDs, " + queueSummary.duplicateIds +
      " duplicate IDs and " + queueSummary.invalidItems + " invalid item(s).";
    ready = false;
  }
  if (parallelRun && ["interrupted", "stopped", "error"].includes(parallelRun.status) && !runIntegrity.valid) {
    message += " The saved parallel run has missing or duplicate assignments. Load a new queue to reset this inconsistent run.";
    ready = false;
  }
  if (queueSummary.emptyPending) message += " " + queueSummary.emptyPending + " empty prompt(s) will be ignored.";
  if (active) { message += " Another execution is active."; ready = false; }
  if (parallelActionBusy) { message += " A Multi-Chat action is already being processed."; ready = false; }
  if (interrupted) { message += " Resume the unfinished parallel run before starting a new one."; ready = false; }
  if (ready) message += " Ready to start.";

  feedback.textContent = message;
  feedback.className = "parallel-feedback " + (ready ? "success" : "info");
  startButton.disabled = !ready;

  const selectedCount = $("parallelSelectedCount");
  if (selectedCount) selectedCount.textContent = selected.length + " / 8 selected";
  const chooseTwoButton = $("selectParallelTabsBtn");
  if (chooseTwoButton) chooseTwoButton.disabled = uniqueAvailable < 2;
  const clearButton = $("clearParallelTabsBtn");
  if (clearButton) clearButton.disabled = selected.length === 0;

  const distribution = $("parallelDistributionPreview");
  if (distribution) {
    const counts = window.AutoDeveloperParallelUI.getAssignmentCounts(pending, selected.length);
    distribution.textContent = selected.length >= 2 && pending >= selected.length
      ? "One-to-one assignment: " + selectedTabs.map((tab, index) =>
          (tab && tab.title || "Chat " + (index + 1)) + " ← Prompt " + (index + 1)
        ).join(" · ") + (pending > selected.length ? " · " + (pending - selected.length) + " prompt(s) left pending" : "")
      : "";
  }
}

function renderParallelRun(run) {
  const summary = $("parallelRunSummary");
  const resumeButton = $("resumeParallelBtn");
  const pauseButton = $("pauseParallelBtn");
  const resumePausedButton = $("resumePausedParallelBtn");
  const stopButton = $("stopParallelBtn");
  const statusText = {
    starting: "Starting", running: "Running", paused: "Paused",
    stopping: "Stopping", interrupted: "Interrupted · resumable",
    completed: "Completed", error: "Failed · reset commands to resume",
    stopped: "Stopped · resumable"
  };
  if (!run) {
    summary.innerHTML = '<div class="empty-state">No parallel execution yet. Load a prompt queue and select multiple ChatGPT conversations.</div>';
    for (const button of [resumeButton, pauseButton, resumePausedButton, stopButton]) {
      button.hidden = true;
      button.disabled = true;
    }
    return;
  }

  const workers = Array.isArray(run.workers) ? run.workers : [];
  const queue = lastState && Array.isArray(lastState.queue) ? lastState.queue : [];
  const assignedPromptIds = new Set(workers.flatMap(worker =>
    Array.isArray(worker.itemIds) ? worker.itemIds.map(String) : []
  ));
  const failedAssignedPrompts = queue.filter(item =>
    assignedPromptIds.has(String(item.id)) && ["error", "needs_review"].includes(item.status)
  );
  const hasFailedAssignedPrompts = failedAssignedPrompts.length > 0;
  const integrity = window.AutoDeveloperParallelUI.getParallelRunIntegrity(run, queue);
  const promptCount = Math.max(0, Number(run.promptCount) || 0);
  const completed = Math.min(promptCount, Math.max(0, Number(run.completed) || 0));
  const overallPercent = promptCount ? Math.round(completed / promptCount * 100) : 0;
  summary.innerHTML =
    '<div class="parallel-overview"><strong>' + escapeHtml(completed) + ' / ' + escapeHtml(promptCount) +
    '</strong><span>prompts completed · ' + escapeHtml(run.concurrency || workers.length) + ' conversations</span><b>' +
    overallPercent + '%</b></div>' +
    '<div class="parallel-overall-progress" role="progressbar" aria-label="Overall parallel prompt progress" aria-valuemin="0" aria-valuemax="' +
    promptCount + '" aria-valuenow="' + completed + '"><span style="width:' + overallPercent + '%"></span></div>' +
    '<div class="parallel-workers">' + workers.map(worker => {
      const total = Array.isArray(worker.itemIds) ? worker.itemIds.length : 0;
      const workerCompleted = Math.min(total, Math.max(0, Number(worker.completed) || 0));
      const workerPercent = total ? Math.round(workerCompleted / total * 100) : 0;
      const status = worker.status || "pending";
      const statusClass = status === "completed" ? "completed"
        : ["error", "interrupted", "stopped"].includes(status) ? "error"
        : status === "running" ? "running"
        : status === "paused" ? "paused" : "pending";
      const workerTitle = String(worker.tab && worker.tab.title || worker.id || "ChatGPT");
      const rawDetail = String(worker.currentPrompt || worker.lastError || (worker.tab && worker.tab.url) || "");
      const normalizedDetail = rawDetail.replace(/\s+/g, " ").trim();
      const detail = normalizedDetail.length > 180 ? normalizedDetail.slice(0, 177) + "…" : normalizedDetail;
      return '<article class="parallel-worker"><div class="parallel-worker-head"><b>' +
        escapeHtml(workerTitle) + '</b><span class="task-status ' + statusClass + '">' +
        escapeHtml(statusText[status] || status) + '</span></div>' +
        '<div class="parallel-worker-progress" role="progressbar" aria-label="Progress for ' + escapeHtml(workerTitle) +
        '" aria-valuemin="0" aria-valuemax="' + total + '" aria-valuenow="' + workerCompleted +
        '"><span style="width:' + workerPercent + '%"></span></div>' +
        '<div class="parallel-worker-meta"><strong>' + workerCompleted + ' / ' + total + ' prompts · ' +
        workerPercent + '%</strong><span>' + escapeHtml(detail) + '</span></div></article>';
    }).join("") + '</div>' +
    (!integrity.valid ? '<p class="parallel-recovery">Saved run is inconsistent · missing tasks: ' +
      escapeHtml(integrity.missingQueueIds.join(", ") || "none") + ' · duplicate assignments: ' +
      escapeHtml(integrity.duplicateAssignedIds.join(", ") || "none") +
      '. Load a new queue to reset this run.</p>' : '') +
    (run.recoveryMessage ? '<p class="parallel-recovery">' + escapeHtml(run.recoveryMessage) + '</p>' : '') +
    (run.failed ? '<p class="parallel-recovery">Failed commands: ' + escapeHtml(run.failed) + '</p>' : '') +
    (hasFailedAssignedPrompts ? '<p class="parallel-recovery">Reset failed commands with Retry before resuming this run.</p>' : '');

  const browserConnected = lastState && ["ready", "selecting"].includes(lastState.browserStatus) &&
    ["extension", "attached", "managed"].includes(lastState.browserMode);
  const hasIncompleteWork = window.AutoDeveloperParallelUI.hasIncompleteParallelRun(run, queue);
  const resumableStatus = ["interrupted", "stopped", "error"].includes(run.status) && hasIncompleteWork;
  resumeButton.hidden = !resumableStatus;
  resumeButton.disabled = !resumableStatus || !integrity.valid || !browserConnected || hasFailedAssignedPrompts ||
    parallelActionBusy || ["running", "paused", "stopping"].includes(lastState && lastState.status);
  resumeButton.title = !integrity.valid
    ? "Load a new queue to clear missing or duplicated task assignments."
    : hasFailedAssignedPrompts ? "Reset failed commands with Retry before resuming."
    : !browserConnected ? "Reconnect the same ChatGPT conversations before resuming."
    : "";
  pauseButton.hidden = run.status !== "running";
  pauseButton.disabled = parallelActionBusy || run.status !== "running";
  resumePausedButton.hidden = run.status !== "paused";
  resumePausedButton.disabled = parallelActionBusy || run.status !== "paused";
  stopButton.hidden = !["running", "paused"].includes(run.status);
  stopButton.disabled = parallelActionBusy || !["running", "paused"].includes(run.status);

  const actionFeedback = $("parallelActionFeedback");
  const actionStates = {
    starting: ["info", "Preparing parallel execution and checking the selected conversations…"],
    running: ["success", "Parallel execution running · " + completed + " / " + promptCount + " prompts completed."],
    paused: ["info", "Parallel execution paused · use Resume to continue all workers."],
    stopping: ["info", "Stop requested · each conversation is being safely interrupted."],
    completed: ["success", "Parallel execution completed · " + completed + " / " + promptCount + " prompts finished."],
    stopped: ["warning", "Parallel execution stopped · unfinished conversations can be resumed."],
    interrupted: ["warning", "Parallel execution interrupted · reconnect the same conversations to resume."],
    error: ["error", "Parallel execution failed · " + (run.lastError || run.failed + " failed command(s). Reset failed commands before resuming.")]
  };
  const actionState = actionStates[run.status];
  if (actionFeedback && actionState) {
    actionFeedback.className = "parallel-feedback " + actionState[0];
    actionFeedback.textContent = actionState[1];
  }
}

function render(state) {
  lastState = state;
  renderParallelTabCard();
  if (state.lastBrowserTab) {
    if (state.lastBrowserTab.mode === "extension" && state.lastBrowserTab.channel) {
      $("browserExtensionChannel").value = state.lastBrowserTab.channel;
    }
    if (state.lastBrowserTab.mode === "cdp" && state.lastBrowserTab.endpoint) {
      $("cdpEndpoint").value = state.lastBrowserTab.endpoint;
    }
  }
  const queue = state.queue || [];
  const completed = queue.filter(item => item.status === "completed").length;
  const pending = queue.filter(item => item.status === "pending").length;
  const failed = queue.filter(item => ["error", "needs_review"].includes(item.status)).length;
  const active = ["running", "paused", "stopping"].includes(state.status);

  $("status").textContent = String(state.status || "idle").toUpperCase();
  $("statusDot").className = "status-dot " + (state.status || "idle");
  $("queueCount").textContent = queue.length + (queue.length === 1 ? " prompt" : " prompts");
  $("progress").innerHTML = completed + ' <span>/ ' + queue.length + '</span>';
  $("progressBar").style.width = (queue.length ? Math.min(100, completed / queue.length * 100) : 0) + "%";
  $("pendingCount").textContent = pending;
  $("completedCount").textContent = completed;
  $("failedCount").textContent = failed;
  $("current").textContent = state.currentPrompt || "—";
  $("error").textContent = state.lastError || "—";
  $("started").textContent = state.startedAt ? new Date(state.startedAt).toLocaleString() : "—";

  const browserStatus = state.browserStatus || "closed";
  $("browserStatus").textContent = browserStatus === "ready"
    ? (state.browserMode === "managed" && state.browserHeadless ? "Headless ChatGPT ready" :
      ["attached","extension"].includes(state.browserMode) ? "Existing browser connected" : "ChatGPT ready")
    : browserStatus === "selecting" ? "Choose a shared tab…"
    : browserStatus === "opening" ? "Opening browser…"
    : browserStatus === "error" ? "Browser error" : "Browser closed";
  const headlessManagedReady = browserStatus === "ready" && state.browserMode === "managed" && state.browserHeadless;
  $("openBrowserBtn").textContent = headlessManagedReady ? "Switch to visible sign-in browser" : "Open ChatGPT";
  $("openBrowserBtn").disabled = active || ["opening","selecting"].includes(browserStatus) ||
    (browserStatus === "ready" && !headlessManagedReady);
  const createHeadlessButton = $("createHeadlessParallelTabsBtn");
  if (createHeadlessButton) {
    createHeadlessButton.disabled = active || parallelActionBusy ||
      (browserStatus === "ready" && state.browserMode !== "managed");
    createHeadlessButton.textContent = headlessManagedReady ? "Recreate headless chats" : "Create headless chats";
  }
  const managedFeedback = $("parallelManagedFeedback");
  if (managedFeedback) {
    managedFeedback.textContent = headlessManagedReady
      ? "Headless session ready. The new conversations reuse the signed-in Auto Developer profile."
      : state.browserMode && state.browserMode !== "managed"
        ? "An external browser is connected. Disconnect it before using the isolated headless profile."
        : "Sign in once using Open ChatGPT. Headless mode reuses that profile; MFA, CAPTCHA and security checks must be completed in the visible browser.";
  }
  $("closeBrowserBtn").disabled = active || !["ready","selecting"].includes(browserStatus);
  const hasInterruptedFeature = queue.some(item => ["feature", "feature_plan"].includes(item.kind) && item.status === "interrupted");
  $("startBtn").disabled = active || !queue.length || browserStatus !== "ready" || failed > 0 ||
    Boolean(state.featureRecovery) || hasInterruptedFeature;
  $("pauseBtn").disabled = state.status !== "running";
  $("resumeBtn").disabled = state.status !== "paused";
  $("stopBtn").disabled = !["running", "paused"].includes(state.status);
  $("retryBtn").disabled = failed === 0 || active;

  if (state.settings) {
    if (document.activeElement !== $("timeout")) $("timeout").value = Math.round(state.settings.responseTimeoutMs / 60000 * 10) / 10;
    if (document.activeElement !== $("delay")) $("delay").value = state.settings.betweenPromptsMs / 1000;
    if (document.activeElement !== $("stableChecks")) $("stableChecks").value = state.settings.stableChecks;
  }
  renderQueue(queue);
  renderParallelRun(state.parallelRun);
  const parallelBrowserConnected = ["ready", "selecting"].includes(browserStatus) && ["extension", "attached"].includes(state.browserMode);
  updateParallelSelectionFeedback();
  renderAnalysis(state.analysis);
  renderFixPipeline(state.analysis && state.analysis.patchPipeline, queue);
  renderFeatureProject(state.featureProject, queue);
  const operation = state.activeOperation;
  const operationBanner = $("operationBanner");
  if (operation && operation.status === "running") {
    const ageSeconds = operation.lastProgressAt
      ? Math.max(0, Math.floor((Date.now() - new Date(operation.lastProgressAt).getTime()) / 1000))
      : 0;
    operationBanner.hidden = false;
    operationBanner.className = "operation-banner " + (ageSeconds > 45 ? "stale" : "active");
    operationBanner.textContent = (operation.label || "Opération en cours") + " · " +
      (operation.message || operation.stage || "Traitement en cours") +
      (ageSeconds > 45 ? " · Aucune progression récente (" + ageSeconds + " s). Le délai de sécurité reste actif." : "");
  } else {
    operationBanner.hidden = true;
    operationBanner.textContent = "";
  }

  if (browserStatus === "ready" && state.status === "idle") {
    setNotice("ChatGPT is ready. Select the conversation in the browser, then start the queue.", "success");
  } else if (state.status === "error" && state.lastError) {
    setNotice(state.lastError, "error");
  } else if (state.status === "completed") {
    setNotice("All queued instructions have completed. Review the responses below before starting another queue.", "success");
  } else if (state.status === "stopping") {
    setNotice("Stop requested. The current step is being safely interrupted.", "warning");
  }
}

async function refreshState() {
  if (stateRefreshBusy) return;
  stateRefreshBusy = true;
  try { render(await api("/api/state")); }
  catch (error) { setNotice(error.message || "Connexion au serveur local perdue. Le tableau de bord réessaiera automatiquement.", "error"); }
  finally { stateRefreshBusy = false; }
}

function buildChatgptDebugOperations(events) {
  const operations = new Map();
  const samples = [];
  for (const event of [...(events || [])].reverse()) {
    if (!event || event.type !== "debug_operation") continue;
    const id = event.operationId || (event.group + ":" + event.step + ":" + (event.at || "unknown"));
    if (event.phase === "sampled") {
      samples.push({
        id, group: event.group || "other", step: event.step || "sample",
        label: event.label || event.step || "Diagnostic", status: event.status || "sampled",
        startedAt: event.at, endedAt: event.at, durationMs: event.durationMs || 0,
        details: event.details || {}, error: event.error || null, sampled: true
      });
      continue;
    }
    const current = operations.get(id) || {
      id, group: event.group || "other", step: event.step || "operation",
      label: event.label || event.step || "Operation", status: "running",
      startedAt: event.at, endedAt: null, durationMs: null, details: {}, error: null
    };
    if (event.phase === "started") {
      current.startedAt = event.at || current.startedAt;
      current.status = "running";
      current.initialDetails = event.details || {};
    } else {
      current.endedAt = event.at || current.endedAt;
      current.status = event.status || (event.phase === "failed" ? "failed" : "completed");
      current.durationMs = Number.isFinite(event.durationMs) ? event.durationMs : current.durationMs;
      current.details = event.details || current.initialDetails || {};
      current.error = event.error || null;
    }
    operations.set(id, current);
  }
  return [...operations.values(), ...samples].sort((a, b) =>
    new Date(b.startedAt || 0).getTime() - new Date(a.startedAt || 0).getTime()
  );
}

function renderChatgptOperationGroups(events) {
  const groups = [
    ["browser", "1 · Connexion au navigateur"],
    ["tab", "2 · Découverte et sélection de l’onglet"],
    ["composer", "3 · Recherche du champ de saisie"],
    ["submission", "4 · Préparation et envoi du prompt"],
    ["dom", "5 · Lecture et extraction du DOM"],
    ["response", "6 · Réponse, stabilité et marqueur"],
    ["recovery", "7 · Reprise après interruption"]
  ];
  const operations = buildChatgptDebugOperations(events);
  const failed = operations.filter(item => item.status === "failed").length;
  const running = operations.filter(item => item.status === "running").length;
  const overview = '<div class="chatgpt-operation-overview"><b>' + operations.length + ' opérations</b><span>' +
    failed + ' en échec · ' + running + ' en cours</span></div>';
  const content = groups.map(([key, title]) => {
    const items = operations.filter(item => item.group === key);
    const groupFailed = items.filter(item => item.status === "failed").length;
    const groupRunning = items.filter(item => item.status === "running").length;
    const rows = items.length ? items.slice(0, 40).map(item => {
      const status = item.status || "unknown";
      const time = item.startedAt ? new Date(item.startedAt).toLocaleTimeString() : "—";
      const end = item.endedAt ? new Date(item.endedAt).toLocaleTimeString() : (status === "running" ? "en cours" : "—");
      const duration = Number.isFinite(item.durationMs) ? item.durationMs + " ms" : "—";
      const detail = Object.keys(item.details || {}).length
        ? '<pre>' + escapeHtml(JSON.stringify(item.details, null, 2)) + '</pre>'
        : '<p class="chatgpt-operation-empty">Aucun détail technique retourné.</p>';
      return '<details class="chatgpt-operation-item ' + (status === "failed" ? "failed" : status === "running" ? "running" : "") + '"' +
        (status === "failed" || status === "running" ? " open" : "") + '><summary><span class="chatgpt-operation-name">' +
        escapeHtml(item.label) + '</span><span class="chatgpt-operation-status ' + escapeHtml(status) + '">' +
        escapeHtml(status) + '</span><small>' + escapeHtml(duration) + '</small></summary>' +
        '<div class="chatgpt-operation-meta"><span>Début : ' + escapeHtml(time) + '</span><span>Fin : ' +
        escapeHtml(end) + '</span><span>Durée : ' + escapeHtml(duration) + '</span><span>Étape : ' +
        escapeHtml(item.step) + '</span></div>' + detail +
        (item.error ? '<div class="chatgpt-debug-error"><b>Erreur de cette opération</b><p>' + escapeHtml(item.error) + '</p></div>' : '') +
        '</details>';
    }).join("") : '<div class="chatgpt-operation-empty">Pas encore exécutée dans cette session.</div>';
    return '<details class="chatgpt-operation-group" ' + (groupFailed || groupRunning ? "open" : "") +
      '><summary><b>' + escapeHtml(title) + '</b><span>' + items.length + ' · ' + groupFailed +
      ' échec(s) · ' + groupRunning + ' en cours</span></summary><div class="chatgpt-operation-list">' + rows + '</div></details>';
  }).join("");
  const other = operations.filter(item => !groups.some(([key]) => key === item.group));
  const otherMarkup = other.length ? '<details class="chatgpt-operation-group"><summary><b>Autres opérations</b><span>' +
    other.length + '</span></summary><div class="chatgpt-operation-list">' + other.slice(0, 30).map(item =>
      '<details class="chatgpt-operation-item"><summary><span class="chatgpt-operation-name">' +
      escapeHtml(item.label) + '</span><span class="chatgpt-operation-status ' + escapeHtml(item.status) + '">' +
      escapeHtml(item.status) + '</span></summary><pre>' + escapeHtml(JSON.stringify(item.details || {}, null, 2)) +
      '</pre></details>').join("") + '</div></details>' : "";
  return overview + content + otherMarkup;
}

async function copyDebugText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  textarea.select();
  let copied = false;
  try { copied = document.execCommand("copy"); }
  finally { textarea.remove(); }
  if (!copied) throw new Error("Clipboard access was denied by the browser. Allow clipboard access for the local Auto Developer page and retry.");
}

let chatgptDiagnosticsRequestId = 0;
let chatgptDiagnosticsRequestPromise = null;

function renderChatgptDiagnostics(data) {
  const task = data.task || {};
  $("chatgptDebugOperations").innerHTML = renderChatgptOperationGroups(data.operations || []);
  const latest = (data.events || []).find(event => event.type === "response_debug_snapshot") || null;
  const marker = latest && latest.completionMarker || task.completionMarker || "No marker persisted";
  const values = [
    ["Automation", data.appStatus || "unknown"],
    ["Browser", (data.browserStatus || "unknown") + (data.browserMode ? " · " + data.browserMode : "")],
    ["Current task", (task.label || "No active task") + (task.status ? " · " + task.status : "")],
    ["Execution phase", task.phase || "not submitted / not checkpointed"],
    ["Expected marker", marker],
    ["Marker found in DOM", latest ? (latest.markerFound ? "YES" : "NO") : "No polling snapshot yet"],
    ["Marker occurrences in frames", latest && latest.markerScan ? (latest.markerScan.occurrenceCount === null ? "Matched by existing selector" : String(latest.markerScan.occurrenceCount)) : "Not scanned"],
    ["Frame marker scan", latest && latest.markerScan ? (latest.markerScan.matched ? "MATCH · " + (latest.markerScan.matchSource || "DOM") : latest.markerScan.rejectionReason || "No match") : "—"],
    ["Marker stable checks", latest ? String(latest.markerStableChecks || 0) + "/2" : "—"],
    ["Generation indicator", latest ? (latest.generating ? "VISIBLE" : "not visible") : "—"],
    ["New assistant response", latest ? (latest.newResponse ? "YES" : "NO") : "—"],
    ["Assistant messages", latest ? String(latest.assistantMessageCount) : "—"],
    ["Text length", latest ? String(latest.responseTextLength) + " characters" : "—"],
    ["DOM source selected", latest && latest.selectedDomSource || "No assistant node selected"],
    ["Assistant selector counts", latest && latest.selectorCounts ? Object.entries(latest.selectorCounts).map(([selector, count]) => selector + ": " + count).join(" · ") : "—"],
    ["Main content length", latest ? String(latest.mainTextLength || 0) + " characters" : "—"],
    ["Whole page text", latest ? String(latest.bodyTextLength || 0) + " characters" : "—"],
    ["Composer text", latest ? String(latest.composerTextLength || 0) + " characters" : "—"],
    ["Browser frames", latest && latest.frameCount !== null ? String(latest.frameCount) : "—"],
    ["Snapshot duration", latest ? String(latest.snapshotDurationMs || 0) + " ms" : "—"],
    ["Page title", latest && latest.pageTitle || "—"],
    ["DOM candidates", latest ? (latest.candidateCount + " · " + (latest.candidateLengths || []).map(item => item.source + ": " + item.length).join(", ")) : "—"],
    ["ChatGPT tab", latest && latest.pageUrl || "No connected tab"],
    ["Response elapsed", latest ? Math.round((latest.elapsedMs || 0) / 1000) + " s" : "—"],
    ["Saved response length", String(task.responseLength || 0) + " characters"]
  ];
  $("chatgptDebugSummary").innerHTML =
    '<div class="chatgpt-debug-grid">' + values.map(([label, value]) =>
      '<div class="chatgpt-debug-value"><small>' + escapeHtml(label) + '</small><strong>' + escapeHtml(value) + '</strong></div>'
    ).join("") + '</div>' +
    (data.lastError || task.error ? '<div class="chatgpt-debug-error"><b>Last error</b><p>' + escapeHtml(data.lastError || task.error) + '</p></div>' : '') +
    (latest && latest.markerFound ? '<div class="chatgpt-debug-ok">Marker detected in ' + escapeHtml(latest.markerCandidateSource || "DOM") + ' · trailing text: ' + escapeHtml(latest.markerTrailingTextLength) + ' · stable: ' + escapeHtml(latest.markerStableChecks) + '/2</div>' : '');
  const probe = latest || (data.events || []).find(event => event.type === "response_debug_baseline") || null;
  const probeRows = probe ? Object.entries(probe.selectorCounts || {}) : [];
  const probeErrors = probe && probe.probeErrors || [];
  $("chatgptDebugProbe").innerHTML = (probeRows.length
    ? '<div class="chatgpt-probe-table">' + probeRows.map(([selector, count]) =>
        '<div><code>' + escapeHtml(selector) + '</code><b>' + escapeHtml(count) + '</b></div>'
      ).join("") + '</div>'
    : '<div class="empty-state">No selector counts captured.</div>') +
    (probeErrors.length
      ? '<div class="chatgpt-debug-error"><b>Probe errors (' + probeErrors.length + ')</b>' +
        probeErrors.map(item => '<p>' + escapeHtml(item.probe) + ' — ' + escapeHtml(item.error) + '</p>').join("") + '</div>'
      : '<div class="chatgpt-debug-ok">No DOM probe errors recorded.</div>');
  const events = data.events || [];
  $("chatgptDebugEvents").innerHTML = events.length ? events.slice(0, 35).map(event => {
    const level = /timeout|error|disconnected/i.test(event.type || "") ? "error" :
      /detected|submitted|observed/i.test(event.type || "") ? "success" : "info";
    const details = [
      event.completionSignal ? "signal=" + event.completionSignal : "",
      event.markerFound !== undefined ? "markerFound=" + event.markerFound : "",
      event.markerCandidateSource ? "source=" + event.markerCandidateSource : "",
      event.markerStableChecks !== undefined ? "stable=" + event.markerStableChecks : "",
      event.generating !== undefined ? "generating=" + event.generating : "",
      event.newResponse !== undefined ? "newResponse=" + event.newResponse : "",
      event.responseTextLength !== undefined ? "text=" + event.responseTextLength + " chars" : "",
      event.bodyTextLength !== undefined ? "body=" + event.bodyTextLength + " chars" : "",
      event.mainTextLength !== undefined ? "main=" + event.mainTextLength + " chars" : "",
      event.snapshotDurationMs !== undefined ? "probe=" + event.snapshotDurationMs + " ms" : "",
      event.selectedDomSource || "",
      event.probeErrors && event.probeErrors.length ? "probeErrors=" + event.probeErrors.length : "",
      event.markerScan && event.markerScan.occurrenceCount !== null ? "markerOccurrences=" + event.markerScan.occurrenceCount : "",
      event.pageUrl || ""
    ].filter(Boolean).join(" · ");
    return '<article class="chatgpt-debug-event ' + level + '"><div><b>' + escapeHtml(event.type || "event") + '</b><time>' +
      escapeHtml(event.at ? new Date(event.at).toLocaleTimeString() : "") + '</time></div><p>' + escapeHtml(details || event.message || event.completionMarker || "") + '</p></article>';
  }).join("") : '<div class="empty-state">No response diagnostics yet. Start an instruction and keep this panel open.</div>';
  $("chatgptDebugUpdated").textContent = "Updated " + new Date(data.capturedAt || Date.now()).toLocaleTimeString();
}

async function refreshChatgptDiagnostics(options = {}) {
  const force = options.force === true;
  if (chatgptDiagnosticsRequestPromise && !force) return chatgptDiagnosticsRequestPromise;

  const requestId = ++chatgptDiagnosticsRequestId;
  const request = (async () => {
    try {
      const data = await api("/api/diagnostics/chatgpt");
      // A response started before Clear debug must never repaint stale diagnostics.
      if (requestId === chatgptDiagnosticsRequestId) renderChatgptDiagnostics(data);
    } catch (error) {
      if (requestId === chatgptDiagnosticsRequestId) {
        $("chatgptDebugSummary").innerHTML = '<div class="chatgpt-debug-error">' + escapeHtml(error.message) + '</div>';
      }
    } finally {
      if (requestId === chatgptDiagnosticsRequestId) chatgptDiagnosticsRequestPromise = null;
    }
  })();
  chatgptDiagnosticsRequestPromise = request;
  return request;
}

function clearChatgptDiagnosticsView() {
  // Invalidate any poll already in flight before clearing the visible panels.
  chatgptDiagnosticsRequestId += 1;
  chatgptDiagnosticsRequestPromise = null;
  $("chatgptDebugOperations").innerHTML = '<div class="empty-state">No detailed operation yet. Run an instruction to populate each stage.</div>';
  $("chatgptDebugSummary").innerHTML = '<div class="empty-state">Diagnostics cleared.</div>';
  $("chatgptDebugProbe").innerHTML = '<div class="empty-state">No DOM probe captured yet.</div>';
  $("chatgptDebugEvents").innerHTML = '<div class="empty-state">No diagnostic events yet.</div>';
  $("chatgptDebugUpdated").textContent = "Cleared just now";
}

async function refreshHistory() {
  if (historyBusy) return;
  historyBusy = true;
  try {
    const rows = await api("/api/history");
    $("history").innerHTML = rows.length ? rows.map(row => {
      const isError = /error|blocked|failed|interrupted|stopped/i.test(String(row.type || ""));
      const summary = row.prompt || row.response || row.message ||
        (row.completed || row.count ? String(row.completed || row.count) : "");
      const metadata = [
        row.stage ? "Étape : " + row.stage : "",
        row.code ? "Diagnostic : " + row.code : "",
        Number.isInteger(row.iteration) ? "Tentative " + row.iteration : ""
      ].filter(Boolean).join(" · ");
      return '<article class="history-item"><div class="history-top"><time>' +
        escapeHtml(new Date(row.at).toLocaleString()) + '</time><span class="task-status ' +
        (isError ? "error" : "completed") + '">' + escapeHtml(row.type || "event") +
        '</span></div>' + (metadata ? '<small class="history-meta">' + escapeHtml(metadata) + '</small>' : '') +
        '<p>' + escapeHtml(String(summary).slice(0, 2400)) + '</p>' +
        (row.action ? '<small class="history-action">Action : ' + escapeHtml(row.action) + '</small>' : '') +
        '</article>';
    }).join("") : '<div class="empty-state">No activity yet.</div>';
  } catch (error) {
    console.error(error);
  } finally {
    historyBusy = false;
  }
}

$("prompts").addEventListener("input", () => {
  const prompts = parsePrompts($("prompts").value);
  $("promptMeta").textContent = prompts.length + " instructions · " + $("prompts").value.length + " characters";
});

$("exampleBtn").addEventListener("click", () => {
  $("prompts").value = examples.join("\n---\n");
  $("prompts").dispatchEvent(new Event("input"));
});

$("saveBtn").addEventListener("click", async () => {
  try {
    const result = await api("/api/queue", { prompts: parsePrompts($("prompts").value) });
    render(result);
    setNotice("Queue loaded and saved locally. Open ChatGPT when ready.", "success");
  } catch (error) {
    setNotice(error.message, "error");
  }
});

$("openBrowserBtn").addEventListener("click", async () => {
  $("openBrowserBtn").disabled = true;
  setNotice("Opening Chromium. Sign in normally if requested; this may take a little while.", "info");
  try {
    render(await api("/api/browser/open", {}));
    setNotice("ChatGPT is ready. Select the conversation you want to continue before starting.", "success");
  } catch (error) {
    setNotice(error.message, "error");
    refreshState();
  }
});

$("connectExtensionBtn").addEventListener("click", async () => {
  $("connectExtensionBtn").disabled = true;
  setNotice("Opening the Playwright Extension connection. In the browser prompt, approve Auto Developer and share the ChatGPT tab.", "info");
  try {
    const result = await api("/api/browser/extension/connect", {
      channel: $("browserExtensionChannel").value,
      profileDirectory: $("browserExtensionProfile").value.trim() || "Default"
    });
    render(result.state);
    const chatCount = populateChatGptTabs(result.tabs);
    if (chatCount) {
      setNotice("The extension shared " + chatCount + " ChatGPT tab(s). The last selected conversation is restored when available.", "success");
    }
  } catch (error) {
    setNotice(error.message, "error");
    refreshState();
  } finally {
    $("connectExtensionBtn").disabled = false;
  }
});

$("findBrowserTabsBtn").addEventListener("click", async () => {
  browserFlow = {
    discover: { status: "running", message: "Connecting to the browser debugging endpoint and reading open pages." },
    review: { status: "pending", message: "Waiting for the browser scan." },
    connect: { status: "pending", message: "Choose a detected ChatGPT conversation." },
    verify: { status: "pending", message: "The selected page will be checked before use." }
  };
  updateBrowserFlow("discover", "running");
  const endpoint = $("cdpEndpoint").value.trim();
  $("findBrowserTabsBtn").disabled = true;
  $("browserTabSelect").disabled = true;
  $("connectBrowserTabBtn").disabled = true;
  $("browserTabSelect").innerHTML = '<option value="">Searching for browser tabs…</option>';
  try {
    const result = await api("/api/browser/tabs", { endpoint });
    updateBrowserFlow("discover", "success", (result.tabs || []).length + " browser tab(s) read from the selected Chrome / Edge instance.");
    const chatCount = populateChatGptTabs(result.tabs);
    if (chatCount) setNotice(chatCount + " ChatGPT tab(s) detected. The last selected conversation is restored when available.", "success");
  } catch (error) {
    updateBrowserFlow("discover", "error", error.message, "Could not scan browser tabs");
    updateBrowserFlow("review", "skipped", "Tab review skipped because the browser scan failed.");
    $("browserTabSelect").innerHTML = '<option value="">Could not find tabs</option>';
    setNotice(error.message, "error");
  } finally {
    $("findBrowserTabsBtn").disabled = false;
  }
});

$("browserTabSelect").addEventListener("change", () => {
  const selection = $("browserTabSelect").value;
  const [contextIndex, pageIndex] = selection ? selection.split(":").map(Number) : [-1, -1];
  const tab = detectedChatTabs.find(item => item.contextIndex === contextIndex && item.pageIndex === pageIndex);
  renderDetectedBrowserTabs(detectedChatTabs);
  if (tab) updateBrowserFlow("connect", "pending", "Selected: " + (tab.title || tab.url) + ". Ready to connect this tab.");
});

$("connectBrowserTabBtn").addEventListener("click", async () => {
  const selection = $("browserTabSelect").value;
  if (!selection) return;
  const [contextIndex, pageIndex] = selection.split(":").map(Number);
  const selectedTab = detectedChatTabs.find(tab => tab.contextIndex === contextIndex && tab.pageIndex === pageIndex);
  browserFlow.connect = { status: "running", message: "Attaching to " + (selectedTab && (selectedTab.title || selectedTab.url) || "the selected tab") + "." };
  browserFlow.verify = { status: "running", message: "Checking the secure ChatGPT page and waiting for the prompt composer." };
  updateBrowserFlow("connect", "running");
  updateBrowserFlow("verify", "running");
  $("connectBrowserTabBtn").disabled = true;
  try {
    const useExtension = lastState && lastState.browserMode === "extension" && lastState.browserStatus === "selecting";
    const result = await api(useExtension ? "/api/browser/extension/select" : "/api/browser/attach", {
      ...(useExtension
        ? { channel: $("browserExtensionChannel").value }
        : { endpoint: $("cdpEndpoint").value.trim() }),
      contextIndex,
      pageIndex
    });
    render(result);
    updateBrowserFlow("connect", "success", "Connected to the selected browser tab.");
    updateBrowserFlow("verify", "success", "Verified " + (result.lastBrowserTab && result.lastBrowserTab.url || selectedTab && selectedTab.url || "the selected ChatGPT page") + ". The ChatGPT prompt composer is ready.");
    renderDetectedBrowserTabs(detectedChatTabs);
    setNotice("Connected to the selected ChatGPT tab. Auto Developer will use this conversation; disconnecting will not close Chrome or Edge.", "success");
  } catch (error) {
    updateBrowserFlow("connect", "error", error.message);
    updateBrowserFlow("verify", "error", "ChatGPT verification did not complete. Check the selected tab and try again.");
    setNotice(error.message, "error");
    refreshState();
  } finally {
    $("connectBrowserTabBtn").disabled = false;
  }
});

$("closeBrowserBtn").addEventListener("click", async () => {
  try {
    render(await api("/api/browser/close", {}));
    setNotice(lastState && ["attached","extension"].includes(lastState.browserMode)
      ? "Disconnected from Chrome/Edge. The external browser and its tabs remain open."
      : "ChatGPT browser closed.", "success");
  } catch (error) {
    setNotice(error.message, "error");
  }
});


$("createHeadlessParallelTabsBtn").addEventListener("click", async () => {
  if (parallelActionBusy) return;
  if (lastState && lastState.browserHeadless &&
      detectedChatTabs.some(tab => tab.isNewConversation) &&
      !confirm("Recreate the managed headless conversations? The current generated pages will be closed, but saved ChatGPT conversations are not deleted.")) return;
  const count = Number($("parallelManagedTabCount").value);
  if (!Number.isInteger(count) || count < 2 || count > 8) {
    setNotice("Choose between 2 and 8 headless chats.", "warning");
    return;
  }
  parallelActionBusy = true;
  updateParallelSelectionFeedback();
  const feedback = $("parallelManagedFeedback");
  feedback.textContent = "Opening the isolated headless profile and preparing " + count + " new ChatGPT conversations…";
  try {
    const result = await api("/api/browser/managed/tabs", { count });
    render(result.state);
    populateChatGptTabs(result.tabs, { selectAll: true });
    feedback.textContent = result.tabs.length + " headless conversations are ready and selected. Each will receive one distinct prompt.";
    setNotice(result.tabs.length + " headless ChatGPT conversations ready. Review the prompt assignment before starting.", "success");
  } catch (error) {
    feedback.textContent = error.message;
    setNotice(error.message, "error");
    refreshState();
  } finally {
    parallelActionBusy = false;
    updateParallelSelectionFeedback();
  }
});

$("parallelTabsSelect").addEventListener("change", () => {
  parallelSelectionInitialized = true;
  renderParallelTabCard();
  updateParallelSelectionFeedback();
});
$("parallelCardPrev").addEventListener("click", () => { parallelCardIndex = Math.max(0, parallelCardIndex - 1); renderParallelTabCard(); });
$("parallelCardNext").addEventListener("click", () => { parallelCardIndex = Math.min(detectedChatTabs.length - 1, parallelCardIndex + 1); renderParallelTabCard(); });

$("pauseParallelBtn").addEventListener("click", () => runParallelControl("/api/pause"));
$("resumePausedParallelBtn").addEventListener("click", () => runParallelControl("/api/resume"));
$("stopParallelBtn").addEventListener("click", () => runParallelControl("/api/stop",
  "Arrêter toutes les conversations parallèles ? Les prompts en cours peuvent déjà avoir été envoyés."
));

async function runParallelControl(url, confirmation) {
  if (parallelActionBusy) return;
  if (confirmation && !confirm(confirmation)) return;
  parallelActionBusy = true;
  updateParallelSelectionFeedback();
  try {
    render(await api(url, {}));
  } catch (error) {
    $("parallelActionFeedback").className = "parallel-feedback error";
    $("parallelActionFeedback").textContent = "Action failed: " + error.message;
    setNotice(error.message, "error");
    refreshState();
  } finally {
    parallelActionBusy = false;
    updateParallelSelectionFeedback();
  }
}

$("selectParallelTabsBtn").addEventListener("click", () => {
  const select = $("parallelTabsSelect");
  const preferredKeys = window.AutoDeveloperParallelUI.selectParallelTabKeys(detectedChatTabs, [], false);
  Array.from(select.options).forEach(option => { option.selected = preferredKeys.has(option.value); });
  parallelSelectionInitialized = true;
  renderParallelTabCard();
  updateParallelSelectionFeedback();
});

$("clearParallelTabsBtn").addEventListener("click", () => {
  Array.from($("parallelTabsSelect").options).forEach(option => { option.selected = false; });
  parallelSelectionInitialized = true;
  renderParallelTabCard();
  updateParallelSelectionFeedback();
});

$("startParallelBtn").addEventListener("click", async () => {
  if (parallelActionBusy) return;
  const tabs = Array.from($("parallelTabsSelect").selectedOptions).filter(option => option.value).map(option => {
    const [contextIndex, pageIndex] = option.value.split(":").map(Number);
    const detectedTab = detectedChatTabs.find(tab =>
      Number(tab.contextIndex) === contextIndex && Number(tab.pageIndex) === pageIndex
    );
    return { contextIndex, pageIndex, expectedUrl: detectedTab && detectedTab.url || "" };
  });
  if (tabs.length < 2) {
    setNotice("Sélectionnez au moins deux conversations ChatGPT distinctes.", "warning");
    updateParallelSelectionFeedback();
    return;
  }
  parallelActionBusy = true;
  updateParallelSelectionFeedback();
  const actionFeedback = $("parallelActionFeedback");
  actionFeedback.textContent = "Starting parallel execution… Checking each selected tab and assigning one prompt per conversation.";
  actionFeedback.className = "parallel-feedback info";
  try {
    const state = await api("/api/parallel/start", { tabs });
    render(state);
    const run = state.parallelRun;
    const workers = run && Array.isArray(run.workers) ? run.workers : [];
    const assignments = workers.map(worker =>
      (worker.tab && worker.tab.title || worker.id) + ": " + ((worker.itemIds || []).length ? "1 prompt assigned" : "no prompt")
    );
    actionFeedback.textContent = "Parallel execution started successfully · " + workers.length + " conversation(s) · "
      (run && run.promptCount || 0) + " prompt(s) assigned. " + assignments.join(" | ");
    actionFeedback.className = "parallel-feedback success";
    setNotice("Multi-Chat démarré : un prompt affecté à chacune des " + workers.length + " conversations sélectionnées.", "success");
  } catch (error) {
    actionFeedback.textContent = "Start failed: " + error.message + " No parallel run was confirmed. Review the selection and queue, then try again.";
    actionFeedback.className = "parallel-feedback error";
    setNotice(error.message, "error");
    refreshState();
  } finally {
    parallelActionBusy = false;
    updateParallelSelectionFeedback();
  }
});

$("resumeParallelBtn").addEventListener("click", async () => {
  if (parallelActionBusy) return;
  if (!confirm("Reprendre les conversations parallèles interrompues, arrêtées ou échouées ? Les commandes en échec doivent d'abord être réinitialisées avec Retry. Les réponses et prompts déjà enregistrés seront réconciliés sans renvoyer les demandes déjà soumises.")) return;
  parallelActionBusy = true;
  updateParallelSelectionFeedback();
  try {
    render(await api("/api/parallel/resume", {}));
    setNotice("Reprise parallèle démarrée. Les conversations interrompues, arrêtées ou échouées reprennent leurs commandes non terminées.", "success");
  } catch (error) {
    $("parallelActionFeedback").className = "parallel-feedback error";
    $("parallelActionFeedback").textContent = "Resume failed: " + error.message;
    setNotice(error.message, "error");
    refreshState();
  } finally {
    parallelActionBusy = false;
    updateParallelSelectionFeedback();
  }
});

$("resumeFeatureDevelopmentBtn").addEventListener("click", async () => {
  if (!confirm("Reprendre Feature Development ? Auto Developer va d'abord récupérer les réponses déjà reçues et vérifier les commits GitHub existants. Aucun prompt en cours de soumission ne sera renvoyé automatiquement.")) return;
  const button = $("resumeFeatureDevelopmentBtn");
  button.disabled = true;
  try {
    render(await api("/api/features/resume", {}));
    setNotice("Reprise Feature Development démarrée. Les étapes déjà soumises sont réconciliées avant toute nouvelle instruction.", "success");
  } catch (error) {
    setNotice(error.message, "error");
    refreshState();
  }
});

$("startBtn").addEventListener("click", async () => {
  try {
    render(await api("/api/start", {}));
    setNotice("Queue started. The next prompt will wait for the current response to finish.", "success");
  } catch (error) {
    setNotice(error.message, "error");
  }
});

$("pauseBtn").addEventListener("click", async () => {
  try { render(await api("/api/pause", {})); }
  catch (error) { setNotice(error.message, "error"); }
});

$("resumeBtn").addEventListener("click", async () => {
  try { render(await api("/api/resume", {})); }
  catch (error) { setNotice(error.message, "error"); }
});

$("stopBtn").addEventListener("click", async () => {
  if (!confirm("Stop the automation? The current prompt may already have been submitted.")) return;
  try { render(await api("/api/stop", {})); }
  catch (error) { setNotice(error.message, "error"); }
});

$("retryBtn").addEventListener("click", async () => {
  try {
    const result = await api("/api/retry", {});
    render(result);
    setNotice(result.parallelRun && result.parallelRun.status === "interrupted"
      ? "Commande parallèle réinitialisée. Reconnectez les conversations puis utilisez Resume interrupted conversations."
      : "Failed step reset. Verify the conversation before starting again to avoid duplicate work.", "warning");
  } catch (error) {
    setNotice(error.message, "error");
  }
});

$("settingsBtn").addEventListener("click", async () => {
  try {
    render(await api("/api/settings", {
      responseTimeoutMs: Number($("timeout").value) * 60000,
      betweenPromptsMs: Number($("delay").value) * 1000,
      stableChecks: Number($("stableChecks").value)
    }));
    setNotice("Settings saved.", "success");
  } catch (error) {
    setNotice(error.message, "error");
  }
});

$("exportBtn").addEventListener("click", async () => {
  try {
    await ensureSessionToken();
    const response = await fetch("/api/report", {
      headers: { "X-Auto-Developer-Token": sessionToken },
      cache: "no-store"
    });
    if (!response.ok) throw new Error("Could not export the report.");
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "auto-developer-report.json";
    anchor.click();
    URL.revokeObjectURL(url);
    setNotice("Run report exported.", "success");
  } catch (error) {
    setNotice(error.message, "error");
  }
});



$("selectAllCategories").addEventListener("click", () => {
  document.querySelectorAll(".analysis-category").forEach(input => { input.checked = true; });
});

$("prepareAnalysisBtn").addEventListener("click", async () => {
  const categories = Array.from(document.querySelectorAll(".analysis-category:checked")).map(input => input.value);
  if (!categories.length) {
    setNotice("Select at least one analysis area.", "warning");
    return;
  }
  $("prepareAnalysisBtn").disabled = true;
  $("analysisState").textContent = "Cloning and scanning repository…";
  try {
    const result = await api("/api/analysis/prepare", {
      repoUrl: $("repoUrl").value.trim(),
      branch: $("repoBranch").value.trim(),
      categories
    });
    render(result);
    setNotice("Repository scan prepared. Review the scan summary, then add the audit prompt to the ChatGPT queue.", "success");
  } catch (error) {
    $("analysisState").textContent = "Scan failed.";
    setNotice(error.message, "error");
  } finally {
    $("prepareAnalysisBtn").disabled = false;
  }
});

$("queueAnalysisBtn").addEventListener("click", async () => {
  try {
    const result = await api("/api/analysis/queue", {});
    render(result);
    setNotice("The guided repository audit was added to the queue. Open ChatGPT, choose a conversation, then start.", "success");
  } catch (error) {
    setNotice(error.message, "error");
  }
});

$("findingsList").addEventListener("change", event => {
  if (event.target.classList.contains("finding-checkbox")) updateSelectedFindingCount();
});

$("buildFixQueueBtn").addEventListener("click", async () => {
  const findingIds = Array.from($("findingsList").querySelectorAll(".finding-checkbox:checked")).map(input => input.value);
  if (!findingIds.length) return;
  if (!confirm("Replace the current queue with " + findingIds.length + " selected correction task(s)?")) return;
  try {
    const result = await api("/api/analysis/fixes", { findingIds });
    render(result);
    setNotice("Correction queue created from the selected findings. Review the tasks, then start the queue.", "success");
    window.scrollTo({ top: 0, behavior: "smooth" });
  } catch (error) {
    setNotice(error.message, "error");
  }
});



$("queueList").addEventListener("change", event => {
  if (event.target.classList.contains("patch-checkbox")) {
    renderFixPipeline(lastState && lastState.analysis && lastState.analysis.patchPipeline, lastState && lastState.queue);
  }
});

$("applyPatchesBtn").addEventListener("click", async () => {
  const itemIds = Array.from($("queueList").querySelectorAll(".patch-checkbox:checked")).map(input => input.value);
  if (!itemIds.length) return;
  if (!confirm("Apply " + itemIds.length + " selected unified patch(es) to the local repository clone? The application will check file paths and patch applicability first.")) return;
  try {
    const result = await api("/api/fixes/apply", { itemIds });
    render(result);
    setNotice("Selected patches applied to the local clone. Review the file list and run the detected checks.", "success");
  } catch (error) {
    setNotice(error.message, "error");
  }
});

$("runChecksBtn").addEventListener("click", async () => {
  const commands = (lastState && lastState.analysis && lastState.analysis.patchPipeline && lastState.analysis.patchPipeline.availableChecks) || [];
  const labels = commands.filter(command => !command.unavailable).map(command => command.label);
  if (!labels.length) return;
  if (!confirm("These project-defined commands may execute repository code:\n\n" + labels.join("\n") + "\n\nRun all listed checks now?")) return;
  try {
    const result = await api("/api/fixes/checks", { confirm: true, commandIds: commands.filter(command => !command.unavailable).map(command => command.id) });
    render(result);
    setNotice(result.analysis.patchPipeline.testsPassed ? "All selected checks passed." : "Validation failed. Review each command's output before proceeding.", result.analysis.patchPipeline.testsPassed ? "success" : "error");
  } catch (error) {
    setNotice(error.message, "error");
    refreshState();
  }
});

$("repairLoopConsent").addEventListener("change", () => {
  if (lastState && lastState.analysis) renderFixPipeline(lastState.analysis.patchPipeline, lastState.queue);
});

$("repairLoopMax").addEventListener("change", () => {
  if (lastState && lastState.analysis) renderFixPipeline(lastState.analysis.patchPipeline, lastState.queue);
});

$("repairLoopBtn").addEventListener("click", async () => {
  if (!$("repairLoopConsent").checked) return;
  const maxIterations = Number($("repairLoopMax").value);
  const accepted = confirm(
    "Start up to " + maxIterations + " automatic repair attempt(s)?\n\n" +
    "The failed test output will be sent to the active ChatGPT conversation. Each returned diff will be checked against protected paths and the current workspace, applied to this local clone, then the previously authorized test commands will run again.\n\n" +
    "No commit or GitHub push will happen automatically."
  );
  if (!accepted) return;
  $("repairLoopBtn").disabled = true;
  try {
    const result = await api("/api/fixes/repair-loop", { confirm: true, maxIterations });
    $("repairLoopConsent").checked = false;
    render(result);
    setNotice("Automatic repair started. The dashboard will update after each patch and test run.", "info");
  } catch (error) {
    setNotice(error.message, "error");
    refreshState();
  }
});

$("skipChecksBtn").addEventListener("click", async () => {
  if (!confirm("No automated validation command was detected. Accept the risk of publishing without automated tests?")) return;
  try {
    const result = await api("/api/fixes/checks", { confirm: true, skipNoChecks: true, confirmation: "I ACCEPT NO AUTOMATED TESTS" });
    render(result);
    setNotice("No-tests override recorded. Publication still requires typing the exact branch confirmation.", "warning");
  } catch (error) {
    setNotice(error.message, "error");
  }
});

$("pushConfirmation").addEventListener("input", () => {
  const pipeline = lastState && lastState.analysis && lastState.analysis.patchPipeline;
  const branch = (lastState && lastState.analysis && lastState.analysis.branch) || "main";
  const expected = pipeline && pipeline.status === "checks_skipped" ? "PUSH WITHOUT TESTS TO " + branch : "PUSH TO " + branch;
  $("pushFixesBtn").disabled = $("pushConfirmation").value !== expected || !pipeline || !["checks_passed","checks_skipped"].includes(pipeline.status);
});

$("pushFixesBtn").addEventListener("click", async () => {
  const pipeline = lastState && lastState.analysis && lastState.analysis.patchPipeline;
  if (!pipeline) return;
  const branch = lastState.analysis.branch || "main";
  const expected = pipeline.status === "checks_skipped" ? "PUSH WITHOUT TESTS TO " + branch : "PUSH TO " + branch;
  if ($("pushConfirmation").value !== expected) {
    setNotice("The confirmation phrase does not match the target branch.", "warning");
    return;
  }
  if (!confirm("Commit the selected local changes and push them directly to " + branch + "? The remote branch will be checked against the analyzed base commit first.")) return;
  $("pushFixesBtn").disabled = true;
  try {
    const result = await api("/api/fixes/push", { confirmation: expected });
    render(result);
    setNotice("Validated changes were committed and pushed to " + branch + ".", "success");
  } catch (error) {
    setNotice(error.message, "error");
    refreshState();
  }
});

$("refreshBtn").addEventListener("click", refreshHistory);
$("refreshChatgptDebugBtn").addEventListener("click", refreshChatgptDiagnostics);
$("copyChatgptDebugBtn").addEventListener("click", async () => {
  const button = $("copyChatgptDebugBtn");
  const originalLabel = button.textContent;
  button.disabled = true;
  button.textContent = "Copying…";
  try {
    const data = await api("/api/diagnostics/chatgpt?full=1");
    const report = {
      application: "Auto Developer",
      reportType: "ChatGPT full diagnostics",
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      scope: "ChatGPT diagnostics since the last Clear debug action",
      excludes: ["AUDIT TRAIL", "prompt contents", "cookies", "browser credentials"],
      source: "GET /api/diagnostics/chatgpt?full=1",
      data
    };
    const output = JSON.stringify(report, null, 2);
    await copyDebugText(output);
    button.textContent = "Copied";
    setNotice("Full ChatGPT debug copied: " + (data.operationCount || 0) + " operations and " + (data.diagnosticEventCount || 0) + " diagnostic events.", "success");
  } catch (error) {
    setNotice(error.message || "Unable to copy full ChatGPT debug.", "error");
  } finally {
    button.disabled = false;
    window.setTimeout(() => { button.textContent = originalLabel; }, 1800);
  }
});
$("clearChatgptDebugBtn").addEventListener("click", async () => {
  const button = $("clearChatgptDebugBtn");
  if (!confirm("Clear the ChatGPT debug traces? The AUDIT TRAIL, task queue and saved responses will be preserved.")) return;
  button.disabled = true;
  const originalLabel = button.textContent;
  button.textContent = "Clearing…";
  try {
    const result = await api("/api/diagnostics/chatgpt/clear", {});
    // Invalidate in-flight polls only after the server confirms the durable clear.
    // Do not immediately fetch the old snapshot again: the next normal poll will
    // show only diagnostics generated after this clear action.
    clearChatgptDiagnosticsView();
    setNotice(result.message || "ChatGPT debug traces cleared. The AUDIT TRAIL was preserved.", "success");
    $("chatgptDebugUpdated").textContent = "Cleared " + new Date(result.clearedAt || Date.now()).toLocaleTimeString() +
      " · " + Number(result.removedCount || 0) + " records removed";
  } catch (error) {
    setNotice(error.message || "Unable to clear ChatGPT debug traces.", "error");
    await refreshChatgptDiagnostics({ force: true });
  } finally {
    button.disabled = false;
    button.textContent = originalLabel;
  }
});
$("clearHistoryBtn").addEventListener("click", async () => {
  if (!confirm("Clear the entire AUDIT TRAIL history? This cannot be undone.")) return;
  const button = $("clearHistoryBtn");
  button.disabled = true;
  try {
    await api("/api/history/clear", {});
    $("history").innerHTML = '<div class="empty-state">No activity yet.</div>';
    setNotice("AUDIT TRAIL history cleared. New events will continue to be recorded.", "success");
  } catch (error) {
    setNotice(error.message, "error");
  } finally {
    button.disabled = false;
  }
});
refreshState().then(refreshHistory).then(refreshChatgptDiagnostics);
setInterval(refreshState, 1600);
setInterval(refreshHistory, 8000);
setInterval(refreshChatgptDiagnostics, 2200);
window.addEventListener("error", event => {
  const message = event && event.message ? event.message : "Erreur JavaScript inconnue.";
  setNotice("Erreur de l'interface : " + message + ". Actualisez la page si le problème persiste.", "error");
});
window.addEventListener("unhandledrejection", event => {
  const reason = event && event.reason;
  const message = reason && reason.message ? reason.message : String(reason || "Erreur asynchrone inconnue.");
  setNotice("Opération interrompue : " + message, "error");
});



function renderFeatureProject(project, queue) {
  const summary = $("featureProjectSummary");
  const planArea = $("featurePlanArea");
  const implementationArea = $("featureImplementationArea");
  const remoteArea = $("featureRemoteArea");
  if (!project) {
    summary.hidden = true; planArea.hidden = true; implementationArea.hidden = true; remoteArea.hidden = true;
    return;
  }
  summary.hidden = false;
  const localNew = project.mode === "local_new";
  summary.innerHTML =
    '<div class="analysis-metrics">' +
      '<div><strong>' + escapeHtml((project.features || []).length) + '</strong><span>Requested features</span></div>' +
      '<div><strong>' + escapeHtml(project.summary && project.summary.fileCount || 0) + '</strong><span>Project files inspected</span></div>' +
      '<div><strong>' + escapeHtml(project.summary && project.summary.contextFilesCount || 0) + '</strong><span>Files sent as context</span></div>' +
      '<div><strong>' + escapeHtml((project.summary && project.summary.sensitiveFilesCount) || 0) + '</strong><span>Sensitive files excluded</span></div>' +
    '</div>' +
    '<div class="analysis-meta"><b>' + escapeHtml(project.repository || project.name || "Project") + '</b> · ' +
      (localNew ? 'new local Git project' : 'existing repository') + ' · branch ' + escapeHtml(project.branch || "main") +
      ' · ' + escapeHtml((project.summary && project.summary.stack || []).join(", ") || "Stack not identified") + '</div>' +
    (project.baseCommit ? '<div class="analysis-meta">Base commit: <code>' + escapeHtml(project.baseCommit.slice(0, 12)) + '</code></div>' : '') +
    (project.error ? '<p class="analysis-warning">' + escapeHtml(project.error) + '</p>' : '');

  const recovery = lastState && lastState.featureRecovery;
  const recoveryArea = $("featureResumeArea");
  const resumableItems = (queue || []).filter(item => ["feature", "feature_plan"].includes(item.kind) && item.status === "interrupted");
  const reviewItems = (queue || []).filter(item => ["feature", "feature_plan"].includes(item.kind) && item.status === "needs_review");
  const showRecovery = Boolean(recovery || resumableItems.length || reviewItems.length);
  recoveryArea.hidden = !showRecovery;
  $("featureResumeStatus").textContent = reviewItems.length
    ? reviewItems.length + " étape(s) nécessitent une vérification manuelle. La reprise est bloquée pour éviter de renvoyer un prompt déjà traité."
    : resumableItems.length
      ? resumableItems.length + " étape(s) interrompue(s). Après reconnexion à la même conversation ChatGPT, les réponses et commits existants seront récupérés avant tout nouvel envoi."
      : (recovery && recovery.status === "ready" ? "La file peut être reprise en toute sécurité." : "Aucune étape à reprendre.");
  $("resumeFeatureDevelopmentBtn").disabled = !resumableItems.length || reviewItems.length > 0 ||
    !lastState || lastState.browserStatus !== "ready" ||
    ["running", "paused", "stopping"].includes(lastState.status);
  const planReady = project.planStatus === "ready";
  planArea.hidden = !project.planResponse && !["queued", "running", "error"].includes(project.planStatus);
  $("featurePlanStatus").textContent = project.planStatus === "ready"
    ? "Plan received. Review the ChatGPT response and build the implementation queue when ready."
    : project.planStatus === "running" ? "ChatGPT is analyzing the repository and preparing the feature plan."
      : project.planStatus === "queued" ? "Project prepared. Connect ChatGPT, then start the queue to generate the plan."
        : project.planStatus === "error" ? "The feature planning step failed. Review the queue error and retry."
          : "Feature plan status: " + (project.planStatus || project.status);
  $("buildFeatureQueueBtn").disabled = !planReady || ["running", "paused", "stopping"].includes(lastState && lastState.status);
  $("featurePlanResponse").textContent = project.planResponse || "";
  $("featurePlanResponseDetails").hidden = !project.planResponse;
  $("featureItems").innerHTML = (project.features || []).map(feature =>
    '<div class="feature-item"><span class="task-status ' + escapeHtml(feature.status || "pending") + '">' +
    escapeHtml(String(feature.status || "requested").replace(/_/g, " ")) + '</span><span><b>' +
    escapeHtml(feature.title) + '</b><small>' + escapeHtml(feature.priority) + ' · ' +
    escapeHtml(feature.description) + '</small></span></div>'
  ).join("");

  remoteArea.hidden = !localNew;
  $("featureRemoteStatus").textContent = project.remoteUrl
    ? "GitHub remote attached: " + project.remoteUrl
    : "No GitHub remote attached yet. Create an empty GitHub repository before attaching it.";
  if (project.remoteUrl && document.activeElement !== $("featureRemoteUrlAfter")) $("featureRemoteUrlAfter").value = project.remoteUrl;

  const featureItems = (queue || []).filter(item => item.kind === "feature");
  implementationArea.hidden = !featureItems.length && !project.pipeline;
  $("featurePatchList").innerHTML = featureItems.length ? featureItems.map(item => {
    const feature = (project.features || []).find(entry => entry.id === item.featureId);
    const receipt = item.pushReceipt || null;
    const workflow = item.workflowStatus || null;
    const detail = receipt
      ? "Commit " + receipt.commit.slice(0, 12) + " · " + (workflow && workflow.status === "success" ? "GitHub Actions réussi" : "Push effectué")
      : (item.error || (item.status === "running" ? "ChatGPT implémente et pousse cette fonctionnalité…" : item.status));
    const status = workflow && workflow.status === "success" ? "completed" : item.status;
    const commitUrl = receipt ? "https://github.com/" + receipt.repository + "/commit/" + receipt.commit : "";
    return '<div class="feature-patch-row"><span><b>' + escapeHtml(feature ? feature.title : item.label) + '</b><small>' +
      escapeHtml(detail) + '</small>' +
      (commitUrl ? '<a href="' + escapeHtml(commitUrl) + '" target="_blank" rel="noopener noreferrer">Voir le commit GitHub</a>' : '') +
      '</span><i class="task-status ' + escapeHtml(status) + '">' +
      escapeHtml(workflow && workflow.status === "success" ? "CI passed" : (item.status || "pending")) + '</i></div>';
  }).join("") : '<div class="empty-state">No implementation tasks yet. Complete the plan and generate the task queue.</div>';
  $("featurePatchCount").textContent = featureItems.filter(item => item.workflowStatus && item.workflowStatus.status === "success").length + " feature(s) poussée(s) et validée(s) par GitHub Actions";
  $("applyFeaturePatchesBtn").hidden = true;
  $("applyFeaturePatchesBtn").disabled = true;

  const pipeline = project.pipeline;
  if (!pipeline) {
    $("featurePipelineBadge").textContent = "Direct GitHub push";
    $("featurePatchStatus").textContent = "Chaque tâche est poussée séparément sur main. La tâche suivante attend la réussite de tous les workflows GitHub Actions du commit courant.";
    $("featureChangedFiles").innerHTML = "";
    $("featureValidationArea").hidden = true; $("featurePublishArea").hidden = true;
    return;
  }
  $("featurePipelineBadge").textContent = String(pipeline.status || "pending").replace(/_/g, " ");
  $("featurePatchStatus").textContent = pipeline.status === "pushed" && pipeline.push
    ? "Published commit " + pipeline.push.commit + " to " + pipeline.push.branch + "."
    : pipeline.pushError || pipeline.checkError || "Feature patch pipeline: " + pipeline.status;
  $("featureChangedFiles").innerHTML = (pipeline.changedFiles || []).map(file =>
    '<div class="pipeline-file"><span class="task-status completed">changed</span><code>' + escapeHtml(file) + '</code></div>'
  ).join("");
  const showValidation = ["applied", "checks_failed", "checks_passed", "checks_skipped", "pushed"].includes(pipeline.status);
  $("featureValidationArea").hidden = !showValidation;
  const commands = (pipeline.availableChecks || []).filter(command => !command.unavailable);
  $("featureValidationCommands").innerHTML = commands.length
    ? commands.map(command => '<div class="validation-command"><icon name="terminal" size="xs"></icon><code>' + escapeHtml(command.label) + '</code></div>').join("")
    : '<div class="empty-state">No recognized test, lint, type-check or build command was found.</div>';
  $("runFeatureChecksBtn").hidden = commands.length === 0 || !["applied", "checks_failed"].includes(pipeline.status);
  $("runFeatureChecksBtn").disabled = Boolean(lastState && lastState.activeOperation && lastState.activeOperation.status === "running");
  $("featureNoChecksArea").hidden = commands.length > 0 || !["applied", "checks_failed"].includes(pipeline.status);
  $("featureValidationResults").innerHTML = (pipeline.checkResults || []).map(result =>
    '<div class="validation-result"><span class="task-status ' + (result.status === "passed" ? "completed" : "error") + '">' +
    escapeHtml(result.status) + '</span><b>' + escapeHtml(result.label) + '</b>' +
    (result.output ? '<details><summary>Show output</summary><pre>' + escapeHtml(result.output) + '</pre></details>' : '') +
    '</div>'
  ).join("");

  const repairLoop = pipeline.repairLoop || null;
  const repairRunning = Boolean(repairLoop && repairLoop.status === "running");
  const showRepairLoop = pipeline.status === "checks_failed" || Boolean(repairLoop);
  $("featureRepairLoopSection").hidden = !showRepairLoop;

  const repairBusy = Boolean(lastState && (["running", "paused", "stopping"].includes(lastState.status) || (lastState.activeOperation && lastState.activeOperation.status === "running")));
  const consentGiven = $("featureRepairConsent").checked;
  const browserReady = Boolean(lastState && lastState.browserStatus === "ready");
  const approvedChecks = Array.isArray(pipeline.approvedCheckIds) && pipeline.approvedCheckIds.length > 0;
  const hasPatchBaseline = Array.isArray(pipeline.changedFiles) && pipeline.changedFiles.length > 0 &&
    pipeline.fileHashes && pipeline.changedFiles.every(file => Boolean(pipeline.fileHashes[file]));
  const failedChecksAvailable = Array.isArray(pipeline.checkResults) &&
    pipeline.checkResults.some(result => result && result.status !== "passed");
  const preflight = [];
  if (pipeline.status !== "checks_failed" || pipeline.testsPassed !== false) {
    preflight.push({ code: "VALIDATION_NOT_FAILED", severity: "error", message: "La validation ne présente pas d'échec exploitable.", action: "Relancez les vérifications Feature Development." });
  }
  if (!failedChecksAvailable) {
    preflight.push({ code: "FAILED_CHECK_OUTPUT_MISSING", severity: "error", message: "La sortie d'au moins une commande en échec manque.", action: "Relancez les vérifications pour capturer leur sortie." });
  }
  if (!approvedChecks) {
    preflight.push({ code: "APPROVED_CHECKS_MISSING", severity: "error", message: "Aucune commande de validation autorisée n'est enregistrée.", action: "Relancez les vérifications et confirmez leur exécution." });
  }
  if (!hasPatchBaseline) {
    preflight.push({ code: "PATCH_BASELINE_MISSING", severity: "error", message: "Le référentiel d'intégrité des fichiers modifiés est incomplet.", action: "Réappliquez les patches puis relancez les vérifications." });
  }
  if (!browserReady) {
    preflight.push({ code: "CHATGPT_SESSION_NOT_READY", severity: "error", message: "La session ChatGPT ou la conversation cible n'est pas prête.", action: "Ouvrez ChatGPT, connectez-vous et sélectionnez la conversation à utiliser." });
  }
  if (repairBusy) {
    preflight.push({ code: "AUTOMATION_BUSY", severity: "error", message: "Une autre automation est en cours.", action: "Arrêtez-la ou attendez sa fin avant de lancer la réparation." });
  }
  if (!consentGiven) {
    preflight.push({ code: "CONSENT_REQUIRED", severity: "warning", message: "Votre autorisation explicite est requise.", action: "Cochez l'autorisation d'envoyer les sorties de tests à ChatGPT et d'appliquer les patches." });
  }

  $("featureRepairConsent").disabled = repairRunning || pipeline.testsPassed === true;
  $("featureRepairMax").disabled = repairRunning || pipeline.testsPassed === true;
  $("featureRepairBtn").hidden = !showRepairLoop || repairRunning || pipeline.testsPassed === true;
  $("featureRepairBtn").disabled = !showRepairLoop || repairRunning || pipeline.testsPassed === true ||
    preflight.some(item => item.severity === "error" || item.code === "CONSENT_REQUIRED");
  $("featureRepairPreflight").innerHTML = repairRunning
    ? '<div class="repair-diagnostic info"><b>Diagnostic en cours</b><p>Les prérequis ont été validés. Consultez la dernière étape ci-dessous.</p></div>'
    : preflight.length
      ? '<div class="repair-diagnostic-heading">Conditions de démarrage</div>' + preflight.map(item =>
          '<div class="repair-diagnostic ' + escapeHtml(item.severity) + '"><b>' + escapeHtml(item.code) + ' · ' +
          escapeHtml(item.message) + '</b><small>Action : ' + escapeHtml(item.action) + '</small></div>'
        ).join("")
      : '<div class="repair-diagnostic success"><b>Prérequis validés</b><small>La réparation peut démarrer après confirmation finale.</small></div>';

  const lastAttempt = repairLoop && Array.isArray(repairLoop.iterations) ? repairLoop.iterations[repairLoop.iterations.length - 1] : null;
  const lastEvent = lastAttempt && Array.isArray(lastAttempt.events) ? lastAttempt.events[lastAttempt.events.length - 1] : null;
  $("featureRepairStatus").textContent = repairLoop
    ? (repairRunning
      ? "Tentative " + (repairLoop.currentIteration || 1) + "/" + repairLoop.maxIterations + " · " +
        (lastEvent ? lastEvent.message : "La réparation automatique est en cours.")
      : [repairLoop.summary || repairLoop.error || ("Statut de la réparation : " + repairLoop.status),
         repairLoop.nextAction ? "Action suivante : " + repairLoop.nextAction : ""].filter(Boolean).join(" "))
    : "La dernière validation a échoué. Consultez les prérequis, choisissez le nombre de tentatives et donnez votre autorisation.";

  function renderRepairEvents(events) {
    return (events || []).map(event =>
      '<div class="repair-event ' + escapeHtml(event.severity || event.status || "info") + '">' +
      '<div><b>' + escapeHtml(event.stage || "Étape") + '</b><span>' + escapeHtml(event.code || event.status || "") + '</span></div>' +
      '<p>' + escapeHtml(event.message || "") + '</p>' +
      (event.action ? '<small>Action : ' + escapeHtml(event.action) + '</small>' : '') +
      '</div>'
    ).join("");
  }
  function renderRepairRun(run, title) {
    const records = (run && run.iterations) || [];
    const blockers = (run && (run.lastBlockers || run.blockers)) || [];
    return '<details class="repair-run"><summary>' + escapeHtml(title) + ' · ' +
      escapeHtml(run && run.status || "historique") + '</summary>' +
      (run && run.summary ? '<p class="repair-run-summary">' + escapeHtml(run.summary) + '</p>' : '') +
      (run && run.nextAction ? '<p class="repair-run-action">Action : ' + escapeHtml(run.nextAction) + '</p>' : '') +
      (blockers.length ? '<div class="repair-diagnostic-list">' + blockers.map(item =>
        '<div class="repair-diagnostic error"><b>' + escapeHtml(item.code || "BLOCAGE") + ' · ' +
        escapeHtml(item.message || "") + '</b><small>Action : ' + escapeHtml(item.action || "") + '</small></div>'
      ).join("") + '</div>' : '') +
      records.map(record =>
        '<details class="repair-attempt"><summary>Tentative ' + escapeHtml(record.iteration) + ' · ' +
        escapeHtml(record.status) + (record.stage ? ' · ' + escapeHtml(record.stage) : '') + '</summary>' +
        renderRepairEvents(record.events) +
        (record.patchFiles ? '<p>Fichiers du patch : ' + escapeHtml(record.patchFiles.join(", ")) + '</p>' : '') +
        (record.response ? '<details><summary>Réponse ChatGPT et patch proposé</summary><pre>' + escapeHtml(record.response) + '</pre></details>' : '') +
        (record.validation ? '<details><summary>Résultats de validation</summary><pre>' + escapeHtml(JSON.stringify(record.validation, null, 2)) + '</pre></details>' : '') +
        (record.error && !record.events?.some(event => event.message === record.error)
          ? '<p class="task-error">' + escapeHtml(record.error) + '</p>' : '') +
        '</details>'
      ).join("") +
      '</details>';
  }
  const previousRuns = repairLoop && Array.isArray(repairLoop.previousRuns) ? repairLoop.previousRuns : [];
  const previousHtml = previousRuns.map((run, index) => renderRepairRun(run, "Exécution précédente " + (index + 1))).join("");
  const preflightHistory = repairLoop && Array.isArray(repairLoop.preflightHistory) ? repairLoop.preflightHistory : [];
  const preflightHtml = preflightHistory.map((entry, index) =>
    '<details class="repair-run"><summary>Blocage avant démarrage ' + (index + 1) + '</summary>' +
    (entry.blockers || []).map(item =>
      '<div class="repair-diagnostic error"><b>' + escapeHtml(item.code) + ' · ' + escapeHtml(item.message) +
      '</b><small>Action : ' + escapeHtml(item.action) + '</small></div>'
    ).join("") + '</details>'
  ).join("");
  const currentHtml = repairLoop ? renderRepairRun(repairLoop, "Exécution actuelle") : "";
  $("featureRepairHistory").innerHTML = previousHtml + preflightHtml + currentHtml;
  const canPublish = pipeline.status === "checks_passed" || pipeline.status === "checks_skipped";
  $("featurePublishArea").hidden = !canPublish && pipeline.status !== "pushed";
  const branch = project.branch || "main";
  const phrase = pipeline.status === "checks_skipped" ? "PUSH WITHOUT TESTS TO " + branch : "PUSH TO " + branch;
  $("featurePushPhrase").textContent = phrase;
  $("featurePushConfirmation").placeholder = phrase;
  $("pushFeatureChangesBtn").disabled = !canPublish || $("featurePushConfirmation").value !== phrase ||
    (localNew && !project.remoteUrl) ||
    Boolean(lastState && ["running", "paused", "stopping"].includes(lastState.status));
  if (localNew && !project.remoteUrl && canPublish) {
    $("featurePushResult").textContent = "Attach an empty GitHub repository above before publishing.";
  }
  if (pipeline.status === "pushed" && pipeline.push) {
    $("featurePushResult").textContent = "Commit " + pipeline.push.commit + " pushed to " + pipeline.push.branch + ".";
    $("pushFeatureChangesBtn").disabled = true;
  } else $("featurePushResult").textContent = pipeline.pushError || "";

  const workflowArea = $("featureWorkflowArea");
  const workflow = pipeline.workflowStatus || null;
  const hasPushedCommit = pipeline.status === "pushed" && Boolean(pipeline.push && pipeline.push.commit);
  workflowArea.hidden = !hasPushedCommit;
  if (hasPushedCommit) {
    $("featureWorkflowCommit").textContent = "Commit vérifié : " + String(pipeline.push.commit).slice(0, 12);
    $("checkFeatureWorkflowBtn").disabled = Boolean(pipeline.workflowCheckBusy) ||
      Boolean(lastState && ["running", "paused", "stopping"].includes(lastState.status));
    $("featureWorkflowStatus").className = "workflow-status " +
      (workflow ? workflow.status : pipeline.workflowCheckError ? "failure" : "waiting");
    $("featureWorkflowStatus").textContent = workflow
      ? workflow.message + (workflow.checkedAt ? " Vérifié le " + new Date(workflow.checkedAt).toLocaleString() + "." : "") +
        (workflow.action ? " " + workflow.action : "")
      : pipeline.workflowCheckError || "Le push est effectué. Vérifiez le workflow GitHub Actions associé à ce commit.";
    $("featureWorkflowRuns").innerHTML = workflow && Array.isArray(workflow.runs) && workflow.runs.length
      ? workflow.runs.map(run =>
        '<article class="workflow-run"><div class="workflow-run-head"><b>' + escapeHtml(run.name || "GitHub Actions") +
        '</b><span class="task-status ' +
        (run.status === "completed" && run.conclusion === "success" ? "completed" :
          run.status === "completed" ? "error" : "running") + '">' +
        escapeHtml(run.status === "completed" ? (run.conclusion || "completed") : (run.status || "waiting")) +
        '</span></div><small>Run #' + escapeHtml(run.run_number || "") + ' · ' + escapeHtml(run.event || "event") +
        '</small>' +
        (run.jobs || []).map(job =>
          '<div class="workflow-job"><b>' + escapeHtml(job.name) + '</b><span>' +
          escapeHtml(job.status === "completed" ? (job.conclusion || "completed") : job.status) + '</span></div>' +
          (job.steps || []).map(step =>
            '<div class="workflow-step"><span>' + escapeHtml(step.name) + '</span><span>' +
            escapeHtml(step.status === "completed" ? (step.conclusion || "completed") : step.status) +
            '</span></div>'
          ).join("")
        ).join("") +
        (run.jobsError ? '<small class="workflow-error">' + escapeHtml(run.jobsError) + '</small>' : '') +
        (run.html_url ? '<a href="' + escapeHtml(run.html_url) + '" target="_blank" rel="noopener noreferrer">Ouvrir le workflow sur GitHub</a>' : '') +
        '</article>'
      ).join("")
      : workflow && workflow.status === "waiting"
        ? '<div class="empty-state">Aucun workflow trouvé pour ce commit précis.</div>' : "";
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
