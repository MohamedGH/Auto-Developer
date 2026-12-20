"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MAX_VALIDATION_RECOVERY_ATTEMPTS,
  getValidationRecoveryDelay,
  canRetryValidationRecovery,
  createValidationRecoveryState,
  isSafelyResumableValidation
} = require("./validation-recovery");

test("uses capped exponential delays between interrupted validation retries", () => {
  assert.equal(getValidationRecoveryDelay(0), 5000);
  assert.equal(getValidationRecoveryDelay(1), 10000);
  assert.equal(getValidationRecoveryDelay(2), 20000);
  assert.equal(getValidationRecoveryDelay(8), 60000);
});

test("enforces a hard maximum of three validation executions", () => {
  assert.equal(MAX_VALIDATION_RECOVERY_ATTEMPTS, 3);
  assert.equal(canRetryValidationRecovery({ attempts: 0, maxAttempts: 3 }), true);
  assert.equal(canRetryValidationRecovery({ attempts: 2, maxAttempts: 3 }), true);
  assert.equal(canRetryValidationRecovery({ attempts: 3, maxAttempts: 3 }), false);
  assert.equal(canRetryValidationRecovery({ attempts: 1, maxAttempts: 99 }), true);
});

test("preserves retry history across restarts and exhausts at the limit", () => {
  const pending = createValidationRecoveryState({ attempts: 2, diagnostics: [{ code: "TIMEOUT" }] }, 1000);
  assert.equal(pending.status, "pending");
  assert.equal(pending.attempts, 2);
  assert.equal(pending.maxAttempts, 3);
  assert.equal(pending.nextAttemptAt, new Date(21000).toISOString());
  assert.equal(pending.diagnostics.length, 1);
  const exhausted = createValidationRecoveryState({ attempts: 3 }, 1000);
  assert.equal(exhausted.status, "exhausted");
  assert.equal(exhausted.nextAttemptAt, null);
});

test("only resumes validation after a confirmed patch application", () => {
  assert.equal(isSafelyResumableValidation({ stage: "test_validation", appliedAt: "now", response: "diff" }), true);
  assert.equal(isSafelyResumableValidation({ stage: "patch_application", appliedAt: "now", response: "diff" }), true);
  assert.equal(isSafelyResumableValidation({ stage: "patch_application", response: "diff" }), false);
  assert.equal(isSafelyResumableValidation({ stage: "chatgpt_request", response: "diff" }), false);
  assert.equal(isSafelyResumableValidation({ stage: "test_validation", appliedAt: "now", response: "diff", testsPassed: true }), false);
});
