"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { parseGithubRepository, summarizeWorkflowRuns, fetchGithubWorkflowStatus } = require("./github-actions");

test("parses HTTPS and SSH GitHub remotes", () => {
  assert.deepEqual(parseGithubRepository("https://github.com/acme/demo.git"), { owner: "acme", repo: "demo", fullName: "acme/demo" });
  assert.deepEqual(parseGithubRepository("git@github.com:acme/demo.git"), { owner: "acme", repo: "demo", fullName: "acme/demo" });
  assert.deepEqual(parseGithubRepository("ssh://git@github.com/acme/demo.git"), { owner: "acme", repo: "demo", fullName: "acme/demo" });
});
test("rejects non-GitHub remotes", () => assert.throws(() => parseGithubRepository("https://gitlab.com/acme/demo.git"), /URL GitHub reconnue/));
test("summarizes absent, running, successful, failed and skipped workflows", () => {
  assert.equal(summarizeWorkflowRuns([]).status, "waiting");
  assert.equal(summarizeWorkflowRuns([{ status: "in_progress" }]).status, "running");
  assert.equal(summarizeWorkflowRuns([{ status: "completed", conclusion: "success" }]).status, "success");
  assert.equal(summarizeWorkflowRuns([{ status: "completed", conclusion: "failure" }]).status, "failure");
  assert.equal(summarizeWorkflowRuns([{ status: "completed", conclusion: "skipped" }]).status, "skipped");
});
test("queries workflows for exact pushed commit and includes job steps", async () => {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(String(url));
    if (calls.length === 1) return { ok: true, status: 200, json: async () => ({ workflow_runs: [{
      id: 17, name: "CI", run_number: 4, status: "completed", conclusion: "success",
      head_sha: "abcdef1234567890", html_url: "https://github.com/acme/demo/actions/runs/17"
    }] }) };
    return { ok: true, status: 200, json: async () => ({ jobs: [{ id: 23, name: "quality", status: "completed", conclusion: "success",
      steps: [{ name: "Run tests", status: "completed", conclusion: "success", number: 2 }] }] }) };
  };
  const result = await fetchGithubWorkflowStatus({ repositoryUrl: "https://github.com/acme/demo", commitSha: "abcdef1234567890", token: "test-token", fetchImpl });
  assert.equal(result.status, "success");
  assert.equal(result.runs[0].jobs[0].steps[0].name, "Run tests");
  assert.match(calls[0], /head_sha=abcdef1234567890/);
  assert.match(calls[1], /actions\/runs\/17\/jobs/);
});
test("explains private repository authorization failures", async () => {
  await assert.rejects(fetchGithubWorkflowStatus({
    repositoryUrl: "https://github.com/acme/private", commitSha: "abcdef1234567890",
    fetchImpl: async () => ({ ok: false, status: 403 })
  }), /GITHUB_TOKEN/);
});
