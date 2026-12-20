"use strict";

const MAX_VALIDATION_RECOVERY_ATTEMPTS = 3;
const BASE_VALIDATION_RECOVERY_DELAY_MS = 5000;
const MAX_VALIDATION_RECOVERY_DELAY_MS = 60000;

function getValidationRecoveryDelay(completedAttempts) {
  const attempts = Math.max(0, Math.min(20, Number(completedAttempts) || 0));
  return Math.min(MAX_VALIDATION_RECOVERY_DELAY_MS, BASE_VALIDATION_RECOVERY_DELAY_MS * (2 ** attempts));
}

function canRetryValidationRecovery(recovery) {
  return Boolean(recovery) &&
    Number(recovery.attempts || 0) < Math.min(
      MAX_VALIDATION_RECOVERY_ATTEMPTS,
      Math.max(1, Number(recovery.maxAttempts) || MAX_VALIDATION_RECOVERY_ATTEMPTS)
    );
}

function createValidationRecoveryState(previous, now = Date.now()) {
  const attempts = Math.max(0, Number(previous && previous.attempts) || 0);
  const maxAttempts = MAX_VALIDATION_RECOVERY_ATTEMPTS;
  const allowed = attempts < maxAttempts;
  return {
    status: allowed ? "pending" : "exhausted",
    attempts,
    maxAttempts,
    nextAttemptAt: allowed ? new Date(now + getValidationRecoveryDelay(attempts)).toISOString() : null,
    lastAttemptAt: previous && previous.lastAttemptAt || null,
    diagnostics: Array.isArray(previous && previous.diagnostics) ? previous.diagnostics.slice(-20) : []
  };
}

function isSafelyResumableValidation(record) {
  return Boolean(record && ["patch_application", "test_validation"].includes(record.stage) &&
    record.appliedAt && typeof record.response === "string" && record.response.length > 0 &&
    record.testsPassed !== true);
}

module.exports = {
  MAX_VALIDATION_RECOVERY_ATTEMPTS,
  getValidationRecoveryDelay,
  canRetryValidationRecovery,
  createValidationRecoveryState,
  isSafelyResumableValidation
};
