"use strict";

function parseGithubRepository(value) {
  const input = String(value || "").trim();
  let match = input.match(/^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i);
  if (!match) match = input.match(/^https?:\/\/github\.com\/([^/]+)\/([^/?#]+?)(?:\.git)?(?:[/?#].*)?$/i);
  if (!match) match = input.match(/^ssh:\/\/git@github\.com\/([^/]+)\/([^/?#]+?)(?:\.git)?$/i);
  if (!match) throw new Error("Le remote associé au push n'est pas une URL GitHub reconnue. Vérifiez origin.");
  return { owner: match[1], repo: match[2], fullName: match[1] + "/" + match[2] };
}

function summarizeWorkflowRuns(runs) {
  const list = Array.isArray(runs) ? runs : [];
  if (!list.length) return {
    status: "waiting", conclusion: null,
    message: "Aucun workflow GitHub Actions n'est encore associé à ce commit.",
    action: "Attendez quelques secondes puis relancez la vérification. Si aucun workflow n'apparaît, vérifiez les fichiers .github/workflows/*.yml ou *.yaml, l'activation de GitHub Actions et les filtres push de la branche.",
    runs: []
  };
  const active = list.filter(run => run.status !== "completed");
  const skipped = list.filter(run => run.status === "completed" && run.conclusion === "skipped");
  const failures = list.filter(run => run.status === "completed" && run.conclusion !== "success" && run.conclusion !== "skipped");
  const status = active.length ? "running" : failures.length ? "failure" : skipped.length ? "skipped" : "success";
  const message = status === "running"
    ? active.length + " workflow(s) toujours en cours. Le résultat final n'est pas encore disponible."
    : status === "failure"
      ? failures.length + " workflow(s) n'ont pas réussi (échec, annulation ou résultat non concluant)."
      : status === "skipped"
        ? skipped.length + " workflow(s) ont été ignorés : la validation globale est refusée."
        : "Tous les workflows GitHub Actions associés à ce commit sont terminés avec succès.";
  const action = status === "running"
    ? "Attendez la fin de tous les workflows."
    : status === "failure"
      ? "Ouvrez chaque workflow non réussi, consultez le job et ses logs, puis corrigez le problème avant un nouveau push."
      : status === "skipped"
        ? "Vérifiez les conditions if et les filtres de branches/chemins. Un workflow ignoré ne valide pas la tâche."
        : "Tous les workflows associés au commit sont réussis.";
  return { status, conclusion: status === "success" ? "success" : status === "failure" ? "failure" : status === "skipped" ? "skipped" : null, message, action, runs: list };
}
async function verifyGithubCommitOnBranch({ repositoryUrl, commitSha, branch = "main", token = process.env.GITHUB_TOKEN, fetchImpl = globalThis.fetch }) {
  if (typeof fetchImpl !== "function") throw new Error("La fonction fetch n'est pas disponible dans cette version de Node.js.");
  const repository = parseGithubRepository(repositoryUrl);
  const sha = String(commitSha || "").trim();
  const targetBranch = String(branch || "").trim();
  if (!/^[a-f0-9]{40}$/i.test(sha)) throw new Error("La vérification du dépôt exige le SHA complet de 40 caractères.");
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(targetBranch) || targetBranch.includes("..")) throw new Error("Le nom de branche à vérifier est invalide.");
  const base = "https://api.github.com/repos/" + encodeURIComponent(repository.owner) + "/" + encodeURIComponent(repository.repo);
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "Auto-Developer" };
  if (token) headers.Authorization = "Bearer " + token;
  const request = async url => {
    const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15000) });
    if (response.status === 401 || response.status === 403) throw new Error("GitHub refuse l'accès au dépôt (" + response.status + "). Pour un dépôt privé, configurez GITHUB_TOKEN avec Contents: read et Actions: read.");
    if (response.status === 404) throw new Error("GitHub ne trouve pas le commit ou la branche demandée. Le push annoncé n'est pas vérifiable.");
    if (!response.ok) throw new Error("Impossible de vérifier le commit dans GitHub : HTTP " + response.status + ".");
    return response.json();
  };
  const commit = await request(base + "/commits/" + encodeURIComponent(sha));
  if (String(commit.sha || "").toLowerCase() !== sha.toLowerCase()) throw new Error("GitHub a retourné un SHA différent du commit annoncé.");
  const comparison = await request(base + "/compare/" + encodeURIComponent(sha) + "..." + encodeURIComponent(targetBranch));
  if (!["ahead", "identical"].includes(comparison.status)) {
    throw new Error("Le commit " + sha.slice(0, 12) + " n'est pas présent dans l'historique actuel de " + targetBranch + " (comparaison : " + comparison.status + ").");
  }
  return { verified: true, repository: repository.fullName, commit: sha.toLowerCase(), branch: targetBranch, checkedAt: new Date().toISOString() };
}

async function fetchGithubWorkflowStatus({ repositoryUrl, commitSha, event = "push", branch = "main", token = process.env.GITHUB_TOKEN, fetchImpl = globalThis.fetch }) {
  if (typeof fetchImpl !== "function") throw new Error("La fonction fetch n'est pas disponible dans cette version de Node.js.");
  const repository = parseGithubRepository(repositoryUrl);
  const sha = String(commitSha || "").trim();
  if (!/^[a-f0-9]{7,40}$/i.test(sha)) throw new Error("Le commit à vérifier est absent ou son SHA est invalide.");
  const targetEvent = String(event || "").trim();
  const targetBranch = String(branch || "").trim();
  if (!/^[a-z_]{1,40}$/i.test(targetEvent)) throw new Error("Le type d’événement GitHub à vérifier est invalide.");
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(targetBranch) || targetBranch.includes("..")) throw new Error("La branche GitHub à vérifier est invalide.");
  const base = "https://api.github.com/repos/" + encodeURIComponent(repository.owner) + "/" + encodeURIComponent(repository.repo);
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "Auto-Developer" };
  if (token) headers.Authorization = "Bearer " + token;
  const response = await fetchImpl(base + "/actions/runs?head_sha=" + encodeURIComponent(sha) + "&event=" + encodeURIComponent(targetEvent) + "&per_page=100", { headers, signal: AbortSignal.timeout(15000) });
  if (response.status === 404) throw new Error("GitHub ne trouve pas ce dépôt ou ce commit. Vérifiez l'URL du remote, l'accès au dépôt privé et le SHA du commit poussé.");
  if (response.status === 401 || response.status === 403) throw new Error("GitHub refuse l'accès aux workflows (" + response.status + "). Pour un dépôt privé, configurez GITHUB_TOKEN avec les droits Actions: read et Contents: read, puis redémarrez Auto Developer.");
  if (!response.ok) throw new Error("Impossible de lire GitHub Actions : HTTP " + response.status + ".");
  const payload = await response.json();
  const workflows = Array.isArray(payload.workflow_runs) ? payload.workflow_runs : [];
  const selected = workflows.filter(run => String(run.head_sha || "").toLowerCase() === sha.toLowerCase() && run.event === targetEvent && run.head_branch === targetBranch);
  const detailed = await Promise.all(selected.map(async run => {
    let jobs = [], jobsError = null;
    try {
      const jobResponse = await fetchImpl(base + "/actions/runs/" + encodeURIComponent(run.id) + "/jobs?per_page=100", { headers, signal: AbortSignal.timeout(15000) });
      if (jobResponse.ok) {
        const jobPayload = await jobResponse.json();
        jobs = (jobPayload.jobs || []).map(job => ({
          id: job.id, name: job.name, status: job.status, conclusion: job.conclusion, html_url: job.html_url,
          steps: (job.steps || []).map(step => ({ name: step.name, status: step.status, conclusion: step.conclusion, number: step.number }))
        }));
      } else jobsError = "Détails des jobs indisponibles (HTTP " + jobResponse.status + ").";
    } catch (error) { jobsError = "Impossible de charger les détails des jobs : " + error.message; }
    return {
      id: run.id, name: run.name || run.display_title || "GitHub Actions", workflow_id: run.workflow_id,
      run_number: run.run_number, event: run.event, status: run.status, conclusion: run.conclusion,
      html_url: run.html_url, created_at: run.created_at, updated_at: run.updated_at, head_sha: run.head_sha,
      jobs, jobsError
    };
  }));
  return { repository: repository.fullName, commit: sha, event: targetEvent, branch: targetBranch, checkedAt: new Date().toISOString(), ...summarizeWorkflowRuns(detailed) };
}

module.exports = { parseGithubRepository, summarizeWorkflowRuns, verifyGithubCommitOnBranch, fetchGithubWorkflowStatus };
