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
  const context = input.contextFiles.map(file => "### FILE: " + file.path + "\n~~~text\n" + file.content + "\n~~~").join("\n\n");
  return [
    "Implement the user's approved feature backlog in the repository below. You are proposing code changes for Auto Developer to validate and apply locally.",
    "Repository: " + input.repository, "Branch: " + input.branch, "Project: " + input.name,
    "Detected stack: " + input.stack.join(", "), "Base commit: " + input.baseCommit,
    "", "REQUESTED FEATURES:", features,
    "", "ARCHITECTURE AND IMPLEMENTATION PLAN FROM THE PREVIOUS REVIEW:",
    String(input.planResponse || "No separate plan was returned. Derive a conservative plan from the source context.").slice(0, 18000),
    "", "CURRENT SOURCE SNAPSHOTS:", context,
    "", "MANDATORY IMPLEMENTATION REQUIREMENTS:",
    "1. Inspect the repository's actual structure and follow its naming, architecture, coding, styling, and testing conventions.",
    "2. Implement all requested features coherently. Do not silently omit a feature; explicitly explain any blocked requirement.",
    "3. Keep the diff focused. Preserve existing behavior and public interfaces unless a requested feature requires a deliberate compatible change.",
    "4. Add or update meaningful regression tests for changed behavior. Do not delete, weaken, skip, or rewrite existing tests merely to make them pass.",
    "5. Include loading, empty, success, and error states where relevant; make UI responsive and keyboard accessible.",
    "6. Validate input and permissions at the correct trust boundary. Never hardcode credentials or introduce insecure defaults.",
    "7. Add database migrations only when the project actually uses a migration system. Do not invent production secrets or infrastructure.",
    "8. Do not modify .github/workflows, credentials, .env files, lockfiles, package manifests, or dependency versions unless a feature genuinely requires it. Explain required dependency changes separately instead of changing them silently.",
    "9. If a necessary file is not in the supplied context, do not fabricate its contents. Prefer a small new file over replacing a large unseen file.",
    "10. Do not claim files have been changed, tests have been executed, or GitHub has been updated. Auto Developer will apply and validate the patch locally.",
    "11. Return one complete standard unified Git diff applicable to the exact base commit above, containing every file change for this feature.",
    "12. Return the patch inside exactly one <AUTO_DEVELOPER_PATCH> block with a diff code fence. Put no explanatory text inside the diff fence. If the task cannot be implemented safely, return an empty marker and explain why.",
    "", "After the patch, summarize the implementation, tests added, remaining manual setup, and any feature not completed."
  ].join("\n");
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
  collectFeatureContext, buildFeaturePlanPrompt, buildFeatureImplementationPrompt, attachGithubRemote
};
