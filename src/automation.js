const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright");

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class AutomationRunner {
  constructor({ state, persist, log }) {
    this.state = state;
    this.persist = persist;
    this.log = log;
    this.stopRequested = false;
    this.pauseRequested = false;
    this.pauseWaiters = [];
    this.context = null;
    this.page = null;
    this.userDataDir = path.join(__dirname, "..", "browser-profile");
  }

  pause() { this.pauseRequested = true; }
  resume() {
    this.pauseRequested = false;
    for (const resolve of this.pauseWaiters.splice(0)) resolve();
  }
  stop() {
    this.stopRequested = true;
    this.resume();
  }
  async checkpoint() {
    while (this.pauseRequested && !this.stopRequested) {
      await new Promise(resolve => this.pauseWaiters.push(resolve));
    }
    if (this.stopRequested) throw new Error("Stopped by user.");
  }

  async ensureBrowser() {
    fs.mkdirSync(this.userDataDir, { recursive: true });
    this.context = await chromium.launchPersistentContext(this.userDataDir, {
      headless: false,
      viewport: { width: 1440, height: 1000 },
      args: ["--disable-blink-features=AutomationControlled"]
    });
    this.page = this.context.pages()[0] || await this.context.newPage();
    await this.page.goto("https://chatgpt.com/", { waitUntil: "domcontentloaded", timeout: 60000 });
    console.log("Browser opened. Sign in to ChatGPT manually if requested.");
    // Wait for the composer. This gives the user time to complete a normal login.
    try {
      await this.page.locator('[data-testid="prompt-textarea"], textarea').first().waitFor({ state: "visible", timeout: 180000 });
    } catch {
      throw new Error("ChatGPT composer did not appear within 3 minutes. Check login, network, or browser page.");
    }
  }

  async composer() {
    const selectors = ['[data-testid="prompt-textarea"]', 'textarea[placeholder]', 'textarea'];
    for (const selector of selectors) {
      const loc = this.page.locator(selector).first();
      if (await loc.count() && await loc.isVisible().catch(() => false)) return loc;
    }
    throw new Error("Could not locate ChatGPT message composer. The ChatGPT interface may have changed.");
  }

  async sendPrompt(prompt) {
    const input = await this.composer();
    await input.fill(prompt);
    const sendCandidates = [
      '[data-testid="send-button"]',
      'button[aria-label*="Send"]',
      'button[aria-label*="Envoyer"]'
    ];
    let sent = false;
    for (const selector of sendCandidates) {
      const button = this.page.locator(selector).last();
      if (await button.count() && await button.isVisible().catch(() => false) && await button.isEnabled().catch(() => false)) {
        await button.click();
        sent = true;
        break;
      }
    }
    if (!sent) await input.press("Enter");
  }

  async isGenerating() {
    const selectors = [
      '[data-testid="stop-button"]',
      'button[aria-label*="Stop generating"]',
      'button[aria-label*="Stop streaming"]',
      'button[aria-label*="Arrêter"]'
    ];
    for (const selector of selectors) {
      if (await this.page.locator(selector).count() && await this.page.locator(selector).last().isVisible().catch(() => false)) return true;
    }
    return false;
  }

  async assistantSnapshot() {
    const messages = this.page.locator('[data-message-author-role="assistant"]');
    const count = await messages.count();
    if (count) return { count, text: (await messages.nth(count - 1).innerText().catch(() => "")).trim() };
    // Fallback for minor markup changes: use main content text.
    return { count: 0, text: (await this.page.locator("main").innerText().catch(() => "")).trim() };
  }

  async waitForCompletion(baseline) {
    const cfg = this.state.settings;
    const deadline = Date.now() + cfg.responseTimeoutMs;
    let last = "";
    let stable = 0;
    let sawGeneration = false;

    while (Date.now() < deadline) {
      await this.checkpoint();
      const generating = await this.isGenerating();
      if (generating) sawGeneration = true;
      const snapshot = await this.assistantSnapshot();
      const text = snapshot.text;
      const isNewResponse = snapshot.count > baseline.count || (text && text !== baseline.text);

      if (!generating && isNewResponse && text && text === last) stable++;
      else stable = 0;
      last = text;

      // Require a changed/new assistant response, no active generation, and stable output.
      if (!generating && isNewResponse && text && stable >= cfg.stableChecks) {
        return text;
      }
      await sleep(cfg.stableIntervalMs);
    }
    throw new Error("Timed out waiting for ChatGPT to finish. The prompt is marked failed; inspect the browser before retrying.");
  }

  async run() {
    try {
      await this.ensureBrowser();
      for (let i = this.state.currentIndex; i < this.state.queue.length; i++) {
        await this.checkpoint();
        const item = this.state.queue[i];
        if (item.status === "completed") continue;
        this.state.currentIndex = i;
        this.state.currentPrompt = item.text;
        item.status = "running";
        item.attempts++;
        this.persist();
        this.log({ type: "prompt_started", index: i + 1, prompt: item.text });

        try {
          const baseline = await this.assistantSnapshot();
          await this.sendPrompt(item.text);
          const response = await this.waitForCompletion(baseline);
          item.response = response;
          item.status = "completed";
          item.error = null;
          this.state.completed++;
          this.log({ type: "prompt_completed", index: i + 1, response });
          this.state.currentIndex = i + 1;
          this.persist();
          if (i < this.state.queue.length - 1) await sleep(this.state.settings.betweenPromptsMs);
        } catch (err) {
          item.status = "error";
          item.error = err.message;
          this.state.lastError = err.message;
          this.log({ type: "prompt_error", index: i + 1, message: err.message });
          this.persist();
          this.state.status = this.stopRequested ? "stopped" : "error";
          this.state.finishedAt = new Date().toISOString();
          return;
        }
      }
      this.state.status = "completed";
      this.state.finishedAt = new Date().toISOString();
      this.state.currentPrompt = null;
      this.persist();
      this.log({ type: "queue_completed", completed: this.state.completed });
    } catch (err) {
      this.state.status = this.stopRequested ? "stopped" : "error";
      this.state.lastError = err.message;
      this.state.finishedAt = new Date().toISOString();
      this.persist();
      this.log({ type: "runner_error", message: err.message });
    } finally {
      if (this.context) await this.context.close().catch(() => {});
    }
  }
}

module.exports = { AutomationRunner };
