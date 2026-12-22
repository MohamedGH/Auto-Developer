const fs = require("node:fs");
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  AutomationRunner,
  normalizeCdpEndpoint,
  normalizeExtensionProfileDirectory,
  selectBrowserPage
} = require("./automation");

function createFakeBrowser(pages) {
  const context = { pages: () => pages };
  const browser = {
    closeCalls: 0,
    processStillOpen: true,
    contexts: () => [context],
    on() {},
    async close() {
      this.closeCalls += 1;
      // Simulate Playwright disconnecting its CDP client, not terminating Chrome.
    }
  };
  return { browser, context };
}

function createRunner(browser) {
  const state = {};
  const browserType = {
    lastEndpoint: null,
    async connectOverCDP(endpoint) {
      this.lastEndpoint = endpoint;
      return browser;
    }
  };
  const runner = new AutomationRunner({
    state,
    persist() {},
    log() {},
    browserType
  });
  return { runner, state, browserType };
}

test("accepts loopback CDP endpoints and built-in Chrome or Edge remote-debugging channels", () => {
  assert.equal(normalizeCdpEndpoint("http://127.0.0.1:9222"), "http://127.0.0.1:9222");
  assert.equal(normalizeCdpEndpoint("http://localhost:9222/"), "http://localhost:9222");
  assert.equal(normalizeCdpEndpoint("ws://[::1]:9222/devtools/browser/id"), "ws://[::1]:9222/devtools/browser/id");
  assert.equal(normalizeCdpEndpoint("remote-debugging://chrome"), "remote-debugging://chrome");
  assert.equal(normalizeCdpEndpoint("remote-debugging://msedge"), "remote-debugging://msedge");
  assert.equal(normalizeCdpEndpoint("remote-debugging://chrome-beta"), "remote-debugging://chrome-beta");
});

test("rejects remote hosts, credentials, and unsupported protocols", () => {
  assert.throws(() => normalizeCdpEndpoint("http://192.168.1.20:9222"), /only connects.*this computer/i);
  assert.throws(() => normalizeCdpEndpoint("http://user:pass@127.0.0.1:9222"), /credentials/i);
  assert.throws(() => normalizeCdpEndpoint("file:///tmp/browser"), /HTTP, WebSocket, or a supported remote-debugging channel/i);
  assert.throws(() => normalizeCdpEndpoint("remote-debugging://firefox"), /Unsupported remote-debugging browser/i);
  assert.throws(() => normalizeCdpEndpoint("remote-debugging://chrome/Profile 1"), /Use only a browser channel URL/i);
  assert.throws(() => normalizeCdpEndpoint("remote-debugging://user@chrome"), /Use only a browser channel URL/i);
});

test("normalizes Chrome profile folder names and rejects path traversal", () => {
  assert.equal(normalizeExtensionProfileDirectory("Default"), "Default");
  assert.equal(normalizeExtensionProfileDirectory(" Profile 1 "), "Profile 1");
  assert.throws(() => normalizeExtensionProfileDirectory("..\\Profile 1"), /only the Chrome profile folder name/i);
  assert.throws(() => normalizeExtensionProfileDirectory("Profile/1"), /only the Chrome profile folder name/i);
});

test("selects the requested context and tab", () => {
  const first = { isClosed: () => false };
  const second = { isClosed: () => false };
  const browser = { contexts: () => [{ pages: () => [first, second] }] };
  assert.equal(selectBrowserPage(browser, 0, 1).page, second);
});

test("rejects a stale or invalid tab selection", () => {
  const browser = { contexts: () => [{ pages: () => [] }] };
  assert.throws(() => selectBrowserPage(browser, 2, 0), /no longer available/i);
  assert.throws(() => selectBrowserPage(browser, 0, -1), /valid browser window and tab/i);
});

test("discovers tabs through Chrome's built-in remote-debugging channel", async () => {
  const pages = [
    { isClosed: () => false, title: async () => "ChatGPT", url: () => "https://chatgpt.com/c/123" }
  ];
  const { browser } = createFakeBrowser(pages);
  const { runner, browserType } = createRunner(browser);
  const tabs = await runner.listBrowserTabs("remote-debugging://chrome");
  assert.equal(browserType.lastEndpoint, "remote-debugging://chrome");
  assert.equal(tabs.length, 1);
  assert.equal(browser.closeCalls, 1);
});

test("shows the built-in remote-debugging permission when the channel cannot be reached", async () => {
  const runner = new AutomationRunner({
    state: {},
    persist() {},
    log() {},
    browserType: {
      async connectOverCDP() {
        const error = new Error("connect ECONNREFUSED");
        error.code = "ECONNREFUSED";
        throw error;
      }
    }
  });
  await assert.rejects(
    () => runner.listBrowserTabs("remote-debugging://chrome"),
    /chrome:\/\/inspect\/#remote-debugging.*Allow remote debugging for this browser instance/i
  );
});

test("discovers tabs and disconnects its temporary CDP client", async () => {
  const pages = [
    { isClosed: () => false, title: async () => "ChatGPT", url: () => "https://chatgpt.com/c/123" },
    { isClosed: () => false, title: async () => "Docs", url: () => "https://example.com" }
  ];
  const { browser } = createFakeBrowser(pages);
  const { runner } = createRunner(browser);
  const tabs = await runner.listBrowserTabs("http://127.0.0.1:9222");
  assert.equal(tabs.length, 2);
  assert.equal(tabs[0].title, "ChatGPT");
  assert.equal(tabs[1].pageIndex, 1);
  assert.equal(browser.closeCalls, 1);
  assert.equal(browser.processStillOpen, true);
});

test("attaches to the chosen ChatGPT tab and disconnects without closing Chrome", async () => {
  const pages = [
    { isClosed: () => false, title: async () => "Other", url: () => "https://example.com" },
    { isClosed: () => false, title: async () => "ChatGPT", url: () => "https://chatgpt.com/c/123" }
  ];
  const { browser, context } = createFakeBrowser(pages);
  const { runner, state } = createRunner(browser);
  runner.waitForComposer = async () => {};
  const selected = await runner.attachBrowser("http://127.0.0.1:9222", 0, 1);
  assert.equal(selected.title, "ChatGPT");
  assert.equal(runner.context, context);
  assert.equal(runner.page, pages[1]);
  assert.equal(state.browserStatus, "ready");
  assert.equal(state.browserMode, "attached");

  await runner.closeBrowser();
  assert.equal(browser.closeCalls, 1);
  assert.equal(browser.processStillOpen, true);
  assert.equal(runner.page, null);
});

test("starts an extension session, selects one shared tab and disconnects safely", async () => {
  const pages = [
    { isClosed: () => false, title: async () => "ChatGPT", url: () => "https://chatgpt.com/c/123" }
  ];
  const { browser, context } = createFakeBrowser(pages);
  browser.isConnected = () => true;
  const { runner, state, browserType } = createRunner(browser);
  runner.waitForComposer = async () => {};
  const tabs = await runner.openBrowserExtension("chrome", "Profile 1");
  assert.equal(browserType.lastEndpoint, "extension://chrome/Profile%201");
  assert.equal(tabs.length, 1);
  assert.equal(state.browserStatus, "selecting");
  assert.equal(state.browserMode, "extension");

  const selected = await runner.selectConnectedBrowserTab(0, 0);
  assert.equal(selected.title, "ChatGPT");
  assert.equal(runner.context, context);
  assert.equal(runner.page, pages[0]);
  assert.equal(state.browserStatus, "ready");

  await runner.closeBrowser();
  assert.equal(browser.closeCalls, 1);
  assert.equal(browser.processStillOpen, true);
});

test("rejects unsupported extension browser channels", async () => {
  const { runner } = createRunner({ contexts: () => [], close: async () => {}, on() {} });
  await assert.rejects(() => runner.openBrowserExtension("firefox"), /supported Chromium browser/i);
});

test("composer discovery supports the current ChatGPT prompt textarea id and semantic contenteditables", () => {
  const automation = require("./automation");
  const source = fs.readFileSync(require.resolve("./automation"), "utf8");
  assert.match(source, /'\[data-testid="prompt-textarea"\]'/);
  assert.match(source, /'div\[contenteditable="true"\]\[data-testid\]'/);
  assert.match(source, /'textarea\[placeholder\]'/);
  assert.match(source, /'\[contenteditable="true"\]\[role="textbox"\]'/);
  assert.match(source, /pageInfo/);
  assert.match(source, /Composer probe:/);
  assert.equal(typeof automation.AutomationRunner, "function");
});
test("beginRun clears a previous stop request before a new operation", async () => {
  const { runner } = createRunner({ contexts: () => [], close: async () => {}, on() {} });
  runner.stop();
  assert.equal(runner.stopRequested, true);
  runner.beginRun();
  assert.equal(runner.stopRequested, false);
  assert.equal(runner.pauseRequested, false);
  await runner.checkpoint();
});


test("refuses a foreign or insecure page before probing or using its composer", async () => {
  for (const url of [
    "https://example.com/",
    "http://chatgpt.com/c/123",
    "https://user@chatgpt.com/c/123",
    "https://chatgpt.com:8443/c/123"
  ]) {
    const { runner } = createRunner({ contexts: () => [], close: async () => {}, on() {} });
    runner.page = { url: () => url, isClosed: () => false };
    let composerProbed = false;
    runner.checkpoint = async () => {};
    runner.findComposer = async () => { composerProbed = true; return { fill: async () => {} }; };
    await assert.rejects(() => runner.waitForComposerInternal(10), /secure ChatGPT conversation/i, url);
    assert.equal(composerProbed, false, url);
  }
});

test("rechecks the live ChatGPT origin while waiting for its composer", async () => {
  const { runner } = createRunner({ contexts: () => [], close: async () => {}, on() {} });
  let currentUrl = "https://chatgpt.com/c/123";
  runner.page = { url: () => currentUrl, isClosed: () => false };
  runner.checkpoint = async () => {};
  runner.findComposer = async () => {
    currentUrl = "https://example.com/";
    return null;
  };
  await assert.rejects(() => runner.waitForComposerInternal(100), /left the secure ChatGPT origin/i);
});
