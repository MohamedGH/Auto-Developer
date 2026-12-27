"use strict";

const crypto = require("crypto");
const { normalizeChatConversationUrl } = require("./chatgpt-url");
const MAX_PARALLEL_WORKERS = 8;
const ACTIVE_RUN_STATUSES = new Set(["starting", "running", "paused", "stopping"]);
const ACTIVE_WORKER_STATUSES = new Set(["starting", "running", "paused", "stopping"]);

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
  const seenNewConversationUrls = new Set();
  return tabs.map((tab, index) => {
    const rawContextIndex = tab && tab.contextIndex;
    const rawPageIndex = tab && tab.pageIndex;
    const validIndex = value => (typeof value === "number" ||
      (typeof value === "string" && /^\d+$/.test(value.trim()))) &&
      Number.isSafeInteger(Number(value)) && Number(value) >= 0;
    const contextIndex = Number(rawContextIndex);
    const pageIndex = Number(rawPageIndex);
    if (!tab || typeof tab !== "object" || !validIndex(rawContextIndex) || !validIndex(rawPageIndex)) {
      throw new Error("La conversation sélectionnée " + (index + 1) + " ne possède pas un identifiant d'onglet valide.");
    }
    const key = contextIndex + ":" + pageIndex;
    if (seenIndexes.has(key)) throw new Error("Une même conversation a été sélectionnée plusieurs fois.");
    seenIndexes.add(key);
    const normalizedUrl = normalizeChatConversationUrl(tab.url);
    if (!normalizedUrl) {
      throw new Error("L'onglet sélectionné n'est pas une conversation ChatGPT valide : utilisez une adresse HTTPS valide sur chatgpt.com ou chat.openai.com, sans identifiants ni port personnalisé.");
    }
    const isNewConversation = tab.isNewConversation === true;
    const isChatStartPage = new URL(normalizedUrl).pathname === "/";
    if (isNewConversation && !isChatStartPage) {
      throw new Error("Une nouvelle conversation gérée doit commencer sur la page d'accueil sécurisée de ChatGPT.");
    }
    if (seenUrls.has(normalizedUrl) && !(isNewConversation && seenNewConversationUrls.has(normalizedUrl))) {
      throw new Error("La même conversation ChatGPT est ouverte dans plusieurs onglets sélectionnés. Choisissez des conversations distinctes.");
    }
    seenUrls.add(normalizedUrl);
    if (isNewConversation) seenNewConversationUrls.add(normalizedUrl);
    return {
      contextIndex, pageIndex, title: String(tab.title || "ChatGPT").slice(0, 180),
      url: String(tab.url), normalizedUrl, isNewConversation
    };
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
  if (pending.length < tabs.length) throw new Error("Chaque conversation doit recevoir exactement un prompt. Chargez au moins " + tabs.length + " prompts en attente ou sélectionnez moins de conversations.");
  const now = input.now || new Date().toISOString();
  const workers = tabs.map((tab, workerIndex) => {
    const assigned = pending[workerIndex] ? [pending[workerIndex]] : [];
    return {
      id: "worker-" + (workerIndex + 1), tab, itemIds: assigned.map(entry => entry.id),
      status: "starting", currentIndex: 0, completed: 0, currentPrompt: null,
      lastError: null, startedAt: now, finishedAt: null
    };
  });
  return {
    id: String(input.runId || crypto.randomUUID()), status: "starting", concurrency: workers.length,
    promptCount: workers.length, completed: 0, failed: 0, startedAt: now, finishedAt: null, workers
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

function getParallelRunIntegrity(run, queue) {
  const workers = Array.isArray(run && run.workers) ? run.workers : [];
  const items = Array.isArray(queue) ? queue : [];
  const queueIds = new Set();
  const duplicateQueueIds = new Set();
  const invalidQueueEntries = [];
  for (const [index, item] of items.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      invalidQueueEntries.push(index);
      continue;
    }
    const id = item.id === undefined || item.id === null ? "" : String(item.id).trim();
    if (!id) { invalidQueueEntries.push(index); continue; }
    if (queueIds.has(id)) duplicateQueueIds.add(id);
    queueIds.add(id);
  }

  const workerIds = new Set();
  const duplicateWorkerIds = new Set();
  const assignedIds = new Set();
  const duplicateAssignedIds = new Set();
  const missingQueueIds = new Set();
  const invalidWorkers = [];
  for (const [index, worker] of workers.entries()) {
    if (!worker || typeof worker !== "object" || Array.isArray(worker)) {
      invalidWorkers.push(index);
      continue;
    }
    const workerId = worker.id === undefined || worker.id === null ? "" : String(worker.id).trim();
    if (!workerId) invalidWorkers.push(index);
    else if (workerIds.has(workerId)) duplicateWorkerIds.add(workerId);
    else workerIds.add(workerId);
    if (!Array.isArray(worker.itemIds)) { invalidWorkers.push(index); continue; }
    for (const rawId of worker.itemIds) {
      const id = rawId === undefined || rawId === null ? "" : String(rawId).trim();
      if (!id) { invalidWorkers.push(index); continue; }
      if (assignedIds.has(id)) duplicateAssignedIds.add(id);
      assignedIds.add(id);
      if (!queueIds.has(id)) missingQueueIds.add(id);
    }
  }
  return {
    valid: invalidQueueEntries.length === 0 && invalidWorkers.length === 0 &&
      duplicateQueueIds.size === 0 && duplicateWorkerIds.size === 0 &&
      duplicateAssignedIds.size === 0 && missingQueueIds.size === 0,
    assignedCount: assignedIds.size,
    invalidQueueEntries,
    invalidWorkers,
    duplicateQueueIds: Array.from(duplicateQueueIds),
    duplicateWorkerIds: Array.from(duplicateWorkerIds),
    duplicateAssignedIds: Array.from(duplicateAssignedIds),
    missingQueueIds: Array.from(missingQueueIds)
  };
}

const PARALLEL_RUN_TRANSITIONS = Object.freeze({
  starting: ["running", "error", "interrupted"],
  running: ["paused", "stopping", "completed", "error", "interrupted"],
  paused: ["running", "stopping", "completed", "error", "interrupted"],
  stopping: ["stopped", "completed", "error", "interrupted"],
  interrupted: ["running"],
  stopped: ["running"],
  error: ["running", "interrupted"],
  completed: []
});

function transitionParallelRun(run, nextStatus, now = new Date().toISOString()) {
  if (!run || typeof run !== "object") throw new Error("Exécution parallèle introuvable.");
  const currentStatus = String(run.status || "");
  if (currentStatus === nextStatus) return nextStatus;
  const allowed = PARALLEL_RUN_TRANSITIONS[currentStatus] || [];
  if (!allowed.includes(nextStatus)) {
    throw new Error("Transition parallèle interdite : " + (currentStatus || "inconnu") + " → " + nextStatus + ".");
  }
  run.status = nextStatus;
  if (["completed", "error", "interrupted", "stopped"].includes(nextStatus)) run.finishedAt = now;
  else if (nextStatus === "running") run.finishedAt = null;
  return nextStatus;
}

function markParallelRunForRetry(run, itemId, queue) {
  if (!run || !Array.isArray(run.workers)) return false;
  const normalizedId = itemId === undefined || itemId === null ? "" : String(itemId);
  const worker = run.workers.find(record =>
    Array.isArray(record && record.itemIds) && record.itemIds.some(id => String(id) === normalizedId)
  );
  if (!worker) return false;
  worker.status = "interrupted";
  worker.currentPrompt = null;
  worker.lastError = null;
  worker.finishedAt = null;
  if (run.status !== "interrupted") transitionParallelRun(run, "interrupted");
  const progress = getParallelRunProgress(run, queue);
  run.completed = progress.completed;
  run.failed = progress.failed;
  run.lastError = null;
  return true;
}

function refreshParallelWorkerConversationUrl(record, value) {
  if (!record || typeof record !== "object" || !record.tab || typeof record.tab !== "object") return false;
  const normalizedUrl = normalizeChatConversationUrl(value);
  if (!normalizedUrl) return false;
  record.tab.url = normalizedUrl;
  record.tab.normalizedUrl = normalizedUrl;
  return true;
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
  transitionParallelRun(run, "interrupted", now);
  run.recoveredAt = now;
  run.recoveryMessage = "Chaque conversation peut être reprise séparément après reconnexion au navigateur. Les prompts dont l'envoi est ambigu ne seront pas renvoyés automatiquement.";
  const progress = getParallelRunProgress(run, items);
  run.completed = progress.completed;
  run.failed = progress.failed;
  return { status: "interrupted", recoveredWorkers, message: run.recoveryMessage };
}

module.exports = {
  MAX_PARALLEL_WORKERS, normalizeChatConversationUrl, assertParallelTabUnchanged,
  normalizeParallelTabs, createParallelRun, getParallelRunItems, getParallelRunProgress,
  getParallelRunIntegrity, transitionParallelRun, markParallelRunForRetry,
  refreshParallelWorkerConversationUrl, recoverParallelRun
};
