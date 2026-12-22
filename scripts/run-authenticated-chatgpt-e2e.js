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
const SERVER_START_TIMEOUT_MS = 30000;
const CHATGPT_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const CHATGPT_RUN_TIMEOUT_MS = 10 * 60 * 1000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function normalizeConversationUrl(value) {
  try {
    const url = new URL(String(value || ""));
    url.search = "";
    url.hash = "";
    url.pathname = url.pathname.replace(/\/$/, "") || "/";
    return url.origin + url.pathname;
  } catch {
    return "";
  }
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

async function waitForChatGptComposer(page, label) {
  console.log("Ouverture de " + label + " : " + page.url());
  console.log("Sur la première utilisation, connecte-toi manuellement dans la fenêtre Chromium dédiée. Cette session sera conservée dans son profil isolé.");
  await page.waitForFunction(() => {
    const selectors = [
      "#prompt-textarea",
      '[data-testid="prompt-textarea"]',
      'main [contenteditable="true"][role="textbox"]',
      'textarea[placeholder]',
      "textarea"
    ];
    return selectors.some(selector => Array.from(document.querySelectorAll(selector)).some(element => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
    }));
  }, null, { timeout: CHATGPT_LOGIN_TIMEOUT_MS });
  if (!/^https:\/\/(chatgpt\.com|chat\.openai\.com)\//i.test(page.url() + "/")) {
    throw new Error(label + " n'est pas resté sur un domaine ChatGPT HTTPS après la connexion.");
  }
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
    }
  };
}

async function getLiveTabs(api, endpoint) {
  const result = await api.request("/api/browser/tabs", { endpoint });
  if (!Array.isArray(result.tabs)) throw new Error("Le serveur n'a pas retourné la liste réelle des onglets Chromium.");
  return result.tabs;
}

function findTabForPage(tabs, page) {
  const expected = normalizeConversationUrl(page.url());
  const matches = tabs.filter(tab => normalizeConversationUrl(tab.url) === expected);
  if (matches.length !== 1) {
    throw new Error("Impossible d'identifier exactement l'onglet Chromium pour " + page.url() + " (correspondances : " + matches.length + ").");
  }
  return matches[0];
}

async function waitForSingleQueue(api, label) {
  const startedAt = Date.now();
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
    await sleep(1000);
  }
  const state = await api.getState();
  throw new Error("Délai dépassé pour " + label + ". État : " + JSON.stringify({
    status: state.status,
    lastError: state.lastError,
    queue: (state.queue || []).map(item => ({ status: item.status, error: item.error }))
  }));
}

async function runBootstrapPrompt(api, endpoint, page, label, marker) {
  const tabs = await getLiveTabs(api, endpoint);
  const selected = findTabForPage(tabs, page);
  await api.request("/api/browser/attach", {
    endpoint,
    contextIndex: selected.contextIndex,
    pageIndex: selected.pageIndex
  });
  await api.request("/api/queue", {
    prompts: ["Réponds uniquement par le texte exact " + marker + ". C'est un test automatisé sans donnée personnelle."]
  });
  await api.request("/api/start", {});
  const response = await waitForSingleQueue(api, label);
  if (!response.includes(marker)) {
    throw new Error(label + " : la réponse réelle ne contient pas le marqueur attendu " + marker + ". Réponse reçue : " + response.slice(0, 1000));
  }
  await api.request("/api/browser/close", {});
  return normalizeConversationUrl(page.url());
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
  let serverPort = null;
  let origin = null;
  let serverDataCreated = false;
  let failure = null;

  try {
    await fs.promises.mkdir(SERVER_DATA_DIR, { recursive: true });
    serverDataCreated = true;
    serverPort = await getFreePort();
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
    console.log("Profil Chromium dédié : " + profileDir);
    console.log("Ce profil est distinct de Chrome personnel et conserve sa propre session entre les exécutions.");
    browserProcess = await startDedicatedBrowser({
      profileDir,
      port: cdpPort,
      headless: false,
      initialUrl: "https://chatgpt.com/"
    });
    cdpBrowser = await chromium.connectOverCDP(browserProcess.endpoint, { timeout: 30000 });
    const contexts = cdpBrowser.contexts();
    if (!contexts.length) throw new Error("Le navigateur de test n'a exposé aucun contexte Chromium.");
    const context = contexts[0];
    let firstPage = context.pages().find(page => /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//i.test(page.url() + "/"));
    if (!firstPage) firstPage = await context.newPage();
    if (!/^https:\/\/(chatgpt\.com|chat\.openai\.com)\//i.test(firstPage.url() + "/")) {
      await firstPage.goto("https://chatgpt.com/", { waitUntil: "domcontentloaded", timeout: 60000 });
    }
    await waitForChatGptComposer(firstPage, "Conversation A");

    const secondPage = await context.newPage();
    await secondPage.goto("https://chatgpt.com/", { waitUntil: "domcontentloaded", timeout: 60000 });
    await waitForChatGptComposer(secondPage, "Conversation B");

    console.log("Étape 1/3 : vérification réelle de l'envoi et de la lecture dans la conversation A.");
    const firstUrl = await runBootstrapPrompt(api, browserProcess.endpoint, firstPage, "Initialisation conversation A", "AUTO_DEV_PROFILE_BOOTSTRAP_A");
    console.log("Conversation A créée : " + firstUrl);

    console.log("Étape 2/3 : vérification réelle de l'envoi et de la lecture dans la conversation B.");
    const secondUrl = await runBootstrapPrompt(api, browserProcess.endpoint, secondPage, "Initialisation conversation B", "AUTO_DEV_PROFILE_BOOTSTRAP_B");
    console.log("Conversation B créée : " + secondUrl);
    if (!firstUrl || !secondUrl || firstUrl === secondUrl) {
      throw new Error("Les deux onglets ne correspondent pas à deux conversations ChatGPT distinctes.");
    }

    console.log("Étape 3/3 : lancement des prompts simultanés via /api/parallel/start.");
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
        "Réponds uniquement par le texte exact AUTO_DEV_PARALLEL_ALPHA. N'ajoute aucun autre texte.",
        "Réponds uniquement par le texte exact AUTO_DEV_PARALLEL_BETA. N'ajoute aucun autre texte."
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
      throw new Error("Conversation A : la réponse réelle ne contient pas AUTO_DEV_PARALLEL_ALPHA.");
    }
    if (!responses[1].includes("AUTO_DEV_PARALLEL_BETA")) {
      throw new Error("Conversation B : la réponse réelle ne contient pas AUTO_DEV_PARALLEL_BETA.");
    }

    console.log("\nSUCCÈS : le vrai serveur Auto Developer a envoyé deux prompts en parallèle dans deux conversations ChatGPT authentifiées et a enregistré les deux réponses.");
    console.log("Profil utilisé : " + profileDir);
    console.log("Conversations : " + firstUrl + " | " + secondUrl);
    console.log("Résultats : " + finalState.queue.map(item => item.status).join(", "));
  } catch (error) {
    failure = error;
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
