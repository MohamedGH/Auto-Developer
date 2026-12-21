"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getFeatureResumeAction,
  recoverFeatureQueue
} = require("./feature-resume");
const { recoverInterruptedOperationState } = require("./operation-recovery");

// A JSON round-trip represents exactly what survives in state.json after a crash.
function persistedSnapshot(state) {
  return JSON.parse(JSON.stringify(state));
}

function simulateRestart(snapshot) {
  const restored = persistedSnapshot(snapshot);
  restored.completed = (restored.queue || []).filter(item => item.status === "completed").length;
  restored.currentIndex = Math.max(0, Math.min(Number(restored.currentIndex) || 0, (restored.queue || []).length));
  const operationMessages = recoverInterruptedOperationState(restored);
  const queueRecovery = recoverFeatureQueue(restored);
  return { state: restored, operationMessages, queueRecovery };
}

function activeFeatureItem(overrides = {}) {
  return {
    id: "feature-task-1",
    index: 0,
    kind: "feature",
    featureId: "feature-1",
    status: "running",
    attempts: 1,
    text: "Implement feature 1",
    ...overrides
  };
}

test("crash during repository setup is surfaced instead of silently cloning or initializing twice", () => {
  const { state, operationMessages, queueRecovery } = simulateRestart({
    status: "idle",
    currentIndex: 0,
    queue: [],
    featureProject: { status: "preparing", features: [{ id: "feature-1", status: "requested" }] },
    activeOperation: { id: "op-1", status: "interrupted", stage: "repository_setup" }
  });

  assert.ok(operationMessages.some(message => message.includes("Préparation Feature Development interrompue")));
  assert.equal(state.featureProject.status, "error");
  assert.equal(queueRecovery, null);
  assert.equal(state.queue.length, 0);
});

test("crash after the task is marked running but before assistant snapshot allows one safe initial submission", () => {
  const { state, queueRecovery } = simulateRestart({
    status: "running",
    currentIndex: 0,
    queue: [activeFeatureItem()],
    featureProject: { features: [{ id: "feature-1", status: "running" }] }
  });

  assert.equal(queueRecovery.status, "ready");
  assert.equal(state.queue[0].execution.phase, "prepared");
  assert.equal(getFeatureResumeAction(state.queue[0]), "submit");
  assert.equal(state.currentIndex, 0);
  assert.equal(state.completed, 0);
});

test("crash after a pending task is prepared between two completed tasks resumes the next task only", () => {
  const { state, queueRecovery } = simulateRestart({
    status: "running",
    currentIndex: 1,
    completed: 1,
    queue: [
      { id: "done-1", index: 0, kind: "feature", status: "completed", execution: { phase: "completed" } },
      { id: "next-2", index: 1, kind: "feature", featureId: "feature-2", status: "pending", attempts: 0 }
    ],
    featureProject: { features: [{ id: "feature-2", status: "requested" }] }
  });

  assert.equal(queueRecovery.status, "ready");
  assert.equal(state.queue[0].status, "completed");
  assert.equal(state.queue[1].status, "interrupted");
  assert.equal(getFeatureResumeAction(state.queue[1]), "submit");
  assert.equal(state.currentIndex, 1);
  assert.equal(state.completed, 1);
});

for (const phase of ["submitting", "submitted"]) {
  test("crash at ChatGPT checkpoint " + phase + " recovers the answer without another prompt", () => {
    const { state, queueRecovery } = simulateRestart({
      status: "running",
      currentIndex: 0,
      queue: [activeFeatureItem({ execution: { phase, baseline: { count: 3, id: "answer-3", text: "before" } } })],
      featureProject: { features: [{ id: "feature-1", status: "running" }] }
    });

    assert.equal(queueRecovery.status, "ready");
    assert.equal(state.queue[0].status, "interrupted");
    assert.equal(getFeatureResumeAction(state.queue[0]), "recover_response");
  });
}

for (const phase of ["response_received", "push_verification"]) {
  test("crash at " + phase + " reuses the saved response and does not resubmit the feature prompt", () => {
    const { state, queueRecovery } = simulateRestart({
      status: "running",
      currentIndex: 0,
      queue: [activeFeatureItem({
        response: "implementation pushed; receipt stored",
        pushReceipt: { repository: "owner/repo", branch: "main", commit: "a".repeat(40) },
        execution: { phase, baseline: { count: 3, id: "answer-3", text: "before" } }
      })],
      featureProject: { features: [{ id: "feature-1", status: "running" }] }
    });

    assert.equal(queueRecovery.status, "ready");
    assert.equal(getFeatureResumeAction(state.queue[0]), "continue_response");
    assert.equal(state.queue[0].response, "implementation pushed; receipt stored");
    assert.equal(state.queue[0].pushReceipt.commit, "a".repeat(40));
  });
}

test("crash after workflow verification is checkpointed reconciles the feature as complete without repeating verification", () => {
  const { state, queueRecovery } = simulateRestart({
    status: "running",
    currentIndex: 0,
    queue: [activeFeatureItem({
      response: "verified receipt",
      workflowStatus: { status: "success" },
      execution: { phase: "push_verified", pushVerifiedAt: "2026-12-21T08:00:00.000Z" }
    })],
    featureProject: { features: [{ id: "feature-1", status: "running" }] }
  });

  assert.equal(queueRecovery.status, "ready");
  assert.equal(queueRecovery.items[0].action, "complete");
  assert.equal(getFeatureResumeAction(state.queue[0]), "complete");
  assert.equal(state.queue[0].status, "interrupted");
});

test("a task already persisted as completed is not included in crash recovery", () => {
  const { state, queueRecovery } = simulateRestart({
    status: "running",
    currentIndex: 0,
    queue: [{ id: "done", index: 0, kind: "feature", status: "completed", execution: { phase: "completed" } }],
    featureProject: { features: [{ id: "feature-1", status: "ci_passed" }] }
  });

  assert.equal(queueRecovery, null);
  assert.equal(state.queue[0].status, "completed");
  assert.equal(state.completed, 1);
});

test("crash with an ambiguous submission checkpoint is blocked for manual review", () => {
  const { state, queueRecovery } = simulateRestart({
    status: "running",
    currentIndex: 0,
    queue: [activeFeatureItem({ execution: { phase: "submitting" } })],
    featureProject: { features: [{ id: "feature-1", status: "running" }] }
  });

  assert.equal(queueRecovery.status, "blocked");
  assert.equal(state.queue[0].status, "needs_review");
  assert.equal(getFeatureResumeAction(state.queue[0]), "manual_review");
});

test("crash during patch application never triggers automatic patch reapplication", () => {
  const { state, operationMessages } = simulateRestart({
    status: "idle",
    queue: [],
    featureProject: { status: "applying", pipeline: null },
    activeOperation: { id: "op-2", status: "interrupted", stage: "patch_application" }
  });

  assert.ok(operationMessages.some(message => message.includes("Application de patches interrompue")));
  assert.equal(state.featureProject.status, "error");
  assert.equal(state.featureProject.pipeline, null);
});

test("crash after the applied pipeline checkpoint preserves it but requires workspace inspection", () => {
  const { state } = simulateRestart({
    status: "idle",
    queue: [],
    featureProject: { status: "applied", pipeline: { status: "applied", changedFiles: ["src/app.js"], appliedAt: "now" } },
    activeOperation: { id: "op-3", status: "interrupted", stage: "patch_application" }
  });

  assert.equal(state.featureProject.status, "error");
  assert.equal(state.featureProject.pipeline.status, "applied");
  assert.deepEqual(state.featureProject.pipeline.changedFiles, ["src/app.js"]);
});

test("crash during validation converts an uncertain run to checks_failed instead of publishing", () => {
  const { state, operationMessages } = simulateRestart({
    status: "idle",
    queue: [],
    featureProject: { status: "validating", pipeline: { status: "applied", testsPassed: null, checkResults: [] } },
    activeOperation: { id: "op-4", status: "interrupted", stage: "validation_command" }
  });

  assert.ok(operationMessages.some(message => message.includes("Validation interrompue")));
  assert.equal(state.featureProject.pipeline.status, "checks_failed");
  assert.equal(state.featureProject.pipeline.testsPassed, false);
  assert.equal(state.featureProject.status, "checks_failed");
});

test("crash after a successful validation checkpoint preserves the passed result", () => {
  const { state } = simulateRestart({
    status: "idle",
    queue: [],
    featureProject: { status: "checks_passed", pipeline: { status: "checks_passed", testsPassed: true, checkResults: [{ id: "npm:test", status: "passed" }] } },
    activeOperation: { id: "op-5", status: "interrupted", stage: "validation_finished" }
  });

  assert.equal(state.featureProject.pipeline.status, "checks_passed");
  assert.equal(state.featureProject.pipeline.testsPassed, true);
  assert.equal(state.featureProject.status, "checks_passed");
});

test("crash during Git push requires remote verification before a retry", () => {
  const { state } = simulateRestart({
    status: "idle",
    queue: [],
    featureProject: { status: "checks_passed", pipeline: { status: "checks_passed", testsPassed: true } },
    activeOperation: { id: "op-6", status: "interrupted", stage: "git_push" }
  });

  assert.equal(state.featureProject.pipeline.status, "checks_passed");
  assert.match(state.featureProject.pipeline.pushError, /Vérifiez main sur GitHub/);
  assert.equal(state.featureProject.pipeline.push, undefined);
});

test("crash during GitHub Actions polling clears stale busy flags and preserves a retryable diagnostic", () => {
  const { state } = simulateRestart({
    status: "idle",
    queue: [],
    featureProject: {
      pipeline: {
        workflowCheckBusy: true,
        activeCheck: { id: "workflow", status: "running" }
      }
    },
    activeOperation: { id: "op-7", status: "interrupted", stage: "github_actions_check" }
  });

  assert.equal(state.featureProject.pipeline.workflowCheckBusy, false);
  assert.equal(state.featureProject.pipeline.activeCheck, null);
  assert.match(state.featureProject.pipeline.workflowCheckError, /interrompue par un redémarrage/);
});


test("crash after ChatGPT accepted a CI repair resumes by reading the saved assistant baseline", () => {
  const { state, queueRecovery } = simulateRestart({
    status: "running",
    currentIndex: 0,
    queue: [activeFeatureItem({
      response: "initial implementation receipt",
      pushReceipt: { repository: "owner/repo", branch: "main", commit: "a".repeat(40) },
      execution: {
        phase: "ci_repair_submitted",
        ciRepairBaseline: { count: 5, id: "assistant-5", text: "previous answer" },
        ciRepairAttempt: 2,
        ciRepairAttemptsCompleted: 1
      }
    })]
  });

  assert.equal(queueRecovery.status, "ready");
  assert.equal(state.queue[0].status, "interrupted");
  assert.equal(getFeatureResumeAction(state.queue[0]), "recover_ci_repair_response");
  assert.equal(state.queue[0].execution.ciRepairAttemptsCompleted, 1);
  assert.equal(state.queue[0].pushReceipt.commit, "a".repeat(40));
});

test("crash after a CI repair commit checkpoint preserves the newest commit and repair budget", () => {
  const latestReceipt = { repository: "owner/repo", branch: "main", commit: "b".repeat(40) };
  const { state, queueRecovery } = simulateRestart({
    status: "running",
    currentIndex: 0,
    queue: [activeFeatureItem({
      response: "initial implementation receipt",
      pushReceipt: latestReceipt,
      execution: {
        phase: "ci_repair_pushed",
        ciRepairAttemptsCompleted: 2,
        ciRepairAttempt: 2
      }
    })]
  });

  assert.equal(queueRecovery.status, "ready");
  assert.equal(getFeatureResumeAction(state.queue[0]), "continue_response");
  assert.equal(state.queue[0].pushReceipt.commit, latestReceipt.commit);
  assert.equal(state.queue[0].execution.ciRepairAttemptsCompleted, 2);
});

test("crash during an unconfirmed CI repair submission is sent to manual review", () => {
  const { state, queueRecovery } = simulateRestart({
    status: "running",
    currentIndex: 0,
    queue: [activeFeatureItem({
      response: "initial implementation receipt",
      execution: { phase: "ci_repair_submitting", ciRepairAttempt: 1 }
    })]
  });

  assert.equal(queueRecovery.status, "blocked");
  assert.equal(state.queue[0].status, "needs_review");
  assert.equal(getFeatureResumeAction(state.queue[0]), "manual_review");
});
