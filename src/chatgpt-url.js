"use strict";
const CHATGPT_HOSTS = new Set(["chatgpt.com", "chat.openai.com"]);
function parseSupportedChatGptUrl(value) {
  try {
    const parsed = new URL(String(value || "").trim());
    if (parsed.protocol !== "https:" || !CHATGPT_HOSTS.has(parsed.hostname.toLowerCase()) ||
        parsed.username || parsed.password || (parsed.port && parsed.port !== "443")) return null;
    return parsed;
  } catch { return null; }
}
function isSupportedChatGptUrl(value) { return Boolean(parseSupportedChatGptUrl(value)); }
function normalizeChatConversationUrl(value) {
  const parsed = parseSupportedChatGptUrl(value);
  if (!parsed) return "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.origin + (parsed.pathname.replace(/\/$/, "") || "/");
}
module.exports = { isSupportedChatGptUrl, normalizeChatConversationUrl };
