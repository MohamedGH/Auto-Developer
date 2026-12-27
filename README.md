# Auto Developer — Windows

Auto Developer runs a sequential queue of improvement instructions in a normal, visible ChatGPT browser session. It waits for a new assistant response to stop changing before it sends the next instruction.

## Requirements

- Windows 10 or 11
- Node.js 20 LTS or newer
- An ordinary ChatGPT account
- Internet access

## Install and start

Run each command as a separate line in PowerShell, from the project directory:

\`\`\`powershell
npm install
npx playwright install chromium
npm run check
npm start
\`\`\`

Open [http://127.0.0.1:3210](http://127.0.0.1:3210).

## Recommended workflow

1. Paste your prompts into the queue editor. Separate each prompt with a line containing exactly \`---\`.
2. Click **Load queue**.
3. Click **Open ChatGPT**. Chromium opens with a persistent local profile.
4. Sign in manually if required. Do not automate or bypass login, CAPTCHA, or account-security checks.
5. In the ChatGPT browser, open the conversation where you want the work to continue. You can also use a new chat.
6. Return to the Auto Developer dashboard and click **Start queue**.
7. Monitor the current step, response, history, and errors. Pause, resume, stop, or retry as required.

The browser is opened separately from the queue. This allows you to choose the target conversation before any prompt is sent.


## Headless Multi-Tab Execution (v1.26)

Multi-Tab Execution can now manage its own ChatGPT conversations in headless Chromium. The Auto Developer dashboard stays visible while the ChatGPT pages run in the background.

1. Click **Open ChatGPT** once and sign in in the visible, isolated Auto Developer browser profile.
2. Complete any MFA, CAPTCHA or account-security check yourself in that visible browser.
3. In **Multi-Tab Execution**, choose 2–8 chats and click **Create headless chats**. Auto Developer switches the same persistent profile to headless mode and creates separate ChatGPT pages automatically.
4. Load at least one general prompt per chat, review the one-to-one assignment, and start the run. The app creates one worker per distinct page and reports progress per conversation.
5. Use **Switch to visible sign-in browser** whenever the saved session needs manual attention. The browser profile is not copied or exposed to the dashboard.

Headless mode uses the dedicated `browser-profile/` directory, not the user's default Chrome profile. A browser context can be opened by only one process at a time; close another Auto Developer Chromium session before reopening the same profile. Existing Chrome/Edge tabs through Playwright Extension or CDP remain supported as an alternative.

## Connect to an existing Chrome or Edge browser (v1.6)

For the normal Chrome/Edge profile (including your existing signed-in session), install the [official Playwright Extension](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm). In Auto Developer, choose Chrome or Edge and click **Connect using Playwright Extension**. Approve the connection and share the ChatGPT tab in the browser prompt. Then select that tab in Auto Developer and click **Connect selected tab**. This does not require a separate profile or remote-debugging port.

The extension is maintained by Microsoft and shares the browser tabs you explicitly choose with local Playwright automation. It reuses the active browser profile and login session. **Close browser** disconnects Auto Developer without closing the browser window.

### Advanced CDP endpoint

You can also connect through a local CDP endpoint. Start Chrome with a dedicated debugging profile (Chrome 136+ requires a non-default user-data directory):

`$chrome=(Get-Command chrome.exe -ErrorAction SilentlyContinue).Source; if(-not $chrome){$chrome="$env:ProgramFiles\Google\Chrome\Application\chrome.exe"}; Start-Process $chrome -ArgumentList '--remote-debugging-port=9222',"--user-data-dir=$env:LOCALAPPDATA\AutoDeveloper\chrome-cdp-profile"`

Then enter `http://127.0.0.1:9222`, click **Find open tabs**, select ChatGPT and connect. A browser already running without remote debugging cannot be attached retroactively. Restrict the debugging endpoint to loopback; never expose it to the network. The original **Open ChatGPT** button remains available for Auto Developer's isolated persistent browser profile.

## Prompt queue format

A line containing three hyphens separates prompts:

\`\`\`text
Inspect the repository and identify the most important improvements.
---
Implement the highest-priority improvement and add regression tests.
---
Improve the main user workflow and responsive behavior.
---
Run tests and fix regressions.
\`\`\`

Limits: 200 prompts per queue; 30,000 characters per prompt.

## Reliability and recovery (v1.20)

- Feature Development repair attempts persist their exact stage. A stored ChatGPT response resumes at patch validation; a confirmed applied patch resumes at validation; completed validation is reconciled without repeating the patch.
- Ambiguous ChatGPT submission or patch-application windows are blocked for manual review instead of replayed.
- Publication retries reconcile the existing local commit against the target remote branch. If GitHub already contains that exact commit, the operation returns the original receipt; if the commit exists locally but not remotely, the same commit is pushed instead of creating another.

## Reliability and recovery (v1.19)

- Saved state is checked for structural integrity, not just valid JSON syntax. Invalid queues, prompt entries, settings, or operation records trigger backup recovery.
- If the primary state and backup cannot be safely loaded, startup stops with an explicit error instead of silently starting with an empty queue. Preserve the state files for manual recovery.

## Reliability and recovery

- The queue and settings are stored in \`data/state.json\`.
- Execution events and assistant responses are appended to \`data/history.jsonl\`.
- The browser profile is stored in \`browser-profile/\`.
- If the application exits while a prompt is running, it marks that prompt as interrupted and requires manual review. It does **not** automatically re-send the prompt, because the message may already have reached ChatGPT.
- Before retrying an interrupted or timed-out prompt, inspect the ChatGPT conversation to avoid duplicate work.
- The response detector checks for a new assistant message and stable text over multiple polling intervals. ChatGPT's website markup can change, so the first live run should be supervised.
- The guided correction workflow can apply ChatGPT-generated unified patches to the local repository clone, run explicitly approved checks, and push only after separate branch confirmation and remote-head verification.

## Security notes

- The server binds to \`127.0.0.1\`, not to the local network.
- All API endpoints except the initial state bootstrap require a random per-process token obtained by the same-origin dashboard.
- The browser profile can contain an authenticated ChatGPT session. Never commit, upload, or share \`browser-profile/\`.
- Do not share \`data/\`; it can contain prompts and assistant responses.
- Keep the terminal open while the application is running.

## Troubleshooting

**ChatGPT composer not found:** Confirm the browser finished loading and you signed in normally. If ChatGPT changed its interface, the selectors in \`src/automation.js\` may need updating.

**Browser profile is already in use:** Close the other Auto Developer Chromium window and try again.

**Response timeout:** Inspect the conversation first. A timeout does not prove that the prompt was not sent. Increase the timeout if the response is normally long.

**Port 3210 is already in use:** In PowerShell, run \`$env:PORT=3211; npm start\`, then open \`http://127.0.0.1:3211\`.

**Application restarts during a run:** Reload the dashboard, inspect the marked failed step in ChatGPT, and retry only after confirming whether it was already handled.


## Guided repository analysis (v1.2)

The dashboard can inspect a GitHub repository locally and build a targeted audit prompt.

1. Enter an HTTPS GitHub repository URL and branch.
2. Select one or more audit areas: bugs, security, performance, UX, accessibility, architecture, reliability, tests, and maintainability.
3. Click Scan repository & prepare audit. Auto Developer clones the repository with Git (shallow clone), skips generated/dependency directories, excludes credential files, detects selected static-risk patterns, and prepares a bounded source snapshot.
4. Review the scan summary and static indicators. These indicators are leads for review, not confirmed vulnerabilities.
5. Click Add audit to ChatGPT queue, open ChatGPT, choose a conversation, and start the queue.
6. When ChatGPT returns the structured findings block, review the findings and select the ones you want to address.
7. Click Build correction queue. Each selected finding becomes a separate prompt with evidence and a source excerpt, then can be run sequentially.

### Repository access and privacy

- Git must be installed and available on PATH.
- Public repositories can be cloned directly. For private repositories, authenticate with Git Credential Manager before starting the scan; never paste a personal access token into the repository URL.
- A shallow repository clone is stored locally in the workspaces folder. It is not added to the ChatGPT prompt in full.
- The analysis prompt contains a bounded selection of source/configuration excerpts (up to 28 files and roughly 48,000 characters). Credential files such as .env, private keys and credential stores are excluded, and obvious inline credential literals are redacted.
- The selected excerpts are sent to ChatGPT when the audit prompt is run. Do not scan code you are not authorized to share with your ChatGPT account.
- Static checks are heuristic and can produce false positives. ChatGPT must verify findings against the supplied code. Findings marked needs_review should be checked before correction.
- Auto Developer does not execute the target repository's code during the static scan. Runtime behavior, dependency vulnerability databases, and deployment configuration may require additional checks.
- Correction prompts are generated from selected findings, but this browser automation does not itself edit local files or push commits. Only claim modifications or GitHub changes when the connected ChatGPT workflow actually confirms them.

### Analysis result format

The analysis prompt asks ChatGPT to emit one AUTO_DEVELOPER_FINDINGS JSON block. Auto Developer parses up to 25 findings with category, severity, confidence, status, file, line, evidence, impact, recommended correction and regression test. If the block is missing or invalid, the full ChatGPT response remains in the queue history for manual review.


## Patch application and guarded publication (v1.3)

A completed correction prompt asks ChatGPT to return a standard unified Git diff inside an AUTO_DEVELOPER_PATCH marker. Auto Developer extracts and validates that patch before displaying it for selection.

1. Complete one or more correction prompts in ChatGPT.
2. Expand each correction step and inspect its generated diff. Select only the patches you want to apply.
3. Click Apply selected patches locally. The app verifies the analyzed base commit, requires a clean worktree, rejects path traversal, protected folders, sensitive files, binary patches, symlink changes and GitHub workflow changes, then runs git apply --check before applying.
4. Review the changed file list.
5. Click I authorize these checks — run all. This executes the recognized project-defined check/lint/typecheck/test/build scripts (or supported Go, Rust and Python tests). These commands can execute repository code, so review the repository and authorize them deliberately.
6. Publication is enabled only after all detected checks pass. If no supported checks exist, the application requires a separate explicit acknowledgement before allowing a no-tests publication.
7. Type the exact confirmation phrase for the analyzed branch. The app fetches the remote branch and refuses to push if its head differs from the commit used for the scan. It stages only the paths in the selected patch, checks the staged diff, commits, then pushes to the same branch.

### Important limitations and safeguards

- Patch generation is an AI proposal, not proof that the code is correct. Review the diff before applying it.
- Applying a patch changes only the local clone in the workspaces folder, not the original repository working copy.
- The GitHub push requires Git to be installed and authenticated through the normal Git credential manager. No token is stored in this application.
- The application uses the repository's declared test scripts. These are executable code; confirmation is required before they run.
- A failed test blocks normal publication. The no-tests override is available only when no supported automated command is detected, and requires a separate explicit acknowledgement.
- The remote branch must still point to the exact commit used for analysis. If it moved, the push is refused and a fresh scan is required.
- The app does not force-push, does not overwrite remote commits, and does not automatically retry uncertain pushes.
- The patch parser rejects protected/sensitive paths, binary content, symlink changes and GitHub workflow changes. Review every diff, especially changes to manifests and build scripts.


## Automatic test-failure repair loop (v1.4)

After a correction patch has been applied and the user-authorized checks fail, Auto Developer can ask ChatGPT to diagnose the captured failures and return a follow-up unified diff.

1. Open ChatGPT in Auto Developer and select the conversation containing the repository work.
2. Apply the first reviewed correction patch and authorize the validation commands as usual.
3. When checks fail, enable **Automatic repair loop**, select a maximum of 1–3 attempts, and explicitly authorize sending the test output to the active ChatGPT conversation.
4. For each attempt, Auto Developer sends the failing command output and the changed-file list to ChatGPT, extracts its unified diff, validates the paths and worktree state, applies the patch locally, and reruns the same previously authorized validation commands.
5. The loop stops when all checks pass, the attempt limit is reached, the AI response does not contain a valid safe patch, or an integrity check fails.

Safety boundaries:

- Each loop requires a separate explicit user action. The default limit is two attempts; the maximum is three.
- Test output is bounded and common private-key, API-key, password, and token formats are redacted before it is sent to ChatGPT. Redaction is best-effort; do not use this feature with logs you are not authorized to share.
- Repair patches are revalidated against protected paths, the analyzed base commit, the exact approved worktree file set, current file hashes, Git's apply check, and whitespace checks. Automatic repair cannot modify tests, dependency manifests, lockfiles, or validation configuration.
- The loop reuses only the validation commands already approved by the user. It cannot introduce and execute a new project script during repair.
- If a test or another process modifies files outside the approved patch, or changes a patched file unexpectedly, the loop stops instead of overwriting those changes.
- The loop never commits or pushes. After successful checks, publication still requires the separate typed branch confirmation and remote-head verification.
- If Auto Developer restarts during a loop, the loop is marked interrupted. It is not resumed automatically because ChatGPT may already have received the request or a patch may already have been applied.


## Expanded static detection engine (v1.5)

The repository scan now combines line-level indicators with bounded multi-line patterns and simple control-flow context. The detection summary reports a rule-engine version and counts by category and severity; results are prioritized by severity and confidence.

### Security signals

- Dynamic code execution and HTML injection sinks (\`eval\`, \`Function\`, \`innerHTML\`, \`dangerouslySetInnerHTML\`, \`document.write\`).
- Potential SQL injection where query strings appear to use interpolation or concatenation, including common ORM/raw-query APIs.
- Potential SSRF and open redirects when request destinations are taken directly from request parameters.
- Shell command construction, Python subprocess usage with \`shell=True\`, and native process execution.
- Unsafe YAML/pickle/PHP deserialization, weak password hashing, JWT decoding without visible signature verification, insecure randomness for security-sensitive values, and TLS verification disabled.
- Wildcard CORS combined with credentials, permissive filesystem permissions, direct client-controlled file access, stack-trace disclosure, debug mode, and insecure cookie flags.
- Credential-like literals are redacted; obvious placeholder/environment references are less likely to be reported as secrets.

### Bug and performance signals

- Async callbacks passed to \`forEach\`, swallowed exceptions, and possible React timer leaks.
- Database-like queries inside loops (possible N+1 access) and sequential awaited work in loops.
- Synchronous filesystem calls in JavaScript/TypeScript server code.
- Multi-line checks are used for SQL/query construction, request URL flows, CORS configuration, Python subprocess options, path construction, and empty catch blocks.
- The scanner has a 64 MiB total source-read budget and skips minified bundles, generated declaration files, vendor/dependency folders, and oversized files to keep memory usage bounded.

### Interpretation

- These are static indicators, not proof of exploitability or runtime impact. Every result is marked \`needs_review\`; ChatGPT is asked to validate source-to-sink paths and cite exact evidence before it becomes an actionable finding.
- The rules are intentionally conservative. Dynamic language behavior, framework conventions, taint propagation through helper functions, authorization policy, dependency CVEs, and runtime-only conditions cannot be conclusively established by these patterns.
- Regular-expression backtracking signals are deliberately low-confidence until attacker-controlled input and input size are verified.
- A clean scan does not prove that the repository is secure, bug-free, or performant. For deeper assurance, add framework-specific linters, SAST/taint tools, dependency auditing, and runtime profiling to the project’s approved validation commands.

### ChatGPT tab discovery and remembered selection (v1.7)

Auto Developer filters discovered tabs to `chatgpt.com` conversations, automatically selects the last conversation you used when it is present, and remembers the selected conversation across dashboard/server restarts in its local state file. If that exact tab is unavailable, it falls back to another currently available ChatGPT tab. The extension flow lists only tabs explicitly shared with the Playwright Extension; CDP discovery lists tabs exposed by the local debugging endpoint. No tab contents are read during discovery.


## Feature Development (v1.8.0)

Auto Developer now includes a feature-backlog workflow. Enter 1–15 feature requests (one per line; optional `[critical]`, `[high]`, `[medium]` or `[low]` prefix), choose an existing GitHub repository or initialize a new local Git project, and prepare a repository-aware plan with ChatGPT. After reviewing the plan, generate one implementation task per feature. Each task must return a standard unified diff inside an `AUTO_DEVELOPER_PATCH` marker. Select completed patches and apply them together to the local workspace; the patch pipeline checks paths, the analyzed base commit and applicability before writing files. Detected test/lint/type/build commands require explicit confirmation. Commit and push is a separate action with exact branch confirmation.

For a new local project, Auto Developer creates a `main` Git repository with a README and `.gitignore`. To publish it on GitHub, first create an **empty** GitHub repository, attach its URL as `origin` in the Feature Development panel, then validate and confirm the initial push. Git credentials are supplied by the local Git Credential Manager / Git configuration; Auto Developer does not store a GitHub token. The app does not create GitHub repositories through the GitHub website/API.

Feature implementation is AI-assisted, not guaranteed: inspect each plan and patch, run the available project checks, and review manual setup and any unimplemented requirements before publishing. Multiple feature patches are applied as one batch so incompatible diffs fail before partial publication.


Feature Development also supports an automatic repair loop after an authorized validation run fails. The user must explicitly consent and choose 1–3 attempts. Auto Developer sends redacted/bounded failure output to the active ChatGPT conversation, applies only a guarded unified patch against the approved workspace baseline (tests and validation/dependency manifests remain protected), and reruns only the checks approved during the initial feature validation. A restart marks the loop interrupted; no automatic resume or Git commit/push occurs.


## Feature Development repair diagnostics (v1.10.0)

The automatic repair panel now explains why a repair cannot start and records a diagnostic timeline for each attempt. Preflight checks identify a missing/failed validation run, absent test output, missing approved commands, incomplete patch hashes, a missing workspace, missing user consent, an active automation, or an unavailable ChatGPT session. A blocked start is persisted in the activity history.

For each repair attempt, the dashboard records prompt preparation, the ChatGPT request/response, patch validation and application, and the post-patch validation result. Failures are classified with a specific code, a plain-language explanation, and a suggested next action. ChatGPT timeouts explicitly warn that the request may already have been submitted; inspect the conversation before retrying. Previous repair runs and their event timelines remain available in the Feature Development history, while the global activity history also records the diagnostic stage and action.

A patch that is rejected by a safety or workspace-integrity check is not applied. Failed post-repair checks show the exact command status and point to the captured validation output. Automatic repair still uses only previously approved checks and never commits or pushes changes.


## GitHub Actions verification after Feature Development push (v1.11.0)

After a Feature Development commit is pushed, the dashboard exposes the **Vérifier le workflow GitHub** action. It queries GitHub Actions for the exact pushed commit SHA, then displays each matching workflow, its status/conclusion, jobs and individual steps, with a direct link to the run on GitHub.

Possible outcomes are waiting (no run has appeared yet), running, success, failure, or skipped. The waiting state explains how to check workflow files, branch/path filters and Actions enablement. Failed workflows recommend opening the failed run and reviewing its jobs/logs. The user can re-check after a workflow completes.

Public repositories can be checked without a token. For private repositories, set GITHUB_TOKEN in the environment before starting Auto Developer, with read access to repository contents and Actions. The token is never stored in dashboard state or activity history. This feature only reads workflow status; it does not rerun workflows or change GitHub settings.


## Anti-stall and recovery protections (v1.12.0)

The full dashboard control script is restored. The frontend serializes state refreshes, bounds API requests with operation-specific deadlines, and displays recoverable connection errors instead of leaving the UI waiting without feedback. An operation banner reports the active stage and warns when the backend heartbeat stops updating. Dashboard regression tests verify all statically referenced DOM IDs and required render/polling functions.

Browser automation now configures a 10-second default action timeout and a 30-second navigation timeout. The extension handshake is limited to 60 seconds. Starting a new automation clears stale pause/stop flags, and background promises have explicit success and error observers so a rejected task cannot leave the global runner lock stuck.

Validation commands report their start, completion, failure, and periodic elapsed-time heartbeat. Each command has a bounded timeout (10 minutes by default, configurable up to 30 minutes), and the dashboard exposes the active validation command. Feature Development preparation, validation, repair and the prompt queue persist operation state; an operation that was still running during a restart is marked as interrupted.

These protections make common browser, network and process stalls visible and bounded. External services and operating-system failures can still occur, but Auto Developer should now fail clearly and allow a safe recovery instead of remaining silently stuck.


## Single-instance and operation serialization (v1.18.0)

Auto Developer now takes an exclusive process lock in `data/autodeveloper.lock` before loading or writing state. A second instance that targets the same data directory is rejected with the owning PID; a stale lock is reclaimed only when its recorded process no longer exists. Malformed lock files fail closed and are preserved for inspection. Lock release verifies the owner token so an old process cannot delete a replacement lock.

All state-changing routes use one shared busy predicate covering active queue states, in-flight browser/background promises and tracked operations. Long-running repository preparation, patch application, validation, Git remote configuration, publication and GitHub workflow checks reserve that lock before their first asynchronous step and release it on both success and failure. Browser tab discovery/close also hold the in-process promise lock.

SIGINT/SIGTERM now stop the runner, allow a bounded graceful drain, persist an interrupted operation state, close the browser, and release the process lock. Uncaught exceptions and unhandled rejections trigger a fatal shutdown after recording the error, rather than leaving the server running in an undefined state.

New unit tests cover exclusive instance ownership, stale/corrupt lock recovery, owner-safe release, and the shared busy predicate.


Startup recovery also clears persisted transient GitHub Actions / validation busy flags. If validation was interrupted, its pipeline is marked failed so it can be run again; interrupted scans and patch applications are surfaced as errors requiring inspection, and an interrupted push is explicitly marked for remote verification before retrying.


## Détection des opérations bloquées

Le watchdog contrôle la progression toutes les 15 secondes. Après 2 minutes sans heartbeat, il enregistre un diagnostic horodaté (étape, durée, gravité et prochain délai). Les délais de récupération suivent une progression exponentielle de 5, 10, 20, 40 puis 60 secondes maximum. Si le processus de travail est encore actif, Auto Developer ne renvoie jamais un prompt ni ne réapplique un patch : il conserve les diagnostics et évite les doublons. Si le processus a disparu et que l'opération est immobile depuis au moins 4 minutes, les verrous obsolètes sont libérés et l'état est marqué comme interrompu pour permettre une reprise sûre. Les diagnostics sont inclus dans l'état et le rapport exportable.


## Reprise automatique des validations interrompues (v1.22.0)

Lorsqu'Auto Developer redémarre pendant la validation d'un patch Feature Development déjà appliqué et confirmé, il programme automatiquement la reprise des seules commandes précédemment autorisées. La reprise ne renvoie aucun prompt à ChatGPT et ne réapplique aucun patch. Elle attend un délai progressif (5, 10 puis 20 secondes) et s'arrête après trois exécutions maximum.

Avant chaque exécution, Auto Developer vérifie que le workspace existe toujours, que HEAD correspond au commit de base approuvé, que la liste exacte des fichiers modifiés n'a pas changé, que chaque empreinte SHA-256 correspond au patch appliqué, que `git diff --check` passe et que les identifiants des commandes autorisées sont toujours disponibles. Toute divergence bloque immédiatement la reprise sans exécuter de commande.

Une expiration de commande peut déclencher une nouvelle tentative dans la limite configurée. Un échec fonctionnel ordinaire arrête la reprise et laisse les diagnostics et sorties à examiner. Les tentatives, contrôles d'intégrité, délais et résultats sont persistés dans l'historique et le rapport exportable. Aucun commit ni push n'est effectué automatiquement.


## Fiabilité du cycle Feature Development (v1.24.0)

Chaque tâche Feature Development est considérée terminée uniquement après vérification stable des workflows GitHub déclenchés par son commit sur `main`. Si un workflow échoue, Auto Developer demande à ChatGPT d'inspecter les jobs et leurs logs, de corriger directement le dépôt, de pousser un nouveau commit, puis vérifie à nouveau ce nouveau SHA. Trois correctifs automatiques au maximum sont autorisés par tâche ; un échec persistant bloque la file avant la fonctionnalité suivante.

Les étapes de cette boucle sont persistées : commit contrôlé, numéro de tentative, baseline de conversation, confirmation d'envoi du prompt, réponse de réparation reçue, nouveau reçu de push et commit à revérifier. Après redémarrage, une réponse déjà envoyée est récupérée à partir de sa baseline ; un correctif déjà poussé est revalidé sur son SHA exact. Un état de soumission ambigu est bloqué pour contrôle manuel plutôt que de risquer un prompt ou un push en double. L'historique CI de chaque tâche conserve les commits en échec, les correctifs poussés et le résultat final.


## Exécution parallèle sur plusieurs conversations ChatGPT (v1.25.0)

Connectez le navigateur via Playwright Extension ou CDP, détectez les conversations ChatGPT ouvertes, chargez une file générale de prompts, puis sélectionnez de 2 à 8 onglets distincts dans **Multi-chat execution**. Auto Developer répartit les prompts en round-robin entre les conversations. Chaque onglet dispose de son propre worker, de son index de progression, de ses checkpoints et de ses réponses ; les commandes restent séquentielles dans un même onglet et s'exécutent en parallèle entre onglets.

Le tableau de bord affiche séparément chaque conversation et le nombre de commandes terminées. Pause, reprise et arrêt agissent sur tous les workers. Les réponses et statuts sont recopiés dans la file principale et sauvegardés.

Après un redémarrage, chaque worker est marqué comme interrompu. Après reconnexion au même navigateur, **Resume interrupted conversations** retrouve chaque onglet par son URL de conversation, puis réconcilie les checkpoints avant de continuer. Un prompt déjà soumis n'est pas renvoyé ; une soumission ambiguë reste bloquée pour vérification manuelle. Les tâches Feature Development et les pipelines spécialisés ne sont pas distribués en parallèle, afin d'éviter le partage concurrent d'un même dépôt ou d'un même contexte d'analyse.

## Correctif de sauvegarde Windows (v1.25.1)

La rotation de la sauvegarde `state.json.bak` synchronise désormais la copie temporaire avec un descripteur ouvert en lecture/écriture. Sous Windows, `fsyncSync` peut renvoyer `EPERM` sur un descripteur ouvert en lecture seule, ce qui empêchait le démarrage du serveur après la première rotation de sauvegarde. Un test de non-régression vérifie le mode du descripteur et l'exécution effective de la synchronisation.
