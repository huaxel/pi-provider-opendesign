import assert from "node:assert/strict";
import { test } from "node:test";

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { KEY_NEVER_EXPIRES, createKeyLogin, getApiKey, refreshKey } from "../auth.ts";
import { resolveApiKey } from "../catalog.ts";
import type { OAuthLoginCallbacks } from "@earendil-works/pi-ai";

function callbacks(answers: string[], progress: string[] = []): OAuthLoginCallbacks {
  let index = 0;
  return {
    onAuth: () => {},
    onDeviceCode: () => {},
    onPrompt: async () => answers[index++] ?? "",
    onProgress: (message) => progress.push(message),
    onManualCodeInput: async () => "",
    onSelect: async () => undefined,
    signal: AbortSignal.timeout(5_000),
  };
}

test("login validates the key and stores it as a non-expiring credential", async () => {
  const progress: string[] = [];
  const seen: Array<{ key: string; signal?: AbortSignal }> = [];
  const login = createKeyLogin({
    fetchCatalog: async (apiKey, signal) => {
      seen.push({ key: apiKey, signal });
      return [{ id: "deepseek-v4.1-flash" }, { id: "glm-5.4" }];
    },
  });

  const credentials = await login(callbacks(["  sk-router-key  "], progress));
  assert.equal(credentials.access, "sk-router-key");
  assert.equal(credentials.refresh, "sk-router-key");
  assert.equal(credentials.expires, KEY_NEVER_EXPIRES);
  assert.deepEqual(seen.map((entry) => entry.key), ["sk-router-key"]);
  assert.ok(seen[0]?.signal, "the login should forward its abort signal");
  assert.match(progress.join("\n"), /Validating key/);
  assert.match(progress.join("\n"), /2 chat models available/);
  assert.equal(getApiKey(credentials), "sk-router-key");
});

test("login rejects an empty key without calling the router", async () => {
  let called = false;
  const login = createKeyLogin({
    fetchCatalog: async () => {
      called = true;
      return [];
    },
  });
  await assert.rejects(() => login(callbacks(["   "])), /No API key entered/);
  assert.equal(called, false);
});

test("login surfaces transport failures and empty catalogs", async () => {
  await assert.rejects(
    () =>
      createKeyLogin({
        fetchCatalog: async () => {
          throw new Error("GET /v1/models -> HTTP 401");
        },
      })(callbacks(["sk-bad"])),
    /Key validation failed: GET \/v1\/models -> HTTP 401/,
  );

  await assert.rejects(
    () => createKeyLogin({ fetchCatalog: async () => [] })(callbacks(["sk-empty"])),
    /returned no models/,
  );
});

test("refresh returns the key unchanged and getApiKey refuses a corrupt credential", async () => {
  const credentials = { access: "sk-key", refresh: "sk-key", expires: KEY_NEVER_EXPIRES };
  assert.deepEqual(await refreshKey(credentials), credentials);
  assert.throws(() => getApiKey({ access: "", refresh: "", expires: 0 }), /no API key/);
});

test("a key that can only reach non-chat models is accepted without claiming models", async () => {
  const progress: string[] = [];
  const credentials = await createKeyLogin({
    fetchCatalog: async () => [{ id: "video-only", architecture: { output_modalities: ["video"] } }],
  })(callbacks(["sk-video"], progress));
  assert.equal(credentials.access, "sk-video");
  assert.match(progress.join("\n"), /Key accepted, but the router listed no chat models/);
});

test("an auth.json that cannot be read falls back to the environment key", () => {
  const dir = mkdtempSync(join(tmpdir(), "opendesign-authdir-"));
  const previous = {
    agent: process.env.PI_CODING_AGENT_DIR,
    key: process.env.OPENDESIGN_API_KEY,
  };
  // A directory where the file belongs: reading it raises EISDIR whatever the
  // process user is, so this exercises the read failure rather than the parse.
  mkdirSync(join(dir, "auth.json"));
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.OPENDESIGN_API_KEY = "sk-env";
  try {
    assert.equal(resolveApiKey(), "sk-env");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous.agent;
    if (previous.key === undefined) delete process.env.OPENDESIGN_API_KEY;
    else process.env.OPENDESIGN_API_KEY = previous.key;
  }
});
