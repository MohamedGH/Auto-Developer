"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { chromium } = require("playwright");
const {
  getDefaultProfileDir,
  getFreePort,
  startDedicatedBrowser
} = require("./chatgpt-test-browser");

const ROOT = path.join(__dirname, "..");
const SERVER_FILE = path.join(ROOT, "src", "server.js");
const SERVER_DATA_DIR = path.join(os.tmpdir(), "auto-developer-chatgpt-e2e-" + process.pid);
const DIAGNOSTICS_DIR = process.env.RUNNER_TEMP
  ? path.join(process.env.RUNNER_TEMP, "auto-developer-chatgpt-e2e-diagnostics")
  : path.join(os.tmpdir(), "auto-developer-chatgpt-e2e-diagnostics-" + process.pid);
const SERVER_START_TIMEOUT_MS = 30000;
const CHATGPT_PAGE_READY_TIMEOUT_MS = 20000;
const CHATGPT_CHALLENGE_WAIT_MS = Number(process.env.AUTO_DEVELOPER_CHATGPT_CHALLENGE_WAIT_MS) ||
  (process.env.AUTO_DEVELOPER_CHATGPT_HEADLESS === "1" ? 5000 : 90000);
const CHATGPT_RUN_TIMEOUT_MS = 10 * 60 * 1000;
const CHATGPT_HOME_URL = "https://chatgpt.com/";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function parseUrl(value) {
  try { return new URL(String(value || "")); } catch { return null; }
}

function isChatGptHost(value) {
  const url = parseUrl(value);
  return Boolean(url && url.protocol === "https:" &&
    ["chatgpt.com", "chat.openai.com"].includes(url.hostname.toLowerCase()));
}

function normalizeConversationUrl(value) {
  const url = parseUrl(value);
  if (!url || !isChatGptHost(value)) return "";
  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/$/, "") || "/";
  return url.origin + url.pathname;
}

function isConversationRoute(value) {
  const url = parseUrl(value);
  return Boolean(url && /^\/c\/[^/]+/.test(url.pathname));
}

function watchChatGptPage(page, label) {
  const signals = { responses: [], requestFailures: [], consoleErrors: [], pageErrors: [] };
  const keepRecent = (list, entry) => {
    list.push(entry);
    if (list.length > 100) list.splice(0, list.length - 100);
  };
  page.on("response", response => {
    try {
      const url = new URL(response.url());
      if (url.hostname !== "chatgpt.com" && url.hostname !== "chat.openai.com") return;
      if (!/backend-api|conversation|auth|login|token|chat/i.test(url.pathname)) return;
      keepRecent(signals.responses, {
        at: new Date().toISOString(),
        method: response.request().method(),
        path: url.pathname.slice(0, 300),
        status: response.status()
      });
    } catch {}
  });
  page.on("requestfailed", request => {
    try {
      const url = new URL(request.url());
      if (url.hostname !== "chatgpt.com" && url.hostname !== "chat.openai.com") return;
      keepRecent(signals.requestFailures, {
        at: new Date().toISOString(),
        method: request.method(),
        path: url.pathname.slice(0, 300),
        error: String(request.failure() && request.failure().errorText || "request_failed").slice(0, 300)
      });
    } catch {}
  });
  page.on("console", message => {
    if (message.type() !== "error") return;
    keepRecent(signals.consoleErrors, String(message.text() || "").slice(0, 500));
  });
  page.on("pageerror", error => keepRecent(signals.pageErrors, String(error && error.message || error).slice(0, 500)));
  return { page, label, signals };
}

async function capturePageFailureDiagnostics(entry, diagnosticsDir) {
  const { page, label, signals } = entry;
  const details = { label, signals };
  if (!page || page.isClosed()) {
    details.closed = true;
    return details;
  }
  details.snapshot = await page.evaluate(() => {
    const visible = element => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
    };
    const texts = selector => Array.from(document.querySelectorAll(selector))
      .filter(visible)
      .slice(-5)
      .map(element => String(element.innerText || element.textContent || "").trim().slice(0, 2400));
    const composer = Array.from(document.querySelectorAll(
      '#prompt-textarea, [data-testid="prompt-textarea"], textarea[placeholder], textarea, [contenteditable="true"][role="textbox"]'
    )).find(visible);
    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      bodyText: String(document.body && document.body.innerText || "").slice(-10000),
      userMessages: texts('[data-message-author-role="user"]'),
      assistantMessages: texts('[data-message-author-role="assistant"]'),
      loginControls: Array.from(document.querySelectorAll('a,button,[role="button"],form'))
        .filter(visible)
        .filter(element => /log in|sign in|sign up|continue|connexion|inscription/i.test(
          String(element.innerText || element.textContent || "") + " " +
          String(element.getAttribute("aria-label") || "") + " " +
          String(element.getAttribute("action") || "")
        ))
        .slice(0, 20)
        .map(element => ({
          tag: element.tagName.toLowerCase(),
          role: element.getAttribute("role") || "",
          text: String(element.innerText || element.textContent || "").trim().slice(0, 300),
          ariaLabel: element.getAttribute("aria-label") || "",
          action: element.getAttribute("action") || ""
        })),
      composer: composer ? {
        tag: composer.tagName.toLowerCase(),
        placeholder: composer.getAttribute("placeholder") || "",
        ariaLabel: composer.getAttribute("aria-label") || "",
        value: "value" in composer ? String(composer.value || "").slice(0, 500) : String(composer.innerText || "").slice(0, 500),
        disabled: Boolean(composer.disabled)
      } : null,
      sendButtons: Array.from(document.querySelectorAll(
        '[data-testid="send-button"], button[aria-label*="Send" i], button[aria-label*="Envoyer" i]'
      )).filter(visible).slice(0, 5).map(element => ({
        ariaLabel: element.getAttribute("aria-label") || "",
        disabled: Boolean(element.disabled)
      })),
      stopButtons: Array.from(document.querySelectorAll(
        '[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="Arrêter" i]'
      )).filter(visible).length
    };
  }).catch(error => ({ snapshotError: String(error && error.message || error).slice(0, 500), url: page.url() }));
  const screenshotPath = path.join(diagnosticsDir, label.toLowerCase().replace(/[^a-z0-9]+/g, "-") + ".png");
  try {
    await page.screenshot({ path: screenshotPath, fullPage: false, timeout: 10000 });
    details.screenshot = screenshotPath;
  } catch (error) {
    details.screenshotError = String(error && error.message || error).slice(0, 400);
  }
  return details;
}

async function collectFailureDiagnostics(api, watchedPages, failure) {
  await fs.promises.rm(DIAGNOSTICS_DIR, { recursive: true, force: true }).catch(() => {});
  await fs.promises.mkdir(DIAGNOSTICS_DIR, { recursive: true });
  const result = {
    capturedAt: new Date().toISOString(),
    failure: String(failure && failure.stack || failure || "unknown_failure").slice(0, 5000),
    app: null,
    chatgpt: null,
    pages: []
  };
  if (api) {
    try {
      const state = await api.getState();
      result.app = {
        status: state.status,
        browserStatus: state.browserStatus,
        browserMode: state.browserMode,
        lastError: state.lastError,
        activeOperation: state.activeOperation ? {
          status: state.activeOperation.status,
          stage: state.activeOperation.stage,
          message: state.activeOperation.message,
          lastProgressAt: state.activeOperation.lastProgressAt
        } : null,
        queue: (state.queue || []).map(item => ({
          label: item.label || item.kind || "Prompt",
          status: item.status,
          error: item.error || null,
          responseLength: String(item.response || "").length,
          execution: item.execution ? {
            phase: item.execution.phase || null,
            completionMarker: item.execution.completionMarker || null,
            submittedAt: item.execution.submittedAt || null,
            responseReceivedAt: item.execution.responseReceivedAt || null
          } : null
        }))
      };
    } catch (error) {
      result.appError = String(error && error.message || error).slice(0, 500);
    }
    try {
      result.chatgpt = await api.getDiagnostics();
    } catch (error) {
      result.chatgptError = String(error && error.message || error).slice(0, 500);
    }
  }
  for (const entry of watchedPages) {
    result.pages.push(await capturePageFailureDiagnostics(entry, DIAGNOSTICS_DIR));
  }
  const filePath = path.join(DIAGNOSTICS_DIR, "diagnostics.json");
  await fs.promises.writeFile(filePath, JSON.stringify(result, null, 2) + "\n", "utf8");
  console.error("\nDIAGNOSTICS DU TEST CHATGPT RÉEL : " + filePath);
  console.error(JSON.stringify({
    failure: result.failure,
    app: result.app,
    chatgpt: result.chatgpt ? {
      capturedAt: result.chatgpt.capturedAt,
      appStatus: result.chatgpt.appStatus,
      lastError: result.chatgpt.lastError,
      task: result.chatgpt.task,
      operations: (result.chatgpt.operations || []).slice(0, 40),
      events: (result.chatgpt.events || []).slice(0, 30)
    } : null,
    pages: result.pages
  }, null, 2).slice(0, 24000));
}

async function waitForServer(origin, child) {
  const startedAt = Date.now();
  let lastError = null;
  while (Date.now() - startedAt < SERVER_START_TIMEOUT_MS) {
    if (child.exitCode !== null) {
      throw new Error("Auto Developer server exited during startup (code " + child.exitCode + ").");
    }
    try {
      const response = await fetch(origin + "/api/state");
      if (response.ok) return response.json();
    } catch (error) {
      lastError = error;
    }
    await sleep(250);
  }
  throw new Error("Auto Developer server did not start. " + (lastError ? lastError.message : ""));
}

async function inspectChatGptPage(page) {
  return page.evaluate(() => {
    const selectors = [
      "#prompt-textarea",
      '[data-testid="prompt-textarea"]',
      'main [contenteditable="true"][role="textbox"]',
      'textarea[placeholder]',
      "textarea"
    ];
    let composer = null;
    for (const selector of selectors) {
      const element = Array.from(document.querySelectorAll(selector)).find(candidate => {
        const style = window.getComputedStyle(candidate);
        const rect = candidate.getBoundingClientRect();
        return style.visibility !== "hidden" && style.display !== "none" &&
          rect.width > 0 && rect.height > 0 && !candidate.disabled;
      });
      if (element) {
        composer = {
          selector,
          tag: element.tagName.toLowerCase(),
          testId: element.getAttribute("data-testid") || "",
          ariaLabel: element.getAttribute("aria-label") || ""
        };
        break;
      }
    }

    const newChatSelectors = [
      'button[data-testid="create-new-chat-button"]',
      'a[data-testid="create-new-chat-button"]',
      'button[aria-label*="New chat" i]',
      'button[aria-label*="New conversation" i]',
      'button[aria-label*="Nouvelle discussion" i]',
      'button[aria-label*="Nouveau chat" i]',
      'a[aria-label*="New chat" i]',
      'a[aria-label*="Nouvelle discussion" i]'
    ];
    const newChatAction = newChatSelectors.find(selector =>
      Array.from(document.querySelectorAll(selector)).some(element => {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.visibility !== "hidden" && style.display !== "none" &&
          rect.width > 0 && rect.height > 0;
      })
    ) || null;

    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      composer,
      newChatAction,
      bodyText: String(document.body && document.body.innerText || "").trim().slice(0, 1600),
      loginFormVisible: Boolean(document.querySelector('input[type="password"], form[action*="login"], form[action*="auth"]')),
      siteChallenge: /just a moment|checking your browser|verify you are human|security verification/i.test(
        String(document.title || "") + " " + String(document.body && document.body.innerText || "")
      ) || Boolean(document.querySelector(
        "#challenge-form, #cf-challenge-running, iframe[src*='challenges.cloudflare.com'], [data-testid*='challenge']"
      ))
    };
  });
}

async function waitForComposer(page, timeoutMs = CHATGPT_PAGE_READY_TIMEOUT_MS) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (page.isClosed()) return false;
    const snapshot = await inspectChatGptPage(page).catch(() => null);
    if (snapshot && snapshot.composer && isChatGptHost(snapshot.url)) return true;
    await sleep(500);
  }
  return false;
}

async function clickNewChatIfAvailable(page) {
  const names = [
    /new chat/i,
    /new conversation/i,
    /nouveau chat/i,
    /nouvelle discussion/i
  ];
  for (const name of names) {
    for (const role of ["button", "link"]) {
      const locator = page.getByRole(role, { name }).first();
      const count = await locator.count().catch(() => 0);
      if (count && await locator.isVisible().catch(() => false)) {
        await locator.click({ timeout: 5000 }).catch(() => {});
        await sleep(1200);
        const afterClick = await inspectChatGptPage(page).catch(() => null);
        if (afterClick && (afterClick.composer || !isConversationRoute(afterClick.url))) return true;
      }
    }
  }

  const selectors = [
    'button[data-testid="create-new-chat-button"]',
    'a[data-testid="create-new-chat-button"]',
    'button[aria-label*="New chat" i]',
    'button[aria-label*="Nouvelle discussion" i]'
  ];
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if (await locator.count().catch(() => 0) && await locator.isVisible().catch(() => false)) {
      await locator.click({ timeout: 5000 }).catch(() => {});
      await sleep(1200);
      return true;
    }
  }
  return false;
}

async function openOrCreateNewConversation(page, label) {
  if (!isChatGptHost(page.url())) {
    await page.goto(CHATGPT_HOME_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
  } else {
    await page.waitForLoadState("domcontentloaded", { timeout: 15000 }).catch(() => {});
  }

  await sleep(2500);
  let snapshot = await inspectChatGptPage(page);
  console.log("\n[" + label + "] Page d'arrivée ChatGPT : " + JSON.stringify({
    url: snapshot.url,
    title: snapshot.title,
    readyState: snapshot.readyState,
    composerVisible: Boolean(snapshot.composer),
    newChatAction: snapshot.newChatAction,
    loginFormVisible: snapshot.loginFormVisible,
    siteChallenge: Boolean(snapshot.siteChallenge),
    bodyPreview: snapshot.bodyText.slice(0, 500)
  }));

  if (!isChatGptHost(snapshot.url)) {
    console.log("[" + label + "] ChatGPT a redirigé vers une autre page : " + snapshot.url);
    return { ready: false, snapshot, reason: "redirected_away_from_chatgpt", newChatRequested: false };
  }

  if (snapshot.siteChallenge) {
    await waitForComposer(page, CHATGPT_CHALLENGE_WAIT_MS);
    snapshot = await inspectChatGptPage(page);
    if (snapshot.siteChallenge && !snapshot.composer) {
      console.log("[" + label + "] Protection anti-robot détectée : la page ChatGPT n'a pas rendu son interface.");
      return { ready: false, snapshot, reason: "site_anti_bot_challenge", siteChallenge: true, newChatRequested: false };
    }
  }

  let newChatRequested = false;
  if (isConversationRoute(snapshot.url)) {
    console.log("[" + label + "] Une conversation existante est ouverte ; ouverture d'une nouvelle conversation.");
    newChatRequested = await clickNewChatIfAvailable(page);
    await sleep(1000);
    snapshot = await inspectChatGptPage(page);
    if (isConversationRoute(snapshot.url)) {
      console.log("[" + label + "] Le contrôle Nouvelle discussion n'a pas changé l'URL ; retour à la page d'accueil ChatGPT.");
      await page.goto(CHATGPT_HOME_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
      await sleep(2000);
      snapshot = await inspectChatGptPage(page);
    }
  }

  if (!snapshot.composer) {
    newChatRequested = (await clickNewChatIfAvailable(page)) || newChatRequested;
    const ready = await waitForComposer(page);
    snapshot = await inspectChatGptPage(page).catch(() => snapshot);
    if (!ready && isChatGptHost(snapshot.url) && !isConversationRoute(snapshot.url)) {
      // The ChatGPT home route is itself the new-chat surface on current deployments.
      await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
      await waitForComposer(page, 5000);
      snapshot = await inspectChatGptPage(page).catch(() => snapshot);
    }
  }

  const ready = Boolean(snapshot.composer && isChatGptHost(snapshot.url));
  console.log("[" + label + "] Résultat navigation : " + JSON.stringify({
    url: snapshot.url,
    conversationRoute: isConversationRoute(snapshot.url),
    composerVisible: Boolean(snapshot.composer),
    composer: snapshot.composer,
    loginFormVisible: snapshot.loginFormVisible,
    siteChallenge: Boolean(snapshot.siteChallenge),
    newChatRequested,
    bodyPreview: snapshot.bodyText.slice(0, 500)
  }));
  return {
    ready,
    snapshot,
    siteChallenge: Boolean(snapshot.siteChallenge),
    newChatRequested,
    reason: ready ? null : snapshot.siteChallenge ? "site_anti_bot_challenge" : "composer_not_available_on_landed_page"
  };
}

async function createApiClient(origin) {
  const initial = await fetch(origin + "/api/state");
  if (!initial.ok) throw new Error("Impossible de lire l'état initial du serveur Auto Developer.");
  const initialState = await initial.json();
  if (!initialState.sessionToken) throw new Error("Le serveur n'a pas fourni le jeton local de session.");
  const token = initialState.sessionToken;

  async function request(route, body) {
    const response = await fetch(origin + route, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Auto-Developer-Token": token
      },
      body: JSON.stringify(body || {})
    });
    const text = await response.text();
    let result = {};
    try { result = text ? JSON.parse(text) : {}; } catch {}
    if (!response.ok) {
      throw new Error(route + " a répondu HTTP " + response.status + " : " + (result.error || text || "erreur inconnue"));
    }
    return result;
  }

  return {
    request,
    getState: async () => {
      const response = await fetch(origin + "/api/state");
      if (!response.ok) throw new Error("Lecture de l'état Auto Developer impossible : HTTP " + response.status);
      return response.json();
    },
    getDiagnostics: async () => {
      const response = await fetch(origin + "/api/diagnostics/chatgpt?full=1", {
        headers: { "X-Auto-Developer-Token": token }
      });
      const text = await response.text();
      let result = {};
      try { result = text ? JSON.parse(text) : {}; } catch {}
      if (!response.ok) throw new Error("Lecture des diagnostics ChatGPT impossible : HTTP " + response.status + " " + (result.error || text));
      return result;
    }
  };
}

async function getLiveTabs(api, endpoint) {
  const result = await api.request("/api/browser/tabs", { endpoint });
  if (!Array.isArray(result.tabs)) throw new Error("Le serveur n'a pas retourné la liste réelle des onglets Chromium.");
  return result.tabs;
}

async function setE2ETabIdentity(page, identity) {
  if (!page || page.isClosed()) throw new Error("Impossible d'identifier un onglet ChatGPT fermé.");
  return page.evaluate(value => {
    const current = new URL(location.href);
    current.searchParams.set("auto_developer_e2e_tab", value);
    history.replaceState(history.state, "", current.pathname + current.search + current.hash);
    return location.href;
  }, String(identity));
}

function findTabForPage(tabs, page) {
  const expectedUrl = page.url();
  const matches = tabs.filter(tab => String(tab.url || "") === expectedUrl);
  if (matches.length !== 1) {
    throw new Error("Impossible d'identifier exactement l'onglet Chromium par son URL unique : " +
      expectedUrl + " (correspondances : " + matches.length + "). Les onglets doivent être marqués avant leur sélection.");
  }
  return matches[0];
}

async function waitForSingleQueue(api, label) {
  const startedAt = Date.now();
  let lastProgressAt = 0;
  while (Date.now() - startedAt < CHATGPT_RUN_TIMEOUT_MS) {
    const state = await api.getState();
    const item = state.queue && state.queue[0];
    if (item && ["error", "needs_review"].includes(item.status)) {
      throw new Error(label + " a échoué : " + (item.error || state.lastError || "erreur inconnue"));
    }
    if (item && item.status === "completed" && state.status === "completed") {
      if (!String(item.response || "").trim()) throw new Error(label + " est terminé mais aucune réponse n'a été enregistrée.");
      return item.response;
    }
    if (Date.now() - lastProgressAt >= 15000) {
      lastProgressAt = Date.now();
      console.log("[" + label + "] attente de réponse réelle : " + JSON.stringify({
        elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
        appStatus: state.status,
        promptStatus: item && item.status || "not_available",
        stage: state.activeOperation && state.activeOperation.stage || null,
        progress: state.activeOperation && state.activeOperation.message || null
      }));
    }
    await sleep(1000);
  }
  const state = await api.getState();
  throw new Error("Délai dépassé pour " + label + ". État : " + JSON.stringify({
    status: state.status,
    lastError: state.lastError,
    queue: (state.queue || []).map(item => ({ status: item.status, error: item.error }))
  }));
}

async function runBootstrapPrompt(api, endpoint, page, label, marker, tabIdentity) {
  const tabs = await getLiveTabs(api, endpoint);
  const selected = findTabForPage(tabs, page);
  await api.request("/api/browser/attach", {
    endpoint,
    contextIndex: selected.contextIndex,
    pageIndex: selected.pageIndex
  });
  await api.request("/api/queue", {
    prompts: [
      "Ta réponse doit comporter exactement deux lignes. Première ligne exactement : " + marker +
      ". Deuxième ligne exactement : le marqueur AUTO_DEV_DONE fourni dans le protocole de fin qui suit. N'ajoute aucune autre ligne. Test automatisé sans donnée personnelle."
    ]
  });
  await api.request("/api/start", {});
  const response = await waitForSingleQueue(api, label);
  if (!response.includes(marker)) {
    throw new Error(label + " : la réponse reçue ne contient pas le marqueur attendu " + marker + ". Réponse : " + response.slice(0, 1000));
  }
  const conversationUrl = normalizeConversationUrl(page.url());
  await setE2ETabIdentity(page, tabIdentity);
  await api.request("/api/browser/close", {});
  return conversationUrl;
}

async function waitForParallelCompletion(api) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < CHATGPT_RUN_TIMEOUT_MS) {
    const state = await api.getState();
    const run = state.parallelRun;
    if (run && ["error", "interrupted", "stopped"].includes(run.status)) {
      throw new Error("L'exécution parallèle réelle s'est terminée avec le statut " + run.status + " : " +
        (state.lastError || run.lastError || (run.workers || []).map(worker => worker.lastError).filter(Boolean).join(" | ")));
    }
    if (run && run.status === "completed" && (state.queue || []).length === 2 &&
        state.queue.every(item => item.status === "completed" && String(item.response || "").trim())) {
      return state;
    }
    await sleep(1000);
  }
  const state = await api.getState();
  throw new Error("Délai dépassé pour les deux conversations parallèles. État : " + JSON.stringify({
    status: state.status,
    parallelRun: state.parallelRun && {
      status: state.parallelRun.status,
      workers: (state.parallelRun.workers || []).map(worker => ({ status: worker.status, lastError: worker.lastError }))
    },
    queue: (state.queue || []).map(item => ({ status: item.status, error: item.error }))
  }));
}

async function main() {
  let serverProcess = null;
  let browserProcess = null;
  let cdpBrowser = null;
  let api = null;
  let origin = null;
  let serverDataCreated = false;
  let failure = null;
  const watchedPages = [];

  try {
    await fs.promises.mkdir(SERVER_DATA_DIR, { recursive: true });
    serverDataCreated = true;
    const serverPort = await getFreePort();
    origin = "http://127.0.0.1:" + serverPort;
    serverProcess = spawn(process.execPath, [SERVER_FILE], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(serverPort),
        AUTO_DEVELOPER_DATA_DIR: SERVER_DATA_DIR
      },
      stdio: "inherit",
      windowsHide: true
    });
    await waitForServer(origin, serverProcess);
    api = await createApiClient(origin);

    const profileDir = path.resolve(process.env.AUTO_DEVELOPER_CHATGPT_PROFILE || getDefaultProfileDir());
    const cdpPort = Number(process.env.AUTO_DEVELOPER_TEST_CDP_PORT) || await getFreePort();
    const headless = process.env.AUTO_DEVELOPER_CHATGPT_HEADLESS === "1";
    console.log("Profil Chromium dédié : " + profileDir);
    console.log("Aucune connexion préalable n'est exigée : le test inspecte d'abord la page réellement ouverte par ChatGPT.");
    browserProcess = await startDedicatedBrowser({
      profileDir,
      port: cdpPort,
      headless,
      initialUrl: CHATGPT_HOME_URL
    });
    cdpBrowser = await chromium.connectOverCDP(browserProcess.endpoint, { timeout: 30000 });
    const contexts = cdpBrowser.contexts();
    if (!contexts.length) throw new Error("Le navigateur de test n'a exposé aucun contexte Chromium.");
    const context = contexts[0];
    let firstPage = context.pages().find(page => isChatGptHost(page.url()));
    if (!firstPage) firstPage = await context.newPage();
    watchedPages.push(watchChatGptPage(firstPage, "Conversation A"));
    if (!isChatGptHost(firstPage.url())) {
      await firstPage.goto(CHATGPT_HOME_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    }

    const firstPreparation = await openOrCreateNewConversation(firstPage, "Conversation A");
    const secondPage = await context.newPage();
    watchedPages.push(watchChatGptPage(secondPage, "Conversation B"));
    await secondPage.goto(CHATGPT_HOME_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    const secondPreparation = await openOrCreateNewConversation(secondPage, "Conversation B");
    await setE2ETabIdentity(firstPage, "conversation-a");
    await setE2ETabIdentity(secondPage, "conversation-b");

    console.log("\nÉtape 1/3 : vérification réelle de l'ouverture de ChatGPT et de la création de conversations.");
    const tabsAfterNavigation = await getLiveTabs(api, browserProcess.endpoint);
    const firstTabAfterNavigation = findTabForPage(tabsAfterNavigation, firstPage);
    const secondTabAfterNavigation = findTabForPage(tabsAfterNavigation, secondPage);
    if (firstTabAfterNavigation.contextIndex === secondTabAfterNavigation.contextIndex &&
        firstTabAfterNavigation.pageIndex === secondTabAfterNavigation.pageIndex) {
      throw new Error("Les deux fenêtres Playwright pointent vers le même onglet Chromium.");
    }
    console.log("PASS : le vrai serveur Auto Developer détecte les deux pages ChatGPT ouvertes.");
    console.log("Page A : " + firstPreparation.snapshot.url);
    console.log("Page B : " + secondPreparation.snapshot.url);

    if (process.argv.includes("--navigation-only")) {
      const blockedByChallenge = Boolean(firstPreparation.siteChallenge || secondPreparation.siteChallenge);
      if (blockedByChallenge) {
        console.log("\nBLOCAGE EXTERNE DÉTECTÉ : ChatGPT a servi une page de vérification anti-robot ; l'application de conversation et le bouton Nouvelle discussion ne sont pas rendus.");
      } else {
        console.log("\nINSPECTION DE NAVIGATION TERMINÉE : la page d'arrivée réelle de ChatGPT a été inspectée.");
      }
      console.log("Conversation A : " + JSON.stringify({
        url: firstPreparation.snapshot.url,
        title: firstPreparation.snapshot.title,
        composerVisible: firstPreparation.ready,
        newChatRequested: Boolean(firstPreparation.newChatRequested),
        siteChallenge: Boolean(firstPreparation.siteChallenge)
      }));
      console.log("Conversation B : " + JSON.stringify({
        url: secondPreparation.snapshot.url,
        title: secondPreparation.snapshot.title,
        composerVisible: secondPreparation.ready,
        newChatRequested: Boolean(secondPreparation.newChatRequested),
        siteChallenge: Boolean(secondPreparation.siteChallenge)
      }));
      return;
    }

    if (!firstPreparation.ready || !secondPreparation.ready) {
      const unavailable = [
        !firstPreparation.ready ? { page: "A", ...firstPreparation.snapshot } : null,
        !secondPreparation.ready ? { page: "B", ...secondPreparation.snapshot } : null
      ].filter(Boolean);
      throw new Error(
        "ChatGPT a bien été ouvert et la page d'arrivée a été inspectée, mais au moins une des deux pages ne présente pas de champ de message utilisable. " +
        "Aucune session n'a été exigée au démarrage ; le test d'envoi s'arrête parce que le contrôle d'envoi n'est pas présent. Pages observées : " +
        JSON.stringify(unavailable)
      );
    }

    console.log("\nÉtape 2/3 : vérification réelle de l'envoi et de la lecture dans les deux conversations.");
    const firstUrl = await runBootstrapPrompt(api, browserProcess.endpoint, firstPage, "Initialisation conversation A", "AUTO_DEV_PROFILE_BOOTSTRAP_A", "conversation-a");
    console.log("Conversation A créée : " + firstUrl);
    const secondUrl = await runBootstrapPrompt(api, browserProcess.endpoint, secondPage, "Initialisation conversation B", "AUTO_DEV_PROFILE_BOOTSTRAP_B", "conversation-b");
    console.log("Conversation B créée : " + secondUrl);
    if (!firstUrl || !secondUrl || firstUrl === secondUrl) {
      throw new Error("Les deux onglets ne correspondent pas à deux conversations ChatGPT distinctes.");
    }

    console.log("\nÉtape 3/3 : lancement des prompts simultanés via /api/parallel/start.");
    const tabs = await getLiveTabs(api, browserProcess.endpoint);
    const firstTab = findTabForPage(tabs, firstPage);
    const secondTab = findTabForPage(tabs, secondPage);
    await api.request("/api/browser/attach", {
      endpoint: browserProcess.endpoint,
      contextIndex: firstTab.contextIndex,
      pageIndex: firstTab.pageIndex
    });
    await api.request("/api/queue", {
      prompts: [
        "Ta réponse doit comporter exactement deux lignes. Première ligne exactement : AUTO_DEV_PARALLEL_ALPHA. Deuxième ligne exactement : le marqueur AUTO_DEV_DONE fourni dans le protocole de fin qui suit. Aucune autre ligne. Test automatisé sans donnée personnelle.",
        "Ta réponse doit comporter exactement deux lignes. Première ligne exactement : AUTO_DEV_PARALLEL_BETA. Deuxième ligne exactement : le marqueur AUTO_DEV_DONE fourni dans le protocole de fin qui suit. Aucune autre ligne. Test automatisé sans donnée personnelle."
      ]
    });
    await api.request("/api/parallel/start", {
      tabs: [
        { contextIndex: firstTab.contextIndex, pageIndex: firstTab.pageIndex, expectedUrl: firstTab.url },
        { contextIndex: secondTab.contextIndex, pageIndex: secondTab.pageIndex, expectedUrl: secondTab.url }
      ]
    });

    const finalState = await waitForParallelCompletion(api);
    const responses = finalState.queue.map(item => String(item.response || ""));
    if (!responses[0].includes("AUTO_DEV_PARALLEL_ALPHA")) {
      throw new Error("Conversation A : la réponse reçue ne contient pas AUTO_DEV_PARALLEL_ALPHA.");
    }
    if (!responses[1].includes("AUTO_DEV_PARALLEL_BETA")) {
      throw new Error("Conversation B : la réponse reçue ne contient pas AUTO_DEV_PARALLEL_BETA.");
    }

    console.log("\nSUCCÈS : le vrai serveur Auto Developer a envoyé deux prompts dans deux conversations ChatGPT réelles et a enregistré les deux réponses.");
    console.log("Profil Chromium : " + profileDir);
    console.log("Conversations : " + firstUrl + " | " + secondUrl);
    console.log("Résultats : " + finalState.queue.map(item => item.status).join(", "));
  } catch (error) {
    failure = error;
    await collectFailureDiagnostics(api, watchedPages, failure).catch(diagnosticError => {
      console.error("Impossible de collecter les diagnostics E2E : " + String(diagnosticError && diagnosticError.message || diagnosticError));
    });
  } finally {
    if (api && origin) {
      try {
        const state = await api.getState();
        if (["running", "paused", "stopping"].includes(state.status)) await api.request("/api/stop", {});
      } catch {}
      try { await api.request("/api/browser/close", {}); } catch {}
    }
    if (cdpBrowser) {
      try { await cdpBrowser.close(); } catch {}
    }
    if (browserProcess) await browserProcess.close().catch(() => {});
    if (serverProcess && serverProcess.exitCode === null) {
      serverProcess.kill("SIGTERM");
      await Promise.race([
        new Promise(resolve => serverProcess.once("exit", resolve)),
        sleep(5000)
      ]);
      if (serverProcess.exitCode === null) serverProcess.kill("SIGKILL");
    }
    if (serverDataCreated) await fs.promises.rm(SERVER_DATA_DIR, { recursive: true, force: true }).catch(() => {});
  }

  if (failure) {
    console.error("\nÉCHEC DU TEST CHATGPT RÉEL :", failure && failure.stack || String(failure));
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(error && error.stack || String(error));
  process.exitCode = 1;
});
