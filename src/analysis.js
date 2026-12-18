const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);

const CATEGORIES = ["bugs", "security", "performance", "ux", "accessibility", "architecture", "reliability", "tests", "maintainability"];
const EXTENSIONS = new Set([".js",".jsx",".ts",".tsx",".mjs",".cjs",".vue",".svelte",".py",".php",".java",".kt",".go",".rs",".cs",".cpp",".c",".h",".sql",".html",".css",".scss",".json",".yml",".yaml",".toml",".md",".sh",".ps1",".rb",".swift",".dart",".graphql",".xml",".gradle",".hcl",".tf",".ini",".conf",".properties",".config",".dockerignore"]);
const SKIP_DIRS = new Set([".git","node_modules","vendor","dist","build",".next",".nuxt","coverage","target","out",".venv","venv","__pycache__",".idea","browser-profile","workspaces","playwright-report"]);
const SENSITIVE_FILE = /(^|[/\\])(?:\.env(?:\..*)?|\.npmrc|\.pypirc|credentials?(?:\.json)?|secrets?(?:\.[^/\\]+)?|id_rsa|id_ed25519|.*\.(?:pem|key|p12|pfx|keystore))$/i;
const SECRET_LITERAL = /\b(?:AIza[0-9A-Za-z_-]{25,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{30,}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{15,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/;
const SECRET_ASSIGNMENT = /\b(?:api[_-]?key|client[_-]?secret|secret(?:[_-]?key)?|password|passwd|access[_-]?(?:token|key)|auth[_-]?(?:token|key)|refresh[_-]?token|private[_-]?key|jwt[_-]?secret|encryption[_-]?key|signing[_-]?key|aws_secret_access_key|authorization|token)\b\s*[:=]\s*(['"])([^'"]{6,})\1/i;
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
  const credential = String(line || "").match(SECRET_ASSIGNMENT);
  if (SECRET_LITERAL.test(line) || (credential && !isPlaceholderCredential(credential[2]))) {
    return "[REDACTED: possible credential literal detected]";
  }
  return line;
}

function makeHeuristicFinding(file, lineNumber, line, rule) {
  return {
    category: rule.category,
    severity: rule.severity,
    title: rule.title,
    file,
    line: lineNumber,
    evidence: redactLine(String(line || "").trim().slice(0, 240)),
    note: rule.detail,
    confidence: rule.confidence || "medium",
    source: "static-heuristic",
    verification: "needs_review"
  };
}

function isCommentOnlyLine(file, line) {
  const text = String(line || "").trim();
  if (!text) return true;
  const extension = path.extname(file).toLowerCase();
  if ([".py", ".rb", ".sh", ".ps1", ".yml", ".yaml", ".toml"].includes(extension) && text.startsWith("#")) return true;
  if (extension === ".sql" && text.startsWith("--")) return true;
  if ([".html", ".vue", ".svelte"].includes(extension) && text.startsWith("<!--")) return true;
  if ([".css", ".scss"].includes(extension) && (text.startsWith("/*") || text.startsWith("*"))) return true;
  if (text.startsWith("//") || text.startsWith("/*") || text.startsWith("*/") || text.startsWith("* ")) return true;
  return false;
}

function isPlaceholderCredential(value) {
  const normalized = String(value || "").trim();
  return PLACEHOLDER.test(normalized) ||
    /^(?:test|demo|sample|fake|not[-_ ]?a[-_ ]?secret|redacted|xxx+|123456|password)$/i.test(normalized) ||
    normalized.includes("$" + "{");
}

function classifyHeuristics(file, lineNumber, line) {
  const text = String(line || "");
  const findings = [];
  const add = rule => findings.push(makeHeuristicFinding(file, lineNumber, text, rule));
  const commentOnly = isCommentOnlyLine(file, text);

  if (/\bTODO\b|\bFIXME\b|\bXXX\b/i.test(text)) {
    add({ category: "maintainability", severity: "low", confidence: "high", title: "Unresolved code marker", detail: "Review whether this note describes unfinished behavior, a known defect, or a security-sensitive follow-up." });
  }
  if (commentOnly) return findings;

  const credential = text.match(SECRET_ASSIGNMENT);
  if ((SECRET_LITERAL.test(text) || credential) &&
      !(credential && isPlaceholderCredential(credential[2]))) {
    add({ category: "security", severity: "high", confidence: "high", title: "Possible hard-coded credential", detail: "A credential-like literal was detected. Its value is redacted; verify whether it is active and rotate it if exposed." });
  }

  if (/\beval\s*\(|\bnew\s+Function\s*\(/i.test(text)) {
    add({ category: "security", severity: "medium", confidence: "medium", title: "Dynamic code evaluation", detail: "Trace whether attacker-controlled or externally supplied data can reach this dynamic code execution sink." });
  }
  if (/\.innerHTML\s*=|dangerouslySetInnerHTML\s*=|insertAdjacentHTML\s*\(|document\.write\s*\(/i.test(text)) {
    add({ category: "security", severity: "medium", confidence: "medium", title: "HTML injection sink", detail: "Trace the value back to its source. Use text rendering or a context-aware sanitizer for untrusted HTML." });
  }

  const shellCall = text.match(/\b(exec|execSync|spawn|spawnSync)\s*\((.*)/i);
  if (shellCall) {
    const commandPart = shellCall[2];
    const interpolated = /\x60[^\x60]*\$\{|["'][^"']*["']\s*\+|%\s*(?:\w|[({])/i.test(commandPart);
    const shellOption = /\bshell\s*:\s*true\b/i.test(text);
    add({
      category: "security",
      severity: interpolated || shellOption ? "high" : "medium",
      confidence: interpolated || shellOption ? "medium" : "low",
      title: interpolated || shellOption ? "Potential command injection" : "Process execution requires input review",
      detail: interpolated || shellOption
        ? "Avoid building shell commands from values. Prefer fixed executables with argument arrays and shell:false; validate any externally controlled arguments."
        : "Process execution is not inherently vulnerable. Trace the command and arguments to confirm that untrusted input cannot alter the operation."
    });
  }

  if (/\brejectUnauthorized\s*:\s*false\b|\bverify\s*=\s*False\b/i.test(text)) {
    add({ category: "security", severity: "high", confidence: "high", title: "TLS certificate verification disabled", detail: "Disabling certificate verification permits server impersonation and interception. Remove the override outside tightly controlled tests." });
  }
  if (/\byaml\.load\s*\(/i.test(text) && !/\b(?:SafeLoader|safe_load)\b/i.test(text)) {
    add({ category: "security", severity: "high", confidence: "medium", title: "Potential unsafe YAML deserialization", detail: "Use yaml.safe_load or an explicitly safe loader when YAML may be supplied by an untrusted source." });
  }
  if (/\bpickle\.loads?\s*\(/i.test(text)) {
    add({ category: "security", severity: "high", confidence: "high", title: "Python pickle deserialization", detail: "Pickle can execute code during deserialization. Never load pickle data from an untrusted or user-controlled source." });
  }
  if (/\bunserialize\s*\(/i.test(text)) {
    add({ category: "security", severity: "high", confidence: "medium", title: "PHP object deserialization", detail: "Do not unserialize untrusted input. Prefer a data-only format and constrain allowed classes when legacy compatibility is required." });
  }
  const sqlOnLine = /(?:\b(?:query|execute|raw|whereRaw|queryRawUnsafe|executeSqlRaw|fromSqlRaw|executeRaw)\s*\(|\.query\s*\()\s*(?:\x60[^\x60]*\$\{|f["'][^"']*\{|["'][^"']*\$[A-Za-z_]\w*[^"']*["']|["'][^"']*["']\s*(?:\+|%))/i;
  if (sqlOnLine.test(text)) {
    add({ category: "security", severity: "high", confidence: "medium", title: "Potential SQL injection", detail: "The query appears to be assembled through interpolation or concatenation. Use parameterized queries and bind all data values." });
  }

  if (/(?:fetch|axios\.(?:get|post|put|delete|request)|https?\.request)\s*\(\s*(?:req|request)\.(?:query|body|params)\b/i.test(text)) {
    add({ category: "security", severity: "high", confidence: "medium", title: "Potential server-side request forgery (SSRF)", detail: "A request destination appears to come directly from client input. Enforce an allowlist, block private/link-local ranges, and validate redirects." });
  }
  if (/\b(?:res|response)\.redirect\s*\(\s*(?:req|request)\.(?:query|body|params)\b/i.test(text)) {
    add({ category: "security", severity: "medium", confidence: "medium", title: "Potential open redirect", detail: "Do not redirect directly to a client-supplied URL. Resolve destinations against an allowlist or use application-owned route identifiers." });
  }
  if (/\b(?:cors|Access-Control-Allow-Origin)\b/i.test(text) &&
      /origin\s*:\s*["']?\*|Access-Control-Allow-Origin["']\s*,\s*["']\*/i.test(text) &&
      /credentials\s*:\s*true|Access-Control-Allow-Credentials["']\s*,\s*["']true/i.test(text)) {
    add({ category: "security", severity: "high", confidence: "medium", title: "Wildcard CORS combined with credentials", detail: "A wildcard origin must not be used with credentialed cross-origin access. Restrict origins to explicit trusted domains." });
  }
  if (/\bjwt\.decode\s*\(/i.test(text)) {
    add({ category: "security", severity: "medium", confidence: "low", title: "JWT decoded without visible signature verification", detail: "jwt.decode does not verify a token signature. Use jwt.verify with an explicit algorithm and validate issuer, audience, and expiry before trusting claims." });
  }
  if (/\b(?:createHash|hashlib\.new)\s*\(\s*["'](?:md5|sha1)["']|\b(?:md5|sha1)\s*\(\s*(?:\$?password|passwd|user\.password)/i.test(text)) {
    add({ category: "security", severity: "high", confidence: "medium", title: "Weak password hashing algorithm", detail: "MD5 and SHA-1 are unsuitable for password storage. Use a password hashing function such as Argon2id, scrypt, or bcrypt with an appropriate work factor." });
  }
  if (/\b(?:token|secret|nonce|session|resetToken)\w*\s*[:=]\s*Math\.random\s*\(/i.test(text)) {
    add({ category: "security", severity: "medium", confidence: "medium", title: "Insecure randomness for a security-sensitive value", detail: "Math.random is not cryptographically secure. Use a cryptographic random-number generator for tokens, secrets, and session identifiers." });
  }
  if (/\b(?:readFile|writeFile|unlink|createReadStream|createWriteStream)\s*\(\s*(?:req|request)\.(?:query|body|params)\b/i.test(text)) {
    add({ category: "security", severity: "high", confidence: "medium", title: "Potential path traversal in file access", detail: "A filesystem path appears to use client-controlled input. Resolve it against a fixed base directory and verify the final path remains inside that directory." });
  }
  if (/\b(?:res|response)\.(?:json|send)\s*\(\s*\{[^}]*\b(?:error|err)\.stack\b/i.test(text)) {
    add({ category: "security", severity: "medium", confidence: "medium", title: "Internal stack trace exposed in response", detail: "Stack traces can expose internal paths and implementation details. Log the full error server-side and return a generic error identifier to clients." });
  }
  if (/\b(?:httpOnly|httponly)\s*:\s*false\b/i.test(text)) {
    add({ category: "security", severity: "medium", confidence: "medium", title: "Cookie accessible to JavaScript", detail: "Session cookies should normally use HttpOnly, Secure, and an appropriate SameSite policy to reduce theft and cross-site request risks." });
  }
  if (/\b(?:DEBUG|debug)\s*=\s*(?:True|true)\b/.test(text)) {
    add({ category: "security", severity: "medium", confidence: "medium", title: "Debug mode enabled", detail: "Debug mode should not be enabled in production because it can expose stack traces, configuration, and internal request data." });
  }
  if (/\bchmod\s+(?:0o)?777\b|\b(?:fs(?:\.promises)?\.)?chmod(?:Sync)?\s*\([^)]*,\s*(?:0o)?777\b/i.test(text)) {
    add({ category: "security", severity: "medium", confidence: "medium", title: "Overly permissive filesystem permissions", detail: "World-writable permissions can expose application files or secrets to other local users. Apply the least permissive mode required." });
  }
  if (/\b(?:new\s+RegExp|RegExp)\s*\(\s*(?:req|request)\.(?:query|body|params)\b/i.test(text)) {
    add({ category: "security", severity: "medium", confidence: "medium", title: "Regular expression constructed from client input", detail: "Attacker-controlled patterns can cause excessive backtracking or unexpected matching. Bound input length and use a safe, constrained pattern." });
  }
  if (/\bRuntime\.getRuntime\s*\(\s*\)\.exec\s*\(|\bProcess\.Start\s*\(/i.test(text)) {
    add({ category: "security", severity: "medium", confidence: "low", title: "Native process execution", detail: "Trace whether any external input can reach the executable or arguments. Prefer structured argument APIs and strict validation." });
  }

  if (/\.forEach\s*\(\s*async\b/.test(text)) {
    add({ category: "bugs", severity: "medium", confidence: "high", title: "Async callback passed to forEach", detail: "forEach does not wait for promises returned by an async callback. Use for...of for sequential work or await Promise.all(items.map(...)) for controlled parallel work." });
  }
  if (/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(text)) {
    add({ category: "bugs", severity: "medium", confidence: "high", title: "Exception silently swallowed", detail: "An empty catch block hides failures and makes recovery difficult. Handle the error explicitly or add contextual logging and a deliberate fallback." });
  }
  if (/\/(?:\\.|[^/\\])+[+*]\)(?:[+*]|\{\d+,\})/.test(text)) {
    add({ category: "performance", severity: "medium", confidence: "low", title: "Potential catastrophic regular-expression backtracking", detail: "Nested or repeated quantifiers can cause exponential matching time on crafted input. Bound input length, simplify the expression, or use a linear-time pattern strategy." });
  }

  if (/\b(?:readFileSync|writeFileSync|readdirSync|statSync|existsSync)\s*\(/.test(text) &&
      [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"].includes(path.extname(file).toLowerCase())) {
    add({ category: "performance", severity: "low", confidence: "medium", title: "Synchronous filesystem operation", detail: "Synchronous filesystem calls block the Node.js event loop. Prefer asynchronous APIs in request handlers or latency-sensitive server paths." });
  }

  return findings;
}

function findBraceBlockEnd(lines, startIndex, maxLines = 80) {
  let depth = 0;
  let opened = false;
  let blockComment = false;
  const end = Math.min(lines.length, startIndex + maxLines);
  for (let index = startIndex; index < end; index++) {
    const line = lines[index];
    let quote = "";
    let escaped = false;
    for (let cursor = 0; cursor < line.length; cursor++) {
      const character = line[cursor];
      const next = line[cursor + 1];
      if (blockComment) {
        if (character === "*" && next === "/") { blockComment = false; cursor++; }
        continue;
      }
      if (quote) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === quote) quote = "";
        continue;
      }
      if (character === "/" && next === "/") break;
      if (character === "/" && next === "*") { blockComment = true; cursor++; continue; }
      if (character === "'" || character === '"' || character === "\x60") { quote = character; continue; }
      if (character === "{") { depth++; opened = true; }
      else if (character === "}" && opened) depth--;
    }
    if (opened && depth <= 0) return index;
  }
  return Math.min(lines.length - 1, startIndex + 15);
}

function classifyFileHeuristics(file) {
  const findings = [];
  const lines = String(file.content || "").split(/\r?\n/);
  const extension = path.extname(file.path).toLowerCase();
  const isJs = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".vue", ".svelte"].includes(extension);
  const add = (lineNumber, line, rule) => findings.push(makeHeuristicFinding(file.path, lineNumber, line, rule));

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!isJs || !/\b(?:for|while)\s*\([^)]*\)\s*\{/.test(line)) continue;
    const end = findBraceBlockEnd(lines, index);
    const block = lines.slice(index, end + 1);
    const queryIndex = block.findIndex(value => /\b(?:findMany|findUnique|findFirst|findOne|query|execute|queryRaw|select)\s*\(/i.test(value));
    const awaitIndex = block.findIndex(value => /\bawait\b/.test(value));
    if (queryIndex > 0) {
      add(index + 1, line, {
        category: "performance", severity: "medium", confidence: "medium",
        title: "Potential N+1 database access in loop",
        detail: "A database-like query appears inside a loop. Consider batching, eager loading, or a single set-based query; verify that this is not intentionally bounded."
      });
    } else if (awaitIndex > 0) {
      add(index + awaitIndex + 1, lines[index + awaitIndex], {
        category: "performance", severity: "medium", confidence: "medium",
        title: "Sequential asynchronous work inside loop",
        detail: "Awaiting each iteration serially can increase latency. Where operations are independent, use bounded concurrency or Promise.all; preserve ordering and rate limits where required."
      });
    }
  }

  const source = String(file.content || "");
  const multilineRules = [
    {
      pattern: /(?:\b(?:query|execute|raw|whereRaw|queryRawUnsafe|executeSqlRaw|fromSqlRaw|executeRaw)\s*\(|\.query\s*\()\s*(?:\x60[^\x60]{0,500}\$\{|f["'][^"']{0,500}\{|["'][^"']{0,500}\$[A-Za-z_]\w*[^"']*["']|["'][^"']{0,300}["']\s*(?:\+|%))/i,
      rule: { category: "security", severity: "high", confidence: "medium", title: "Potential SQL injection", detail: "The query call and dynamic value appear on separate lines. Use parameterized queries and bind all data values." }
    },
    {
      pattern: /(?:fetch|axios\.(?:get|post|put|delete|request)|https?\.request)\s*\(\s*(?:req|request)\.(?:query|body|params)\b/i,
      rule: { category: "security", severity: "high", confidence: "medium", title: "Potential server-side request forgery (SSRF)", detail: "A request destination appears to come from client input across multiple lines. Enforce an allowlist, block private/link-local ranges, and validate redirects." }
    },
    {
      pattern: /\b(?:res|response)\.redirect\s*\(\s*(?:req|request)\.(?:query|body|params)\b/i,
      rule: { category: "security", severity: "medium", confidence: "medium", title: "Potential open redirect from client input", detail: "Validate the redirect target against an allowlist instead of accepting a client-supplied URL." }
    },
    {
      pattern: /(?:origin\s*:\s*["']\*["'][\s\S]{0,300}credentials\s*:\s*true|credentials\s*:\s*true[\s\S]{0,300}origin\s*:\s*["']\*["'])/i,
      rule: { category: "security", severity: "high", confidence: "medium", title: "Wildcard CORS combined with credentials", detail: "A wildcard origin must not be used with credentialed cross-origin access. Restrict origins to explicit trusted domains." }
    },
    {
      pattern: /\b(?:subprocess\.(?:run|call|Popen)|Popen)\s*\([\s\S]{0,240}\bshell\s*=\s*True\b/i,
      rule: { category: "security", severity: "high", confidence: "medium", title: "Shell execution enabled for subprocess", detail: "shell=True can turn untrusted command fragments into command injection. Prefer an executable plus an argument array and validate all arguments." }
    },
    {
      pattern: /\b(?:readFile|writeFile|unlink|createReadStream|createWriteStream)\s*\(\s*(?:path\.)?(?:join|resolve)\s*\([\s\S]{0,180}(?:req|request)\.(?:query|body|params)\b/i,
      rule: { category: "security", severity: "high", confidence: "medium", title: "Potential path traversal in filesystem path", detail: "Client-controlled path data reaches a filesystem operation. Resolve against a fixed base path, normalize it, and reject paths outside the allowed directory." }
    },
    {
      pattern: /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/,
      rule: { category: "bugs", severity: "medium", confidence: "high", title: "Exception silently swallowed", detail: "An empty catch block hides failures. Handle the error explicitly or add contextual logging and a deliberate fallback." }
    }
  ];
  for (const entry of multilineRules) {
    const flags = entry.pattern.flags.includes("g") ? entry.pattern.flags : entry.pattern.flags + "g";
    const pattern = new RegExp(entry.pattern.source, flags);
    let occurrence = 0;
    for (const match of source.matchAll(pattern)) {
      if (occurrence++ >= 8) break;
      const lineNumber = source.slice(0, match.index).split(/\r?\n/).length;
      const line = lines[lineNumber - 1] || "";
      if (!findings.some(item => item.title === entry.rule.title && item.line === lineNumber)) {
        add(lineNumber, line, entry.rule);
      }
    }
  }

  if (isJs && /\buseEffect\s*\(/.test(file.content) && /\bsetInterval\s*\(/.test(file.content) && !/\bclearInterval\s*\(/.test(file.content)) {
    const lineNumber = Math.max(1, lines.findIndex(line => /\bsetInterval\s*\(/.test(line)) + 1);
    add(lineNumber, lines[lineNumber - 1], {
      category: "bugs", severity: "medium", confidence: "low",
      title: "Possible interval leak in React effect",
      detail: "An interval is created in a file using useEffect, but no clearInterval call is visible in this file. Return a cleanup function from the effect when the timer is no longer needed."
    });
  }

  return findings;
}

function walkRepository(root, limits = {}) {
  const maxFiles = limits.maxFiles || 5000;
  const maxFileBytes = limits.maxFileBytes || 256 * 1024;
  const maxTotalBytes = limits.maxTotalBytes || 64 * 1024 * 1024;
  const files = [];
  const sensitiveFiles = [];
  let skippedLarge = 0;
  let skippedBudget = 0;
  let totalBytes = 0;
  let truncated = false;
  function visit(directory, relativeDirectory) {
    if (files.length >= maxFiles || totalBytes >= maxTotalBytes) { truncated = true; return; }
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name)); }
    catch { return; }
    for (const entry of entries) {
      if (files.length >= maxFiles || totalBytes >= maxTotalBytes) { truncated = true; break; }
      const relative = relativeDirectory ? relativeDirectory + "/" + entry.name : entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name.toLowerCase())) visit(full, relative); continue; }
      if (!entry.isFile()) continue;
      if (isSensitiveFile(relative)) { sensitiveFiles.push(relative); continue; }
      const extension = path.extname(entry.name).toLowerCase();
      const base = entry.name.toLowerCase();
      if (/\.min\.(?:js|css)$|\.bundle\.(?:js|css)$|\.generated\.[^.]+$|\.d\.ts$/i.test(base)) continue;
      const manifest = ["package.json","package-lock.json","npm-shrinkwrap.json","composer.json","composer.lock","pyproject.toml","requirements.txt","poetry.lock","pipfile","pipfile.lock","cargo.toml","cargo.lock","go.mod","go.sum","pom.xml","build.gradle","build.gradle.kts","gemfile","gemfile.lock","readme","readme.md","dockerfile","makefile","justfile","tsconfig.json"].includes(base);
      if (!manifest && !EXTENSIONS.has(extension)) continue;
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      if (stat.size > maxFileBytes) { skippedLarge++; continue; }
      if (!stat.size) continue;
      if (totalBytes + stat.size > maxTotalBytes) { skippedBudget++; continue; }
      let content;
      try { content = fs.readFileSync(full, "utf8"); } catch { continue; }
      if (content.includes("\u0000")) continue;
      files.push({ path: relative.replace(/\\/g, "/"), fullPath: full, size: stat.size, extension, content });
      totalBytes += stat.size;
    }
  }
  visit(root, "");
  return { files, sensitiveFiles, skippedLarge, skippedBudget, totalBytes, truncated };
}

function buildHeuristicFindings(files, maxFindings = 120) {
  const findings = [];
  const seen = new Set();
  const severityRank = { critical: 4, high: 3, medium: 2, low: 1 };
  const confidenceRank = { high: 3, medium: 2, low: 1 };
  for (const file of files) {
    const lines = String(file.content || "").split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      for (const finding of classifyHeuristics(file.path, index + 1, lines[index])) {
        const key = [finding.category, finding.file, finding.line, finding.title].join(":");
        if (!seen.has(key)) { seen.add(key); findings.push(finding); }
      }
    }
    for (const finding of classifyFileHeuristics(file)) {
      const key = [finding.category, finding.file, finding.line, finding.title].join(":");
      if (!seen.has(key)) { seen.add(key); findings.push(finding); }
    }
  }
  findings.sort((a, b) =>
    (severityRank[b.severity] || 0) - (severityRank[a.severity] || 0) ||
    (confidenceRank[b.confidence] || 0) - (confidenceRank[a.confidence] || 0) ||
    a.file.localeCompare(b.file) || a.line - b.line
  );
  return findings.slice(0, Math.max(1, maxFindings));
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
    ? indicators.map((item, index) => String(index + 1) + ". [" + item.severity.toUpperCase() + "] " + item.category + " — " + item.title + " — " + item.file + ":" + item.line + " — " + item.note + " — confidence: " + item.confidence + " — needs_review").join("\n")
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
    "Scan summary: " + summary.fileCount + " text files inspected; " + summary.sensitiveFilesCount + " sensitive files excluded from reading; " + summary.skippedLarge + " large files skipped; " + summary.skippedBudget + " files skipped by scan budget; source context includes " + files.length + " files; " + (summary.heuristicFindingsCount || 0) + " static signals detected.",
    "Detected stack: " + summary.stack.join(", ") + ".",
    "Static signal counts: bugs=" + ((summary.heuristicCountsByCategory || {}).bugs || 0) +
      ", security=" + ((summary.heuristicCountsByCategory || {}).security || 0) +
      ", performance=" + ((summary.heuristicCountsByCategory || {}).performance || 0) + ".",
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
    "8. Trace data from external sources (HTTP parameters, uploaded files, environment, database records) to sensitive sinks such as SQL, shell, filesystem, HTML, redirects, and outbound network requests.",
    "9. Check asynchronous correctness: unawaited async callbacks, swallowed exceptions, timer cleanup, transaction boundaries, retries, and concurrent updates.",
    "10. Check performance hotspots: database work inside loops, sequential awaits, synchronous I/O on server paths, unbounded concurrency, repeated expensive transformations, and regex denial-of-service risks.",
    "11. Check security configuration: CORS credentials/origins, TLS verification, cookie flags, password hashing, JWT signature verification, debug output, upload handling, and secret exposure.",
    "12. A static sink is not proof of exploitability. Trace the source-to-sink path when possible and reduce confidence when the source is unknown.",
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
  const indicatorCounts = {
    byCategory: {}, bySeverity: {}
  };
  for (const indicator of indicators) {
    indicatorCounts.byCategory[indicator.category] = (indicatorCounts.byCategory[indicator.category] || 0) + 1;
    indicatorCounts.bySeverity[indicator.severity] = (indicatorCounts.bySeverity[indicator.severity] || 0) + 1;
  }
  const summary = {
    fileCount: walked.files.length, sensitiveFilesCount: walked.sensitiveFiles.length,
    skippedLarge: walked.skippedLarge, skippedBudget: walked.skippedBudget,
    scannedBytes: walked.totalBytes, truncated: walked.truncated,
    stack: detected.stack, extensions: detected.extensions, contextFilesCount: contextFiles.length,
    detectionVersion: "2.0", heuristicFindingsCount: indicators.length,
    heuristicCountsByCategory: indicatorCounts.byCategory,
    heuristicCountsBySeverity: indicatorCounts.bySeverity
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
    "4. You are only producing a patch proposal in this ChatGPT conversation. Do not claim that files were changed or that tests were executed.",
    "5. Summarize the intended change and identify the tests that the local application should run after applying the patch.",
    "6. Do not claim GitHub was updated, do not commit, and do not push.",
    "7. Return a complete standard unified Git diff (git diff format, including diff --git, ---/+++, and @@ hunk headers) inside exactly one <AUTO_DEVELOPER_PATCH> block.",
    "8. Put the patch in a diff code fence inside that marker. If the finding is false positive or no safe correction is possible, return an empty marker and explain why. Do not put explanatory prose inside the diff fence."
  ].join("\n");
}

module.exports = {
  CATEGORIES, normalizeGithubRepoUrl, validateBranchName, isSensitiveFile,
  isSafeRelativePath, redactLine, classifyHeuristics, walkRepository,
  buildHeuristicFindings, chooseContextFiles, detectStack, buildAnalysisPrompt,
  prepareRepositoryAnalysis, parseStructuredFindings, readFileExcerpt, buildFixPrompt,
  classifyFileHeuristics, findBraceBlockEnd
};
