const $ = id => document.getElementById(id);
let latest = null;
const examples = [
  "Analyze the current repository and identify the highest-impact functional, architectural, security, and UX problems. Inspect the existing implementation before proposing changes. Return a concise prioritized plan.",
  "Implement the highest-priority maintainability and architecture improvements. Preserve existing behavior and conventions. Add or update tests.",
  "Improve the responsive UI and UX for mobile, tablet, and desktop. Check accessibility, loading, empty, and error states.",
  "Add a useful user-facing feature that fits the existing product and architecture. Avoid duplicating existing functionality.",
  "Review validation, authorization, error handling, and security-sensitive paths. Fix concrete defects and add regression tests.",
  "Run the project's available tests, lint, type checks, and build. Fix failures caused by your changes and report anything that cannot be run."
];
function parsePrompts(text) {
  return text.split(/^\s*---\s*$/m).map(x => x.trim()).filter(Boolean);
}
async function api(url, body) {
  const response = await fetch(url, { method: body === undefined ? "GET" : "POST", headers: body === undefined ? {} : {"Content-Type":"application/json"}, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}
function render(s) {
  latest = s;
  $("status").textContent = (s.status || "idle").toUpperCase();
  $("queueCount").textContent = `${s.queue.length} prompts`;
  $("progress").textContent = `${s.completed} / ${s.queue.length}`;
  $("progressBar").style.width = `${s.queue.length ? Math.min(100, s.completed / s.queue.length * 100) : 0}%`;
  $("current").textContent = s.currentPrompt || "—";
  $("error").textContent = s.lastError || "—";
  $("started").textContent = s.startedAt ? new Date(s.startedAt).toLocaleString() : "—";
  $("startBtn").disabled = ["running","paused"].includes(s.status) || !s.queue.length;
  $("pauseBtn").disabled = s.status !== "running";
  $("resumeBtn").disabled = s.status !== "paused";
  $("stopBtn").disabled = !["running","paused"].includes(s.status);
  $("retryBtn").disabled = !s.queue.some(p => p.status === "error") || ["running","paused"].includes(s.status);
  if (s.queue.length && !$("prompts").dataset.loaded) {
    $("prompts").value = s.queue.map(p => p.text).join("\n---\n");
    $("prompts").dataset.loaded = "1";
  }
}
async function refresh() {
  try { render(await api("/api/state")); } catch (e) { console.error(e); }
}
async function history() {
  const rows = await api("/api/history");
  $("history").innerHTML = rows.length ? rows.map(row => {
    const error = row.type && row.type.includes("error");
    const detail = row.prompt || row.response || row.message || `${row.completed || row.count || ""}`;
    return `<article class="history-item"><div class="history-top"><span>${new Date(row.at).toLocaleString()}</span><span class="tag ${error ? "error" : ""}">${escapeHtml(row.type || "event")}</span></div><p>${escapeHtml(String(detail).slice(0,5000))}</p></article>`;
  }).join("") : '<div class="muted">No activity yet.</div>';
}
function escapeHtml(value) { return value.replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
$("exampleBtn").onclick = () => { $("prompts").value = examples.join("\n---\n"); $("prompts").dataset.loaded = "1"; };
$("saveBtn").onclick = async () => {
  try { render(await api("/api/queue", {prompts: parsePrompts($("prompts").value)})); alert("Queue loaded."); }
  catch(e) { alert(e.message); }
};
$("startBtn").onclick = async () => { try { render(await api("/api/start", {})); } catch(e) { alert(e.message); } };
$("pauseBtn").onclick = async () => { try { render(await api("/api/pause", {})); } catch(e) { alert(e.message); } };
$("resumeBtn").onclick = async () => { try { render(await api("/api/resume", {})); } catch(e) { alert(e.message); } };
$("stopBtn").onclick = async () => { if (!confirm("Stop the current automation?")) return; try { render(await api("/api/stop", {})); } catch(e) { alert(e.message); } };
$("retryBtn").onclick = async () => { try { render(await api("/api/retry", {})); alert("Failed prompt queued for retry. Press Start automation."); } catch(e) { alert(e.message); } };
$("settingsBtn").onclick = async () => {
  try { render(await api("/api/settings", {responseTimeoutMs: Number($("timeout").value)*60000, betweenPromptsMs: Number($("delay").value)*1000})); alert("Settings saved."); }
  catch(e) { alert(e.message); }
};
$("refreshBtn").onclick = history;
refresh(); history();
setInterval(refresh, 2000);
setInterval(history, 10000);
