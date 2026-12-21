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
    writeJsonAtomic(file, { revision: 1, queue: [{ text: "first" }] });
    writeJsonAtomic(file, { revision: 2, queue: [{ text: "second" }] });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { revision: 2, queue: [{ text: "second" }] });
    assert.deepEqual(JSON.parse(fs.readFileSync(file + ".bak", "utf8")), { revision: 1, queue: [{ text: "first" }] });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("recovers a corrupt primary state from the last valid backup and quarantines corruption", () => {
  const directory = temporaryStateDir();
  const file = path.join(directory, "state.json");
  try {
    writeJsonAtomic(file, { revision: 1, queue: [{ text: "safe" }] });
    writeJsonAtomic(file, { revision: 2, queue: [{ text: "latest" }] });
    fs.writeFileSync(file, '{"revision":', "utf8");
    const result = readJsonWithBackup(file);
    assert.equal(result.source, "backup");
    assert.equal(result.recovered, true);
    assert.deepEqual(result.value, { revision: 1, queue: [{ text: "safe" }] });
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

test("rejects structurally invalid JSON state instead of accepting it as a valid save", () => {
  const directory = temporaryStateDir();
  const file = path.join(directory, "state.json");
  try {
    fs.writeFileSync(file, JSON.stringify({ queue: { lost: "prompts" }, settings: {} }), "utf8");
    assert.throws(() => readJsonWithBackup(file), error => error.code === "STATE_RECOVERY_FAILED" && /queue must be an array/.test(error.message));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("restores the previous valid backup when the primary JSON has an invalid state shape", () => {
  const directory = temporaryStateDir();
  const file = path.join(directory, "state.json");
  try {
    writeJsonAtomic(file, { revision: 1, queue: [{ id: "kept", status: "pending" }] });
    writeJsonAtomic(file, { revision: 2, queue: [{ id: "latest", status: "pending" }] });
    fs.writeFileSync(file, JSON.stringify({ revision: 3, queue: "not-an-array" }), "utf8");
    const result = readJsonWithBackup(file);
    assert.equal(result.source, "backup");
    assert.equal(result.recovered, true);
    assert.deepEqual(result.value, { revision: 1, queue: [{ id: "kept", status: "pending" }] });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects invalid prompt entries and invalid settings objects", () => {
  const directory = temporaryStateDir();
  const file = path.join(directory, "state.json");
  try {
    fs.writeFileSync(file, JSON.stringify({ queue: [null] }), "utf8");
    assert.throws(() => readJsonWithBackup(file), error => error.code === "STATE_RECOVERY_FAILED");
    fs.writeFileSync(file, JSON.stringify({ settings: [] }), "utf8");
    assert.throws(() => readJsonWithBackup(file), error => error.code === "STATE_RECOVERY_FAILED");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("opens backup copies read-write before flushing them (Windows fsync compatibility)", () => {
  const directory = temporaryStateDir();
  const file = path.join(directory, "state.json");
  const originalOpenSync = fs.openSync;
  const originalFsyncSync = fs.fsyncSync;
  const backupDescriptors = new Set();
  const backupModes = [];
  let backupFlushes = 0;

  fs.openSync = function (target, flags, ...args) {
    const descriptor = originalOpenSync.call(fs, target, flags, ...args);
    if (typeof target === "string" && path.basename(target).startsWith("state.json.bak.tmp-")) {
      backupDescriptors.add(descriptor);
      backupModes.push(flags);
    }
    return descriptor;
  };
  fs.fsyncSync = function (descriptor) {
    if (backupDescriptors.has(descriptor)) backupFlushes += 1;
    return originalFsyncSync.call(fs, descriptor);
  };

  try {
    writeJsonAtomic(file, { revision: 1 });
    writeJsonAtomic(file, { revision: 2 });
    assert.deepEqual(backupModes, ["r+"]);
    assert.equal(backupFlushes, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(file + ".bak", "utf8")), { revision: 1 });
  } finally {
    fs.openSync = originalOpenSync;
    fs.fsyncSync = originalFsyncSync;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
