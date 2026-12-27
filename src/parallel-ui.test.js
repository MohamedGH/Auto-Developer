"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  summarizeParallelQueue,
  getAssignmentCounts,
  hasIncompleteParallelRun,
  getParallelRunIntegrity,
  selectParallelTabKeys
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

test("one-to-one prompt assignment preview matches the server without implying round-robin processing", () => {
  assert.deepEqual(getAssignmentCounts(7, 3), [1, 1, 1]);
  assert.deepEqual(getAssignmentCounts(2, 8), [1, 1, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(getAssignmentCounts(7, 0), []);
  assert.deepEqual(getAssignmentCounts(7, 99), [1, 1, 1, 1, 1, 1, 1, 0]);
});

test("headless new-chat pages may share the home URL only when they are distinct managed pages", () => {
  const tabs = Array.from({ length: 3 }, (_value, index) => ({
    contextIndex: 0, pageIndex: index, url: "https://chatgpt.com/", isNewConversation: true
  }));
  assert.equal(require("../public/parallel-ui").hasUniqueParallelTabs(tabs), true);
  assert.deepEqual(Array.from(selectParallelTabKeys(tabs, [], false)), ["0:0", "0:1"]);
  assert.deepEqual(
    Array.from(selectParallelTabKeys(tabs, ["https://chatgpt.com/"], true, ["0:1", "0:2"])),
    ["0:1", "0:2"]
  );
  assert.equal(require("../public/parallel-ui").hasUniqueParallelTabs(
    tabs.map(tab => ({ ...tab, isNewConversation: false }))
  ), false);
  assert.equal(require("../public/parallel-ui").hasUniqueParallelTabs([
    { ...tabs[0], url: "https://chatgpt.com/c/shared" },
    { ...tabs[1], url: "https://chatgpt.com/c/shared" }
  ]), false);
});

test("unfinished-run detection considers only IDs assigned to the saved parallel run", () => {
  const run = { workers: [{ id: "worker-1", itemIds: ["a", "b"] }] };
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

test("missing assigned queue records fail closed and remain visible as an inconsistent run", () => {
  const run = { workers: [{ id: "worker-1", itemIds: ["missing"] }] };
  assert.equal(hasIncompleteParallelRun(run, []), true);
  assert.equal(getParallelRunIntegrity(run, []).valid, false);
  assert.equal(hasIncompleteParallelRun(null, []), false);
});

test("conversation selection survives refreshed tab indexes and ignores duplicate URLs", () => {
  const refreshed = [
    { contextIndex: 1, pageIndex: 8, url: "https://chatgpt.com/c/b" },
    { contextIndex: 0, pageIndex: 9, url: "https://chatgpt.com/c/a?model=auto" },
    { contextIndex: 1, pageIndex: 10, url: "https://chatgpt.com/c/a#latest" },
    { contextIndex: 2, pageIndex: 11, url: "https://chatgpt.com/c/c" }
  ];
  assert.deepEqual(
    Array.from(selectParallelTabKeys(refreshed, ["https://chatgpt.com/c/a", "https://chatgpt.com/c/b"], true)),
    ["1:8", "0:9"]
  );
  assert.deepEqual(Array.from(selectParallelTabKeys(refreshed, [], false)), ["1:8", "0:9"]);
  assert.deepEqual(Array.from(selectParallelTabKeys(refreshed, [], true)), []);
});

test("dashboard exposes explicit multi-chat selection controls and readable assignment preview", () => {
  const html = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "public", "index.html"), "utf8");
  const app = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "public", "app.js"), "utf8");
  for (const id of ["selectParallelTabsBtn", "clearParallelTabsBtn", "parallelSelectedCount", "parallelDistributionPreview"]) {
    assert.ok(html.includes('id="' + id + '"'), "Missing " + id);
  }
  assert.ok(html.includes("Select first 2 chats"));
  assert.ok(html.includes('id="parallelTabCard"'));
  assert.ok(app.includes("renderParallelTabCard"));
  assert.ok(app.includes("One-to-one assignment:"));
});

test("conversation picker renders one tab card at a time with previous and next navigation", () => {
  const html = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "public", "index.html"), "utf8");
  const app = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "public", "app.js"), "utf8");
  for (const id of ["parallelTabCard", "parallelCardPrev", "parallelCardNext", "parallelCardPosition"]) {
    assert.ok(html.includes('id="' + id + '"'), "Missing " + id);
  }
  assert.match(app, /parallelCardIndex = Math\.max\(0, Math\.min\(parallelCardIndex, tabs\.length - 1\)\)/);
  assert.match(app, /one prompt in this run/);
});

test("parallel UI preserves selected conversations by canonical URL after tab indexes are refreshed", () => {
  const app = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "public", "app.js"), "utf8");
  assert.ok(app.includes("const previousSelectedKeys = Array.from"));
  assert.ok(app.includes("const previousSelectedUrls = previousSelectedKeys.map"));
  assert.ok(app.includes("preservePreviousSelection"));
  assert.ok(app.includes("selectParallelTabKeys"));
});


test("invalid non-object queue entries block parallel start instead of being silently ignored", () => {
  const result = summarizeParallelQueue([null, ...prompts(2)]);
  assert.equal(result.invalidItems, 1);
  assert.equal(result.eligiblePending, 2);
});

test("parallel run integrity reports queue corruption and duplicate assignment consistently in the browser", () => {
  const result = getParallelRunIntegrity(
    { workers: [{ id: "w1", itemIds: ["a", "missing"] }, { id: "w2", itemIds: ["a"] }] },
    [{ id: "a", status: "pending" }]
  );
  assert.equal(result.valid, false);
  assert.deepEqual(result.missingQueueIds, ["missing"]);
  assert.deepEqual(result.duplicateAssignedIds, ["a"]);
});
