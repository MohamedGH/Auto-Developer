const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);
const { normalizeGithubRepoUrl, walkRepository, chooseContextFiles, detectStack } = require("./analysis");

function slugifyProjectName(value) {
  const slug = String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 56);
  if (!/^[a-z0-9][a-z0-9-]{1,55}$/.test(slug)) {
    throw new Error("Project name must contain at least two letters or numbers and use only letters, numbers, and hyphens.");
  }
  return slug;
}

function normalizeFeatureRequests(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 15) throw new Error("Provide between 1 and 15 feature requests.");
  const seen = new Set();
  const features = [];
  for (const [index, entry] of input.entries()) {
    let title = "";
    let description = "";
    let priority = "medium";
    if (typeof entry === "string") {
      description = entry.trim();
      const match = description.match(/^\[(critical|high|medium|low)\]\s*/i);
      if (match) { priority = match[1].toLowerCase(); description = description.slice(match[0].length).trim(); }
      title = description.split(/[.!?]\s|\n/)[0].trim().slice(0, 120);
    } else if (entry && typeof entry === "object") {
      title = String(entry.title || "").trim().slice(0, 120);
      description = String(entry.description || entry.title || "").trim();
      priority = String(entry.priority || "medium").toLowerCase();
    }
    if (!description) continue;
    if (description.length > 1800) throw new Error("Each feature request must contain at most 1,800 characters.");
    if (!["critical", "high", "medium", "low"].includes(priority)) priority = "medium";
    if (!title) title = description.slice(0, 120);
    const key = description.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    features.push({ id: "feature-" + (index + 1), title, description, priority, status: "requested" });
  }
  if (!features.length) throw new Error("Enter at least one non-empty feature request.");
  return features;
}

async function git(cwd, args, timeoutMs) {
  return execFileAsync("git", args, { cwd, timeout: timeoutMs || 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
}

async function createLocalFeatureProject(input) {
  const name = slugifyProjectName(input.name);
  const description = String(input.description || "Project created with Auto Developer.").trim().slice(0, 1500);
  const id = crypto.randomUUID();
  const workspace = path.join(input.workspaceBase, id);
  const destination = path.join(workspace, "repository");
  fs.mkdirSync(destination, { recursive: true });
  try {
    await git(destination, ["init", "-b", "main"]);
    await git(destination, ["config", "user.name", "Auto Developer"]);
    await git(destination, ["config", "user.email", "auto-developer@localhost"]);
    fs.writeFileSync(path.join(destination, "README.md"),
      "# " + name + "\n\n" + description + "\n\nThis project was initialized locally by Auto Developer. Add features through the Feature Development module.\n", "utf8");
    fs.writeFileSync(path.join(destination, ".gitignore"),
      "node_modules/\ndist/\nbuild/\ncoverage/\n.env\n.env.*\n!.env.example\n.DS_Store\nThumbs.db\n", "utf8");
    await git(destination, ["add", "--", "README.md", ".gitignore"]);
    await git(destination, ["commit", "-m", "chore: initialize project"]);
    const baseCommit = (await git(destination, ["rev-parse", "HEAD"])).stdout.trim();
    return { id, name, repository: "local/" + name, repoUrl: "", branch: "main", baseCommit, workspacePath: destination, mode: "local_new" };
  } catch (error) {
    fs.rmSync(workspace, { recursive: true, force: true });
    throw new Error("Could not initialize the local Git project: " + String(error.stderr || error.message).trim().slice(0, 700));
  }
}

function collectFeatureContext(workspacePath) {
  const walked = walkRepository(workspacePath, { maxFiles: 2500, maxTotalBytes: 32 * 1024 * 1024 });
  if (!walked.files.length) throw new Error("No supported text or source files were found in this project.");
  const contextFiles = chooseContextFiles(walked.files, { maxFiles: 24, maxCharacters: 32000, perFile: 3200 });
  return {
    fileCount: walked.files.length,
    sensitiveFilesCount: walked.sensitiveFiles.length,
    truncated: walked.truncated,
    stack: detectStack(walked.files).stack,
    contextFiles,
    fileList: walked.files.slice(0, 160).map(file => file.path)
  };
}

function buildFeaturePlanPrompt(input) {
  const features = input.features.map((feature, index) =>
    (index + 1) + ". [" + feature.priority.toUpperCase() + "] " + feature.id + " — " + feature.title + "\n   Request: " + feature.description
  ).join("\n");
  const context = input.contextFiles.map(file => "### FILE: " + file.path + "\n~~~text\n" + file.content + "\n~~~").join("\n\n");
  return [
    "You are the lead software architect for an implementation project managed by Auto Developer.",
    "Analyze the real repository and turn the user's requested features into a concrete, dependency-aware implementation plan.",
    "Project: " + input.name, "Repository: " + input.repository, "Branch: " + input.branch,
    "Detected stack: " + input.stack.join(", "),
    "Source files inspected: " + input.fileCount + ". Sensitive files excluded: " + input.sensitiveFilesCount + ".",
    "Project description: " + (input.description || "Not supplied."),
    "", "USER FEATURE BACKLOG:", features, "",
    "AVAILABLE FILE INVENTORY (partial when the repository is large):", input.fileList.join("\n"), "",
    "IMPLEMENTATION RULES:",
    "1. Base the plan on the supplied source snapshots. Do not invent existing modules, services, endpoints, database tables, or dependencies.",
    "2. Identify the current architecture and conventions before proposing changes.",
    "3. For each feature, identify likely files to create/modify, implementation approach, acceptance criteria, test cases, risks, and dependencies.",
    "4. Prioritize data integrity, security, backward compatibility, accessibility, and responsive behavior where relevant.",
    "5. Avoid unnecessary rewrites and dependencies. Explain any dependency that is genuinely required.",
    "6. Explicitly flag missing information, external services, migrations, secrets, or manual setup that cannot be inferred.",
    "7. Distinguish the plan from implementation: do not claim code has already been changed or tested.",
    "",
    "OUTPUT:",
    "First provide a concise architecture summary and an ordered implementation strategy.",
    "Then provide exactly one valid JSON block wrapped in <AUTO_DEVELOPER_FEATURE_PLAN> and </AUTO_DEVELOPER_FEATURE_PLAN>.",
    "The JSON schema must contain: {\"features\":[{\"id\":\"feature-1\",\"summary\":\"...\",\"approach\":\"...\",\"filesToCreate\":[],\"filesToModify\":[],\"acceptanceCriteria\":[],\"tests\":[],\"dependencies\":[],\"risk\":\"low|medium|high\"}],\"executionOrder\":[],\"globalRisks\":[],\"manualSteps\":[]}.",
    "Use the exact feature IDs supplied above and include every feature exactly once.",
    "", "REPOSITORY SOURCE CONTEXT:", context
  ].join("\n");
}

function buildFeatureImplementationPrompt(input) {
  const features = input.features.map((feature, index) =>
    (index + 1) + ". [" + feature.priority.toUpperCase() + "] " + feature.id + " — " + feature.title + "\nRequest: " + feature.description
  ).join("\n\n");
  const context = input.contextFiles.map(file => "### CONTEXT SNAPSHOT (NOT AUTHORITATIVE): " + file.path + "\n~~~text\n" + file.content + "\n~~~").join("\n\n");
  return [
    "You are implementing one approved feature for Auto Developer. You must modify the GitHub repository directly and push a commit. Do not return a patch.",
    "TARGET REPOSITORY: " + input.repository,
    "TARGET BRANCH: " + input.branch,
    "Project: " + input.name,
    "Detected stack: " + input.stack.join(", "),
    "Initial analyzed commit (context only; the branch may have advanced after earlier tasks): " + input.baseCommit,
    "",
    "APPROVED FEATURE:", features,
    "",
    "APPROVED IMPLEMENTATION PLAN:", String(input.planResponse || "No separate plan was returned.").slice(0, 18000),
    "",
    "MANDATORY GITHUB WORKFLOW:",
    "1. Use the connected GitHub tools to inspect the CURRENT HEAD of the target repository and branch, then read the actual current versions of every relevant file. The supplied snapshots below are only orientation and may be stale.",
    "2. Implement this feature directly in the GitHub repository using GitHub file/tree/commit operations. Do not produce a unified diff, code patch, patch block, or instructions for a human to apply.",
    "3. Preserve all earlier commits and changes. Create exactly one new commit for this feature, based on the latest branch HEAD, and push it directly to the target branch using a non-force update / expected-head check. If the branch moved during the operation, re-read it and safely rebuild the commit; never force-push.",
    "4. Add or update meaningful regression tests. Never delete, weaken, skip, or rewrite existing tests merely to make them pass.",
    "5. Follow repository conventions; preserve security, data integrity, backward compatibility, accessibility and responsive behavior.",
    "6. Do not change workflow files, secrets, credentials, .env files, lockfiles, dependency manifests, or dependency versions unless genuinely required by this feature. Explain any unavoidable setup separately.",
    "7. Do not claim a push succeeded unless the GitHub write operation succeeded and you have the exact resulting commit SHA.",
    "8. If GitHub tools are unavailable, repository access is denied, the branch is not the requested branch, or a safe push cannot be completed, STOP. Do not fall back to a patch. Explain the exact blocker.",
    "",
    "REQUIRED SUCCESS RECEIPT:",
    "Only after the commit is pushed, return exactly one machine-readable block:",
    "<AUTO_DEVELOPER_GITHUB_PUSH>",
    "{\"repository\":\"owner/repository\",\"branch\":\"main\",\"commit\":\"40-character-commit-sha\",\"url\":\"https://github.com/owner/repository/commit/sha\"}",
    "</AUTO_DEVELOPER_GITHUB_PUSH>",
    "Use the actual repository, branch and full 40-character SHA. Do not fabricate values. If no push occurred, do not emit this block.",
    "",
    "After the receipt, summarize the implementation, changed files, tests added, and any remaining manual setup.",
    "",
    "INITIAL SOURCE CONTEXT (reference only; fetch current files from GitHub before editing):", context
  ].join("\n");
}

function extractGithubPushReceipt(response) {
  const text = String(response || "");
  const openTag = "<AUTO_DEVELOPER_GITHUB_PUSH>";
  const closeTag = "</AUTO_DEVELOPER_GITHUB_PUSH>";
  const start = text.indexOf(openTag);
  const end = start < 0 ? -1 : text.indexOf(closeTag, start + openTag.length);
  if (start < 0 || end < 0) throw new Error("ChatGPT n'a fourni aucun reçu de push GitHub. Aucun patch local ne sera accepté.");
  let receipt;
  try { receipt = JSON.parse(text.slice(start + openTag.length, end).trim()); }
  catch { throw new Error("Le reçu de push GitHub n'est pas un JSON valide."); }
  const repository = String(receipt.repository || "").trim();
  const branch = String(receipt.branch || "").trim();
  const commit = String(receipt.commit || "").trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error("Le reçu GitHub contient un nom de dépôt invalide.");
  if (!/^[a-f0-9]{40}$/i.test(commit)) throw new Error("Le reçu GitHub doit contenir le SHA complet de 40 caractères du commit poussé.");
  if (!branch) throw new Error("Le reçu GitHub ne précise pas la branche poussée.");
  return { repository, branch, commit: commit.toLowerCase(), url: String(receipt.url || "").trim() };
}

async function attachGithubRemote(input) {
  const parsed = normalizeGithubRepoUrl(input.repoUrl);
  const current = await git(input.workspacePath, ["remote", "get-url", "origin"]).catch(() => null);
  if (current) {
    if (String(current.stdout || "").trim().replace(/\.git$/i, "") === parsed.url.replace(/\.git$/i, "")) {
      return { repoUrl: parsed.url, alreadyConfigured: true };
    }
    throw new Error("This project already has an origin remote. It will not be replaced automatically.");
  }
  await git(input.workspacePath, ["remote", "add", "origin", parsed.url]);
  return { repoUrl: parsed.url, alreadyConfigured: false };
}

module.exports = {
  slugifyProjectName, normalizeFeatureRequests, createLocalFeatureProject,
  collectFeatureContext, buildFeaturePlanPrompt, buildFeatureImplementationPrompt, extractGithubPushReceipt, attachGithubRemote
};
