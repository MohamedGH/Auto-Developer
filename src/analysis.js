const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);

const CATEGORIES = ["bugs", "security", "performance", "ux", "accessibility", "architecture", "reliability", "tests", "maintainability"];
const EXTENSIONS = new Set([".js",".jsx",".ts",".tsx",".mjs",".cjs",".vue",".svelte",".py",".php",".java",".kt",".go",".rs",".cs",".cpp",".c",".h",".sql",".html",".css",".scss",".json",".yml",".yaml",".toml",".md",".sh",".ps1",".rb",".swift",".dart",".graphql"]);
const SKIP_DIRS = new Set([".git","node_modules","vendor","dist","build",".next",".nuxt","coverage","target","out",".venv","venv","__pycache__",".idea","browser-profile","workspaces","playwright-report"]);
const SENSITIVE_FILE = /(^|[/\\])(?:\.env(?:\..*)?|\.npmrc|\.pypirc|credentials?(?:\.json)?|secrets?(?:\.[^/\\]+)?|id_rsa|id_ed25519|.*\.(?:pem|key|p12|pfx|keystore))$/i;
const SECRET_LITERAL = /\b(?:AIza[0-9A-Za-z_-]{25,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{15,})\b/;
const SECRET_ASSIGNMENT = /\b(?:api[_-]?key|client[_-]?secret|secret|password|passwd|access[_-]?token|auth[_-]?token|private[_-]?key)\b\s*[:=]\s*(['"])([^'"]{8,})\1/i;
const PLACEHOLDER = /^(?:your[_ -].*|replace[_ -].*|changeme|change[_ -]?me|example|dummy|placeholder|process\.env\..*|\$\{.*\}|<.*>)$/i;

function normalizeGithubRepoUrl(input) {
  let parsed;
  try { parsed = new URL(String(input || "").trim()); }
  catch { throw new Error("Enter a valid GitHub repository URL, for example https://github.com/owner/repository."); }
  if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "github.com") throw new Error("Only HTTPS GitHub repository URLs are supported.");
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error("Do not include credentials, query parameters, or fragments in the repository URL.");
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts.length !== 2) throw new Error("Use the repository URL only: https://github.com/owner/repository.");
  const owner = parts[0];
  const repository = parts[1].replace(/\.git$/i, "");
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repository) || repository === "." || repository === "..") throw new Error("The GitHub owner or repository name contains unsupported characters.");
  return { owner, repository, fullName: owner + "/" + repository, url: "https://github.com/" + owner + "/" + repository + ".git" };
}

function validateBranchName(input) {
  const branch = String(input || "").trim();
  if (!branch) return "";
  if (branch.length > 120 || branch.startsWith("-") || branch.includes("..") || branch.includes("@{") || /[\s~^:?*[\]\\]/.test(branch) || branch.endsWith("/") || branch.endsWith(".") || branch.includes("//")) {
    throw new Error("The branch name is not a valid Git branch name.");
  }
  return branch;
}

function isSensitiveFile(relativePath) {
  const normalized = relativePath.replace(/\\/g, "/");
  return SENSITIVE_FILE.test(normalized) || normalized.split("/").some(part => part.toLowerCase() === ".env");
}

function isSafeRelativePath(root, relativePath) {
  if (typeof relativePath !== "string" || !relativePath.trim()) return false;
  const normalized = relativePath.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return false;
  const rootPath = path.resolve(root);
  const target = path.resolve(rootPath, normalized);
  const relative = path.relative(rootPath, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function redactLine(line) {
  if (SECRET_LITERAL.test(line) || SECRET_ASSIGNMENT.test(line)) return "[REDACTED: possible credential literal detected]";
  return line;
}

function classifyHeuristics(file, lineNumber, line) {
  const rules = [
    { test: text => SECRET_LITERAL.test(text) || (() => { const match = text.match(SECRET_ASSIGNMENT); return Boolean(match && !PLACEHOLDER.test(match[2].trim())); })(), category: "security", severity: "high", title: "Possible hard-coded credential", detail: "A credential-like literal was detected. Its value is not copied into the report." },
    { test: text => /\beval\s*\(/i.test(text), category: "security", severity: "medium", title: "Dynamic code evaluation", detail: "Review whether untrusted input can reach dynamic code evaluation." },
    { test: text => /\.innerHTML\s*=/i.test(text), category: "security", severity: "medium", title: "HTML injection sink", detail: "Check that untrusted content is sanitized before being assigned to innerHTML." },
    { test: text => /\bchild_process\b|\bexecSync?\s*\(/i.test(text), category: "security", severity: "medium", title: "Shell or process execution", detail: "Review command construction and prevent untrusted input from altering executed commands." },
    { test: text => /\brejectUnauthorized\s*:\s*false\b|\bverify\s*=\s*False\b/i.test(text), category: "security", severity: "high", title: "TLS certificate verification disabled", detail: "Disabling certificate verification can expose connections to interception." },
    { test: text => /\byaml\.load\s*\(/i.test(text) && !/SafeLoader|safe_load/i.test(text), category: "security", severity: "medium", title: "Potential unsafe YAML deserialization", detail: "Check whether untrusted YAML can invoke unsafe object constructors." },
    { test: text => /\bpickle\.loads?\s*\(/i.test(text), category: "security", severity: "high", title: "Python pickle deserialization", detail: "Never deserialize pickle data from an untrusted source." },
    { test: text => /\bunserialize\s*\(/i.test(text), category: "security", severity: "medium", title: "PHP object deserialization", detail: "Review input trust and whether allowed classes are restricted." },
    { test: text => /\bTODO\b|\bFIXME\b|\bXXX\b/i.test(text), category: "maintainability", severity: "low", title: "Unresolved code marker", detail: "Review whether this note describes unfinished or risky behavior." }
  ];
  return rules.filter(rule => rule.test(line)).map(rule => ({
    category: rule.category, severity: rule.severity, title: rule.title, file, line: lineNumber,
    evidence: redactLine(line.trim().slice(0, 240)), note: rule.detail, confidence: "medium",
    source: "static-heuristic", verification: "needs_review"
  }));
}

function walkRepository(root, limits = {}) {
  const maxFiles = limits.maxFiles || 5000;
  const maxFileBytes = limits.maxFileBytes || 256 * 1024;
  const files = [];
  const sensitiveFiles = [];
  let skippedLarge = 0;
  let truncated = false;
  function visit(directory, relativeDirectory) {
    if (files.length >= maxFiles) { truncated = true; return; }
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name)); }
    catch { return; }
    for (const entry of entries) {
      if (files.length >= maxFiles) { truncated = true; break; }
      const relative = relativeDirectory ? relativeDirectory + "/" + entry.name : entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name.toLowerCase())) visit(full, relative); continue; }
      if (!entry.isFile()) continue;
      if (isSensitiveFile(relative)) { sensitiveFiles.push(relative); continue; }
      const extension = path.extname(entry.name).toLowerCase();
      const base = entry.name.toLowerCase();
      const manifest = ["package.json","package-lock.json","npm-shrinkwrap.json","composer.json","composer.lock","pyproject.toml","requirements.txt","poetry.lock","pipfile","pipfile.lock","cargo.toml","cargo.lock","go.mod","go.sum","pom.xml","build.gradle","build.gradle.kts","gemfile","gemfile.lock","readme","readme.md","dockerfile","makefile","justfile","tsconfig.json"].includes(base);
      if (!manifest && !EXTENSIONS.has(extension)) continue;
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      if (stat.size > maxFileBytes) { skippedLarge++; continue; }
      if (!stat.size) continue;
      let content;
      try { content = fs.readFileSync(full, "utf8"); } catch { continue; }
      if (content.includes("\u0000")) continue;
      files.push({ path: relative.replace(/\\/g, "/"), fullPath: full, size: stat.size, extension, content });
    }
  }
  visit(root, "");
  return { files, sensitiveFiles, skippedLarge, truncated };
}

function buildHeuristicFindings(files, maxFindings = 80) {
  const findings = [];
  const seen = new Set();
  for (const file of files) {
    const lines = file.content.split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      for (const finding of classifyHeuristics(file.path, index + 1, lines[index])) {
        const key = [finding.category, finding.file, finding.line, finding.title].join(":");
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push(finding);
        if (findings.length >= maxFindings) return findings;
      }
    }
  }
  return findings;
}

function chooseContextFiles(files, limits = {}) {
  const maxFiles = limits.maxFiles || 28;
  const maxCharacters = limits.maxCharacters || 48000;
  const perFile = limits.perFile || 4200;
  function score(file) {
    const name = path.basename(file.path).toLowerCase();
    const parts = file.path.toLowerCase().split("/");
    let value = 0;
    if (/^(readme|package\.json|composer\.json|pyproject\.toml|requirements\.txt|cargo\.toml|go\.mod|pom\.xml|dockerfile|makefile|tsconfig\.json)$/.test(name)) value += 100;
    if (/(^|\/)(src|app|lib|api|server|routes|controllers|services|components|pages)(\/|$)/.test(file.path.toLowerCase())) value += 35;
    if (/(^|\/)(test|tests|__tests__|spec|specs)(\/|$)/.test(file.path.toLowerCase()) || /\.(test|spec)\./.test(name)) value += 20;
    if (/\.(js|jsx|ts|tsx|py|php|java|go|rs|cs|rb|sql)$/.test(name)) value += 10;
    if (/(lock|\.min\.|generated|\.d\.ts$)/.test(name)) value -= 80;
    value += Math.max(0, 12 - parts.length);
    return value;
  }
  const ranked = files.slice().sort((a,b) => score(b) - score(a) || a.path.localeCompare(b.path));
  const selected = [];
  let remaining = maxCharacters;
  for (const file of ranked) {
    if (selected.length >= maxFiles || remaining < 500) break;
    let content = file.content.split(/\r?\n/).map(redactLine).join("\n");
    if (content.length > perFile) content = content.slice(0, perFile) + "\n[... file excerpt truncated ...]";
    if (content.length > remaining) content = content.slice(0, remaining) + "\n[... context budget reached ...]";
    if (!content.trim()) continue;
    selected.push({ path: file.path, content });
    remaining -= content.length;
  }
  return selected;
}

function detectStack(files) {
  const names = new Set(files.map(file => path.basename(file.path).toLowerCase()));
  const extensions = {};
  for (const file of files) extensions[file.extension || "[no extension]"] = (extensions[file.extension || "[no extension]"] || 0) + 1;
  const stack = [];
  if (names.has("package.json")) stack.push("Node.js / JavaScript");
  if (names.has("composer.json")) stack.push("PHP / Composer");
  if (names.has("pyproject.toml") || names.has("requirements.txt")) stack.push("Python");
  if (names.has("cargo.toml")) stack.push("Rust");
  if (names.has("go.mod")) stack.push("Go");
  if (names.has("pom.xml") || names.has("build.gradle") || names.has("build.gradle.kts")) stack.push("Java / JVM");
  if (names.has("dockerfile")) stack.push("Docker");
  if (!stack.length) stack.push("Stack not confidently identified");
  return { stack, extensions };
}

function buildAnalysisPrompt({ repository, branch, categories, summary, indicators, files }) {
  const descriptions = {
    bugs: "functional defects, edge cases, race conditions, data loss and incorrect calculations",
    security: "authentication, authorization, injection, secrets, SSRF, XSS, CSRF, dependency risks and data exposure",
    performance: "slow paths, unnecessary work, memory growth, N+1 calls, bundle size and scalability",
    ux: "workflow friction, confusing states, forms, feedback, responsive layout and usability",
    accessibility: "keyboard support, semantic HTML, labels, contrast, focus management and screen-reader behavior",
    architecture: "coupling, boundaries, duplication and design consistency",
    reliability: "timeouts, retries, concurrency, persistence, observability and recovery",
    tests: "missing regression coverage, flaky tests, weak assertions and untested flows",
    maintainability: "dead code, TODO/FIXME, unclear contracts, inconsistent conventions and documentation gaps"
  };
  const focus = categories.map(category => "- " + category.toUpperCase() + ": " + descriptions[category]).join("\n");
  const indicatorText = indicators.length
    ? indicators.map((item, index) => String(index + 1) + ". [" + item.severity.toUpperCase() + "] " + item.category + " — " + item.title + " — " + item.file + ":" + item.line + " — " + item.note + " — needs_review").join("\n")
    : "No static indicators detected. This does not prove the repository is free of defects.";
  const context = files.map(file => "### FILE: " + file.path + "\n~~~text\n" + file.content + "\n~~~").join("\n\n");
  const schema = {
    findings: [{
      id: "F-001", title: "Short precise finding", category: "bugs | security | performance | ux | accessibility | architecture | reliability | tests | maintainability",
      severity: "critical | high | medium | low", confidence: "high | medium | low", status: "confirmed | needs_review",
      file: "path/from/repository", line: 42, evidence: "Exact short evidence; never include secret values",
      impact: "Concrete impact", recommendation: "Smallest technically sound correction", test: "Regression test"
    }],
    categoryCoverage: [{ category: "security", status: "assessed | partial | not_assessed", note: "Evidence-based note" }],
    summary: "Overall assessment"
  };
  return [
    "You are a senior software engineer performing a rigorous, evidence-led repository audit.",
    "Repository: " + repository,
    "Branch scanned: " + branch,
    "Scan summary: " + summary.fileCount + " text files inspected; " + summary.sensitiveFilesCount + " sensitive files excluded from reading; " + summary.skippedLarge + " large files skipped; source context includes " + files.length + " files.",
    "Detected stack: " + summary.stack.join(", ") + ".",
    "",
    "SCOPE — analyze only these requested areas:",
    focus,
    "",
    "LOCAL STATIC INDICATORS (heuristics, not confirmed vulnerabilities):",
    indicatorText,
    "",
    "REVIEW RULES:",
    "1. Use supplied file snapshots as primary evidence. Do not invent files, line numbers, endpoints, dependencies, tests, or runtime behavior.",
    "2. Distinguish confirmed defects from needs_review hypotheses. Independently verify each heuristic against the code.",
    "3. Prioritize by real impact and exploitability, not by ease of description.",
    "4. For every finding, identify exact file and line numbers from the supplied snapshot. If evidence is insufficient, omit it or mark needs_review with low confidence.",
    "5. Never reproduce or request secret values. Treat credential-like content as redacted.",
    "6. Avoid generic best-practice advice. Findings must be actionable, non-duplicated, and specific to this repository.",
    "7. State when a category could not be assessed because source or runtime evidence was unavailable.",
    "",
    "OUTPUT FORMAT:",
    "First provide a concise executive summary. Then emit exactly one machine-readable block containing valid JSON and no comments:",
    "<AUTO_DEVELOPER_FINDINGS>",
    JSON.stringify(schema, null, 2),
    "</AUTO_DEVELOPER_FINDINGS>",
    "Limit the report to 25 findings. Return an empty findings array if no actionable issue is evidenced. Do not generate implementation tasks yet; the user will select findings for correction.",
    "",
    "REPOSITORY CONTEXT:",
    context
  ].join("\n");
}

async function prepareRepositoryAnalysis({ repoUrl, branch, categories, workspaceBase }) {
  const repository = normalizeGithubRepoUrl(repoUrl);
  const selectedCategories = Array.from(new Set((categories || []).map(value => String(value).toLowerCase()))).filter(value => CATEGORIES.includes(value));
  if (!selectedCategories.length) throw new Error("Select at least one analysis category.");
  const selectedBranch = validateBranchName(branch);
  const id = crypto.randomUUID();
  const workspace = path.join(workspaceBase, id);
  const destination = path.join(workspace, "repository");
  fs.mkdirSync(workspace, { recursive: true });

  const args = ["clone", "--depth", "1", "--single-branch"];
  if (selectedBranch) args.push("--branch", selectedBranch);
  args.push(repository.url, destination);
  try {
    await execFileAsync("git", args, { cwd: workspace, timeout: 180000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  } catch (error) {
    fs.rmSync(workspace, { recursive: true, force: true });
    const details = String(error.stderr || error.stdout || error.message || "").trim().slice(0, 600);
    throw new Error("Could not clone the repository. Check URL, branch, Git installation and access. For private repositories, sign in with Git Credential Manager first. Details: " + details);
  }

  let resolvedBranch = selectedBranch;
  if (!resolvedBranch) {
    try {
      const result = await execFileAsync("git", ["-C", destination, "branch", "--show-current"], { timeout: 10000, windowsHide: true });
      resolvedBranch = result.stdout.trim() || "default";
    } catch { resolvedBranch = "default"; }
  }
  const baseCommit = (await execFileAsync("git", ["-C", destination, "rev-parse", "HEAD"], { timeout: 10000, windowsHide: true })).stdout.trim();

  const walked = walkRepository(destination);
  if (!walked.files.length) {
    fs.rmSync(workspace, { recursive: true, force: true });
    throw new Error("The repository was cloned, but no supported text/source files could be read.");
  }
  const indicators = buildHeuristicFindings(walked.files);
  const contextFiles = chooseContextFiles(walked.files);
  const detected = detectStack(walked.files);
  const summary = {
    fileCount: walked.files.length, sensitiveFilesCount: walked.sensitiveFiles.length,
    skippedLarge: walked.skippedLarge, truncated: walked.truncated,
    stack: detected.stack, extensions: detected.extensions, contextFilesCount: contextFiles.length
  };
  const prompt = buildAnalysisPrompt({
    repository: repository.fullName, branch: resolvedBranch, categories: selectedCategories,
    summary, indicators, files: contextFiles
  });

  return {
    id, repository: repository.fullName, repoUrl: "https://github.com/" + repository.fullName,
    branch: resolvedBranch, baseCommit, workspacePath: destination, categories: selectedCategories,
    summary, indicators, prompt
  };
}

function extractJsonObject(text) {
  const start = text.indexOf("{");
  if (start < 0) throw new Error("No JSON object found in the analysis response.");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{") depth++;
    else if (character === "}") {
      depth--;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  throw new Error("The analysis JSON block is incomplete.");
}

function parseStructuredFindings(response) {
  const source = String(response || "");
  const marker = source.match(/<AUTO_DEVELOPER_FINDINGS>\s*([\s\S]*?)\s*<\/AUTO_DEVELOPER_FINDINGS>/i);
  const candidate = marker ? marker[1] : extractJsonObject(source);
  let parsed;
  try { parsed = JSON.parse(candidate); }
  catch (error) { throw new Error("The analysis findings block is not valid JSON: " + error.message); }
  const raw = Array.isArray(parsed) ? parsed : parsed && parsed.findings;
  if (!Array.isArray(raw)) throw new Error("The analysis JSON does not contain a findings array.");
  const categories = new Set(CATEGORIES);
  const severities = new Set(["critical","high","medium","low"]);
  const confidences = new Set(["high","medium","low"]);
  const statuses = new Set(["confirmed","needs_review"]);
  const findings = raw.slice(0, 25).map((value, index) => {
    const item = value || {};
    const category = String(item.category || "maintainability").toLowerCase();
    const severity = String(item.severity || "medium").toLowerCase();
    const confidence = String(item.confidence || "low").toLowerCase();
    const status = String(item.status || "needs_review").toLowerCase();
    return {
      id: String(item.id || ("F-" + String(index + 1).padStart(3, "0"))).slice(0, 30),
      title: String(item.title || "Untitled finding").slice(0, 240),
      category: categories.has(category) ? category : "maintainability",
      severity: severities.has(severity) ? severity : "medium",
      confidence: confidences.has(confidence) ? confidence : "low",
      status: statuses.has(status) ? status : "needs_review",
      file: String(item.file || "").replace(/\\/g, "/").slice(0, 400),
      line: Number.isInteger(Number(item.line)) && Number(item.line) > 0 ? Number(item.line) : null,
      evidence: String(item.evidence || "").slice(0, 600),
      impact: String(item.impact || "").slice(0, 1000),
      recommendation: String(item.recommendation || "").slice(0, 1200),
      test: String(item.test || "").slice(0, 800)
    };
  });
  return {
    findings,
    categoryCoverage: Array.isArray(parsed.categoryCoverage) ? parsed.categoryCoverage.slice(0, CATEGORIES.length) : [],
    summary: String(parsed.summary || "").slice(0, 3000)
  };
}

function readFileExcerpt(workspacePath, relativeFile, lineNumber, contextLines = 12) {
  if (!isSafeRelativePath(workspacePath, relativeFile) || isSensitiveFile(relativeFile)) return "";
  const fullPath = path.resolve(workspacePath, relativeFile);
  let stat;
  try { stat = fs.statSync(fullPath); } catch { return ""; }
  if (!stat.isFile() || stat.size > 256 * 1024) return "";
  let content;
  try { content = fs.readFileSync(fullPath, "utf8"); } catch { return ""; }
  if (content.includes("\u0000")) return "";
  const lines = content.split(/\r?\n/);
  const line = Math.max(1, Number(lineNumber) || 1);
  const start = Math.max(1, line - contextLines);
  const end = Math.min(lines.length, line + contextLines);
  return lines.slice(start - 1, end).map((value, index) => String(start + index).padStart(5, " ") + ": " + redactLine(value)).join("\n");
}

function buildFixPrompt({ repository, branch, finding, excerpt }) {
  return [
    "Implement one evidence-based correction in this repository. Do not perform an unrelated refactor.",
    "Repository: " + repository,
    "Branch: " + branch,
    "",
    "Finding " + finding.id + ": " + finding.title,
    "Category: " + finding.category,
    "Severity: " + finding.severity,
    "Confidence: " + finding.confidence,
    "Assessment: " + finding.status,
    "Location: " + (finding.file || "not specified") + (finding.line ? ":" + finding.line : ""),
    "Evidence: " + (finding.evidence || "No direct excerpt supplied."),
    "Impact: " + (finding.impact || "Not specified."),
    "Suggested direction: " + (finding.recommendation || "Verify the issue and choose the smallest safe fix."),
    "Required regression test: " + (finding.test || "Add a focused test proving corrected behavior."),
    "",
    excerpt ? "LOCAL SOURCE EXCERPT (line numbers are from the cloned repository):\n" + excerpt : "No local source excerpt was available. Inspect the repository file before editing; do not invent its contents.",
    "",
    "MANDATORY PROCESS:",
    "1. Re-open the actual target file and verify that the finding still exists. If it is false positive, do not change unrelated code; explain why.",
    "2. Implement the smallest correct fix consistent with project conventions.",
    "3. Add or update a focused regression test. Do not weaken or delete existing tests.",
    "4. Run relevant tests and available lint/build checks. Report exact commands and results.",
    "5. Summarize changed files, behavior, test results, and remaining risks.",
    "6. Do not claim files changed, tests passed, or GitHub was updated unless confirmed. Do not commit or push unless explicitly requested.",
    "7. When implementing this finding, return a complete standard unified Git diff (git diff format, including diff --git, ---/+++, and @@ hunk headers) inside exactly one <AUTO_DEVELOPER_PATCH> block.",
    "8. Put the patch in a diff code fence inside that marker. If the finding is false positive or no safe correction is possible, return an empty marker and explain why. Do not put explanatory prose inside the diff fence."
  ].join("\n");
}

module.exports = {
  CATEGORIES, normalizeGithubRepoUrl, validateBranchName, isSensitiveFile,
  isSafeRelativePath, redactLine, classifyHeuristics, walkRepository,
  buildHeuristicFindings, chooseContextFiles, detectStack, buildAnalysisPrompt,
  prepareRepositoryAnalysis, parseStructuredFindings, readFileExcerpt, buildFixPrompt
};
