"use strict";

const { test, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const PUBLIC_DIR = path.join(__dirname, "..", "..", "public");
const SESSION_TOKEN = "playwright-dashboard-test-token";
const DEFAULT_TABS = [
  { contextIndex: 0, pageIndex: 0, title: "Chat Alpha", url: "https://chatgpt.com/c/alpha" },
  { contextIndex: 0, pageIndex: 1, title: "Chat Beta", url: "https://chatgpt.com/c/beta" },
  { contextIndex: 0, pageIndex: 2, title: "Chat Gamma", url: "https://chat.openai.com/c/gamma" }
];

let server;
let browser;
let origin;
let state;
let tabs;
let requests;
let nextFailure;
let delayedPaths;
let page;
let pageErrors;

function createState(overrides = {}) {
  return {
    status: "idle",
    browserStatus: "closed",
    browserMode: null,
    lastBrowserTab: null,
    queue: [],
    currentIndex: 0,
    currentPrompt: null,
    completed: 0,
    lastError: null,
    startedAt: null,
    finishedAt: null,
    analysis: null,
    featureProject: null,
    featureRecovery: null,
    parallelRun: null,
    activeOperation: null,
    settings: {
      responseTimeoutMs: 300000,
      stableChecks: 4,
      stableIntervalMs: 1500,
      betweenPromptsMs: 2500
    },
    ...overrides
  };
}

function sendJson(response, payload, statusCode = 200) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  response.end(JSON.stringify(payload));
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", chunk => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error("Playwright mock request body exceeded 1 MiB."));
        request.destroy();
      }
    });
    request.on("end", () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (error) { reject(error); }
    });
    request.on("error", reject);
  });
}

function snapshot() {
  return structuredClone(state);
}

function updateWorkers(status) {
  if (!state.parallelRun) return;
  state.parallelRun.status = status;
  state.parallelRun.workers.forEach(worker => { worker.status = status; });
}

function createParallelRun(body) {
  const activeItems = state.queue.filter(item => item.status === "pending");
  const selectedTabs = Array.isArray(body.tabs) ? body.tabs : [];
  const workers = selectedTabs.map((selected, workerIndex) => {
    const assignedItems = activeItems.filter((_item, index) => index % selectedTabs.length === workerIndex);
    return {
      id: "worker-" + (workerIndex + 1),
      tab: {
        contextIndex: selected.contextIndex,
        pageIndex: selected.pageIndex,
        title: selected.title || "Chat " + (workerIndex + 1),
        url: selected.expectedUrl
      },
      itemIds: assignedItems.map(item => item.id),
      status: "running",
      currentIndex: 0,
      completed: 0,
      currentPrompt: assignedItems[0] && assignedItems[0].text || null,
      lastError: null,
      startedAt: new Date().toISOString(),
      finishedAt: null
    };
  });
  state.parallelRun = {
    id: "playwright-run-1",
    status: "running",
    concurrency: workers.length,
    promptCount: activeItems.length,
    completed: 0,
    failed: 0,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    workers
  };
  state.status = "running";
  state.startedAt = new Date().toISOString();
  state.finishedAt = null;
  state.lastError = null;
}

async function handleApi(request, response, url) {
  if (request.method === "GET" && url.pathname === "/api/state") {
    return sendJson(response, { ...snapshot(), sessionToken: SESSION_TOKEN });
  }

  if (request.headers["x-auto-developer-token"] !== SESSION_TOKEN) {
    return sendJson(response, { error: "Missing Playwright test session token." }, 403);
  }

  if (request.method === "GET" && url.pathname === "/api/history") return sendJson(response, []);
  if (request.method === "GET" && url.pathname === "/api/diagnostics/chatgpt") {
    return sendJson(response, {
      appStatus: state.status,
      browserStatus: state.browserStatus,
      browserMode: state.browserMode,
      task: {},
      events: [],
      operations: []
    });
  }

  if (request.method !== "POST") return sendJson(response, { error: "Unsupported test method." }, 405);
  const body = await readJsonBody(request);
  requests.push({ method: request.method, path: url.pathname, body: structuredClone(body) });

  const delay = delayedPaths[url.pathname] || 0;
  if (delay) await new Promise(resolve => setTimeout(resolve, delay));

  if (nextFailure && nextFailure.path === url.pathname) {
    const failure = nextFailure;
    nextFailure = null;
    return sendJson(response, { error: failure.error }, failure.status || 409);
  }

  if (url.pathname === "/api/browser/tabs") return sendJson(response, { tabs: structuredClone(tabs) });

  if (url.pathname === "/api/browser/attach") {
    state.browserStatus = "ready";
    state.browserMode = "attached";
    state.lastBrowserTab = {
      mode: "cdp",
      endpoint: body.endpoint || "http://127.0.0.1:9222",
      url: "https://chatgpt.com/c/alpha",
      title: "Chat Alpha"
    };
    return sendJson(response, snapshot());
  }

  if (url.pathname === "/api/queue") {
    const prompts = Array.isArray(body.prompts) ? body.prompts : [];
    state.queue = prompts.map((text, index) => ({
      id: "prompt-" + (index + 1),
      index,
      text: String(text || "").trim(),
      status: "pending",
      response: "",
      error: null,
      attempts: 0
    })).filter(item => item.text);
    state.currentIndex = 0;
    state.completed = 0;
    state.parallelRun = null;
    state.status = "idle";
    state.currentPrompt = null;
    state.lastError = null;
    state.startedAt = null;
    state.finishedAt = null;
    return sendJson(response, snapshot());
  }

  if (url.pathname === "/api/parallel/start") {
    createParallelRun(body);
    return sendJson(response, snapshot());
  }

  if (url.pathname === "/api/pause") {
    updateWorkers("paused");
    state.status = "paused";
    return sendJson(response, snapshot());
  }

  if (url.pathname === "/api/resume") {
    updateWorkers("running");
    state.status = "running";
    return sendJson(response, snapshot());
  }

  if (url.pathname === "/api/stop") {
    updateWorkers("stopping");
    state.status = "stopping";
    return sendJson(response, snapshot());
  }

  if (url.pathname === "/api/parallel/resume") {
    updateWorkers("running");
    state.status = "running";
    state.parallelRun.finishedAt = null;
    state.parallelRun.workers.forEach(worker => { worker.lastError = null; });
    return sendJson(response, snapshot());
  }

  if (url.pathname === "/api/retry") {
    const item = state.queue.find(entry => ["error", "needs_review"].includes(entry.status));
    if (!item) return sendJson(response, { error: "No failed prompt to retry." }, 404);
    item.status = "pending";
    item.error = null;
    item.response = "";
    delete item.execution;
    const worker = state.parallelRun && state.parallelRun.workers.find(entry =>
      entry.itemIds.some(id => String(id) === String(item.id))
    );
    if (worker) {
      worker.status = "interrupted";
      worker.currentPrompt = null;
      worker.lastError = null;
      state.parallelRun.status = "interrupted";
      state.parallelRun.failed = 0;
    }
    state.status = worker ? "interrupted" : "idle";
    state.lastError = null;
    state.finishedAt = null;
    return sendJson(response, snapshot());
  }

  return sendJson(response, { error: "Unexpected Playwright API path: " + url.pathname }, 404);
}

async function handleRequest(request, response) {
  const url = new URL(request.url, "http://" + (request.headers.host || "127.0.0.1"));
  if (url.pathname.startsWith("/api/")) {
    try {
      await handleApi(request, response, url);
    } catch (error) {
      sendJson(response, { error: error.message }, 500);
    }
    return;
  }

  const allowed = new Map([
    ["/", "index.html"],
    ["/index.html", "index.html"],
    ["/style.css", "style.css"],
    ["/app.js", "app.js"],
    ["/parallel-ui.js", "parallel-ui.js"]
  ]);
  const filename = allowed.get(url.pathname);
  if (!filename) {
    response.writeHead(404);
    response.end("Not found");
    return;
  }
  try {
    const content = await fs.promises.readFile(path.join(PUBLIC_DIR, filename));
    const contentType = filename.endsWith(".css") ? "text/css; charset=utf-8"
      : filename.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8";
    response.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-store" });
    response.end(content);
  } catch (error) {
    response.writeHead(500);
    response.end(error.message);
  }
}

function countRequests(pathname) {
  return requests.filter(request => request.path === pathname).length;
}

async function loadQueue(prompts) {
  await page.locator("#prompts").fill(prompts.join("\n---\n"));
  await page.locator("#saveBtn").click();
  await page.waitForFunction(count =>
    document.querySelector("#queueCount").textContent.startsWith(String(count)),
  prompts.length);
}

async function detectTabs(nextTabs = DEFAULT_TABS) {
  tabs = structuredClone(nextTabs);
  const supportedValues = nextTabs.filter(tab => {
    try {
      const url = new URL(String(tab && tab.url || ""));
      return url.protocol === "https:" &&
        ["chatgpt.com", "chat.openai.com"].includes(url.hostname.toLowerCase()) &&
        !url.username && !url.password && (!url.port || url.port === "443");
    } catch { return false; }
  }).map(tab => String(tab.contextIndex) + ":" + String(tab.pageIndex));
  await page.locator("#findBrowserTabsBtn").click();
  if (supportedValues.length) {
    await page.waitForFunction(values => {
      const select = document.querySelector("#parallelTabsSelect");
      if (!select || select.disabled) return false;
      const available = new Set(Array.from(select.options).map(option => option.value));
      return values.every(value => available.has(value));
    }, supportedValues);
  } else {
    await page.waitForFunction(() =>
      document.querySelector("#browserTabSelect").textContent.includes("No ChatGPT tabs found") &&
      document.querySelector("#notice").textContent.includes("No ChatGPT tab was detected")
    );
  }
}

async function connectBrowser() {
  await page.locator("#browserTabSelect").selectOption("0:0");
  await page.locator("#connectBrowserTabBtn").click();
  await page.waitForFunction(() =>
    document.querySelector("#browserStatus").textContent.includes("Existing browser connected")
  );
}

async function prepareReadyQueue(prompts = ["Prompt one", "Prompt two", "Prompt three"]) {
  await loadQueue(prompts);
  await detectTabs();
  await connectBrowser();
  await page.waitForFunction(() => !document.querySelector("#startParallelBtn").disabled);
}

before(async () => {
  browser = await chromium.launch({ headless: true });
  server = http.createServer((request, response) => { void handleRequest(request, response); });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise(resolve => server.close(resolve));
});

beforeEach(async () => {
  state = createState();
  tabs = structuredClone(DEFAULT_TABS);
  requests = [];
  nextFailure = null;
  delayedPaths = {};
  pageErrors = [];
  page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.querySelector("#status")?.textContent === "IDLE");
});

afterEach(async () => {
  if (page) {
    const errors = [...pageErrors];
    await page.close();
    assert.deepEqual(errors, [], "The dashboard raised an uncaught JavaScript error in Chromium.");
  }
});

test("Playwright scenario 1: dashboard boots in Chromium with safe disabled Multi-Chat controls", async () => {
  assert.equal(await page.locator("#parallelTabsSelect").isDisabled(), true);
  assert.equal(await page.locator("#startParallelBtn").isDisabled(), true);
  assert.equal(await page.locator("#pauseParallelBtn").isVisible(), false);
  assert.equal(await page.locator("#resumePausedParallelBtn").isVisible(), false);
  assert.match(await page.locator("#parallelSelectionFeedback").innerText(), /at least 2 distinct conversations/i);

  await page.setViewportSize({ width: 375, height: 900 });
  const mobileLayout = await page.locator("#parallelExecutionPanel").evaluate(panel => ({
    right: panel.getBoundingClientRect().right,
    width: window.innerWidth,
    actionsDisplay: getComputedStyle(panel.querySelector(".parallel-actions")).display
  }));
  assert.ok(mobileLayout.right <= mobileLayout.width + 1, "Multi-Chat panel must fit inside a mobile viewport.");
  assert.equal(mobileLayout.actionsDisplay, "grid", "Multi-Chat actions must use the mobile grid layout.");
});

test("Playwright scenario 2: detects only ChatGPT URLs and preserves selected conversations when tab indexes change", async () => {
  await loadQueue(["One", "Two", "Three"]);
  const initialTabs = [
    DEFAULT_TABS[0],
    { contextIndex: 0, pageIndex: 1, title: "Duplicate Alpha", url: "https://chatgpt.com/c/alpha?model=auto" },
    { ...DEFAULT_TABS[1], pageIndex: 2 },
    { contextIndex: 0, pageIndex: 3, title: "Unrelated", url: "https://example.com/" }
  ];
  await detectTabs(initialTabs);
  assert.equal(await page.locator("#parallelTabsSelect option").count(), 3);
  assert.deepEqual(await page.locator("#parallelTabsSelect option:checked").evaluateAll(nodes => nodes.map(node => node.value)), ["0:0", "0:2"]);
  assert.equal(await page.locator("#parallelSelectedCount").innerText(), "2 / 8 selected");

  const refreshedTabs = [
    { contextIndex: 2, pageIndex: 8, title: "Chat Beta moved", url: "https://chatgpt.com/c/beta" },
    { contextIndex: 2, pageIndex: 9, title: "Chat Gamma", url: "https://chatgpt.com/c/gamma" },
    { contextIndex: 2, pageIndex: 10, title: "Chat Alpha moved", url: "https://chatgpt.com/c/alpha" },
    { contextIndex: 2, pageIndex: 11, title: "Duplicate Alpha moved", url: "https://chatgpt.com/c/alpha#latest" }
  ];
  await detectTabs(refreshedTabs);
  assert.deepEqual(await page.locator("#parallelTabsSelect option:checked").evaluateAll(nodes => nodes.map(node => node.value)), ["2:8", "2:10"]);
});

test("Playwright scenario 3: an empty browser result keeps tab selection and start safely disabled", async () => {
  await loadQueue(["One", "Two"]);
  await detectTabs([]);
  assert.equal(await page.locator("#parallelTabsSelect").isDisabled(), true);
  assert.equal(await page.locator("#browserTabSelect").isDisabled(), true);
  assert.equal(await page.locator("#startParallelBtn").isDisabled(), true);
  assert.match(await page.locator("#notice").innerText(), /No ChatGPT tab was detected/i);
});

test("Playwright scenario 4: a connected browser cannot start with fewer prompts than selected chats", async () => {
  await loadQueue(["Only one prompt"]);
  await detectTabs(DEFAULT_TABS.slice(0, 2));
  await connectBrowser();
  assert.equal(await page.locator("#parallelSelectedCount").innerText(), "2 / 8 selected");
  assert.equal(await page.locator("#startParallelBtn").isDisabled(), true);
  assert.match(await page.locator("#parallelSelectionFeedback").innerText(), /no more conversations than available prompts/i);

  await loadQueue(["Prompt one", "Prompt two"]);
  await page.waitForFunction(() => !document.querySelector("#startParallelBtn").disabled);
  assert.match(await page.locator("#parallelSelectionFeedback").innerText(), /Ready to start/i);
});

test("Playwright scenario 5: successful Multi-Chat start sends exact tabs and renders balanced accessible worker progress", async () => {
  await prepareReadyQueue(["P1", "P2", "P3", "P4", "P5"]);
  const preview = await page.locator("#parallelDistributionPreview").innerText();
  assert.match(preview, /Chat Alpha — 3 prompt\(s\)/);
  assert.match(preview, /Chat Beta — 2 prompt\(s\)/);

  await page.locator("#startParallelBtn").click();
  await page.waitForFunction(() => document.querySelector("#status").textContent === "RUNNING");
  const startRequest = requests.find(request => request.path === "/api/parallel/start");
  assert.ok(startRequest);
  assert.deepEqual(startRequest.body.tabs.map(tab => tab.expectedUrl), [
    "https://chatgpt.com/c/alpha", "https://chatgpt.com/c/beta"
  ]);
  assert.equal(state.parallelRun.workers[0].itemIds.length, 3);
  assert.equal(state.parallelRun.workers[1].itemIds.length, 2);
  assert.equal(await page.locator("#parallelRunSummary .parallel-worker").count(), 2);
  assert.equal(await page.locator("#parallelRunSummary [role='progressbar']").count(), 3);
  assert.equal(await page.locator("#pauseParallelBtn").isVisible(), true);
  assert.equal(await page.locator("#stopParallelBtn").isVisible(), true);
  assert.match(await page.locator("#parallelActionFeedback").innerText(), /Parallel execution started successfully/i);
});

test("Playwright scenario 6: a rejected parallel preflight displays the error and releases the action lock", async () => {
  await prepareReadyQueue(["P1", "P2"]);
  nextFailure = { path: "/api/parallel/start", status: 409, error: "Simulated stale conversation preflight." };
  await page.locator("#startParallelBtn").click();
  await page.waitForFunction(() => document.querySelector("#parallelActionFeedback").textContent.includes("Simulated stale conversation preflight."));
  assert.equal(state.parallelRun, null);
  assert.equal(await page.locator("#startParallelBtn").isDisabled(), false);
  assert.match(await page.locator("#parallelActionFeedback").innerText(), /No parallel run was confirmed/i);
  assert.equal(countRequests("/api/parallel/start"), 1);
});

test("Playwright scenario 7: Pause and Resume target every chat and a pending double action is ignored", async () => {
  await prepareReadyQueue(["P1", "P2", "P3", "P4"]);
  await page.locator("#startParallelBtn").click();
  await page.waitForFunction(() => document.querySelector("#pauseParallelBtn").hidden === false);

  delayedPaths["/api/pause"] = 250;
  await page.evaluate(() => {
    const button = document.querySelector("#pauseParallelBtn");
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await page.waitForFunction(() => document.querySelector("#status").textContent === "PAUSED");
  assert.equal(countRequests("/api/pause"), 1);
  assert.equal(await page.locator("#pauseParallelBtn").isVisible(), false);
  assert.equal(await page.locator("#resumePausedParallelBtn").isVisible(), true);
  assert.ok(state.parallelRun.workers.every(worker => worker.status === "paused"));

  await page.locator("#resumePausedParallelBtn").click();
  await page.waitForFunction(() => document.querySelector("#status").textContent === "RUNNING");
  assert.equal(countRequests("/api/resume"), 1);
  assert.ok(state.parallelRun.workers.every(worker => worker.status === "running"));
});

test("Playwright scenario 8: Stop requests all workers to stop and removes incompatible controls", async () => {
  await prepareReadyQueue(["P1", "P2"]);
  await page.locator("#startParallelBtn").click();
  await page.waitForFunction(() => document.querySelector("#stopParallelBtn").hidden === false);
  page.once("dialog", dialog => dialog.accept());
  await page.locator("#stopParallelBtn").click();
  await page.waitForFunction(() => document.querySelector("#status").textContent === "STOPPING");
  assert.equal(countRequests("/api/stop"), 1);
  assert.ok(state.parallelRun.workers.every(worker => worker.status === "stopping"));
  assert.equal(await page.locator("#pauseParallelBtn").isVisible(), false);
  assert.equal(await page.locator("#stopParallelBtn").isVisible(), false);
});

test("Playwright scenario 9: a corrupted saved run is visible but cannot be resumed", async () => {
  state = createState({
    status: "interrupted",
    browserStatus: "ready",
    browserMode: "attached",
    queue: [
      { id: "prompt-a", text: "A", status: "interrupted", response: "", error: "Restarted" },
      { id: "prompt-b", text: "B", status: "pending", response: "", error: null }
    ],
    parallelRun: {
      id: "corrupt-run",
      status: "interrupted",
      promptCount: 2,
      completed: 0,
      failed: 0,
      concurrency: 2,
      workers: [
        { id: "worker-1", status: "interrupted", itemIds: ["missing-prompt"], completed: 0, tab: { title: "Chat Alpha", url: DEFAULT_TABS[0].url } },
        { id: "worker-2", status: "pending", itemIds: ["prompt-b"], completed: 0, tab: { title: "Chat Beta", url: DEFAULT_TABS[1].url } }
      ]
    }
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.querySelector("#resumeParallelBtn").hidden === false);
  assert.equal(await page.locator("#resumeParallelBtn").isDisabled(), true);
  assert.match(await page.locator("#parallelRunSummary").innerText(), /Saved run is inconsistent/i);
  assert.match(await page.locator("#parallelSelectionFeedback").innerText(), /saved parallel run has missing or duplicate assignments/i);
  assert.equal(countRequests("/api/parallel/resume"), 0);
});

test("Playwright scenario 10: Retry clears a failed prompt, enables safe resume and keeps the original worker assignment", async () => {
  state = createState({
    status: "error",
    browserStatus: "ready",
    browserMode: "attached",
    queue: [
      { id: "prompt-a", index: 0, text: "A", status: "error", response: "", error: "Composer unavailable", attempts: 1 },
      { id: "prompt-b", index: 1, text: "B", status: "interrupted", response: "", error: "Stopped", attempts: 1 }
    ],
    parallelRun: {
      id: "failed-run",
      status: "error",
      promptCount: 2,
      completed: 0,
      failed: 1,
      concurrency: 2,
      workers: [
        { id: "worker-1", status: "error", itemIds: ["prompt-a"], completed: 0, currentPrompt: "A", lastError: "Composer unavailable", tab: { title: "Chat Alpha", url: DEFAULT_TABS[0].url } },
        { id: "worker-2", status: "interrupted", itemIds: ["prompt-b"], completed: 0, currentPrompt: "B", lastError: "Stopped", tab: { title: "Chat Beta", url: DEFAULT_TABS[1].url } }
      ]
    }
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !document.querySelector("#retryBtn").disabled);
  assert.equal(await page.locator("#resumeParallelBtn").isDisabled(), true);

  await page.locator("#retryBtn").click();
  await page.waitForFunction(() => document.querySelector("#status").textContent === "INTERRUPTED");
  assert.equal(state.queue[0].status, "pending");
  assert.equal(state.parallelRun.status, "interrupted");
  assert.equal(state.parallelRun.workers[0].status, "interrupted");
  assert.equal(await page.locator("#resumeParallelBtn").isDisabled(), false);

  page.once("dialog", dialog => dialog.accept());
  await page.locator("#resumeParallelBtn").click();
  await page.waitForFunction(() => document.querySelector("#status").textContent === "RUNNING");
  assert.equal(countRequests("/api/retry"), 1);
  assert.equal(countRequests("/api/parallel/resume"), 1);
  assert.deepEqual(state.parallelRun.workers[0].itemIds, ["prompt-a"]);
});
