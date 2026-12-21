"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  shouldAcceptStableResponse,
  createCompletionMarker,
  buildPromptWithCompletionMarker,
  normalizeCompletionCandidate,
  findCompletionInCandidates,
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

test("finds a marker when ChatGPT's message container appends interface text after the answer", () => {
  const marker = "AUTO_DEV_DONE_0123456789ABCDEF0123456789ABCDEF";
  const result = findCompletionInCandidates([
    { source: "message.innerText", text: "Done.\n" + marker + "\nCopy\nGood response" }
  ], marker);
  assert.equal(result.response, "Done.");
  assert.equal(result.candidateSource, "message.innerText");
  assert.ok(result.trailingTextLength > 0);
});

test("checks rendered text and raw textContent candidates independently", () => {
  const marker = "AUTO_DEV_DONE_0123456789ABCDEF0123456789ABCDEF";
  const result = findCompletionInCandidates([
    { source: "markdown.innerText", text: "Done without marker" },
    { source: "markdown.textContent", text: "Done.\n" + marker }
  ], marker);
  assert.equal(result.response, "Done.");
  assert.equal(result.candidateSource, "markdown.textContent");
  assert.equal(result.candidateIndex, 1);
});

test("normalizes zero-width characters and non-breaking spaces before matching", () => {
  const marker = "AUTO_DEV_DONE_0123456789ABCDEF0123456789ABCDEF";
  const contaminated = marker.slice(0, 12) + "\u200B" + marker.slice(12);
  assert.equal(normalizeCompletionCandidate("Done.\u00A0" + contaminated), "Done. " + marker);
  assert.equal(extractCompletedResponse("Done.\u00A0" + contaminated, marker), "Done.");
});

test("accepts a marker surrounded by markdown emphasis but not embedded in another token", () => {
  const marker = "AUTO_DEV_DONE_0123456789ABCDEF0123456789ABCDEF";
  assert.equal(extractCompletedResponse("Done.\n*" + marker + "*", marker), "Done.");
  assert.equal(extractCompletedResponse("Done.\nX" + marker, marker), null);
  assert.equal(extractCompletedResponse("Done.\n" + marker + "X", marker), null);
});

test("accepts only the exact current marker and strips it from the response", () => {
  const marker = "AUTO_DEV_DONE_0123456789ABCDEF0123456789ABCDEF";
  assert.equal(extractCompletedResponse("Implementation done.\n" + marker, marker), "Implementation done.");
  assert.equal(extractCompletedResponse("Implementation done.\nAUTO_DEV_DONE_WRONG", marker), null);
  assert.equal(extractCompletedResponse("Implementation done.", marker), null);
  assert.equal(extractCompletedResponse(marker, marker), null);
});
