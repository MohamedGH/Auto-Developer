"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

function parseStateFile(filePath) {
  const value = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("State file must contain a JSON object.");
  }
  if (value.queue !== undefined && (!Array.isArray(value.queue) || value.queue.some(item => !item || typeof item !== "object" || Array.isArray(item)))) {
    throw new Error("State queue must be an array of prompt objects.");
  }
  if (value.settings !== undefined && (!value.settings || typeof value.settings !== "object" || Array.isArray(value.settings))) {
    throw new Error("State settings must be a JSON object.");
  }
  if (value.currentIndex !== undefined && (!Number.isInteger(value.currentIndex) || value.currentIndex < 0)) {
    throw new Error("State currentIndex must be a non-negative integer.");
  }
  if (value.activeOperation !== undefined && value.activeOperation !== null && (typeof value.activeOperation !== "object" || Array.isArray(value.activeOperation))) {
    throw new Error("State activeOperation must be an object or null.");
  }
  return value;
}

function readJsonWithBackup(filePath, fallbackFactory = () => ({})) {
  const backupPath = filePath + ".bak";
  const primaryExists = fs.existsSync(filePath);
  const backupExists = fs.existsSync(backupPath);

  if (primaryExists) {
    try {
      return { value: parseStateFile(filePath), source: "primary", recovered: false };
    } catch (primaryError) {
      if (!backupExists) {
        const error = new Error("The saved state is corrupted and no backup is available. The application stopped to protect queued work. Preserve state.json before attempting manual recovery. Details: " + primaryError.message);
        error.code = "STATE_RECOVERY_FAILED";
        throw error;
      }
      try {
        const value = parseStateFile(backupPath);
        const quarantine = filePath + ".corrupt-" + new Date().toISOString().replace(/[:.]/g, "-");
        fs.renameSync(filePath, quarantine);
        return { value, source: "backup", recovered: true, quarantinedPath: quarantine };
      } catch (backupError) {
        const error = new Error("Both the saved state and its backup are unreadable. The application stopped to prevent data loss. Preserve both files for recovery. Primary: " + primaryError.message + " Backup: " + backupError.message);
        error.code = "STATE_RECOVERY_FAILED";
        throw error;
      }
    }
  }

  if (backupExists) {
    try {
      return { value: parseStateFile(backupPath), source: "backup", recovered: true };
    } catch (backupError) {
      const error = new Error("state.json is missing and its backup is unreadable. The application stopped to protect queued work. Details: " + backupError.message);
      error.code = "STATE_RECOVERY_FAILED";
      throw error;
    }
  }

  return { value: fallbackFactory(), source: "default", recovered: false };
}

function replaceFile(source, destination) {
  try {
    fs.renameSync(source, destination);
  } catch (error) {
    if (!["EPERM", "EEXIST", "ENOTEMPTY"].includes(error.code) || !fs.existsSync(destination)) throw error;
    const displaced = destination + ".old-" + process.pid;
    fs.renameSync(destination, displaced);
    try {
      fs.renameSync(source, destination);
      fs.rmSync(displaced, { force: true });
    } catch (replaceError) {
      if (!fs.existsSync(destination) && fs.existsSync(displaced)) fs.renameSync(displaced, destination);
      throw replaceError;
    }
  }
}

function writeJsonAtomic(filePath, value) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const suffix = process.pid + "-" + crypto.randomBytes(6).toString("hex");
  const temporary = filePath + ".tmp-" + suffix;
  const backupPath = filePath + ".bak";
  const backupTemporary = backupPath + ".tmp-" + suffix;
  let descriptor;

  try {
    const serialized = JSON.stringify(value, null, 2);
    descriptor = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(descriptor, serialized, "utf8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;

    if (fs.existsSync(filePath)) {
      try {
        parseStateFile(filePath);
        fs.copyFileSync(filePath, backupTemporary);
        // Windows requires write access on the handle passed to FlushFileBuffers/fsync.
        const backupDescriptor = fs.openSync(backupTemporary, "r+");
        try { fs.fsyncSync(backupDescriptor); } finally { fs.closeSync(backupDescriptor); }
        replaceFile(backupTemporary, backupPath);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }

    replaceFile(temporary, filePath);
    return { filePath, backupPath };
  } finally {
    if (descriptor !== null && descriptor !== undefined) fs.closeSync(descriptor);
    fs.rmSync(temporary, { force: true });
    fs.rmSync(backupTemporary, { force: true });
  }
}

module.exports = { readJsonWithBackup, writeJsonAtomic };
