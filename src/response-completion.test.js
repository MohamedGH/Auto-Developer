"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  shouldAcceptStableResponse,
  createCompletionMarker,
  buildPromptWithCompletionMarker,
  extractCompletedResponse
} = require("./response-completion");

test("accepts a stable completed ChatGPT response after the normal stability threshold", () => {
  assert.equal(shouldAcceptStableResponse({
    generating: false,
    stableChecks: 4,
    requiredStableChecks: 4,
    generatingGraceChecks: 10
  }), true);
});

test("does not accept an unstable response before the normal threshold", () => {
  assert.equal(shouldAcceptStableResponse({
    generating: false,
    stableChecks: 3,
    requiredStableChecks: 4,
    generatingGraceChecks: 10
  }), false);
});

test("recovers when ChatGPT's stop-generation indicator remains visible after the answer is stable", () => {
  const options = { generating: true, requiredStableChecks: 4, generatingGraceChecks: 10 };
  assert.equal(shouldAcceptStableResponse({ ...options, stableChecks: 9 }), false);
  assert.equal(shouldAcceptStableResponse({ ...options, stableChecks: 10 }), true);
});

test("never accepts a negative or non-finite stability count", () => {
  const options = { generating: false, requiredStableChecks: 4, generatingGraceChecks: 10 };
  assert.equal(shouldAcceptStableResponse({ ...options, stableChecks: -1 }), false);
  assert.equal(shouldAcceptStableResponse({ ...options, stableChecks: Infinity }), false);
});

test("creates a unique machine-readable completion marker for every prompt", () => {
  const first = createCompletionMarker();
  const second = createCompletionMarker();
  assert.match(first, /^AUTO_DEV_DONE_[A-F0-9]{32}$/);
  assert.match(second, /^AUTO_DEV_DONE_[A-F0-9]{32}$/);
  assert.notEqual(first, second);
});

test("adds an explicit final-line instruction to the ChatGPT prompt", () => {
  const marker = "AUTO_DEV_DONE_0123456789ABCDEF0123456789ABCDEF";
  const prompt = buildPromptWithCompletionMarker("Implement the task.", marker);
  assert.ok(prompt.startsWith("Implement the task."));
  assert.ok(prompt.includes("append this exact marker as the final line"));
  assert.ok(prompt.endsWith(marker + "\nDo not output this marker earlier, quote it, or put it inside a code block. If you cannot complete the task, explain the blocker and still put the marker on the final line. The marker is a machine-readable end-of-response signal."));
});

test("accepts only the exact marker on the final non-empty line and strips it from the response", () => {
  const marker = "AUTO_DEV_DONE_0123456789ABCDEF0123456789ABCDEF";
  assert.equal(extractCompletedResponse("Implementation done.\n" + marker, marker), "Implementation done.");
  assert.equal(extractCompletedResponse("Implementation done.\n" + marker + "\nMore text", marker), null);
  assert.equal(extractCompletedResponse("Implementation done.\nAUTO_DEV_DONE_WRONG", marker), null);
  assert.equal(extractCompletedResponse("Implementation done.", marker), null);
  assert.equal(extractCompletedResponse(marker, marker), null);
});

test("does not accept a marker that appears before the end of the response", () => {
  const marker = "AUTO_DEV_DONE_0123456789ABCDEF0123456789ABCDEF";
  assert.equal(extractCompletedResponse(marker + "\nAdditional response text", marker), null);
});
