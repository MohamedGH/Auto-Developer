"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { getFeatureResumeAction, getFeatureRepairResumeAction, recoverFeatureQueue } = require("./feature-resume");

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

test("resumes a stored ChatGPT repair response without sending another prompt", () => {
  assert.equal(getFeatureRepairResumeAction({ stage: "response_received", response: "diff" }), "apply_patch");
});
test("resumes validation after a confirmed patch application without applying it again", () => {
  assert.equal(getFeatureRepairResumeAction({ stage: "patch_application", appliedAt: "now", response: "diff" }), "validate");
  assert.equal(getFeatureRepairResumeAction({ stage: "test_validation", appliedAt: "now", response: "diff" }), "validate");
});
test("never repeats a possibly submitted ChatGPT repair request or an ambiguous patch application", () => {
  assert.equal(getFeatureRepairResumeAction({ stage: "chatgpt_request" }), "manual_review");
  assert.equal(getFeatureRepairResumeAction({ stage: "patch_validation", response: "diff" }), "manual_review");
});
test("continues with the next repair iteration after a recorded failed validation", () => {
  assert.equal(getFeatureRepairResumeAction({ stage: "test_validation", status: "tests_failed", testsPassed: false }), "next_iteration");
});
test("recognizes a fully validated repair even if shutdown happened before loop finalization", () => {
  assert.equal(getFeatureRepairResumeAction({ stage: "test_validation", status: "tests_passed", testsPassed: true }), "complete");
});
test("resumes a running task whose crash occurred before its first submission checkpoint", () => {
  const state = { status: "running", currentIndex: 0, queue: [
    { id: "first", index: 0, kind: "feature", featureId: "feature-1", status: "running", attempts: 1 }
  ], featureProject: { features: [{ id: "feature-1", status: "running" }] } };
  const result = recoverFeatureQueue(state);
  assert.equal(result.status, "ready");
  assert.equal(state.queue[0].status, "interrupted");
  assert.equal(state.queue[0].execution.phase, "prepared");
  assert.equal(result.items[0].action, "submit");
  assert.equal(state.featureProject.features[0].status, "interrupted");
});


test("recovers a CI repair response from its persisted baseline without submitting it twice", () => {
  assert.equal(getFeatureResumeAction({
    response: "original feature response",
    execution: { phase: "ci_repair_submitted", ciRepairBaseline: { count: 8, id: "assistant-8", text: "before repair" } }
  }), "recover_ci_repair_response");
});

test("reuses a persisted CI repair response to extract its pushed commit", () => {
  assert.equal(getFeatureResumeAction({
    response: "original feature response",
    execution: { phase: "ci_repair_response_received", ciRepairResponse: "AUTO_DEVELOPER_GITHUB_PUSH receipt" }
  }), "continue_response");
});

test("rechecks the latest saved repair commit after a restart without asking ChatGPT again", () => {
  for (const phase of ["ci_repair_pushed", "ci_workflow_verification", "ci_workflow_failed", "ci_workflow_verified"]) {
    assert.equal(getFeatureResumeAction({
      response: "original feature response",
      pushReceipt: { repository: "owner/repo", branch: "main", commit: "a".repeat(40) },
      execution: { phase, ciRepairAttemptsCompleted: 2 }
    }), "continue_response");
  }
});

test("blocks an ambiguous CI repair submission instead of risking a duplicate prompt", () => {
  assert.equal(getFeatureResumeAction({
    response: "original feature response",
    execution: { phase: "ci_repair_submitting", ciRepairBaseline: { count: 3 } }
  }), "manual_review");
});


test("identifies durable CI repair checkpoints that the queue runner must not overwrite", () => {
  const { isFeatureCiCheckpointPhase } = require("./feature-resume");
  for (const phase of [
    "ci_repair_submitting",
    "ci_repair_submitted",
    "ci_repair_response_received",
    "ci_repair_pushed",
    "ci_workflow_verification",
    "ci_workflow_failed",
    "ci_workflow_verified"
  ]) assert.equal(isFeatureCiCheckpointPhase(phase), true, phase);
  assert.equal(isFeatureCiCheckpointPhase("response_received"), false);
  assert.equal(isFeatureCiCheckpointPhase("push_verification"), false);
});
