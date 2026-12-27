const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { AutomationRunner, selectBrowserPage } = require("./automation");
const { isRunnerConnected, selectRunnerPage, findRunnerPage } = require("./browser-session");
const { CATEGORIES, prepareRepositoryAnalysis, readFileExcerpt, buildFixPrompt } = require("./analysis");
const { applyUnifiedPatches, detectValidationCommands, runValidationCommands, verifyValidationWorkspaceIntegrity, buildRepairPrompt, applyRepairPatch, commitAndPush } = require("./fix-pipeline");
const { normalizeFeatureRequests, createLocalFeatureProject, collectFeatureContext, buildFeaturePlanPrompt, buildFeatureImplementationPrompt, extractGithubPushReceipt, attachGithubRemote } = require("./features");
const { collectFeatureRepairBlockers, explainFeatureRepairFailure, summarizeFeatureValidation } = require("./feature-repair-diagnostics");
const { fetchGithubWorkflowStatus, verifyGithubCommitOnBranch, parseGithubRepository } = require("./github-actions");
const { recoverFeatureQueue, getFeatureRepairResumeAction } = require("./feature-resume");
const { readJsonWithBackup, writeJsonAtomic } = require("./state-store");
const { acquireProcessLock } = require("./process-lock");
const { isOperationBusy } = require("./operation-guard");
const { recoverInterruptedOperationState } = require("./operation-recovery");
const { diagnoseStalledOperation, getRecoveryBackoff } = require("./operation-watchdog");
const { createValidationRecoveryState, getValidationRecoveryDelay, canRetryValidationRecovery, isSafelyResumableValidation } = require("./validation-recovery");
const {
  assertParallelTabUnchanged, normalizeParallelTabs, createParallelRun, getParallelRunItems,
  getParallelRunProgress, getParallelRunIntegrity, transitionParallelRun, markParallelRunForRetry,
  refreshParallelWorkerConversationUrl, recoverParallelRun
} = require("./parallel-execution");
const { isTrustedLocalRequest } = require("./local-request");
const { normalizeChatConversationUrl } = require("./chatgpt-url");

const app = express();
const PORT = Number(process.env.PORT || 3210);
const HOST = "127.0.0.1";
const DATA_DIR = path.resolve(process.env.AUTO_DEVELOPER_DATA_DIR || path.join(__dirname, "..", "data"));
const STATE_FILE = path.join(DATA_DIR, "state.json");
const HISTORY_FILE = path.join(DATA_DIR, "history.jsonl");
const CHATGPT_DEBUG_CLEAR_FILE = path.join(DATA_DIR, "chatgpt-debug-clear.json");
const DEFAULT_SETTINGS = {
  responseTimeoutMs: 300000,
  stableChecks: 4,
  stableIntervalMs: 1500,
  betweenPromptsMs: 2500
};

fs.mkdirSync(DATA_DIR, { recursive: true });
const instanceLock = acquireProcessLock(path.join(DATA_DIR, "autodeveloper.lock"));
process.once("exit", () => {
  try { instanceLock.release(); } catch {}
});

function defaultState() {
  return {
    status: "idle",
    browserStatus: "closed",
    browserMode: null,
    browserHeadless: false,
    lastBrowserTab: null,
    queue: [],
    currentIndex: 0,
    currentPrompt: null,
    completed: 0,
    lastError: null,
    startedAt: null,
    finishedAt: null,
    analysis: null,
    featureProject: null,
    featureRecovery: null,
    parallelRun: null,
    activeOperation: null,
    settings: { ...DEFAULT_SETTINGS }
  };
}

function loadState() {
  try {
    const saved = readJsonWithBackup(STATE_FILE, defaultState).value;
    const loaded = {
      ...defaultState(),
      ...saved,
      settings: { ...DEFAULT_SETTINGS, ...(saved.settings || {}) },
      queue: Array.isArray(saved.queue) ? saved.queue : [],
      lastBrowserTab: saved.lastBrowserTab && typeof saved.lastBrowserTab === "object"
        ? saved.lastBrowserTab
        : null
    };

    loaded.browserStatus = "closed";
    loaded.browserMode = null;
    loaded.browserHeadless = false;
    const operationInterrupted = Boolean(loaded.activeOperation && loaded.activeOperation.status === "running");
    if (operationInterrupted) {
      loaded.activeOperation = {
        ...loaded.activeOperation,
        status: "interrupted",
        message: "Auto Developer a redémarré pendant cette opération. Vérifiez le résultat avant toute reprise.",
        finishedAt: new Date().toISOString()
      };
    }
    const operationRecovery = recoverInterruptedOperationState(loaded);
    if (operationRecovery.length) {
      loaded.recoveryNotices = [...(loaded.recoveryNotices || []), ...operationRecovery].slice(-20);
    }
    const repairLoop = loaded.analysis && loaded.analysis.patchPipeline && loaded.analysis.patchPipeline.repairLoop;
    if (repairLoop && repairLoop.status === "running") {
      repairLoop.status = "interrupted";
      repairLoop.error = "Auto Developer restarted during automatic repair. Inspect the workspace and ChatGPT conversation before continuing.";
      repairLoop.finishedAt = new Date().toISOString();
      if (loaded.analysis.patchPipeline) {
        loaded.analysis.patchPipeline.status = "checks_failed";
        loaded.analysis.patchPipeline.testsPassed = false;
      }
    }
    const featureRepairLoop = loaded.featureProject && loaded.featureProject.pipeline && loaded.featureProject.pipeline.repairLoop;
    const lastFeatureRepairAttempt = featureRepairLoop && Array.isArray(featureRepairLoop.iterations)
      ? featureRepairLoop.iterations[featureRepairLoop.iterations.length - 1] : null;
    const featureRepairResumeAction = featureRepairLoop && featureRepairLoop.status === "running"
      ? getFeatureRepairResumeAction(lastFeatureRepairAttempt) : null;
    if (featureRepairLoop && featureRepairLoop.status === "running" && featureRepairResumeAction === "complete") {
      featureRepairLoop.status = "completed";
      featureRepairLoop.finishedAt = featureRepairLoop.finishedAt || new Date().toISOString();
      loaded.featureProject.pipeline.status = "checks_passed";
      loaded.featureProject.pipeline.testsPassed = true;
      loaded.featureProject.status = "checks_passed";
      if (lastFeatureRepairAttempt) lastFeatureRepairAttempt.status = "tests_passed";
    }
    const featureRepairInterrupted = Boolean(featureRepairLoop && featureRepairLoop.status === "running");
    if (featureRepairInterrupted) {
      const interruptedAt = new Date().toISOString();
      const interruption = {
        at: interruptedAt,
        stage: "restart_recovery",
        status: "interrupted",
        severity: "error",
        code: "REPAIR_INTERRUPTED_BY_RESTART",
        message: "Auto Developer a redémarré pendant la réparation Feature Development. L'état du patch et de la conversation ChatGPT doit être contrôlé avant toute reprise.",
        action: "Vérifiez les fichiers locaux, la dernière réponse dans ChatGPT et les résultats de validation. Ne relancez pas avant d'avoir confirmé si un patch a déjà été appliqué."
      };
      featureRepairLoop.status = "interrupted";
      featureRepairLoop.failureCode = interruption.code;
      featureRepairLoop.error = interruption.message;
      featureRepairLoop.summary = interruption.message;
      featureRepairLoop.nextAction = interruption.action;
      featureRepairLoop.finishedAt = interruptedAt;
      featureRepairLoop.diagnostics = Array.isArray(featureRepairLoop.diagnostics) ? featureRepairLoop.diagnostics : [];
      featureRepairLoop.diagnostics.push(interruption);
      const interruptedAttempt = Array.isArray(featureRepairLoop.iterations)
        ? featureRepairLoop.iterations[featureRepairLoop.iterations.length - 1]
        : null;
      if (interruptedAttempt) {
        interruptedAttempt.status = "interrupted";
        interruptedAttempt.finishedAt = interruptedAt;
        interruptedAttempt.events = Array.isArray(interruptedAttempt.events) ? interruptedAttempt.events : [];
        interruptedAttempt.events.push(interruption);
      }
      const resumeAction = getFeatureRepairResumeAction(interruptedAttempt);
      if (resumeAction === "validate" && isSafelyResumableValidation(interruptedAttempt)) {
        featureRepairLoop.validationRecovery = createValidationRecoveryState(featureRepairLoop.validationRecovery);
        if (featureRepairLoop.validationRecovery.status === "exhausted") {
          featureRepairLoop.validationRecovery.diagnostics.push({
            at: interruptedAt,
            code: "VALIDATION_RECOVERY_LIMIT_REACHED",
            severity: "error",
            message: "La limite de trois reprises automatiques de validation est déjà atteinte.",
            action: "Vérifiez manuellement l'espace de travail et relancez les validations depuis le tableau de bord."
          });
        } else {
          featureRepairLoop.validationRecovery.diagnostics.push({
            at: interruptedAt,
            code: "VALIDATION_INTERRUPTED_RECOVERABLE",
            severity: "warning",
            message: "La validation a été interrompue après application confirmée du patch. Une reprise automatique sera tentée après vérification d'intégrité.",
            action: "Aucun prompt ChatGPT ni patch ne sera rejoué."
          });
        }
      }
      if (resumeAction !== "complete") {
        loaded.featureProject.pipeline.status = "checks_failed";
        loaded.featureProject.pipeline.testsPassed = false;
        loaded.featureProject.status = "checks_failed";
      }
    }
    const parallelRecovery = recoverParallelRun(loaded.parallelRun, loaded.queue);
    loaded.completed = parallelRecovery
      ? getParallelRunProgress(loaded.parallelRun, loaded.queue).completed
      : loaded.queue.filter(item => item.status === "completed").length;
    loaded.currentIndex = Math.max(0, Math.min(Number(loaded.currentIndex) || 0, loaded.queue.length));
    const featureRecovery = !featureRepairInterrupted && !parallelRecovery ? recoverFeatureQueue(loaded) : null;

    if (featureRepairInterrupted) {
      loaded.status = "error";
      loaded.currentPrompt = null;
      loaded.lastError = "Feature Development repair was interrupted by a restart. Review the repair history before retrying.";
      loaded.finishedAt = new Date().toISOString();
    } else if (parallelRecovery) {
      loaded.status = "interrupted";
      loaded.currentPrompt = null;
      loaded.lastError = parallelRecovery.message;
      loaded.finishedAt = new Date().toISOString();
      loaded.recoveryNotices = [...(loaded.recoveryNotices || []), "Exécution multi-conversations interrompue : reconnectez le navigateur puis reprenez les conversations."].slice(-20);
    } else if (["running", "paused", "stopping"].includes(loaded.status)) {
      if (loaded.completed === loaded.queue.length && loaded.queue.length > 0) {
        loaded.status = "completed";
        loaded.currentPrompt = null;
      } else {
        const interrupted = loaded.queue.find(item => item.status === "running") || loaded.queue[loaded.currentIndex];
        if (interrupted && interrupted.status !== "completed") {
          interrupted.status = "error";
          interrupted.error = "Auto Developer restarted while this prompt was in progress. Check the ChatGPT conversation before retrying to avoid duplicate work.";
        }
        loaded.status = "error";
        loaded.lastError = "Previous run was interrupted. The current prompt needs manual review before retry.";
        loaded.finishedAt = new Date().toISOString();
      }
    } else {
      loaded.queue.forEach(item => {
        if (item.status === "running") {
          item.status = "error";
          item.error = "The previous process stopped unexpectedly. Review ChatGPT before retrying.";
        }
      });
    }
    if (operationInterrupted && !featureRepairInterrupted) {
      if (loaded.status === "idle") loaded.status = "error";
      loaded.lastError = loaded.lastError || loaded.activeOperation.message;
      loaded.finishedAt = loaded.finishedAt || loaded.activeOperation.finishedAt;
    }
    return loaded;
  } catch (error) {
    const fatal = new Error("Auto Developer cannot safely load its saved state. No empty state was created; preserve data/state.json and data/state.json.bak for recovery. Details: " + error.message);
    fatal.code = error.code || "STATE_LOAD_FAILED";
    fatal.cause = error;
    throw fatal;
  }
}

let state = loadState();
let runner = null;
let runnerPromise = null;
let parallelRuntime = null;
const sessionToken = crypto.randomBytes(32).toString("hex");

function persist() {
  writeJsonAtomic(STATE_FILE, state);
}

// Write the normalized/recovered state immediately so a second restart is deterministic.
persist();

function readChatgptDebugClearedAt() {
  try {
    const saved = JSON.parse(fs.readFileSync(CHATGPT_DEBUG_CLEAR_FILE, "utf8"));
    return typeof saved.clearedAt === "string" ? saved.clearedAt : null;
  } catch {
    return null;
  }
}

function markChatgptDebugClearedAt() {
  const clearedAt = new Date().toISOString();
  const temporaryFile = CHATGPT_DEBUG_CLEAR_FILE + ".tmp";
  fs.writeFileSync(temporaryFile, JSON.stringify({ clearedAt }) + "\n", "utf8");
  fs.renameSync(temporaryFile, CHATGPT_DEBUG_CLEAR_FILE);
  return clearedAt;
}

function log(event) {
  const entry = { at: new Date().toISOString(), ...event };
  fs.appendFileSync(HISTORY_FILE, JSON.stringify(entry) + "\n", "utf8");
  return entry;
}

function operationBusy() {
  return isOperationBusy(state, runnerPromise);
}

function startTrackedOperation(label, stage, message) {
  const now = new Date().toISOString();
  const operation = { id: crypto.randomUUID(), label, status: "running", stage, message, startedAt: now, lastProgressAt: now };
  state.activeOperation = operation;
  persist();
  log({ type: "operation_started", operationId: operation.id, label, stage, message });
  return operation.id;
}

function updateTrackedOperation(id, stage, message, details = {}) {
  const operation = state.activeOperation;
  if (!operation || operation.id !== id || operation.status !== "running") return;
  operation.stage = stage || operation.stage;
  operation.message = message || operation.message;
  operation.lastProgressAt = new Date().toISOString();
  Object.assign(operation, details);
  persist();
}

function finishTrackedOperation(id, status, message) {
  const operation = state.activeOperation;
  if (!operation || operation.id !== id) return;
  operation.status = status;
  operation.message = message || operation.message;
  operation.finishedAt = new Date().toISOString();
  operation.lastProgressAt = operation.finishedAt;
  persist();
  log({ type: "operation_finished", operationId: id, label: operation.label, status, message: operation.message });
}

function trackBackgroundTask(task, operationId, label) {
  const tracked = Promise.resolve(task);
  runnerPromise = tracked;
  tracked.then(
    () => { if (runnerPromise === tracked) runnerPromise = null; },
    error => {
      const message = error && error.message ? error.message : String(error);
      finishTrackedOperation(operationId, "failed", message);
      state.status = "error";
      state.lastError = message;
      state.finishedAt = new Date().toISOString();
      persist();
      log({ type: "background_operation_failed", label, message });
      if (runnerPromise === tracked) runnerPromise = null;
    }
  );
  return tracked;
}

async function verifyFeatureGithubPush({ item, receipt, runner: activeRunner }) {
  const project = state.featureProject;
  if (!project) throw new Error("Aucun projet Feature Development actif pour vérifier le push.");
  const targetUrl = project.mode === "local_new" ? project.remoteUrl : project.repoUrl;
  if (!targetUrl) throw new Error("Aucun dépôt GitHub distant n'est configuré. Pour un nouveau projet, rattachez d'abord un dépôt GitHub.");
  const target = parseGithubRepository(targetUrl);
  const assertReceiptTarget = value => {
    if (!value || value.repository.toLowerCase() !== target.fullName.toLowerCase()) {
      throw new Error("Le reçu de push cible " + (value && value.repository || "un dépôt inconnu") + " au lieu du dépôt demandé " + target.fullName + ".");
    }
    if (value.branch !== "main" || project.branch !== "main") {
      throw new Error("Le push automatique est autorisé uniquement sur main. Branche demandée : " + value.branch + ".");
    }
  };
  assertReceiptTarget(receipt);

  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const persistCiCheckpoint = (phase, details = {}) => {
    item.execution = {
      ...(item.execution || {}),
      ...details,
      phase,
      ciCheckpointAt: new Date().toISOString()
    };
    persist();
  };
  const addCiHistory = entry => {
    item.ciRepairHistory = Array.isArray(item.ciRepairHistory) ? item.ciRepairHistory : [];
    item.ciRepairHistory.push({ at: new Date().toISOString(), ...entry });
    item.ciRepairHistory = item.ciRepairHistory.slice(-20);
  };
  const pollCommit = async sha => {
    const started = Date.now();
    let latest = null;
    let stableSignature = null;
    let stableSuccessCount = 0;
    while (Date.now() - started < 5 * 60 * 1000) {
      await activeRunner.checkpoint();
      latest = await fetchGithubWorkflowStatus({ repositoryUrl: targetUrl, commitSha: sha, event: "push", branch: "main" });
      if (latest.status === "failure" || latest.status === "skipped") return latest;
      if (latest.status === "success") {
        const signature = latest.runs.map(run => String(run.id) + ":" + String(run.conclusion)).sort().join("|");
        stableSuccessCount = signature === stableSignature ? stableSuccessCount + 1 : 1;
        stableSignature = signature;
        if (stableSuccessCount >= 3) return latest;
        activeRunner.reportProgress("github_actions_stabilizing", "Tous les workflows visibles sont réussis. Vérification de stabilité " + stableSuccessCount + "/3 pour détecter les workflows déclenchés avec retard.");
      } else {
        stableSignature = null;
        stableSuccessCount = 0;
        activeRunner.reportProgress("github_actions_wait", "Attente des GitHub Actions pour " + sha.slice(0, 12) + ". " + latest.message);
      }
      await pause(5000);
    }
    throw new Error("Délai dépassé : les workflows GitHub Actions n'ont pas atteint un état stable et vérifié pour le commit " + sha.slice(0, 12) + ". " + (latest && latest.message || ""));
  };

  let currentReceipt = item.pushReceipt || receipt;
  assertReceiptTarget(currentReceipt);
  let repairsCompleted = Math.max(0, Number(item.execution && item.execution.ciRepairAttemptsCompleted) || 0);

  // The assistant response is checkpointed before parsing the push receipt. If
  // shutdown happens in that window, parse the stored response, not a new prompt.
  if (item.execution && item.execution.phase === "ci_repair_response_received" &&
      typeof item.execution.ciRepairResponse === "string" && item.execution.ciRepairResponse) {
    const recoveredReceipt = extractGithubPushReceipt(item.execution.ciRepairResponse);
    assertReceiptTarget(recoveredReceipt);
    if (recoveredReceipt.commit === currentReceipt.commit) {
      throw new Error("ChatGPT a renvoyé le même SHA après réparation : aucun nouveau commit correctif n'a été poussé.");
    }
    const recoveredAttempt = Math.max(repairsCompleted, Number(item.execution.ciRepairAttempt) || 0);
    currentReceipt = recoveredReceipt;
    item.pushReceipt = recoveredReceipt;
    repairsCompleted = recoveredAttempt;
    persistCiCheckpoint("ci_repair_pushed", {
      ciRepairAttemptsCompleted: repairsCompleted,
      ciRepairPushedAt: new Date().toISOString(),
      ciRepairResponse: null,
      ciRepairBaseline: null,
        ciRepairCompletionMarker: null
    });
    addCiHistory({ status: "repair_pushed", attempt: repairsCompleted, commit: currentReceipt.commit });
    persist();
  }

  while (true) {
    item.pushReceipt = currentReceipt;
    persistCiCheckpoint("ci_workflow_verification", {
      ciWorkflowCommit: currentReceipt.commit,
      ciRepairAttemptsCompleted: repairsCompleted
    });
    await verifyGithubCommitOnBranch({ repositoryUrl: targetUrl, commitSha: currentReceipt.commit, branch: "main" });
    const workflow = await pollCommit(currentReceipt.commit);
    if (workflow.status === "success") {
      addCiHistory({ status: "success", commit: currentReceipt.commit, repairsCompleted });
      persistCiCheckpoint("ci_workflow_verified", {
        ciWorkflowCommit: currentReceipt.commit,
        ciRepairAttemptsCompleted: repairsCompleted,
        ciWorkflowVerifiedAt: new Date().toISOString()
      });
      return {
        status: "success",
        repository: target.fullName,
        branch: "main",
        commit: currentReceipt.commit,
        checkedAt: workflow.checkedAt,
        repairAttempts: repairsCompleted,
        runs: workflow.runs
      };
    }

    addCiHistory({
      status: workflow.status,
      attempt: repairsCompleted,
      failedCommit: currentReceipt.commit,
      message: workflow.message || null
    });
    persistCiCheckpoint("ci_workflow_failed", {
      ciWorkflowCommit: currentReceipt.commit,
      ciLastWorkflowStatus: workflow.status,
      ciLastWorkflowMessage: workflow.message || null,
      ciRepairAttemptsCompleted: repairsCompleted
    });
    if (workflow.status !== "failure") {
      throw new Error("La validation GitHub Actions n'est pas verte pour " + currentReceipt.commit.slice(0, 12) + " : " + workflow.message + " " + (workflow.action || ""));
    }
    if (repairsCompleted >= 3) {
      throw new Error("GitHub Actions échoue toujours après trois correctifs automatiques. Dernier commit : " + currentReceipt.commit.slice(0, 12) + ". " + (workflow.message || ""));
    }

    const attempt = repairsCompleted + 1;
    const failedCommit = currentReceipt.commit;
    log({
      type: "feature_github_ci_repair_requested",
      featureId: item.featureId,
      repository: target.fullName,
      failedCommit,
      attempt
    });
    const repairPrompt = [
      "La fonctionnalité est poussée sur GitHub, mais ses GitHub Actions ont échoué.",
      "Diagnostique l'échec sur le dépôt réel, corrige directement les fichiers via les outils GitHub, crée un nouveau commit et pousse-le sur main. Ne retourne aucun patch.",
      "Dépôt : " + target.fullName,
      "Branche : main",
      "Fonctionnalité : " + (item.label || item.featureId),
      "Commit en échec : " + failedCommit,
      "Résultat Actions exact :",
      JSON.stringify(workflow, null, 2).slice(0, 24000),
      "Inspecte les jobs et logs des workflows en échec via les outils GitHub avant de corriger. Préserve les commits précédents et utilise la tête actuelle de main comme parent.",
      "Après le push réussi, retourne exactement un bloc <AUTO_DEVELOPER_GITHUB_PUSH>{\"repository\":\"owner/repository\",\"branch\":\"main\",\"commit\":\"40-character-sha\",\"url\":\"commit-url\"}</AUTO_DEVELOPER_GITHUB_PUSH> avec les vraies valeurs.",
      "Si tu ne peux pas effectuer le push, explique le blocage sans fournir de patch."
    ].join("\n");

    activeRunner.reportProgress("github_ci_repair", "GitHub Actions a échoué. ChatGPT diagnostique les logs et pousse un correctif (" + attempt + "/3).");
    const repairResponse = await activeRunner.generateRepairResponse(repairPrompt, {
      onPrepared: (baseline, completionMarker) => persistCiCheckpoint("ci_repair_submitting", {
        ciRepairAttempt: attempt,
        ciRepairFailedCommit: failedCommit,
        ciRepairBaseline: baseline,
        ciRepairCompletionMarker: completionMarker,
        ciRepairPromptPreparedAt: new Date().toISOString()
      }),
      onAccepted: () => persistCiCheckpoint("ci_repair_submitted", {
        ciRepairSubmittedAt: new Date().toISOString()
      }),
      onResponse: response => persistCiCheckpoint("ci_repair_response_received", {
        ciRepairResponse: String(response || "").slice(0, 40000),
        ciRepairResponseReceivedAt: new Date().toISOString()
      })
    });
    const repairedReceipt = extractGithubPushReceipt(repairResponse);
    assertReceiptTarget(repairedReceipt);
    if (repairedReceipt.commit === failedCommit) {
      throw new Error("ChatGPT a renvoyé le même SHA après réparation : aucun nouveau commit correctif n'a été poussé.");
    }

    currentReceipt = repairedReceipt;
    item.pushReceipt = repairedReceipt;
    repairsCompleted = attempt;
    persistCiCheckpoint("ci_repair_pushed", {
      ciRepairAttemptsCompleted: repairsCompleted,
      ciRepairPushedAt: new Date().toISOString(),
      ciRepairResponse: null,
      ciRepairBaseline: null,
        ciRepairCompletionMarker: null
    });
    addCiHistory({
      status: "repair_pushed",
      attempt,
      failedCommit,
      repairedCommit: repairedReceipt.commit
    });
    persist();
  }
}

function publicState() {
  const safeAnalysis = state.analysis ? { ...state.analysis } : null;
  if (safeAnalysis) { delete safeAnalysis.workspacePath; delete safeAnalysis.promptPath; if (safeAnalysis.patchPipeline) delete safeAnalysis.patchPipeline.patchPath; }
  const safeFeatureProject = state.featureProject ? { ...state.featureProject } : null;
  if (safeFeatureProject) { delete safeFeatureProject.workspacePath; delete safeFeatureProject.planPrompt; if (safeFeatureProject.pipeline) delete safeFeatureProject.pipeline.patchPath; }
  return { ...state, analysis: safeAnalysis, featureProject: safeFeatureProject, sessionToken };
}

function clamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number)
    ? Math.min(max, Math.max(min, Math.round(number)))
    : fallback;
}

function requireLocalToken(req, res, next) {
  const supplied = Buffer.from(req.get("x-auto-developer-token") || "");
  const expected = Buffer.from(sessionToken);
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return res.status(403).json({ error: "Local session token missing or invalid. Reload the dashboard and try again." });
  }
  next();
}

app.disable("x-powered-by");
app.use((req, res, next) => {
  if (!isTrustedLocalRequest(req, PORT)) {
    return res.status(403).json({ error: "Auto Developer accepts requests only from its localhost dashboard origin." });
  }
  next();
});
// A full queue may contain 200 prompts of up to 30,000 characters each.
// 32 MiB leaves room for UTF-8 expansion and JSON serialization overhead.
const MAX_JSON_BODY_BYTES = 32 * 1024 * 1024;
app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
app.use("/api", (req, res, next) => {
  if (req.method === "GET" && req.path === "/state") return next();
  return requireLocalToken(req, res, next);
});
// Authenticate API requests before buffering/parsing potentially large JSON bodies.
app.use("/api", express.json({ limit: MAX_JSON_BODY_BYTES }));
app.use(express.static(path.join(__dirname, "..", "public"), {
  etag: true,
  maxAge: 0,
  setHeaders: res => res.setHeader("Cache-Control", "no-cache")
}));

app.get("/api/state", (_req, res) => res.json(publicState()));


app.post("/api/features/prepare", async (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the current automation before preparing a feature project." });
  }
  const input = req.body || {};
  let features;
  try { features = normalizeFeatureRequests(input.features); }
  catch (error) { return res.status(400).json({ error: error.message }); }

  const mode = input.mode === "new" ? "new" : "existing";
  const operationId = startTrackedOperation(
    "Préparation du projet Feature Development",
    "repository_setup",
    "Initialisation ou clonage du dépôt, puis inspection des fichiers du projet."
  );
  state.featureProject = { status: "preparing", mode, features, startedAt: new Date().toISOString() };
  persist();
  try {
    let project;
    if (mode === "new") {
      project = await createLocalFeatureProject({
        name: input.name,
        description: input.description,
        workspaceBase: path.join(__dirname, "..", "workspaces")
      });
    } else {
      const prepared = await prepareRepositoryAnalysis({
        repoUrl: input.repoUrl,
        branch: input.branch,
        categories: ["architecture", "tests", "maintainability"],
        workspaceBase: path.join(__dirname, "..", "workspaces")
      });
      project = {
        id: prepared.id, name: prepared.repository.split("/").pop(), repository: prepared.repository,
        repoUrl: prepared.repoUrl, branch: prepared.branch, baseCommit: prepared.baseCommit,
        workspacePath: prepared.workspacePath, mode: "existing"
      };
    }
    const context = collectFeatureContext(project.workspacePath);
    const planPrompt = buildFeaturePlanPrompt({
      name: project.name, repository: project.repository, branch: project.branch,
      description: input.description, features, stack: context.stack,
      fileCount: context.fileCount, sensitiveFilesCount: context.sensitiveFilesCount,
      fileList: context.fileList, contextFiles: context.contextFiles
    });
    state.featureProject = {
      ...project, mode: mode === "new" ? "local_new" : "existing",
      description: String(input.description || "").trim().slice(0, 1500),
      features,
      summary: {
        fileCount: context.fileCount, sensitiveFilesCount: context.sensitiveFilesCount,
        truncated: context.truncated, stack: context.stack, contextFilesCount: context.contextFiles.length
      },
      planPrompt, planResponse: "", planStatus: "queued", status: "plan_queued",
      pipeline: null, remoteUrl: ""
    };
    state.parallelRun = null;
    state.featureRecovery = null;
    state.queue = [{
      id: crypto.randomUUID(), kind: "feature_plan", featureProjectId: project.id,
      label: "Feature plan: " + project.repository, text: planPrompt,
      status: "pending", response: "", error: null, attempts: 0, index: 0
    }];
    state.currentIndex = 0;
    state.completed = 0;
    state.currentPrompt = null;
    state.lastError = null;
    state.startedAt = null;
    state.finishedAt = null;
    state.status = "idle";
    persist();
    log({ type: "feature_project_prepared", repository: project.repository, mode: state.featureProject.mode, features: features.map(item => item.id) });
    finishTrackedOperation(operationId, "completed", "Projet inspecté et tâches Feature Development préparées.");
    res.json(publicState());
  } catch (error) {
    state.featureProject = { ...(state.featureProject || {}), status: "error", error: error.message };
    finishTrackedOperation(operationId, "failed", error.message);
    persist();
    log({ type: "feature_project_prepare_error", message: error.message });
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/features/queue", (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the current automation before building the implementation queue." });
  }
  const project = state.featureProject;
  if (!project || project.planStatus !== "ready" || !project.workspacePath || !project.planResponse) {
    return res.status(409).json({ error: "Complete the feature planning prompt in ChatGPT before generating implementation tasks." });
  }
  if (project.branch !== "main") return res.status(409).json({ error: "Le mode push automatique est autorisé uniquement sur la branche main." });
  if (project.mode === "local_new" && !project.remoteUrl) return res.status(409).json({ error: "Rattachez d'abord un dépôt GitHub distant avant de lancer les pushes automatiques." });
  try {
    const context = collectFeatureContext(project.workspacePath);
    const targetRepository = parseGithubRepository(project.mode === "local_new" ? project.remoteUrl : project.repoUrl).fullName;
    const items = project.features.map((feature, index) => ({
      id: crypto.randomUUID(), kind: "feature", featureId: feature.id,
      label: "[" + feature.priority.toUpperCase() + "] " + feature.title,
      text: buildFeatureImplementationPrompt({
        name: project.name, repository: targetRepository, branch: "main",
        baseCommit: project.baseCommit, stack: context.stack, features: [feature],
        planResponse: project.planResponse, contextFiles: context.contextFiles
      }),
      status: "pending", response: "", error: null, attempts: 0, index
    }));
    project.features.forEach(feature => { feature.status = "queued"; });
    project.status = "implementation_queued";
    project.pipeline = null;
    state.parallelRun = null;
    state.featureRecovery = null;
    state.queue = items;
    state.currentIndex = 0;
    state.completed = 0;
    state.currentPrompt = null;
    state.lastError = null;
    state.startedAt = null;
    state.finishedAt = null;
    state.status = "idle";
    persist();
    log({ type: "feature_implementation_queue_created", repository: project.repository, count: items.length });
    res.json(publicState());
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post("/api/features/apply", async (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the prompt runner before applying feature patches." });
  }
  const project = state.featureProject;
  if (!project || !project.workspacePath || !project.baseCommit) return res.status(409).json({ error: "Prepare a feature project first." });
  const selectedIds = Array.isArray(req.body && req.body.itemIds) ? req.body.itemIds : [];
  const patchItems = state.queue.filter(item =>
    selectedIds.includes(item.id) && item.kind === "feature" && item.status === "completed" &&
    item.patchStatus === "ready" && typeof item.patch === "string"
  );
  if (!patchItems.length) return res.status(400).json({ error: "Select at least one completed feature task with a valid unified patch." });
  const operationId = startTrackedOperation("Application des patches Feature Development", "patch_application", "Vérification et application transactionnelle des patches sélectionnés.");
  try {
    const applied = await applyUnifiedPatches({
      workspacePath: project.workspacePath, patchItems, dataDir: DATA_DIR, baseCommit: project.baseCommit
    });
    project.pipeline = {
      status: "applied", selectedItemIds: patchItems.map(item => item.id),
      selectedFeatureIds: patchItems.map(item => item.featureId),
      selectedFeatureTitles: patchItems.map(item => {
        const feature = project.features.find(entry => entry.id === item.featureId);
        return feature ? feature.title : item.label;
      }),
      patchPath: applied.patchPath, baseCommit: applied.baseCommit,
      changedFiles: applied.changedFiles, fileHashes: applied.fileHashes,
      appliedAt: new Date().toISOString(), availableChecks: detectValidationCommands(project.workspacePath),
      checkResults: [], testsPassed: null, push: null
    };
    project.features.forEach(feature => {
      if (patchItems.some(item => item.featureId === feature.id)) feature.status = "applied_locally";
    });
    project.status = "patch_applied";
    persist();
    log({ type: "feature_patches_applied", repository: project.repository, features: patchItems.map(item => item.featureId), files: applied.changedFiles });
    finishTrackedOperation(operationId, "completed", "Les patches Feature Development ont été appliqués.");
    res.json(publicState());
  } catch (error) {
    finishTrackedOperation(operationId, "failed", error.message);
    log({ type: "feature_patch_apply_error", message: error.message });
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/features/checks", async (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the prompt runner before running project checks." });
  }
  const project = state.featureProject;
  const pipeline = project && project.pipeline;
  if (!pipeline || !["applied", "checks_failed"].includes(pipeline.status)) {
    return res.status(409).json({ error: "Apply feature patches before running project checks." });
  }
  if (!req.body || req.body.confirm !== true) return res.status(400).json({ error: "Explicit confirmation is required before executing repository-defined test scripts." });
  const commands = detectValidationCommands(project.workspacePath);
  if (!commands.some(command => !command.unavailable)) {
    if (req.body.skipNoChecks === true && req.body.confirmation === "I ACCEPT NO AUTOMATED TESTS") {
      pipeline.availableChecks = [];
      pipeline.checkResults = [];
      pipeline.testsPassed = false;
      pipeline.testsSkippedConfirmed = true;
      pipeline.status = "checks_skipped";
      pipeline.testsFinishedAt = new Date().toISOString();
      project.status = "checks_skipped";
      persist();
      log({ type: "feature_validation_skipped", repository: project.repository });
      return res.json(publicState());
    }
    return res.status(400).json({ error: "No supported automated test command was detected. Explicitly acknowledge this before publishing without automated checks." });
  }
  const approvedIds = commands.filter(command => !command.unavailable).map(command => command.id);
  const operationId = startTrackedOperation(
    "Validation Feature Development",
    "validation_start",
    "Les commandes autorisées vont être exécutées une par une."
  );
  pipeline.activeCheck = null;
  try {
    const result = await runValidationCommands({
      workspacePath: project.workspacePath,
      commands,
      approvedIds,
      onProgress: event => {
        pipeline.activeCheck = ["passed", "failed", "timeout", "unavailable"].includes(event.status)
          ? null
          : { id: event.id, label: event.label, status: event.status, elapsedMs: event.elapsedMs || 0 };
        updateTrackedOperation(operationId, event.stage, event.message, {
          currentCommand: event.label || null,
          elapsedMs: event.elapsedMs || 0
        });
      }
    });
    pipeline.approvedCheckIds = approvedIds;
    pipeline.availableChecks = commands;
    pipeline.checkResults = result.results;
    pipeline.testsPassed = result.passed;
    pipeline.testsFinishedAt = result.finishedAt;
    pipeline.status = result.passed ? "checks_passed" : "checks_failed";
    project.status = pipeline.status;
    persist();
    log({ type: "feature_validation_finished", repository: project.repository, passed: result.passed, checks: result.results.map(item => ({ id: item.id, status: item.status })) });
    pipeline.activeCheck = null;
    finishTrackedOperation(operationId, result.passed ? "completed" : "failed",
      result.passed ? "Toutes les vérifications autorisées sont réussies." : "Certaines vérifications ont échoué. Consultez leurs sorties.");
    res.json(publicState());
  } catch (error) {
    finishTrackedOperation(operationId, "failed", error.message);
    pipeline.activeCheck = null;
    pipeline.status = "checks_failed";
    pipeline.testsPassed = false;
    pipeline.checkError = error.message;
    project.status = "checks_failed";
    persist();
    log({ type: "feature_validation_error", message: error.message });
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/features/connect-remote", async (req, res) => {
  if (operationBusy()) return res.status(409).json({ error: "Une autre opération est en cours. Réessayez après sa fin." });
  const project = state.featureProject;
  if (!project || project.mode !== "local_new" || !project.workspacePath) {
    return res.status(409).json({ error: "Only a locally created project can receive a new GitHub remote here." });
  }
  const operationId = startTrackedOperation("Connexion du dépôt GitHub", "remote_configuration", "Vérification et configuration du dépôt distant.");
  try {
    const result = await attachGithubRemote({ workspacePath: project.workspacePath, repoUrl: req.body && req.body.repoUrl });
    project.remoteUrl = result.repoUrl;
    persist();
    log({ type: "feature_github_remote_attached", repository: result.repoUrl });
    finishTrackedOperation(operationId, "completed", "Dépôt GitHub distant configuré.");
    res.json(publicState());
  } catch (error) {
    finishTrackedOperation(operationId, "failed", error.message);
    res.status(400).json({ error: error.message });
  }
});



function featureRepairBrowserReady() {
  if (!runner || state.browserStatus !== "ready" || runner.browserReady === false) return false;
  try {
    if (runner.page && typeof runner.page.isClosed === "function" && runner.page.isClosed()) return false;
  } catch {
    return false;
  }
  return true;
}

function appendFeatureRepairEvent(repairLoop, record, detail) {
  const event = {
    at: new Date().toISOString(),
    stage: detail.stage || "unknown",
    status: detail.status || "info",
    severity: detail.severity || "info",
    code: detail.code || "FEATURE_REPAIR_STAGE",
    message: detail.message || "",
    action: detail.action || ""
  };
  if (record) {
    if (!Array.isArray(record.events)) record.events = [];
    record.events.push(event);
    record.stage = event.stage;
    record.lastMessage = event.message;
    if (event.severity === "error") {
      record.failureCode = event.code;
      record.error = event.message;
      record.nextAction = event.action;
    }
  }
  if (!Array.isArray(repairLoop.diagnostics)) repairLoop.diagnostics = [];
  repairLoop.diagnostics.push({ ...event, iteration: record ? record.iteration : null });
  if (repairLoop.diagnostics.length > 100) repairLoop.diagnostics.splice(0, repairLoop.diagnostics.length - 100);
  log({
    type: event.severity === "error" ? "feature_automatic_repair_error" : "feature_automatic_repair_stage",
    repository: state.featureProject && state.featureProject.repository,
    iteration: record ? record.iteration : null,
    stage: event.stage,
    code: event.code,
    status: event.status,
    message: event.message,
    action: event.action
  });
  if (state.activeOperation && state.activeOperation.status === "running") {
    updateTrackedOperation(state.activeOperation.id, event.stage, event.message);
  } else {
    persist();
  }
  return event;
}

function recordFeatureRepairBlockers(project, pipeline, blockers) {
  if (!pipeline) return;
  const previous = pipeline.repairLoop || { iterations: [], previousRuns: [], diagnostics: [] };
  const at = new Date().toISOString();
  previous.lastBlockers = blockers;
  previous.preflightHistory = Array.isArray(previous.preflightHistory) ? previous.preflightHistory : [];
  previous.preflightHistory.push({ at, blockers });
  if (previous.preflightHistory.length > 30) previous.preflightHistory.splice(0, previous.preflightHistory.length - 30);
  if (!previous.status || !["running", "stopping"].includes(previous.status)) {
    previous.status = "blocked";
    previous.summary = blockers.map(item => item.message).join(" ");
    previous.nextAction = blockers.map(item => item.action).join(" ");
    previous.blockedAt = at;
  }
  pipeline.repairLoop = previous;
  const message = blockers.map(item => item.message).join(" ");
  log({
    type: "feature_automatic_repair_blocked",
    repository: project && project.repository,
    stage: "preflight",
    code: blockers[0] && blockers[0].code,
    message,
    action: blockers.map(item => item.action).join(" "),
    blockers
  });
  persist();
}

function archiveFeatureRepairRun(previous) {
  const runs = Array.isArray(previous && previous.previousRuns) ? previous.previousRuns.slice() : [];
  if (previous && (previous.startedAt || previous.blockedAt || (previous.iterations || []).length || (previous.preflightHistory || []).length)) {
    runs.push({
      status: previous.status,
      startedAt: previous.startedAt || null,
      finishedAt: previous.finishedAt || previous.blockedAt || null,
      summary: previous.summary || null,
      error: previous.error || null,
      nextAction: previous.nextAction || null,
      lastBlockers: previous.lastBlockers || previous.blockers || [],
      preflightHistory: previous.preflightHistory || [],
      diagnostics: previous.diagnostics || [],
      iterations: previous.iterations || []
    });
  }
  return runs.slice(-5);
}

async function executeFeatureAutomaticRepairLoop(maxIterations) {
  const project = state.featureProject;
  const pipeline = project.pipeline;
  const repairLoop = pipeline.repairLoop;
  const commands = pipeline.availableChecks || [];
  const approvedIds = pipeline.approvedCheckIds || [];
  const startedAt = Date.now();
  const operationId = state.activeOperation && state.activeOperation.id;
  let activeRecord = null;
  let currentStage = "preflight";

  try {
    const blockers = collectFeatureRepairBlockers({
      automationBusy: false,
      projectAvailable: true,
      pipeline,
      confirm: true,
      browserReady: featureRepairBrowserReady(),
      maxIterations,
      workspaceExists: Boolean(project.workspacePath && fs.existsSync(project.workspacePath))
    });
    if (blockers.length) {
      blockers.forEach(item => appendFeatureRepairEvent(repairLoop, null, item));
      const error = new Error(blockers.map(item => item.message).join(" "));
      error.code = blockers[0].code;
      throw error;
    }

    const resumeAction = repairLoop.resumeAction || "start";
    const resumeIteration = Number(repairLoop.resumeIteration) || 0;
    const firstIteration = resumeAction === "next_iteration" ? resumeIteration + 1 : (resumeIteration || 1);
    if (resumeAction === "complete") {
      pipeline.testsPassed = true;
      pipeline.status = "checks_passed";
    }
    for (let iteration = firstIteration; iteration <= maxIterations && pipeline.testsPassed !== true; iteration++) {
      const resumingAttempt = iteration === resumeIteration && resumeAction !== "next_iteration";
      activeRecord = resumingAttempt
        ? repairLoop.iterations.find(record => Number(record.iteration) === iteration)
        : null;
      if (!activeRecord) {
        activeRecord = {
          iteration,
          status: "running",
          stage: "starting",
          startedAt: new Date().toISOString(),
          events: []
        };
        repairLoop.iterations.push(activeRecord);
        appendFeatureRepairEvent(repairLoop, activeRecord, {
          code: "REPAIR_ATTEMPT_STARTED",
          stage: "preparation",
          status: "started",
          message: "Préparation de la tentative " + iteration + "/" + maxIterations + ". Les contrôles autorisés et l'intégrité de l'espace de travail sont vérifiés.",
          action: "Aucune action requise pendant cette étape."
        });
      }
      activeRecord.status = "running";
      repairLoop.currentIteration = iteration;
      state.currentPrompt = "Feature repair " + iteration + "/" + maxIterations;
      persist();

      currentStage = "checkpoint";
      await runner.checkpoint();

      let response = String(activeRecord.response || "");
      if (!resumingAttempt || !["apply_patch", "validate"].includes(resumeAction)) {
      currentStage = "prompt_preparation";
      const prompt = buildRepairPrompt({
        repository: project.repository,
        branch: project.branch,
        iteration,
        maxIterations,
        changedFiles: pipeline.changedFiles,
        failedChecks: pipeline.checkResults,
        scopeSummary: "Feature implementation being repaired: " +
          (pipeline.selectedFeatureTitles || []).join("; ")
      });
      appendFeatureRepairEvent(repairLoop, activeRecord, {
        code: "REPAIR_PROMPT_PREPARED",
        stage: "prompt_preparation",
        status: "completed",
        message: "Le diagnostic ChatGPT a été préparé avec les échecs de validation, les fichiers approuvés et le périmètre des fonctionnalités.",
        action: "Les sorties de tests sont limitées et expurgées des secrets courants avant leur envoi."
      });
      log({
        type: "feature_automatic_repair_requested",
        repository: project.repository,
        iteration,
        maxIterations,
        failedChecks: (pipeline.checkResults || []).filter(check => check.status !== "passed").map(check => check.id)
      });

      currentStage = "chatgpt_request";
      appendFeatureRepairEvent(repairLoop, activeRecord, {
        code: "CHATGPT_REQUEST_SENT",
        stage: currentStage,
        status: "started",
        message: "Envoi du diagnostic à la conversation ChatGPT active et attente d'une réponse terminée.",
        action: "Ne fermez pas l'onglet ChatGPT pendant cette étape."
      });
      const response = await runner.generateRepairResponse(prompt);
      activeRecord.response = String(response || "").slice(0, 40000);
      activeRecord.responseReceivedAt = new Date().toISOString();
      currentStage = "response_received";
      appendFeatureRepairEvent(repairLoop, activeRecord, {
        code: "CHATGPT_RESPONSE_RECEIVED",
        stage: currentStage,
        status: "completed",
        message: "Une réponse ChatGPT a été reçue (" + String(response || "").length + " caractères). Le format du patch va maintenant être contrôlé.",
        action: "La réponse complète reste consultable dans l'historique de la tentative."
      });
      await runner.checkpoint();
      }

      if (!resumingAttempt || resumeAction !== "validate") {
      currentStage = "patch_validation";
      appendFeatureRepairEvent(repairLoop, activeRecord, {
        code: "REPAIR_PATCH_VALIDATION_STARTED",
        stage: currentStage,
        status: "started",
        message: "Contrôle du diff : format Git, chemins autorisés, fichiers protégés, commit de base, empreintes SHA-256 et état du workspace.",
        action: "Un patch refusé ne sera pas appliqué."
      });
      const applied = await applyRepairPatch({
        workspacePath: project.workspacePath,
        dataDir: DATA_DIR,
        baseCommit: pipeline.baseCommit,
        changedFiles: pipeline.changedFiles,
        fileHashes: pipeline.fileHashes,
        response
      });
      pipeline.changedFiles = applied.changedFiles;
      pipeline.fileHashes = applied.fileHashes;
      activeRecord.patchFiles = applied.patchFiles;
      activeRecord.changedFiles = applied.changedFiles;
      activeRecord.appliedAt = new Date().toISOString();
      appendFeatureRepairEvent(repairLoop, activeRecord, {
        code: "REPAIR_PATCH_APPLIED",
        stage: "patch_application",
        status: "completed",
        message: "Le patch a passé tous les contrôles et a été appliqué localement. Fichiers modifiés : " + applied.patchFiles.join(", ") + ".",
        action: "Les commandes de validation déjà autorisées vont être relancées."
      });
      log({
        type: "feature_automatic_repair_patch_applied",
        repository: project.repository,
        iteration,
        files: applied.patchFiles
      });
      await runner.checkpoint();
      }

      currentStage = "test_validation";
      appendFeatureRepairEvent(repairLoop, activeRecord, {
        code: "REPAIR_VALIDATION_STARTED",
        stage: currentStage,
        status: "started",
        message: "Relance des commandes de validation explicitement autorisées lors du contrôle initial.",
        action: "Aucune nouvelle commande ajoutée par le patch ne sera exécutée."
      });
      const result = await runValidationCommands({
        workspacePath: project.workspacePath,
        commands,
        approvedIds,
        onProgress: event => updateTrackedOperation(operationId, event.stage, event.message, {
          currentCommand: event.label || null,
          elapsedMs: event.elapsedMs || 0
        })
      });
      pipeline.checkResults = result.results;
      pipeline.testsPassed = result.passed;
      pipeline.testsFinishedAt = result.finishedAt;
      pipeline.status = result.passed ? "checks_passed" : "checks_failed";
      project.status = pipeline.status;
      activeRecord.validation = result.results;
      activeRecord.testsPassed = result.passed;
      activeRecord.validatedAt = result.finishedAt;
      activeRecord.status = result.passed ? "tests_passed" : "tests_failed";
      activeRecord.finishedAt = result.finishedAt;

      const validationDiagnostic = summarizeFeatureValidation(result.results);
      if (result.passed) {
        appendFeatureRepairEvent(repairLoop, activeRecord, {
          code: "REPAIR_VALIDATION_PASSED",
          stage: currentStage,
          status: "completed",
          severity: "success",
          message: "Toutes les commandes de validation ont réussi après l'application du patch.",
          action: "Vous pouvez examiner les fichiers modifiés puis procéder à la publication manuelle."
        });
      } else {
        appendFeatureRepairEvent(repairLoop, activeRecord, validationDiagnostic || {
          code: "REVALIDATION_FAILED",
          stage: currentStage,
          status: "failed",
          severity: "warning",
          message: "Une ou plusieurs commandes de validation échouent encore après réparation.",
          action: "Ouvrez les sorties de validation pour identifier les erreurs restantes."
        });
      }
      persist();
      log({
        type: "feature_automatic_repair_validation",
        repository: project.repository,
        iteration,
        passed: result.passed,
        checks: result.results.map(check => ({ id: check.id, status: check.status }))
      });
      await runner.checkpoint();
      if (result.passed) break;
    }

    repairLoop.status = pipeline.testsPassed === true ? "completed" : "exhausted";
    if (pipeline.testsPassed === true) {
      repairLoop.summary = "La réparation automatique a réussi : toutes les commandes de validation autorisées passent.";
      repairLoop.nextAction = "Examinez le diff, puis utilisez l'action séparée Commit and push pour publier.";
    } else {
      const validationDiagnostic = summarizeFeatureValidation(pipeline.checkResults);
      repairLoop.summary = "Les " + repairLoop.iterations.length + " tentative(s) configurée(s) ont été utilisées, mais certaines vérifications échouent encore. " +
        (validationDiagnostic ? validationDiagnostic.message : "Consultez les sorties de validation.");
      repairLoop.nextAction = validationDiagnostic
        ? validationDiagnostic.action
        : "Ouvrez les résultats de validation et corrigez manuellement les erreurs restantes.";
    }
    repairLoop.finishedAt = new Date().toISOString();
    project.status = pipeline.status;
    state.status = pipeline.testsPassed === true ? "completed" : "error";
    state.lastError = pipeline.testsPassed === true ? null : repairLoop.summary;
    state.currentPrompt = null;
    state.finishedAt = new Date().toISOString();
    finishTrackedOperation(operationId, pipeline.testsPassed === true ? "completed" : "failed", repairLoop.summary);
    persist();
    log({
      type: "feature_automatic_repair_finished",
      repository: project.repository,
      status: repairLoop.status,
      iterations: repairLoop.iterations.length,
      message: repairLoop.summary,
      action: repairLoop.nextAction,
      durationMs: Date.now() - startedAt
    });
  } catch (error) {
    const stopped = Boolean(runner && runner.stopRequested);
    const diagnosis = stopped
      ? explainFeatureRepairFailure("checkpoint", new Error("Automation stopped by user"))
      : explainFeatureRepairFailure(currentStage, error);
    if (activeRecord) {
      activeRecord.status = stopped ? "stopped" : "error";
      activeRecord.finishedAt = new Date().toISOString();
      appendFeatureRepairEvent(repairLoop, activeRecord, diagnosis);
    } else {
      appendFeatureRepairEvent(repairLoop, null, diagnosis);
    }
    repairLoop.status = stopped ? "stopped" : "error";
    repairLoop.error = diagnosis.message;
    repairLoop.summary = diagnosis.message;
    repairLoop.nextAction = diagnosis.action;
    repairLoop.failureCode = diagnosis.code;
    repairLoop.finishedAt = new Date().toISOString();
    state.status = stopped ? "stopped" : "error";
    state.lastError = diagnosis.message;
    state.currentPrompt = null;
    state.finishedAt = new Date().toISOString();
    finishTrackedOperation(operationId, stopped ? "interrupted" : "failed", diagnosis.message);
    if (pipeline.status !== "checks_passed") {
      pipeline.status = "checks_failed";
      pipeline.testsPassed = false;
      project.status = "checks_failed";
    }
    persist();
    log({
      type: stopped ? "feature_automatic_repair_stopped" : "feature_automatic_repair_error",
      repository: project.repository,
      stage: currentStage,
      code: diagnosis.code,
      message: diagnosis.message,
      action: diagnosis.action,
      status: repairLoop.status
    });
  }
}

app.post("/api/features/repair-loop", (req, res) => {
  const project = state.featureProject;
  const pipeline = project && project.pipeline;
  const maxIterations = Number(req.body && req.body.maxIterations);
  const blockers = collectFeatureRepairBlockers({
    automationBusy: ["running", "paused", "stopping"].includes(state.status) || Boolean(runnerPromise) || Boolean(state.activeOperation && state.activeOperation.status === "running"),
    projectAvailable: Boolean(project),
    pipeline,
    confirm: Boolean(req.body && req.body.confirm === true),
    browserReady: featureRepairBrowserReady(),
    maxIterations,
    workspaceExists: Boolean(project && project.workspacePath && fs.existsSync(project.workspacePath))
  });

  if (blockers.length) {
    recordFeatureRepairBlockers(project, pipeline, blockers);
    const message = blockers.map(item => item.message).join(" ");
    const badRequest = blockers.some(item => ["CONSENT_REQUIRED", "INVALID_ATTEMPT_LIMIT"].includes(item.code));
    return res.status(badRequest ? 400 : 409).json({ error: message, diagnostics: blockers });
  }

  const previous = pipeline.repairLoop || {};
  const previousAttempt = Array.isArray(previous.iterations) ? previous.iterations[previous.iterations.length - 1] : null;
  const resumeAction = ["interrupted", "stopped", "error"].includes(previous.status)
    ? getFeatureRepairResumeAction(previousAttempt) : "start";
  if (resumeAction === "manual_review") {
    return res.status(409).json({
      error: "Reprise bloquée : l'étape interrompue est ambiguë. Aucun patch ni prompt ne sera rejoué. Vérifiez le workspace et l'historique avant de démarrer une nouvelle tentative.",
      action: "manual_review",
      stage: previousAttempt && previousAttempt.stage
    });
  }
  const resumeExisting = resumeAction !== "start" && resumeAction !== "complete";
  pipeline.repairLoop = {
    status: "running",
    maxIterations,
    currentIteration: resumeExisting ? Number(previousAttempt.iteration) || 0 : 0,
    resumeAction,
    resumeIteration: resumeExisting ? Number(previousAttempt.iteration) || 0 : 0,
    iterations: resumeExisting ? previous.iterations : [],
    previousRuns: resumeExisting ? (previous.previousRuns || []) : archiveFeatureRepairRun(previous),
    diagnostics: resumeExisting ? (previous.diagnostics || []) : [],
    preflightHistory: previous.preflightHistory || [],
    startedAt: resumeExisting ? (previous.startedAt || new Date().toISOString()) : new Date().toISOString()
  };
  const operationId = startTrackedOperation(
    "Réparation automatique Feature Development",
    "preflight",
    "Prérequis validés. Préparation du diagnostic ChatGPT."
  );
  if (runner && typeof runner.beginRun === "function") runner.beginRun();
  state.status = "running";
  state.startedAt = new Date().toISOString();
  state.finishedAt = null;
  state.lastError = null;
  persist();
  log({
    type: "feature_automatic_repair_started",
    repository: project.repository,
    maxIterations,
    featureIds: pipeline.selectedFeatureIds || [],
    stage: "preflight",
    message: "Toutes les conditions préalables sont réunies. La réparation automatique démarre.",
    action: "Suivez les diagnostics étape par étape dans le tableau de bord."
  });

  trackBackgroundTask(executeFeatureAutomaticRepairLoop(maxIterations), operationId, "Feature Development repair");
  res.json(publicState());
});

app.post("/api/features/resume", (_req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Une opération est déjà en cours." });
  }
  const project = state.featureProject;
  const items = (state.queue || []).filter(item => ["feature", "feature_plan"].includes(item.kind));
  if (!project || !items.length) return res.status(409).json({ error: "Aucune file Feature Development à reprendre." });
  const blocked = items.filter(item => item.status === "needs_review");
  if (blocked.length) {
    return res.status(409).json({
      error: "Reprise automatique suspendue : " + blocked.map(item => item.label || item.id).join(", ") +
        " nécessite(nt) une vérification manuelle. Vérifiez la conversation puis réinitialisez uniquement les étapes dont le prompt n'a pas déjà été traité."
    });
  }
  const resumable = items.some(item => item.status === "interrupted" || item.status === "pending");
  if (!resumable) return res.status(409).json({ error: "Aucune étape interrompue ou en attente à reprendre." });
  if (!project.workspacePath || !fs.existsSync(project.workspacePath)) {
    return res.status(409).json({ error: "L'espace de travail local est introuvable. La reprise est bloquée pour protéger les modifications." });
  }
  if (!runner || state.browserStatus !== "ready") {
    return res.status(409).json({ error: "Reconnectez ChatGPT et sélectionnez la conversation utilisée par Feature Development avant la reprise." });
  }
  const operationId = startTrackedOperation(
    "Reprise Feature Development",
    "recovery_reconciliation",
    "Réconciliation des réponses ChatGPT, des commits et des validations avant de poursuivre."
  );
  const firstPending = state.queue.findIndex(item => item.status !== "completed");
  state.currentIndex = firstPending < 0 ? state.queue.length : firstPending;
  state.status = "running";
  state.startedAt = state.startedAt || new Date().toISOString();
  state.finishedAt = null;
  state.lastError = null;
  state.featureRecovery = null;
  runner.beginRun();
  persist();
  log({
    type: "feature_resume_started",
    repository: project.repository,
    currentIndex: state.currentIndex,
    resumableItems: items.filter(item => item.status === "interrupted").map(item => item.id)
  });
  trackBackgroundTask(runner.run(), operationId, "Feature Development resume");
  res.json(publicState());
});

app.post("/api/features/push", async (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the prompt runner before publishing feature changes." });
  }
  const project = state.featureProject;
  const pipeline = project && project.pipeline;
  if (!pipeline || !["checks_passed", "checks_skipped"].includes(pipeline.status)) {
    return res.status(409).json({ error: "Feature changes must pass validation, or receive the explicit no-tests override, before publishing." });
  }
  if (project.mode === "local_new" && !project.remoteUrl) {
    return res.status(409).json({ error: "Attach an empty GitHub repository as origin before publishing this new local project." });
  }
  const operationId = startTrackedOperation("Publication Feature Development", "git_push", "Vérification du dépôt et publication sur main.");
  try {
    const result = await commitAndPush({
      workspacePath: project.workspacePath, branch: project.branch,
      baseCommit: pipeline.baseCommit, changedFiles: pipeline.changedFiles,
      fileHashes: pipeline.fileHashes, testsPassed: pipeline.testsPassed === true,
      skipChecks: pipeline.status === "checks_skipped",
      allowInitialPush: project.mode === "local_new",
      confirmation: String(req.body && req.body.confirmation || "")
    });
    pipeline.status = "pushed";
    pipeline.push = result;
    project.status = "pushed";
    persist();
    log({ type: "feature_changes_pushed", repository: project.repository, branch: result.branch, commit: result.commit, files: result.files });
    finishTrackedOperation(operationId, "completed", "Commit poussé sur main. La vérification GitHub Actions peut démarrer.");
    res.json(publicState());
  } catch (error) {
    finishTrackedOperation(operationId, "failed", error.message);
    pipeline.pushError = error.message;
    persist();
    log({ type: "feature_push_error", message: error.message });
    res.status(400).json({ error: error.message });
  }
});




app.post("/api/features/workflow-status", async (req, res) => {
  const project = state.featureProject;
  const pipeline = project && project.pipeline;
  const pushedCommit = pipeline && pipeline.push && pipeline.push.commit;
  if (!project || !pipeline || pipeline.status !== "pushed" || !pushedCommit) {
    return res.status(409).json({ error: "Aucun commit Feature Development poussé à vérifier. Publiez d'abord les changements validés." });
  }
  if (operationBusy()) return res.status(409).json({ error: "Une autre opération est en cours. Réessayez après sa fin." });
  if (pipeline.workflowCheckBusy) return res.status(409).json({ error: "Une vérification GitHub Actions est déjà en cours pour ce commit." });
  const operationId = startTrackedOperation("Vérification GitHub Actions", "github_actions_check", "Lecture des workflows associés au commit poussé.");
  pipeline.workflowCheckBusy = true;
  pipeline.workflowCheckStartedAt = new Date().toISOString();
  persist();
  try {
    const status = await fetchGithubWorkflowStatus({
      repositoryUrl: project.remoteUrl || project.repoUrl || project.repository,
      commitSha: pushedCommit,
      event: "push",
      branch: project.branch || "main"
    });
    pipeline.workflowStatus = status;
    pipeline.workflowCheckError = null;
    pipeline.workflowCheckBusy = false;
    finishTrackedOperation(operationId, "completed", "État GitHub Actions actualisé.");
    persist();
    log({
      type: "feature_github_workflow_checked",
      repository: status.repository,
      commit: status.commit,
      status: status.status,
      message: status.message,
      workflows: status.runs.map(run => ({ id: run.id, name: run.name, status: run.status, conclusion: run.conclusion }))
    });
    res.json(publicState());
  } catch (error) {
    pipeline.workflowCheckError = error.message;
    pipeline.workflowCheckBusy = false;
    finishTrackedOperation(operationId, "failed", error.message);
    persist();
    log({
      type: "feature_github_workflow_check_error",
      repository: project.repository,
      commit: pushedCommit,
      message: error.message,
      action: "Vérifiez le remote GitHub et les permissions Actions."
    });
    res.status(502).json({ error: error.message });
  }
});

app.post("/api/analysis/prepare", async (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the current automation before preparing a new repository analysis." });
  }
  const input = req.body || {};
  const categories = Array.isArray(input.categories) ? input.categories : CATEGORIES;
  const operationId = startTrackedOperation("Analyse du dépôt", "repository_scan", "Clonage, inspection des fichiers et préparation du contexte d'analyse.");
  state.analysis = {
    status: "scanning",
    repoUrl: String(input.repoUrl || ""),
    branch: String(input.branch || ""),
    categories,
    findings: [],
    startedAt: new Date().toISOString()
  };
  persist();

  try {
    const result = await prepareRepositoryAnalysis({
      repoUrl: input.repoUrl,
      branch: input.branch,
      categories,
      workspaceBase: path.join(__dirname, "..", "workspaces")
    });
    const promptPath = path.join(DATA_DIR, "analysis-" + result.id + ".prompt.txt");
    fs.writeFileSync(promptPath, result.prompt, "utf8");

    state.analysis = {
      id: result.id,
      repository: result.repository,
      repoUrl: result.repoUrl,
      branch: result.branch,
      baseCommit: result.baseCommit,
      categories: result.categories,
      workspacePath: result.workspacePath,
      promptPath,
      summary: result.summary,
      indicators: result.indicators,
      findings: [],
      patchPipeline: null,
      categoryCoverage: [],
      reportSummary: "",
      status: "prepared",
      createdAt: new Date().toISOString()
    };
    persist();
    log({
      type: "repository_analysis_prepared",
      repository: result.repository,
      branch: result.branch,
      categories: result.categories,
      fileCount: result.summary.fileCount,
      heuristicCount: result.indicators.length
    });
    finishTrackedOperation(operationId, "completed", "Analyse du dépôt terminée.");
    res.json(publicState());
  } catch (error) {
    finishTrackedOperation(operationId, "failed", error.message);
    state.analysis = {
      ...(state.analysis || {}),
      status: "error",
      error: error.message,
      finishedAt: new Date().toISOString()
    };
    persist();
    log({ type: "repository_analysis_error", message: error.message });
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/analysis/queue", (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the current automation before replacing the queue." });
  }
  if (!state.analysis || state.analysis.status !== "prepared" || !state.analysis.promptPath) {
    return res.status(409).json({ error: "Prepare a repository analysis first." });
  }
  let prompt;
  try {
    prompt = fs.readFileSync(state.analysis.promptPath, "utf8");
  } catch {
    return res.status(500).json({ error: "The saved analysis prompt is unavailable. Prepare the analysis again." });
  }

  state.parallelRun = null;
  state.featureRecovery = null;
  state.queue = [{
    id: crypto.randomUUID(),
    kind: "analysis",
    label: "Repository audit: " + state.analysis.repository,
    text: prompt,
    status: "pending",
    response: "",
    error: null,
    attempts: 0,
    index: 0
  }];
  state.currentIndex = 0;
  state.completed = 0;
  state.currentPrompt = null;
  state.lastError = null;
  state.startedAt = null;
  state.finishedAt = null;
  state.status = "idle";
  state.analysis.status = "queued";
  persist();
  log({ type: "analysis_added_to_queue", repository: state.analysis.repository });
  res.json(publicState());
});

app.post("/api/analysis/fixes", (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the current automation before building a correction queue." });
  }
  if (!state.analysis || !Array.isArray(state.analysis.findings) || !state.analysis.workspacePath) {
    return res.status(409).json({ error: "Complete a repository analysis before creating correction tasks." });
  }

  const selectedIds = Array.isArray(req.body && req.body.findingIds) ? req.body.findingIds : [];
  const selected = state.analysis.findings.filter(finding => selectedIds.includes(finding.id));
  if (!selected.length) return res.status(400).json({ error: "Select at least one finding to correct." });

  state.parallelRun = null;
  state.featureRecovery = null;
  state.queue = selected.map((finding, index) => {
    const excerpt = readFileExcerpt(state.analysis.workspacePath, finding.file, finding.line);
    return {
      id: crypto.randomUUID(),
      kind: "fix",
      label: "[" + finding.severity.toUpperCase() + "] " + finding.title,
      findingId: finding.id,
      category: finding.category,
      severity: finding.severity,
      text: buildFixPrompt({
        repository: state.analysis.repository,
        branch: state.analysis.branch,
        finding,
        excerpt
      }),
      status: "pending",
      response: "",
      error: null,
      attempts: 0,
      index
    };
  });

  state.currentIndex = 0;
  state.completed = 0;
  state.currentPrompt = null;
  state.lastError = null;
  state.startedAt = null;
  state.finishedAt = null;
  state.status = "idle";
  state.analysis.status = "fixes_queued";
  persist();
  log({
    type: "analysis_fixes_queued",
    repository: state.analysis.repository,
    findingIds: selected.map(finding => finding.id)
  });
  res.json(publicState());
});



app.post("/api/fixes/apply", async (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the prompt runner before applying code patches." });
  }
  if (!state.analysis || !state.analysis.workspacePath || !state.analysis.baseCommit) {
    return res.status(409).json({ error: "Run a repository analysis first." });
  }
  const selectedIds = Array.isArray(req.body && req.body.itemIds) ? req.body.itemIds : [];
  const patchItems = state.queue.filter(item =>
    selectedIds.includes(item.id) &&
    item.kind === "fix" &&
    item.status === "completed" &&
    item.patchStatus === "ready" &&
    typeof item.patch === "string"
  );
  if (!patchItems.length) {
    return res.status(400).json({ error: "Select at least one completed correction with a valid unified patch." });
  }

  const operationId = startTrackedOperation("Application des corrections", "patch_application", "Vérification et application transactionnelle des patches sélectionnés.");
  try {
    const applied = await applyUnifiedPatches({
      workspacePath: state.analysis.workspacePath,
      patchItems,
      dataDir: DATA_DIR,
      baseCommit: state.analysis.baseCommit
    });
    const commands = detectValidationCommands(state.analysis.workspacePath);
    state.analysis.patchPipeline = {
      status: "applied",
      selectedItemIds: patchItems.map(item => item.id),
      patchPath: applied.patchPath,
      baseCommit: applied.baseCommit,
      changedFiles: applied.changedFiles,
      fileHashes: applied.fileHashes,
      appliedAt: new Date().toISOString(),
      availableChecks: commands,
      checkResults: [],
      testsPassed: null,
      push: null
    };
    state.analysis.status = "patch_applied";
    persist();
    log({
      type: "fix_patches_applied",
      repository: state.analysis.repository,
      findingIds: patchItems.map(item => item.findingId),
      files: applied.changedFiles
    });
    finishTrackedOperation(operationId, "completed", "Les patches de correction ont été appliqués.");
    res.json(publicState());
  } catch (error) {
    finishTrackedOperation(operationId, "failed", error.message);
    log({ type: "fix_patch_apply_error", message: error.message });
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/fixes/checks", async (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the prompt runner before running project checks." });
  }
  const pipeline = state.analysis && state.analysis.patchPipeline;
  if (!pipeline || !["applied", "checks_failed"].includes(pipeline.status)) {
    return res.status(409).json({ error: "Apply one or more correction patches first." });
  }
  if (!req.body || req.body.confirm !== true) {
    return res.status(400).json({ error: "Explicit confirmation is required before executing repository-defined test scripts." });
  }

  const commands = detectValidationCommands(state.analysis.workspacePath);
  if (!commands.some(command => !command.unavailable)) {
    if (req.body.skipNoChecks === true && req.body.confirmation === "I ACCEPT NO AUTOMATED TESTS") {
      pipeline.availableChecks = [];
      pipeline.checkResults = [];
      pipeline.testsPassed = false;
      pipeline.testsSkippedConfirmed = true;
      pipeline.status = "checks_skipped";
      pipeline.testsFinishedAt = new Date().toISOString();
      state.analysis.status = "checks_skipped";
      persist();
      log({ type: "fix_validation_skipped", reason: "No supported automated checks were detected; user explicitly accepted this." });
      return res.json(publicState());
    }
    return res.status(400).json({ error: "No supported automated test command was detected. Explicitly acknowledge this before publishing without automated checks." });
  }
  const approvedIds = commands.filter(command => !command.unavailable).map(command => command.id);
  const operationId = startTrackedOperation("Validation des corrections", "validation_start", "Exécution des commandes de validation autorisées.");
  try {
    const result = await runValidationCommands({
      workspacePath: state.analysis.workspacePath,
      commands,
      approvedIds,
      onProgress: event => updateTrackedOperation(operationId, event.stage, event.message, {
        currentCommand: event.label || null,
        elapsedMs: event.elapsedMs || 0
      })
    });
    pipeline.approvedCheckIds = approvedIds;
    pipeline.availableChecks = commands;
    pipeline.checkResults = result.results;
    pipeline.testsPassed = result.passed;
    pipeline.testsFinishedAt = result.finishedAt;
    pipeline.status = result.passed ? "checks_passed" : "checks_failed";
    state.analysis.status = pipeline.status;
    persist();
    log({
      type: "fix_validation_finished",
      passed: result.passed,
      checks: result.results.map(item => ({ id: item.id, status: item.status }))
    });
    finishTrackedOperation(operationId, result.passed ? "completed" : "failed",
      result.passed ? "Toutes les vérifications autorisées sont réussies." : "Certaines vérifications ont échoué.");
    res.json(publicState());
  } catch (error) {
    finishTrackedOperation(operationId, "failed", error.message);
    pipeline.status = "checks_failed";
    pipeline.testsPassed = false;
    pipeline.checkError = error.message;
    state.analysis.status = "checks_failed";
    persist();
    log({ type: "fix_validation_error", message: error.message });
    res.status(400).json({ error: error.message });
  }
});



async function executeAutomaticRepairLoop(maxIterations) {
  const pipeline = state.analysis.patchPipeline;
  const repairLoop = pipeline.repairLoop;
  const commands = pipeline.availableChecks || [];
  const approvedIds = pipeline.approvedCheckIds || [];
  const startedAt = Date.now();
  const operationId = state.activeOperation && state.activeOperation.id;

  try {
    if (!approvedIds.length || !commands.some(command => approvedIds.includes(command.id))) {
      throw new Error("No previously authorized validation commands are available for automatic repair.");
    }

    for (let iteration = 1; iteration <= maxIterations; iteration++) {
      await runner.checkpoint();
      repairLoop.currentIteration = iteration;
      state.currentPrompt = "Automatic repair " + iteration + "/" + maxIterations;
      persist();

      const prompt = buildRepairPrompt({
        repository: state.analysis.repository,
        branch: state.analysis.branch,
        iteration,
        maxIterations,
        changedFiles: pipeline.changedFiles,
        failedChecks: pipeline.checkResults
      });
      log({ type: "automatic_repair_requested", iteration, maxIterations, failedChecks: (pipeline.checkResults || []).filter(check => check.status !== "passed").map(check => check.id) });

      const response = await runner.generateRepairResponse(prompt);
      const record = {
        iteration,
        status: "response_received",
        response: String(response || "").slice(0, 40000),
        requestedAt: new Date().toISOString()
      };
      repairLoop.iterations.push(record);
      persist();
      await runner.checkpoint();

      const applied = await applyRepairPatch({
        workspacePath: state.analysis.workspacePath,
        dataDir: DATA_DIR,
        baseCommit: pipeline.baseCommit,
        changedFiles: pipeline.changedFiles,
        fileHashes: pipeline.fileHashes,
        response
      });
      pipeline.changedFiles = applied.changedFiles;
      pipeline.fileHashes = applied.fileHashes;
      record.status = "patch_applied";
      record.patchFiles = applied.patchFiles;
      record.changedFiles = applied.changedFiles;
      record.appliedAt = new Date().toISOString();
      persist();
      log({ type: "automatic_repair_patch_applied", iteration, files: applied.patchFiles });
      await runner.checkpoint();

      // Reuse only the commands explicitly approved before the loop. A patch cannot add a new script
      // and cause Auto Developer to execute it automatically.
      const result = await runValidationCommands({
        workspacePath: state.analysis.workspacePath,
        commands,
        approvedIds,
        onProgress: event => updateTrackedOperation(operationId, event.stage, event.message, {
          currentCommand: event.label || null,
          elapsedMs: event.elapsedMs || 0
        })
      });
      pipeline.checkResults = result.results;
      pipeline.testsPassed = result.passed;
      pipeline.testsFinishedAt = result.finishedAt;
      pipeline.status = result.passed ? "checks_passed" : "checks_failed";
      state.analysis.status = pipeline.status;
      record.validation = result.results;
      record.testsPassed = result.passed;
      record.validatedAt = result.finishedAt;
      record.status = result.passed ? "tests_passed" : "tests_failed";
      persist();
      log({
        type: "automatic_repair_validation",
        iteration,
        passed: result.passed,
        checks: result.results.map(check => ({ id: check.id, status: check.status }))
      });
      await runner.checkpoint();

      if (result.passed) break;
    }

    repairLoop.status = pipeline.testsPassed === true ? "completed" : "exhausted";
    repairLoop.summary = pipeline.testsPassed === true
      ? "All previously authorized checks passed after automatic repair."
      : "The configured repair attempts were used. Review the latest test output and patch history.";
    repairLoop.finishedAt = new Date().toISOString();
    state.analysis.status = pipeline.status;
    state.status = pipeline.testsPassed === true ? "completed" : "error";
    state.lastError = pipeline.testsPassed === true ? null : repairLoop.summary;
    state.currentPrompt = null;
    state.finishedAt = new Date().toISOString();
    finishTrackedOperation(operationId, pipeline.testsPassed === true ? "completed" : "failed", repairLoop.summary);
    persist();
    log({
      type: "automatic_repair_finished",
      status: repairLoop.status,
      iterations: repairLoop.iterations.length,
      durationMs: Date.now() - startedAt
    });
  } catch (error) {
    repairLoop.status = runner && runner.stopRequested ? "stopped" : "error";
    repairLoop.error = error.message;
    repairLoop.finishedAt = new Date().toISOString();
    state.status = runner && runner.stopRequested ? "stopped" : "error";
    state.lastError = error.message;
    state.currentPrompt = null;
    state.finishedAt = new Date().toISOString();
    finishTrackedOperation(operationId, runner && runner.stopRequested ? "interrupted" : "failed", error.message);
    if (pipeline.status !== "checks_passed") {
      pipeline.status = "checks_failed";
      pipeline.testsPassed = false;
      state.analysis.status = "checks_failed";
    }
    persist();
    log({ type: "automatic_repair_error", message: error.message, status: repairLoop.status });
  }
}

app.post("/api/fixes/repair-loop", (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the current automation before starting automatic repair." });
  }
  const pipeline = state.analysis && state.analysis.patchPipeline;
  if (!pipeline || pipeline.status !== "checks_failed" || pipeline.testsPassed !== false) {
    return res.status(409).json({ error: "Automatic repair is available only after an authorized validation run has failed." });
  }
  if (!req.body || req.body.confirm !== true) {
    return res.status(400).json({ error: "Explicit confirmation is required before sending test output to ChatGPT and applying repair patches." });
  }
  if (!runner || state.browserStatus !== "ready") {
    return res.status(409).json({ error: "Open ChatGPT, sign in, and select the conversation before starting automatic repair." });
  }
  const maxIterations = Number(req.body.maxIterations);
  if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 3) {
    return res.status(400).json({ error: "Choose between 1 and 3 automatic repair attempts." });
  }

  pipeline.repairLoop = {
    status: "running",
    maxIterations,
    currentIteration: 0,
    iterations: [],
    startedAt: new Date().toISOString()
  };
  const operationId = startTrackedOperation("Réparation automatique", "preflight", "Préparation de la réparation de l'analyse du dépôt.");
  if (runner && typeof runner.beginRun === "function") runner.beginRun();
  state.status = "running";
  state.startedAt = new Date().toISOString();
  state.finishedAt = null;
  state.lastError = null;
  persist();
  log({ type: "automatic_repair_started", maxIterations, repository: state.analysis.repository });

  trackBackgroundTask(executeAutomaticRepairLoop(maxIterations), operationId, "Repository repair");
  res.json(publicState());
});

app.post("/api/fixes/push", async (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the prompt runner before publishing changes." });
  }
  const pipeline = state.analysis && state.analysis.patchPipeline;
  if (!pipeline || !((pipeline.status === "checks_passed" && pipeline.testsPassed === true) || (pipeline.status === "checks_skipped" && pipeline.testsSkippedConfirmed === true))) {
    return res.status(409).json({ error: "All selected project checks must pass before publishing." });
  }

  const operationId = startTrackedOperation("Publication des corrections", "git_push", "Vérification de la branche distante et publication des corrections.");
  try {
    const result = await commitAndPush({
      workspacePath: state.analysis.workspacePath,
      branch: state.analysis.branch,
      baseCommit: pipeline.baseCommit,
      changedFiles: pipeline.changedFiles,
      fileHashes: pipeline.fileHashes,
      testsPassed: pipeline.testsPassed,
      skipChecks: pipeline.testsSkippedConfirmed === true,
      confirmation: String(req.body && req.body.confirmation || "")
    });
    pipeline.status = "pushed";
    pipeline.push = result;
    state.analysis.status = "pushed";
    persist();
    log({
      type: "fixes_pushed",
      repository: state.analysis.repository,
      branch: result.branch,
      commit: result.commit,
      files: result.files
    });
    finishTrackedOperation(operationId, "completed", "Les corrections validées ont été poussées.");
    res.json(publicState());
  } catch (error) {
    finishTrackedOperation(operationId, "failed", error.message);
    pipeline.pushError = error.message;
    persist();
    log({ type: "fix_push_error", message: error.message });
    res.status(400).json({ error: error.message });
  }
});

app.get("/api/history", (_req, res) => {
  if (!fs.existsSync(HISTORY_FILE)) return res.json([]);
  const rows = fs.readFileSync(HISTORY_FILE, "utf8").split(/\r?\n/).filter(Boolean);
  const history = rows.slice(-300).reverse().map(line => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
  res.json(history);
});

app.post("/api/history/clear", (_req, res) => {
  try {
    fs.writeFileSync(HISTORY_FILE, "", { encoding: "utf8", flag: "w" });
    res.json({ cleared: true });
  } catch (error) {
    log({ type: "audit_history_clear_error", message: error.message });
    res.status(500).json({ error: "Could not clear the audit history: " + error.message });
  }
});

app.post("/api/diagnostics/chatgpt/clear", (_req, res) => {
  try {
    // Remove existing diagnostic rows from the shared JSONL file while preserving
    // every unrelated AUDIT TRAIL entry and the task queue.
    const diagnosticTypes = new Set([
      "debug_operation",
      "response_debug_baseline", "response_debug_snapshot", "response_debug_timeout",
      "response_marker_observed", "response_detected", "prompt_submitted",
      "prompt_submission_cleared", "browser_disconnected", "browser_attached",
      "browser_tab_selected", "runner_error", "prompt_error",
      "browser_extension_connected", "browser_ready", "browser_extension_tab_selected",
      "prompt_submission_checkpointed"
    ]);
    const existingRows = fs.existsSync(HISTORY_FILE)
      ? fs.readFileSync(HISTORY_FILE, "utf8").split(/\r?\n/).filter(Boolean)
      : [];
    const retainedRows = [];
    let removedCount = 0;
    for (const row of existingRows) {
      try {
        const event = JSON.parse(row);
        if (event && diagnosticTypes.has(event.type)) {
          removedCount += 1;
          continue;
        }
      } catch {
        // Preserve malformed/unclassified rows rather than risking audit data loss.
      }
      retainedRows.push(row);
    }
    const temporaryHistory = HISTORY_FILE + ".clear.tmp";
    fs.writeFileSync(temporaryHistory, retainedRows.length ? retainedRows.join("\n") + "\n" : "", "utf8");
    fs.renameSync(temporaryHistory, HISTORY_FILE);

    const clearedAt = markChatgptDebugClearedAt();
    log({ type: "chatgpt_debug_cleared", clearedAt, removedCount });
    res.json({
      cleared: true,
      clearedAt,
      removedCount,
      auditTrailPreserved: true,
      message: "ChatGPT debug cleared: " + removedCount + " diagnostic records removed. The AUDIT TRAIL and task queue were preserved."
    });
  } catch (error) {
    res.status(500).json({ error: "Unable to clear ChatGPT diagnostics: " + error.message });
  }
});

app.get("/api/diagnostics/chatgpt", (req, res) => {
  try {
    const rows = fs.existsSync(HISTORY_FILE)
      ? fs.readFileSync(HISTORY_FILE, "utf8").split(/\r?\n/).filter(Boolean)
      : [];
    const relevantTypes = new Set([
      "response_debug_baseline", "response_debug_snapshot", "response_debug_timeout", "response_marker_observed",
      "response_detected", "prompt_submitted", "prompt_submission_cleared",
      "browser_disconnected", "browser_attached", "browser_tab_selected",
      "runner_error", "prompt_error", "browser_extension_connected", "browser_ready",
      "browser_extension_tab_selected", "prompt_submission_checkpointed"
    ]);
    const full = req.query.full === "1";
    const clearedAt = readChatgptDebugClearedAt();
    const clearedAtMs = clearedAt ? Date.parse(clearedAt) : 0;
    const parsedEvents = rows.slice(full ? 0 : -1500).reverse().map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(event => event && (!clearedAtMs || Date.parse(event.at || 0) >= clearedAtMs));
    const allOperations = parsedEvents.filter(event => event.type === "debug_operation");
    const allDiagnosticEvents = parsedEvents.filter(event => relevantTypes.has(event.type));
    const operations = full ? allOperations : allOperations.slice(0, 240);
    const events = full ? allDiagnosticEvents : allDiagnosticEvents.slice(0, 100);
    const current = state.queue.find(item => ["running", "interrupted", "error"].includes(item.status)) ||
      state.queue[Math.max(0, Math.min(state.currentIndex, state.queue.length - 1))] || null;
    const execution = current && current.execution || {};
    res.json({
      capturedAt: new Date().toISOString(),
      debugClearedAt: clearedAt,
      exportMode: full ? "full" : "recent",
      diagnosticEventCount: events.length,
      appStatus: state.status,
      browserStatus: state.browserStatus,
      browserMode: state.browserMode,
      lastError: state.lastError,
      operationCount: operations.length,
      operations,
      task: current ? {
        id: current.id,
        label: current.label || current.kind || "Instruction",
        status: current.status,
        attempts: current.attempts || 0,
        phase: execution.phase || null,
        completionMarker: execution.completionMarker || null,
        submittedAt: execution.submittedAt || null,
        responseReceivedAt: execution.responseReceivedAt || null,
        responseLength: typeof current.response === "string" ? current.response.length : 0,
        error: current.error || null
      } : null,
      events
    });
  } catch (error) {
    res.status(500).json({ error: "Unable to read ChatGPT diagnostics: " + error.message });
  }
});

app.post("/api/queue", (req, res) => {
  const prompts = req.body && req.body.prompts;
  if (!Array.isArray(prompts) || prompts.length === 0 || prompts.length > 200) {
    return res.status(400).json({ error: "Provide between 1 and 200 prompts." });
  }
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the current run before replacing the queue." });
  }

  const clean = prompts.map((value, index) => {
    const raw = typeof value === "string" ? value : value && value.text || "";
    const text = String(raw).trim();
    return {
      id: crypto.randomUUID(),
      text,
      status: "pending",
      response: "",
      error: null,
      attempts: 0,
      index
    };
  }).filter(item => item.text);

  if (!clean.length) return res.status(400).json({ error: "The queue contains no non-empty prompts." });
  if (clean.some(item => item.text.length > 30000)) {
    return res.status(400).json({ error: "Each prompt must contain at most 30,000 characters." });
  }

  state.queue = clean;
  state.parallelRun = null;
  state.featureRecovery = null;
  state.currentIndex = 0;
  state.completed = 0;
  state.currentPrompt = null;
  state.lastError = null;
  state.startedAt = null;
  state.finishedAt = null;
  state.status = "idle";
  persist();
  log({ type: "queue_loaded", count: clean.length });
  res.json(publicState());
});

app.post("/api/settings", (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Pause or stop before changing settings." });
  }
  const settings = req.body || {};
  state.settings = {
    responseTimeoutMs: clamp(settings.responseTimeoutMs, 30000, 1800000, state.settings.responseTimeoutMs),
    stableChecks: clamp(settings.stableChecks, 2, 10, state.settings.stableChecks),
    stableIntervalMs: clamp(settings.stableIntervalMs, 500, 5000, state.settings.stableIntervalMs),
    betweenPromptsMs: clamp(settings.betweenPromptsMs, 0, 60000, state.settings.betweenPromptsMs)
  };
  persist();
  log({ type: "settings_updated", settings: state.settings });
  res.json(publicState());
});

app.post("/api/browser/extension/connect", async (req, res) => {
  if (operationBusy()) return res.status(409).json({ error: "Une autre opération est en cours. Terminez-la avant de changer la connexion navigateur." });
  if (runnerPromise) return res.status(409).json({ error: "A browser connection is already being changed." });
  if (runner && (runner.context || runner.browser)) return res.status(409).json({ error: "Disconnect the current browser session before connecting another profile." });

  if (!runner) runner = new AutomationRunner({ state, persist, log, onFeaturePushed: verifyFeatureGithubPush });
  state.browserStatus = "opening";
  state.browserMode = null;
  state.lastError = null;
  persist();
  runnerPromise = runner.openBrowserExtension(req.body && req.body.channel, req.body && req.body.profileDirectory);
  try {
    const tabs = await runnerPromise;
    state.browserStatus = "selecting";
    state.browserMode = "extension";
    persist();
    res.json({ state: publicState(), tabs });
  } catch (error) {
    await runner.closeBrowser().catch(() => {});
    state.browserStatus = "error";
    state.browserMode = null;
    state.lastError = error.message;
    persist();
    log({ type: "browser_extension_error", message: error.message });
    res.status(400).json({ error: error.message });
  } finally { runnerPromise = null; }
});

app.post("/api/browser/extension/select", async (req, res) => {
  if (operationBusy()) return res.status(409).json({ error: "Une autre opération est en cours. Terminez-la avant de changer la connexion navigateur." });
  if (runnerPromise) return res.status(409).json({ error: "A browser connection is already being changed." });
  if (!runner || state.browserMode !== "extension" || state.browserStatus !== "selecting") {
    return res.status(409).json({ error: "Connect through the Playwright Extension and share tabs first." });
  }
  const contextIndex = Number(req.body && req.body.contextIndex);
  const pageIndex = Number(req.body && req.body.pageIndex);
  if (!Number.isInteger(contextIndex) || !Number.isInteger(pageIndex)) return res.status(400).json({ error: "Select one of the shared browser tabs." });

  runnerPromise = runner.selectConnectedBrowserTab(contextIndex, pageIndex);
  try {
    const selected = await runnerPromise;
    state.browserStatus = "ready";
    state.browserMode = "extension";
    state.lastBrowserTab = {
      mode: "extension",
      channel: req.body && req.body.channel === "msedge" ? "msedge" : "chrome",
      contextIndex,
      pageIndex,
      title: selected.title || "",
      url: selected.url || ""
    };
    persist();
    res.json(publicState());
  } catch (error) {
    state.browserStatus = "selecting";
    state.browserMode = "extension";
    state.lastError = error.message;
    persist();
    res.status(400).json({ error: error.message });
  } finally { runnerPromise = null; }
});

app.post("/api/browser/tabs", async (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the active queue before changing browser connections." });
  }
  if (runnerPromise) return res.status(409).json({ error: "A browser connection is already being changed." });

  const discoveryRunner = new AutomationRunner({ state, persist, log, onFeaturePushed: verifyFeatureGithubPush });
  const discovery = discoveryRunner.listBrowserTabs(req.body && req.body.endpoint);
  runnerPromise = discovery;
  try {
    const tabs = await discovery;
    log({ type: "browser_tabs_discovered", count: tabs.length });
    res.json({ tabs });
  } catch (error) {
    log({ type: "browser_tabs_error", message: error.message });
    res.status(400).json({ error: error.message });
  } finally {
    if (runnerPromise === discovery) runnerPromise = null;
  }
});

app.post("/api/browser/attach", async (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the active queue before changing browser connections." });
  }
  if (runnerPromise) return res.status(409).json({ error: "A browser connection is already being changed." });
  if (runner && runner.context) {
    return res.status(409).json({ error: "Disconnect the current browser session before connecting to another tab." });
  }

  const body = req.body || {};
  const contextIndex = Number(body.contextIndex);
  const pageIndex = Number(body.pageIndex);
  if (!Number.isInteger(contextIndex) || !Number.isInteger(pageIndex)) {
    return res.status(400).json({ error: "Find the open tabs and select one before connecting." });
  }

  if (!runner) runner = new AutomationRunner({ state, persist, log, onFeaturePushed: verifyFeatureGithubPush });
  state.browserStatus = "opening";
  state.browserMode = null;
  state.lastError = null;
  persist();

  runnerPromise = runner.attachBrowser(body.endpoint, contextIndex, pageIndex);
  try {
    const selected = await runnerPromise;
    state.browserStatus = "ready";
    state.browserMode = "attached";
    state.browserHeadless = false;
    state.lastBrowserTab = {
      mode: "cdp",
      endpoint: body.endpoint,
      contextIndex,
      pageIndex,
      title: selected.title || "",
      url: selected.url || ""
    };
    persist();
    log({ type: "browser_connected", mode: "attached" });
    res.json(publicState());
  } catch (error) {
    await runner.closeBrowser().catch(() => {});
    state.browserStatus = "error";
    state.browserMode = null;
    state.lastError = error.message;
    persist();
    log({ type: "browser_attach_error", message: error.message });
    res.status(400).json({ error: error.message });
  } finally {
    runnerPromise = null;
  }
});

app.post("/api/browser/open", async (_req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the active queue before opening another browser session." });
  }
  if (runnerPromise) return res.status(409).json({ error: "The browser is already being opened." });

  if (!runner) runner = new AutomationRunner({ state, persist, log, onFeaturePushed: verifyFeatureGithubPush });
  state.browserStatus = "opening";
  state.lastError = null;
  persist();

  runnerPromise = runner.openBrowser();
  try {
    await runnerPromise;
    state.browserStatus = "ready";
    state.browserMode = "managed";
    state.browserHeadless = false;
    persist();
    log({ type: "browser_connected", mode: "managed", headless: false });
    res.json(publicState());
  } catch (error) {
    await runner.closeBrowser().catch(() => {});
    state.browserStatus = "error";
    state.browserMode = null;
    state.lastError = error.message;
    persist();
    log({ type: "browser_error", message: error.message });
    res.status(500).json({ error: error.message });
  } finally {
    runnerPromise = null;
  }
});


app.post("/api/browser/managed/tabs", async (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the active execution before preparing managed headless conversations." });
  }
  if (runnerPromise) return res.status(409).json({ error: "A browser connection is already being changed." });

  const count = Number(req.body && req.body.count);
  if (!Number.isInteger(count) || count < 2 || count > 8) {
    return res.status(400).json({ error: "Choose between 2 and 8 headless ChatGPT conversations." });
  }
  if (runner && runner.connectionMode && runner.connectionMode !== "managed") {
    return res.status(409).json({ error: "Disconnect the external Chrome/Edge session before using the isolated headless profile." });
  }

  if (!runner) runner = new AutomationRunner({ state, persist, log, onFeaturePushed: verifyFeatureGithubPush });
  state.browserStatus = "opening";
  state.lastError = null;
  persist();

  const preparation = (async () => {
    await runner.openHeadlessBrowser();
    return runner.createManagedChatTabs(count);
  })();
  runnerPromise = preparation;
  try {
    const tabs = await preparation;
    state.browserStatus = "ready";
    state.browserMode = "managed";
    state.browserHeadless = true;
    state.lastError = null;
    persist();
    log({ type: "managed_headless_tabs_ready", count: tabs.length });
    res.json({ tabs, state: publicState() });
  } catch (error) {
    await runner.closeBrowser().catch(() => {});
    state.browserStatus = "error";
    state.browserMode = null;
    state.browserHeadless = false;
    state.lastError = error.message;
    persist();
    log({ type: "managed_headless_tabs_error", message: error.message });
    res.status(400).json({ error: error.message });
  } finally {
    if (runnerPromise === preparation) runnerPromise = null;
  }
});

app.post("/api/browser/close", async (_req, res) => {
  if (operationBusy()) return res.status(409).json({ error: "Une autre opération est en cours. Arrêtez-la avant de fermer ChatGPT." });
  const closing = runner ? runner.closeBrowser() : Promise.resolve();
  runnerPromise = closing;
  try {
    await closing;
    state.browserStatus = "closed";
    state.browserMode = null;
    state.browserHeadless = false;
    persist();
    log({ type: "browser_closed" });
    res.json(publicState());
  } catch (error) {
    state.browserStatus = "error";
    state.lastError = error.message;
    persist();
    res.status(500).json({ error: error.message });
  } finally {
    if (runnerPromise === closing) runnerPromise = null;
  }
});


function findConnectedChatPage(browser, expectedUrl) {
  const normalizedExpected = normalizeChatConversationUrl(expectedUrl);
  if (!normalizedExpected) throw new Error("L'URL mémorisée de cette conversation ChatGPT est invalide.");
  const matches = [];
  const contexts = browser.contexts();
  for (let contextIndex = 0; contextIndex < contexts.length; contextIndex++) {
    const pages = contexts[contextIndex].pages();
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
      const page = pages[pageIndex];
      if (!page || page.isClosed()) continue;
      if (normalizeChatConversationUrl(page.url()) === normalizedExpected) matches.push({ context: contexts[contextIndex], page, contextIndex, pageIndex });
    }
  }
  if (!matches.length) throw new Error("La conversation " + expectedUrl + " n'est plus partagée ou ouverte. Reconnectez son onglet avant de reprendre.");
  if (matches.length > 1) throw new Error("Plusieurs onglets correspondent à " + expectedUrl + ". Fermez les doublons avant de reprendre pour éviter de mélanger les réponses.");
  return matches[0];
}

function createParallelWorkerRuntime(parallelRun, record, operationId, selectedPage) {
  const sourceItems = record.itemIds.map(id => state.queue.find(item => String(item.id) === String(id)));
  if (sourceItems.some(item => !item)) throw new Error("Une commande de la file parallèle a disparu. Rechargez la file avant de reprendre.");
  const workerQueue = sourceItems.map(item => ({ ...item, kind: "parallel" }));
  const workerState = {
    status: "running", browserStatus: "ready",
    settings: { ...DEFAULT_SETTINGS, ...(state.settings || {}) },
    queue: workerQueue,
    currentIndex: Math.max(0, Math.min(Number(record.currentIndex) || 0, workerQueue.length)),
    completed: workerQueue.filter(item => item.status === "completed").length,
    currentPrompt: record.currentPrompt || null, lastError: null,
    startedAt: record.startedAt || new Date().toISOString(), finishedAt: null,
    activeOperation: {
      id: operationId, label: "Conversation parallèle " + (record.tab.title || record.id),
      status: "running", stage: "parallel_worker", message: "Préparation de la conversation."
    }
  };
  const persistWorker = () => {
    if (!state.parallelRun || state.parallelRun.id !== parallelRun.id) return;
    record.status = workerState.status;
    record.currentIndex = workerState.currentIndex;
    record.completed = workerState.queue.filter(item => item.status === "completed").length;
    record.currentPrompt = workerState.currentPrompt || null;
    record.lastError = workerState.lastError || null;
    if (worker.page && !worker.page.isClosed()) {
      refreshParallelWorkerConversationUrl(record, worker.page.url());
    }
    record.startedAt = record.startedAt || workerState.startedAt;
    record.finishedAt = workerState.finishedAt || null;
    for (const task of workerState.queue) {
      const source = state.queue.find(item => String(item.id) === String(task.id));
      if (!source) continue;
      source.status = task.status;
      source.response = task.response || "";
      source.error = task.error || null;
      source.attempts = Number(task.attempts) || 0;
      source.parallelWorkerId = record.id;
      source.parallelTabTitle = record.tab.title || "ChatGPT";
      if (task.execution) source.execution = { ...task.execution };
      else delete source.execution;
    }
    const progress = getParallelRunProgress(state.parallelRun, state.queue);
    state.parallelRun.completed = progress.completed;
    state.parallelRun.failed = progress.failed;
    state.completed = state.parallelRun.completed;
    const nextIndex = state.queue.findIndex(item => item.status !== "completed");
    state.currentIndex = nextIndex < 0 ? state.queue.length : nextIndex;
    const activeWorkers = state.parallelRun.workers.filter(worker => ["starting", "running"].includes(worker.status));
    state.currentPrompt = activeWorkers.map(worker => (worker.tab.title || worker.id) + " : " + (worker.currentPrompt || "en attente")).join(" · ") || null;
    if (state.activeOperation && state.activeOperation.status === "running") {
      state.activeOperation.stage = "parallel_worker";
      state.activeOperation.message = record.tab.title + " · " +
        (workerState.activeOperation && workerState.activeOperation.message || workerState.currentPrompt || workerState.status);
      state.activeOperation.lastProgressAt = new Date().toISOString();
    }
    persist();
  };
  const worker = new AutomationRunner({
    state: workerState, persist: persistWorker,
    log: event => log({ ...event, parallelRunId: parallelRun.id, workerId: record.id }),
    browserType: runner.browserType
  });
  worker.browser = runner.browser;
  worker.context = selectedPage.context;
  worker.page = selectedPage.page;
  worker.connectionMode = runner.connectionMode;
  worker.browserEndpoint = runner.browserEndpoint;
  worker.browserReady = true;
  worker.configureContext(worker.context, worker.page);
  record.status = "running";
  record.lastError = null;
  record.finishedAt = null;
  return { record, worker, workerState };
}

async function executeParallelRun(parallelRunId, operationId, runtimes) {
  try {
    const outcomes = await Promise.allSettled(runtimes.map(runtime => runtime.worker.run()));
    for (let index = 0; index < outcomes.length; index++) {
      const outcome = outcomes[index];
      if (outcome.status !== "rejected") continue;
      runtimes[index].record.status = "error";
      runtimes[index].record.lastError = outcome.reason && outcome.reason.message || String(outcome.reason);
    }
    if (!state.parallelRun || state.parallelRun.id !== parallelRunId) return;
    const statuses = state.parallelRun.workers.map(worker => worker.status);
    const failed = statuses.some(status => status === "error" || status === "needs_review");
    const stopped = statuses.some(status => status === "stopped" || status === "interrupted");
    const finalStatus = failed ? "error" : stopped ? "stopped" : "completed";
    const runItems = getParallelRunItems(state.parallelRun, state.queue);
    const failedItems = runItems.filter(item => ["error", "needs_review"].includes(item.status));
    const progress = getParallelRunProgress(state.parallelRun, state.queue);
    transitionParallelRun(state.parallelRun, finalStatus, new Date().toISOString());
    state.parallelRun.completed = progress.completed;
    state.parallelRun.failed = progress.failed;
    state.status = finalStatus;
    state.completed = state.parallelRun.completed;
    const nextIndex = state.queue.findIndex(item => item.status !== "completed");
    state.currentIndex = nextIndex < 0 ? state.queue.length : nextIndex;
    state.currentPrompt = null;
    state.finishedAt = state.parallelRun.finishedAt;
    state.lastError = failedItems.length ? failedItems.map(item => item.error || item.id).join(" · ").slice(0, 3000)
      : finalStatus === "stopped" ? "Exécution parallèle arrêtée par l'utilisateur." : null;
    const message = finalStatus === "completed" ? "Toutes les commandes des conversations sélectionnées ont été traitées."
      : finalStatus === "stopped" ? "Exécution parallèle arrêtée. Les commandes interrompues restent disponibles pour reprise."
      : "Une ou plusieurs conversations ont rencontré une erreur. Consultez chaque worker avant de relancer.";
    finishTrackedOperation(operationId, finalStatus === "completed" ? "completed" : finalStatus === "stopped" ? "interrupted" : "failed", message);
    persist();
    log({ type: "parallel_queue_finished", parallelRunId, status: finalStatus, workers: state.parallelRun.workers.map(worker => ({
      id: worker.id, status: worker.status, completed: worker.completed, lastError: worker.lastError
    })), completed: state.parallelRun.completed, failed: state.parallelRun.failed });
  } finally {
    if (parallelRuntime && parallelRuntime.id === parallelRunId) parallelRuntime = null;
  }
}

app.post("/api/parallel/start", async (req, res) => {
  if (operationBusy()) return res.status(409).json({ error: "Une autre opération est en cours. Terminez-la avant de lancer une file parallèle." });
  if (!isRunnerConnected(runner)) {
    return res.status(409).json({ error: "Connectez un navigateur externe ou créez des conversations dans le navigateur intégré headless avant de lancer Multi-Tab." });
  }
  if (state.parallelRun && ["interrupted", "stopped", "error"].includes(state.parallelRun.status)) {
    const integrity = getParallelRunIntegrity(state.parallelRun, state.queue);
    if (!integrity.valid) {
      return res.status(409).json({ error: "L'exécution parallèle précédente référence des commandes absentes ou dupliquées. Rechargez une nouvelle file pour repartir sur un état cohérent." });
    }
    if (getParallelRunItems(state.parallelRun, state.queue).some(item => item.status !== "completed")) {
      return res.status(409).json({ error: "Une exécution parallèle inachevée existe déjà. Reprenez-la ou réinitialisez ses commandes en échec avant de lancer une nouvelle exécution." });
    }
  }
  const requestedTabs = req.body && req.body.tabs;
  if (!Array.isArray(requestedTabs)) return res.status(400).json({ error: "Sélectionnez les conversations ChatGPT à utiliser en parallèle." });
  let tabDetails;
  const selectedBrowserPages = new Map();
  try {
    tabDetails = requestedTabs.map(selection => {
      const contextIndex = Number(selection && selection.contextIndex);
      const pageIndex = Number(selection && selection.pageIndex);
      const selected = selectRunnerPage(runner, contextIndex, pageIndex);
      if (selected.page.isClosed()) throw new Error("Un onglet sélectionné est fermé. Actualisez la détection des conversations.");
      const actualUrl = selected.page.url();
      assertParallelTabUnchanged(selection && selection.expectedUrl, actualUrl);
      selectedBrowserPages.set(contextIndex + ":" + pageIndex, selected);
      return {
        contextIndex, pageIndex, title: "", url: actualUrl,
        isNewConversation: Boolean(
          runner.connectionMode === "managed" &&
          typeof runner.isManagedNewConversationPage === "function" &&
          runner.isManagedNewConversationPage(selected.page)
        )
      };
    });
    for (let i = 0; i < tabDetails.length; i++) {
      const key = tabDetails[i].contextIndex + ":" + tabDetails[i].pageIndex;
      const selected = selectedBrowserPages.get(key);
      if (!selected || selected.page.isClosed()) {
        throw new Error("Un onglet sélectionné a été fermé pendant la préparation. Actualisez la détection des conversations.");
      }
      assertParallelTabUnchanged(tabDetails[i].url, selected.page.url());
      tabDetails[i].title = await selected.page.title().catch(() => "ChatGPT");
    }
  } catch (error) { return res.status(400).json({ error: error.message }); }

  let parallelRun;
  try { parallelRun = createParallelRun({ queue: state.queue, tabs: tabDetails, runId: crypto.randomUUID() }); }
  catch (error) { return res.status(400).json({ error: error.message }); }
  const operationId = startTrackedOperation("Exécution parallèle ChatGPT", "parallel_start", "Répartition des commandes entre " + parallelRun.workers.length + " conversations.");
  transitionParallelRun(parallelRun, "running");
  state.parallelRun = parallelRun;
  state.status = "running";
  state.startedAt = new Date().toISOString();
  state.finishedAt = null;
  state.lastError = null;
  state.currentPrompt = null;
  state.completed = getParallelRunProgress(parallelRun, state.queue).completed;
  const nextIndex = state.queue.findIndex(item => item.status !== "completed");
  state.currentIndex = nextIndex < 0 ? state.queue.length : nextIndex;
  persist();

  let runtimes;
  try {
    runtimes = parallelRun.workers.map(record => {
      const key = record.tab.contextIndex + ":" + record.tab.pageIndex;
      const selected = selectedBrowserPages.get(key);
      if (!selected || selected.page.isClosed()) {
        throw new Error("Un onglet sélectionné a été fermé ou remplacé avant le démarrage. Actualisez la détection des conversations.");
      }
      assertParallelTabUnchanged(record.tab.url, selected.page.url());
      return createParallelWorkerRuntime(parallelRun, record, operationId, selected);
    });
    parallelRuntime = { id: parallelRun.id, workers: runtimes.map(runtime => runtime.worker) };
    await Promise.all(runtimes.map(runtime => runtime.worker.waitForComposer(15000)));
  } catch (error) {
    transitionParallelRun(parallelRun, "error", new Date().toISOString());
    parallelRun.lastError = error.message;
    for (const record of parallelRun.workers) {
      record.status = "error";
      record.currentPrompt = null;
      record.lastError = error.message;
      record.finishedAt = parallelRun.finishedAt;
    }
    state.status = "error";
    state.lastError = error.message;
    state.finishedAt = parallelRun.finishedAt;
    finishTrackedOperation(operationId, "failed", error.message);
    parallelRuntime = null;
    persist();
    return res.status(400).json({ error: error.message });
  }
  trackBackgroundTask(executeParallelRun(parallelRun.id, operationId, runtimes), operationId, "Parallel ChatGPT queue");
  log({ type: "parallel_queue_started", parallelRunId: parallelRun.id,
    conversations: parallelRun.workers.map(worker => ({ id: worker.id, title: worker.tab.title, url: worker.tab.url })),
    promptCount: parallelRun.promptCount });
  res.json(publicState());
});

app.post("/api/parallel/resume", async (_req, res) => {
  if (operationBusy()) return res.status(409).json({ error: "Une autre opération est en cours." });
  const parallelRun = state.parallelRun;
  if (!parallelRun || !["interrupted", "stopped", "error"].includes(parallelRun.status)) {
    return res.status(409).json({ error: "Aucune exécution parallèle interrompue, arrêtée ou échouée à reprendre." });
  }
  const integrity = getParallelRunIntegrity(parallelRun, state.queue);
  if (!integrity.valid) {
    return res.status(409).json({ error: "Reprise impossible : une ou plusieurs commandes affectées sont absentes ou dupliquées. Rechargez une nouvelle file pour supprimer cet état incohérent." });
  }
  if (!isRunnerConnected(runner)) {
    return res.status(409).json({ error: "Reconnectez le navigateur externe ou recréez les conversations headless avant de reprendre cette exécution." });
  }
  let selectedPages;
  try {
    selectedPages = [];
    const queueById = new Map(state.queue.map(item => [String(item.id), item]));
    const recoveredAt = new Date().toISOString();
    for (const record of parallelRun.workers) {
      const tasks = record.itemIds.map(id => queueById.get(String(id)));
      if (tasks.some(item => !item)) {
        throw new Error("Une commande affectée à " + (record.tab.title || record.id) + " est absente de la file. Rechargez l'état avant de reprendre.");
      }
      if (tasks.some(item => ["error", "needs_review"].includes(item.status))) {
        throw new Error("La conversation " + (record.tab.title || record.id) + " contient une commande en échec ou à vérifier. Réinitialisez chaque commande en échec avant de reprendre.");
      }
      if (tasks.some(item => !["completed", "pending", "interrupted"].includes(item.status))) {
        throw new Error("La conversation " + (record.tab.title || record.id) + " contient une commande dans un état incohérent. Vérifiez la file avant de reprendre.");
      }
      const nextIndex = tasks.findIndex(item => item.status !== "completed");
      record.currentIndex = nextIndex < 0 ? tasks.length : nextIndex;
      if (nextIndex < 0) {
        record.status = "completed";
        record.completed = tasks.length;
        record.currentPrompt = null;
        record.lastError = null;
        record.finishedAt = record.finishedAt || recoveredAt;
        continue;
      }
      const selected = findRunnerPage(runner, record.tab.url, record.tab.contextIndex, record.tab.pageIndex);
      selectedPages.push({ record, selected });
    }
    if (!selectedPages.length) {
      return res.status(409).json({ error: "Toutes les commandes de cette exécution sont déjà terminées. Aucune reprise n'est nécessaire." });
    }
  } catch (error) { return res.status(409).json({ error: error.message }); }
  const operationId = startTrackedOperation("Reprise de l'exécution parallèle ChatGPT", "parallel_resume", "Reconnexion aux conversations sauvegardées et réconciliation de leurs checkpoints.");
  transitionParallelRun(parallelRun, "running");
  parallelRun.lastError = null;
  state.status = "running";
  state.startedAt = state.startedAt || new Date().toISOString();
  state.finishedAt = null;
  state.lastError = null;
  persist();
  let runtimes;
  try {
    runtimes = selectedPages.map(entry => createParallelWorkerRuntime(parallelRun, entry.record, operationId, entry.selected));
    parallelRuntime = { id: parallelRun.id, workers: runtimes.map(runtime => runtime.worker) };
    await Promise.all(runtimes.map(runtime => runtime.worker.waitForComposer(15000)));
  } catch (error) {
    const failedAt = new Date().toISOString();
    transitionParallelRun(parallelRun, "interrupted", failedAt);
    parallelRun.lastError = error.message;
    for (const entry of selectedPages) {
      entry.record.status = "interrupted";
      entry.record.currentPrompt = null;
      entry.record.lastError = error.message;
      entry.record.finishedAt = failedAt;
    }
    state.status = "interrupted";
    state.lastError = error.message;
    state.finishedAt = failedAt;
    finishTrackedOperation(operationId, "failed", error.message);
    parallelRuntime = null;
    persist();
    return res.status(409).json({ error: error.message });
  }
  trackBackgroundTask(executeParallelRun(parallelRun.id, operationId, runtimes), operationId, "Parallel ChatGPT resume");
  log({ type: "parallel_queue_resumed", parallelRunId: parallelRun.id, workers: runtimes.map(runtime => runtime.record.id) });
  res.json(publicState());
});

app.post("/api/start", (_req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "A run is already active." });
  }
  if (state.queue.some(item => ["feature", "feature_plan"].includes(item.kind) && item.status === "interrupted")) {
    return res.status(409).json({ error: "La file Feature Development contient une étape interrompue. Utilisez « Reprendre automatiquement » pour réconcilier les réponses et commits avant de continuer." });
  }
  if (!state.queue.length) return res.status(400).json({ error: "Load a prompt queue first." });
  if (state.currentIndex >= state.queue.length) {
    return res.status(400).json({ error: "The queue is complete. Load a new queue to start again." });
  }
  if (!runner || state.browserStatus !== "ready") {
    return res.status(409).json({ error: "Open ChatGPT first, sign in if necessary, and select the target conversation." });
  }
  if (state.queue.some(item => item.status === "error")) {
    return res.status(409).json({ error: "A prompt is marked as failed. Review it and retry that step before continuing." });
  }

  const operationId = startTrackedOperation("File d'instructions ChatGPT", "queue_start", "Préparation de la première instruction.");
  state.status = "running";
  state.startedAt = state.startedAt || new Date().toISOString();
  state.finishedAt = null;
  state.lastError = null;
  persist();

  trackBackgroundTask(runner.run(), operationId, "ChatGPT queue");
  res.json(publicState());
});

app.post("/api/pause", (_req, res) => {
  if (parallelRuntime && state.parallelRun && state.parallelRun.status === "running") {
    parallelRuntime.workers.forEach(worker => worker.pause());
    transitionParallelRun(state.parallelRun, "paused"); state.status = "paused"; persist();
    log({ type: "parallel_queue_paused", parallelRunId: state.parallelRun.id });
    return res.json(publicState());
  }
  if (!runner || state.status !== "running") {
    return res.status(409).json({ error: "No active run to pause." });
  }
  runner.pause();
  state.status = "paused";
  persist();
  log({ type: "paused" });
  res.json(publicState());
});

app.post("/api/resume", (_req, res) => {
  if (parallelRuntime && state.parallelRun && state.parallelRun.status === "paused") {
    parallelRuntime.workers.forEach(worker => worker.resume());
    transitionParallelRun(state.parallelRun, "running"); state.status = "running"; persist();
    log({ type: "parallel_queue_resumed_after_pause", parallelRunId: state.parallelRun.id });
    return res.json(publicState());
  }
  if (!runner || state.status !== "paused") {
    return res.status(409).json({ error: "No paused run." });
  }
  runner.resume();
  state.status = "running";
  persist();
  log({ type: "resumed" });
  res.json(publicState());
});

app.post("/api/stop", (_req, res) => {
  if (parallelRuntime && state.parallelRun && ["running", "paused"].includes(state.parallelRun.status)) {
    parallelRuntime.workers.forEach(worker => worker.stop());
    transitionParallelRun(state.parallelRun, "stopping"); state.status = "stopping"; persist();
    log({ type: "parallel_queue_stop_requested", parallelRunId: state.parallelRun.id });
    return res.json(publicState());
  }
  if (!runner || !["running", "paused"].includes(state.status)) {
    return res.status(409).json({ error: "No active run to stop." });
  }
  runner.stop();
  state.status = "stopping";
  persist();
  log({ type: "stop_requested" });
  res.json(publicState());
});

app.post("/api/retry", (req, res) => {
  if (operationBusy()) {
    return res.status(409).json({ error: "Stop the run before retrying." });
  }
  const requestedId = req.body && req.body.itemId;
  const item = state.queue.find(entry =>
    ["error", "needs_review"].includes(entry.status) && (!requestedId || entry.id === requestedId)
  );
  if (!item) return res.status(404).json({ error: "No matching failed prompt to retry." });

  item.status = "pending";
  item.error = null;
  item.response = "";
  delete item.execution;
  state.featureRecovery = null;
  state.currentIndex = item.index;
  state.currentPrompt = null;
  state.lastError = null;
  const parallelRetry = state.parallelRun && markParallelRunForRetry(state.parallelRun, item.id, state.queue);
  const parallelWorkerId = parallelRetry && state.parallelRun
    ? (state.parallelRun.workers.find(worker =>
      Array.isArray(worker.itemIds) && worker.itemIds.some(id => String(id) === String(item.id))
    ) || {}).id || null
    : null;
  if (parallelRetry) {
    const progress = getParallelRunProgress(state.parallelRun, state.queue);
    state.completed = progress.completed;
    state.status = "interrupted";
  } else {
    state.status = "idle";
  }
  state.finishedAt = null;
  persist();
  log({ type: "prompt_retry_queued", index: item.index + 1, parallelWorkerId });
  res.json(publicState());
});

app.get("/api/report", (_req, res) => {
  const history = fs.existsSync(HISTORY_FILE)
    ? fs.readFileSync(HISTORY_FILE, "utf8").split(/\r?\n/).filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean)
    : [];
  const reportState = {
    ...state,
    analysis: state.analysis ? { ...state.analysis } : null,
    featureProject: state.featureProject ? { ...state.featureProject } : null
  };
  if (reportState.featureProject) {
    delete reportState.featureProject.workspacePath;
    delete reportState.featureProject.planPrompt;
    if (reportState.featureProject.pipeline) delete reportState.featureProject.pipeline.patchPath;
  }
  if (reportState.analysis) {
    delete reportState.analysis.workspacePath;
    delete reportState.analysis.promptPath;
    if (reportState.analysis.patchPipeline) delete reportState.analysis.patchPipeline.patchPath;
  }
  res.set("Content-Disposition", 'attachment; filename="auto-developer-report.json"');
  res.json({ exportedAt: new Date().toISOString(), state: reportState, history });
});

const server = app.listen(PORT, HOST, () => {
  console.log("Auto Developer is running at http://" + HOST + ":" + PORT);
  console.log("1. Open ChatGPT in the dashboard and choose a conversation.");
  console.log("2. Start the prompt queue. Keep this terminal open.");
});
let validationRecoveryTimer = null;

function addValidationRecoveryDiagnostic(recovery, code, severity, message, action, details = {}) {
  recovery.diagnostics = Array.isArray(recovery.diagnostics) ? recovery.diagnostics : [];
  recovery.diagnostics.push({ at: new Date().toISOString(), code, severity, message, action, ...details });
  if (recovery.diagnostics.length > 30) recovery.diagnostics.splice(0, recovery.diagnostics.length - 30);
}

function scheduleInterruptedFeatureValidationRecovery() {
  if (validationRecoveryTimer) clearTimeout(validationRecoveryTimer);
  const project = state.featureProject;
  const pipeline = project && project.pipeline;
  const repairLoop = pipeline && pipeline.repairLoop;
  const recovery = repairLoop && repairLoop.validationRecovery;
  if (!recovery || !["pending", "retry_wait"].includes(recovery.status)) return;
  if (!canRetryValidationRecovery(recovery)) {
    recovery.status = "exhausted";
    recovery.nextAttemptAt = null;
    addValidationRecoveryDiagnostic(recovery, "VALIDATION_RECOVERY_LIMIT_REACHED", "error",
      "La limite de trois exécutions de validation a été atteinte.",
      "Inspectez les diagnostics et lancez une validation manuelle après vérification du workspace.");
    persist();
    return;
  }
  const dueAt = Date.parse(recovery.nextAttemptAt || "");
  const delay = Number.isFinite(dueAt) ? Math.max(0, dueAt - Date.now()) : getValidationRecoveryDelay(recovery.attempts);
  validationRecoveryTimer = setTimeout(() => {
    validationRecoveryTimer = null;
    startInterruptedFeatureValidationRecovery();
  }, delay);
  if (validationRecoveryTimer.unref) validationRecoveryTimer.unref();
}

function startInterruptedFeatureValidationRecovery() {
  const project = state.featureProject;
  const pipeline = project && project.pipeline;
  const repairLoop = pipeline && pipeline.repairLoop;
  const recovery = repairLoop && repairLoop.validationRecovery;
  const record = repairLoop && Array.isArray(repairLoop.iterations)
    ? repairLoop.iterations[repairLoop.iterations.length - 1] : null;
  if (!recovery || !["pending", "retry_wait"].includes(recovery.status)) return;
  if (!isSafelyResumableValidation(record)) {
    recovery.status = "blocked";
    recovery.nextAttemptAt = null;
    addValidationRecoveryDiagnostic(recovery, "VALIDATION_RECOVERY_STAGE_UNSAFE", "error",
      "La reprise automatique est refusée : le patch appliqué ou l'étape de validation ne peut pas être confirmé.",
      "Vérifiez manuellement l'historique ChatGPT et les fichiers avant toute nouvelle action.");
    persist();
    return;
  }
  if (operationBusy()) {
    recovery.status = "pending";
    recovery.nextAttemptAt = new Date(Date.now() + 5000).toISOString();
    persist();
    scheduleInterruptedFeatureValidationRecovery();
    return;
  }

  const operationId = startTrackedOperation(
    "Reprise automatique de validation Feature Development",
    "validation_integrity",
    "Contrôle de l'intégrité du workspace avant toute relance des commandes autorisées."
  );
  state.status = "running";
  state.startedAt = state.startedAt || new Date().toISOString();
  state.finishedAt = null;
  repairLoop.status = "running";
  recovery.status = "checking_integrity";
  persist();

  const task = (async () => {
    try {
      const integrity = await verifyValidationWorkspaceIntegrity({
        workspacePath: project.workspacePath,
        baseCommit: pipeline.baseCommit,
        changedFiles: pipeline.changedFiles,
        fileHashes: pipeline.fileHashes,
        commands: pipeline.availableChecks || [],
        approvedIds: pipeline.approvedCheckIds || []
      });
      addValidationRecoveryDiagnostic(recovery, "VALIDATION_RECOVERY_INTEGRITY_PASSED", "success",
        "L'intégrité du dépôt est confirmée : HEAD, fichiers modifiés, empreintes SHA-256 et liste des commandes autorisées correspondent à la référence.",
        "Les commandes de validation précédemment approuvées peuvent être relancées.",
        { baseCommit: integrity.baseCommit, changedFiles: integrity.changedFiles });
      recovery.attempts = Math.max(0, Number(recovery.attempts) || 0) + 1;
      recovery.lastAttemptAt = new Date().toISOString();
      recovery.status = "running";
      recovery.nextAttemptAt = null;
      record.validationRecoveryAttempts = Array.isArray(record.validationRecoveryAttempts) ? record.validationRecoveryAttempts : [];
      record.validationRecoveryAttempts.push({ attempt: recovery.attempts, startedAt: recovery.lastAttemptAt, integrity });
      updateTrackedOperation(operationId, "test_validation", "Reprise " + recovery.attempts + "/" + recovery.maxAttempts + " : exécution des commandes déjà autorisées.");
      log({ type: "feature_validation_recovery_started", repository: project.repository, attempt: recovery.attempts, maxAttempts: recovery.maxAttempts, integrity });

      const result = await runValidationCommands({
        workspacePath: project.workspacePath,
        commands: pipeline.availableChecks || [],
        approvedIds: pipeline.approvedCheckIds || [],
        onProgress: event => {
          pipeline.activeCheck = ["passed", "failed", "timeout", "unavailable"].includes(event.status)
            ? null : { id: event.id, label: event.label, status: event.status, elapsedMs: event.elapsedMs || 0 };
          updateTrackedOperation(operationId, event.stage, event.message, {
            currentCommand: event.label || null,
            elapsedMs: event.elapsedMs || 0
          });
        }
      });
      pipeline.activeCheck = null;
      pipeline.checkResults = result.results;
      pipeline.testsPassed = result.passed;
      pipeline.testsFinishedAt = result.finishedAt;
      pipeline.status = result.passed ? "checks_passed" : "checks_failed";
      project.status = pipeline.status;
      record.validation = result.results;
      record.testsPassed = result.passed;
      record.validatedAt = result.finishedAt;
      record.finishedAt = result.finishedAt;
      const timedOut = result.results.some(check => check.status === "timeout");
      if (result.passed) {
        record.status = "tests_passed";
        recovery.status = "completed";
        recovery.nextAttemptAt = null;
        repairLoop.status = "completed";
        repairLoop.summary = "La validation interrompue a été reprise automatiquement et toutes les commandes autorisées ont réussi.";
        repairLoop.nextAction = "Examinez le diff puis procédez à la publication séparée.";
        repairLoop.finishedAt = new Date().toISOString();
        state.status = "completed";
        state.lastError = null;
        finishTrackedOperation(operationId, "completed", repairLoop.summary);
        addValidationRecoveryDiagnostic(recovery, "VALIDATION_RECOVERY_SUCCEEDED", "success", repairLoop.summary,
          "Aucune autre tentative n'est nécessaire.", { checks: result.results.map(check => ({ id: check.id, status: check.status })) });
        log({ type: "feature_validation_recovery_completed", repository: project.repository, attempt: recovery.attempts, checks: result.results.map(check => ({ id: check.id, status: check.status })) });
      } else if (timedOut && canRetryValidationRecovery(recovery)) {
        record.status = "interrupted";
        record.testsPassed = false;
        recovery.status = "retry_wait";
        const delayMs = getValidationRecoveryDelay(recovery.attempts);
        recovery.nextAttemptAt = new Date(Date.now() + delayMs).toISOString();
        repairLoop.status = "interrupted";
        repairLoop.summary = "Une commande de validation a dépassé son délai. Une nouvelle tentative sûre est programmée après contrôle d'intégrité.";
        repairLoop.nextAction = "La reprise automatique vérifiera à nouveau le workspace avant la prochaine exécution.";
        state.status = "error";
        state.lastError = repairLoop.summary;
        finishTrackedOperation(operationId, "interrupted", repairLoop.summary);
        addValidationRecoveryDiagnostic(recovery, "VALIDATION_RECOVERY_RETRY_SCHEDULED", "warning",
          "Une validation a expiré. Nouvelle tentative programmée dans " + Math.round(delayMs / 1000) + " secondes.",
          "Le workspace et les empreintes seront revérifiés avant la relance.",
          { attempt: recovery.attempts, maxAttempts: recovery.maxAttempts, nextAttemptAt: recovery.nextAttemptAt });
        log({ type: "feature_validation_recovery_retry_scheduled", repository: project.repository, attempt: recovery.attempts, maxAttempts: recovery.maxAttempts, delayMs });
      } else {
        record.status = "tests_failed";
        record.testsPassed = false;
        recovery.status = timedOut ? "exhausted" : "failed";
        recovery.nextAttemptAt = null;
        repairLoop.status = "error";
        repairLoop.summary = timedOut
          ? "La limite de reprises automatiques est atteinte et une commande de validation expire toujours."
          : "La validation reprise a terminé avec des échecs fonctionnels. Aucune répétition automatique supplémentaire ne sera lancée.";
        repairLoop.nextAction = summarizeFeatureValidation(result.results)?.action ||
          "Consultez les sorties des commandes en échec et corrigez le problème avant une nouvelle validation manuelle.";
        repairLoop.finishedAt = new Date().toISOString();
        state.status = "error";
        state.lastError = repairLoop.summary;
        finishTrackedOperation(operationId, "failed", repairLoop.summary);
        addValidationRecoveryDiagnostic(recovery, timedOut ? "VALIDATION_RECOVERY_LIMIT_REACHED" : "VALIDATION_RECOVERY_CHECKS_FAILED", "error",
          repairLoop.summary, repairLoop.nextAction,
          { attempt: recovery.attempts, maxAttempts: recovery.maxAttempts, checks: result.results.map(check => ({ id: check.id, status: check.status })) });
        log({ type: "feature_validation_recovery_failed", repository: project.repository, attempt: recovery.attempts, timedOut, checks: result.results.map(check => ({ id: check.id, status: check.status })) });
      }
      persist();
      if (recovery.status === "retry_wait") scheduleInterruptedFeatureValidationRecovery();
    } catch (error) {
      pipeline.activeCheck = null;
      recovery.status = "blocked";
      recovery.nextAttemptAt = null;
      repairLoop.status = "error";
      repairLoop.failureCode = "VALIDATION_RECOVERY_INTEGRITY_FAILED";
      repairLoop.summary = "La reprise automatique a été bloquée : " + error.message;
      repairLoop.nextAction = "Aucune commande n'a été relancée. Examinez les changements locaux, puis réappliquez les patches et relancez les validations manuellement.";
      repairLoop.finishedAt = new Date().toISOString();
      state.status = "error";
      state.lastError = repairLoop.summary;
      finishTrackedOperation(operationId, "failed", repairLoop.summary);
      addValidationRecoveryDiagnostic(recovery, "VALIDATION_RECOVERY_INTEGRITY_FAILED", "error",
        repairLoop.summary, repairLoop.nextAction);
      persist();
      log({ type: "feature_validation_recovery_blocked", repository: project.repository, message: error.message, action: repairLoop.nextAction });
    }
  })();
  trackBackgroundTask(task, operationId, "Feature validation recovery");
}

setTimeout(scheduleInterruptedFeatureValidationRecovery, 1000);


let shutdownPromise = null;
let fatalErrorHandled = false;
let lastWatchdogDiagnosticAt = 0;

function monitorFeatureOperation() {
  const operation = state.activeOperation;
  if (!operation || operation.status !== "running") return;
  const diagnostic = diagnoseStalledOperation(operation, { thresholdMs: 120000 });
  if (!diagnostic) return;
  const now = Date.now();
  const sameIncident = operation.watchdogCode === diagnostic.code;
  if (sameIncident && now - lastWatchdogDiagnosticAt < 30000) return;
  operation.watchdogCode = diagnostic.code;
  operation.watchdogSeverity = diagnostic.severity;
  operation.watchdogAgeMs = diagnostic.ageMs;
  operation.watchdogDetectedAt = operation.watchdogDetectedAt || new Date(now).toISOString();
  operation.recoveryAttempts = Math.max(0, Number(operation.recoveryAttempts) || 0);
  operation.nextRecoveryAt = new Date(now + getRecoveryBackoff(operation.recoveryAttempts)).toISOString();
  operation.diagnostics = Array.isArray(operation.diagnostics) ? operation.diagnostics : [];
  operation.diagnostics.push({ ...diagnostic, at: new Date(now).toISOString() });
  if (operation.diagnostics.length > 30) operation.diagnostics.splice(0, operation.diagnostics.length - 30);
  operation.message = diagnostic.message + " Récupération différée prévue à " + operation.nextRecoveryAt + ".";
  lastWatchdogDiagnosticAt = now;
  log({ type: "operation_watchdog_stalled", operationId: operation.id, label: operation.label, ...diagnostic, retryAt: operation.nextRecoveryAt });
  // Never resend a prompt or reapply a patch while the original task may still run.
  if (!runnerPromise && diagnostic.ageMs >= diagnostic.thresholdMs * 2) {
    operation.status = "interrupted";
    operation.finishedAt = new Date().toISOString();
    operation.message = diagnostic.message + " Le processus n'est plus actif : les verrous obsolètes sont libérés et la reprise sûre est disponible.";
    const notices = recoverInterruptedOperationState(state);
    state.recoveryNotices = [...(state.recoveryNotices || []), ...notices, operation.message].slice(-30);
    state.status = "error";
    state.lastError = operation.message;
    state.finishedAt = operation.finishedAt;
    log({ type: "operation_watchdog_recovered", operationId: operation.id, notices, recoveryAttempts: operation.recoveryAttempts });
  } else if (runnerPromise && !sameIncident) {
    operation.recoveryAttempts += 1;
    operation.nextRecoveryAt = new Date(now + getRecoveryBackoff(operation.recoveryAttempts)).toISOString();
    operation.message += " Le processus répond toujours : aucune relance destructive ne sera lancée.";
  }
  persist();
}

const operationWatchdog = setInterval(monitorFeatureOperation, 15000);
if (operationWatchdog.unref) operationWatchdog.unref();

async function shutdown(signal, exitCode = 0) {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    console.log("\\n" + signal + " received. Closing Auto Developer safely...");
    if (parallelRuntime && Array.isArray(parallelRuntime.workers)) {
      parallelRuntime.workers.forEach(worker => worker.stop());
      if (state.parallelRun && ["running", "paused"].includes(state.parallelRun.status)) state.parallelRun.status = "stopping";
    }
    if (runner) runner.stop();

    const activeTask = runnerPromise;
    if (activeTask) {
      await Promise.race([
        Promise.resolve(activeTask).catch(() => {}),
        new Promise(resolve => {
          const timer = setTimeout(resolve, 3500);
          if (timer.unref) timer.unref();
        })
      ]);
    }
    if (runner) await runner.closeBrowser().catch(() => {});

    try {
      if (state.activeOperation && state.activeOperation.status === "running") {
        finishTrackedOperation(
          state.activeOperation.id,
          "interrupted",
          "Auto Developer s'arrête pendant cette opération. Vérifiez son résultat avant de la relancer."
        );
      }
      if (["running", "paused", "stopping"].includes(state.status)) {
        state.status = "error";
        state.lastError = state.lastError || "Auto Developer a été arrêté. Vérifiez la dernière étape avant toute reprise.";
      }
      state.browserStatus = "closed";
      state.browserMode = null;
      state.finishedAt = new Date().toISOString();
      persist();
      log({ type: "application_shutdown", signal, exitCode });
    } catch (error) {
      console.error("Could not fully persist shutdown state:", error.message);
      exitCode = 1;
    }

    let finished = false;
    const finalize = () => {
      if (finished) return;
      finished = true;
      try { instanceLock.release(); } catch {}
      process.exit(exitCode);
    };
    server.close(finalize);
    const forceExit = setTimeout(() => {
      try { instanceLock.release(); } catch {}
      process.exit(exitCode || 1);
    }, 5000);
    if (forceExit.unref) forceExit.unref();
  })();
  return shutdownPromise;
}

function handleFatalProcessError(error, source) {
  if (fatalErrorHandled) return;
  fatalErrorHandled = true;
  const message = error && error.message ? error.message : String(error || "Unknown fatal error");
  console.error(source + " — Auto Developer is shutting down:", message);
  try {
    log({ type: "fatal_process_error", source, message });
    if (state.activeOperation && state.activeOperation.status === "running") {
      finishTrackedOperation(state.activeOperation.id, "interrupted", message);
    }
    state.status = "error";
    state.lastError = source + ": " + message;
    state.finishedAt = new Date().toISOString();
    persist();
  } catch (persistError) {
    console.error("Fatal error state could not be persisted:", persistError.message);
  }
  shutdown(source, 1).catch(shutdownError => {
    console.error("Fatal shutdown failed:", shutdownError.message);
    try { instanceLock.release(); } catch {}
    process.exit(1);
  });
}

server.on("error", error => {
  console.error("Auto Developer could not listen on " + HOST + ":" + PORT + ":", error.message);
  try { instanceLock.release(); } catch {}
  process.exitCode = 1;
  if (error.code === "EADDRINUSE") {
    console.error("The port is already in use. Close the other process before starting Auto Developer.");
  }
  process.exit(1);
});

process.on("uncaughtException", error => handleFatalProcessError(error, "uncaughtException"));
process.on("unhandledRejection", reason => handleFatalProcessError(reason, "unhandledRejection"));
process.on("SIGINT", () => shutdown("SIGINT", 0));
process.on("SIGTERM", () => shutdown("SIGTERM", 0));
