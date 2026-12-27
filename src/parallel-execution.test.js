"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MAX_PARALLEL_WORKERS, normalizeChatConversationUrl, assertParallelTabUnchanged,
  normalizeParallelTabs, createParallelRun, getParallelRunItems, getParallelRunProgress,
  getParallelRunIntegrity, transitionParallelRun, markParallelRunForRetry,
  refreshParallelWorkerConversationUrl, recoverParallelRun
} = require("./parallel-execution");

function tabs(count = 2) {
  return Array.from({ length: count }, (_value, index) => ({
    contextIndex: 0, pageIndex: index, title: "ChatGPT " + (index + 1),
    url: "https://chatgpt.com/c/conversation-" + (index + 1)
  }));
}
function queue(count = 5) {
  return Array.from({ length: count }, (_value, index) => ({
    id: "prompt-" + (index + 1), index, text: "Instruction " + (index + 1),
    status: "pending", response: "", error: null, attempts: 0
  }));
}

test("rejects stale browser tab indexes when the selected conversation URL changed", () => {
  assert.equal(normalizeChatConversationUrl("https://chatgpt.com/c/123?model=auto#latest"), "https://chatgpt.com/c/123");
  assert.equal(assertParallelTabUnchanged(
    "https://chatgpt.com/c/123?model=auto",
    "https://chatgpt.com/c/123#latest"
  ), "https://chatgpt.com/c/123");
  assert.throws(() => assertParallelTabUnchanged(
    "https://chatgpt.com/c/123",
    "https://chatgpt.com/c/456"
  ), /onglets du navigateur ont changé/i);
  assert.throws(() => assertParallelTabUnchanged(
    "https://chatgpt.com/c/123",
    "https://example.com/"
  ), /conversation ChatGPT valide/i);
});

test("accepts two to eight distinct ChatGPT tabs", () => {
  assert.equal(normalizeParallelTabs(tabs(2)).length, 2);
  assert.equal(normalizeParallelTabs(tabs(MAX_PARALLEL_WORKERS)).length, MAX_PARALLEL_WORKERS);
  assert.throws(() => normalizeParallelTabs(tabs(1)), /au moins deux conversations/i);
  assert.throws(() => normalizeParallelTabs(tabs(MAX_PARALLEL_WORKERS + 1)), /limite est de 8/i);
});

test("allows distinct managed new-chat pages to share the ChatGPT home URL but still rejects duplicate conversations", () => {
  const managedTabs = tabs(3).map(tab => ({ ...tab, url: "https://chatgpt.com/", isNewConversation: true }));
  assert.equal(normalizeParallelTabs(managedTabs).length, 3);
  assert.equal(createParallelRun({ queue: queue(3), tabs: managedTabs }).workers.length, 3);

  const unmarked = managedTabs.map(tab => ({ ...tab, isNewConversation: false }));
  assert.throws(() => normalizeParallelTabs(unmarked), /same conversation|plusieurs onglets/i);

  const duplicateConversation = tabs(2).map(tab => ({
    ...tab, url: "https://chatgpt.com/c/shared", isNewConversation: true
  }));
  assert.throws(() => normalizeParallelTabs(duplicateConversation), /new conversation|nouvelle conversation gérée|plusieurs onglets/i);

  const duplicateIndex = managedTabs.map(tab => ({ ...tab }));
  duplicateIndex[1].pageIndex = duplicateIndex[0].pageIndex;
  assert.throws(() => normalizeParallelTabs(duplicateIndex), /plusieurs fois/i);
});

test("rejects duplicate tab indexes, duplicate conversations and non-ChatGPT pages", () => {
  const duplicateIndex = tabs(); duplicateIndex[1].pageIndex = duplicateIndex[0].pageIndex;
  assert.throws(() => normalizeParallelTabs(duplicateIndex), /plusieurs fois/i);
  const duplicateUrl = tabs(); duplicateUrl[1].url = duplicateUrl[0].url;
  assert.throws(() => normalizeParallelTabs(duplicateUrl), /conversation.*plusieurs onglets/i);
  const unrelated = tabs(); unrelated[1].url = "https://example.com";
  assert.throws(() => normalizeParallelTabs(unrelated), /n'est pas une conversation ChatGPT/i);
});
test("assigns exactly one distinct pending prompt to each selected conversation and leaves extras pending", () => {
  const prompts = queue(7);
  const run = createParallelRun({ queue: prompts, tabs: tabs(3), runId: "run-1", now: "2026-12-21T08:00:00.000Z" });
  assert.equal(run.status, "starting");
  assert.equal(run.concurrency, 3);
  assert.deepEqual(run.workers.map(worker => worker.itemIds), [["prompt-1"], ["prompt-2"], ["prompt-3"]]);
  assert.equal(new Set(run.workers.flatMap(worker => worker.itemIds)).size, 3);
  assert.equal(run.promptCount, 3);
  assert.deepEqual(prompts.slice(3).map(item => item.status), ["pending", "pending", "pending", "pending"]);
});
test("skips already completed items and refuses failed, active or specialized tasks", () => {
  const prompts = queue(3); prompts[0].status = "completed";
  const run = createParallelRun({ queue: prompts, tabs: tabs(2) });
  assert.equal(run.promptCount, 2);
  assert.deepEqual(run.workers.flatMap(worker => worker.itemIds).sort(), ["prompt-2", "prompt-3"]);
  const failed = queue(2); failed[1].status = "error";
  assert.throws(() => createParallelRun({ queue: failed, tabs: tabs(2) }), /n'est pas en attente/i);
  const specialized = queue(2); specialized[1].kind = "feature";
  assert.throws(() => createParallelRun({ queue: specialized, tabs: tabs(2) }), /file générale de prompts/i);
});
test("rejects missing or duplicate queue item identifiers before assigning workers", () => {
  const missingId = queue(2);
  delete missingId[1].id;
  assert.throws(() => createParallelRun({ queue: missingId, tabs: tabs(2) }), /identifiant unique/i);

  const duplicateWithCompleted = queue(3);
  duplicateWithCompleted[0].status = "completed";
  duplicateWithCompleted[1].id = duplicateWithCompleted[0].id;
  assert.throws(() => createParallelRun({ queue: duplicateWithCompleted, tabs: tabs(2) }), /identifiants.*dupliqués/i);
});

test("requires at least one pending prompt for every selected conversation", () => {
  assert.throws(() => createParallelRun({ queue: queue(1), tabs: tabs(2) }), /exactement un prompt/i);
  assert.throws(() => createParallelRun({ queue: queue(2), tabs: tabs(3) }), /exactement un prompt/i);
});
test("recovers every active worker independently and preserves completed responses", () => {
  const prompts = queue(4);
  prompts[0].status = "completed"; prompts[0].response = "Réponse déjà sauvegardée.";
  prompts[1].status = "running"; prompts[2].status = "running";
  prompts[2].execution = { phase: "submitted", baseline: { count: 2, text: "before" } };
  const run = { id: "run-2", status: "running", workers: [
    { id: "worker-1", status: "running", itemIds: ["prompt-1", "prompt-2"], currentIndex: 1 },
    { id: "worker-2", status: "running", itemIds: ["prompt-3", "prompt-4"], currentIndex: 0 }
  ] };
  const result = recoverParallelRun(run, prompts, "2026-12-21T09:00:00.000Z");
  assert.equal(result.status, "interrupted");
  assert.deepEqual(result.recoveredWorkers, ["worker-1", "worker-2"]);
  assert.equal(prompts[0].status, "completed");
  assert.equal(prompts[0].response, "Réponse déjà sauvegardée.");
  assert.equal(prompts[1].status, "interrupted");
  assert.equal(prompts[1].execution.phase, "prepared");
  assert.equal(prompts[2].status, "interrupted");
  assert.equal(prompts[2].execution.phase, "submitted");
  assert.equal(run.workers[0].currentIndex, 1);
  assert.equal(run.workers[1].currentIndex, 0);
});
test("parallel-run progress counts only prompts assigned to that run", () => {
  const prompts = [
    { id: "old-complete", status: "completed" },
    { id: "old-failed", status: "error" },
    { id: "run-complete", status: "completed" },
    { id: "run-review", status: "needs_review" },
    { id: "run-running", status: "running" },
    { id: "unassigned-pending", status: "pending" }
  ];
  const run = { workers: [
    { id: "worker-1", itemIds: ["run-complete", "run-review"] },
    { id: "worker-2", itemIds: ["run-running", "missing-id"] }
  ] };
  assert.deepEqual(getParallelRunItems(run, prompts).map(item => item.id), [
    "run-complete", "run-review", "run-running"
  ]);
  assert.deepEqual(getParallelRunProgress(run, prompts), {
    total: 3, completed: 1, failed: 1
  });
});

test("refreshes the saved worker URL after ChatGPT creates or changes a conversation URL", () => {
  const record = { tab: { url: "https://chatgpt.com/" } };
  assert.equal(refreshParallelWorkerConversationUrl(record, "https://chatgpt.com/c/created-id?model=auto#latest"), true);
  assert.equal(record.tab.url, "https://chatgpt.com/c/created-id");
  assert.equal(record.tab.normalizedUrl, "https://chatgpt.com/c/created-id");

  assert.equal(refreshParallelWorkerConversationUrl(record, "https://example.com/"), false);
  assert.equal(record.tab.url, "https://chatgpt.com/c/created-id");
});

test("recovery progress excludes completed and failed prompts from previous or unrelated queue entries", () => {
  const prompts = [
    { id: "old-complete", status: "completed" },
    { id: "old-failed", status: "error" },
    { id: "run-complete", status: "completed" },
    { id: "run-review", status: "needs_review" },
    { id: "run-running", status: "running" }
  ];
  const run = { id: "run-3", status: "running", promptCount: 3, workers: [
    { id: "worker-1", status: "running", itemIds: ["run-complete", "run-review", "run-running"], currentIndex: 2 }
  ] };
  recoverParallelRun(run, prompts, "2026-12-22T08:00:00.000Z");
  assert.equal(run.completed, 1);
  assert.equal(run.failed, 1);
  assert.equal(run.promptCount, 3);
});

test("does not recover completed, failed or idle parallel runs", () => {
  const queueItems = queue(2);
  assert.equal(recoverParallelRun({ status: "completed", workers: [] }, queueItems), null);
  assert.equal(recoverParallelRun({ status: "error", workers: [] }, queueItems), null);
  assert.equal(recoverParallelRun({ status: "idle", workers: [] }, queueItems), null);
});


test("parallel tabs reject HTTP, credentialed and non-standard-port ChatGPT URLs", () => {
  for (const url of [
    "http://chatgpt.com/c/1",
    "https://user@chatgpt.com/c/1",
    "https://user:pass@chatgpt.com/c/1",
    "https://chatgpt.com:8443/c/1"
  ]) {
    const selection = tabs(2);
    selection[0].url = url;
    assert.throws(() => normalizeParallelTabs(selection), /HTTPS valide/i, url);
  }
});

test("worker URL refresh refuses to persist an insecure or spoofed ChatGPT origin", () => {
  const record = { tab: { url: "https://chatgpt.com/c/123" } };
  for (const url of ["http://chatgpt.com/c/1", "https://chatgpt.com.evil.test/c/1", "https://chatgpt.com:444/c/1"]) {
    assert.equal(refreshParallelWorkerConversationUrl(record, url), false);
    assert.equal(record.tab.url, "https://chatgpt.com/c/123");
  }
});


test("rejects null, empty, boolean and unsafe tab indexes instead of coercing them to zero", () => {
  for (const [contextIndex, pageIndex] of [[null, 0], ["", 0], [false, 0], [Number.MAX_SAFE_INTEGER + 1, 0], [0, " "]]) {
    const selected = tabs(2);
    selected[0].contextIndex = contextIndex;
    selected[0].pageIndex = pageIndex;
    assert.throws(() => normalizeParallelTabs(selected), /identifiant d'onglet valide/i);
  }
  const numericStrings = tabs(2).map(tab => ({ ...tab, contextIndex: "0", pageIndex: String(tab.pageIndex) }));
  assert.equal(normalizeParallelTabs(numericStrings).length, 2);
});

test("parallel-run integrity detects missing queue references and duplicate assignments", () => {
  const run = { workers: [
    { id: "worker-1", itemIds: ["a", "missing"] },
    { id: "worker-2", itemIds: ["a"] }
  ] };
  const integrity = getParallelRunIntegrity(run, [{ id: "a", status: "pending" }]);
  assert.equal(integrity.valid, false);
  assert.deepEqual(integrity.missingQueueIds, ["missing"]);
  assert.deepEqual(integrity.duplicateAssignedIds, ["a"]);
});

test("parallel-run integrity detects duplicate queue IDs and invalid worker records", () => {
  const integrity = getParallelRunIntegrity(
    { workers: [{ id: "worker-1", itemIds: ["a"] }, { id: "worker-1", itemIds: "a" }, null] },
    [{ id: "a" }, { id: "a" }, null]
  );
  assert.equal(integrity.valid, false);
  assert.deepEqual(integrity.duplicateQueueIds, ["a"]);
  assert.deepEqual(integrity.duplicateWorkerIds, ["worker-1"]);
  assert.ok(integrity.invalidQueueEntries.length > 0);
  assert.ok(integrity.invalidWorkers.length > 0);
});

test("parallel run transitions allow pause, resume, stop, completion and reject illegal transitions", () => {
  const run = createParallelRun({ queue: queue(3), tabs: tabs(2), runId: "transitions" });
  transitionParallelRun(run, "running", "2026-12-22T09:00:00.000Z");
  transitionParallelRun(run, "paused", "2026-12-22T09:01:00.000Z");
  assert.equal(run.status, "paused");
  transitionParallelRun(run, "running", "2026-12-22T09:02:00.000Z");
  transitionParallelRun(run, "stopping", "2026-12-22T09:03:00.000Z");
  transitionParallelRun(run, "stopped", "2026-12-22T09:04:00.000Z");
  assert.equal(run.finishedAt, "2026-12-22T09:04:00.000Z");
  assert.throws(() => transitionParallelRun(run, "paused"), /Transition parallèle interdite/i);
});

test("retrying a failed parallel prompt marks only its worker resumable and refreshes run totals", () => {
  const items = queue(4);
  const run = createParallelRun({ queue: items, tabs: tabs(2), runId: "retry-run" });
  transitionParallelRun(run, "running");
  const failedItem = items.find(item => item.id === run.workers[1].itemIds[0]);
  failedItem.status = "error";
  run.workers[1].status = "error";
  transitionParallelRun(run, "error");
  failedItem.status = "pending";
  failedItem.error = null;
  const changed = markParallelRunForRetry(run, failedItem.id, items, "2026-12-22T09:05:00.000Z");
  assert.equal(changed, true);
  assert.equal(run.status, "interrupted");
  assert.equal(run.workers[1].status, "interrupted");
  assert.equal(run.failed, 0);
  assert.equal(run.workers[0].status, "starting");
  assert.equal(markParallelRunForRetry(run, "unknown", items), false);
});
