# Auto Developer — Windows

A local Windows application that sends a queue of improvement instructions to an already-authenticated ChatGPT browser session, waits for each answer to finish, records it, and then sends the next instruction.

## Requirements

- Windows 10/11
- Node.js 20 LTS or newer
- An ordinary ChatGPT account and access to chatgpt.com
- Internet connection

## Install

Open PowerShell in this project folder and run each command as a single line:

```powershell
npm install
npx playwright install chromium
npm run check
npm start
```

Open `http://127.0.0.1:3210` in your browser.

## First run

1. Paste improvement instructions into the queue. Separate prompts with a line containing exactly `---`.
2. Click **Load queue**.
3. Click **Start automation**.
4. A Chromium window opens. Sign in to ChatGPT normally if needed.
5. Navigate to the conversation where you want the work to continue.
6. Keep the browser and the terminal open. The runner submits one prompt at a time.
7. Monitor status and history in the dashboard.

The first run may take up to three minutes to allow manual sign-in. The browser profile is persisted in `browser-profile`, so subsequent runs should retain the session unless ChatGPT requires reauthentication.

## Example prompt queue

The dashboard includes a sample queue. Customize it to your repository and workflow. Useful prompts should tell ChatGPT which repository is in scope, what constraints apply, and what counts as completion.

## Data

- `data/state.json`: current queue and progress
- `data/history.jsonl`: append-only event and response history
- `browser-profile/`: persistent Chromium profile and login session

Do not publish or share `browser-profile`; it may contain authenticated session data.

## Important limitations

- This uses the ChatGPT website UI, not an official API. ChatGPT may change its markup; if so, selectors in `src/automation.js` may need updating.
- The runner checks for the stop-generation control and stable assistant output. UI-only detection cannot guarantee perfect completion detection in every ChatGPT experiment or browser version. Inspect the first run.
- Keep one Auto Developer instance active. Do not manually send messages in the same conversation while the queue is running.
- A failed or timed-out prompt is marked as failed and the queue stops. Inspect the ChatGPT tab, then use **Retry failed prompt** and **Start automation**.
- This app does not directly edit files, run repository tests, or commit/push to GitHub. It automates the prompt-and-response stage only.
- Follow the terms and usage limits of the services you use. Do not use this tool to bypass account protections or automate CAPTCHA.

## Troubleshooting

**Composer not found:** Confirm you are signed in and the ChatGPT page has loaded. Check whether ChatGPT changed its composer markup.

**Prompt sent but no completion detected:** Increase the timeout in the dashboard. Inspect the browser tab; a network interruption or confirmation dialog may have blocked the response.

**Browser fails to launch:** Run `npx playwright install chromium` again and check that another process is not locking `browser-profile`.

**Port already in use:** In PowerShell, use `$env:PORT=3211; npm start`, then open `http://127.0.0.1:3211`.
