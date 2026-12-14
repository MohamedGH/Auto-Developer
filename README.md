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

## Reliability and recovery

- The queue and settings are stored in \`data/state.json\`.
- Execution events and assistant responses are appended to \`data/history.jsonl\`.
- The browser profile is stored in \`browser-profile/\`.
- If the application exits while a prompt is running, it marks that prompt as interrupted and requires manual review. It does **not** automatically re-send the prompt, because the message may already have reached ChatGPT.
- Before retrying an interrupted or timed-out prompt, inspect the ChatGPT conversation to avoid duplicate work.
- The response detector checks for a new assistant message and stable text over multiple polling intervals. ChatGPT's website markup can change, so the first live run should be supervised.
- The app does not directly edit local repository files, execute project tests, or push Git commits. It automates the prompt-and-response stage only.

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
