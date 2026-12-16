const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const {
  safeRepoPath,
  extractUnifiedPatch,
  resolveRepoPath,
  hashPatchFiles,
  applyUnifiedPatches
} = require("./fix-pipeline");

test("extracts a marked unified patch and its file list", () => {
  const response = [
    "I verified the issue.",
    "<AUTO_DEVELOPER_PATCH>",
    "~~~diff",
    "diff --git a/src/file.js b/src/file.js",
    "--- a/src/file.js",
    "+++ b/src/file.js",
    "@@ -1 +1 @@",
    "-const a = 1;",
    "+const a = 2;",
    "~~~",
    "</AUTO_DEVELOPER_PATCH>"
  ].join("\n");
  const parsed = extractUnifiedPatch(response);
  assert.match(parsed.patch, /^diff --git/);
  assert.deepEqual(parsed.files, ["src/file.js"]);
});

test("rejects missing markers, malformed diffs and binary changes", () => {
  assert.throws(() => extractUnifiedPatch("I changed the file."), /did not return/);
  assert.throws(() => extractUnifiedPatch("<AUTO_DEVELOPER_PATCH>hello</AUTO_DEVELOPER_PATCH>"), /standard unified/);
  const binary = "<AUTO_DEVELOPER_PATCH>diff --git a/image.png b/image.png\nGIT binary patch\n@@ -1 +1 @@\n</AUTO_DEVELOPER_PATCH>";
  assert.throws(() => extractUnifiedPatch(binary), /Binary patches/);
});

test("blocks traversal, secrets, workflow files and internal app directories", () => {
  assert.throws(() => safeRepoPath("../outside.js"), /traversal/);
  assert.throws(() => safeRepoPath(".env"), /sensitive/);
  assert.throws(() => safeRepoPath("src/.ENV.local"), /sensitive/);
  assert.throws(() => safeRepoPath("src/../../outside.js"), /traversal/);
  assert.throws(() => safeRepoPath("node_modules/pkg/index.js"), /sensitive/);
  assert.throws(() => safeRepoPath(".github/workflows/release.yml"), /sensitive/);
  assert.equal(safeRepoPath("src/fix.js"), "src/fix.js");
});

test("normalizes paths within the cloned repository and rejects symlink traversal", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "auto-dev-path-test-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "auto-dev-outside-"));
  try {
    assert.equal(resolveRepoPath(root, "src/app.js").safe, "src/app.js");
    assert.throws(() => resolveRepoPath(root, "..\\outside.js"));
    fs.symlinkSync(outside, path.join(root, "linked"), "junction");
    assert.throws(() => resolveRepoPath(root, "linked/secret.txt"), /symbolic link/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("applies a validated patch to a clean git workspace", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "auto-dev-apply-test-"));
  const repo = path.join(temp, "repo");
  const data = path.join(temp, "data");
  fs.mkdirSync(repo);
  fs.mkdirSync(data);
  try {
    execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.invalid"], { stdio: "ignore" });
    fs.mkdirSync(path.join(repo, "src"));
    fs.writeFileSync(path.join(repo, "src", "value.js"), "const value = 1;\n", "utf8");
    execFileSync("git", ["-C", repo, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", repo, "commit", "-m", "baseline"], { stdio: "ignore" });
    const baseCommit = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const patch = [
      "diff --git a/src/value.js b/src/value.js",
      "--- a/src/value.js",
      "+++ b/src/value.js",
      "@@ -1 +1 @@",
      "-const value = 1;",
      "+const value = 2;"
    ].join("\n");
    const result = await applyUnifiedPatches({
      workspacePath: repo,
      patchItems: [{ patch }],
      dataDir: data,
      baseCommit
    });
    assert.equal(result.status, "applied");
    assert.deepEqual(result.changedFiles, ["src/value.js"]);
    assert.match(result.fileHashes["src/value.js"], /^[a-f0-9]{64}$/);
    assert.deepEqual(hashPatchFiles(repo, ["src/value.js"]), result.fileHashes);
    assert.equal(fs.readFileSync(path.join(repo, "src", "value.js"), "utf8"), "const value = 2;\n");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
