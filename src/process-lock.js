"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

function processIsAlive(pid, processRef = process) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    processRef.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === "ESRCH") return false;
    if (error && error.code === "EPERM") return true;
    throw error;
  }
}

function lockError(code, message, owner = null) {
  const error = new Error(message);
  error.code = code;
  if (owner) error.owner = owner;
  return error;
}

function readLock(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    throw lockError(
      "APP_LOCK_INVALID",
      "Le verrou d'instance est illisible. Ne le supprimez qu'après avoir vérifié qu'aucune instance Auto Developer ne tourne : " + filePath
    );
  }
  if (!record || record.version !== 1 || !Number.isSafeInteger(record.pid) || record.pid <= 0 ||
      typeof record.token !== "string" || !record.token) {
    throw lockError(
      "APP_LOCK_INVALID",
      "Le verrou d'instance ne contient pas un propriétaire valide. Vérifiez manuellement le fichier : " + filePath
    );
  }
  return record;
}

function acquireProcessLock(filePath, options = {}) {
  const absolutePath = path.resolve(filePath);
  const pid = options.pid === undefined ? process.pid : options.pid;
  const isAlive = options.isProcessAlive || processIsAlive;
  const hostname = options.hostname || require("os").hostname();
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError("A valid process ID is required.");
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });

  for (let attempt = 0; attempt < 4; attempt++) {
    const record = {
      version: 1,
      pid,
      hostname,
      token: crypto.randomBytes(24).toString("hex"),
      startedAt: new Date().toISOString()
    };
    let descriptor = null;
    let created = false;
    try {
      descriptor = fs.openSync(absolutePath, "wx", 0o600);
      created = true;
      fs.writeFileSync(descriptor, JSON.stringify(record, null, 2), "utf8");
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
      descriptor = null;
      let released = false;
      return {
        ...record,
        filePath: absolutePath,
        release() {
          if (released) return false;
          const current = readLock(absolutePath);
          if (!current || current.token !== record.token || current.pid !== record.pid) {
            released = true;
            return false;
          }
          fs.unlinkSync(absolutePath);
          released = true;
          return true;
        }
      };
    } catch (error) {
      if (descriptor !== null) {
        try { fs.closeSync(descriptor); } catch {}
      }
      if (created) {
        try {
          const current = readLock(absolutePath);
          if (current && current.token === record.token) fs.unlinkSync(absolutePath);
        } catch {}
        throw error;
      }
      if (error.code !== "EEXIST") throw error;
    }

    const existing = readLock(absolutePath);
    if (!existing) continue;
    if (existing.hostname && String(existing.hostname).toLowerCase() !== String(hostname).toLowerCase()) {
      throw lockError(
        "APP_LOCK_REMOTE_OWNER",
        "Le verrou Auto Developer appartient à une autre machine (" + existing.hostname + "). Ne le supprimez pas automatiquement : vérifiez cette instance sur la machine propriétaire.",
        existing
      );
    }
    if (isAlive(existing.pid)) {
      throw lockError(
        "APP_ALREADY_RUNNING",
        "Une autre instance d'Auto Developer utilise déjà les mêmes données (PID " + existing.pid + "). Fermez-la avant de démarrer une seconde instance.",
        existing
      );
    }
    const latest = readLock(absolutePath);
    if (!latest || latest.token !== existing.token) continue;
    try {
      fs.unlinkSync(absolutePath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  throw lockError(
    "APP_LOCK_CONTENTION",
    "Impossible d'obtenir le verrou exclusif d'Auto Developer après plusieurs tentatives. Vérifiez les autres processus et réessayez."
  );
}

module.exports = { acquireProcessLock, processIsAlive };
