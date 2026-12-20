"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { isOperationBusy } = require("./operation-guard");

test("blocks all active queue states", () => {
  for (const status of ["running", "paused", "stopping"]) {
    assert.equal(isOperationBusy({ status }, null), true);
  }
});

test("blocks tracked operations even when the prompt runner is idle", () => {
  assert.equal(isOperationBusy({ status: "idle", activeOperation: { status: "running" } }, null), true);
});

test("blocks in-flight promises even before the UI status changes", () => {
  assert.equal(isOperationBusy({ status: "idle" }, Promise.resolve()), true);
});

test("allows new work after operations have reached a terminal state", () => {
  assert.equal(isOperationBusy({ status: "idle", activeOperation: { status: "completed" } }, null), false);
  assert.equal(isOperationBusy({ status: "completed" }, null), false);
  assert.equal(isOperationBusy({ status: "error", activeOperation: { status: "interrupted" } }, null), false);
});

test("treats a missing state as busy only when a promise is active", () => {
  assert.equal(isOperationBusy(null, null), false);
  assert.equal(isOperationBusy(null, Promise.resolve()), true);
});
