"use strict";

const { normalizeChatConversationUrl } = require("./chatgpt-url");

function getRunnerContexts(runner) {
  if (!runner || typeof runner !== "object") return [];
  if (runner.connectionMode === "managed" && runner.context) {
    const pages = typeof runner.context.pages === "function" ? runner.context.pages() : [];
    return pages.some(page => page && !page.isClosed()) ? [runner.context] : [];
  }
  const browser = runner.browser;
  if (browser && typeof browser.contexts === "function" &&
      !(typeof browser.isConnected === "function" && !browser.isConnected())) {
    const contexts = browser.contexts();
    if (Array.isArray(contexts) && contexts.length) return contexts;
  }
  return runner.context ? [runner.context] : [];
}

function isRunnerConnected(runner) {
  return getRunnerContexts(runner).length > 0;
}

function selectRunnerPage(runner, contextIndex, pageIndex) {
  if (!Number.isInteger(contextIndex) || contextIndex < 0 ||
      !Number.isInteger(pageIndex) || pageIndex < 0) {
    throw new Error("Select a valid browser window and tab.");
  }
  const contexts = getRunnerContexts(runner);
  const context = contexts[contextIndex];
  if (!context) throw new Error("The selected browser window is no longer available. Find tabs again.");
  const pages = context.pages();
  const page = pages[pageIndex];
  if (!page || page.isClosed()) throw new Error("The selected tab is no longer available. Find tabs again.");
  return { context, page, contextIndex, pageIndex };
}

async function listRunnerTabs(runner) {
  const tabs = [];
  const contexts = getRunnerContexts(runner);
  for (let contextIndex = 0; contextIndex < contexts.length; contextIndex++) {
    const pages = contexts[contextIndex].pages();
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
      const page = pages[pageIndex];
      if (!page || page.isClosed()) continue;
      const url = page.url();
      if (/^(chrome|edge)-extension:|^devtools:/i.test(url)) continue;
      tabs.push({
        contextIndex,
        pageIndex,
        title: await page.title().catch(() => ""),
        url,
        isNewConversation: Boolean(
          runner && typeof runner.isManagedNewConversationPage === "function" &&
          runner.isManagedNewConversationPage(page)
        )
      });
    }
  }
  return tabs;
}

function findRunnerPage(runner, expectedUrl, preferredContextIndex, preferredPageIndex) {
  const expected = normalizeChatConversationUrl(expectedUrl);
  if (!expected) throw new Error("L'URL mémorisée de cette conversation ChatGPT est invalide.");

  if (Number.isInteger(preferredContextIndex) && Number.isInteger(preferredPageIndex)) {
    try {
      const preferred = selectRunnerPage(runner, preferredContextIndex, preferredPageIndex);
      if (normalizeChatConversationUrl(preferred.page.url()) === expected) return preferred;
    } catch {}
  }

  const matches = [];
  const contexts = getRunnerContexts(runner);
  for (let contextIndex = 0; contextIndex < contexts.length; contextIndex++) {
    const pages = contexts[contextIndex].pages();
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
      const page = pages[pageIndex];
      if (!page || page.isClosed()) continue;
      if (normalizeChatConversationUrl(page.url()) === expected) {
        matches.push({ context: contexts[contextIndex], page, contextIndex, pageIndex });
      }
    }
  }
  if (!matches.length) {
    throw new Error("La conversation " + expectedUrl + " n'est plus partagée ou ouverte. Reconnectez son onglet avant de reprendre.");
  }
  if (matches.length > 1) {
    throw new Error("Plusieurs onglets correspondent à " + expectedUrl + ". Fermez les doublons avant de reprendre pour éviter de mélanger les réponses.");
  }
  return matches[0];
}

module.exports = {
  getRunnerContexts, isRunnerConnected, selectRunnerPage, listRunnerTabs, findRunnerPage
};
