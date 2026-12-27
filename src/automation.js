const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright");
const { parseStructuredFindings } = require("./analysis");
const { extractUnifiedPatch } = require("./fix-pipeline");
const { extractGithubPushReceipt } = require("./features");
const { getFeatureResumeAction, isFeatureCiCheckpointPhase } = require("./feature-resume");
const { shouldAcceptStableResponse, createCompletionMarker, buildPromptWithCompletionMarker, findCompletionInCandidates } = require("./response-completion");
const { normalizeChatConversationUrl } = require("./chatgpt-url");

function normalizeCdpEndpoint(value) {
  const input = String(value || "").trim();
  if (!input) throw new Error("Enter remote-debugging://chrome, remote-debugging://msedge, or a local CDP endpoint such as http://127.0.0.1:9222.");

  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error("The browser endpoint is invalid. Use remote-debugging://chrome, remote-debugging://msedge, or http://127.0.0.1:9222.");
  }

  if (url.protocol === "remote-debugging:") {
    const channel = url.hostname.toLowerCase();
    const supportedChannels = [
      "chrome", "chrome-beta", "chrome-dev", "chrome-canary",
      "msedge", "msedge-beta", "msedge-dev", "msedge-canary"
    ];
    if (!supportedChannels.includes(channel)) {
      throw new Error("Unsupported remote-debugging browser. Use Chrome or Microsoft Edge (stable, beta, dev, or canary).");
    }
    if (url.username || url.password || url.port || (url.pathname && url.pathname !== "/") || url.search || url.hash) {
      throw new Error("Use only a browser channel URL, for example remote-debugging://chrome or remote-debugging://msedge.");
    }
    return "remote-debugging://" + channel;
  }

  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) {
    throw new Error("The browser endpoint must use HTTP, WebSocket, or a supported remote-debugging channel.");
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname.toLowerCase())) {
    throw new Error("For security, Auto Developer only connects to a browser debugging endpoint on this computer.");
  }
  if (url.username || url.password) {
    throw new Error("Do not put credentials in the browser endpoint.");
  }
  url.hash = "";
  return url.href.replace(/\/$/, "");
}

function normalizeExtensionChannel(channel) {
  const value = String(channel || "chrome").trim().toLowerCase();
  if (!["chrome", "msedge", "chromium", "chrome-beta", "msedge-beta"].includes(value)) {
    throw new Error("Choose a supported Chromium browser: Chrome, Edge, or Chromium.");
  }
  return value;
}

function normalizeExtensionProfileDirectory(profileDirectory) {
  const value = String(profileDirectory || "Default").trim() || "Default";
  if (value === "." || value === ".." || /[\\\/:*?"<>|]/.test(value) || /[\u0000-\u001f]/.test(value)) {
    throw new Error("Enter only the Chrome profile folder name shown at chrome://version, for example Default or Profile 1.");
  }
  if (value.length > 80) {
    throw new Error("The browser profile folder name must not exceed 80 characters.");
  }
  return value;
}

async function readBrowserTabs(browser) {
  const tabs = [];
  const contexts = browser.contexts();
  for (let contextIndex = 0; contextIndex < contexts.length; contextIndex++) {
    const pages = contexts[contextIndex].pages();
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
      const page = pages[pageIndex];
      if (page.isClosed()) continue;
      const url = page.url();
      if (/^(chrome|edge)-extension:|^devtools:/i.test(url)) continue;
      tabs.push({ contextIndex, pageIndex, title: await page.title().catch(() => ""), url });
    }
  }
  return tabs;
}

function selectBrowserPage(browser, contextIndex, pageIndex) {
  if (!Number.isInteger(contextIndex) || contextIndex < 0 ||
      !Number.isInteger(pageIndex) || pageIndex < 0) {
    throw new Error("Select a valid browser window and tab.");
  }
  const contexts = browser.contexts();
  const context = contexts[contextIndex];
  if (!context) throw new Error("The selected browser window is no longer available. Find tabs again.");
  const pages = context.pages();
  const page = pages[pageIndex];
  if (!page || page.isClosed()) throw new Error("The selected tab is no longer available. Find tabs again.");
  return { context, page };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class AutomationRunner {
  constructor({ state, persist, log, browserType = chromium, onFeaturePushed = null }) {
    this.browserType = browserType;
    this.browser = null;
    this.connectionMode = null;
    this.browserEndpoint = null;
    this.state = state;
    this.persist = persist;
    this.log = log;
    this.onFeaturePushed = onFeaturePushed;
    this.stopRequested = false;
    this.pauseRequested = false;
    this.pauseWaiters = [];
    this.context = null;
    this.page = null;
    this.userDataDir = path.join(__dirname, "..", "browser-profile");
    this.browserReady = false;
    this.managedParallelPages = new Set();
    this.managedNewConversationPages = new WeakSet();
  }

  beginRun() {
    this.stopRequested = false;
    this.pauseRequested = false;
    for (const resolve of this.pauseWaiters.splice(0)) resolve();
    this.lastProgressAt = Date.now();
  }

  configureContext(context, page) {
    if (context && typeof context.setDefaultTimeout === "function") context.setDefaultTimeout(10000);
    if (context && typeof context.setDefaultNavigationTimeout === "function") context.setDefaultNavigationTimeout(30000);
    if (page && typeof page.setDefaultTimeout === "function") page.setDefaultTimeout(10000);
    if (page && typeof page.setDefaultNavigationTimeout === "function") page.setDefaultNavigationTimeout(30000);
  }

  reportProgress(stage, message) {
    const now = Date.now();
    this.lastProgressAt = now;
    const operation = this.state.activeOperation;
    if (!operation || operation.status !== "running") return;
    operation.stage = stage;
    operation.message = message;
    operation.lastProgressAt = new Date(now).toISOString();
    if (!this.lastProgressPersistAt || now - this.lastProgressPersistAt >= 4000) {
      this.lastProgressPersistAt = now;
      this.persist();
    }
  }

  async traceOperation(group, step, label, execute, details = {}) {
    const operationId = require("crypto").randomUUID();
    const startedAt = Date.now();
    const base = { type: "debug_operation", operationId, group, step, label };
    this.log({ ...base, phase: "started", status: "running", details });
    try {
      const result = await execute();
      const resultDetails = {};
      if (typeof result === "string") resultDetails.responseLength = result.length;
      else if (Array.isArray(result)) {
        resultDetails.resultCount = result.length;
        resultDetails.tabs = result.slice(0, 30).map(tab => ({
          contextIndex: tab.contextIndex, pageIndex: tab.pageIndex,
          title: String(tab.title || "").slice(0, 180), url: String(tab.url || "").slice(0, 500)
        }));
      }
      else if (result && typeof result === "object") {
        if (typeof result.url === "string") resultDetails.url = result.url;
        if (typeof result.title === "string") resultDetails.title = result.title;
      }
      if (this.lastComposerProbe && group === "composer") resultDetails.composerProbe = this.lastComposerProbe;
      this.log({ ...base, phase: "finished", status: "completed", durationMs: Date.now() - startedAt, details: { ...details, ...resultDetails } });
      return result;
    } catch (error) {
      this.log({ ...base, phase: "failed", status: "failed", durationMs: Date.now() - startedAt, details, error: String(error && error.message || error).slice(0, 1200) });
      throw error;
    }
  }

  watchBrowserConnection(browser) {
    browser.on("disconnected", () => {
      if (this.browser !== browser) return;
      this.browser = null;
      this.context = null;
      this.page = null;
      this.connectionMode = null;
      this.browserEndpoint = null;
      this.browserReady = false;
      this.state.browserStatus = "closed";
      this.state.browserMode = null;
      this.persist();
      this.log({ type: "browser_disconnected" });
    });
  }

    async openBrowserExtension(channel, profileDirectory = "Default") {
    return this.traceOperation("browser", "connect_extension", "Connexion via Playwright Extension", () => this.openBrowserExtensionInternal(channel, profileDirectory), { channel, profileDirectory });
  }

  async openBrowserExtensionInternal(channel, profileDirectory = "Default") {
    if (this.browser || this.context) {
      throw new Error("A browser session is already connected. Disconnect it before connecting another profile.");
    }
    const selectedChannel = normalizeExtensionChannel(channel);
    const selectedProfile = normalizeExtensionProfileDirectory(profileDirectory);
    const endpoint = "extension://" + selectedChannel + "/" + encodeURIComponent(selectedProfile);
    let browser;
    try {
      browser = await this.browserType.connectOverCDP(endpoint, { timeout: 60000 });
      const tabs = await readBrowserTabs(browser);
      if (!tabs.length) {
        throw new Error("No shared tabs were returned. Approve the connection and share the ChatGPT tab in the Playwright Extension page.");
      }
      this.browser = browser;
      this.context = null;
      this.page = null;
      this.connectionMode = "extension";
      this.browserEndpoint = endpoint;
      this.browserReady = false;
      this.watchBrowserConnection(browser);
      this.state.browserStatus = "selecting";
      this.state.browserMode = "extension";
      this.persist();
      this.log({ type: "browser_extension_connected", channel: selectedChannel, profileDirectory: selectedProfile, endpoint, tabs: tabs.length });
      return tabs;
    } catch (error) {
      if (this.browser === browser) {
        this.browser = null;
        this.context = null;
        this.page = null;
        this.connectionMode = null;
        this.browserEndpoint = null;
      }
      if (browser) await browser.close().catch(() => {});
      if (/timeout/i.test(error.message)) {
        throw new Error("The Playwright Extension connection timed out. Install/enable the extension, approve the connection, and share at least one browser tab.");
      }
      throw error;
    }
  }

    async selectConnectedBrowserTab(contextIndex, pageIndex) {
    return this.traceOperation("tab", "select_shared_tab", "Sélection de l’onglet partagé", () => this.selectConnectedBrowserTabInternal(contextIndex, pageIndex), { contextIndex, pageIndex });
  }

  async selectConnectedBrowserTabInternal(contextIndex, pageIndex) {
    if (!this.browser || !this.browser.isConnected() || this.connectionMode !== "extension") {
      throw new Error("Connect to your browser with the Playwright Extension before selecting a tab.");
    }
    const selected = selectBrowserPage(this.browser, contextIndex, pageIndex);
    this.context = selected.context;
    this.page = selected.page;
    this.configureContext(this.context, this.page);
    try {
      await this.waitForComposer(15000);
    } catch (error) {
      this.context = null;
      this.page = null;
      throw new Error("The selected shared tab is not a ready ChatGPT conversation. Choose a tab on chatgpt.com. " + error.message);
    }
    this.browserReady = true;
    this.state.browserStatus = "ready";
    this.state.browserMode = "extension";
    this.persist();
    this.log({ type: "browser_extension_tab_selected", url: this.page.url() });
    return { title: await this.page.title().catch(() => ""), url: this.page.url() };
  }

  pause() {
    this.pauseRequested = true;
  }

  resume() {
    this.pauseRequested = false;
    for (const resolve of this.pauseWaiters.splice(0)) resolve();
  }

  stop() {
    this.stopRequested = true;
    this.resume();
  }

  async checkpoint() {
    this.lastProgressAt = Date.now();
    while (this.pauseRequested && !this.stopRequested) {
      await new Promise(resolve => this.pauseWaiters.push(resolve));
    }
    if (this.stopRequested) throw new Error("Stopped by user.");
    if (this.page && this.page.isClosed()) throw new Error("The ChatGPT browser tab was closed.");
  }

  async wait(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      await this.checkpoint();
      await sleep(Math.min(250, end - Date.now()));
    }
    await this.checkpoint();
  }

  async firstVisible(selectors) {
    for (const selector of selectors) {
      const locator = this.page.locator(selector).first();
      if (await locator.count() && await locator.isVisible().catch(() => false)) return locator;
    }
    return null;
  }

  async findComposer() {
    // ChatGPT has changed the composer markup several times. Prefer its stable
    // id/test id, then semantic textbox/contenteditable variants.
    const selectors = [
      '#prompt-textarea',
      '[data-testid="prompt-textarea"]',
      'main form [contenteditable="true"][role="textbox"]',
      'main [contenteditable="true"][role="textbox"]',
      'footer [contenteditable="true"]',
      '[contenteditable="true"][data-placeholder]',
      'div[contenteditable="true"][data-testid]',
      '[contenteditable="true"][role="textbox"]',
      'textarea[placeholder]',
      'textarea'
    ];
    const attempts = [];
    let pageInfo = {};
    try {
      pageInfo = await this.page.evaluate(() => ({
        url: location.href,
        title: document.title,
        readyState: document.readyState,
        hasMain: Boolean(document.querySelector("main")),
        hasLoginForm: Boolean(document.querySelector('input[type="password"], form[action*="login"], form[action*="auth"]'))
      }));
    } catch (error) {
      pageInfo.probeError = String(error && error.message || error).slice(0, 240);
    }

    for (const selector of selectors) {
      try {
        const locator = this.page.locator(selector).first();
        const count = await locator.count();
        const visible = count > 0 && await locator.isVisible().catch(() => false);
        const enabled = visible && await locator.isEnabled().catch(() => false);
        attempts.push({ selector, count, visible, enabled });
        if (visible && enabled) {
          this.lastComposerProbe = { attempts, selectedSelector: selector, found: true, pageInfo };
          return locator;
        }
      } catch (error) {
        attempts.push({ selector, count: null, visible: false, enabled: false, error: String(error.message || error).slice(0, 240) });
      }
    }
    this.lastComposerProbe = { attempts, selectedSelector: null, found: false, pageInfo };
    return null;
  }

    async waitForComposer(timeoutMs) {
    return this.traceOperation("composer", "wait_for_composer", "Recherche du champ de saisie ChatGPT", () => this.waitForComposerInternal(timeoutMs), { timeoutMs, selectors: ['[data-testid="prompt-textarea"]', 'div[contenteditable="true"][data-testid]', 'textarea[placeholder]', 'textarea', '[contenteditable="true"][role="textbox"]'] });
  }

  async waitForComposerInternal(timeoutMs) {
    const currentUrl = this.page && !this.page.isClosed() ? this.page.url() : "";
    if (!normalizeChatConversationUrl(currentUrl)) {
      throw new Error("The selected tab is not a secure ChatGPT conversation. Use HTTPS on chatgpt.com or chat.openai.com, then retry. Current page: " + (currentUrl || "unknown") + ".");
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.checkpoint();
      const liveUrl = this.page && !this.page.isClosed() ? this.page.url() : "";
      if (!normalizeChatConversationUrl(liveUrl)) {
        throw new Error("The selected tab left the secure ChatGPT origin while waiting for its composer. Reconnect a valid ChatGPT conversation before sending prompts.");
      }
      const composer = await this.findComposer();
      if (composer) return composer;
      await sleep(750);
    }
    const probe = this.lastComposerProbe || {};
    const pageInfo = probe.pageInfo || {};
    const pageUrl = String(pageInfo.url || (this.page && !this.page.isClosed() ? this.page.url() : ""));
    if (!normalizeChatConversationUrl(pageUrl)) {
      throw new Error("The selected tab is not a secure ChatGPT conversation. Select an HTTPS chatgpt.com tab, then retry. Current page: " + (pageUrl || "unknown") + ".");
    }
    if (pageInfo.hasLoginForm) {
      throw new Error("ChatGPT is showing a sign-in form. Sign in in the selected browser tab, wait for the conversation to load, then retry.");
    }
    throw new Error("ChatGPT is open but its message composer is not ready. Wait until the conversation finishes loading, click the message box once, then retry. Composer probe: " + JSON.stringify(probe).slice(0, 1800));
  }

    async listBrowserTabs(endpoint) {
    return this.traceOperation("browser", "discover_tabs", "Découverte des onglets du navigateur", () => this.listBrowserTabsInternal(endpoint), { endpointType: String(endpoint || "").split(":")[0] });
  }

  async listBrowserTabsInternal(endpoint) {
    const safeEndpoint = normalizeCdpEndpoint(endpoint);
    let browser;
    try {
      browser = await this.browserType.connectOverCDP(safeEndpoint, { timeout: 10000 });
      return await readBrowserTabs(browser);
    } catch (error) {
      if (/ECONNREFUSED|connect ECONNREFUSED|failed to connect|websocket error/i.test(error.message)) {
        if (safeEndpoint.startsWith("remote-debugging://")) {
          const inspectUrl = safeEndpoint.includes("msedge") ? "edge://inspect/#remote-debugging" : "chrome://inspect/#remote-debugging";
          throw new Error("Could not reach the browser through Playwright remote debugging. Open " + inspectUrl + " in that browser and enable \"Allow remote debugging for this browser instance\", then retry. You can also use the Playwright Extension connection above.");
        }
        throw new Error("Could not reach the browser's CDP endpoint. For a manually configured endpoint, start Chrome or Edge with --remote-debugging-port=9222 and use http://127.0.0.1:9222. Otherwise use remote-debugging://chrome or remote-debugging://msedge, or the Playwright Extension connection above.");
      }
      throw new Error("Could not read browser tabs: " + error.message);
    } finally {
      // For connectOverCDP, browser.close() disconnects this Playwright client;
      // it does not terminate the user's externally launched browser.
      if (browser) await browser.close().catch(() => {});
    }
  }

    async attachBrowser(endpoint, contextIndex, pageIndex) {
    return this.traceOperation("browser", "connect_cdp", "Connexion au navigateur via CDP", () => this.attachBrowserInternal(endpoint, contextIndex, pageIndex), { contextIndex, pageIndex });
  }

  async attachBrowserInternal(endpoint, contextIndex, pageIndex) {
    if (this.context && this.page && !this.page.isClosed()) {
      throw new Error("A browser is already connected. Disconnect it before selecting another browser tab.");
    }
    const safeEndpoint = normalizeCdpEndpoint(endpoint);
    let browser;
    try {
      browser = await this.browserType.connectOverCDP(safeEndpoint, { timeout: 10000 });
      const selected = selectBrowserPage(browser, contextIndex, pageIndex);
      this.browser = browser;
      this.context = selected.context;
      this.page = selected.page;
      this.configureContext(this.context, this.page);
      this.connectionMode = "cdp";
      this.browserEndpoint = safeEndpoint;

      this.watchBrowserConnection(browser);

      try {
        await this.waitForComposer(15000);
      } catch (error) {
        throw new Error("The selected tab is not a ready ChatGPT conversation. Choose a tab on chatgpt.com and try again. " + error.message);
      }

      this.browserReady = true;
      this.state.browserStatus = "ready";
      this.state.browserMode = "attached";
      this.persist();
      this.log({ type: "browser_attached", endpoint: safeEndpoint, url: this.page.url() });
      return { title: await this.page.title().catch(() => ""), url: this.page.url() };
    } catch (error) {
      if (this.browser === browser) {
        this.browser = null;
        this.context = null;
        this.page = null;
        this.connectionMode = null;
        this.browserEndpoint = null;
      }
      this.browserReady = false;
      if (browser) await browser.close().catch(() => {});
      throw error;
    }
  }

    async openBrowser() {
    return this.traceOperation("browser", "open_managed_browser", "Ouverture du navigateur intégré", () => this.openBrowserInternal(false), { headless: false });
  }

  async openHeadlessBrowser() {
    return this.traceOperation("browser", "open_managed_headless_browser", "Ouverture du navigateur intégré sans interface", () => this.openBrowserInternal(true), { headless: true });
  }

  async openBrowserInternal(headless = false) {
    if (this.context && this.page && !this.page.isClosed() &&
        this.connectionMode === "managed" && Boolean(this.state.browserHeadless) === Boolean(headless)) {
      await this.waitForComposer(15000);
      this.browserReady = true;
      return;
    }

    if (this.context || this.browser) await this.closeBrowserInternal();
    fs.mkdirSync(this.userDataDir, { recursive: true });
    try {
      this.connectionMode = "managed";
      this.context = await this.browserType.launchPersistentContext(this.userDataDir, {
        headless: Boolean(headless),
        viewport: { width: 1440, height: 1000 }
      });
      this.state.browserHeadless = Boolean(headless);
    } catch (error) {
      this.connectionMode = null;
      this.state.browserHeadless = false;
      if (/profile.*in use|process.*running|user data directory/i.test(error.message)) {
        throw new Error("The Auto Developer browser profile is already open. Close the other Auto Developer Chromium window and try again.");
      }
      throw new Error("Could not launch Chromium: " + error.message);
    }

    this.page = this.context.pages()[0] || await this.context.newPage();
    this.configureContext(this.context, this.page);
    await this.page.goto("https://chatgpt.com/", {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });
    if (!headless) console.log("ChatGPT browser opened. Complete sign-in manually when required.");
    try {
      await this.waitForComposer(headless ? 30000 : 180000);
    } catch (error) {
      if (headless) {
        throw new Error("The saved ChatGPT session is not ready for headless use. Open ChatGPT visibly, complete sign-in or any security check manually, then create the headless chats again. " + error.message);
      }
      throw error;
    }
    this.browserReady = true;
    this.state.browserHeadless = Boolean(headless);
    this.state.browserMode = "managed";
    this.state.browserStatus = "ready";
    this.persist();
    this.log({ type: "browser_ready", mode: "managed", headless: Boolean(headless), url: this.page.url() });
  }

  isManagedNewConversationPage(page) {
    return Boolean(page && this.managedNewConversationPages.has(page));
  }

  async createManagedChatTabs(count) {
    const requested = Number(count);
    if (!Number.isInteger(requested) || requested < 2 || requested > 8) {
      throw new Error("Choose between 2 and 8 headless ChatGPT conversations.");
    }
    if (this.connectionMode !== "managed" || !this.context || !this.browserReady) {
      throw new Error("Open the integrated ChatGPT browser before creating managed conversations.");
    }
    if (!this.state.browserHeadless) {
      throw new Error("Switch the integrated browser to headless mode before creating managed conversations.");
    }

    for (const previousPage of this.managedParallelPages) {
      if (previousPage && !previousPage.isClosed()) await previousPage.close().catch(() => {});
    }
    this.managedParallelPages.clear();
    this.managedNewConversationPages = new WeakSet();

    const pages = [];
    try {
      for (let index = 0; index < requested; index++) {
        const page = await this.context.newPage();
        this.configureContext(this.context, page);
        pages.push(page);
        this.managedParallelPages.add(page);
      }
      const composerSelector = '[data-testid="prompt-textarea"], div[contenteditable="true"][data-testid], textarea[placeholder], textarea, [contenteditable="true"][role="textbox"]';
      await Promise.all(pages.map(async (page, index) => {
        await page.goto("https://chatgpt.com/", { waitUntil: "domcontentloaded", timeout: 60000 });
        if (!normalizeChatConversationUrl(page.url())) {
          throw new Error("Headless conversation " + (index + 1) + " was redirected outside ChatGPT.");
        }
        await page.locator(composerSelector).first().waitFor({ state: "visible", timeout: 30000 });
        this.managedNewConversationPages.add(page);
      }));
      const currentPages = this.context.pages();
      const tabs = [];
      for (const [index, page] of pages.entries()) {
        tabs.push({
          contextIndex: 0,
          pageIndex: currentPages.indexOf(page),
          title: await page.title().catch(() => "New ChatGPT conversation"),
          url: page.url(),
          isNewConversation: true
        });
        if (tabs[index].pageIndex < 0) throw new Error("A newly created headless conversation could not be found in the browser context.");
      }
      this.log({ type: "managed_headless_tabs_created", count: tabs.length, tabs });
      return tabs;
    } catch (error) {
      await Promise.all(pages.map(page => page.isClosed() ? Promise.resolve() : page.close().catch(() => {})));
      this.managedParallelPages.clear();
      this.managedNewConversationPages = new WeakSet();
      throw new Error("Could not prepare all headless ChatGPT conversations. " + error.message);
    }
  }

    async closeBrowser() {
    return this.traceOperation("browser", "disconnect_browser", "Fermeture de la connexion navigateur", () => this.closeBrowserInternal(), { connectionMode: this.connectionMode });
  }

  async closeBrowserInternal() {
    this.browserReady = false;
    const context = this.context;
    const browser = this.browser;
    const connectionMode = this.connectionMode;
    this.context = null;
    this.page = null;
    this.browser = null;
    this.connectionMode = null;
    this.browserEndpoint = null;
    this.state.browserHeadless = false;
    this.managedParallelPages.clear();
    this.managedNewConversationPages = new WeakSet();

    if (["cdp", "extension"].includes(connectionMode) && browser) {
      // Disconnect only. The Chrome/Edge process and its tabs stay open.
      await browser.close().catch(() => {});
    } else if (context) {
      await context.close().catch(() => {});
    }
  }

  async composerText(locator) {
    try {
      return await locator.evaluate(element => {
        if ("value" in element) return element.value || "";
        return element.innerText || element.textContent || "";
      });
    } catch {
      return "";
    }
  }

  async userMessageCount() {
    return this.page.locator('[data-message-author-role="user"]').count().catch(() => 0);
  }

    async sendPrompt(prompt, onAccepted = null, completionMarker = createCompletionMarker()) {
    return this.traceOperation("submission", "send_prompt", "Envoi du prompt à ChatGPT", () => this.sendPromptInternal(prompt, onAccepted, completionMarker), { promptCharacters: String(prompt || "").length, markerExpected: Boolean(completionMarker) });
  }

  async sendPromptInternal(prompt, onAccepted = null, completionMarker = createCompletionMarker()) {
    await this.checkpoint();
    if (!normalizeChatConversationUrl(this.page && !this.page.isClosed() ? this.page.url() : "")) {
      throw new Error("Prompt submission blocked: the selected page is no longer a secure ChatGPT conversation.");
    }
    const input = await this.traceOperation("composer", "locate_composer_before_send", "Localisation du champ avant envoi", () => this.findComposer(), { purpose: "send_prompt" });
    if (!input) throw new Error("The ChatGPT composer is no longer available.");

    const previousUserCount = await this.traceOperation("submission", "capture_pre_send_state", "Capture de l’état avant envoi", () => this.userMessageCount(), {});
    const submittedPrompt = buildPromptWithCompletionMarker(prompt, completionMarker);
    await this.traceOperation("submission", "fill_composer", "Remplissage du champ de saisie", async () => {
      await input.fill(submittedPrompt);
      return "filled";
    }, { characters: submittedPrompt.length, markerExpected: Boolean(completionMarker) });

    const selectors = [
      '[data-testid="send-button"]',
      'button[aria-label*="Send"]',
      'button[aria-label*="Envoyer"]'
    ];
    const sendProbe = [];
    let sendButton = null;
    for (const selector of selectors) {
      const button = this.page.locator(selector).last();
      const count = await button.count().catch(() => 0);
      const visible = count > 0 && await button.isVisible().catch(() => false);
      const enabled = visible && await button.isEnabled().catch(() => false);
      sendProbe.push({ selector, count, visible, enabled });
      if (enabled) { sendButton = button; break; }
    }
    this.log({
      type: "debug_operation", operationId: require("crypto").randomUUID(),
      group: "submission", step: "locate_send_control", label: "Recherche du bouton Envoyer",
      phase: "sampled", status: sendButton ? "found" : "fallback", durationMs: 0,
      details: { attempts: sendProbe, selected: sendButton ? sendProbe.find(item => item.enabled).selector : "Enter" }
    });
    if (!normalizeChatConversationUrl(this.page && !this.page.isClosed() ? this.page.url() : "")) {
      throw new Error("Prompt submission blocked because the browser left the secure ChatGPT conversation before sending.");
    }
    if (sendButton) {
      await this.traceOperation("submission", "click_send_button", "Activation du bouton Envoyer", async () => {
        await sendButton.click();
        return true;
      }, { selector: sendProbe.find(item => item.enabled).selector });
    } else {
      await this.traceOperation("submission", "press_enter", "Envoi avec la touche Entrée (solution de repli)", async () => {
        await input.press("Enter");
        return true;
      }, { reason: "Aucun bouton Envoyer visible et activé", attempts: sendProbe });
    }

    await this.traceOperation("submission", "confirm_prompt_acceptance", "Vérification de l’acceptation du prompt", async () => {
      const deadline = Date.now() + 15000;
      let currentUserCount = previousUserCount;
      while (Date.now() < deadline) {
        await this.checkpoint();
        currentUserCount = await this.userMessageCount();
        if (currentUserCount > previousUserCount) {
          this.log({ type: "prompt_submitted", characters: submittedPrompt.length, previousUserCount, currentUserCount });
          if (typeof onAccepted === "function") await onAccepted();
          return "accepted_by_user_message";
        }
        const remaining = await this.composerText(input);
        if (!remaining.trim()) {
          this.log({ type: "prompt_submission_cleared", characters: submittedPrompt.length, previousUserCount, currentUserCount });
          if (typeof onAccepted === "function") await onAccepted();
          return "accepted_by_composer_clear";
        }
        await this.wait(300);
      }
      throw new Error("Could not confirm that ChatGPT accepted the prompt. Inspect the browser before trying again.");
    }, { previousUserCount, timeoutMs: 15000 });
  }

  async isGenerating() {
    const selectors = [
      '[data-testid="stop-button"]',
      'button[aria-label*="Stop generating"]',
      'button[aria-label*="Stop streaming"]',
      'button[aria-label*="Arrêter"]'
    ];
    const attempts = [];
    for (const selector of selectors) {
      const button = this.page.locator(selector).last();
      const count = await button.count().catch(() => 0);
      const visible = count > 0 && await button.isVisible().catch(() => false);
      attempts.push({ selector, count, visible });
      if (visible) {
        this.lastGenerationProbe = { attempts, generating: true, matchedSelector: selector };
        return true;
      }
    }
    this.lastGenerationProbe = { attempts, generating: false, matchedSelector: null };
    return false;
  }

  async assistantSnapshot() {
    const startedAt = Date.now();
    const probeErrors = [];
    const selectorCounts = {};
    const safeCount = async selector => {
      try { return await this.page.locator(selector).count(); }
      catch (error) {
        probeErrors.push({ probe: "count:" + selector, error: String(error.message || error).slice(0, 240) });
        return 0;
      }
    };
    const safeLength = async (selector, label) => {
      try {
        const locator = this.page.locator(selector).first();
        if (!await locator.count()) return 0;
        return String(await locator.innerText() || "").length;
      } catch (error) {
        probeErrors.push({ probe: label, error: String(error.message || error).slice(0, 240) });
        return 0;
      }
    };
    const roleSelector = '[data-message-author-role="assistant"]';
    const messages = this.page.locator(roleSelector);
    const count = await safeCount(roleSelector);
    const fallbackSelectors = [
      '[data-testid^="conversation-turn-"]',
      '[data-testid^="conversation-turn-"] .markdown',
      '[data-testid^="conversation-turn-"] .prose',
      '[data-testid^="conversation-turn-"] [data-testid="message-content"]',
      ".markdown", ".prose", '[data-testid="message-content"]', "[data-message-content]"
    ];
    const probeSelectors = [
      roleSelector, '[data-message-author-role="user"]', ...fallbackSelectors,
      "main", "body", '[data-testid="prompt-textarea"]', '[contenteditable="true"]',
      "textarea", '[data-testid="send-button"]', '[data-testid="stop-button"]',
      'button[aria-label*="Stop"]', 'button[aria-label*="Arrêter"]'
    ];
    for (const selector of probeSelectors) selectorCounts[selector] = await safeCount(selector);

    let last = count ? messages.nth(count - 1) : null;
    let messageId = null;
    let elementId = null;
    let selectedSource = count ? "assistant-role" : "fallback";
    if (!last) {
      for (const selector of fallbackSelectors.slice(1)) {
        const candidate = this.page.locator(selector).last();
        if (await candidate.count().catch(() => 0) && await candidate.isVisible().catch(() => false)) {
          last = candidate;
          selectedSource = selector;
          break;
        }
      }
    }

    const markerTexts = [];
    const addTextCandidate = (source, text) => {
      const value = String(text || "").trim();
      if (value && !markerTexts.some(candidate => candidate.text === value)) markerTexts.push({ source, text: value });
    };
    const collectText = async (locator, source) => {
      const total = await locator.count().catch(error => {
        probeErrors.push({ probe: "candidate-count:" + source, error: String(error.message || error).slice(0, 240) });
        return 0;
      });
      for (let index = 0; index < total; index++) {
        const node = locator.nth(index);
        if (!await node.isVisible().catch(() => false)) continue;
        addTextCandidate(source + ".innerText", await node.innerText().catch(error => {
          probeErrors.push({ probe: "innerText:" + source, error: String(error.message || error).slice(0, 240) });
          return "";
        }));
        addTextCandidate(source + ".textContent", await node.evaluate(element => element.textContent || "").catch(error => {
          probeErrors.push({ probe: "textContent:" + source, error: String(error.message || error).slice(0, 240) });
          return "";
        }));
      }
    };

    if (last && await last.count().catch(() => 0)) {
      messageId = await last.getAttribute("data-message-id").catch(() => null);
      elementId = await last.getAttribute("id").catch(() => null);
      for (const selector of [".markdown", ".prose", '[data-testid="message-content"]', "[data-message-content]"]) {
        await collectText(last.locator(selector), selector);
      }
      addTextCandidate(selectedSource + ".innerText", await last.innerText().catch(error => {
        probeErrors.push({ probe: "selected-innerText", error: String(error.message || error).slice(0, 240) });
        return "";
      }));
      addTextCandidate(selectedSource + ".textContent", await last.evaluate(element => element.textContent || "").catch(error => {
        probeErrors.push({ probe: "selected-textContent", error: String(error.message || error).slice(0, 240) });
        return "";
      }));
    }

    const mainTextLength = await safeLength("main", "main.innerText");
    const bodyTextLength = await safeLength("body", "body.innerText");
    const composerTextLength = await safeLength('[data-testid="prompt-textarea"]', "composer.innerText");
    let frameCount = null;
    try { frameCount = this.page.frames().length; }
    catch (error) { probeErrors.push({ probe: "frames", error: String(error.message || error).slice(0, 240) }); }
    let pageTitle = "";
    let pageUrl = "";
    try { pageTitle = await this.page.title(); }
    catch (error) { probeErrors.push({ probe: "page.title", error: String(error.message || error).slice(0, 240) }); }
    try { pageUrl = this.page.url(); }
    catch (error) { probeErrors.push({ probe: "page.url", error: String(error.message || error).slice(0, 240) }); }

    return {
      count, id: messageId || elementId, text: markerTexts[0] ? markerTexts[0].text : "",
      markerTexts, selectedSource, selectorCounts, mainTextLength, bodyTextLength,
      composerTextLength, pageTitle, pageUrl, frameCount, probeErrors,
      snapshotDurationMs: Date.now() - startedAt
    };
  }

  async findCompletionMarkerInFrames(marker) {
    const diagnostic = {
      frameCount: 0,
      occurrenceCount: 0,
      scannedTextNodes: 0,
      frames: [],
      matched: false,
      matchSource: null,
      rejectionReason: null
    };
    if (!marker || !this.page || typeof this.page.frames !== "function") {
      diagnostic.rejectionReason = "frame_scanning_unavailable";
      return { match: null, diagnostic };
    }

    const frames = this.page.frames();
    diagnostic.frameCount = frames.length;
    const allHits = [];
    for (let frameIndex = 0; frameIndex < frames.length; frameIndex++) {
      const frame = frames[frameIndex];
      let frameUrl = "";
      let frameName = "";
      try { frameUrl = frame.url(); } catch {}
      try { frameName = frame.name(); } catch {}
      try {
        const scan = await frame.evaluate(expectedMarker => {
          const root = document.body;
          if (!root) return { scannedTextNodes: 0, occurrenceCount: 0, hits: [] };
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          const hits = [];
          let scannedTextNodes = 0;
          let node;
          while ((node = walker.nextNode()) && scannedTextNodes < 40000) {
            scannedTextNodes++;
            const value = String(node.nodeValue || "");
            let offset = 0;
            while (offset < value.length) {
              const foundAt = value.indexOf(expectedMarker, offset);
              if (foundAt < 0) break;
              const ancestors = [];
              let element = node.parentElement;
              let depth = 0;
              while (element && depth < 12) {
                const text = String(element.innerText || element.textContent || "");
                if (text.includes(expectedMarker)) {
                  const className = typeof element.className === "string" ? element.className : "";
                  ancestors.push({
                    text,
                    depth,
                    tag: String(element.tagName || "").toLowerCase(),
                    role: element.getAttribute("role") || "",
                    testId: element.getAttribute("data-testid") || "",
                    messageRole: element.getAttribute("data-message-author-role") || "",
                    messageId: element.getAttribute("data-message-id") || "",
                    ariaLabel: element.getAttribute("aria-label") || "",
                    id: element.id || "",
                    className: className.slice(0, 180),
                    textLength: text.length
                  });
                }
                element = element.parentElement;
                depth++;
              }
              hits.push({ ancestors });
              offset = foundAt + expectedMarker.length;
              if (hits.length >= 30) break;
            }
            if (hits.length >= 30) break;
          }
          return { scannedTextNodes, occurrenceCount: hits.length, hits };
        }, marker);
        const frameSummary = {
          index: frameIndex,
          mainFrame: Boolean(this.page.mainFrame && frame === this.page.mainFrame()),
          name: frameName,
          url: frameUrl,
          scannedTextNodes: scan.scannedTextNodes || 0,
          occurrenceCount: scan.occurrenceCount || 0,
          hits: (scan.hits || []).slice(0, 8).map(hit => ({
            ancestors: (hit.ancestors || []).slice(0, 8).map(item => ({
              depth: item.depth, tag: item.tag, role: item.role,
              testId: item.testId, messageRole: item.messageRole,
              messageId: item.messageId, ariaLabel: item.ariaLabel,
              id: item.id, className: item.className, textLength: item.textLength
            }))
          }))
        };
        diagnostic.scannedTextNodes += frameSummary.scannedTextNodes;
        diagnostic.occurrenceCount += frameSummary.occurrenceCount;
        diagnostic.frames.push(frameSummary);
        for (const hit of scan.hits || []) {
          allHits.push({ frameIndex, frameUrl, frameName, ancestors: hit.ancestors || [] });
        }
      } catch (error) {
        diagnostic.frames.push({
          index: frameIndex, mainFrame: Boolean(this.page.mainFrame && frame === this.page.mainFrame()),
          name: frameName, url: frameUrl, scannedTextNodes: 0, occurrenceCount: 0,
          error: String(error.message || error).slice(0, 500), hits: []
        });
      }
    }

    const hasAssistantIdentity = hit => (hit.ancestors || []).some(ancestor =>
      String(ancestor.messageRole || "").toLowerCase() === "assistant" ||
      /assistant/i.test(String(ancestor.role || "")) ||
      /assistant/i.test(String(ancestor.testId || "")) ||
      /assistant/i.test(String(ancestor.className || ""))
    );
    const explicitAssistantHits = allHits.filter(hasAssistantIdentity);
    const chosenHit = explicitAssistantHits.length
      ? explicitAssistantHits[explicitAssistantHits.length - 1]
      : diagnostic.occurrenceCount >= 2 ? allHits[allHits.length - 1] : null;

    if (!chosenHit) {
      diagnostic.rejectionReason = diagnostic.occurrenceCount === 0
        ? "marker_not_present_in_any_frame"
        : "single_marker_occurrence_not_confirmed_as_assistant";
      return { match: null, diagnostic };
    }

    const candidates = chosenHit.ancestors.map(ancestor => ({
      source: "frame[" + chosenHit.frameIndex + "]." + ancestor.tag +
        (ancestor.testId ? "[" + ancestor.testId + "]" : "") +
        (ancestor.id ? "#" + ancestor.id : "") +
        ".depth" + ancestor.depth,
      text: ancestor.text
    }));
    const match = findCompletionInCandidates(candidates, marker);
    diagnostic.matched = Boolean(match);
    diagnostic.matchSource = match ? match.candidateSource : null;
    diagnostic.rejectionReason = match ? null : "marker_found_but_no_assistant_container_with_preceding_response";
    return { match, diagnostic };
  }

  isNewResponse(snapshot, baseline) {
    if (snapshot.count > baseline.count) return true;
    if (snapshot.id && baseline.id && snapshot.id !== baseline.id) return true;
    if (snapshot.text && snapshot.text !== baseline.text) return true;
    if (!Array.isArray(baseline.markerTexts)) return false;
    const currentCandidates = (snapshot.markerTexts || []).map(candidate => candidate.text);
    const previousCandidates = new Set(baseline.markerTexts.map(candidate => candidate.text));
    return currentCandidates.some(text => text && !previousCandidates.has(text));
  }

    async waitForCompletion(baseline, completionMarker = null) {
    return this.traceOperation("response", "wait_for_completion", "Attente et validation de la réponse ChatGPT", () => this.waitForCompletionInternal(baseline, completionMarker), { markerExpected: Boolean(completionMarker), baselineMessageCount: baseline && baseline.count || 0, baselineTextLength: baseline && baseline.text ? baseline.text.length : 0 });
  }

  async waitForCompletionInternal(baseline, completionMarker = null) {
    const cfg = this.state.settings;
    const responseStartedAt = Date.now();
    this.reportProgress("chatgpt_response_wait", "Attente de la fin de la réponse ChatGPT. Le navigateur reste surveillé.");
    const deadline = Date.now() + cfg.responseTimeoutMs;
    let previousText = "";
    let stableChecks = 0;
    let observedGeneration = false;
    let previousMarkerResponse = null;
    let markerStableChecks = 0;

    while (Date.now() < deadline) {
      await this.checkpoint();
      const generating = await this.isGenerating();
      if (generating) observedGeneration = true;

      const snapshot = await this.assistantSnapshot();
      const newResponse = this.isNewResponse(snapshot, baseline);
      const text = snapshot.text;

      if (newResponse && text && text === previousText) {
        stableChecks += 1;
      } else {
        stableChecks = 0;
      }
      previousText = text;

      let markerMatch = null;
      let markerScan = null;
      if (completionMarker) {
        markerMatch = findCompletionInCandidates(snapshot.markerTexts || [text], completionMarker);
        if (!markerMatch) {
          const frameScan = await this.findCompletionMarkerInFrames(completionMarker);
          markerMatch = frameScan.match;
          markerScan = frameScan.diagnostic;
        } else {
          markerScan = {
            frameCount: snapshot.frameCount || 0, occurrenceCount: null, scannedTextNodes: null,
            frames: [], matched: true, matchSource: markerMatch.candidateSource,
            rejectionReason: null, usedSemanticSelector: true
          };
        }
        const debugNow = Date.now();
        if (debugNow - (this.lastResponseDebugAt || 0) >= 2000) {
          this.lastResponseDebugAt = debugNow;
          const domDetails = {
            elapsedMs: debugNow - responseStartedAt,
            selectedDomSource: snapshot.selectedSource || null,
            selectorCounts: snapshot.selectorCounts || {},
            assistantMessageCount: snapshot.count,
            assistantMessageId: snapshot.id,
            responseTextLength: text.length,
            mainTextLength: snapshot.mainTextLength || 0,
            bodyTextLength: snapshot.bodyTextLength || 0,
            composerTextLength: snapshot.composerTextLength || 0,
            frameCount: snapshot.frameCount,
            snapshotDurationMs: snapshot.snapshotDurationMs,
            probeErrors: snapshot.probeErrors || [],
            candidateCount: (snapshot.markerTexts || []).length,
            candidateLengths: (snapshot.markerTexts || []).map(candidate => ({ source: candidate.source, length: candidate.text.length })),
            pageTitle: snapshot.pageTitle || "",
            pageUrl: this.page && !this.page.isClosed() ? this.page.url() : null
          };
          this.log({
            type: "debug_operation", operationId: require("crypto").randomUUID(),
            group: "dom", step: "read_assistant_dom", label: "Lecture du DOM et extraction des candidats",
            phase: "sampled", status: text.length ? "content_found" : "empty",
            durationMs: snapshot.snapshotDurationMs || 0, details: domDetails
          });
          this.log({
            type: "debug_operation", operationId: require("crypto").randomUUID(),
            group: "dom", step: "scan_completion_marker", label: "Recherche du marqueur dans tous les frames",
            phase: "sampled", status: markerScan && markerScan.matched ? "marker_found" :
              (markerScan && markerScan.occurrenceCount === 0 ? "marker_not_in_dom" : "marker_not_confirmed"),
            durationMs: null, details: markerScan || { rejectionReason: "scan_not_run" }
          });
          this.log({
            type: "debug_operation", operationId: require("crypto").randomUUID(),
            group: "response", step: "evaluate_response_state", label: "Évaluation de l’état de la réponse",
            phase: "sampled", status: markerMatch ? "marker_found" : (newResponse ? "new_response_without_marker" : "no_new_response"),
            durationMs: 0,
            details: { generating, generationIndicatorObserved: observedGeneration, generationProbe: this.lastGenerationProbe || null, newResponse, stableChecks, markerFound: Boolean(markerMatch), markerStableChecks, markerExpected: Boolean(completionMarker), responseTextLength: text.length, markerScan: markerScan || null }
          });
          this.log({
            type: "response_debug_snapshot",
            elapsedMs: debugNow - responseStartedAt,
            completionMarker,
            markerExpected: true,
            markerFound: Boolean(markerMatch),
            markerCandidateSource: markerMatch && markerMatch.candidateSource || null,
            markerCandidateIndex: markerMatch && markerMatch.candidateIndex,
            markerTrailingTextLength: markerMatch ? markerMatch.trailingTextLength : null,
            markerScan: markerScan || null,
            markerStableChecks,
            stableChecks,
            generating,
            generationIndicatorObserved: observedGeneration,
            newResponse,
            assistantMessageCount: snapshot.count,
            assistantMessageId: snapshot.id,
            responseTextLength: text.length,
            selectedDomSource: snapshot.selectedSource || null,
            selectorCounts: snapshot.selectorCounts || {},
            mainTextLength: snapshot.mainTextLength || 0,
            bodyTextLength: snapshot.bodyTextLength || 0,
            composerTextLength: snapshot.composerTextLength || 0,
            frameCount: snapshot.frameCount,
            snapshotDurationMs: snapshot.snapshotDurationMs,
            probeErrors: snapshot.probeErrors || [],
            pageTitle: snapshot.pageTitle || "",
            candidateCount: (snapshot.markerTexts || []).length,
            candidateLengths: (snapshot.markerTexts || []).map(candidate => ({ source: candidate.source, length: candidate.text.length })),
            browserReady: this.browserReady,
            browserConnected: Boolean(this.browser && this.browser.isConnected && this.browser.isConnected()),
            pageUrl: this.page && !this.page.isClosed() ? this.page.url() : null
          });
        }
        if (markerMatch) {
          if (markerMatch.response === previousMarkerResponse) markerStableChecks += 1;
          else markerStableChecks = 1;
          previousMarkerResponse = markerMatch.response;
          if (markerStableChecks >= 2) {
            this.log({
              type: "response_detected",
              completionSignal: "explicit_marker",
              completionMarker,
              markerCandidateSource: markerMatch.candidateSource,
              markerCandidateIndex: markerMatch.candidateIndex,
              markerTrailingTextLength: markerMatch.trailingTextLength,
              markerStableChecks,
              generationIndicatorObserved: observedGeneration
            });
            return markerMatch.response;
          }
          this.log({
            type: "response_marker_observed",
            completionMarker,
            markerCandidateSource: markerMatch.candidateSource,
            markerCandidateIndex: markerMatch.candidateIndex,
            markerTrailingTextLength: markerMatch.trailingTextLength,
            markerStableChecks
          });
        } else {
          previousMarkerResponse = null;
          markerStableChecks = 0;
        }
      } else {
        // Compatibility path for responses submitted by older app versions,
        // whose persisted execution state has no explicit completion marker.
        const generatingGraceChecks = Math.max(cfg.stableChecks * 3, 10);
        if (newResponse && text && shouldAcceptStableResponse({
          generating,
          stableChecks,
          requiredStableChecks: cfg.stableChecks,
          generatingGraceChecks
        })) {
          this.log({
            type: "response_detected",
            completionSignal: "legacy_stability_fallback",
            stableChecks,
            generationIndicatorObserved: observedGeneration,
            completionFallbackUsed: generating
          });
          return text;
        }
      }

      if (Date.now() - (this.lastProgressPersistAt || 0) >= 5000) {
        this.reportProgress("chatgpt_response_wait", "Réponse ChatGPT en cours ou en stabilisation (" + Math.round((Date.now() - responseStartedAt) / 1000) + " s).");
      }
      await this.wait(cfg.stableIntervalMs);
    }

    this.log({
      type: "response_debug_timeout",
      completionMarker,
      elapsedMs: Date.now() - responseStartedAt,
      markerStableChecks,
      stableChecks,
      generationIndicatorObserved: observedGeneration,
      browserReady: this.browserReady,
      browserConnected: Boolean(this.browser && this.browser.isConnected && this.browser.isConnected()),
      pageUrl: this.page && !this.page.isClosed() ? this.page.url() : null
    });
    throw new Error(completionMarker
      ? "Timed out waiting for ChatGPT completion marker " + completionMarker + ". The response was not accepted as complete; inspect the ChatGPT Debug panel and conversation before retrying."
      : "Timed out waiting for ChatGPT to finish. Inspect the browser before retrying; the prompt may already have been submitted.");
  }

  async generateRepairResponse(prompt, lifecycle = {}) {
    await this.checkpoint();
    if (!this.browserReady || !this.context || !this.page || this.page.isClosed()) {
      throw new Error("Open ChatGPT, sign in, and select the target conversation before starting automatic repair.");
    }
    const baseline = await this.assistantSnapshot();
    const completionMarker = createCompletionMarker();
    this.log({ type: "response_debug_baseline", completionMarker, assistantMessageCount: baseline.count, responseTextLength: baseline.text.length, selectedDomSource: baseline.selectedSource, selectorCounts: baseline.selectorCounts, mainTextLength: baseline.mainTextLength, bodyTextLength: baseline.bodyTextLength, composerTextLength: baseline.composerTextLength, pageTitle: baseline.pageTitle, pageUrl: baseline.pageUrl, frameCount: baseline.frameCount, probeErrors: baseline.probeErrors });
    if (typeof lifecycle.onPrepared === "function") await lifecycle.onPrepared(baseline, completionMarker);
    await this.sendPrompt(prompt, async () => {
      if (typeof lifecycle.onAccepted === "function") await lifecycle.onAccepted();
    }, completionMarker);
    const response = await this.waitForCompletion(baseline, completionMarker);
    if (typeof lifecycle.onResponse === "function") await lifecycle.onResponse(response);
    return response;
  }

  async run() {
    this.beginRun();
    this.reportProgress("queue_start", "La file d'instructions démarre.");

    try {
      if (!this.context || !this.page || this.page.isClosed()) {
        this.browserReady = false;
        this.state.browserStatus = "closed";
        throw new Error("Open ChatGPT and select a conversation before starting the prompt queue.");
      }
      await this.waitForComposer(15000);
      this.browserReady = true;
      this.state.browserStatus = "ready";
      const featureQueueActive = this.state.queue.some(item => ["feature", "feature_plan"].includes(item.kind));
      if (featureQueueActive && this.state.featureProject) {
        const normalizeConversationUrl = value => {
          try {
            const parsed = new URL(String(value || ""));
            parsed.search = "";
            parsed.hash = "";
            return parsed.origin + parsed.pathname.replace(/\/$/, "");
          } catch { return ""; }
        };
        const currentConversationUrl = this.page.url();
        const expectedConversationUrl = this.state.featureProject.chatConversationUrl;
        if (expectedConversationUrl && normalizeConversationUrl(expectedConversationUrl) !== normalizeConversationUrl(currentConversationUrl)) {
          throw new Error("La reprise est bloquée : la conversation ChatGPT sélectionnée ne correspond pas à celle utilisée avant l'interruption. Rouvrez la conversation d'origine.");
        }
        if (!expectedConversationUrl) this.state.featureProject.chatConversationUrl = currentConversationUrl;
      }
      this.persist();

      for (let i = this.state.currentIndex; i < this.state.queue.length; i++) {
        await this.checkpoint();
        const item = this.state.queue[i];
        if (item.status === "completed") continue;
        const wasInterrupted = item.status === "interrupted";
        const resumeAction = wasInterrupted && ["feature", "feature_plan", "parallel"].includes(item.kind)
          ? getFeatureResumeAction(item)
          : "submit";
        if (wasInterrupted && resumeAction === "manual_review") {
          throw new Error("Reprise bloquée pour " + (item.label || item.id) + " : vérifiez la conversation avant de réinitialiser cette étape.");
        }
        if (wasInterrupted && resumeAction === "complete") {
          item.status = "completed";
          item.error = null;
          if (item.kind === "feature") {
            const completedFeature = this.state.featureProject && this.state.featureProject.features.find(entry => entry.id === item.featureId);
            if (completedFeature) completedFeature.status = "ci_passed";
          }
          this.state.currentIndex = i + 1;
          this.state.completed = this.state.queue.filter(p => p.status === "completed").length;
          this.persist();
          this.log({ type: "feature_resume_reconciled", itemId: item.id, phase: item.execution && item.execution.phase, action: "complete" });
          continue;
        }

        this.state.currentIndex = i;
        this.state.currentPrompt = item.text;
        this.reportProgress("queue_prompt", wasInterrupted
          ? "Réconciliation de l'instruction interrompue " + (i + 1) + "/" + this.state.queue.length + "."
          : "Préparation de l'instruction " + (i + 1) + "/" + this.state.queue.length + ".");
        item.status = "running";
        item.attempts = (item.attempts || 0) + (wasInterrupted && resumeAction !== "submit" ? 0 : 1);
        item.error = null;
        if (item.kind === "feature_plan" && this.state.featureProject) {
          this.state.featureProject.planStatus = "running";
          this.state.featureProject.status = "planning";
        }
        if (item.kind === "feature" && this.state.featureProject) {
          const feature = this.state.featureProject.features.find(entry => entry.id === item.featureId);
          if (feature) feature.status = "running";
        }
        this.persist();
        this.log({ type: "prompt_started", index: i + 1, prompt: item.text, attempt: item.attempts });

        try {
          let response = item.response || "";
          if (wasInterrupted && resumeAction === "continue_response") {
            await this.traceOperation("recovery", "reuse_saved_response", "Réutilisation de la réponse déjà enregistrée", async () => item.response || "", { phase: item.execution.phase, savedResponseLength: String(item.response || "").length });
            this.log({ type: "feature_resume_response_reused", itemId: item.id, phase: item.execution.phase });
          } else if (wasInterrupted && resumeAction === "recover_response") {
            this.reportProgress("resume_chatgpt_response", "Prompt déjà envoyé : récupération de la réponse sans nouvel envoi.");
            response = await this.traceOperation("recovery", "resume_existing_prompt", "Reprise de la réponse sans renvoyer le prompt", () => this.waitForCompletion(item.execution.baseline, item.execution.completionMarker || null), { promptAlreadySubmitted: true, submissionPhase: item.execution.phase, markerExpected: Boolean(item.execution.completionMarker) });
            item.response = response;
            item.execution.phase = "response_received";
            item.execution.responseReceivedAt = new Date().toISOString();
            item.execution.conversationUrl = this.page.url();
            if (this.state.featureProject) this.state.featureProject.chatConversationUrl = this.page.url();
            this.persist();
          } else if (wasInterrupted && resumeAction === "recover_ci_repair_response") {
            this.reportProgress("resume_ci_repair_response", "Correctif CI déjà envoyé : récupération de sa réponse sans renvoyer le prompt.");
            const repairResponse = await this.traceOperation("recovery", "resume_ci_repair", "Reprise de la réponse du correctif CI", () => this.waitForCompletion(item.execution.ciRepairBaseline, item.execution.ciRepairCompletionMarker || null), { promptAlreadySubmitted: true, markerExpected: Boolean(item.execution.ciRepairCompletionMarker) });
            item.execution.ciRepairResponse = String(repairResponse || "").slice(0, 40000);
            item.execution.phase = "ci_repair_response_received";
            item.execution.ciRepairResponseReceivedAt = new Date().toISOString();
            this.persist();
          } else {
            this.reportProgress("chatgpt_submission", "Envoi de l'instruction " + (i + 1) + "/" + this.state.queue.length + ".");
            const baseline = await this.assistantSnapshot();
            this.log({ type: "response_debug_baseline", itemId: item.id, completionMarker: null, assistantMessageCount: baseline.count, responseTextLength: baseline.text.length, selectedDomSource: baseline.selectedSource, selectorCounts: baseline.selectorCounts, mainTextLength: baseline.mainTextLength, bodyTextLength: baseline.bodyTextLength, composerTextLength: baseline.composerTextLength, pageTitle: baseline.pageTitle, pageUrl: baseline.pageUrl, frameCount: baseline.frameCount, probeErrors: baseline.probeErrors });
            this.log({
              type: "debug_operation", operationId: require("crypto").randomUUID(),
              group: "dom", step: "capture_baseline", label: "Capture du DOM de référence avant envoi",
              phase: "sampled", status: baseline.text.length ? "baseline_captured" : "baseline_empty",
              durationMs: baseline.snapshotDurationMs || 0,
              details: { assistantMessageCount: baseline.count, responseTextLength: baseline.text.length, selectorCounts: baseline.selectorCounts, selectedDomSource: baseline.selectedSource, mainTextLength: baseline.mainTextLength, bodyTextLength: baseline.bodyTextLength, composerTextLength: baseline.composerTextLength, pageTitle: baseline.pageTitle, pageUrl: baseline.pageUrl, frameCount: baseline.frameCount, probeErrors: baseline.probeErrors }
            });
            item.execution = {
              phase: "submitting",
              completionMarker: createCompletionMarker(),
              baseline,
              promptFingerprint: require("crypto").createHash("sha256").update(String(item.text || "")).digest("hex"),
              preparedAt: new Date().toISOString(),
              conversationUrl: this.page.url()
            };
            this.persist();
            await this.sendPrompt(item.text, async () => {
              item.execution.phase = "submitted";
              item.execution.submittedAt = new Date().toISOString();
              item.execution.conversationUrl = this.page.url();
              if (this.state.featureProject) this.state.featureProject.chatConversationUrl = this.page.url();
              this.persist();
              this.log({ type: "prompt_submission_checkpointed", itemId: item.id, index: i + 1 });
            }, item.execution.completionMarker);
            response = await this.waitForCompletion(baseline, item.execution.completionMarker);
            item.response = response;
            item.execution.phase = "response_received";
            item.execution.responseReceivedAt = new Date().toISOString();
            this.persist();
          }

          item.response = response;
          item.error = null;

          if (item.kind === "feature_plan" && this.state.featureProject &&
              item.featureProjectId === this.state.featureProject.id) {
            this.state.featureProject.planResponse = String(response || "").slice(0, 60000);
            this.state.featureProject.planStatus = "ready";
            this.state.featureProject.status = "plan_ready";
            this.state.featureProject.planCompletedAt = new Date().toISOString();
            this.log({ type: "feature_plan_completed", repository: this.state.featureProject.repository });
          }

          if (item.kind === "feature" && this.state.featureProject) {
            const feature = this.state.featureProject.features.find(entry => entry.id === item.featureId);
            if (typeof this.onFeaturePushed !== "function") {
              throw new Error("Le contrôle automatique du push GitHub n'est pas configuré. La file Feature Development est arrêtée.");
            }
            const receipt = item.pushReceipt || extractGithubPushReceipt(response);
            item.pushReceipt = receipt;
            if (!isFeatureCiCheckpointPhase(item.execution && item.execution.phase)) {
              item.execution.phase = "push_verification";
              item.execution.pushVerificationStartedAt = new Date().toISOString();
            }
            this.persist();
            const workflow = await this.onFeaturePushed({ item, receipt, runner: this });
            item.workflowStatus = workflow;
            item.execution.phase = "push_verified";
            item.execution.pushVerifiedAt = new Date().toISOString();
            this.persist();
            item.patch = null;
            item.patchFiles = [];
            item.patchStatus = "not_required";
            item.patchError = null;
            if (feature) feature.status = "ci_passed";
            this.log({
              type: "feature_github_push_and_ci_passed",
              featureId: item.featureId,
              repository: receipt.repository,
              branch: receipt.branch,
              commit: receipt.commit,
              workflowStatus: workflow.status
            });
          }

          if (item.kind === "analysis" && this.state.analysis) {
            try {
              const report = parseStructuredFindings(response);
              this.state.analysis.findings = report.findings;
              this.state.analysis.categoryCoverage = report.categoryCoverage;
              this.state.analysis.reportSummary = report.summary;
              this.state.analysis.status = "review";
              this.state.analysis.parseError = null;
              this.state.analysis.completedAt = new Date().toISOString();
              this.log({ type: "analysis_report_parsed", findings: report.findings.length });
            } catch (parseError) {
              this.state.analysis.findings = [];
              this.state.analysis.status = "unparsed";
              this.state.analysis.parseError = parseError.message;
              this.log({ type: "analysis_report_unparsed", message: parseError.message });
            }
          }

          if (item.kind === "fix") {
            try {
              const parsedPatch = extractUnifiedPatch(response);
              item.patch = parsedPatch.patch;
              item.patchFiles = parsedPatch.files;
              item.patchStatus = "ready";
              item.patchError = null;
              this.log({ type: "fix_patch_ready", findingId: item.findingId, files: parsedPatch.files });
            } catch (patchError) {
              item.patch = null;
              item.patchFiles = [];
              item.patchStatus = "invalid";
              item.patchError = patchError.message;
              this.log({ type: "fix_patch_invalid", findingId: item.findingId, message: patchError.message });
            }
          }

          item.status = "completed";
          item.error = null;
          if (item.execution) {
            item.execution.phase = "completed";
            item.execution.completedAt = new Date().toISOString();
          }
          this.state.completed = this.state.queue.filter(p => p.status === "completed").length;
          this.state.currentIndex = i + 1;
          this.state.currentPrompt = null;
          this.persist();
          this.log({ type: "prompt_completed", index: i + 1, response });
        } catch (error) {
          item.status = this.stopRequested || (["feature", "feature_plan"].includes(item.kind) && getFeatureResumeAction(item) !== "manual_review") ? "interrupted" : "error";
          item.error = error.message;
          if (item.kind === "feature_plan" && this.state.featureProject) {
            this.state.featureProject.planStatus = "error";
            this.state.featureProject.status = "error";
          }
          if (item.kind === "feature" && this.state.featureProject) {
            const feature = this.state.featureProject.features.find(entry => entry.id === item.featureId);
            if (feature) feature.status = "error";
          }
          this.state.lastError = error.message;
          this.state.currentPrompt = item.text;
          this.state.status = this.stopRequested ? "stopped" : "error";
          if (this.state.activeOperation && this.state.activeOperation.status === "running") {
            this.state.activeOperation.status = this.stopRequested ? "interrupted" : "failed";
            this.state.activeOperation.message = error.message;
            this.state.activeOperation.finishedAt = new Date().toISOString();
          }
          this.state.finishedAt = new Date().toISOString();
          this.persist();
          this.log({ type: "prompt_error", index: i + 1, message: error.message });
          return;
        }

        if (i < this.state.queue.length - 1) {
          try {
            await this.wait(this.state.settings.betweenPromptsMs);
          } catch (error) {
            this.state.status = this.stopRequested ? "stopped" : "error";
            if (this.state.activeOperation && this.state.activeOperation.status === "running") {
              this.state.activeOperation.status = this.stopRequested ? "interrupted" : "failed";
              this.state.activeOperation.message = error.message;
              this.state.activeOperation.finishedAt = new Date().toISOString();
            }
            this.state.lastError = error.message;
            this.state.finishedAt = new Date().toISOString();
            this.persist();
            this.log({
              type: this.stopRequested ? "stopped_between_prompts" : "delay_error",
              index: i + 1,
              message: error.message
            });
            return;
          }
        }
      }

      this.state.status = "completed";
      this.state.featureRecovery = null;
      this.reportProgress("queue_completed", "Toutes les instructions de la file ont été traitées.");
      if (this.state.activeOperation && this.state.activeOperation.status === "running") {
        this.state.activeOperation.status = "completed";
        this.state.activeOperation.finishedAt = new Date().toISOString();
      }
      this.state.finishedAt = new Date().toISOString();
      this.state.currentPrompt = null;
      this.state.lastError = null;
      this.persist();
      this.log({ type: "queue_completed", completed: this.state.completed });
    } catch (error) {
      if (this.page && this.page.isClosed()) {
        this.browserReady = false;
        this.state.browserStatus = "closed";
      }
      this.state.status = this.stopRequested ? "stopped" : "error";
      if (this.state.activeOperation && this.state.activeOperation.status === "running") {
        this.state.activeOperation.status = this.stopRequested ? "interrupted" : "failed";
        this.state.activeOperation.message = error.message;
        this.state.activeOperation.finishedAt = new Date().toISOString();
      }
      this.state.lastError = error.message;
      this.state.finishedAt = new Date().toISOString();
      this.persist();
      this.log({ type: "runner_error", message: error.message });
    }
  }
}

module.exports = { AutomationRunner, normalizeCdpEndpoint, normalizeExtensionChannel, normalizeExtensionProfileDirectory, selectBrowserPage };
