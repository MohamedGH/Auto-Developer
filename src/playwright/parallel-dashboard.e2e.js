"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { chromium } = require("playwright");
const { getFreePort, startDedicatedBrowser } = require("../../scripts/chatgpt-test-browser");

const ROOT = path.join(__dirname, "..", "..");
const SERVER_FILE = path.join(ROOT, "src", "server.js");

let temporaryRoot;
let dataDir;
let serverPort;
let origin;
let serverProcess;
let browserProcess;
let cdpBrowser;
let context;
let dashboardPage;
let realTabA;
let realTabB;
let sessionToken;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function startServer() {
  serverProcess = spawn(process.execPath, [SERVER_FILE], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(serverPort),
      AUTO_DEVELOPER_DATA_DIR: dataDir
    },
    stdio: "ignore",
    windowsHide: true
  });

  const startedAt = Date.now();
  let lastError = null;
  while (Date.now() - startedAt < 30000) {
    if (serverProcess.exitCode !== null) {
      throw new Error("Auto Developer server exited during integration test startup (code " + serverProcess.exitCode + ").");
    }
    try {
      const response = await fetch(origin + "/api/state");
      if (response.ok) {
        const state = await response.json();
        if (state.sessionToken) sessionToken = state.sessionToken;
        return state;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(200);
  }
  throw new Error("Auto Developer server startup timeout. " + (lastError ? lastError.message : ""));
}

async function stopServer() {
  const child = serverProcess;
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise(resolve => child.once("exit", resolve)),
    sleep(5000)
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
  await new Promise(resolve => setTimeout(resolve, 300));
}

async function getState() {
  const response = await fetch(origin + "/api/state");
  assert.equal(response.status, 200, "The real server must answer GET /api/state.");
  return response.json();
}

async function post(route, body, token = sessionToken) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers["X-Auto-Developer-Token"] = token;
  const response = await fetch(origin + route, {
    method: "POST",
    headers,
    body: JSON.stringify(body || {})
  });
  const raw = await response.text();
  let payload = {};
  try { payload = raw ? JSON.parse(raw) : {}; } catch {}
  return { response, payload, raw };
}

before(async () => {
  temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "auto-developer-real-playwright-"));
  dataDir = path.join(temporaryRoot, "isolated-data");
  await fs.mkdir(dataDir, { recursive: true });
  serverPort = await getFreePort();
  origin = "http://127.0.0.1:" + serverPort;
  await startServer();

  browserProcess = await startDedicatedBrowser({
    profileDir: path.join(temporaryRoot, "isolated-chromium-profile"),
    headless: true,
    initialUrl: "about:blank"
  });
  cdpBrowser = await chromium.connectOverCDP(browserProcess.endpoint, { timeout: 30000 });
  context = cdpBrowser.contexts()[0];
  assert.ok(context, "A real Chromium browser context must be available over CDP.");

  dashboardPage = await context.newPage();
  dashboardPage.setDefaultTimeout(10000);
  await dashboardPage.goto(origin, { waitUntil: "domcontentloaded" });

  realTabA = await context.newPage();
  await realTabA.goto(origin + "/?integration-tab=alpha", { waitUntil: "domcontentloaded" });
  realTabB = await context.newPage();
  await realTabB.goto(origin + "/?integration-tab=beta", { waitUntil: "domcontentloaded" });
});

after(async () => {
  if (cdpBrowser) {
    try { await cdpBrowser.close(); } catch {}
  }
  if (browserProcess) await browserProcess.close().catch(() => {});
  await stopServer();
  if (temporaryRoot) await fs.rm(temporaryRoot, { recursive: true, force: true }).catch(() => {});
});

test("real-server scenario 1: the production dashboard is served and initializes in Chromium", async () => {
  await dashboardPage.waitForFunction(() => document.querySelector("#status")?.textContent === "IDLE");
  assert.match(await dashboardPage.title(), /Auto Developer/i);
  assert.equal(await dashboardPage.locator("#parallelTabsSelect").isDisabled(), true);
  assert.equal(await dashboardPage.locator("#startParallelBtn").isDisabled(), true);
  assert.equal(await dashboardPage.locator("#parallelManagedTabCount").inputValue(), "2");
  assert.equal(await dashboardPage.locator("#createHeadlessParallelTabsBtn").isVisible(), true);
});


test("real-server scenario 2a: managed headless tab creation rejects invalid counts before launching Chromium", async () => {
  for (const count of [1, 9, 2.5]) {
    const result = await post("/api/browser/managed/tabs", { count });
    assert.equal(result.response.status, 400, result.payload.error || result.raw);
    assert.match(result.payload.error || "", /between 2 and 8/i);
  }
  const state = await getState();
  assert.equal(state.browserStatus, "closed");
  assert.equal(state.browserMode, null);
});

test("real-server scenario 2: protected API routes reject requests without the local session token", async () => {
  const result = await post("/api/queue", { prompts: ["unauthorized prompt"] }, null);
  assert.equal(result.response.status, 403);
  assert.match(result.payload.error || "", /token/i);
  assert.deepEqual((await getState()).queue, []);
});

test("real-server scenario 3: /api/browser/tabs discovers real Chromium tabs through CDP", async () => {
  const result = await post("/api/browser/tabs", { endpoint: browserProcess.endpoint });
  assert.equal(result.response.status, 200, result.payload.error || result.raw);
  assert.ok(Array.isArray(result.payload.tabs));

  const urls = result.payload.tabs.map(tab => tab.url);
  assert.ok(urls.includes(realTabA.url()), "The actual first Chromium tab must be returned.");
  assert.ok(urls.includes(realTabB.url()), "The actual second Chromium tab must be returned.");
  assert.ok(result.payload.tabs.every(tab =>
    Number.isInteger(tab.contextIndex) && Number.isInteger(tab.pageIndex) &&
    typeof tab.title === "string" && typeof tab.url === "string"
  ));
});

test("real-server scenario 4: queue creation writes real server state and rejects an empty queue", async () => {
  const created = await post("/api/queue", { prompts: ["Real server prompt A", "Real server prompt B"] });
  assert.equal(created.response.status, 200, created.payload.error || created.raw);
  assert.equal(created.payload.queue.length, 2);
  assert.ok(created.payload.queue.every(item => item.status === "pending" && item.id));
  assert.equal(new Set(created.payload.queue.map(item => item.id)).size, 2);

  const rejected = await post("/api/queue", { prompts: ["  ", ""] });
  assert.equal(rejected.response.status, 400);
  assert.match(rejected.payload.error || "", /non-empty/i);
  const persisted = await getState();
  assert.deepEqual(persisted.queue.map(item => item.text), ["Real server prompt A", "Real server prompt B"]);
});

test("real-server scenario 5: attaching to a real non-ChatGPT tab is rejected by the production automation", async () => {
  const tabsResult = await post("/api/browser/tabs", { endpoint: browserProcess.endpoint });
  assert.equal(tabsResult.response.status, 200);
  const target = tabsResult.payload.tabs.find(tab => tab.url === realTabA.url());
  assert.ok(target, "The test tab must be present in the real CDP discovery response.");

  const attached = await post("/api/browser/attach", {
    endpoint: browserProcess.endpoint,
    contextIndex: target.contextIndex,
    pageIndex: target.pageIndex
  });
  assert.equal(attached.response.status, 400);
  assert.match(attached.payload.error || "", /secure ChatGPT conversation|HTTPS/i);
  assert.equal((await getState()).browserStatus, "error");
});

test("real-server scenario 6: the dashboard UI saves a queue through the real API and sees actual empty ChatGPT results", async () => {
  await dashboardPage.reload({ waitUntil: "domcontentloaded" });
  await dashboardPage.waitForFunction(() => document.querySelector("#status")?.textContent === "IDLE");
  await dashboardPage.locator('details[data-dashboard-card="prompt-workspace"] summary').click();
  await dashboardPage.waitForFunction(() => {
    const cards = Array.from(document.querySelectorAll("main > details.dashboard-card"));
    return document.querySelector('details[data-dashboard-card="prompt-workspace"]')?.open === true &&
      cards.filter(card => card.open).length === 1;
  });
  await dashboardPage.locator("#prompts").fill("UI integration prompt one\n---\nUI integration prompt two");
  await dashboardPage.locator("#saveBtn").click();
  await dashboardPage.waitForFunction(() => document.querySelector("#queueCount")?.textContent.startsWith("2"));
  assert.deepEqual((await getState()).queue.map(item => item.text), [
    "UI integration prompt one", "UI integration prompt two"
  ]);

  await dashboardPage.locator('details[data-dashboard-card="browser-attach"] summary').click();
  await dashboardPage.waitForFunction(() => {
    const cards = Array.from(document.querySelectorAll("main > details.dashboard-card"));
    return document.querySelector('details[data-dashboard-card="browser-attach"]')?.open === true &&
      cards.filter(card => card.open).length === 1;
  });
  await dashboardPage.locator("#cdpEndpoint").fill(browserProcess.endpoint);
  await dashboardPage.locator("#findBrowserTabsBtn").click();
  await dashboardPage.waitForFunction(() =>
    document.querySelector("#browserTabSelect")?.textContent.includes("No ChatGPT tabs found") &&
    document.querySelector("#notice")?.textContent.includes("No ChatGPT tab was detected")
  );
  assert.equal(await dashboardPage.locator("#browserProgressSteps [data-step=discover]").getAttribute("class"), "success");
  assert.equal(await dashboardPage.locator("#browserProgressSteps [data-step=review]").getAttribute("class"), "error");
  assert.equal(await dashboardPage.locator("#browserProgressPercent").textContent(), "25%");
  assert.match(await dashboardPage.locator("#browserProgressTitle").textContent(), /No ChatGPT tabs found/);
  assert.equal(await dashboardPage.locator("#parallelTabsSelect").isDisabled(), true);
  assert.equal(await dashboardPage.locator("#startParallelBtn").isDisabled(), true);
});

test("real-server scenario 7: application state survives a real server restart in the isolated data directory", async () => {
  const before = await getState();
  assert.equal(before.queue.length, 2);
  const oldToken = sessionToken;

  await stopServer();
  await startServer();

  const afterRestart = await getState();
  assert.deepEqual(afterRestart.queue.map(item => item.text), before.queue.map(item => item.text));
  assert.notEqual(afterRestart.sessionToken, oldToken, "A restarted server must issue a new local session token.");
});


test("primary dashboard workflows are single-open accordion cards with an icon on every closed card", async () => {
  await dashboardPage.reload({ waitUntil: "domcontentloaded" });
  await dashboardPage.waitForFunction(() => document.querySelector("#status")?.textContent === "IDLE");
  const cards = dashboardPage.locator("main > details.dashboard-card");
  await dashboardPage.waitForFunction(() => document.querySelectorAll("main > details.dashboard-card").length === 10);
  assert.equal(await cards.count(), 10, "Every top-level workflow section must be a card.");
  assert.equal(await cards.evaluateAll(items => items.filter(item => item.open).length), 1,
    "Only one workflow card may be open on initial load.");

  const connect = dashboardPage.locator('details[data-dashboard-card="connect-chatgpt"]');
  const multiChat = dashboardPage.locator('details[data-dashboard-card="parallelExecutionPanel"]');
  const existingBrowser = dashboardPage.locator('details[data-dashboard-card="browser-attach"]');
  assert.equal(await connect.getAttribute("open"), "");
  assert.equal(await cards.locator(".dashboard-card-icon").count(), 10);
  assert.equal(await cards.locator(".dashboard-card-icon").evaluateAll(icons => icons.every(icon => getComputedStyle(icon).position === "absolute")), true,
    "Every icon must occupy a fixed side slot instead of shifting with the heading.");
  assert.equal(await multiChat.locator(".dashboard-card-icon").isVisible(), true,
    "The side icon must remain visible while its card is closed.");
  const closedIconBox = await multiChat.locator(".dashboard-card-icon").boundingBox();
  const closedHeadingBox = await multiChat.locator(".dashboard-card-heading").boundingBox();
  assert.ok(closedIconBox.x + closedIconBox.width <= closedHeadingBox.x,
    "The icon must sit to the left of the card heading.");
  assert.equal(await multiChat.locator(".dashboard-card-content").isVisible(), false);

  await multiChat.locator(":scope > summary").click();
  await dashboardPage.waitForFunction(() => {
    const allCards = Array.from(document.querySelectorAll("main > details.dashboard-card"));
    return document.querySelector('details[data-dashboard-card="parallelExecutionPanel"]')?.open === true &&
      allCards.filter(item => item.open).length === 1;
  });
  assert.equal(await cards.evaluateAll(items => items.filter(item => item.open).length), 1);
  assert.equal(await connect.locator(".dashboard-card-content").isVisible(), false);
  assert.equal(await multiChat.locator(".dashboard-card-content").isVisible(), true);

  await existingBrowser.locator("summary").focus();
  await existingBrowser.locator("summary").press("Space");
  await dashboardPage.waitForFunction(() => {
    const allCards = Array.from(document.querySelectorAll("main > details.dashboard-card"));
    return document.querySelector('details[data-dashboard-card="browser-attach"]')?.open === true &&
      allCards.filter(item => item.open).length === 1;
  });
  assert.equal(await cards.evaluateAll(items => items.filter(item => item.open).length), 1);
  assert.equal(await multiChat.locator(".dashboard-card-content").isVisible(), false);
});


test("Multi-Tab Execution tutorial explains the workflow and navigates to its prerequisite cards", async () => {
  await dashboardPage.reload({ waitUntil: "domcontentloaded" });
  await dashboardPage.waitForFunction(() => document.querySelector("#status")?.textContent === "IDLE");

  const multiChat = dashboardPage.locator('details[data-dashboard-card="parallelExecutionPanel"]');
  const browserCard = dashboardPage.locator('details[data-dashboard-card="browser-attach"]');
  const promptCard = dashboardPage.locator('details[data-dashboard-card="prompt-workspace"]');
  await multiChat.locator(":scope > summary").click();
  await dashboardPage.waitForFunction(() => document.querySelector('details[data-dashboard-card="parallelExecutionPanel"]')?.open === true);

  const tutorial = multiChat.locator("#parallelExecutionTutorial");
  assert.equal(await tutorial.isVisible(), true);
  assert.equal(await tutorial.locator(".process-tutorial-steps > li").count(), 6);
  assert.match(await tutorial.textContent(), /2–8 ChatGPT conversation tabs/);
  assert.match(await tutorial.textContent(), /one distinct prompt/);
  assert.match(await tutorial.textContent(), /Feature Development or Fix Pipeline/);

  await tutorial.locator('[data-open-dashboard-card="browser-attach"]').click();
  await dashboardPage.waitForFunction(() =>
    document.querySelector('details[data-dashboard-card="browser-attach"]')?.open === true &&
    document.querySelector('details[data-dashboard-card="parallelExecutionPanel"]')?.open === false
  );
  assert.equal(await browserCard.locator(".dashboard-card-content").isVisible(), true);

  await multiChat.locator(":scope > summary").click();
  await dashboardPage.waitForFunction(() => document.querySelector('details[data-dashboard-card="parallelExecutionPanel"]')?.open === true);
  await tutorial.locator('[data-open-dashboard-card="prompt-workspace"]').click();
  await dashboardPage.waitForFunction(() =>
    document.querySelector('details[data-dashboard-card="prompt-workspace"]')?.open === true &&
    document.querySelector('details[data-dashboard-card="parallelExecutionPanel"]')?.open === false
  );
  assert.equal(await promptCard.locator("#prompts").isVisible(), true);
});


test("dashboard quick navigation opens one workflow at a time and tracks the active section", async () => {
  await dashboardPage.reload({ waitUntil: "domcontentloaded" });
  await dashboardPage.waitForFunction(() => document.querySelector("#status")?.textContent === "IDLE");

  const cards = dashboardPage.locator("main > details.dashboard-card");
  const nav = dashboardPage.locator(".dashboard-workflow-nav");
  const items = nav.locator("button[data-dashboard-nav]");
  await nav.waitFor({ state: "visible" });
  assert.equal(await items.count(), 10, "Quick navigation must expose all ten dashboard sections.");
  assert.equal(await nav.getAttribute("aria-label"), "Dashboard workflow navigation");
  const fixPipelineNav = nav.locator('button[data-dashboard-nav="fixPipelinePanel"]');
  assert.equal(await fixPipelineNav.isDisabled(), true,
    "Fix Pipeline remains visible in navigation but unavailable until its panel has work.");
  assert.match(await fixPipelineNav.getAttribute("aria-label"), /not currently available/);
  assert.equal(await nav.locator('[aria-current="step"]').getAttribute("data-dashboard-nav"), "connect-chatgpt");
  assert.equal(await nav.locator(".dashboard-workflow-nav-counter").textContent(), "01 / 10");
  assert.equal(await nav.evaluate(element => getComputedStyle(element).position), "sticky");

  await nav.locator('button[data-dashboard-nav="featureManagerPanel"]').click();
  await dashboardPage.waitForFunction(() =>
    document.querySelector('details[data-dashboard-card="featureManagerPanel"]')?.open === true &&
    document.querySelector('details[data-dashboard-card="connect-chatgpt"]')?.open === false
  );
  assert.equal(await cards.evaluateAll(all => all.filter(card => card.open).length), 1,
    "Quick navigation must preserve the single-open card rule.");
  assert.equal(await nav.locator('[aria-current="step"]').getAttribute("data-dashboard-nav"), "featureManagerPanel");
  assert.equal(await nav.locator(".dashboard-workflow-nav-counter").textContent(), "04 / 10");

  await dashboardPage.setViewportSize({ width: 390, height: 844 });
  const track = nav.locator(".dashboard-workflow-nav-track");
  assert.equal(await track.evaluate(element => element.scrollWidth > element.clientWidth), true,
    "The workflow navigation must remain horizontally scrollable on narrow screens.");
  assert.equal(await nav.locator('button[data-dashboard-nav="execution-history"]').isVisible(), true);

  const fixPipelineAvailability = await dashboardPage.evaluate(async () => {
    const panel = document.querySelector('details[data-dashboard-card="fixPipelinePanel"]');
    const shortcut = document.querySelector('.dashboard-workflow-nav button[data-dashboard-nav="fixPipelinePanel"]');
    panel.hidden = false;
    await new Promise(resolve => requestAnimationFrame(resolve));
    return { panelVisible: !panel.hidden, shortcutEnabled: !shortcut.disabled };
  });
  assert.deepEqual(fixPipelineAvailability, { panelVisible: true, shortcutEnabled: true },
    "The Fix Pipeline shortcut must activate automatically when its panel becomes available.");
});
