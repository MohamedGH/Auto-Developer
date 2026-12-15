const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  normalizeGithubRepoUrl, validateBranchName, redactLine,
  classifyHeuristics, parseStructuredFindings, isSafeRelativePath, readFileExcerpt
} = require("./analysis");

test("normalizes a plain GitHub repository URL", () => {
  const result = normalizeGithubRepoUrl("https://github.com/example/project.git");
  assert.equal(result.fullName, "example/project");
  assert.equal(result.url, "https://github.com/example/project.git");
});

test("rejects non-GitHub URLs and embedded credentials", () => {
  assert.throws(() => normalizeGithubRepoUrl("https://example.com/a/b"), /Only HTTPS GitHub/);
  assert.throws(() => normalizeGithubRepoUrl("https://user:token@github.com/a/b"), /Do not include credentials/);
  assert.throws(() => normalizeGithubRepoUrl("https://github.com/a/b/issues"), /repository URL only/);
});

test("validates branch names without option injection", () => {
  assert.equal(validateBranchName("feature/scan-mode"), "feature/scan-mode");
  assert.throws(() => validateBranchName("--upload-pack=bad"), /valid Git branch/);
  assert.throws(() => validateBranchName("feature..bad"), /valid Git branch/);
});

test("redacts credential-like values without returning them", () => {
  const secretLine = 'const api_key = "AIza123456789012345678901234567890123";';
  const redacted = redactLine(secretLine);
  assert.match(redacted, /REDACTED/);
  assert.doesNotMatch(redacted, /AIza123/);
});

test("flags static indicators as review leads, not confirmed vulnerabilities", () => {
  const findings = classifyHeuristics("src/view.js", 8, "node.innerHTML = userInput;");
  assert.equal(findings.length, 1);
  assert.equal(findings[0].category, "security");
  assert.equal(findings[0].verification, "needs_review");
});

test("parses structured findings and normalizes model fields", () => {
  const response = "Audit summary\n<AUTO_DEVELOPER_FINDINGS>\n" + JSON.stringify({
    findings: [{
      id: "F-1", title: "Potential XSS", category: "security", severity: "high",
      confidence: "medium", status: "needs_review", file: "src/view.js", line: 12,
      evidence: "innerHTML = value", impact: "Untrusted markup may execute",
      recommendation: "Use textContent", test: "Add rendering regression"
    }]
  }) + "\n</AUTO_DEVELOPER_FINDINGS>";
  const parsed = parseStructuredFindings(response);
  assert.equal(parsed.findings.length, 1);
  assert.equal(parsed.findings[0].severity, "high");
  assert.equal(parsed.findings[0].status, "needs_review");
});

test("rejects malformed or missing findings blocks", () => {
  assert.throws(() => parseStructuredFindings("No structured findings"), /No JSON object/);
  assert.throws(() => parseStructuredFindings('{"summary":"no findings property"}'), /findings array/);
});

test("prevents path traversal when reading source excerpts", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "auto-dev-test-"));
  try {
    fs.writeFileSync(path.join(root, "safe.js"), "line one\nline two\nline three\n", "utf8");
    assert.equal(isSafeRelativePath(root, "../outside.js"), false);
    assert.equal(isSafeRelativePath(root, "safe.js"), true);
    assert.match(readFileExcerpt(root, "safe.js", 2), /line two/);
    assert.equal(readFileExcerpt(root, "../outside.js", 1), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
