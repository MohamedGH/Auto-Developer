"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { acquireProcessLock, processIsAlive } = require("./process-lock");

function temporaryLockPath() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "auto-developer-lock-"));
  return { directory, file: path.join(directory, "instance.lock") };
}

test("acquires an exclusive lock and releases only its own lock", () => {
  const { directory, file } = temporaryLockPath();
  try {
    const lock = acquireProcessLock(file, { pid: 41001, hostname: "test-machine" });
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pid, 41001);
    assert.equal(lock.release(), true);
    assert.equal(fs.existsSync(file), false);
    assert.equal(lock.release(), false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("rejects a second live instance without changing the existing lock", () => {
  const { directory, file } = temporaryLockPath();
  try {
    const first = acquireProcessLock(file, { pid: 41001 });
    const before = fs.readFileSync(file, "utf8");
    assert.throws(
      () => acquireProcessLock(file, { pid: 41002, isProcessAlive: () => true }),
      error => error.code === "APP_ALREADY_RUNNING" && error.owner.pid === 41001
    );
    assert.equal(fs.readFileSync(file, "utf8"), before);
    first.release();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("recovers a stale lock when its recorded process no longer exists", () => {
  const { directory, file } = temporaryLockPath();
  try {
    fs.writeFileSync(file, JSON.stringify({ version: 1, pid: 41001, token: "stale-token" }), "utf8");
    const lock = acquireProcessLock(file, { pid: 41002, isProcessAlive: () => false });
    const current = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(current.pid, 41002);
    assert.notEqual(current.token, "stale-token");
    lock.release();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("fails closed when the lock file is corrupt instead of deleting it", () => {
  const { directory, file } = temporaryLockPath();
  try {
    fs.writeFileSync(file, "{broken", "utf8");
    assert.throws(() => acquireProcessLock(file), error => error.code === "APP_LOCK_INVALID");
    assert.equal(fs.readFileSync(file, "utf8"), "{broken");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("does not delete a replacement lock when releasing an old owner", () => {
  const { directory, file } = temporaryLockPath();
  try {
    const first = acquireProcessLock(file, { pid: 41001 });
    fs.writeFileSync(file, JSON.stringify({ version: 1, pid: 41002, token: "new-owner" }), "utf8");
    assert.equal(first.release(), false);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).token, "new-owner");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("checks live process IDs without treating permission errors as stale", () => {
  assert.equal(processIsAlive(0), false);
  assert.equal(processIsAlive(-1), false);
  assert.equal(processIsAlive(41001, { kill() { return true; } }), true);
  assert.equal(processIsAlive(41001, { kill() { const error = new Error("gone"); error.code = "ESRCH"; throw error; } }), false);
  assert.equal(processIsAlive(41001, { kill() { const error = new Error("denied"); error.code = "EPERM"; throw error; } }), true);
});


test("does not mistake a lock owned by another hostname for a stale local process", () => {
  const { directory, file } = temporaryLockPath();
  const remoteOwner = { version: 1, pid: 41001, hostname: "remote-machine", token: "remote-token" };
  try {
    fs.writeFileSync(file, JSON.stringify(remoteOwner), "utf8");
    let livenessChecked = false;
    assert.throws(
      () => acquireProcessLock(file, {
        pid: 41002,
        hostname: "local-machine",
        isProcessAlive() { livenessChecked = true; return false; }
      }),
      error => error.code === "APP_LOCK_REMOTE_OWNER" && error.owner.hostname === "remote-machine"
    );
    assert.equal(livenessChecked, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), remoteOwner);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
