"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { diagnoseStalledOperation, getOperationAge, getRecoveryBackoff } = require("./operation-watchdog");

test("ignores completed, missing and recently progressing operations", () => {
  assert.equal(diagnoseStalledOperation(null), null);
  assert.equal(diagnoseStalledOperation({ status: "completed" }), null);
  assert.equal(diagnoseStalledOperation({ status: "running", lastProgressAt: new Date(95000).toISOString() }, { now: 100000, thresholdMs: 10000 }), null);
});

test("diagnoses a stalled Feature Development operation with recovery timing", () => {
  const result = diagnoseStalledOperation({ status: "running", stage: "chatgpt_request", startedAt: new Date(0).toISOString(), lastProgressAt: new Date(0).toISOString() }, { now: 180000, thresholdMs: 60000 });
  assert.equal(result.code, "OPERATION_HEARTBEAT_STALE");
  assert.equal(result.severity, "error");
  assert.equal(result.stage, "chatgpt_request");
  assert.equal(result.recoveryAttempt, 1);
  assert.match(result.message, /180 secondes/);
  assert.match(result.action, /vérifiez le navigateur/);
  assert.equal(result.retryDelayMs, 5000);
});

test("caps exponential recovery delays", () => {
  assert.equal(getRecoveryBackoff(0), 5000);
  assert.equal(getRecoveryBackoff(1), 10000);
  assert.equal(getRecoveryBackoff(10), 60000);
});

test("uses the latest heartbeat to calculate operation age", () => {
  assert.equal(getOperationAge({ lastProgressAt: new Date(1000).toISOString() }, 6000), 5000);
  assert.equal(getOperationAge({ lastProgressAt: "invalid" }, 6000), null);
});
