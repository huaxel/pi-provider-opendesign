#!/usr/bin/env node
/**
 * End-to-end smoke test: load the extension through the real Pi CLI and check
 * what it registers.
 *
 * Everything is local. A fake router on 127.0.0.1 serves GET /v1/models, so the
 * live-discovery path runs without reaching OpenDesign or needing a real key;
 * closing it then exercises the cached snapshot and the generated fallback with
 * a closed port. `--list-models` only shows providers that have a credential,
 * which the dummy key supplies.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const piBin = join(root, "node_modules", ".bin", process.platform === "win32" ? "pi.cmd" : "pi");
const DEAD_URL = "http://127.0.0.1:9";

if (!existsSync(piBin)) {
  console.error(`smoke: no Pi CLI at ${piBin}; run npm install first`);
  process.exit(2);
}

const catalogIds = [...readFileSync(join(root, "models.ts"), "utf8").matchAll(/^    id: "([^"]+)",$/gm)].map(
  (match) => match[1],
);
if (catalogIds.length === 0) {
  console.error("smoke: could not read the generated catalog");
  process.exit(2);
}

/** What the live path should see: known, family-priced, unknown, and a video model. */
const LIVE_PAYLOAD = {
  data: [
    {
      id: "deepseek-v4.1-flash",
      context_length: 1_048_000,
      max_completion_tokens: 128_000,
      supports_reasoning: true,
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    },
    {
      id: "muse-ember-1.1",
      context_length: 1_048_000,
      max_completion_tokens: 128_000,
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    },
    {
      id: "mystery-model",
      context_length: 32_768,
      max_completion_tokens: 4_096,
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    },
    {
      id: "magi-2",
      architecture: { input_modalities: ["text", "image"], output_modalities: ["video"] },
    },
  ],
};
const LIVE_IDS = ["deepseek-v4.1-flash", "muse-ember-1.1", "mystery-model"];

async function startFakeRouter() {
  const server = createServer((request, response) => {
    if (request.url?.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(LIVE_PAYLOAD));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolveReady) => server.listen(0, "127.0.0.1", resolveReady));
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  return { server, url, close: () => new Promise((done) => server.close(done)) };
}

const agentDir = mkdtempSync(join(tmpdir(), "opendesign-smoke-"));
const cachePath = join(agentDir, "models.json");
writeFileSync(
  join(agentDir, "settings.json"),
  `${JSON.stringify({ extensions: [join(root, "index.ts")] }, null, 2)}\n`,
);

/** Spawn (not spawnSync) so the fake router in this process can answer. */
function run(extraEnv = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(piBin, ["--agent-dir", agentDir, "--no-session", "--list-models"], {
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        OPENDESIGN_API_KEY: "sk-smoke",
        OPENDESIGN_BASE_URL: DEAD_URL,
        OPENDESIGN_MODELS_CACHE: cachePath,
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (status) => {
      clearTimeout(timer);
      const models = output
        .split("\n")
        .filter((line) => line.startsWith("opendesign "))
        .map((line) => line.trim().split(/\s+/)[1]);
      resolveRun({ status, output, models });
    });
  });
}

function fail(message, result) {
  console.error(`smoke: ${message}`);
  if (result) console.error(result.output.slice(-4000));
  process.exitCode = 1;
  throw new Error(message);
}

function expectIds(result, expected, label) {
  const missing = expected.filter((id) => !result.models.includes(id));
  if (missing.length > 0) fail(`${label}: not registered: ${missing.join(", ")}`, result);
  if (result.models.length !== expected.length) {
    fail(`${label}: registered ${result.models.length} models, expected ${expected.length}`, result);
  }
}

async function main() {
  const router = await startFakeRouter();
  const liveUrl = router.url;
  try {
    const live = await run({ OPENDESIGN_BASE_URL: router.url });
    if (live.status !== 0) fail(`live CLI exited ${live.status}`, live);
    if (!/loaded 3 models from the router/.test(live.output)) {
      fail("expected the live catalog to report 3 chat models", live);
    }
    expectIds(live, LIVE_IDS, "live catalog");
    if (!existsSync(cachePath)) fail("a successful discovery should write the snapshot", live);
  } finally {
    await router.close();
  }

  // Router gone, snapshot present: the same base URL and key must load the
  // snapshot without a request. A different base URL is a different catalog, so
  // the port stays the one the snapshot was discovered from.
  const cached = await run({ OPENDESIGN_BASE_URL: liveUrl });
  if (cached.status !== 0) fail(`cached CLI exited ${cached.status}`, cached);
  if (!/cache catalog/.test(cached.output)) fail("expected the cached catalog to be used", cached);
  expectIds(cached, LIVE_IDS, "cached catalog");

  // No router and no snapshot: the generated catalog is the floor.
  rmSync(cachePath, { force: true });
  const fallback = await run();
  if (fallback.status !== 0) fail(`fallback CLI exited ${fallback.status}`, fallback);
  if (!/fallback catalog/.test(fallback.output)) fail("expected the fallback catalog", fallback);
  expectIds(fallback, catalogIds, "fallback catalog");

  const pinned = await run({ OPENDESIGN_MODEL: "deepseek-v4.1-flash" });
  if (pinned.status !== 0) fail(`pinned CLI exited ${pinned.status}`, pinned);
  if (pinned.models.length !== 1 || pinned.models[0] !== "deepseek-v4.1-flash") {
    fail(`OPENDESIGN_MODEL should pin one model, listed ${pinned.models.join(", ") || "none"}`, pinned);
  }

  // A pin the live router does not offer is refused instead of failing at request time.
  const entitlementRouter = await startFakeRouter();
  try {
    const unlisted = await run({
      OPENDESIGN_BASE_URL: entitlementRouter.url,
      OPENDESIGN_MODEL: "gpt-6.3-astra",
    });
    // Pi reports a throwing extension and keeps starting, so the assertion is
    // the message and the absence of models, not the exit code.
    if (!/not offered to this API key/.test(unlisted.output)) {
      fail("expected the entitlement message for an unlisted pin", unlisted);
    }
    if (unlisted.models.length !== 0) {
      fail(`an unlisted pin should register nothing, listed ${unlisted.models.length}`, unlisted);
    }
  } finally {
    await entitlementRouter.close();
  }

  const disabled = await run({ OPENDESIGN_DISABLE: "1" });
  if (disabled.status !== 0) fail(`disabled CLI exited ${disabled.status}`, disabled);
  if (disabled.models.length !== 0) {
    fail(`OPENDESIGN_DISABLE=1 should register nothing, listed ${disabled.models.length}`, disabled);
  }

  console.log(
    `smoke: ok (live ${LIVE_IDS.length} models, cache reuse, fallback ${catalogIds.length}, pinning, ` +
      "entitlement refusal, disable)",
  );
}

try {
  await main();
} catch {
  // fail() already printed the diagnosis and set the exit code.
} finally {
  rmSync(agentDir, { recursive: true, force: true });
}
