import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { writeCachedCatalog } from "../catalog.ts";
import opendesign from "../index.ts";
import { OPENDESIGN_API_KEY_ENV, OPENDESIGN_BASE_URL, OPENDESIGN_PROVIDER, ROUTER_MODELS } from "../models.ts";

type CommandHandler = (args: string, ctx: unknown) => Promise<void>;

function fakePi() {
  const providers: Array<{ name: string; config: Record<string, unknown> }> = [];
  const commands: string[] = [];
  const handlers = new Map<string, CommandHandler>();
  return {
    providers,
    commands,
    handlers,
    pi: {
      registerProvider(name: string, config: Record<string, unknown>) {
        providers.push({ name, config });
      },
      registerCommand(name: string, options: { handler: CommandHandler }) {
        commands.push(name);
        handlers.set(name, options.handler);
      },
    },
  };
}

/** Run a slash command the way Pi does, capturing the notifications it emits. */
async function runCommand(handlers: Map<string, CommandHandler>, name: string) {
  const handler = handlers.get(name);
  assert.ok(handler, `${name} was not registered`);
  const notifications: Array<{ message: string; level?: string }> = [];
  let idleWaited = false;
  await handler("", {
    waitForIdle: async () => {
      idleWaited = true;
    },
    ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) },
  });
  return { notifications, idleWaited };
}

test("registers the provider and a catalog refresh command without a key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "opendesign-index-"));
  const env = {
    key: process.env.OPENDESIGN_API_KEY,
    model: process.env.OPENDESIGN_MODEL,
    cache: process.env.OPENDESIGN_MODELS_CACHE,
  };
  delete process.env.OPENDESIGN_API_KEY;
  delete process.env.OPENDESIGN_MODEL;
  process.env.OPENDESIGN_MODELS_CACHE = join(dir, "models.json");
  // Discovery must not reach the network from a unit test, even when this
  // machine holds a stored credential.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as typeof fetch;
  try {
    const { pi, providers, commands } = fakePi();
    await opendesign(pi as never);

    assert.equal(providers.length, 1);
    const [provider] = providers;
    assert.equal(provider?.name, OPENDESIGN_PROVIDER);
    assert.equal(provider?.config.name, "OpenDesign");
    assert.equal(provider?.config.baseUrl, OPENDESIGN_BASE_URL);
    assert.equal(provider?.config.api, "openai-completions");
    assert.equal(provider?.config.apiKey, `$${OPENDESIGN_API_KEY_ENV}`);
    assert.equal((provider?.config.models as unknown[]).length, ROUTER_MODELS.length);
    assert.deepEqual(commands, ["opendesign-refresh"]);

    // Both auth surfaces: the env var keeps CI working, the oauth block gives
    // /login a flow that validates the pasted key.
    const oauth = provider?.config.oauth as {
      name: string;
      login: unknown;
      refreshToken: (c: unknown) => Promise<unknown>;
      getApiKey: (c: unknown) => string;
    };
    assert.equal(oauth.name, "OpenDesign (API key)");
    assert.equal(typeof oauth.login, "function");
    const credential = { access: "sk-stored", refresh: "sk-stored", expires: 1 };
    assert.deepEqual(await oauth.refreshToken(credential), credential);
    assert.equal(oauth.getApiKey(credential), "sk-stored");
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
    if (env.key !== undefined) process.env.OPENDESIGN_API_KEY = env.key;
    if (env.model !== undefined) process.env.OPENDESIGN_MODEL = env.model;
    if (env.cache === undefined) delete process.env.OPENDESIGN_MODELS_CACHE;
    else process.env.OPENDESIGN_MODELS_CACHE = env.cache;
  }
});

test("OPENDESIGN_MODEL pins a single model and rejects an unknown id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "opendesign-pin-"));
  const previous = {
    model: process.env.OPENDESIGN_MODEL,
    key: process.env.OPENDESIGN_API_KEY,
    cache: process.env.OPENDESIGN_MODELS_CACHE,
    base: process.env.OPENDESIGN_BASE_URL,
  };
  delete process.env.OPENDESIGN_API_KEY;
  process.env.OPENDESIGN_MODELS_CACHE = join(dir, "models.json");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as typeof fetch;
  try {
    process.env.OPENDESIGN_MODEL = " deepseek-v4.1-flash ";
    const { pi, providers } = fakePi();
    await opendesign(pi as never);
    const models = providers[0]?.config.models as Array<{ id: string }>;
    assert.deepEqual(models.map((model) => model.id), ["deepseek-v4.1-flash"]);

    process.env.OPENDESIGN_MODEL = "not-a-router-model";
    await assert.rejects(() => opendesign(fakePi().pi as never), /not a router model/);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
    for (const [name, value] of [
      ["OPENDESIGN_MODEL", previous.model],
      ["OPENDESIGN_API_KEY", previous.key],
      ["OPENDESIGN_MODELS_CACHE", previous.cache],
      ["OPENDESIGN_BASE_URL", previous.base],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("/opendesign-refresh re-registers the provider with the fresh catalog", async () => {
  const dir = mkdtempSync(join(tmpdir(), "opendesign-refresh-"));
  const previous = {
    key: process.env.OPENDESIGN_API_KEY,
    model: process.env.OPENDESIGN_MODEL,
    cache: process.env.OPENDESIGN_MODELS_CACHE,
    base: process.env.OPENDESIGN_BASE_URL,
  };
  process.env.OPENDESIGN_API_KEY = "sk-refresh";
  delete process.env.OPENDESIGN_MODEL;
  process.env.OPENDESIGN_MODELS_CACHE = join(dir, "models.json");
  const realFetch = globalThis.fetch;
  const live = {
    data: [
      {
        id: "deepseek-v4.1-flash",
        context_length: 1_048_000,
        max_completion_tokens: 128_000,
        supports_reasoning: true,
        architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      },
      {
        id: "refresh-only-model",
        context_length: 200_000,
        max_completion_tokens: 8_000,
        architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      },
    ],
  };
  let response: () => Promise<unknown> = async () => ({
    ok: true,
    status: 200,
    json: async () => live,
  });
  globalThis.fetch = (async () => response()) as unknown as typeof fetch;
  try {
    const { pi, providers, handlers } = fakePi();
    await opendesign(pi as never);
    assert.equal(providers.length, 1);

    // A live refresh replaces the registered list with what the router reports.
    const first = await runCommand(handlers, "opendesign-refresh");
    assert.equal(providers.length, 2, "the handler must register the fresh catalog");
    assert.equal(providers[1]?.name, OPENDESIGN_PROVIDER, "re-registration keeps the provider id");
    const refreshed = (providers[1]?.config.models as Array<{ id: string }>).map((model) => model.id);
    assert.deepEqual(refreshed, ["deepseek-v4.1-flash", "refresh-only-model"]);
    assert.equal(first.idleWaited, true, "a refresh during a turn must wait for idle");
    assert.match(first.notifications[0]?.message ?? "", /refreshed: 2 models \(live\)/);

    // A failed refresh still re-registers, from the snapshot the live pass wrote.
    response = async () => {
      throw new Error("offline");
    };
    const second = await runCommand(handlers, "opendesign-refresh");
    assert.equal(providers.length, 3);
    assert.equal((providers[2]?.config.models as unknown[]).length, 2);
    assert.match(second.notifications[0]?.message ?? "", /refreshed: 2 models \(cache\)/);

    // With no snapshot either, the shipped catalog is the floor.
    rmSync(join(dir, "models.json"), { force: true });
    const third = await runCommand(handlers, "opendesign-refresh");
    assert.equal(providers.length, 4);
    assert.equal((providers[3]?.config.models as unknown[]).length, ROUTER_MODELS.length);
    assert.match(third.notifications[0]?.message ?? "", /refreshed: \d+ models \(fallback\)/);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
    for (const [name, value] of [
      ["OPENDESIGN_API_KEY", previous.key],
      ["OPENDESIGN_MODEL", previous.model],
      ["OPENDESIGN_MODELS_CACHE", previous.cache],
      ["OPENDESIGN_BASE_URL", previous.base],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("a cached catalog refuses a pin the router does not offer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "opendesign-cache-pin-"));
  const previous = {
    key: process.env.OPENDESIGN_API_KEY,
    model: process.env.OPENDESIGN_MODEL,
    cache: process.env.OPENDESIGN_MODELS_CACHE,
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as typeof fetch;
  process.env.OPENDESIGN_API_KEY = "sk-cached";
  process.env.OPENDESIGN_MODEL = "gpt-6.3-astra";
  const cache = join(dir, "models.json");
  process.env.OPENDESIGN_MODELS_CACHE = cache;
  // An isolated agent dir, so a real stored /login credential on this machine
  // cannot outrank the environment key and change which snapshot matches.
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    writeCachedCatalog([ROUTER_MODELS[0]!], cache, { apiKey: "sk-cached" });
    // The snapshot comes from this key, so it counts as a discovered catalog:
    // an unlisted pin must be refused rather than registered into a 403.
    await assert.rejects(() => opendesign(fakePi().pi as never), /not offered to this API key/);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    for (const [name, value] of [
      ["OPENDESIGN_API_KEY", previous.key],
      ["OPENDESIGN_MODEL", previous.model],
      ["OPENDESIGN_MODELS_CACHE", previous.cache],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("a refresh that cannot register reports the failure and keeps the working catalog", async () => {
  const dir = mkdtempSync(join(tmpdir(), "opendesign-refresh-fail-"));
  const previous = {
    key: process.env.OPENDESIGN_API_KEY,
    model: process.env.OPENDESIGN_MODEL,
    cache: process.env.OPENDESIGN_MODELS_CACHE,
  };
  process.env.OPENDESIGN_API_KEY = "sk-refresh-fail";
  // Pinned to a model the live router will not list: allowed from the fallback
  // at startup, refused once discovery succeeds.
  process.env.OPENDESIGN_MODEL = "gpt-6.3-astra";
  process.env.OPENDESIGN_MODELS_CACHE = join(dir, "models.json");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as typeof fetch;
  try {
    const { pi, providers, handlers } = fakePi();
    await opendesign(pi as never);
    assert.equal(providers.length, 1);

    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          {
            id: "deepseek-v4.1-flash",
            context_length: 1_048_000,
            max_completion_tokens: 128_000,
            architecture: { input_modalities: ["text"], output_modalities: ["text"] },
          },
        ],
      }),
    })) as unknown as typeof fetch;

    const { notifications } = await runCommand(handlers, "opendesign-refresh");
    assert.equal(providers.length, 1, "a failed refresh must not replace the registration");
    assert.match(notifications[0]?.message ?? "", /refresh failed: .*not offered to this API key/);
    assert.equal(notifications[0]?.level, "error");

    // The snapshot records what the router answered, whether or not the pinned
    // model could be registered from it; the next start then warns about the pin
    // rather than about the network.
    const recached = JSON.parse(readFileSync(process.env.OPENDESIGN_MODELS_CACHE as string, "utf8"));
    assert.deepEqual(recached.models.map((model: { id: string }) => model.id), ["deepseek-v4.1-flash"]);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
    for (const [name, value] of [
      ["OPENDESIGN_API_KEY", previous.key],
      ["OPENDESIGN_MODEL", previous.model],
      ["OPENDESIGN_MODELS_CACHE", previous.cache],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("a keyless start with an old snapshot still honours a pin the snapshot lacks", async () => {
  // Regression: consulting the snapshot without a key made the cache
  // authoritative, so a pin it did not contain threw before registerProvider and
  // the extension failed to load -- with no /opendesign-refresh to recover.
  const dir = mkdtempSync(join(tmpdir(), "opendesign-keyless-pin-"));
  const previous = {
    key: process.env.OPENDESIGN_API_KEY,
    model: process.env.OPENDESIGN_MODEL,
    cache: process.env.OPENDESIGN_MODELS_CACHE,
    agent: process.env.PI_CODING_AGENT_DIR,
  };
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.OPENDESIGN_API_KEY;
  process.env.OPENDESIGN_MODEL = "gpt-6.3-astra";
  const cache = join(dir, "models.json");
  process.env.OPENDESIGN_MODELS_CACHE = cache;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as typeof fetch;
  try {
    // A week-old snapshot from an earlier login, missing the pinned id.
    writeCachedCatalog([ROUTER_MODELS[0]!], cache, { apiKey: "sk-older" });
    const { pi, providers, commands } = fakePi();
    await opendesign(pi as never);

    assert.equal(providers.length, 1, "a keyless start must still register");
    const models = providers[0]?.config.models as Array<{ id: string }>;
    assert.deepEqual(models.map((model) => model.id), ["gpt-6.3-astra"]);
    assert.deepEqual(commands, ["opendesign-refresh"]);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
    for (const [name, value] of [
      ["OPENDESIGN_API_KEY", previous.key],
      ["OPENDESIGN_MODEL", previous.model],
      ["OPENDESIGN_MODELS_CACHE", previous.cache],
      ["PI_CODING_AGENT_DIR", previous.agent],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("OPENDESIGN_DISABLE=1 registers nothing at all", async () => {
  const previous = process.env.OPENDESIGN_DISABLE;
  process.env.OPENDESIGN_DISABLE = "1";
  try {
    const { pi, providers, commands } = fakePi();
    await opendesign(pi as never);
    assert.deepEqual(providers, []);
    assert.deepEqual(commands, []);
  } finally {
    if (previous === undefined) delete process.env.OPENDESIGN_DISABLE;
    else process.env.OPENDESIGN_DISABLE = previous;
  }
});

test("OPENDESIGN_VISION_MODELS widens the registered modalities, and warns on a typo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "opendesign-vision-"));
  const previous = {
    model: process.env.OPENDESIGN_MODEL,
    cache: process.env.OPENDESIGN_MODELS_CACHE,
    vision: process.env.OPENDESIGN_VISION_MODELS,
    key: process.env.OPENDESIGN_API_KEY,
    agent: process.env.PI_CODING_AGENT_DIR,
  };
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.OPENDESIGN_MODEL;
  process.env.OPENDESIGN_MODELS_CACHE = join(dir, "models.json");
  process.env.OPENDESIGN_VISION_MODELS = "glm-5.4,not-a-model";
  delete process.env.OPENDESIGN_API_KEY;
  const realFetch = globalThis.fetch;
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (message: string) => warnings.push(String(message));
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as typeof fetch;
  try {
    const { pi, providers } = fakePi();
    await opendesign(pi as never);
    const models = providers[0]?.config.models as Array<{ id: string; input: string[] }>;
    assert.deepEqual(models.find((model) => model.id === "glm-5.4")?.input, ["text", "image"]);
    assert.deepEqual(models.find((model) => model.id === "deepseek-v4-flash")?.input, ["text"]);
    assert.match(warnings.join("\n"), /names ids this catalog does not register: not-a-model/);
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
    rmSync(dir, { recursive: true, force: true });
    for (const [name, value] of [
      ["OPENDESIGN_MODEL", previous.model],
      ["OPENDESIGN_MODELS_CACHE", previous.cache],
      ["OPENDESIGN_VISION_MODELS", previous.vision],
      ["OPENDESIGN_API_KEY", previous.key],
      ["PI_CODING_AGENT_DIR", previous.agent],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("a pinned model resolved from the generated catalog still gets the override", async () => {
  // A keyless start honours a pin from `models.ts` when the snapshot lacks it.
  // The pin arrives as an object from ROUTER_MODELS, so widening only the
  // discovered list would silently drop the capability for that one model.
  const dir = mkdtempSync(join(tmpdir(), "opendesign-pin-vision-"));
  const previous = {
    key: process.env.OPENDESIGN_API_KEY,
    model: process.env.OPENDESIGN_MODEL,
    cache: process.env.OPENDESIGN_MODELS_CACHE,
    vision: process.env.OPENDESIGN_VISION_MODELS,
    agent: process.env.PI_CODING_AGENT_DIR,
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as typeof fetch;
  const cache = join(dir, "models.json");
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.OPENDESIGN_API_KEY;
  process.env.OPENDESIGN_MODEL = "glm-5.4";
  process.env.OPENDESIGN_MODELS_CACHE = cache;
  process.env.OPENDESIGN_VISION_MODELS = "glm-5.4";
  try {
    writeCachedCatalog([ROUTER_MODELS.find((model) => model.id === "deepseek-v4.1-flash")!], cache);
    const { pi, providers } = fakePi();
    await opendesign(pi as never);
    const models = providers[0]?.config.models as Array<{ id: string; input: string[] }>;
    assert.deepEqual(models.map((model) => model.id), ["glm-5.4"]);
    assert.deepEqual(models[0]?.input, ["text", "image"]);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
    for (const [name, value] of [
      ["OPENDESIGN_API_KEY", previous.key],
      ["OPENDESIGN_MODEL", previous.model],
      ["OPENDESIGN_MODELS_CACHE", previous.cache],
      ["OPENDESIGN_VISION_MODELS", previous.vision],
      ["PI_CODING_AGENT_DIR", previous.agent],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("a refresh keeps the override and reports an id the fresh catalog dropped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "opendesign-refresh-vision-"));
  const previous = {
    key: process.env.OPENDESIGN_API_KEY,
    model: process.env.OPENDESIGN_MODEL,
    cache: process.env.OPENDESIGN_MODELS_CACHE,
    vision: process.env.OPENDESIGN_VISION_MODELS,
    agent: process.env.PI_CODING_AGENT_DIR,
  };
  const realFetch = globalThis.fetch;
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (message: string) => warnings.push(String(message));
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as typeof fetch;
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.OPENDESIGN_MODEL;
  // A key is required for the refresh to attempt discovery at all; without one
  // it would fall back to the generated catalog and never exercise the path.
  process.env.OPENDESIGN_API_KEY = "sk-refresh-vision";
  process.env.OPENDESIGN_MODELS_CACHE = join(dir, "models.json");
  process.env.OPENDESIGN_VISION_MODELS = "glm-5.4";
  try {
    const { pi, providers, handlers } = fakePi();
    await opendesign(pi as never);
    const before = providers[0]?.config.models as Array<{ id: string; input: string[] }>;
    assert.deepEqual(before.find((model) => model.id === "glm-5.4")?.input, ["text", "image"]);

    // The router now offers only deepseek: the named id is gone, so the widening
    // is a no-op and the refresh must say so instead of failing silently.
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          {
            id: "deepseek-v4.1-flash",
            context_length: 1_048_000,
            max_completion_tokens: 128_000,
            architecture: { input_modalities: ["text"], output_modalities: ["text"] },
          },
        ],
      }),
    })) as unknown as typeof fetch;

    await runCommand(handlers, "opendesign-refresh");
    const after = providers[1]?.config.models as Array<{ id: string; input: string[] }>;
    assert.deepEqual(after.map((model) => model.id), ["deepseek-v4.1-flash"]);
    assert.match(warnings.join("\n"), /does not register: glm-5.4/);
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
    rmSync(dir, { recursive: true, force: true });
    for (const [name, value] of [
      ["OPENDESIGN_API_KEY", previous.key],
      ["OPENDESIGN_MODEL", previous.model],
      ["OPENDESIGN_MODELS_CACHE", previous.cache],
      ["OPENDESIGN_VISION_MODELS", previous.vision],
      ["PI_CODING_AGENT_DIR", previous.agent],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
