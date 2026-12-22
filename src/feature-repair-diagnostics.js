function diagnostic(code, stage, message, action, severity = "error", extra = {}) {
  return { code, stage, severity, message, action, ...extra };
}

function collectFeatureRepairBlockers(input = {}) {
  const blockers = [];
  const pipeline = input.pipeline || null;

  if (input.automationBusy) {
    blockers.push(diagnostic(
      "AUTOMATION_BUSY",
      "preflight",
      "Une autre automation est en cours. La réparation Feature Development ne peut pas démarrer en parallèle.",
      "Arrêtez l'automation en cours ou attendez sa fin, puis relancez le diagnostic.",
      "warning"
    ));
  }
  if (!input.projectAvailable) {
    blockers.push(diagnostic(
      "FEATURE_PROJECT_MISSING",
      "preflight",
      "Aucun projet Feature Development n'est chargé.",
      "Préparez un projet et appliquez au moins un patch de fonctionnalité."
    ));
  }
  if (!pipeline) {
    blockers.push(diagnostic(
      "FEATURE_PIPELINE_MISSING",
      "preflight",
      "Le pipeline de validation des fonctionnalités est absent.",
      "Appliquez les patches Feature Development, puis lancez les vérifications autorisées."
    ));
  } else {
    if (pipeline.status !== "checks_failed" || pipeline.testsPassed !== false) {
      blockers.push(diagnostic(
        "VALIDATION_NOT_FAILED",
        "preflight",
        "La réparation automatique exige une validation Feature Development terminée en échec.",
        "Lancez les vérifications du projet. La réparation sera proposée uniquement si au moins une vérification échoue."
      ));
    }
    const checkResults = Array.isArray(pipeline.checkResults) ? pipeline.checkResults : [];
    const failedChecks = checkResults.filter(check => check && typeof check === "object" && check.status !== "passed");
    if (!failedChecks.length) {
      blockers.push(diagnostic(
        "FAILED_CHECK_OUTPUT_MISSING",
        "preflight",
        "Aucun résultat détaillé d'une vérification en échec n'est disponible pour établir le diagnostic.",
        "Relancez les vérifications Feature Development et vérifiez que leur sortie est bien capturée."
      ));
    }
    if (!Array.isArray(pipeline.approvedCheckIds) || !pipeline.approvedCheckIds.length) {
      blockers.push(diagnostic(
        "APPROVED_CHECKS_MISSING",
        "preflight",
        "Aucune commande de validation précédemment autorisée n'est enregistrée.",
        "Relancez les vérifications Feature Development et confirmez leur exécution."
      ));
    } else {
      const availableChecks = Array.isArray(pipeline.availableChecks) ? pipeline.availableChecks : [];
      const availableIds = new Set(availableChecks.filter(command => command && typeof command === "object").map(command => command.id));
      if (!pipeline.approvedCheckIds.some(id => availableIds.has(id))) {
        blockers.push(diagnostic(
          "APPROVED_CHECKS_NOT_AVAILABLE",
          "preflight",
          "Les commandes autorisées ne correspondent plus aux commandes de validation détectées dans le projet.",
          "Relancez la détection et l'exécution des vérifications Feature Development avant de réparer."
        ));
      }
    }
    const changedFiles = Array.isArray(pipeline.changedFiles) ? pipeline.changedFiles : [];
    const fileHashes = pipeline.fileHashes && typeof pipeline.fileHashes === "object" && !Array.isArray(pipeline.fileHashes) ? pipeline.fileHashes : null;
    if (!changedFiles.length || !fileHashes || changedFiles.some(file => !fileHashes[file])) {
      blockers.push(diagnostic(
        "PATCH_BASELINE_MISSING",
        "preflight",
        "La référence d'intégrité du patch appliqué est incomplète (fichiers modifiés ou empreintes SHA-256 manquants).",
        "Réappliquez les patches de fonctionnalités, puis relancez les vérifications."
      ));
    }
  }

  if (input.confirm !== true) {
    blockers.push(diagnostic(
      "CONSENT_REQUIRED",
      "preflight",
      "Votre consentement explicite n'a pas été donné.",
      "Cochez l'autorisation d'envoyer la sortie des tests à ChatGPT et d'appliquer les patches de réparation.",
      "warning"
    ));
  }
  if (!input.browserReady) {
    blockers.push(diagnostic(
      "CHATGPT_SESSION_NOT_READY",
      "preflight",
      "La session ChatGPT n'est pas prête ou la conversation cible n'est plus accessible.",
      "Ouvrez ChatGPT, connectez-vous si nécessaire, sélectionnez la conversation cible et vérifiez que son onglet est connecté."
    ));
  }
  if (!Number.isInteger(input.maxIterations) || input.maxIterations < 1 || input.maxIterations > 3) {
    blockers.push(diagnostic(
      "INVALID_ATTEMPT_LIMIT",
      "preflight",
      "Le nombre de tentatives de réparation doit être compris entre 1 et 3.",
      "Choisissez une limite de 1, 2 ou 3 tentatives."
    ));
  }
  if (input.projectAvailable && !input.workspaceExists) {
    blockers.push(diagnostic(
      "WORKSPACE_MISSING",
      "preflight",
      "Le dossier de travail local du projet est introuvable.",
      "Repréparez le projet Feature Development pour recréer un espace de travail cohérent."
    ));
  }

  return blockers;
}

function explainFeatureRepairFailure(stage, error) {
  const raw = String(error && error.message ? error.message : error || "Unknown error");
  const lower = raw.toLowerCase();

  if (stage === "chatgpt_request") {
    if (/timed out|timeout|timedout/.test(lower)) {
      return diagnostic(
        "CHATGPT_RESPONSE_TIMEOUT",
        stage,
        "ChatGPT n'a pas terminé sa réponse avant le délai maximal. Le prompt a peut-être déjà été envoyé.",
        "Inspectez la conversation ChatGPT avant toute nouvelle tentative pour éviter d'envoyer deux fois la même demande. Vérifiez aussi que la réponse a fini de se générer."
      );
    }
    if (/composer|textarea|textbox|input.*not found|could not find/.test(lower)) {
      return diagnostic(
        "CHATGPT_COMPOSER_UNAVAILABLE",
        stage,
        "Auto Developer n'a pas trouvé le champ de saisie de ChatGPT. L'interface de la page a peut-être changé ou n'a pas fini de charger.",
        "Rechargez l'onglet ChatGPT, ouvrez la conversation cible et vérifiez que la zone de saisie est visible, puis reconnectez l'onglet."
      );
    }
    if (/browser|conversation|page.*closed|target.*closed|not ready|sign in|select.*conversation/.test(lower)) {
      return diagnostic(
        "CHATGPT_SESSION_LOST",
        stage,
        "La session du navigateur ChatGPT ou la conversation cible n'est plus disponible.",
        "Rouvrez ou reconnectez l'onglet ChatGPT, connectez-vous si nécessaire, puis sélectionnez la conversation cible."
      );
    }
    return diagnostic(
      "CHATGPT_REQUEST_FAILED",
      stage,
      "L'envoi ou la récupération de la réponse ChatGPT a échoué : " + raw,
      "Vérifiez la session du navigateur et l'état de la conversation. Consultez la conversation avant de relancer la demande."
    );
  }

  if (stage === "patch_validation" || stage === "patch_application") {
    if (/did not return an auto_developer_patch|no patch|no diff/.test(lower)) {
      return diagnostic(
        "AI_DID_NOT_RETURN_PATCH",
        stage,
        "ChatGPT n'a pas fourni de patch de réparation exploitable dans le format attendu.",
        "Consultez la réponse complète dans l'historique. Demandez à ChatGPT un diff Git unifié encadré par AUTO_DEVELOPER_PATCH, ou corrigez le problème manuellement."
      );
    }
    if (/not a standard unified|unsupported git diff|no supported file changes/.test(lower)) {
      return diagnostic(
        "INVALID_REPAIR_DIFF",
        stage,
        "La réponse contient un diff incomplet ou non conforme au format Git unifié.",
        "Consultez la réponse de ChatGPT et demandez un diff unifié complet avec les en-têtes de fichiers et les blocs @@."
      );
    }
    if (/cannot modify tests|protected|sensitive path|symbolic.link|binary patch|renames or copies/.test(lower)) {
      return diagnostic(
        "REPAIR_PATCH_REJECTED_BY_POLICY",
        stage,
        "Le patch proposé a été refusé par les protections : il touche un fichier ou un type de modification interdit.",
        "Consultez les fichiers cités dans le message technique. Faites corriger le patch pour qu'il ne modifie que le code applicatif autorisé."
      );
    }
    if (/head no longer|workspace changed|workspace.*change|changed outside|file changed after|hash|baseline|integrity/.test(lower)) {
      return diagnostic(
        "WORKSPACE_INTEGRITY_CHANGED",
        stage,
        "L'espace de travail ne correspond plus à la référence approuvée. La réparation a été bloquée pour ne pas écraser des modifications non vérifiées.",
        "Examinez les changements locaux, puis réappliquez les patches et relancez les vérifications depuis un espace de travail propre."
      );
    }
    if (/does not apply|patch was not applied|patch failed|corrupt patch|overlapping|whitespace/.test(lower)) {
      return diagnostic(
        "REPAIR_PATCH_NOT_APPLICABLE",
        stage,
        "Le diff de réparation ne peut pas être appliqué proprement au code local actuel.",
        "Examinez le diff et les fichiers concernés. Demandez un patch recalé sur la version locale actuelle, sans modifier manuellement les fichiers entre-temps."
      );
    }
    return diagnostic(
      "REPAIR_PATCH_VALIDATION_FAILED",
      stage,
      "Le patch de réparation n'a pas passé les contrôles : " + raw,
      "Consultez le détail technique ci-dessous. Le patch n'a pas été accepté ; corrigez la cause indiquée avant de réessayer."
    );
  }

  if (stage === "test_validation") {
    return diagnostic(
      "REVALIDATION_FAILED",
      stage,
      "La relance des commandes de validation après réparation a échoué : " + raw,
      "Consultez la sortie de la commande concernée. Vérifiez aussi que les dépendances et outils de test du projet sont installés."
    );
  }

  if (/stop requested|stopped by user|automation stopped/.test(lower)) {
    return diagnostic(
      "REPAIR_STOPPED",
      stage,
      "La réparation automatique a été interrompue à la demande de l'utilisateur.",
      "Vérifiez l'état du workspace et l'historique de la conversation ChatGPT avant de relancer."
    );
  }

  return diagnostic(
    "FEATURE_REPAIR_FAILED",
    stage || "unknown",
    "La réparation automatique a échoué pendant l'étape « " + (stage || "inconnue") + " » : " + raw,
    "Consultez le détail de l'erreur et l'historique de l'étape. Ne relancez qu'après avoir corrigé la cause."
  );
}

function summarizeFeatureValidation(results) {
  const failed = (Array.isArray(results) ? results : []).filter(result => result && result.status !== "passed");
  if (!failed.length) return null;
  const labels = failed.map(result => {
    const suffix = result.status === "timeout"
      ? "délai dépassé"
      : result.status === "unavailable"
        ? "commande indisponible"
        : result.exitCode !== null && result.exitCode !== undefined
          ? "code " + result.exitCode
          : result.status;
    return String(result.label || result.id || "Vérification") + " (" + suffix + ")";
  });
  return diagnostic(
    "TESTS_STILL_FAIL",
    "test_validation",
    "Le patch a été appliqué, mais " + failed.length + " vérification(s) échouent encore : " + labels.join(", ") + ".",
    "Ouvrez « Validation result » pour lire la sortie exacte. La tentative suivante utilisera ces nouveaux résultats ; après la dernière tentative, corrigez manuellement les erreurs restantes.",
    "warning",
    { failedChecks: failed.map(result => ({ id: result.id, label: result.label, status: result.status, exitCode: result.exitCode })) }
  );
}

module.exports = {
  collectFeatureRepairBlockers,
  explainFeatureRepairFailure,
  summarizeFeatureValidation
};
