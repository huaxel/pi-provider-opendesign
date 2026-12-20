import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { createServer } from "node:http";

import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  catalogCachePath,
  describeCacheAge,
  snapshotMatches,
  familyKey,
  priceForModel,
  resolveCatalogTimeoutMs,
  fetchLiveCatalog,
  loadCatalog,
  mergeCatalog,
  readCachedCatalog,
  fingerprint,
  resolveApiKey,
  applyVisionOverride,
  parseVisionOverrides,
  unknownVisionIds,
  selectModels,
  toModelConfig,
  writeCachedCatalog,
  type LiveModelInfo,
} from "../catalog.ts";
import { ROUTER_MODELS, type RouterChatModel } from "../models.ts";

const deepseek = ROUTER_MODELS.find((model) => model.id === "deepseek-v4.1-flash");
assert.ok(deepseek, "deepseek-v4.1-flash missing from the generated catalog");

const tmpDirs: string[] = [];
function tempCachePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "opendesign-catalog-"));
  tmpDirs.push(dir);
  return join(dir, "models.json");
}

afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

const LIVE: LiveModelInfo = {
  id: "deepseek-v4.1-flash",
  context_length: 1_048_000,
  max_completion_tokens: 128_000,
  supports_reasoning: true,
  architecture: { input_modalities: ["text", "image"] },
};

test("live limits replace the marketing figures, prices stay from the catalog", () => {
  const model = toModelConfig(LIVE);
  assert.equal(model.contextWindow, 1_048_000);
  assert.equal(model.maxTokens, 128_000);
  assert.deepEqual(model.cost, deepseek.cost);
  assert.equal(model.name, deepseek.name);
  assert.deepEqual(model.input, ["text", "image"]);
});

test("a completion cap above the context window is clamped", () => {
  const model = toModelConfig({ id: "x", context_length: 1_000, max_completion_tokens: 5_000 }, []);
  assert.equal(model.contextWindow, 1_000);
  assert.equal(model.maxTokens, 1_000);
  assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(model.input, ["text"]);
});

test("merge keeps every callable model, dropping only disabled or non-chat ones", () => {
  const models = mergeCatalog(
    [
      LIVE,
      { id: "disabled-model", enabled: false, context_length: 1_000, max_completion_tokens: 10 },
      { id: "no-context", max_completion_tokens: 10 },
      { id: "unknown-but-fine", context_length: 2_000, max_completion_tokens: 500 },
      { ...LIVE, id: "deepseek-v4.1-flash" },
    ],
    ROUTER_MODELS,
  );
  // A model the router lists is entitled; hiding it because a field is missing
  // would be worse than offering it with a conservative window.
  assert.deepEqual(
    models.map((model) => model.id),
    ["deepseek-v4.1-flash", "no-context", "unknown-but-fine"],
  );
  const unknown = models.find((model) => model.id === "unknown-but-fine");
  assert.deepEqual(unknown?.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  const noContext = models.find((model) => model.id === "no-context");
  assert.equal(noContext?.contextWindow, DEFAULT_CONTEXT_WINDOW);
});

test("pinning resolves from live first, then the fallback catalog", () => {
  const live = mergeCatalog([LIVE]);
  assert.deepEqual(
    selectModels(live, "deepseek-v4.1-flash").map((model) => model.id),
    ["deepseek-v4.1-flash"],
  );
  assert.equal(selectModels(live, undefined).length, live.length);
  assert.throws(() => selectModels(live, "not-a-router-model"), /not a router model/);
});

test("a live catalog refuses a pin the router would reject with a 403", () => {
  const live = mergeCatalog([LIVE]);
  // gpt-6.3-astra is on the marketing pages but not in this key's /v1/models,
  // and the router answers 403 tier_model_not_entitled for it.
  assert.throws(
    () => selectModels(live, "gpt-6.3-astra", { allowUnlisted: false }),
    /not offered to this API key.*tier_model_not_entitled/s,
  );
  // Offline and unauthenticated starts cannot know entitlement, so the pin resolves.
  const pinned = selectModels(live, "gpt-6.3-astra", { allowUnlisted: true });
  assert.equal(pinned[0]?.id, "gpt-6.3-astra");
  assert.equal(pinned[0]?.cost.input, 8);
  // An id the catalog does not know fails either way.
  assert.throws(
    () => selectModels(live, "not-a-router-model", { allowUnlisted: false }),
    /not a router model/,
  );
});

test("catalog snapshots round-trip and reject junk", () => {
  const path = tempCachePath();
  const env = process.env.OPENDESIGN_MODELS_CACHE;
  process.env.OPENDESIGN_MODELS_CACHE = path;
  try {
    assert.equal(catalogCachePath(), path);
  } finally {
    if (env === undefined) delete process.env.OPENDESIGN_MODELS_CACHE;
    else process.env.OPENDESIGN_MODELS_CACHE = env;
  }
  assert.equal(readCachedCatalog(path), undefined);
  writeCachedCatalog([deepseek], path);
  const snapshot = readCachedCatalog(path);
  assert.deepEqual(snapshot?.models.map((model) => model.id), ["deepseek-v4.1-flash"]);
  assert.ok(typeof snapshot?.savedAt === "number", "a snapshot records when it was saved");

  writeFileSync(path, JSON.stringify([{ id: "bad", contextWindow: 0, maxTokens: 0 }, "nope"]));
  assert.equal(readCachedCatalog(path), undefined);
  writeFileSync(path, "{not json");
  assert.equal(readCachedCatalog(path), undefined);
});

test("a router that answers with no usable models never registers nothing", async () => {
  // A 200 with an empty or all-video list is not a network failure, so it would
  // not reach the catch: without this branch being exercised, a router change
  // could register zero models and leave a provider with nothing to select.
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "video-only", architecture: { output_modalities: ["video"] } }] }));
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const path = tempCachePath();
  const previous = process.env.OPENDESIGN_MODELS_CACHE;
  process.env.OPENDESIGN_MODELS_CACHE = path;
  try {
    const withoutSnapshot = await loadCatalog({ apiKey: "sk-empty", baseUrl, timeoutMs: 2_000 });
    assert.equal(withoutSnapshot.source, "fallback");
    assert.match(withoutSnapshot.warning ?? "", /router returned no models/);
    assert.deepEqual(withoutSnapshot.models.map((model) => model.id).sort(), ROUTER_MODELS.map((model) => model.id).sort());

    writeCachedCatalog([deepseek], path, { apiKey: "sk-empty", baseUrl });
    const withSnapshot = await loadCatalog({ apiKey: "sk-empty", baseUrl, timeoutMs: 2_000 });
    assert.equal(withSnapshot.source, "cache");
    assert.deepEqual(withSnapshot.models.map((model) => model.id), ["deepseek-v4.1-flash"]);
    assert.match(withSnapshot.warning ?? "", /router returned no models; snapshot/);
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    if (previous === undefined) delete process.env.OPENDESIGN_MODELS_CACHE;
    else process.env.OPENDESIGN_MODELS_CACHE = previous;
  }
});

test("loadCatalog falls back through cache and catalog", async () => {
  const cache = tempCachePath();
  const env = process.env.OPENDESIGN_MODELS_CACHE;
  process.env.OPENDESIGN_MODELS_CACHE = cache;
  const realFetch = globalThis.fetch;
  try {
    // No key: the generated catalog, no network call.
    globalThis.fetch = (() => {
      throw new Error("fetch must not run without a key");
    }) as typeof fetch;
    const noKey = await loadCatalog({});
    assert.equal(noKey.source, "fallback");
    assert.equal(noKey.models.length, ROUTER_MODELS.length);

    // Live discovery writes a snapshot.
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [LIVE] }), { status: 200 })) as typeof fetch;
    const live = await loadCatalog({ apiKey: "sk-test" });
    assert.equal(live.source, "live");
    assert.deepEqual(live.models.map((model) => model.id), ["deepseek-v4.1-flash"]);
    assert.ok(readCachedCatalog(cache), "a successful discovery should be cached");

    // Network failure reuses the snapshot.
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    const cached = await loadCatalog({ apiKey: "sk-test" });
    assert.equal(cached.source, "cache");
    assert.match(cached.warning ?? "", /offline/);

    // No snapshot and no network: the generated catalog, with the reason.
    rmSync(cache);
    const fallback = await loadCatalog({ apiKey: "sk-test" });
    assert.equal(fallback.source, "fallback");
    assert.equal(fallback.models.length, ROUTER_MODELS.length);
    assert.match(fallback.warning ?? "", /offline/);
  } finally {
    globalThis.fetch = realFetch;
    if (env === undefined) delete process.env.OPENDESIGN_MODELS_CACHE;
    else process.env.OPENDESIGN_MODELS_CACHE = env;
  }
});

test("fetchLiveCatalog reports HTTP failures", async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response("{}", { status: 401 })) as typeof fetch;
    await assert.rejects(() => fetchLiveCatalog({ apiKey: "bad" }), /HTTP 401/);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [LIVE, { nada: true }] }), { status: 200 })) as typeof fetch;
    const models = await fetchLiveCatalog({ apiKey: "ok" });
    assert.deepEqual(models.map((model) => model.id), ["deepseek-v4.1-flash"]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the vision override widens only the ids named, without touching the catalog", () => {
  const ids = parseVisionOverrides(" glm-5.4, deepseek-v4-flash\nminimax-m4 ");
  assert.deepEqual(ids, ["glm-5.4", "deepseek-v4-flash", "minimax-m4"]);

  const widened = applyVisionOverride(ROUTER_MODELS, ["glm-5.4"]);
  assert.deepEqual(widened.find((model) => model.id === "glm-5.4")?.input, ["text", "image"]);
  assert.deepEqual(widened.find((model) => model.id === "deepseek-v4-flash")?.input, ["text"]);
  // The module-level catalog is shared with every caller, so the override must
  // build a new object rather than edit the shipped one.
  assert.deepEqual(ROUTER_MODELS.find((model) => model.id === "glm-5.4")?.input, ["text"]);

  const twice = applyVisionOverride(widened, ["glm-5.4", "deepseek-v4.1-flash"]);
  assert.deepEqual(twice.find((model) => model.id === "glm-5.4")?.input, ["text", "image"]);
  assert.deepEqual(twice.find((model) => model.id === "deepseek-v4.1-flash")?.input, ["text", "image"]);

  assert.equal(applyVisionOverride(ROUTER_MODELS, []).length, ROUTER_MODELS.length);
  assert.deepEqual(parseVisionOverrides(undefined), []);
  assert.deepEqual(parseVisionOverrides("  , "), []);
  assert.deepEqual(parseVisionOverrides("GLM-5.4"), ["GLM-5.4"], "ids are matched case-sensitively");
  assert.deepEqual(unknownVisionIds(ROUTER_MODELS, ["glm-5.4", "not-a-model", "GLM-5.4"]), [
    "not-a-model",
    "GLM-5.4",
  ]);

});

test("the snapshot stores the router's own modalities, never a widened set", async () => {
  // The override is a per-session decision. If it ever moved into loadCatalog,
  // the widened set would be cached and would outlive the environment variable
  // that justified it.
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        data: [{ id: "glm-5.4", context_length: 1_000_000, max_completion_tokens: 32_000, architecture: { input_modalities: ["text"], output_modalities: ["text"] } }],
      }),
    );
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const path = tempCachePath();
  const previous = process.env.OPENDESIGN_MODELS_CACHE;
  process.env.OPENDESIGN_MODELS_CACHE = path;
  try {
    const catalog = await loadCatalog({ apiKey: "sk-modalities", baseUrl, timeoutMs: 2_000 });
    assert.equal(catalog.source, "live");
    assert.deepEqual(catalog.models[0]?.input, ["text"]);
    assert.deepEqual(readCachedCatalog(path)?.models[0]?.input, ["text"]);
    // Widening happens after discovery, in memory only.
    assert.deepEqual(applyVisionOverride(catalog.models, ["glm-5.4"])[0]?.input, ["text", "image"]);
    assert.deepEqual(readCachedCatalog(path)?.models[0]?.input, ["text"]);
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    if (previous === undefined) delete process.env.OPENDESIGN_MODELS_CACHE;
    else process.env.OPENDESIGN_MODELS_CACHE = previous;
  }
});

test("unknown models borrow a price only from an unambiguous sibling", () => {
  assert.equal(familyKey("muse-ember-1.1"), "muse-ember");
  assert.equal(familyKey("deepseek-v4.1-flash-1214"), "deepseek-v4.1-flash");
  assert.equal(familyKey("claude-fable-5"), "claude-fable");
  // One sibling in the family: reuse its price.
  const ember = priceForModel("muse-ember-1.1");
  const known = ROUTER_MODELS.find((model) => model.id === "muse-ember-1.0");
  assert.ok(known, "muse-ember-1.0 missing from the generated catalog");
  assert.deepEqual(ember?.cost, known.cost);
  // Several siblings: a guess would be wrong, so no price.
  assert.equal(priceForModel("claude-fable-5.9"), undefined);
  const borrowed = toModelConfig({ id: "muse-ember-1.1", context_length: 1_000, max_completion_tokens: 100 });
  assert.equal(borrowed.label, undefined, "a family price is a real price, not a guess label");

  const unknown = toModelConfig({ id: "mystery-model-9.9", context_length: 1_000, max_completion_tokens: 100 });
  assert.equal(unknown.label, "price unknown");
  assert.equal(unknown.name, "mystery-model-9.9");
});

test("the discovery timeout is clamped to a sane range", () => {
  const previous = process.env.OPENDESIGN_CATALOG_TIMEOUT_MS;
  try {
    delete process.env.OPENDESIGN_CATALOG_TIMEOUT_MS;
    assert.equal(resolveCatalogTimeoutMs(), 5_000);
    process.env.OPENDESIGN_CATALOG_TIMEOUT_MS = "50";
    assert.equal(resolveCatalogTimeoutMs(), 500);
    process.env.OPENDESIGN_CATALOG_TIMEOUT_MS = "999999";
    assert.equal(resolveCatalogTimeoutMs(), 30_000);
    process.env.OPENDESIGN_CATALOG_TIMEOUT_MS = "nonsense";
    assert.equal(resolveCatalogTimeoutMs(), 5_000);
  } finally {
    if (previous === undefined) delete process.env.OPENDESIGN_CATALOG_TIMEOUT_MS;
    else process.env.OPENDESIGN_CATALOG_TIMEOUT_MS = previous;
  }
});

test("resolveApiKey prefers the stored credential and falls back to the environment", () => {
  const dir = mkdtempSync(join(tmpdir(), "opendesign-auth-"));
  const authFile = join(dir, "auth.json");
  const previous = { dir: process.env.PI_CODING_AGENT_DIR, key: process.env.OPENDESIGN_API_KEY };
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    delete process.env.OPENDESIGN_API_KEY;
    assert.equal(resolveApiKey(), undefined, "no credential anywhere");

    writeFileSync(authFile, JSON.stringify({ opendesign: { type: "api_key", key: " sk-stored " } }));
    assert.equal(resolveApiKey(), "sk-stored");

    // Pi resolves a stored credential before the env var, so discovery does too.
    process.env.OPENDESIGN_API_KEY = "sk-env";
    assert.equal(resolveApiKey(), "sk-stored");

    writeFileSync(
      authFile,
      JSON.stringify({ opendesign: { type: "oauth", access: "sk-oauth", refresh: "r", expires: 1 } }),
    );
    assert.equal(resolveApiKey(), "sk-oauth", "the validating login stores an oauth-shaped credential");

    writeFileSync(authFile, "{not json");
    assert.equal(resolveApiKey(), "sk-env", "a broken auth.json must not break loading");

    writeFileSync(authFile, JSON.stringify({ opendesign: { type: "api_key" } }));
    assert.equal(resolveApiKey(), "sk-env");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (previous.dir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous.dir;
    if (previous.key === undefined) delete process.env.OPENDESIGN_API_KEY;
    else process.env.OPENDESIGN_API_KEY = previous.key;
  }
});

test("a legacy bare-array snapshot is read, with its age reported as unknown", () => {
  const dir = mkdtempSync(join(tmpdir(), "opendesign-cache-legacy-"));
  const path = join(dir, "models.json");
  writeFileSync(path, JSON.stringify([deepseek]));
  const snapshot = readCachedCatalog(path);
  assert.deepEqual(snapshot?.models.map((model) => model.id), ["deepseek-v4.1-flash"]);
  assert.equal(snapshot?.savedAt, undefined);
  assert.equal(describeCacheAge(snapshot?.savedAt), "snapshot age unknown");
  assert.equal(describeCacheAge(Date.now() - 3 * 3_600_000), "snapshot 3h old");
  assert.equal(describeCacheAge(Date.now() - 10 * 86_400_000), "snapshot 10 days old");
});

test("an auth failure during discovery points at the login flow", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(401, { "content-type": "application/json" });
    response.end('{"error":"invalid key"}');
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  try {
    await assert.rejects(
      () => fetchLiveCatalog({ apiKey: "bad", baseUrl }),
      /HTTP 401 \(the key is missing, invalid, or not entitled; run \/login opendesign\)/,
    );
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
});

test("a stale snapshot is still used, and its age reaches the warning", async () => {
  const dir = mkdtempSync(join(tmpdir(), "opendesign-cache-stale-"));
  const path = join(dir, "models.json");
  writeFileSync(path, JSON.stringify({ savedAt: Date.now() - 10 * 86_400_000, models: [deepseek] }));
  const previous = process.env.OPENDESIGN_MODELS_CACHE;
  process.env.OPENDESIGN_MODELS_CACHE = path;
  try {
    // Port 9 refuses instantly, so discovery fails without touching the network.
    const catalog = await loadCatalog({ apiKey: "sk-test", baseUrl: "http://127.0.0.1:9" });
    assert.equal(catalog.source, "cache");
    assert.equal(catalog.models.length, 1);
    assert.match(catalog.warning ?? "", /snapshot 10 days old/);
  } finally {
    if (previous === undefined) delete process.env.OPENDESIGN_MODELS_CACHE;
    else process.env.OPENDESIGN_MODELS_CACHE = previous;
  }
});

test("a hanging router is bounded by the discovery timeout", async () => {
  const server = createServer(() => {
    // Accept the request and never answer.
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const dir = mkdtempSync(join(tmpdir(), "opendesign-timeout-"));
  const previous = process.env.OPENDESIGN_MODELS_CACHE;
  process.env.OPENDESIGN_MODELS_CACHE = join(dir, "models.json");
  try {
    const startedAt = Date.now();
    await assert.rejects(() => fetchLiveCatalog({ apiKey: "sk", baseUrl, timeoutMs: 300 }));
    assert.ok(Date.now() - startedAt < 2_000, "discovery should stop near the timeout");

    const startedCatalog = Date.now();
    const catalog = await loadCatalog({ apiKey: "sk", baseUrl, timeoutMs: 300 });
    assert.ok(Date.now() - startedCatalog < 2_000, "startup should not wait on a hanging router");
    assert.equal(catalog.source, "fallback");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    if (previous === undefined) delete process.env.OPENDESIGN_MODELS_CACHE;
    else process.env.OPENDESIGN_MODELS_CACHE = previous;
  }
});

test("a snapshot is written atomically and leaves no debris behind", () => {
  const dir = mkdtempSync(join(tmpdir(), "opendesign-cache-atomic-"));
  const path = join(dir, "models.json");
  writeCachedCatalog([deepseek], path);
  // No temporary sibling survives a successful write.
  const leftovers = readdirSync(dir).filter((entry) => entry !== "models.json");
  assert.deepEqual(leftovers, [], `unexpected files: ${leftovers.join(", ")}`);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).models.length, 1);

  // A write into a missing directory warns instead of throwing, and the old
  // snapshot stays readable.
  const before = readFileSync(path, "utf8");
  writeCachedCatalog([deepseek], join(dir, "missing", "models.json"));
  assert.equal(readFileSync(path, "utf8"), before);
  assert.ok(readCachedCatalog(path), "the previous snapshot must survive a failed write");

  // A half-written file is rejected rather than parsed as a short catalog.
  const truncated = join(dir, "truncated.json");
  writeFileSync(truncated, '{"savedAt": 1, "models": [{"id": "x"');
  assert.equal(readCachedCatalog(truncated), undefined);
});

test("a live entry without a completion cap gets a conservative one, not the marketing figure", () => {
  // The pages advertise 393K for deepseek; the API enforces 128K. Borrowing the
  // catalog number here would put the overstatement back into the live path.
  const model = toModelConfig({ id: "deepseek-v4.1-flash", context_length: 1_048_000 });
  assert.equal(model.contextWindow, 1_048_000);
  assert.equal(model.maxTokens, DEFAULT_MAX_TOKENS);

  // A model the catalog has never seen stays callable instead of disappearing.
  const merged = mergeCatalog([{ id: "brand-new-model", context_length: 200_000 }]);
  assert.deepEqual(merged.map((entry) => entry.id), ["brand-new-model"]);
  assert.equal(merged[0]?.maxTokens, DEFAULT_MAX_TOKENS);

  // Zero is treated as unstated, not as a limit worth zero tokens.
  const zeroed = mergeCatalog([{ id: "deepseek-v4.1-flash", context_length: 0, max_completion_tokens: 0 }]);
  assert.equal(zeroed.length, 1);
  assert.equal(zeroed[0]?.maxTokens, DEFAULT_MAX_TOKENS);
  assert.equal(zeroed[0]?.contextWindow, deepseek?.contextWindow);
});

test("non-chat and disabled entries are dropped during the merge", () => {
  const merged = mergeCatalog([
    { id: "video-model", context_length: 8_000, architecture: { input_modalities: ["text"], output_modalities: ["video"] } },
    { id: "disabled-model", context_length: 8_000, enabled: false },
    { id: "chat-model", context_length: 8_000, architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
  ]);
  assert.deepEqual(merged.map((entry) => entry.id), ["chat-model"]);
});

test("discovery sends the bearer token to /models, tolerating a trailing slash", async () => {
  const seen: Array<{ url?: string; authorization?: string }> = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url, authorization: request.headers.authorization });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "m", context_length: 1_000, max_completion_tokens: 100 }] }));
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  try {
    await fetchLiveCatalog({ apiKey: "sk-bearer", baseUrl: `${baseUrl}/` });
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
  assert.equal(seen[0]?.url, "/models");
  assert.equal(seen[0]?.authorization, "Bearer sk-bearer");
});

test("a snapshot written with a trailing slash matches the plain spelling", () => {
  const path = tempCachePath();
  writeCachedCatalog([deepseek], path, { baseUrl: "https://router.example/v1///" });
  const snapshot = readCachedCatalog(path);
  assert.equal(snapshot?.baseUrl, "https://router.example/v1");
  assert.equal(snapshotMatches(snapshot!, { baseUrl: "https://router.example/v1/" }), true);
  assert.equal(snapshotMatches(snapshot!, { baseUrl: "https://elsewhere/v1" }), false);
});

test("a snapshot is bound to its base URL and key, and serves an unauthenticated start", async () => {
  const path = tempCachePath();
  const previous = process.env.OPENDESIGN_MODELS_CACHE;
  const realFetch = globalThis.fetch;
  // Discovery must not reach the network from a unit test: any attempt fails.
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as typeof fetch;
  process.env.OPENDESIGN_MODELS_CACHE = path;
  const one = { apiKey: "sk-one", baseUrl: "https://router.example/v1" };
  try {
    writeCachedCatalog([deepseek], path, one);
    const snapshot = readCachedCatalog(path);
    assert.equal(snapshot?.baseUrl, one.baseUrl);
    assert.equal(snapshot?.keyFingerprint, fingerprint(one.apiKey));
    assert.ok(!JSON.stringify(snapshot).includes(one.apiKey), "the key itself must never be stored");

    assert.equal(snapshotMatches(snapshot, one), true);
    assert.equal(snapshotMatches(snapshot, { ...one, apiKey: "sk-two" }), false);
    assert.equal(snapshotMatches(snapshot, { ...one, baseUrl: "https://other/v1" }), false);
    // No credential to compare yet: the list is still better than marketing numbers.
    assert.equal(snapshotMatches(snapshot, { baseUrl: one.baseUrl }), true);

    const unauthenticated = await loadCatalog({ baseUrl: one.baseUrl });
    assert.equal(unauthenticated.source, "cache");
    assert.equal(unauthenticated.models.length, 1);
    assert.match(unauthenticated.warning ?? "", /no API key/);

    // Another key must not inherit this account's entitled set, and the failure
    // must not be mistaken for a network error.
    const otherKey = await loadCatalog({ apiKey: "sk-two", baseUrl: one.baseUrl, timeoutMs: 300 });
    assert.equal(otherKey.source, "fallback");

    // The same endpoint spelled with a trailing slash is the same endpoint. The
    // request path strips it, so the binding must strip it too.
    assert.equal(snapshotMatches(snapshot, { ...one, baseUrl: `${one.baseUrl}/` }), true);
    const slashed = await loadCatalog({ apiKey: one.apiKey, baseUrl: `${one.baseUrl}/` });
    assert.equal(slashed.source, "cache");
    assert.equal(slashed.models.length, 1);
  } finally {
    globalThis.fetch = realFetch;
    if (previous === undefined) delete process.env.OPENDESIGN_MODELS_CACHE;
    else process.env.OPENDESIGN_MODELS_CACHE = previous;
  }
});
