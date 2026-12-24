"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const css = fs.readFileSync(path.join(root, "public", "style.css"), "utf8");
const html = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");

test("dashboard UX keeps keyboard focus visible on every interactive control", () => {
  assert.match(css, /button:focus-visible[\s\S]*?outline:\s*2px solid var\(--focus-ring\)/);
  assert.match(css, /summary:focus-visible/);
});

test("dashboard UX keeps touch targets and mobile card layout usable", () => {
  assert.match(css, /\.parallel-card-toolbar button\s*\{[^}]*min-height:\s*44px/s);
  assert.match(css, /@media\s*\(max-width:\s*650px\)/);
  assert.match(css, /\.dashboard-card-content\s*\{\s*padding:\s*14px/s);
});

test("dashboard UX respects reduced-motion preferences", () => {
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
});

test("dashboard HTML requests the refreshed UX stylesheet", () => {
  assert.match(html, /style\.css\?v=multi-tab-tutorial-1/);
});
