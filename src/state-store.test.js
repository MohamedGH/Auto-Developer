"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readJsonWithBackup, writeJsonAtomic } = require("./state-store");

function temporaryStateDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "auto-developer-state-"));
}

test("writes state atomically and retains the previous valid version as backup", () => {
  const directory = temporaryStateDir();
  const file = path.join(directory, "state.json");
  try {
    writeJsonAtomic(file, { revision: 1, queue: ["first"] });
    writeJsonAtomic(file, { revision: 2, queue: ["second"] });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { revision: 2, queue: ["second"] });
    assert.deepEqual(JSON.parse(fs.readFileSync(file + ".bak", "utf8")), { revision: 1, queue: ["first"] });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("recovers a corrupt primary state from the last valid backup and quarantines corruption", () => {
  const directory = temporaryStateDir();
  const file = path.join(directory, "state.json");
  try {
    writeJsonAtomic(file, { revision: 1, queue: ["safe"] });
    writeJsonAtomic(file, { revision: 2, queue: ["latest"] });
    fs.writeFileSync(file, '{"revision":', "utf8");
    const result = readJsonWithBackup(file);
    assert.equal(result.source, "backup");
    assert.equal(result.recovered, true);
    assert.deepEqual(result.value, { revision: 1, queue: ["safe"] });
    assert.ok(result.quarantinedPath && fs.existsSync(result.quarantinedPath));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("fails closed instead of silently resetting when state is corrupt without a backup", () => {
  const directory = temporaryStateDir();
  const file = path.join(directory, "state.json");
  try {
    fs.writeFileSync(file, "not-json", "utf8");
    assert.throws(() => readJsonWithBackup(file), error => error.code === "STATE_RECOVERY_FAILED");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("recovers from a backup when the primary state file is missing", () => {
  const directory = temporaryStateDir();
  const file = path.join(directory, "state.json");
  try {
    fs.writeFileSync(file + ".bak", JSON.stringify({ revision: 7 }), "utf8");
    const result = readJsonWithBackup(file);
    assert.equal(result.source, "backup");
    assert.deepEqual(result.value, { revision: 7 });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
