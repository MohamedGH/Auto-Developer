const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { safeRepoPath, extractUnifiedPatch, resolveRepoPath } = require("./fix-pipeline");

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

test("blocks traversal, secrets and internal app directories", () => {
  assert.throws(() => safeRepoPath("../outside.js"), /traversal/);
  assert.throws(() => safeRepoPath(".env"), /sensitive/);
  assert.throws(() => safeRepoPath("src/../../outside.js"), /traversal/);
  assert.throws(() => safeRepoPath("node_modules/pkg/index.js"), /sensitive/);
  assert.equal(safeRepoPath("src/fix.js"), "src/fix.js");
});

test("normalizes paths within the cloned repository", () => {
  const root = path.resolve("test-workspace");
  assert.equal(resolveRepoPath(root, "src/app.js").safe, "src/app.js");
  assert.throws(() => resolveRepoPath(root, "..\\outside.js"));
});
