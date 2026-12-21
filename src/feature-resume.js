"use strict";

const FEATURE_CI_CHECKPOINT_PHASES = new Set([
  "ci_repair_submitting",
  "ci_repair_submitted",
  "ci_repair_response_received",
  "ci_repair_pushed",
  "ci_workflow_verification",
  "ci_workflow_failed",
  "ci_workflow_verified"
]);

function isFeatureCiCheckpointPhase(phase) {
  return FEATURE_CI_CHECKPOINT_PHASES.has(String(phase || ""));
}

function getFeatureResumeAction(item) {
  if (!item || !item.execution || typeof item.execution !== "object") return "manual_review";
  const execution = item.execution;
  if (["push_verified", "completed"].includes(execution.phase)) return "complete";
  if (execution.phase === "ci_repair_submitting") return "manual_review";
  if (execution.phase === "ci_repair_submitted") {
    return execution.ciRepairBaseline && typeof execution.ciRepairBaseline === "object"
      ? "recover_ci_repair_response"
      : "manual_review";
  }
  if (execution.phase === "ci_repair_response_received") {
    return typeof execution.ciRepairResponse === "string" && execution.ciRepairResponse.length > 0
      ? "continue_response"
      : "manual_review";
  }
  if (["ci_repair_pushed", "ci_workflow_verification", "ci_workflow_failed", "ci_workflow_verified"].includes(execution.phase)) {
    return typeof item.response === "string" && item.response.length > 0 ? "continue_response" : "manual_review";
  }
  if (["response_received", "push_verification"].includes(execution.phase)) return typeof item.response === "string" && item.response.length > 0 ? "continue_response" : "manual_review";
  if (["submitting", "submitted"].includes(execution.phase)) return execution.baseline && typeof execution.baseline === "object" ? "recover_response" : "manual_review";
  if (execution.phase === "prepared") return "submit";
  return "manual_review";
}

function getFeatureRepairResumeAction(record) {
  if (!record || typeof record !== "object") return "start";
  if (record.testsPassed === true || record.status === "tests_passed") return "complete";
  if (record.status === "tests_failed") return "next_iteration";
  if (record.stage === "patch_application" && record.appliedAt && record.response) return "validate";
  if (record.stage === "test_validation" && record.appliedAt && record.response) return "validate";
  if (record.stage === "response_received" && record.response) return "apply_patch";
  if (["preparation", "prompt_preparation", "starting"].includes(record.stage) && !record.response) return "request_chatgpt";
  // A request may have reached ChatGPT or a patch may have been partly applied.
  // Never replay either side effect when its completion cannot be proven.
  return "manual_review";
}

function recoverFeatureQueue(state) {
  const featureItems = (state.queue || []).filter(item => ["feature", "feature_plan"].includes(item.kind));
  if (!featureItems.length) return null;
  const wasActive = ["running", "paused", "stopping", "stopped"].includes(state.status);
  const currentPending = featureItems.find(item => item.status === "pending" && Number(item.index) === Number(state.currentIndex));
  if (wasActive && currentPending && !currentPending.execution) {
    currentPending.execution = { phase: "prepared", preparedAt: new Date().toISOString() };
  }

  // The runner persists status=running before taking the assistant snapshot and
  // before persisting phase=submitting. If it crashes in that narrow interval,
  // no prompt has been sent yet, so the first submission is safe to resume.
  const currentRunningWithoutCheckpoint = featureItems.find(item =>
    item.status === "running" &&
    Number(item.index) === Number(state.currentIndex) &&
    !item.execution
  );
  if (wasActive && currentRunningWithoutCheckpoint) {
    currentRunningWithoutCheckpoint.execution = { phase: "prepared", preparedAt: new Date().toISOString() };
  }

  const candidates = featureItems.filter(item =>
    item.status === "running" ||
    (item.status === "error" && item.execution && getFeatureResumeAction(item) !== "manual_review") ||
    item.status === "interrupted" ||
    (wasActive && item.status === "pending" && item.execution && getFeatureResumeAction(item) === "submit")
  );
  if (!candidates.length) return null;
  const recoveredAt = new Date().toISOString();
  const items = [];
  for (const item of candidates) {
    const action = getFeatureResumeAction(item);
    item.status = action === "manual_review" ? "needs_review" : "interrupted";
    item.error = action === "manual_review" ? "Cette étape ne peut pas être reprise en sécurité. Vérifiez la conversation avant de la réinitialiser." : "Étape interrompue. Elle sera réconciliée avant tout nouvel envoi.";
    if (item.kind === "feature" && state.featureProject && Array.isArray(state.featureProject.features)) {
      const feature = state.featureProject.features.find(entry => entry.id === item.featureId);
      if (feature) feature.status = action === "manual_review" ? "needs_review" : "interrupted";
    }
    if (item.kind === "feature_plan" && state.featureProject) {
      state.featureProject.planStatus = action === "manual_review" ? "error" : "interrupted";
      state.featureProject.status = action === "manual_review" ? "error" : "interrupted";
    }
    items.push({ id: item.id, label: item.label || item.kind, action, status: item.status });
  }
  const firstPending = (state.queue || []).findIndex(item => item.status !== "completed");
  state.currentIndex = firstPending < 0 ? state.queue.length : firstPending;
  state.completed = (state.queue || []).filter(item => item.status === "completed").length;
  state.currentPrompt = null;
  state.status = "interrupted";
  state.finishedAt = recoveredAt;
  state.lastError = items.some(item => item.status === "needs_review") ? "Reprise partielle : certaines étapes nécessitent une vérification manuelle pour éviter un doublon." : "Feature Development interrompu. Reconnectez ChatGPT puis utilisez Reprendre automatiquement.";
  state.featureRecovery = { status: items.some(item => item.status === "needs_review") ? "blocked" : "ready", recoveredAt, items };
  return state.featureRecovery;
}

module.exports = { isFeatureCiCheckpointPhase, getFeatureResumeAction, getFeatureRepairResumeAction, recoverFeatureQueue };
