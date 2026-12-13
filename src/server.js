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
  if (!runner || state.status !== "running") return res.status(409).json( { error#¢$æò7F—fR'VâFòW6Râ"Ò“°¢'VææW"çW6R‚“°¢7FFRç7FGW2Ò'W6VB#°¢W'6—7B‚“°¢Æör‡²G—S¢'W6VB"Ò“°¢&W2æ§6öâ‚V&Æ–57FFR‚’“°§Ò“°¦ç÷7B‚"ö’÷&W7VÖR"Â…÷&WÂ&W2’Óâ°¢–b‚'VææW"ÇÂ7FFRç7FGW2ÓÒ'W6VB"’&WGW&â&W2ç7FGW2ƒC’’æ§6öâ‡²W'&÷#¢$æòW6VB'Vââ"Ò“°¢'VææW"ç&W7VÖR‚“°¢7FFRç7FGW2Ò''Vææ–ær#°¢W'6—7B‚“°¢Æör‡²G—S¢'&W7VÖVB"Ò“°¢&W2æ§6öâ‡V&Æ–57FFR‚’“°§Ò“°¦ç÷7B‚"ö’÷7F÷"Â…÷&WÂ&W2’Óâ°¢–b‡'VææW"’'VææW"ç7F÷‚“°¢7FFRç7FGW2Ò'7F÷VB#°¢7FFRæf–æ—6†VDBÒæWrFFR‚’çFô•4õ7G&–ær‚“°¢W'6—7B‚“°¢Æör‡²G—S¢'7F÷VB"Ò“°¢&W2æ§6öâ‡V&Æ–57FFR‚’“°§Ò“°¦ç÷7B‚"ö’÷&WG'’"Â…÷&WÂ&W2’Óâ°¢–b…²''Vææ–ær"Â'W6VB%Òæ–æ6ÇVFW2‡7FFRç7FGW2’’&WGW&â&W2ç7FGW2ƒC’’æ§6öâ‚²W'&÷#¢%7F÷F†R'Vâ&Vf÷&R&WG'––ærâ"Ò“°¢6öç7B—FVÒÒ7FFRçVWVRæf–æB‡Óâç7FGW2ÓÓÒ&W'&÷""“°¢–b‚—FVÒ’&WGW&â&W2ç7FGW2ƒCB’æ§6öâ‚²W'&÷#¢$æòf–ÆVB&ö×BFò&WG'’â"Ò“°¢—FVÒç7FGW2Ò'VæF–ær#°¢—FVÒæW'&÷"ÒçVÆÃ°¢—FVÒç&W7öç6RÒ"#°¢7FFRæ7W'&VçD–æFW‚Ò—FVÒæ–æFWƒ°¢7FFRæÆ7DW'&÷"ÒçVÆÃ°¢W'6—7B‚“°¢&W2æ§6öâ‡V&Æ–57FFR‚’“°§Ò“° ¦æÆ—7FVâ…õ%BÂ„õ5BÂ‚’Óâ°¢6öç6öÆRæÆör†WFòFWfVÆ÷W"—2'Vææ–ærB‡GG¢òòG´„õ5GÓ¢Gµõ%GÖ“°¢6öç6öÆRæÆör‚$¶VWF†—2FW&Ö–æÂ÷Vâv†–ÆRWFöÖF–öâ—2'Vææ–ærâ"“°§Ò“° 