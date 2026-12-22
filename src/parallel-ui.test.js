"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  summarizeParallelQueue,
  getAssignmentCounts,
  hasIncompleteParallelRun
} = require("../public/parallel-ui");

function prompts(count) {
  return Array.from({ length: count }, (_value, index) => ({
    id: "prompt-" + (index + 1), status: "pending", text: "Prompt " + (index + 1)
  }));
}

test("counts only valid general prompts for parallel execution", () => {
  const queue = prompts(3);
  queue.push({ id: "feature-1", status: "pending", kind: "feature", text: "Feature task" });
  queue.push({ id: "done-1", status: "completed", kind: "feature", text: "Already done" });
  const result = summarizeParallelQueue(queue);
  assert.equal(result.eligiblePending, 3);
  assert.equal(result.specializedPending, 1);
});

test("blocks parallel start when the queue contains unfinished non-pending work", () => {
  const queue = prompts(2);
  queue.push({ id: "interrupted-1", status: "interrupted", text: "Interrupted prompt" });
  queue.push({ id: "failed-1", status: "error", text: "Failed prompt" });
  const result = summarizeParallelQueue(queue);
  assert.equal(result.blockedStatuses, 2);
  assert.equal(result.failedItems, 1);
});

test("detects malformed and duplicate queue IDs even when the item is completed", () => {
  const queue = prompts(2);
  queue[1].id = queue[0].id;
  queue.push({ status: "completed", text: "Missing ID" });
  const result = summarizeParallelQueue(queue);
  assert.equal(result.duplicateIds, 1);
  assert.equal(result.missingIds, 1);
});

test("ignores empty prompts but excludes oversized prompts from eligible work", () => {
  const queue = prompts(2);
  queue.push({ id: "empty", status: "pending", text: "   " });
  queue.push({ id: "large", status: "pending", text: "x".repeat(30001) });
  const result = summarizeParallelQueue(queue);
  assert.equal(result.eligiblePending, 2);
  assert.equal(result.emptyPending, 1);
  assert.equal(result.oversizedPending, 1);
});

test("matches the backend 30,000-character prompt boundary", () => {
  const queue = [{ id: "ok", status: "pending", text: "x".repeat(30000) }];
  assert.equal(summarizeParallelQueue(queue).eligiblePending, 1);
  queue[0].text += "x";
  assert.equal(summarizeParallelQueue(queue).oversizedPending, 1);
});

test("round-robin assignment preview matches the server distribution algorithm", () => {
  assert.deepEqual(getAssignmentCounts(7, 3), [3, 2, 2]);
  assert.deepEqual(getAssignmentCounts(2, 8), [1, 1, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(getAssignmentCounts(7, 0), []);
  assert.deepEqual(getAssignmentCounts(7, 99), [1, 1, 1, 1, 1, 1, 1, 0]);
});

test("unfinished-run detection considers only IDs assigned to the saved parallel run", () => {
  const run = { workers: [{ itemIds: ["a", "b"] }] };
  assert.equal(hasIncompleteParallelRun(run, [
    { id: "a", status: "completed" },
    { id: "b", status: "interrupted" },
    { id: "unrelated", status: "pending" }
  ]), true);
  assert.equal(hasIncompleteParallelRun(run, [
    { id: "a", status: "completed" },
    { id: "b", status: "completed" },
    { id: "unrelated", status: "pending" }
  ]), false);
});

test("missing assigned queue records do not become false resumable work", () => {
  assert.equal(hasIncompleteParallelRun({ workers: [{ itemIds: ["missing"] }] }, []), false);
  assert.equal(hasIncompleteParallelRun(null, []), false);
});

test("dashboard exposes explicit multi-chat selection controls and readable assignment preview", () => {
  const html = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "public", "index.html"), "utf8");
  const app = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "public", "app.js"), "utf8");
  for (const id of ["selectParallelTabsBtn", "clearParallelTabsBtn", "parallelSelectedCount", "parallelDistributionPreview"]) {
    assert.ok(html.includes('id="' + id + '"'), "Missing " + id);
  }
  assert.ok(html.includes("Choose 2 distinct chats"));
  assert.ok(app.includes("Round-robin preview:"));
});

test("parallel UI restores selected conversation URLs after tab indexes are refreshed", () => {
  const app = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "public", "app.js"), "utf8");
  assert.ok(app.includes("const previousSelectedUrls = new Set"));
  assert.ok(app.includes("preservePreviousSelection"));
  assert.ok(app.includes("previousSelectedUrls.has(normalizedUrl)"));
});
