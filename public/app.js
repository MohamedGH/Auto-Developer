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
  if (!queue.length) {
    $("queueList").innerHTML = '<div class="empty-state">Load a prompt queue to see its steps here.</div>';
    return;
  }
  $("queueList").innerHTML = queue.map((item, index) => {
    const badge = '<span class="task-status ' + escapeHtml(item.status) + '">' + escapeHtml(statusLabel(item.status)) + '</span>';
    let detail = "";
    if (item.response) detail = '<div class="task-output"><strong>ChatGPT response</strong><pre>' + escapeHtml(item.response) + '</pre></div>';
    if (item.error) detail += '<div class="task-error"><strong>Needs attention</strong><p>' + escapeHtml(item.error) + '</p></div>';
    const retry = item.status === "error"
      ? '<button class="tiny-button" data-retry-id="' + escapeHtml(item.id) + '">Retry this step</button>'
      : "";
    const isOpen = opened.has(item.id) ? " open" : "";
    return '<details class="queue-item ' + escapeHtml(item.status) + '"' +
      ' data-item-id="' + escapeHtml(item.id) + '"' + isOpen + '>' +
      '<summary><span class="step-index">' + String(index + 1).padStart(2, "0") + '</span>' +
      '<span class="task-prompt">' + escapeHtml(item.text) + '</span>' + badge + '</summary>' +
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

function render(state) {
  lastState = state;
  const queue = state.queue || [];
  const completed = queue.filter(item => item.status === "completed").length;
  const pending = queue.filter(item => item.status === "pending").length;
  const failed = queue.filter(item => item.status === "error").length;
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
  $("browserStatus").textContent = browserStatus === "ready" ? "ChatGPT ready" :
    browserStatus === "opening" ? "Opening browser…" :
    browserStatus === "error" ? "Browser error" : "Browser closed";
  $("openBrowserBtn").disabled = active || browserStatus === "opening" || browserStatus === "ready";
  $("closeBrowserBtn").disabled = active || browserStatus !== "ready";
  $("startBtn").disabled = active || !queue.length || browserStatus !== "ready" || failed > 0;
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
  try {
    render(await api("/api/state"));
  } catch (error) {
    setNotice("Cannot reach the local Auto Developer server. Keep the terminal open and refresh this page.", "error");
  }
}

async function refreshHistory() {
  if (historyBusy) return;
  historyBusy = true;
  try {
    const rows = await api("/api/history");
    $("history").innerHTML = rows.length ? rows.map(row => {
      const isError = String(row.type || "").includes("error");
      const summary = row.prompt || row.response || row.message ||
        (row.completed || row.count ? String(row.completed || row.count) : "");
      return '<article class="history-item"><div class="history-top"><time>' +
        escapeHtml(new Date(row.at).toLocaleString()) + '</time><span class="task-status ' +
        (isError ? "error" : "completed") + '">' + escapeHtml(row.type || "event") +
        '</span></div><p>' + escapeHtml(String(summary).slice(0, 2400)) + '</p></article>';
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

$("closeBrowserBtn").addEventListener("click", async () => {
  try {
    render(await api("/api/browser/close", {}));
    setNotice("ChatGPT browser closed.", "success");
  } catch (error) {
    setNotice(error.message, "error");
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
    render(await api("/api/retry", {}));
    setNotice("Failed step reset. Verify the conversation before starting again to avoid duplicate work.", "warning");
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

$("refreshBtn").addEventListener("click", refreshHistory);
refreshState().then(refreshHistory);
setInterval(refreshState, 1600);
setInterval(refreshHistory, 8000);
