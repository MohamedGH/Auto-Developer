"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { getFeatureResumeAction, recoverFeatureQueue } = require("./feature-resume");

test("reuses a stored response after interruption instead of resending the prompt", () => {
  assert.equal(getFeatureResumeAction({ response: "implementation result", execution: { phase: "response_received" } }), "continue_response");
});
test("recovers an already submitted prompt from its persisted assistant baseline", () => {
  assert.equal(getFeatureResumeAction({ execution: { phase: "submitted", baseline: { count: 4, text: "previous answer" } } }), "recover_response");
});
test("never automatically resends a prompt when submission state is unknown", () => {
  assert.equal(getFeatureResumeAction({ status: "running" }), "manual_review");
  assert.equal(getFeatureResumeAction({ execution: { phase: "submitting" } }), "manual_review");
});
test("marks a verified push as complete after restart", () => {
  assert.equal(getFeatureResumeAction({ execution: { phase: "push_verified" } }), "complete");
});
test("recovers safe Feature Development work and isolates ambiguous prompts", () => {
  const state = { status: "running", currentIndex: 0, queue: [
    { id: "done", index: 0, kind: "feature", status: "completed" },
    { id: "safe", index: 1, kind: "feature", status: "running", execution: { phase: "response_received" }, response: "ok" },
    { id: "unknown", index: 2, kind: "feature", status: "running" },
    { id: "other", index: 3, kind: "analysis", status: "running" }
  ] };
  const result = recoverFeatureQueue(state);
  assert.equal(result.status, "blocked");
  assert.equal(state.queue[1].status, "interrupted");
  assert.equal(state.queue[2].status, "needs_review");
  assert.equal(state.queue[3].status, "running");
  assert.equal(state.currentIndex, 1);
  assert.equal(state.completed, 1);
});
test("marks the current pending feature as safe to submit after an interruption between tasks", () => {
  const state = { status: "running", currentIndex: 1, queue: [
    { id: "done", index: 0, kind: "feature", status: "completed" },
    { id: "next", index: 1, kind: "feature", status: "pending" }
  ] };
  const result = recoverFeatureQueue(state);
  assert.equal(result.status, "ready");
  assert.equal(state.queue[1].status, "interrupted");
  assert.equal(getFeatureResumeAction(state.queue[1]), "submit");
});
