const test = require("node:test");
const assert = require("node:assert/strict");
const { slugifyProjectName, normalizeFeatureRequests, buildFeaturePlanPrompt, buildFeatureImplementationPrompt } = require("./features");

test("slugifyProjectName normalizes names and rejects unsafe values", () => {
  assert.equal(slugifyProjectName("Mon Nouveau Projet"), "mon-nouveau-projet");
  assert.equal(slugifyProjectName("École & Révisions"), "ecole-revisions");
  assert.equal(slugifyProjectName("../bad"), "bad");
  assert.throws(() => slugifyProjectName("x"), /Project name/);
});

test("normalizeFeatureRequests parses priorities, trims and deduplicates requests", () => {
  const features = normalizeFeatureRequests([
    "[high] Ajouter un historique des révisions",
    "Ajouter un mode sombre",
    " Ajouter un historique des révisions "
  ]);
  assert.equal(features.length, 2);
  assert.equal(features[0].priority, "high");
  assert.equal(features[0].id, "feature-1");
  assert.equal(features[1].priority, "medium");
});

test("normalizeFeatureRequests enforces bounded non-empty backlog entries", () => {
  assert.throws(() => normalizeFeatureRequests([]), /between 1 and 15/);
  assert.throws(() => normalizeFeatureRequests([""]), /non-empty/);
  assert.throws(() => normalizeFeatureRequests(["x".repeat(1801)]), /1,800 characters/);
});

test("feature plan prompt includes all requests and structured output contract", () => {
  const prompt = buildFeaturePlanPrompt({
    name: "demo", repository: "owner/demo", branch: "main", description: "Demo app",
    stack: ["Node.js"], fileCount: 2, sensitiveFilesCount: 1,
    fileList: ["README.md", "src/index.js"], contextFiles: [{ path: "README.md", content: "# Demo" }],
    features: [{ id: "feature-1", title: "Dark mode", description: "Add a dark mode", priority: "high" }]
  });
  assert.match(prompt, /feature-1/);
  assert.match(prompt, /AUTO_DEVELOPER_FEATURE_PLAN/);
  assert.match(prompt, /acceptanceCriteria/);
});

test("feature implementation prompt requires an applicable unified patch", () => {
  const prompt = buildFeatureImplementationPrompt({
    name: "demo", repository: "owner/demo", branch: "main", baseCommit: "abc123",
    stack: ["Node.js"], features: [{ id: "feature-1", title: "Dark mode", description: "Add a dark mode", priority: "high" }],
    planResponse: "Implement settings and persist preference.", contextFiles: [{ path: "README.md", content: "# Demo" }]
  });
  assert.match(prompt, /AUTO_DEVELOPER_PATCH/);
  assert.match(prompt, /abc123/);
  assert.match(prompt, /regression tests/);
});
