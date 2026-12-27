"use strict";

(function attachParallelUi(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.AutoDeveloperParallelUI = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createParallelUi() {
  const MAX_PARALLEL_WORKERS = 8;
  const MAX_PROMPT_LENGTH = 30000;

  function normalizeChatTabUrl(value) {
    try {
      const url = new URL(String(value || ""));
      if (url.protocol !== "https:" ||
          !["chatgpt.com", "chat.openai.com"].includes(url.hostname.toLowerCase()) ||
          url.username || url.password || (url.port && url.port !== "443")) return "";
      url.search = "";
      url.hash = "";
      return url.origin + (url.pathname.replace(/\/$/, "") || "/");
    } catch {
      return "";
    }
  }

  function summarizeParallelQueue(queue) {
    const source = Array.isArray(queue) ? queue : [];
    const items = source.filter(item => item && typeof item === "object" && !Array.isArray(item));
    const invalidItems = source.length - items.length;
    const seenIds = new Set();
    let missingIds = 0;
    let duplicateIds = 0;
    let specializedPending = 0;
    let blockedStatuses = 0;
    let failedItems = 0;
    let oversizedPending = 0;
    let emptyPending = 0;
    let eligiblePending = 0;

    for (const item of items) {
      const id = item.id === undefined || item.id === null ? "" : String(item.id).trim();
      if (!id) missingIds++;
      else if (seenIds.has(id)) duplicateIds++;
      else seenIds.add(id);

      if (item.status === "completed") continue;
      if (item.status !== "pending") {
        blockedStatuses++;
        if (["error", "needs_review"].includes(item.status)) failedItems++;
        continue;
      }
      if (item.kind && item.kind !== "parallel") {
        specializedPending++;
        continue;
      }
      const prompt = String(item.text || "").trim();
      if (!prompt) {
        emptyPending++;
        continue;
      }
      if (prompt.length > MAX_PROMPT_LENGTH) {
        oversizedPending++;
        continue;
      }
      eligiblePending++;
    }

    return {
      eligiblePending,
      invalidItems,
      specializedPending,
      blockedStatuses,
      failedItems,
      oversizedPending,
      emptyPending,
      missingIds,
      duplicateIds,
      maxPromptLength: MAX_PROMPT_LENGTH,
      maxWorkers: MAX_PARALLEL_WORKERS
    };
  }

  function getParallelRunIntegrity(run, queue) {
    const workers = Array.isArray(run && run.workers) ? run.workers : [];
    const items = Array.isArray(queue) ? queue : [];
    const queueIds = new Set();
    const duplicateQueueIds = new Set();
    let invalidQueueEntries = 0;
    for (const item of items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) { invalidQueueEntries++; continue; }
      const id = item.id === undefined || item.id === null ? "" : String(item.id).trim();
      if (!id) { invalidQueueEntries++; continue; }
      if (queueIds.has(id)) duplicateQueueIds.add(id);
      queueIds.add(id);
    }
    const workerIds = new Set();
    const duplicateWorkerIds = new Set();
    const assignedIds = new Set();
    const duplicateAssignedIds = new Set();
    const missingQueueIds = new Set();
    let invalidWorkers = 0;
    for (const worker of workers) {
      if (!worker || typeof worker !== "object" || Array.isArray(worker)) { invalidWorkers++; continue; }
      const workerId = worker.id === undefined || worker.id === null ? "" : String(worker.id).trim();
      if (!workerId) invalidWorkers++;
      else if (workerIds.has(workerId)) duplicateWorkerIds.add(workerId);
      else workerIds.add(workerId);
      if (!Array.isArray(worker.itemIds)) { invalidWorkers++; continue; }
      for (const rawId of worker.itemIds) {
        const id = rawId === undefined || rawId === null ? "" : String(rawId).trim();
        if (!id) { invalidWorkers++; continue; }
        if (assignedIds.has(id)) duplicateAssignedIds.add(id);
        assignedIds.add(id);
        if (!queueIds.has(id)) missingQueueIds.add(id);
      }
    }
    return {
      valid: invalidQueueEntries === 0 && invalidWorkers === 0 && duplicateQueueIds.size === 0 &&
        duplicateWorkerIds.size === 0 && duplicateAssignedIds.size === 0 && missingQueueIds.size === 0,
      assignedCount: assignedIds.size, invalidQueueEntries, invalidWorkers,
      duplicateQueueIds: Array.from(duplicateQueueIds), duplicateWorkerIds: Array.from(duplicateWorkerIds),
      duplicateAssignedIds: Array.from(duplicateAssignedIds), missingQueueIds: Array.from(missingQueueIds)
    };
  }

  function isManagedNewChat(tab, url) {
    if (!tab || tab.isNewConversation !== true) return false;
    try {
      return new URL(url).pathname === "/";
    } catch {
      return false;
    }
  }

  function hasUniqueParallelTabs(tabs) {
    const seenUrls = new Map();
    const seenKeys = new Set();
    for (const tab of Array.isArray(tabs) ? tabs : []) {
      if (!tab || typeof tab !== "object") return false;
      const key = String(tab.contextIndex) + ":" + String(tab.pageIndex);
      const url = normalizeChatTabUrl(tab.url);
      if (!url || seenKeys.has(key) || (tab.isNewConversation === true && !isManagedNewChat(tab, url))) return false;
      seenKeys.add(key);
      const previous = seenUrls.get(url) || [];
      if (previous.length && !(isManagedNewChat(tab, url) && previous.every(item => isManagedNewChat(item, url)))) {
        return false;
      }
      previous.push(tab);
      seenUrls.set(url, previous);
    }
    return true;
  }

  function selectParallelTabKeys(tabs, preferredUrls, preserveSelection, preferredKeys) {
    const preferred = new Set((Array.isArray(preferredUrls) ? preferredUrls : [])
      .map(value => String(value || "").trim()).filter(Boolean));
    const preferredPageKeys = new Set((Array.isArray(preferredKeys) ? preferredKeys : [])
      .map(value => String(value || "").trim()).filter(Boolean));
    const selectedKeys = new Set();
    const selectedUrls = new Set();
    for (const tab of Array.isArray(tabs) ? tabs : []) {
      if (!tab || typeof tab !== "object") continue;
      const key = String(tab.contextIndex) + ":" + String(tab.pageIndex);
      const url = normalizeChatTabUrl(tab.url);
      if (!url || selectedKeys.has(key)) continue;
      if (selectedUrls.has(url) && !isManagedNewChat(tab, url)) continue;
      const isPreferred = isManagedNewChat(tab, url)
        ? preferredPageKeys.has(key)
        : preferred.has(url);
      if (preserveSelection ? isPreferred : selectedKeys.size < 2) {
        selectedKeys.add(key);
        selectedUrls.add(url);
      }
    }
    return selectedKeys;
  }

  function getAssignmentCounts(promptCount, workerCount) {
    const prompts = Math.max(0, Math.floor(Number(promptCount) || 0));
    const workers = Math.max(0, Math.min(MAX_PARALLEL_WORKERS, Math.floor(Number(workerCount) || 0)));
    return Array.from({ length: workers }, (_value, index) => index < prompts ? 1 : 0);
  }

  function hasIncompleteParallelRun(run, queue) {
    if (!run || typeof run !== "object" || !Array.isArray(run.workers)) return false;
    if (!getParallelRunIntegrity(run, queue).valid) return true;
    const ids = new Set(run.workers.flatMap(worker =>
      Array.isArray(worker && worker.itemIds) ? worker.itemIds.map(String) : []
    ));
    if (!ids.size) return false;
    const byId = new Map((Array.isArray(queue) ? queue : [])
      .filter(item => item && item.id !== undefined && item.id !== null)
      .map(item => [String(item.id), item]));
    return Array.from(ids).some(id => {
      const item = byId.get(id);
      return Boolean(item && item.status !== "completed");
    });
  }

  return {
    MAX_PARALLEL_WORKERS, MAX_PROMPT_LENGTH, summarizeParallelQueue,
    getParallelRunIntegrity, selectParallelTabKeys, getAssignmentCounts, hasIncompleteParallelRun,
    hasUniqueParallelTabs
  };
});
