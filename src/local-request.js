"use strict";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

function readHeader(request, name) {
  if (request && typeof request.get === "function") return request.get(name);
  const headers = request && request.headers;
  return headers && (headers[name.toLowerCase()] || headers[name]) || "";
}

function parseLocalAuthority(value) {
  const input = String(value || "").trim();
  if (!input || input.includes("/") || input.includes("\\") || /[\s@?#]/.test(input)) return null;
  try {
    const parsed = new URL("http://" + input);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    return {
      hostname: parsed.hostname.toLowerCase().replace(/\.$/, ""),
      port: Number(parsed.port || 80)
    };
  } catch {
    return null;
  }
}

function isTrustedLocalRequest(request, expectedPort = 3210) {
  const port = Number(expectedPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;

  const host = parseLocalAuthority(readHeader(request, "host"));
  if (!host || !LOCAL_HOSTS.has(host.hostname) || host.port !== port) return false;

  const originValue = readHeader(request, "origin");
  if (!originValue) return true;

  try {
    const origin = new URL(String(originValue));
    if (origin.protocol !== "http:" || origin.username || origin.password ||
        origin.pathname !== "/" || origin.search || origin.hash ||
        !LOCAL_HOSTS.has(origin.hostname.toLowerCase().replace(/\\.$/, "")) ||
        Number(origin.port || 80) !== port) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

module.exports = { isTrustedLocalRequest, parseLocalAuthority };
