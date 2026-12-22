"use strict";

const crypto = require("crypto");
const MAX_PARALLEL_WORKERS = 8;
const ACTIVE_RUN_STATUSES = new Set(["starting", "running", "paused", "stopping"]);
const ACTIVE_WORKER_STATUSES = new Set(["starting", "running", "paused", "stopping"]);

function normalizeChatConversationUrl(value) {
  try {
    const parsed = new URL(String(value || ""));
    if (!["chatgpt.com", "chat.openai.com"].includes(parsed.hostname.toLowerCase())) return "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.origin + (parsed.pathname.replace(/\/$/, "") || "/");
  } catch {
    return "";
  }
}

function assertParallelTabUnchanged(expectedUrl, actualUrl) {
  const expected = normalizeChatConversationUrl(expectedUrl);
  const actual = normalizeChatConversationUrl(actualUrl);
  if (!expected || !actual) {
    throw new Error("Un onglet sélectionné n'est plus une conversation ChatGPT valide. Recherchez à nouveau les onglets avant de démarrer.");
  }
  if (expected !== actual) {
    throw new Error("Les onglets du navigateur ont changé depuis leur détection. Recherchez à nouveau les conversations avant de démarrer pour éviter d'envoyer un prompt au mauvais onglet.");
  }
  return actual;
}

function normalizeParallelTabs(tabs) {
  if (!Array.isArray(tabs) || tabs.length < 2) throw new Error("Sélectionnez au moins deux conversations ChatGPT pour lancer une exécution parallèle.");
  if (tabs.length > MAX_PARALLEL_WORKERS) throw new Error("La limite est de " + MAX_PARALLEL_WORKERS + " conversations simultanées.");
  const seenIndexes = new Set();
  const seenUrls = new Set();
  return tabs.map((tab, index) => {
    const contextIndex = Number(tab && tab.contextIndex);
    const pageIndex = Number(tab && tab.pageIndex);
    if (!Number.isInteger(contextIndex) || contextIndex < 0 || !Number.isInteger(pageIndex) || pageIndex < 0) {
      throw new Error("La conversation sélectionnée " + (index + 1) + " ne possède pas un identifiant d'onglet valide.");
    }
    const key = contextIndex + ":" + pageIndex;
    if (seenIndexes.has(key)) throw new Error("Une même conversation a été sélectionnée plusieurs fois.");
    seenIndexes.add(key);
    let parsed;
    try { parsed = new URL(String(tab.url || "")); } catch { throw new Error("L'URL de la conversation " + (index + 1) + " est invalide."); }
    if (!["chatgpt.com", "chat.openai.com"].includes(parsed.hostname.toLowerCase())) {
      throw new Error("L'onglet sélectionné n'est pas une conversation ChatGPT : " + parsed.hostname + ".");
    }
    parsed.search = "";
    parsed.hash = "";
    const normalizedUrl = parsed.origin + (parsed.pathname.replace(/\/$/, "") || "/");
    if (seenUrls.has(normalizedUrl)) throw new Error("La même conversation ChatGPT est ouverte dans plusieurs onglets sélectionnés. Choisissez des conversations distinctes.");
    seenUrls.add(normalizedUrl);
    return { contextIndex, pageIndex, title: String(tab.title || "ChatGPT").slice(0, 180), url: String(tab.url), normalizedUrl };
  });
}

function createParallelRun(input) {
  const tabs = normalizeParallelTabs(input.tabs);
  const queue = Array.isArray(input.queue) ? input.queue : [];
  const pending = [];
  const seenPromptIds = new Set();
  for (const [index, item] of queue.entries()) {
    if (!item || typeof item !== "object") continue;
    const promptId = item.id === undefined || item.id === null ? "" : String(item.id).trim();
    if (!promptId) throw new Error("La commande " + (index + 1) + " ne possède pas d'identifiant unique. Rechargez la file avant de lancer le mode parallèle.");
    if (seenPromptIds.has(promptId)) throw new Error("La file contient des identifiants de commande dupliqués (" + promptId + "). Rechargez la file avant de lancer le mode parallèle.");
    seenPromptIds.add(promptId);
    if (item.status === "completed") continue;
    if (item.status !== "pending") throw new Error("La commande " + (index + 1) + " n'est pas en attente (" + String(item.status || "statut inconnu") + "). Terminez ou réinitialisez les tâches déjà commencées avant de lancer une file parallèle.");
    if (item.kind && item.kind !== "parallel") throw new Error("Le mode parallèle accepte uniquement la file générale de prompts. Les tâches spécialisées (" + item.kind + ") doivent rester dans leur pipeline dédié.");
    const text = String(item.text || "").trim();
    if (!text) continue;
    if (text.length > 30000) throw new Error("Chaque commande doit contenir au maximum 30 000 caractères.");
    pending.push({ item, index, text, id: promptId });
  }
  if (pending.length < 2) throw new Error("Chargez au moins deux commandes en attente pour les répartir entre plusieurs conversations.");
  if (tabs.length > pending.length) throw new Error("Sélectionnez au maximum " + pending.length + " conversations : chaque conversation doit recevoir au moins une commande.");
  const now = input.now || new Date().toISOString();
  const workers = tabs.map((tab, workerIndex) => {
    const assigned = pending.filter((_entry, promptIndex) => promptIndex % tabs.length === workerIndex);
    return {
      id: "worker-" + (workerIndex + 1), tab, itemIds: assigned.map(entry => entry.id),
      status: "starting", currentIndex: 0, completed: 0, currentPrompt: null,
      lastError: null, startedAt: now, finishedAt: null
    };
  });
  return {
    id: String(input.runId || crypto.randomUUID()), status: "starting", concurrency: workers.length,
    promptCount: pending.length, completed: 0, failed: 0, startedAt: now, finishedAt: null, workers
  };
}

function getParallelRunItems(run, queue) {
  const workerIds = [...new Set(
    (Array.isArray(run && run.workers) ? run.workers : [])
      .flatMap(worker => Array.isArray(worker && worker.itemIds) ? worker.itemIds : [])
      .map(id => String(id))
  )];
  const byId = new Map(
    (Array.isArray(queue) ? queue : [])
      .filter(item => item && item.id !== undefined && item.id !== null)
      .map(item => [String(item.id), item])
  );
  return workerIds.map(id => byId.get(id)).filter(Boolean);
}

function refreshParallelWorkerConversationUrl(record, value) {
  if (!record || typeof record !== "object" || !record.tab || typeof record.tab !== "object") return false;
  try {
    const parsed = new URL(String(value || ""));
    if (!["chatgpt.com", "chat.openai.com"].includes(parsed.hostname.toLowerCase())) return false;
    parsed.search = "";
    parsed.hash = "";
    const normalizedUrl = parsed.origin + (parsed.pathname.replace(/\/$/, "") || "/");
    record.tab.url = normalizedUrl;
    record.tab.normalizedUrl = normalizedUrl;
    return true;
  } catch {
    return false;
  }
}

function getParallelRunProgress(run, queue) {
  const items = getParallelRunItems(run, queue);
  return {
    total: items.length,
    completed: items.filter(item => item.status === "completed").length,
    failed: items.filter(item => ["error", "needs_review"].includes(item.status)).length
  };
}

function recoverParallelRun(run, queue, now = new Date().toISOString()) {
  if (!run || typeof run !== "object" || !ACTIVE_RUN_STATUSES.has(run.status)) return null;
  const items = Array.isArray(queue) ? queue : [];
  const byId = new Map(items.map(item => [String(item.id), item]));
  const recoveredWorkers = [];
  for (const worker of Array.isArray(run.workers) ? run.workers : []) {
    if (!ACTIVE_WORKER_STATUSES.has(worker.status)) continue;
    const workerItems = (worker.itemIds || []).map(id => byId.get(String(id))).filter(Boolean);
    for (const item of workerItems) {
      if (item.status !== "running") continue;
      if (!item.execution) item.execution = { phase: "prepared", preparedAt: now };
      item.status = "interrupted";
      item.error = "Conversation interrompue par le redémarrage. La reprise réconciliera le checkpoint avant tout nouvel envoi.";
    }
    worker.status = "interrupted";
    const nextIndex = workerItems.findIndex(item => item.status !== "completed");
    worker.currentIndex = nextIndex < 0 ? workerItems.length : nextIndex;
    worker.completed = workerItems.filter(item => item.status === "completed").length;
    worker.currentPrompt = null;
    worker.finishedAt = now;
    worker.lastError = "Le serveur a redémarré pendant l'exécution de cette conversation.";
    recoveredWorkers.push(worker.id);
  }
  if (!recoveredWorkers.length) return null;
  run.status = "interrupted";
  run.finishedAt = now;
  run.recoveredAt = now;
  run.recoveryMessage = "Chaque conversation peut être reprise séparément après reconnexion au navigateur. Les prompts dont l'envoi est ambigu ne seront pas renvoyés automatiquement.";
  const progress = getParallelRunProgress(run, items);
  run.completed = progress.completed;
  run.failed = progress.failed;
  return { status: "interrupted", recoveredWorkers, message: run.recoveryMessage };
}

module.exports = { MAX_PARALLEL_WORKERS, normalizeChatConversationUrl, assertParallelTabUnchanged, normalizeParallelTabs, createParallelRun, getParallelRunItems, getParallelRunProgress, refreshParallelWorkerConversationUrl, recoverParallelRun };
