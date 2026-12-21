"use strict";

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

module.exports = { shouldAcceptStableResponse };
