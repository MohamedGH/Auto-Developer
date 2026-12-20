"use strict";

const ACTIVE_STATUSES = new Set(["running", "paused", "stopping"]);

function isOperationBusy(state, runnerPromise) {
  if (!state || typeof state !== "object") return Boolean(runnerPromise);
  return ACTIVE_STATUSES.has(state.status) ||
    Boolean(runnerPromise) ||
    Boolean(state.activeOperation && state.activeOperation.status === "running");
}

module.exports = { isOperationBusy };
