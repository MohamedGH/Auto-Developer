"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn, spawnSync } = require("node:child_process");
const { chromium } = require("playwright");

function getDefaultProfileDir() {
  return path.join(os.homedir(), ".auto-developer", "chatgpt-test-profile");
}

function samePath(left, right) {
  const normalize = value => path.resolve(value).replace(/[\\/]+$/, "").toLowerCase();
  return normalize(left) === normalize(right);
}

function assertDedicatedProfile(profileDir) {
  const requested = path.resolve(profileDir || getDefaultProfileDir());
  const localAppData = process.env.LOCALAPPDATA || "";
  const programFiles = process.env.PROGRAMFILES || "";
  const forbidden = [
    localAppData && path.join(localAppData, "Google", "Chrome", "User Data"),
    localAppData && path.join(localAppData, "Microsoft", "Edge", "User Data"),
    programFiles && path.join(programFiles, "Google", "Chrome", "User Data"),
    path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome"),
    path.join(os.homedir(), "Library", "Application Support", "Microsoft Edge"),
    path.join(os.homedir(), ".config", "google-chrome"),
    path.join(os.homedir(), ".config", "microsoft-edge")
  ].filter(Boolean);

  if (forbidden.some(candidate => samePath(requested, candidate))) {
    throw new Error("Le profil de test ne peut pas être le profil Chrome/Edge personnel. Utilisez le profil dédié Auto Developer.");
  }
  return requested;
}

function resolveBrowserExecutable() {
  const candidates = [
    process.env.AUTO_DEVELOPER_TEST_CHROME,
    process.env.CHROME_PATH,
    process.platform === "win32" && process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
    process.platform === "win32" && process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
    process.platform === "win32" && process.env["PROGRAMFILES(X86)"] && path.join(process.env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe"),
    process.platform === "win32" && process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Microsoft", "Edge", "Application", "msedge.exe"),
    process.platform === "darwin" && "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    process.platform === "darwin" && "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    process.platform === "linux" && "/usr/bin/google-chrome",
    process.platform === "linux" && "/usr/bin/google-chrome-stable",
    process.platform === "linux" && "/usr/bin/chromium",
    process.platform === "linux" && "/usr/bin/chromium-browser"
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) && fs.existsSync(candidate)) return candidate;
  }

  const playwrightChromium = chromium.executablePath();
  if (fs.existsSync(playwrightChromium)) return playwrightChromium;
  throw new Error("Aucun Chromium/Chrome installé. Exécutez « npx playwright install chromium » ou définissez AUTO_DEVELOPER_TEST_CHROME.");
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function waitForCdp(endpoint, child, timeoutMs = 60000) {
  const startedAt = Date.now();
  let lastError = null;
  while (Date.now() - startedAt < timeoutMs) {
    if (child.exitCode !== null) {
      throw new Error("Chromium s'est fermé avant de publier son endpoint CDP (code " + child.exitCode + ").");
    }
    try {
      const response = await fetch(endpoint + "/json/version");
      if (response.ok) {
        const details = await response.json();
        if (details && details.webSocketDebuggerUrl) return details;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error("Chromium n'a pas démarré son endpoint CDP " + endpoint + ". " + (lastError ? lastError.message : ""));
}

async function startDedicatedBrowser(options = {}) {
  const profileDir = assertDedicatedProfile(options.profileDir || getDefaultProfileDir());
  const port = Number(options.port) || await getFreePort();
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Port CDP invalide.");
  await fs.promises.mkdir(profileDir, { recursive: true });

  const executable = options.executable || resolveBrowserExecutable();
  const args = [
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=" + port,
    "--remote-allow-origins=*",
    "--user-data-dir=" + profileDir,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-popup-blocking",
    "--new-window",
    options.initialUrl || "about:blank"
  ];
  if (options.headless) {
    args.unshift("--headless=new", "--disable-gpu", "--disable-dev-shm-usage");
    if (process.platform === "linux") args.unshift("--no-sandbox");
  }

  const child = spawn(executable, args, {
    stdio: "ignore",
    windowsHide: false,
    detached: process.platform !== "win32"
  });
  const endpoint = "http://127.0.0.1:" + port;
  try {
    await waitForCdp(endpoint, child, options.startupTimeoutMs || 60000);
  } catch (error) {
    await stopDedicatedBrowser(child);
    throw error;
  }

  return {
    child,
    endpoint,
    port,
    profileDir,
    executable,
    close: () => stopDedicatedBrowser(child)
  };
}

async function stopDedicatedBrowser(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try { process.kill(-child.pid, "SIGTERM"); } catch {
      try { child.kill("SIGTERM"); } catch {}
    }
  }
  await Promise.race([
    new Promise(resolve => child.once("exit", resolve)),
    new Promise(resolve => setTimeout(resolve, 5000))
  ]);
  if (child.exitCode === null && process.platform !== "win32") {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  }
}

module.exports = {
  getDefaultProfileDir,
  getFreePort,
  resolveBrowserExecutable,
  startDedicatedBrowser,
  stopDedicatedBrowser
};
