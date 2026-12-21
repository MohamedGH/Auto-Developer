"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { shouldAcceptStableResponse } = require("./response-completion");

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
