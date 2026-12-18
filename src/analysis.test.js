const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  normalizeGithubRepoUrl, validateBranchName, redactLine,
  classifyHeuristics, buildHeuristicFindings, classifyFileHeuristics, walkRepository, parseStructuredFindings, isSafeRelativePath, readFileExcerpt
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


test("detects SQL injection, SSRF, open redirect, unsafe JWT decoding and weak password hashes", () => {
  const cases = [
    ["src/db.js", 4, 'db.query("SELECT * FROM users WHERE id = " + req.query.id);', "Potential SQL injection"],
    ["src/http.js", 8, "fetch(req.query.url);", "Potential server-side request forgery (SSRF)"],
    ["src/auth.js", 12, "res.redirect(req.query.next);", "Potential open redirect"],
    ["src/token.js", 15, "const claims = jwt.decode(token);", "JWT decoded without visible signature verification"],
    ["src/password.js", 7, 'crypto.createHash("md5").update(password);', "Weak password hashing algorithm"]
  ];
  for (const [file, line, code, title] of cases) {
    const findings = classifyHeuristics(file, line, code);
    assert.ok(findings.some(finding => finding.title === title), title);
    assert.ok(findings.every(finding => finding.verification === "needs_review"));
  }
});

test("detects multi-line dynamic SQL, client-controlled request URLs, CORS and Python shell execution", () => {
  const dynamicSql = "  " + String.fromCharCode(96) + "SELECT * FROM users WHERE id = " + String.fromCharCode(36) + "{req.query.id}" + String.fromCharCode(96);
  const findings = classifyFileHeuristics({
    path: "src/unsafe.js",
    content: [
      "db.query(",
      dynamicSql,
      ");",
      "fetch(",
      "  req.body.url",
      ");",
      "cors({",
      '  origin: "*",',
      "  credentials: true",
      "});"
    ].join("\n")
  });
  assert.ok(findings.some(finding => finding.title === "Potential SQL injection"));
  assert.ok(findings.some(finding => finding.title === "Potential server-side request forgery (SSRF)"));
  assert.ok(findings.some(finding => finding.title === "Wildcard CORS combined with credentials"));

  const python = classifyFileHeuristics({
    path: "scripts/unsafe.py",
    content: ["subprocess.run(", "    command,", "    shell=True", ")"].join("\n")
  });
  assert.ok(python.some(finding => finding.title === "Shell execution enabled for subprocess"));
});

test("detects N+1 queries and sequential awaits inside loops", () => {
  const nPlusOne = classifyFileHeuristics({
    path: "src/users.js",
    content: [
      "for (const user of users) {",
      "  const record = await db.findOne({ where: { userId: user.id } });",
      "}"
    ].join("\n")
  });
  assert.ok(nPlusOne.some(finding => finding.title === "Potential N+1 database access in loop"));

  const sequential = classifyFileHeuristics({
    path: "src/import.js",
    content: [
      "for (const file of files) {",
      "  await processFile(file);",
      "}"
    ].join("\n")
  });
  assert.ok(sequential.some(finding => finding.title === "Sequential asynchronous work inside loop"));
});

test("flags async forEach, empty catches and synchronous filesystem calls", () => {
  assert.ok(classifyHeuristics("src/jobs.js", 2, "items.forEach(async item => work(item));")
    .some(finding => finding.title === "Async callback passed to forEach"));
  assert.ok(classifyFileHeuristics({
    path: "src/jobs.js",
    content: ["try { work(); }", "catch (error) {", "}"].join("\n")
  }).some(finding => finding.title === "Exception silently swallowed"));
  assert.ok(classifyHeuristics("src/server.js", 10, "const value = fs.readFileSync(file);")
    .some(finding => finding.category === "performance"));
});

test("reduces false positives from comment-only sinks and placeholder credentials", () => {
  assert.deepEqual(classifyHeuristics("src/app.js", 1, "// eval(userInput);"), []);
  assert.deepEqual(classifyHeuristics("src/app.js", 2, 'const api_key = "replace-me";'), []);
  assert.deepEqual(classifyHeuristics("src/app.js", 3, 'const api_key = process.env.API_KEY;'), []);
  assert.equal(classifyHeuristics("src/app.js", 4, "const value = 1; // TODO verify this flow").length, 1);
});

test("orders findings by risk and aggregates bug, security and performance categories", () => {
  const findings = buildHeuristicFindings([
    { path: "src/low.js", content: "const value = fs.readFileSync(file);" },
    { path: "src/high.js", content: "const data = pickle.loads(payload);" },
    { path: "src/bug.js", content: "items.forEach(async item => work(item));" }
  ]);
  assert.equal(findings[0].title, "Python pickle deserialization");
  const categories = new Set(findings.map(finding => finding.category));
  assert.ok(categories.has("security"));
  assert.ok(categories.has("bugs"));
  assert.ok(categories.has("performance"));
});


test("flags nested-quantifier regular expressions as a low-confidence performance risk", () => {
  const findings = classifyHeuristics("src/regex.js", 3, "const pattern = /(a+)+$/;");
  const finding = findings.find(item => item.title === "Potential catastrophic regular-expression backtracking");
  assert.ok(finding);
  assert.equal(finding.category, "performance");
  assert.equal(finding.confidence, "low");
  assert.equal(finding.verification, "needs_review");
});

test("detects insecure debug mode and permissive chmod settings", () => {
  assert.ok(classifyHeuristics("app/settings.py", 5, "DEBUG = True")
    .some(finding => finding.title === "Debug mode enabled"));
  assert.ok(classifyHeuristics("src/files.js", 9, "fs.chmodSync(file, 0o777);")
    .some(finding => finding.title === "Overly permissive filesystem permissions"));
});


test("detects and redacts GitLab tokens without flagging parameterized SQL", () => {
  const exposed = redactLine('const token = "glpat-abcdefghijklmnopqrstuvwxyz123456";');
  assert.match(exposed, /REDACTED/);
  assert.doesNotMatch(exposed, /glpat-/);
  const safe = classifyFileHeuristics({
    path: "src/db.js",
    content: 'db.query("SELECT * FROM users WHERE id = ?", [userId]);'
  });
  assert.equal(safe.some(finding => finding.category === "security" && finding.title === "Potential SQL injection"), false);
});


test("bounds repository scan memory and skips generated minified bundles", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "auto-dev-scan-budget-"));
  try {
    fs.writeFileSync(path.join(root, "a.js"), "const a = 123;\n", "utf8");
    fs.writeFileSync(path.join(root, "b.js"), "const b = 456;\n", "utf8");
    fs.writeFileSync(path.join(root, "bundle.min.js"), "const minified = true;\n", "utf8");
    const result = walkRepository(root, { maxTotalBytes: 20, maxFileBytes: 1000, maxFiles: 50 });
    assert.ok(result.totalBytes <= 20);
    assert.ok(result.skippedBudget >= 1);
    assert.equal(result.files.some(file => file.path === "bundle.min.js"), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
