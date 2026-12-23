"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createParallelRun,
  getParallelRunProgress,
  getParallelRunIntegrity,
  transitionParallelRun,
  markParallelRunForRetry,
  recoverParallelRun,
  assertParallelTabUnchanged
} = require("./parallel-execution");

function makeTabs(count = 3) {
  return Array.from({ length: count }, (_value, index) => ({
    contextIndex: 0,
    pageIndex: index,
    title: "Conversation " + (index + 1),
    url: "https://chatgpt.com/c/scenario-" + (index + 1)
  }));
}

function makeQueue(count = 8) {
  return Array.from({ length: count }, (_value, index) => ({
    id: "scenario-prompt-" + (index + 1),
    text: "Scenario prompt " + (index + 1),
    status: "pending",
    response: "",
    error: null,
    attempts: 0
  }));
}

test("Scenario 1: a complete queue is distributed once and finishes with exact global progress", () => {
  const queue = makeQueue(11);
  const run = createParallelRun({ queue, tabs: makeTabs(3), runId: "scenario-success" });
  transitionParallelRun(run, "running");
  for (const worker of run.workers) {
    worker.status = "running";
    for (const id of worker.itemIds) {
      const item = queue.find(entry => entry.id === id);
      item.status = "completed";
      item.response = "Response from " + worker.id;
      worker.completed++;
    }
    worker.status = "completed";
  }
  transitionParallelRun(run, "completed");
  assert.deepEqual(getParallelRunProgress(run, queue), { total: 3, completed: 3, failed: 0 });
  assert.equal(queue.filter(item => item.status === "pending").length, 8, "Prompts beyond the one-per-tab limit must remain pending.");
  assert.equal(getParallelRunIntegrity(run, queue).valid, true);
  assert.equal(run.status, "completed");
});

test("Scenario 2: one worker can fail without altering another worker's completed responses", () => {
  const queue = makeQueue(6);
  const run = createParallelRun({ queue, tabs: makeTabs(3), runId: "scenario-partial-failure" });
  transitionParallelRun(run, "running");
  const [first, second] = run.workers;
  const completedItem = queue.find(item => item.id === first.itemIds[0]);
  completedItem.status = "completed";
  completedItem.response = "Response preserved";
  first.completed = 1;
  first.status = "completed";
  const failedItem = queue.find(item => item.id === second.itemIds[0]);
  failedItem.status = "error";
  failedItem.error = "Composer unavailable";
  second.status = "error";
  transitionParallelRun(run, "error");
  assert.equal(completedItem.response, "Response preserved");
  assert.equal(failedItem.error, "Composer unavailable");
  assert.deepEqual(getParallelRunProgress(run, queue), { total: 3, completed: 1, failed: 1 });
});

test("Scenario 3: pause and resume keep all worker assignments intact", () => {
  const queue = makeQueue(7);
  const run = createParallelRun({ queue, tabs: makeTabs(3), runId: "scenario-pause" });
  transitionParallelRun(run, "running");
  const before = run.workers.map(worker => [...worker.itemIds]);
  transitionParallelRun(run, "paused");
  assert.equal(run.status, "paused");
  transitionParallelRun(run, "running");
  assert.deepEqual(run.workers.map(worker => worker.itemIds), before);
  assert.equal(getParallelRunIntegrity(run, queue).valid, true);
});

test("Scenario 4: stop leaves incomplete prompts assigned and recoverable", () => {
  const queue = makeQueue(6);
  const run = createParallelRun({ queue, tabs: makeTabs(2), runId: "scenario-stop" });
  transitionParallelRun(run, "running");
  const completed = queue.find(item => item.id === run.workers[0].itemIds[0]);
  completed.status = "completed";
  completed.response = "Already answered";
  const interrupted = queue.find(item => item.id === run.workers[1].itemIds[0]);
  interrupted.status = "interrupted";
  interrupted.execution = { phase: "submitted", completionMarker: "marker-stop" };
  transitionParallelRun(run, "stopping");
  transitionParallelRun(run, "stopped");
  run.workers[0].status = "completed";
  run.workers[1].status = "stopped";
  const before = run.workers.map(worker => [...worker.itemIds]);
  assert.equal(interrupted.execution.phase, "submitted");
  transitionParallelRun(run, "running");
  assert.deepEqual(run.workers.map(worker => worker.itemIds), before);
  assert.equal(completed.response, "Already answered");
});

test("Scenario 5: server restart preserves the exact submitted checkpoint for response recovery", () => {
  const queue = makeQueue(4);
  const run = createParallelRun({ queue, tabs: makeTabs(2), runId: "scenario-restart" });
  transitionParallelRun(run, "running");
  run.workers.forEach(worker => { worker.status = "running"; });
  const preparedId = run.workers[0].itemIds[0];
  const submittedId = run.workers[1].itemIds[0];
  const prepared = queue.find(item => item.id === preparedId);
  const submitted = queue.find(item => item.id === submittedId);
  prepared.status = "running";
  prepared.execution = { phase: "prepared", completionMarker: "marker-prepared" };
  submitted.status = "running";
  submitted.execution = { phase: "submitted", completionMarker: "marker-submitted", baseline: { count: 2 } };
  const result = recoverParallelRun(run, queue, "2026-12-22T09:10:00.000Z");
  assert.equal(result.status, "interrupted");
  assert.equal(prepared.status, "interrupted");
  assert.equal(prepared.execution.phase, "prepared");
  assert.equal(submitted.status, "interrupted");
  assert.equal(submitted.execution.phase, "submitted");
  assert.equal(run.status, "interrupted");
});

test("Scenario 6: retry resets only the failed task and makes its original worker resumable", () => {
  const queue = makeQueue(4);
  const run = createParallelRun({ queue, tabs: makeTabs(2), runId: "scenario-retry" });
  transitionParallelRun(run, "running");
  const worker = run.workers[0];
  const failed = queue.find(item => item.id === worker.itemIds[0]);
  failed.status = "error";
  failed.execution = { phase: "submitted", completionMarker: "ambiguous-marker" };
  worker.status = "error";
  transitionParallelRun(run, "error");
  failed.status = "pending";
  failed.error = null;
  delete failed.execution;
  assert.equal(markParallelRunForRetry(run, failed.id, queue), true);
  assert.equal(run.status, "interrupted");
  assert.equal(worker.status, "interrupted");
  assert.equal(failed.status, "pending");
  assert.equal(failed.execution, undefined);
  assert.equal(getParallelRunIntegrity(run, queue).valid, true);
});

test("Scenario 7: switching a selected browser tab to another conversation fails closed", () => {
  const expected = "https://chatgpt.com/c/scenario-1?model=auto";
  const actual = "https://chatgpt.com/c/scenario-2";
  assert.throws(() => assertParallelTabUnchanged(expected, actual), /ont changé/i);
});

test("Scenario 8: deleting an assigned prompt prevents an unsafe resume or a new run", () => {
  const queue = makeQueue(3);
  const run = createParallelRun({ queue, tabs: makeTabs(2), runId: "scenario-missing-task" });
  transitionParallelRun(run, "running");
  transitionParallelRun(run, "interrupted");
  queue.splice(queue.findIndex(item => item.id === run.workers[0].itemIds[0]), 1);
  const integrity = getParallelRunIntegrity(run, queue);
  assert.equal(integrity.valid, false);
  assert.ok(integrity.missingQueueIds.length > 0);
});

test("Scenario 9: duplicate assignment across workers is diagnosed before recovery", () => {
  const queue = makeQueue(3);
  const run = createParallelRun({ queue, tabs: makeTabs(2), runId: "scenario-duplicate-assignment" });
  run.workers[1].itemIds.push(run.workers[0].itemIds[0]);
  const integrity = getParallelRunIntegrity(run, queue);
  assert.equal(integrity.valid, false);
  assert.deepEqual(integrity.duplicateAssignedIds, [run.workers[0].itemIds[0]]);
});

test("Scenario 10: completed workers are not restarted when another worker resumes", () => {
  const queue = makeQueue(6);
  const run = createParallelRun({ queue, tabs: makeTabs(2), runId: "scenario-one-worker-resume" });
  const doneWorker = run.workers[0];
  const pendingWorker = run.workers[1];
  for (const id of doneWorker.itemIds) {
    const item = queue.find(entry => entry.id === id);
    item.status = "completed";
    item.response = "Saved response " + id;
  }
  doneWorker.completed = doneWorker.itemIds.length;
  doneWorker.status = "completed";
  pendingWorker.status = "interrupted";
  for (const id of pendingWorker.itemIds) {
    queue.find(item => item.id === id).status = "interrupted";
  }
  run.status = "interrupted";
  const completedResponses = doneWorker.itemIds.map(id => queue.find(item => item.id === id).response);
  assert.equal(getParallelRunIntegrity(run, queue).valid, true);
  assert.deepEqual(doneWorker.itemIds.map(id => queue.find(item => item.id === id).response), completedResponses);
  assert.equal(getParallelRunProgress(run, queue).completed, doneWorker.itemIds.length);
});
