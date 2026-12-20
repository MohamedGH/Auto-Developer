"use strict";

function recoverInterruptedOperationState(state) {
  if (!state || typeof state !== "object") return [];
  const recovered = [];
  const featurePipeline = state.featureProject && state.featureProject.pipeline;
  const analysisPipeline = state.analysis && state.analysis.patchPipeline;

  // These flags describe in-flight HTTP work from the previous process; no request
  // survives a restart, so they must never keep the UI permanently busy.
  for (const [label, pipeline] of [["Feature Development", featurePipeline], ["Correction", analysisPipeline]]) {
    if (!pipeline) continue;
    if (pipeline.workflowCheckBusy) {
      pipeline.workflowCheckBusy = false;
      pipeline.workflowCheckError = pipeline.workflowCheckError ||
        "La vérification GitHub Actions a été interrompue par un redémarrage. Relancez-la.";
      delete pipeline.workflowCheckStartedAt;
      recovered.push(label + " : vérification GitHub Actions libérée.");
    }
    if (pipeline.activeCheck) {
      pipeline.activeCheck = null;
      recovered.push(label + " : commande de validation active réinitialisée.");
    }
  }

  const operation = state.activeOperation;
  if (!operation || operation.status !== "interrupted") return recovered;
  const stage = String(operation.stage || "");
  const message = "L'opération a été interrompue par un arrêt ou un redémarrage. Vérifiez le workspace et son résultat avant de relancer.";

  if (/^validation/.test(stage)) {
    for (const pipeline of [featurePipeline, analysisPipeline]) {
      if (!pipeline || pipeline.testsPassed === true) continue;
      pipeline.status = "checks_failed";
      pipeline.testsPassed = false;
      pipeline.checkError = message;
      if (pipeline.activeCheck) pipeline.activeCheck = null;
    }
    if (featurePipeline && featurePipeline.testsPassed === false && state.featureProject) {
      state.featureProject.status = "checks_failed";
    }
    if (analysisPipeline && analysisPipeline.testsPassed === false && state.analysis) {
      state.analysis.status = "checks_failed";
    }
    recovered.push("Validation interrompue : une nouvelle validation est nécessaire.");
  } else if (stage === "repository_scan" && state.analysis && state.analysis.status === "scanning") {
    state.analysis.status = "error";
    state.analysis.error = message;
    recovered.push("Analyse du dépôt interrompue.");
  } else if (stage === "repository_setup" && state.featureProject && state.featureProject.status === "preparing") {
    state.featureProject.status = "error";
    state.featureProject.error = message;
    recovered.push("Préparation Feature Development interrompue.");
  } else if (stage === "patch_application") {
    if (state.featureProject) {
      state.featureProject.status = "error";
      state.featureProject.error = message + " Contrôlez les fichiers modifiés avant une nouvelle application.";
    }
    if (state.analysis) {
      state.analysis.status = "error";
      state.analysis.error = message + " Contrôlez les fichiers modifiés avant une nouvelle application.";
    }
    recovered.push("Application de patches interrompue : contrôle manuel des fichiers requis.");
  } else if (stage === "git_push") {
    if (featurePipeline) featurePipeline.pushError = message + " Vérifiez main sur GitHub avant de relancer le push.";
    if (analysisPipeline) analysisPipeline.pushError = message + " Vérifiez la branche distante avant de relancer le push.";
    recovered.push("Publication interrompue : vérification du dépôt distant requise avant une nouvelle tentative.");
  }

  return recovered;
}

module.exports = { recoverInterruptedOperationState };
