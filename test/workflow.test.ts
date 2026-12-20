import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The publish job can mint an npm token and publish irreversibly, so the few
 * properties that keep it safe are checked here rather than left to review. YAML
 * is parsed by hand: the file is small and owned by this repository, and a parser
 * dependency would be a bigger surface than the assertions.
 */
const workflowPath = join(dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows", "publish.yml");
const workflow = readFileSync(workflowPath, "utf8");

// Comments explain the rules and mention the forbidden options by name, so the
// assertions run against the executable lines only.
const code = workflow
  .split("\n")
  .filter((line) => !/^\s*#/.test(line))
  .join("\n");
const publishJob = code.slice(code.indexOf("\n  publish:"));

test("the publish workflow runs only on a version tag", () => {
  assert.match(code, /on:\n {2}push:\n {4}tags: \['v\*\.\*\.\*'\]/);
  assert.ok(!code.includes("workflow_dispatch"), "a manual run could publish an arbitrary branch's version");
});

test("every action is pinned to a commit, not a mutable tag", () => {
  const used = [...code.matchAll(/uses: ([\w./-]+)@(\S+)/g)].map((match) => ({
    action: match[1] as string,
    ref: match[2] as string,
  }));
  assert.ok(used.length > 0, "no actions found; the parse broke");
  for (const { action, ref } of used) {
    assert.match(ref, /^[0-9a-f]{40}$/, `${action} must be pinned to a full commit SHA`);
  }
});

test("the tag must match the manifest version", () => {
  assert.match(code, /Tag matches the manifest version/);
  assert.match(code, /if \[ "v\$VERSION" != "\$GITHUB_REF_NAME" \]/);
});

test("the job that can mint a token runs no dependency install", () => {
  assert.ok(publishJob.length > 0, "the publish job was not found");
  assert.ok(!/\bnpm ci\b/.test(publishJob), "install scripts must not run with token authority");
  assert.ok(!/\bnpm install\b/.test(publishJob), "install scripts must not run with token authority");
});

test("the token comes from OIDC and is masked", () => {
  assert.match(publishJob, /oidc\/token\/exchange\/package/);
  assert.match(publishJob, /::add-mask::/);
  assert.ok(!/NPM_TOKEN: \$\{\{ secrets\./.test(code), "no long-lived npm token may be stored");
});

test("publishing is guarded and the artifact is verified afterwards", () => {
  assert.match(publishJob, /Refuse to republish an existing version/);
  assert.match(publishJob, /already exists on npm/);
  assert.match(publishJob, /--provenance/);
  assert.match(publishJob, /deadline=\$\(\(SECONDS \+ \d+\)\)/, "the download poll needs a deadline");
  assert.match(publishJob, /for file in index\.ts catalog\.ts auth\.ts models\.ts/);
});
