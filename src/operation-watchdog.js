"use strict";

const DEFAULT_STALE_MS = 120000;
const MAX_BACKOFF_MS = 60000;

function getOperationAge(operation, now = Date.now()) {
  const stamp = Date.parse(operation && (operation.lastProgressAt || operation.startedAt || ""));
  return Number.isFinite(stamp) ? Math.max(0, now - stamp) : null;
}

function diagnoseStalledOperation(operation, options = {}) {
  if (!operation || operation.status !== "running") return null;
  const now = options.now === undefined ? Date.now() : options.now;
  const thresholdMs = Number.isFinite(options.thresholdMs) ? options.thresholdMs : DEFAULT_STALE_MS;
  const ageMs = getOperationAge(operation, now);
  if (ageMs === null || ageMs < thresholdMs) return null;
  const stage = String(operation.stage || "unknown");
  const attempt = Math.max(0, Number(operation.recoveryAttempts) || 0);
  const delayMs = Math.min(MAX_BACKOFF_MS, 5000 * (2 ** Math.min(attempt, 4)));
  return { code: "OPERATION_HEARTBEAT_STALE", severity: ageMs >= thresholdMs * 2 ? "error" : "warning", stage, ageMs, thresholdMs, recoveryAttempt: attempt + 1, retryDelayMs: delayMs, retryAt: new Date(now + delayMs).toISOString(), message: "Aucune progression détectée depuis " + Math.round(ageMs / 1000) + " secondes à l’étape « " + stage + " ».", action: "Consultez les diagnostics et vérifiez le navigateur, la commande ou le processus externe avant toute reprise." };
}

function getRecoveryBackoff(attempt, baseMs = 5000, maxMs = MAX_BACKOFF_MS) {
  const count = Math.max(0, Math.min(20, Number(attempt) || 0));
  return Math.min(maxMs, baseMs * (2 ** count));
}

module.exports = { DEFAULT_STALE_MS, getOperationAge, diagnoseStalledOperation, getRecoveryBackoff };
