"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { isSupportedChatGptUrl, normalizeChatConversationUrl } = require("./chatgpt-url");
test("accepts HTTPS ChatGPT domains and normalizes query and hash fragments", () => {
  assert.equal(isSupportedChatGptUrl("https://chatgpt.com/c/123"), true);
  assert.equal(isSupportedChatGptUrl("https://chat.openai.com/c/123"), true);
  assert.equal(normalizeChatConversationUrl("https://chatgpt.com/c/123?model=auto#latest"), "https://chatgpt.com/c/123");
  assert.equal(normalizeChatConversationUrl("https://chat.openai.com/"), "https://chat.openai.com/");
});
test("rejects insecure, credentialed, non-standard-port and lookalike origins", () => {
  for (const value of ["http://chatgpt.com/c/123","https://user@chatgpt.com/c/123","https://user:password@chatgpt.com/c/123","https://chatgpt.com:8443/c/123","https://chatgpt.com.evil.example/c/123","https://evil-chatgpt.com/c/123","https://evil.example/?next=https://chatgpt.com"]) {
    assert.equal(isSupportedChatGptUrl(value), false, value);
    assert.equal(normalizeChatConversationUrl(value), "", value);
  }
});
