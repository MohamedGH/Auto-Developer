"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { parseGithubRepository, summarizeWorkflowRuns, verifyGithubCommitOnBranch, fetchGithubWorkflowStatus } = require("./github-actions");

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
  assert.equal(summarizeWorkflowRuns([{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "skipped" }]).status, "skipped");
  assert.equal(summarizeWorkflowRuns([{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "neutral" }]).status, "failure");
  assert.equal(summarizeWorkflowRuns([{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "cancelled" }]).status, "failure");
});
test("queries workflows for exact pushed commit and includes job steps", async () => {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(String(url));
    if (calls.length === 1) return { ok: true, status: 200, json: async () => ({ workflow_runs: [{
      id: 17, name: "CI", run_number: 4, status: "completed", conclusion: "success", event: "push", head_branch: "main",
      head_sha: "abcdef1234567890", html_url: "https://github.com/acme/demo/actions/runs/17"
    }] }) };
    return { ok: true, status: 200, json: async () => ({ jobs: [{ id: 23, name: "quality", status: "completed", conclusion: "success",
      steps: [{ name: "Run tests", status: "completed", conclusion: "success", number: 2 }] }] }) };
  };
  const result = await fetchGithubWorkflowStatus({ repositoryUrl: "https://github.com/acme/demo", commitSha: "abcdef1234567890", token: "test-token", fetchImpl });
  assert.equal(result.status, "success");
  assert.equal(result.event, "push");
  assert.equal(result.branch, "main");
  assert.equal(result.runs[0].jobs[0].steps[0].name, "Run tests");
  assert.match(calls[0], /head_sha=abcdef1234567890/);
  assert.match(calls[0], /event=push&per_page=100/);
  assert.match(calls[1], /actions\/runs\/17\/jobs/);
});
test("ignores successful workflow runs from another event or branch", async () => {
  const fetchImpl = async url => {
    if (String(url).includes("/actions/runs?")) return {
      ok: true, status: 200, json: async () => ({ workflow_runs: [
        { id: 31, status: "completed", conclusion: "success", event: "pull_request", head_branch: "main", head_sha: "abcdef1234567890" },
        { id: 32, status: "completed", conclusion: "success", event: "push", head_branch: "develop", head_sha: "abcdef1234567890" }
      ] })
    };
    throw new Error("No jobs should be requested for filtered runs.");
  };
  const result = await fetchGithubWorkflowStatus({ repositoryUrl: "https://github.com/acme/demo", commitSha: "abcdef1234567890", fetchImpl });
  assert.equal(result.status, "waiting");
  assert.equal(result.runs.length, 0);
  assert.equal(result.event, "push");
  assert.equal(result.branch, "main");
});

test("verifies that a pushed commit exists in main history", async () => {
  const calls = [];
  const payloads = [{ sha: "a".repeat(40) }, { status: "ahead", commits: [{ sha: "b".repeat(40) }] }];
  const result = await verifyGithubCommitOnBranch({
    repositoryUrl: "https://github.com/acme/demo",
    commitSha: "a".repeat(40),
    fetchImpl: async url => {
      calls.push(String(url));
      const payload = payloads.shift();
      return { ok: true, status: 200, json: async () => payload };
    }
  });
  assert.equal(result.verified, true);
  assert.equal(result.branch, "main");
  assert.match(calls[0], /commits\/a{40}$/);
  assert.match(calls[1], /compare\/a{40}\.\.\.main$/);
});
test("rejects commits not contained in the requested branch", async () => {
  const payloads = [{ sha: "a".repeat(40) }, { status: "diverged", commits: [] }];
  await assert.rejects(verifyGithubCommitOnBranch({
    repositoryUrl: "https://github.com/acme/demo",
    commitSha: "a".repeat(40),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => payloads.shift() })
  }), /historique actuel/);
});
test("explains private repository authorization failures", async () => {
  await assert.rejects(fetchGithubWorkflowStatus({
    repositoryUrl: "https://github.com/acme/private", commitSha: "abcdef1234567890",
    fetchImpl: async () => ({ ok: false, status: 403 })
  }), /GITHUB_TOKEN/);
});
