"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "../public/style.css"), "utf8");

test("multi-chat exposes accessible live feedback for selection and start results", () => {
  assert.match(html, /id="parallelSelectionFeedback"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(html, /id="parallelActionFeedback"[^>]*role="status"[^>]*aria-live="polite"/);
});

test("multi-chat selection feedback updates on every selection change", () => {
  assert.match(app, /\$\("parallelTabsSelect"\)\.addEventListener\("change", \(\) => \{/);
  assert.match(app, /parallelSelectionInitialized = true/);
  assert.match(app, /Select at least 2 distinct conversations/);
  assert.match(app, /Load at least 2 valid pending general prompts/);
  assert.match(app, /Connect the browser first/);
  assert.match(app, /Ready to start/);
  assert.match(app, /exactly one prompt/);
  assert.match(app, /one prompt is required per selected tab/);
});

test("starting multi-chat reports progress, per-conversation assignments and failures", () => {
  assert.match(app, /Starting parallel execution/);
  assert.match(app, /Parallel execution started successfully/);
  assert.match(app, /"1 prompt assigned"/);
  assert.match(app, /one prompt per conversation/);
  assert.match(app, /Start failed:/);
  assert.match(app, /No parallel run was confirmed/);
});

test("interrupted, stopped and failed parallel runs expose the recovery action", () => {
  const server = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
  const resumeRoute = server.slice(server.indexOf('app.post("/api/parallel/resume"'), server.indexOf('app.post("/api/start"'));
  assert.match(app, /\["interrupted", "stopped", "error"\]\.includes\(parallelRun\.status\)/);
  assert.match(app, /hasIncompleteParallelRun\(parallelRun, queue\)/);
  assert.match(app, /Resume the unfinished parallel run before starting a new one/);
  assert.match(app, /\["interrupted", "stopped", "error"\]\.includes\(run\.status\)/);
  assert.match(resumeRoute, /!\["interrupted", "stopped", "error"\]\.includes\(parallelRun\.status\)/);
  assert.match(html, /Resume interrupted or failed conversations/);
});

test("parallel resume stays disabled until failed commands assigned to the run are reset", () => {
  assert.match(app, /const assignedPromptIds = new Set\(workers\.flatMap\(worker =>/);
  assert.match(app, /assignedPromptIds\.has\(String\(item\.id\)\).*\["error", "needs_review"\]\.includes\(item\.status\)/);
  assert.match(app, /resumeButton\.disabled = !resumableStatus \|\| !integrity\.valid \|\| !browserConnected \|\| hasFailedAssignedPrompts/);
  assert.match(app, /Reset failed commands with Retry before resuming this run/);
  assert.match(app, /Reset failed commands with Retry before resuming\./);
});

test("parallel resume confirmation and success feedback cover failed preflight runs", () => {
  assert.match(app, /Reprendre les conversations parallèles interrompues, arrêtées ou échouées/);
  assert.match(app, /Les conversations interrompues, arrêtées ou échouées reprennent leurs commandes non terminées/);
  assert.match(app, /Failed · reset commands to resume/);
  assert.match(app, /Stopped · resumable/);
});

test("multi-chat feedback has distinct informational, success and error states", () => {
  assert.match(css, /\.parallel-feedback\.info/);
  assert.match(css, /\.parallel-feedback\.success/);
  assert.match(css, /\.parallel-feedback\.error/);
});


test("Multi-Chat exposes direct pause, resume and stop controls inside its own panel", () => {
  for (const id of ["pauseParallelBtn", "resumePausedParallelBtn", "stopParallelBtn"]) {
    assert.ok(html.includes('id="' + id + '"'), "Missing inline parallel control " + id);
    assert.ok(app.includes('$("' + id + '").addEventListener'), "Missing handler for " + id);
  }
  assert.ok(app.includes('runParallelControl("/api/pause")'));
  assert.ok(app.includes('runParallelControl("/api/resume")'));
  assert.ok(app.includes('runParallelControl("/api/stop"'));
});

test("parallel UI prevents duplicate actions while an API request is pending", () => {
  assert.ok(app.includes("let parallelActionBusy = false"));
  assert.ok(app.includes("if (parallelActionBusy) return"));
  assert.ok(app.includes("A Multi-Chat action is already being processed"));
});

test("inconsistent historical assignments are visible and cannot be resumed silently", () => {
  assert.ok(app.includes("getParallelRunIntegrity(run, queue)"));
  assert.ok(app.includes("Load a new queue to clear missing or duplicated task assignments"));
  assert.ok(app.includes("The saved parallel run has missing or duplicate assignments"));
});

test("parallel controls only appear for valid running or paused run states", () => {
  assert.ok(app.includes('pauseButton.hidden = run.status !== "running"'));
  assert.ok(app.includes('resumePausedButton.hidden = run.status !== "paused"'));
  assert.ok(app.includes('stopButton.hidden = !["running", "paused"].includes(run.status)'));
});


test("Multi-Tab offers managed headless conversation creation and an accessible status", () => {
  assert.match(html, /id="parallelManagedTabCount"/);
  assert.match(html, /id="createHeadlessParallelTabsBtn"/);
  assert.match(html, /id="parallelManagedFeedback"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(app, /\/api\/browser\/managed\/tabs/);
  assert.match(app, /Switch to visible sign-in browser/);
  assert.match(app, /populateChatGptTabs\(result\.tabs, \{ selectAll: true \}\)/);
});

test("managed headless sessions count as connected for parallel start and resume", () => {
  const server = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
  assert.match(server, /isRunnerConnected\(runner\)/);
  assert.match(server, /selectRunnerPage\(runner, contextIndex, pageIndex\)/);
  assert.match(server, /findRunnerPage\(runner, record\.tab\.url/);
});

test("multi-tab assignment copy never reports a prompt as sent before the worker confirms it", () => {
  assert.match(app, /prompt assigned/);
  assert.doesNotMatch(app, /un prompt envoyé à chacune/);
});
