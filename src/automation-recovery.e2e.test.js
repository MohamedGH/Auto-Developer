"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { AutomationRunner } = require("./automation");
const { recoverFeatureQueue } = require("./feature-resume");

const CONVERSATION_URL = "https://chatgpt.com/c/automation-recovery-e2e";

class FakeLocator {
  constructor(page, selector, scope = "page") {
    this.page = page;
    this.selector = selector;
    this.scope = scope;
  }

  first() { return this; }
  last() { return this; }

  nth() {
    const scope = this.scope === "assistantCollection" ? "assistantMessage" : this.scope;
    return new FakeLocator(this.page, this.selector, scope);
  }

  locator(selector) {
    return new FakeLocator(this.page, selector, "assistantContent");
  }

  async count() {
    const shared = this.page.shared;
    if (this.selector === '[data-testid="prompt-textarea"]') return 1;
    if (this.selector === '[data-testid="send-button"]') return 1;
    if (this.selector === '[data-message-author-role="user"]') return shared.userCount;
    if (this.selector === '[data-message-author-role="assistant"]') {
      return shared.assistantText ? 1 : 0;
    }
    if (this.selector === ".markdown") return shared.assistantText ? 1 : 0;
    return 0;
  }

  async isVisible() {
    if (this.selector === '[data-testid="prompt-textarea"]' ||
        this.selector === '[data-testid="send-button"]') return true;
    if (this.scope === "assistantMessage" || this.scope === "assistantContent") {
      return Boolean(this.page.shared.assistantText);
    }
    return this.selector === ".markdown" && Boolean(this.page.shared.assistantText);
  }

  async isEnabled() {
    return true;
  }

  async isClosed() {
    return this.page.closed;
  }

  async fill(value) {
    this.page.shared.composerValue = String(value);
  }

  async press(key) {
    if (key === "Enter") this.page.submitCurrentPrompt();
  }

  async click() {
    if (this.selector === '[data-testid="send-button"]') {
      this.page.submitCurrentPrompt();
    }
  }

  async getAttribute(name) {
    if (this.scope === "assistantMessage") {
      if (name === "data-message-id" || name === "id") return "assistant-message-1";
    }
    return null;
  }

  async innerText() {
    if (this.selector === '[data-testid="prompt-textarea"]') return this.page.shared.composerValue;
    if (this.scope === "assistantMessage" || this.scope === "assistantContent" ||
        this.selector === ".markdown") return this.page.shared.assistantText || "";
    return "";
  }

  async evaluate(callback) {
    if (this.selector === '[data-testid="prompt-textarea"]') {
      return callback({ value: this.page.shared.composerValue, innerText: this.page.shared.composerValue });
    }
    const text = this.page.shared.assistantText || "";
    return callback({ textContent: text, innerText: text });
  }
}

class FakeFrame {
  constructor(shared) {
    this.shared = shared;
  }

  url() { return this.shared.frameUrl || CONVERSATION_URL; }
  name() { return this.shared.frameName || ""; }

  async evaluate(_callback, marker) {
    assert.equal(marker, this.shared.expectedMarker);
    return this.shared.frameScanResult;
  }
}

class FakePage {
  constructor(shared) {
    this.shared = shared;
    this.closed = false;
  }

  locator(selector) {
    const scope = selector === '[data-message-author-role="assistant"]'
      ? "assistantCollection"
      : "page";
    return new FakeLocator(this, selector, scope);
  }

  isClosed() {
    return this.closed;
  }

  frames() {
    return this.shared.fakeFrames || [];
  }

  mainFrame() {
    return this.shared.mainFrame || null;
  }

  url() {
    return CONVERSATION_URL;
  }

  // Match the Playwright Page API used by assistantSnapshot() diagnostics.
  async title() {
    return "ChatGPT — conversation de test";
  }

  submitCurrentPrompt() {
    const shared = this.shared;
    const prompt = shared.composerValue;
    const marker = prompt.match(/AUTO_DEV_DONE_[A-F0-9]{32}/);
    assert.ok(marker, "The submitted ChatGPT prompt must contain its unique completion marker.");

    shared.sendCount += 1;
    shared.userCount += 1;
    shared.composerValue = "";
    shared.marker = marker[0];
    shared.assistantText = "La tâche demandée est terminée.\n" + shared.marker;
  }
}

class DisconnectingRunner extends AutomationRunner {
  async sendPrompt(prompt, onAccepted, marker) {
    await super.sendPrompt(prompt, onAccepted, marker);
    // Simulate the real Playwright "disconnected" event after ChatGPT accepted
    // the prompt and the submitted checkpoint was persisted.
    this.browser.emit("disconnected");
  }
}

function createState() {
  const item = {
    id: "feature-plan-e2e",
    index: 0,
    kind: "feature_plan",
    featureProjectId: "project-e2e",
    label: "Feature plan E2E",
    text: "Analyse le dépôt et prépare le plan.",
    status: "pending",
    attempts: 0,
    response: "",
    error: null
  };

  return {
    status: "running",
    currentIndex: 0,
    completed: 0,
    currentPrompt: null,
    queue: [item],
    settings: {
      responseTimeoutMs: 3000,
      stableIntervalMs: 5,
      stableChecks: 2,
      betweenPromptsMs: 0
    },
    featureProject: {
      id: "project-e2e",
      repository: "owner/repository",
      status: "planning",
      planStatus: "pending",
      planResponse: null,
      chatConversationUrl: CONVERSATION_URL,
      features: []
    },
    browserStatus: "ready"
  };
}

function attachFakeBrowser(runner, page) {
  const browser = new EventEmitter();
  runner.browser = browser;
  runner.connectionMode = "cdp";
  runner.context = {};
  runner.page = page;
  runner.browserReady = true;
  runner.watchBrowserConnection(browser);
}

test("end-to-end: resumes a marked ChatGPT answer after browser disconnection without resending the prompt", async () => {
  const sharedBrowserState = {
    userCount: 0,
    sendCount: 0,
    composerValue: "",
    assistantText: "",
    marker: null
  };
  const state = createState();
  const events = [];
  const persist = () => {};
  const log = event => events.push(event);

  const firstRunner = new DisconnectingRunner({ state, persist, log });
  attachFakeBrowser(firstRunner, new FakePage(sharedBrowserState));

  // First execution: ChatGPT accepts the prompt, the marker is persisted, then
  // Playwright disconnects before the runner can save the assistant response.
  await firstRunner.run();

  assert.equal(sharedBrowserState.sendCount, 1, "The initial prompt must be sent exactly once.");
  assert.equal(state.queue[0].status, "interrupted");
  assert.equal(state.queue[0].execution.phase, "submitted");
  assert.equal(state.queue[0].execution.completionMarker, sharedBrowserState.marker);
  assert.match(sharedBrowserState.assistantText, new RegExp(sharedBrowserState.marker));
  assert.ok(events.some(event => event.type === "browser_disconnected"));

  // Simulate process restart: state.json is restored, queue recovery chooses
  // recover_response, and the same ChatGPT conversation is reattached.
  const restoredState = JSON.parse(JSON.stringify(state));
  const recovery = recoverFeatureQueue(restoredState);
  assert.equal(recovery.status, "ready");
  assert.equal(recovery.items[0].action, "recover_response");
  assert.equal(restoredState.queue[0].execution.completionMarker, sharedBrowserState.marker);

  const resumedRunner = new AutomationRunner({ state: restoredState, persist, log });
  attachFakeBrowser(resumedRunner, new FakePage(sharedBrowserState));
  await resumedRunner.run();

  assert.equal(sharedBrowserState.sendCount, 1, "Resume must not submit the prompt a second time.");
  assert.equal(sharedBrowserState.userCount, 1, "The ChatGPT conversation must contain only the original user prompt.");
  assert.equal(restoredState.queue[0].status, "completed");
  assert.equal(restoredState.queue[0].execution.phase, "completed");
  assert.equal(restoredState.queue[0].response, "La tâche demandée est terminée.");
  assert.equal(restoredState.featureProject.planResponse, "La tâche demandée est terminée.");
  assert.equal(restoredState.featureProject.planStatus, "ready");
  assert.ok(events.some(event => event.type === "response_detected" &&
    event.completionSignal === "explicit_marker"));
  const operationEvents = events.filter(event => event.type === "debug_operation");
  assert.ok(operationEvents.some(event => event.step === "send_prompt" && event.phase === "started"));
  assert.ok(operationEvents.some(event => event.step === "fill_composer" && event.phase === "finished"));
  assert.ok(operationEvents.some(event => event.step === "locate_send_control" && event.phase === "sampled"));
  assert.ok(operationEvents.some(event => event.step === "confirm_prompt_acceptance" && event.phase === "finished"));
  assert.ok(operationEvents.some(event => event.step === "wait_for_completion" && event.phase === "finished"));
  assert.ok(operationEvents.some(event => event.step === "capture_baseline" && event.group === "dom"));
  assert.ok(operationEvents.filter(event => event.type === "debug_operation")
    .every(event => event.operationId && event.group && event.step && event.label));
  assert.ok(events.some(event => event.type === "feature_resume_response_reused") === false);
});


test("finds the completion marker in generic DOM text nodes when ChatGPT message selectors are absent", async () => {
  const marker = "AUTO_DEV_DONE_0123456789ABCDEF0123456789ABCDEF";
  const shared = {
    expectedMarker: marker,
    frameUrl: CONVERSATION_URL,
    frameScanResult: {
      scannedTextNodes: 84,
      occurrenceCount: 2,
      hits: [
        { ancestors: [{ text: "User prompt and instructions " + marker, depth: 0, tag: "p", messageRole: "user", role: "", testId: "", className: "" }] },
        { ancestors: [{ text: "Réponse récupérée depuis un conteneur DOM générique.\n" + marker, depth: 0, tag: "div", messageRole: "", role: "", testId: "", className: "" }] }
      ]
    }
  };
  shared.fakeFrames = [new FakeFrame(shared)];
  const runner = new AutomationRunner({ state: createState(), persist: () => {}, log: () => {} });
  runner.page = new FakePage(shared);

  const result = await runner.findCompletionMarkerInFrames(marker);

  assert.equal(result.diagnostic.frameCount, 1);
  assert.equal(result.diagnostic.occurrenceCount, 2);
  assert.equal(result.diagnostic.matched, true);
  assert.match(result.match.response, /^Réponse récupérée depuis un conteneur DOM générique\./);
});

test("does not mistake the marker in the submitted user prompt for a completed assistant answer", async () => {
  const marker = "AUTO_DEV_DONE_FEDCBA9876543210FEDCBA9876543210";
  const shared = {
    expectedMarker: marker,
    frameScanResult: {
      scannedTextNodes: 42,
      occurrenceCount: 1,
      hits: [
        { ancestors: [{ text: "User prompt only " + marker, depth: 0, tag: "p", messageRole: "", role: "", testId: "", className: "" }] }
      ]
    }
  };
  shared.fakeFrames = [new FakeFrame(shared)];
  const runner = new AutomationRunner({ state: createState(), persist: () => {}, log: () => {} });
  runner.page = new FakePage(shared);

  const result = await runner.findCompletionMarkerInFrames(marker);

  assert.equal(result.match, null);
  assert.equal(result.diagnostic.matched, false);
  assert.equal(result.diagnostic.rejectionReason, "single_marker_occurrence_not_confirmed_as_assistant");
});

test("accepts a single rendered marker when the DOM explicitly identifies its ancestor as assistant content", async () => {
  const marker = "AUTO_DEV_DONE_11111111111111111111111111111111";
  const shared = {
    expectedMarker: marker,
    frameScanResult: {
      scannedTextNodes: 18,
      occurrenceCount: 1,
      hits: [
        { ancestors: [{ text: "Réponse ChatGPT identifiée explicitement.\n" + marker, depth: 0, tag: "div", messageRole: "assistant", role: "", testId: "", className: "" }] }
      ]
    }
  };
  shared.fakeFrames = [new FakeFrame(shared)];
  const runner = new AutomationRunner({ state: createState(), persist: () => {}, log: () => {} });
  runner.page = new FakePage(shared);

  const result = await runner.findCompletionMarkerInFrames(marker);

  assert.equal(result.diagnostic.matched, true);
  assert.equal(result.match.response, "Réponse ChatGPT identifiée explicitement.");
});
