const test = require("node:test");
const assert = require("node:assert/strict");
const {
  collectFeatureRepairBlockers,
  explainFeatureRepairFailure,
  summarizeFeatureValidation
} = require("./feature-repair-diagnostics");

function validInput(overrides = {}) {
  return {
    projectAvailable: true,
    workspaceExists: true,
    automationBusy: false,
    browserReady: true,
    confirm: true,
    maxIterations: 2,
    pipeline: {
      status: "checks_failed",
      testsPassed: false,
      checkResults: [{ id: "npm:test", label: "npm test", status: "failed", exitCode: 1, output: "Assertion failed" }],
      approvedCheckIds: ["npm:test"],
      availableChecks: [{ id: "npm:test", label: "npm test" }],
      changedFiles: ["src/app.js"],
      fileHashes: { "src/app.js": "sha256-value" }
    },
    ...overrides
  };
}

test("accepts a complete and authorized Feature Development repair preflight", () => {
  assert.deepEqual(collectFeatureRepairBlockers(validInput()), []);
});

test("reports independent blockers with actionable messages", () => {
  const blockers = collectFeatureRepairBlockers(validInput({
    automationBusy: true,
    browserReady: false,
    confirm: false,
    workspaceExists: false,
    pipeline: {
      status: "applied",
      testsPassed: null,
      checkResults: [],
      approvedCheckIds: [],
      changedFiles: [],
      fileHashes: {}
    }
  }));
  const codes = blockers.map(item => item.code);
  assert.ok(codes.includes("AUTOMATION_BUSY"));
  assert.ok(codes.includes("CHATGPT_SESSION_NOT_READY"));
  assert.ok(codes.includes("CONSENT_REQUIRED"));
  assert.ok(codes.includes("VALIDATION_NOT_FAILED"));
  assert.ok(codes.includes("FAILED_CHECK_OUTPUT_MISSING"));
  assert.ok(codes.includes("APPROVED_CHECKS_MISSING"));
  assert.ok(codes.includes("PATCH_BASELINE_MISSING"));
  assert.ok(codes.includes("WORKSPACE_MISSING"));
  assert.ok(blockers.every(item => item.message && item.action && item.stage));
});

test("rejects a workspace whose approved file hashes are incomplete", () => {
  const blockers = collectFeatureRepairBlockers(validInput({
    pipeline: {
      status: "checks_failed",
      testsPassed: false,
      checkResults: [{ id: "test", status: "failed" }],
      approvedCheckIds: ["test"],
      availableChecks: [{ id: "test", label: "test" }],
      changedFiles: ["src/a.js", "src/b.js"],
      fileHashes: { "src/a.js": "sha256" }
    }
  }));
  assert.ok(blockers.some(item => item.code === "PATCH_BASELINE_MISSING"));
});

test("explains ChatGPT timeouts and warns that the prompt may already have been sent", () => {
  const result = explainFeatureRepairFailure("chatgpt_request", new Error("Timed out waiting for ChatGPT to finish"));
  assert.equal(result.code, "CHATGPT_RESPONSE_TIMEOUT");
  assert.match(result.message, /n'a pas terminé/);
  assert.match(result.action, /Inspectez la conversation/);
});

test("distinguishes a missing AI patch from a patch rejected by safety rules", () => {
  const missing = explainFeatureRepairFailure("patch_validation", new Error("ChatGPT did not return an AUTO_DEVELOPER_PATCH block or diff fence."));
  const rejected = explainFeatureRepairFailure("patch_application", new Error("Automatic repair cannot modify tests, dependency manifests, or validation configuration."));
  assert.equal(missing.code, "AI_DID_NOT_RETURN_PATCH");
  assert.equal(rejected.code, "REPAIR_PATCH_REJECTED_BY_POLICY");
});

test("summarizes failed and timed-out validation commands", () => {
  const result = summarizeFeatureValidation([
    { id: "npm:check", label: "npm run check", status: "passed", exitCode: 0 },
    { id: "npm:test", label: "npm test", status: "failed", exitCode: 1 },
    { id: "npm:build", label: "npm run build", status: "timeout", exitCode: null }
  ]);
  assert.equal(result.code, "TESTS_STILL_FAIL");
  assert.match(result.message, /npm test \(code 1\)/);
  assert.match(result.message, /npm run build \(délai dépassé\)/);
  assert.equal(result.failedChecks.length, 2);
});

test("detects approved validation IDs that are no longer available", () => {
  const blockers = collectFeatureRepairBlockers(validInput({
    pipeline: {
      status: "checks_failed",
      testsPassed: false,
      checkResults: [{ id: "npm:test", status: "failed" }],
      approvedCheckIds: ["npm:test"],
      availableChecks: [{ id: "npm:lint", label: "npm run lint" }],
      changedFiles: ["src/app.js"],
      fileHashes: { "src/app.js": "sha256-value" }
    }
  }));
  assert.ok(blockers.some(item => item.code === "APPROVED_CHECKS_NOT_AVAILABLE"));
});


test("malformed persisted validation arrays produce blockers instead of crashing preflight", () => {
  const blockers = collectFeatureRepairBlockers(validInput({
    pipeline: {
      status: "checks_failed",
      testsPassed: false,
      checkResults: { invalid: true },
      approvedCheckIds: ["npm:test"],
      availableChecks: { invalid: true },
      changedFiles: ["src/app.js"],
      fileHashes: []
    }
  }));
  const codes = blockers.map(item => item.code);
  assert.ok(codes.includes("FAILED_CHECK_OUTPUT_MISSING"));
  assert.ok(codes.includes("APPROVED_CHECKS_NOT_AVAILABLE"));
  assert.ok(codes.includes("PATCH_BASELINE_MISSING"));
});
