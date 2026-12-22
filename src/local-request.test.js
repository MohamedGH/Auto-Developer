"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { isTrustedLocalRequest, parseLocalAuthority } = require("./local-request");

function request(host, origin) {
  return { headers: { host, ...(origin === undefined ? {} : { origin }) } };
}

test("accepts localhost dashboard and loopback requests on the configured port", () => {
  assert.equal(isTrustedLocalRequest(request("127.0.0.1:3210", "http://127.0.0.1:3210"), 3210), true);
  assert.equal(isTrustedLocalRequest(request("localhost:3210", "http://localhost:3210"), 3210), true);
  assert.equal(isTrustedLocalRequest(request("127.0.0.1:3210"), 3210), true);
});

test("rejects foreign Host headers and DNS-rebinding origins", () => {
  assert.equal(isTrustedLocalRequest(request("attacker.example:3210"), 3210), false);
  assert.equal(isTrustedLocalRequest(request("attacker.example:3210", "http://attacker.example:3210"), 3210), false);
  assert.equal(isTrustedLocalRequest(request("127.0.0.1:3210", "http://attacker.example:3210"), 3210), false);
});

test("rejects wrong ports, malformed authorities and non-HTTP origins", () => {
  assert.equal(isTrustedLocalRequest(request("localhost:3211"), 3210), false);
  assert.equal(isTrustedLocalRequest(request("localhost:3210/path"), 3210), false);
  assert.equal(isTrustedLocalRequest(request("localhost:3210", "https://localhost:3210"), 3210), false);
  assert.equal(isTrustedLocalRequest(request("localhost:3210", "null"), 3210), false);
  assert.equal(isTrustedLocalRequest(request("localhost:3210"), 0), false);
});

test("parses local authorities without accepting userinfo or path suffixes", () => {
  assert.deepEqual(parseLocalAuthority("localhost:3210"), { hostname: "localhost", port: 3210 });
  assert.equal(parseLocalAuthority("user@localhost:3210"), null);
  assert.equal(parseLocalAuthority("localhost:3210/evil"), null);
});
