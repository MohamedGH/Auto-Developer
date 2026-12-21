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

function normalizeCompletionCandidate(text) {
  return String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/\u00A0/g, " ");
}

function findCompletionInCandidates(candidates, marker) {
  if (!marker || !/^AUTO_DEV_DONE_[A-F0-9]{32}$/.test(marker)) return null;
  const values = Array.isArray(candidates) ? candidates : [candidates];
  for (let candidateIndex = 0; candidateIndex < values.length; candidateIndex++) {
    const candidate = values[candidateIndex];
    const rawText = candidate && typeof candidate === "object" ? candidate.text : candidate;
    const normalized = normalizeCompletionCandidate(rawText);
    const markerIndex = normalized.lastIndexOf(marker);
    if (markerIndex < 0) continue;

    const before = normalized.slice(0, markerIndex);
    const after = normalized.slice(markerIndex + marker.length);
    const previousCharacter = before.slice(-1);
    const nextCharacter = after.slice(0, 1);
    if (/[A-Za-z0-9_]/.test(previousCharacter) || /[A-Za-z0-9_]/.test(nextCharacter)) continue;

    const response = before.replace(/[ \t]*[*_~]+[ \t]*$/g, "").trimEnd();
    if (!response) continue;
    return {
      response,
      candidateIndex,
      candidateSource: candidate && typeof candidate === "object" ? candidate.source || "dom" : "text",
      candidateLength: normalized.length,
      trailingTextLength: after.length
    };
  }
  return null;
}

function extractCompletedResponse(text, marker) {
  const result = findCompletionInCandidates([text], marker);
  return result ? result.response : null;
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
  normalizeCompletionCandidate,
  findCompletionInCandidates,
  extractCompletedResponse
};
