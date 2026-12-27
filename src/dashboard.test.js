const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
const app = fs.readFileSync(path.join(root, "public", "app.js"), "utf8");

test("API authentication runs before JSON parsing to reject unauthenticated large bodies", () => {
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  const authRouteIndex = server.indexOf('if (req.method === "GET" && req.path === "/state")');
  const parserIndex = server.indexOf('app.use("/api", express.json({ limit: MAX_JSON_BODY_BYTES }))');
  assert.ok(authRouteIndex >= 0);
  assert.ok(parserIndex > authRouteIndex);
});

test("JSON request limit can carry the largest supported prompt queue", () => {
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  assert.ok(server.includes("const MAX_JSON_BODY_BYTES = 32 * 1024 * 1024"));
  assert.ok(server.includes("express.json({ limit: MAX_JSON_BODY_BYTES })"));
  const maximumQueue = JSON.stringify({ prompts: Array.from({ length: 200 }, () => "😀".repeat(15000)) });
  assert.ok(Buffer.byteLength(maximumQueue, "utf8") < 32 * 1024 * 1024);
});

test("dashboard JavaScript references only elements present in index.html", () => {
  const ids = new Set(Array.from(html.matchAll(/\bid="([^"]+)"/g), match => match[1]));
  const references = Array.from(app.matchAll(/\$\(["']([^"']+)["']\)/g), match => match[1]);
  const missing = Array.from(new Set(references.filter(id => !ids.has(id))));
  assert.deepEqual(missing, [], "Missing dashboard DOM elements: " + missing.join(", "));
});

test("dashboard includes core renderers, recovery refresh and periodic polling", () => {
  for (const name of ["render(state)", "renderAnalysis(analysis)", "renderFeatureProject(project, queue)", "refreshState()", "refreshHistory()"]) {
    assert.ok(app.includes("function " + name) || app.includes("async function " + name), "Missing " + name);
  }
  assert.match(app, /refreshState\(\)\.then\(refreshHistory\)/);
  assert.match(app, /setInterval\(refreshState,/);
  assert.match(app, /setInterval\(refreshHistory,/);
});

test("dashboard reports fetch timeouts and unhandled interface errors", () => {
  assert.ok(app.includes("AbortController"));
  assert.ok(app.includes('window.addEventListener("error"'));
  assert.ok(app.includes('window.addEventListener("unhandledrejection"'));
});


test("dashboard exposes multi-chat selection, parallel start, worker monitoring and safe resume", () => {
  for (const id of ["parallelTabsSelect", "startParallelBtn", "resumeParallelBtn", "parallelRunSummary"]) {
    assert.ok(html.includes('id="' + id + '"'), "Missing parallel dashboard element: " + id);
  }
  assert.ok(app.includes('api("/api/parallel/start"'));
  assert.ok(app.includes('api("/api/parallel/resume"'));
  assert.ok(app.includes("function renderParallelRun(run)"));
});


test("parallel start keeps the validated Playwright page references through asynchronous title lookup", () => {
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  const parallelStart = server.slice(server.indexOf('app.post("/api/parallel/start"'), server.indexOf('app.post("/api/parallel/resume"'));
  assert.ok(parallelStart.includes("const selectedBrowserPages = new Map()"));
  assert.ok(parallelStart.includes("selectedBrowserPages.set(contextIndex + \":\" + pageIndex, selected)"));
  assert.ok(parallelStart.includes("selectedBrowserPages.get(key)"));
  assert.ok(parallelStart.includes("return createParallelWorkerRuntime(parallelRun, record, operationId, selected)"));
});

test("parallel start submits the detected tab URL so the server can reject stale tab indexes", () => {
  const app = fs.readFileSync(path.join(root, "public", "app.js"), "utf8");
  const html = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  const parallel = fs.readFileSync(path.join(root, "src", "parallel-execution.js"), "utf8");
  assert.ok(app.includes("expectedUrl: detectedTab && detectedTab.url ||"));
  assert.ok(server.includes("assertParallelTabUnchanged(selection && selection.expectedUrl, actualUrl)"));
  assert.ok(parallel.includes("Les onglets du navigateur ont changé depuis leur détection"));
});

test("parallel stopped runs can resume and retry resets the associated worker for recovery", () => {
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  const app = fs.readFileSync(path.join(root, "public", "app.js"), "utf8");
  const parallelStart = server.slice(server.indexOf('app.post("/api/parallel/start"'), server.indexOf('app.post("/api/parallel/resume"'));
  const parallelResume = server.slice(server.indexOf('app.post("/api/parallel/resume"'), server.indexOf('app.post("/api/start"'));
  const retryRoute = server.slice(server.indexOf('app.post("/api/retry"'), server.indexOf('app.get("/api/report"'));
  assert.ok(parallelStart.includes('["interrupted", "stopped", "error"].includes(state.parallelRun.status)'));
  assert.ok(parallelResume.includes('["interrupted", "stopped", "error"].includes(parallelRun.status)'));
  assert.ok(parallelResume.includes('["completed", "pending", "interrupted"].includes(item.status)'));
  assert.ok(retryRoute.includes("markParallelRunForRetry(state.parallelRun, item.id, state.queue)"));
  assert.ok(app.includes('["interrupted", "stopped", "error"].includes(run.status)'));
  assert.ok(html.includes("Resume interrupted or failed conversations"));
});

test("parallel worker checkpoints persist the current ChatGPT conversation URL for safe recovery", () => {
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  const parallel = fs.readFileSync(path.join(root, "src", "parallel-execution.js"), "utf8");
  assert.ok(server.includes("refreshParallelWorkerConversationUrl(record, worker.page.url())"));
  assert.ok(parallel.includes("record.tab.url = normalizedUrl"));
  assert.ok(parallel.includes('require("./chatgpt-url")'));
});

test("parallel start scopes the completion counter and preflight failures leave accurate resumable worker states", () => {
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  const parallelStart = server.slice(server.indexOf('app.post("/api/parallel/start"'), server.indexOf('app.post("/api/parallel/resume"'));
  const parallelResume = server.slice(server.indexOf('app.post("/api/parallel/resume"'), server.indexOf('app.post("/api/start"'));
  assert.ok(parallelStart.includes("state.completed = getParallelRunProgress(parallelRun, state.queue).completed"));
  assert.ok(parallelStart.includes('record.status = "error"'));
  assert.ok(parallelResume.includes('entry.record.status = "interrupted"'));
  assert.ok(parallelResume.includes("entry.record.lastError = error.message"));
});

test("all specialized queue builders clear stale parallel and feature recovery state", () => {
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  const routeRanges = [
    ['app.post("/api/features/prepare"', 'app.post("/api/features/queue"'],
    ['app.post("/api/features/queue"', 'app.post("/api/features/apply"'],
    ['app.post("/api/analysis/queue"', 'app.post("/api/analysis/fixes"'],
    ['app.post("/api/analysis/fixes"', 'app.post("/api/fixes/apply"']
  ];
  for (const [start, end] of routeRanges) {
    const route = server.slice(server.indexOf(start), server.indexOf(end));
    assert.ok(route.includes("state.parallelRun = null"), "Missing parallel-run reset in " + start);
    assert.ok(route.includes("state.featureRecovery = null"), "Missing feature-recovery reset in " + start);
  }
});

test("replacing the prompt queue clears stale parallel-run and feature-recovery state", () => {
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  const queueRoute = server.slice(server.indexOf('app.post("/api/queue"'), server.indexOf('app.post("/api/settings"'));
  assert.ok(queueRoute.includes("state.queue = clean"));
  assert.ok(queueRoute.includes("state.parallelRun = null"));
  assert.ok(queueRoute.includes("state.featureRecovery = null"));
});

test("AUDIT TRAIL exposes a confirmed clear-history action backed by the local API", () => {
  assert.ok(html.includes('id="clearHistoryBtn"'));
  assert.ok(app.includes('api("/api/history/clear", {})'));
  assert.match(app, /Clear the entire AUDIT TRAIL history\?/);
});

test("ChatGPT response polling includes a stable-text fallback for a stale generation indicator", () => {
  const automation = fs.readFileSync(path.join(root, "src", "automation.js"), "utf8");
  assert.match(automation, /generatingGraceChecks = Math\.max\(cfg\.stableChecks \* 3, 10\)/);
  assert.match(automation, /completionFallbackUsed: generating/);
});


test("ChatGPT automation sends a unique explicit completion marker and does not use stability as a new-request completion signal", () => {
  const automation = fs.readFileSync(path.join(root, "src", "automation.js"), "utf8");
  const completion = fs.readFileSync(path.join(root, "src", "response-completion.js"), "utf8");
  assert.match(automation, /completionMarker: createCompletionMarker\(\)/);
  assert.match(automation, /waitForCompletion\(baseline, completionMarker\)/);
  assert.match(automation, /findCompletionInCandidates\(snapshot\.markerTexts \|\| \[text\], completionMarker\)/);
  assert.match(automation, /markerStableChecks >= 2/);
  assert.match(automation, /element => element\.textContent \|\| ""/);
  assert.match(automation, /legacy_stability_fallback/);
  assert.match(completion, /append this exact marker as the final line/);
});


test("ChatGPT live diagnostics UI exposes marker, DOM polling, browser and recovery evidence", () => {
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  const automation = fs.readFileSync(path.join(root, "src", "automation.js"), "utf8");
  for (const id of ["chatgptDebugSummary", "chatgptDebugEvents", "refreshChatgptDebugBtn", "chatgptDebugUpdated"]) {
    assert.ok(html.includes('id="' + id + '"'), "Missing ChatGPT diagnostics element: " + id);
  }
  assert.ok(app.includes('api("/api/diagnostics/chatgpt")'));
  assert.ok(app.includes("renderChatgptDiagnostics"));
  assert.ok(server.includes('app.get("/api/diagnostics/chatgpt"'));
  assert.ok(automation.includes('type: "response_debug_snapshot"'));
  assert.ok(automation.includes("markerFound: Boolean(markerMatch)"));
  assert.ok(automation.includes("candidateLengths:"));
});


test("dashboard bootstrap never contains escaped newline text between JavaScript statements", () => {
  assert.equal(app.includes("\\nsetInterval("), false, "A literal \\n in app.js breaks parsing and prevents all dashboard controls from initializing.");
});


test("dashboard loads the corrected application bundle with a cache-busting version", () => {
  assert.ok(html.includes('<script src="/parallel-ui.js?v=multi-tab-headless-1"></script>'));
  assert.ok(html.includes('<script src="/app.js?v=multi-tab-headless-1"></script>'));
});


test("assistant snapshot has semantic and resilient ChatGPT DOM fallbacks with selector diagnostics", () => {
  const source = fs.readFileSync(path.join(root, "src", "automation.js"), "utf8");
  assert.ok(source.includes('[data-testid^="conversation-turn-"] .markdown'));
  assert.ok(source.includes('[data-testid^="conversation-turn-"] .prose'));
  assert.ok(source.includes('selectorCounts[selector]'));
  assert.ok(source.includes('selectedDomSource: snapshot.selectedSource'));
  assert.ok(source.includes('mainTextLength: snapshot.mainTextLength'));
});


test("ChatGPT diagnostics expose page-wide DOM probes, composer, frames and probe errors", () => {
  const automation = fs.readFileSync(path.join(root, "src", "automation.js"), "utf8");
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  for (const field of ["bodyTextLength", "composerTextLength", "frameCount", "snapshotDurationMs", "probeErrors", "response_debug_baseline"]) {
    assert.ok(automation.includes(field), "Missing automation diagnostic: " + field);
  }
  assert.ok(server.includes('"response_debug_baseline"'));
  assert.ok(html.includes('id="chatgptDebugProbe"'));
  assert.ok(app.includes("probe.selectorCounts"));
  assert.ok(app.includes("probeErrors"));
});


test("ChatGPT debug is compartmentalized into independent operation groups with durations and details", () => {
  const automation = fs.readFileSync(path.join(root, "src", "automation.js"), "utf8");
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  for (const step of ["connect_extension", "select_shared_tab", "wait_for_composer", "fill_composer", "locate_send_control", "confirm_prompt_acceptance", "wait_for_completion", "read_assistant_dom", "evaluate_response_state", "resume_existing_prompt"]) {
    assert.ok(automation.includes('"'+step+'"'), "Missing operation trace: " + step);
  }
  assert.ok(automation.includes("async traceOperation("));
  assert.ok(server.includes("const allOperations = parsedEvents.filter(event => event.type === \"debug_operation\")"));
  assert.ok(server.includes("operationCount: operations.length"));
  assert.ok(html.includes('id="chatgptDebugOperations"'));
  for (const group of ["browser", "tab", "composer", "submission", "dom", "response", "recovery"]) {
    assert.ok(app.includes('["'+group+'"'), "Missing rendered debug compartment: " + group);
  }
  assert.ok(app.includes("function buildChatgptDebugOperations"));
  assert.ok(app.includes("function renderChatgptOperationGroups"));
  assert.ok(app.includes("durationMs"));
  assert.ok(app.includes("Erreur de cette opération"));
});


test("Clear debug durably removes ChatGPT diagnostic records and preserves unrelated AUDIT TRAIL entries", () => {
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  assert.ok(html.includes('id="clearChatgptDebugBtn"'));
  assert.ok(app.includes('api("/api/diagnostics/chatgpt/clear", {})'));
  assert.ok(app.includes("The AUDIT TRAIL, task queue and saved responses will be preserved."));
  assert.ok(app.includes("clearChatgptDiagnosticsView();"));
  assert.ok(app.includes("removedCount"));
  assert.ok(app.includes("Clearing…"));
  assert.ok(app.includes("requestId === chatgptDiagnosticsRequestId"), "Stale diagnostic polls must not repaint the cleared view.");
  assert.ok(server.includes('app.post("/api/diagnostics/chatgpt/clear"'));
  assert.ok(server.includes("CHATGPT_DEBUG_CLEAR_FILE"));
  assert.ok(server.includes("markChatgptDebugClearedAt()"));
  assert.ok(server.includes("auditTrailPreserved: true"));
  assert.ok(server.includes("debugClearedAt: clearedAt"));
  const routeStart = server.indexOf('app.post("/api/diagnostics/chatgpt/clear"');
  const routeEnd = server.indexOf('app.get("/api/diagnostics/chatgpt"', routeStart);
  const clearRoute = server.slice(routeStart, routeEnd);
  assert.ok(clearRoute.includes("diagnosticTypes.has(event.type)"), "Existing diagnostic rows must be physically removed.");
  assert.ok(clearRoute.includes("retainedRows"), "Non-diagnostic AUDIT TRAIL rows must be preserved.");
  assert.ok(clearRoute.includes("removedCount"), "The API must report how many diagnostic rows were removed.");
  assert.equal(clearRoute.includes("state.queue"), false, "Clear debug must not mutate the task queue.");
  assert.ok(app.includes("Do not immediately fetch the old snapshot again"));
});


test("Copy full debug exports every ChatGPT diagnostic operation since Clear debug without AUDIT TRAIL", () => {
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  assert.ok(html.includes('id="copyChatgptDebugBtn"'));
  assert.ok(app.includes('api("/api/diagnostics/chatgpt?full=1")'));
  assert.ok(app.includes("function copyDebugText") || app.includes("async function copyDebugText"));
  assert.ok(app.includes("navigator.clipboard.writeText(text)"));
  assert.ok(app.includes("JSON.stringify(report, null, 2)"));
  assert.ok(app.includes("data.operationCount"));
  assert.ok(server.includes('const full = req.query.full === "1"'));
  assert.ok(server.includes("rows.slice(full ? 0 : -1500)"));
  assert.ok(server.includes("const operations = full ? allOperations : allOperations.slice(0, 240)"));
  assert.ok(server.includes("const events = full ? allDiagnosticEvents : allDiagnosticEvents.slice(0, 100)"));
  assert.ok(server.includes("readChatgptDebugClearedAt()"));
  assert.ok(app.includes('"AUDIT TRAIL"'));
});


test("ChatGPT completion marker scanning inspects text nodes in every frame and exposes structural diagnostics", () => {
  const automation = fs.readFileSync(path.join(root, "src", "automation.js"), "utf8");
  assert.ok(automation.includes("async findCompletionMarkerInFrames(marker)"));
  assert.ok(automation.includes("document.createTreeWalker(root, NodeFilter.SHOW_TEXT)"));
  assert.ok(automation.includes("single_marker_occurrence_not_confirmed_as_assistant"));
  assert.ok(automation.includes("marker_not_present_in_any_frame"));
  assert.ok(automation.includes('step: "scan_completion_marker"'));
  assert.ok(automation.includes("markerScan: markerScan || null"));
  assert.ok(app.includes("Marker occurrences in frames"));
  assert.ok(app.includes("Frame marker scan"));
});


test("browser tab discovery accepts only secure canonical ChatGPT origins", () => {
  assert.match(app, /url\.protocol !== "https:"/);
  assert.match(app, /chatgpt\.com", "chat\.openai\.com/);
  assert.match(app, /url\.username \|\| url\.password/);
  assert.match(app, /url\.port && url\.port !== "443"/);
});

test("parallel dashboard warns about duplicate conversations and defaults to unique tabs", () => {
  assert.match(app, /function normalizeChatTabUrl\(value\)/);
  assert.ok(app.includes("preservePreviousSelection"));
  const helper = fs.readFileSync(path.join(root, "public", "parallel-ui.js"), "utf8");
  assert.ok(app.includes("selectParallelTabKeys("));
  assert.match(helper, /selectedKeys\.size < 2/);
  assert.match(app, /hasDuplicateConversations/);
  assert.match(app, /Remove duplicate tabs pointing to the same ChatGPT conversation/);
});


test("parallel start and resume accept the managed browser mode used by the built-in browser launcher", () => {
  const managedChecks = Array.from(app.matchAll(/\["extension", "attached", "managed"\]/g));
  assert.ok(managedChecks.length >= 2, "Both selection readiness and resume readiness must accept managed sessions.");
});

test("parallel selection uses the same queue eligibility and unfinished-run rules as the tested UI helper", () => {
  assert.ok(app.includes("summarizeParallelQueue(queue)"));
  assert.ok(app.includes("hasIncompleteParallelRun(parallelRun, queue)"));
  assert.ok(app.includes("hasIncompleteParallelRun(run, queue)"));
  assert.ok(html.includes('<script src="/parallel-ui.js?v=multi-tab-headless-1"></script>'));
  assert.ok(require("node:fs").readFileSync(path.join(root, "package.json"), "utf8").includes("node --check public/parallel-ui.js"));
});

test("parallel worker cards expose bounded accessible progress instead of unbounded prompt text", () => {
  assert.ok(app.includes('role="progressbar"'));
  assert.ok(app.includes('aria-valuenow='));
  assert.ok(app.includes("normalizedDetail.length > 180"));
  assert.ok(app.includes('actionStates = {'));
});

test("multi-chat controls explain keyboard multi-selection and include touch-friendly actions", () => {
  assert.ok(html.includes("Previous/Next"));
  assert.ok(html.includes("one conversation card at a time"));
  assert.ok(html.includes('id="selectParallelTabsBtn"'));
  assert.ok(html.includes('id="clearParallelTabsBtn"'));
  const css = fs.readFileSync(path.join(root, "public", "style.css"), "utf8");
  assert.ok(css.includes(".parallel-selection-toolbar button{min-height:38px}"));
  assert.ok(css.includes("button:focus-visible"));
});


test("Multi-Tab Execution has a complete, actionable six-step in-card tutorial", () => {
  const css = fs.readFileSync(path.join(root, "public", "style.css"), "utf8");
  const tutorialStart = html.indexOf('<details id="parallelExecutionTutorial"');
  const tutorialEnd = html.indexOf("</details>", tutorialStart);
  assert.ok(tutorialStart >= 0 && tutorialEnd > tutorialStart, "The Multi-Tab tutorial must be present in its process card.");
  const tutorial = html.slice(tutorialStart, tutorialEnd);
  assert.equal((tutorial.match(/class="process-tutorial-step-number"/g) || []).length, 6);
  for (const phrase of [
    "Sign in once",
    "Create headless chats or connect existing tabs",
    "Load one general prompt per conversation",
    "Choose the conversations for this run",
    "Check the prompt assignment before starting",
    "Start, monitor and recover safely",
    "data-open-dashboard-card=\"browser-attach\"",
    "data-open-dashboard-card=\"prompt-workspace\"",
    "exactly one distinct prompt",
    "Any extra prompts stay pending"
  ]) assert.ok(tutorial.includes(phrase), "Missing tutorial guidance: " + phrase);
  assert.ok(app.includes("function initializeDashboardTutorialNavigation()"));
  assert.ok(app.includes('document.querySelectorAll("[data-open-dashboard-card]")'));
  assert.ok(app.includes('target.scrollIntoView({ behavior: "smooth", block: "start" })'));
  assert.ok(css.includes(".process-tutorial-steps{display:grid"));
  assert.ok(css.includes("@media(max-width:720px){.process-tutorial-steps{grid-template-columns:1fr}}"));
});

test("parallel retry route never references the removed parallelWorker variable after resetting a command", () => {
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  const routeStart = server.indexOf('app.post("/api/retry"');
  const routeEnd = server.indexOf('app.get("/api/report"', routeStart);
  const retryRoute = server.slice(routeStart, routeEnd);
  assert.ok(retryRoute.includes("const parallelWorkerId = parallelRetry && state.parallelRun"));
  assert.ok(retryRoute.includes("parallelWorkerId });"));
  assert.equal(retryRoute.includes("parallelWorker && parallelWorker.id"), false);
});


test("primary workflows render as accessible one-at-a-time dashboard cards with closed-state icons", () => {
  const css = fs.readFileSync(path.join(root, "public", "style.css"), "utf8");
  const sections = Array.from(html.matchAll(/<section[^>]*class="[^"]*(?:panel|grid)[^"]*"[^>]*>/g));
  assert.equal(sections.length, 10, "All ten top-level workflow sections should become cards.");
  assert.ok(app.includes("function initializeDashboardCards()"));
  assert.ok(app.includes('summary.addEventListener("click"'));
  assert.ok(app.includes('card.addEventListener("toggle"'));
  assert.ok(app.includes("other.open = false"));
  assert.ok(app.includes('icon.className = "dashboard-card-icon"'));
  assert.ok(app.includes('caret.className = "dashboard-card-caret"'));
  assert.match(css, /\.dashboard-card-summary\{position:relative;/);
  assert.match(css, /\.dashboard-card-icon\{position:absolute;left:18px;top:50%;transform:translateY\(-50%\)/);
  assert.match(css, /\.dashboard-card-summary\{min-height:68px;padding:12px 12px 12px 50px/);
  assert.match(css, /\.dashboard-card-icon\{left:12px;width:36px/);
  assert.ok(css.includes(".dashboard-card-summary:focus-visible"));
  assert.ok(css.includes(".dashboard-card[open]>.dashboard-card-summary .dashboard-card-caret"));
});
