"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getRunnerContexts, isRunnerConnected, selectRunnerPage, listRunnerTabs, findRunnerPage
} = require("./browser-session");

function makePage(url, title = "ChatGPT", closed = false) {
  return {
    url: () => url,
    title: async () => title,
    isClosed: () => closed
  };
}
function makeContext(pages) {
  return { pages: () => pages };
}

test("managed persistent contexts work even when no Browser object is exposed", () => {
  const page = makePage("https://chatgpt.com/");
  const context = makeContext([page]);
  const runner = { connectionMode: "managed", context, browser: null };
  assert.deepEqual(getRunnerContexts(runner), [context]);
  assert.equal(isRunnerConnected(runner), true);
  assert.equal(selectRunnerPage(runner, 0, 0).page, page);
});

test("external CDP and extension sessions use all connected browser contexts", () => {
  const first = makeContext([makePage("https://chatgpt.com/c/one")]);
  const second = makeContext([makePage("https://chatgpt.com/c/two")]);
  const browser = { contexts: () => [first, second], isConnected: () => true };
  const runner = { connectionMode: "cdp", browser, context: first };
  assert.deepEqual(getRunnerContexts(runner), [first, second]);
  assert.equal(selectRunnerPage(runner, 1, 0).context, second);
});

test("disconnected browser handles do not masquerade as an active session", () => {
  const browser = { contexts: () => [makeContext([makePage("https://chatgpt.com/")])], isConnected: () => false };
  assert.equal(isRunnerConnected({ browser, context: null }), false);
});

test("managed tab listing identifies generated blank conversations without exposing extension pages", async () => {
  const generated = makePage("https://chatgpt.com/", "ChatGPT");
  const existing = makePage("https://chatgpt.com/c/existing", "Existing chat");
  const extension = makePage("chrome-extension://example/popup.html");
  const context = makeContext([generated, existing, extension]);
  const runner = {
    connectionMode: "managed",
    context,
    isManagedNewConversationPage: page => page === generated
  };
  const tabs = await listRunnerTabs(runner);
  assert.deepEqual(tabs.map(tab => [tab.pageIndex, tab.title, tab.isNewConversation]), [
    [0, "ChatGPT", true], [1, "Existing chat", false]
  ]);
});

test("resume resolves same-URL headless new chats through their saved page indexes", () => {
  const first = makePage("https://chatgpt.com/", "New chat 1");
  const second = makePage("https://chatgpt.com/", "New chat 2");
  const runner = { connectionMode: "managed", context: makeContext([first, second]) };
  assert.equal(findRunnerPage(runner, "https://chatgpt.com/", 0, 1).page, second);
  assert.throws(() => findRunnerPage(runner, "https://chatgpt.com/"), /plusieurs onglets/i);
});


test("closed managed contexts are not reported as connected", () => {
  const closedPage = makePage("https://chatgpt.com/", "Closed", true);
  const runner = { connectionMode: "managed", context: makeContext([closedPage]) };
  assert.equal(isRunnerConnected(runner), false);
  assert.throws(() => selectRunnerPage(runner, 0, 0), /no longer available/i);
});
