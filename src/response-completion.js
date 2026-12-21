"use strict";

const crypto = require("crypto");

function createCompletionMarker() {
  return "AUTO_DEV_DONE_" + crypto.randomBytes(16).toString("hex").toUpperCase();
}

function buildPromptWithCompletionMarker(prompt, marker) {
  if (!marker || !/^AUTO_DEV_DONE_[A-F0-9]{32}$/.test(marker)) {
    throw new Error("A valid unique ChatGPT completion marker is required.");
  }
  return String(prompt || "").trimEnd() +
    "\n\n--- AUTO-DEVELOPER COMPLETION PROTOCOL ---\n" +
    "After you have fully completed the entire response, append this exact marker as the final line, with no text after it:\n" +
    marker +
    "\nDo not output this marker earlier, quote it, or put it inside a code block. If you cannot complete the task, explain the blocker and still put the marker on the final line. The marker is a machine-readable end-of-response signal.";
}

function extractCompletedResponse(text, marker) {
  if (!marker || typeof text !== "string") return null;
  const normalized = text.replace(/\r\n/g, "\n").trimEnd();
  const lines = normalized.split("\n");
  if (!lines.length || lines[lines.length - 1].trim() !== marker) return null;
  lines.pop();
  const response = lines.join("\n").trimEnd();
  return response ? response : null;
}

function shouldAcceptStableResponse({
  generating,
  stableChecks,
  requiredStableChecks,
  generatingGraceChecks
}) {
  const checks = Number(stableChecks);
  const normalThreshold = Math.max(1, Number(requiredStableChecks) || 1);
  const graceThreshold = Math.max(normalThreshold, Number(generatingGraceChecks) || normalThreshold);
  if (!Number.isFinite(checks) || checks < 0) return false;
  return checks >= (generating ? graceThreshold : normalThreshold);
}

module.exports = {
  shouldAcceptStableResponse,
  createCompletionMarker,
  buildPromptWithCompletionMarker,
  extractCompletedResponse
};
