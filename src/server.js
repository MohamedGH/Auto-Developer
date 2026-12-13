const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { AutomationRunner } = require("./automation");

const app = express();
const PORT = Number(process.env.PORT || 3210);
const HOST = "127.0.0.1";
const DATA_DIR = path.join(__dirname, "..", "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "..", "public")));

const stateFile = path.join(DATA_DIR, "state.json");
const logFile = path.join(DATA_DIR, "history.jsonl");
let state = {
  status: "idle",
  queue: [],
  currentIndex: 0,
  currentPrompt: null,
  completed: 0,
  lastError: null,
  startedAt: null,
  finishedAt: null,
  settings: { responseTimeoutMs: 300000, stableChecks: 4, stableIntervalMs: 1500, betweenPromptsMs: 2500 }
};
let runner = null;
const sessionToken = crypto.randomBytes(24).toString("hex");

function persist() {
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");
}
function log(event) {
  const item = { at: new Date().toISOString(), ...event };
  fs.appendFileSync(logFile, JSON.stringify(item) + "\n", "utf8");
  return item;
}
function publicState() {
  return { ...state, sessionToken };
}

app.get("/api/state", (_req, res) => res.json(publicState()));
app.get("/api/history", (_req, res) => {
  if (!fs.existsSync(logFile)) return res.json([]);
  const rows = fs.readFileSync(logFile, "utf8").split(/\r?\n/).filter(Boolean);
  res.json(rows.slice(-300).reverse().map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean));
});

app.post("/api/queue", (req, res) => {
  const prompts = req.body?.prompts;
  if (!Array.isArray(prompts) || prompts.length === 0 || prompts.length > 200) {
    return res.status(400).json({ error: "Provide between 1 and 200 prompts." });
  }
  if (["running", "paused"].includes(state.status)) return res.status(409).json({ error: "Stop the current run before replacing the queue." });
  const clean = prompts.map((p, i) => ({
    id: crypto.randomUUID(),
    text: String(typeof p === "string" ? p : p.text || "").trim(),
    status: "pending",
    response: "",
    error: null,
    attempts: 0,
    index: i
  })).filter(p => p.text);
  if (!clean.length) return res.status(400).json({ error: "The queue contains no non-empty prompts." });
  state.queue = clean;
  state.currentIndex = 0;
  state.completed = 0;
  state.lastError = null;
  state.finishedAt = null;
  persist();
  log({ type: "queue_loaded", count: clean.length });
  res.json(publicState());
});

app.post("/api/settings", (req, res) => {
  if (["running", "paused"].includes(state.status)) return res.status(409).json({ error: "Pause or stop before changing settings." });
  const s = req.body || {};
  state.settings = {
    responseTimeoutMs: clamp(s.responseTimeoutMs, 30000, 1800000, state.settings.responseTimeoutMs),
    stableChecks: clamp(s.stableChecks, 2, 10, state.settings.stableChecks),
    stableIntervalMs: clamp(s.stableIntervalMs, 500, 5000, state.settings.stableIntervalMs),
    betweenPromptsMs: clamp(s.betweenPromptsMs, 0, 60000, state.settings.betweenPromptsMs)
  };
  persist();
  res.json(publicState());
});
function clamp(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

app.post("/api/start", async (_req, res) => {
  if (["running", "paused"].includes(state.status)) return res.status(409).json({ error: "A run is already active." });
  if (!state.queue.length) return res.status(400).json({ error: "Load a prompt queue first." });
  if (state.currentIndex >= state.queue.length) return res.status(400).json({ error: "Queue already completed. Load it again to restart." });
  state.status = "running";
  state.startedAt = new Date().toISOString();
  state.lastError = null;
  persist();
  runner = new AutomationRunner({ state, persist, log, onChange: () => {} });
  runner.run().catch(err => {
    state.status = "error";
    state.lastError = err.message;
    persist();
    log({ type: "fatal_error", message: err.message });
  });
  res.json(publicState());
});

app.post("/api/pause", (_req, res) => {
  if (!runner || state.status !== "running") return res.status(409).json({ error: "No active run to pause." });
  runner.pause();
  state.status = "paused";
  persist();
  log({ type: "paused" });
  res.json(publicState());
});
app.post("/api/resume", (_req, res) => {
  if (!runner || state.status !== "paused") return res.status(409).json({ error: "No paused run." });
  runner.resume();
  state.status = "running";
  persist();
  log({ type: "resumed" });
  res.json(publicState());
});
app.post("/api/stop", (_req, res) => {
  if (runner) runner.stop();
  state.status = "stopped";
  state.finishedAt = new Date().toISOString();
  persist();
  log({ type: "stopped" });
  res.json(publicState());
});
app.post("/api/retry", (_req, res) => {
  if (["running", "paused"].includes(state.status)) return res.status(409).json({ error: "Stop the run before retrying." });
  const item = state.queue.find(p => p.status === "error");
  if (!item) return res.status(404).json({ error: "No failed prompt to retry." });
  item.status = "pending";
  item.error = null;
  item.response = "";
  state.currentIndex = item.index;
  state.lastError = null;
  persist();
  res.json(publicState());
});

app.listen(PORT, HOST, () => {
  console.log("Auto Developer is running at http://" + HOST + ":" + PORT);
  console.log("Keep this terminal open while automation is running.");
});
