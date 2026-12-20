import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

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
