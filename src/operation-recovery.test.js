"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { recoverInterruptedOperationState } = require("./operation-recovery");

test("clears persisted workflow and validation busy flags after a restart", () => {
  const state = {
    activeOperation: { status: "interrupted", stage: "github_actions_check" },
    featureProject: { pipeline: { workflowCheckBusy: true, activeCheck: { label: "npm test" } } },
    analysis: { patchPipeline: { workflowCheckBusy: true } }
  };
  const recovered = recoverInterruptedOperationState(state);
  assert.equal(state.featureProject.pipeline.workflowCheckBusy, false);
  assert.equal(state.analysis.patchPipeline.workflowCheckBusy, false);
  assert.equal(state.featureProject.pipeline.activeCheck, null);
  assert.equal(typeof state.featureProject.pipeline.workflowCheckError, "string");
  assert.ok(recovered.length >= 3);
});

test("marks an interrupted validation as failed and allows it to be rerun", () => {
  const state = {
    activeOperation: { status: "interrupted", stage: "validation_heartbeat" },
    featureProject: { status: "validating", pipeline: { status: "applied", testsPassed: null, activeCheck: { id: "npm:test" } } },
    analysis: { status: "patch_applied", patchPipeline: { status: "applied", testsPassed: false } }
  };
  recoverInterruptedOperationState(state);
  assert.equal(state.featureProject.pipeline.status, "checks_failed");
  assert.equal(state.featureProject.pipeline.testsPassed, false);
  assert.equal(state.featureProject.status, "checks_failed");
  assert.equal(state.analysis.patchPipeline.status, "checks_failed");
  assert.equal(state.analysis.status, "checks_failed");
});

test("preserves already successful validation results after a late shutdown", () => {
  const state = {
    activeOperation: { status: "interrupted", stage: "validation_finished" },
    featureProject: { status: "checks_passed", pipeline: { status: "checks_passed", testsPassed: true } }
  };
  recoverInterruptedOperationState(state);
  assert.equal(state.featureProject.pipeline.status, "checks_passed");
  assert.equal(state.featureProject.pipeline.testsPassed, true);
});

test("marks an interrupted repository scan or patch application for inspection", () => {
  const scan = {
    activeOperation: { status: "interrupted", stage: "repository_scan" },
    analysis: { status: "scanning" }
  };
  recoverInterruptedOperationState(scan);
  assert.equal(scan.analysis.status, "error");
  assert.ok(scan.analysis.error);

  const patch = {
    activeOperation: { status: "interrupted", stage: "patch_application" },
    featureProject: { status: "applying" }
  };
  recoverInterruptedOperationState(patch);
  assert.equal(patch.featureProject.status, "error");
  assert.match(patch.featureProject.error, /Contrôlez les fichiers/);
});

test("does not mutate unrelated state when no operation was interrupted", () => {
  const state = {
    activeOperation: { status: "completed", stage: "validation_finished" },
    featureProject: { status: "checks_passed", pipeline: { status: "checks_passed", testsPassed: true } }
  };
  assert.deepEqual(recoverInterruptedOperationState(state), []);
  assert.equal(state.featureProject.pipeline.testsPassed, true);
});

test("records an interrupted push without asserting whether the remote accepted it", () => {
  const state = {
    activeOperation: { status: "interrupted", stage: "git_push" },
    analysis: { patchPipeline: { status: "checks_passed" } }
  };
  recoverInterruptedOperationState(state);
  assert.match(state.analysis.patchPipeline.pushError, /Vérifiez la branche distante/);
});
