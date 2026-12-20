#!/usr/bin/env node
/**
 * End-to-end smoke test: load the extension through the real Pi CLI in a
 * throwaway agent dir and list models.
 *
 * No network and no credential are needed. `OPENDESIGN_BASE_URL` points at a
 * closed local port, so discovery fails fast and the provider must fall back to
 * the generated catalog; `--list-models` only shows providers that have a
 * credential, which the dummy key supplies.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const piBin = join(root, "node_modules", ".bin", process.platform === "win32" ? "pi.cmd" : "pi");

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

const agentDir = mkdtempSync(join(tmpdir(), "opendesign-smoke-"));
writeFileSync(
  join(agentDir, "settings.json"),
  `${JSON.stringify({ extensions: [join(root, "index.ts")] }, null, 2)}\n`,
);

function run(extraEnv = {}) {
  const result = spawnSync(piBin, ["--agent-dir", agentDir, "--no-session", "--list-models"], {
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      OPENDESIGN_API_KEY: "sk-smoke",
      // Closed port: connection refused immediately, no dependency on a network.
      OPENDESIGN_BASE_URL: "http://127.0.0.1:9",
      OPENDESIGN_MODELS_CACHE: join(agentDir, "models.json"),
      ...extraEnv,
    },
    encoding: "utf8",
    timeout: 120_000,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const models = output
    .split("\n")
    .filter((line) => line.startsWith("opendesign "))
    .map((line) => line.trim().split(/\s+/)[1]);
  return { status: result.status, output, models };
}

function fail(message, result) {
  console.error(`smoke: ${message}`);
  if (result) console.error(result.output.slice(-4000));
  process.exit(1);
}

try {
  const fallback = run();
  if (fallback.status !== 0) fail(`CLI exited ${fallback.status}`, fallback);
  if (!/fallback catalog/.test(fallback.output)) {
    fail("expected the provider to report a fallback catalog", fallback);
  }
  if (fallback.models.length !== catalogIds.length) {
    fail(
      `registered ${fallback.models.length} models, generated catalog has ${catalogIds.length}`,
      fallback,
    );
  }
  const missing = catalogIds.filter((id) => !fallback.models.includes(id));
  if (missing.length > 0) fail(`not registered: ${missing.join(", ")}`, fallback);

  const pinned = run({ OPENDESIGN_MODEL: "deepseek-v4.1-flash" });
  if (pinned.status !== 0) fail(`pinned CLI exited ${pinned.status}`, pinned);
  if (pinned.models.length !== 1 || pinned.models[0] !== "deepseek-v4.1-flash") {
    fail(`OPENDESIGN_MODEL should pin one model, listed ${pinned.models.join(", ") || "none"}`, pinned);
  }

  const disabled = run({ OPENDESIGN_DISABLE: "1" });
  if (disabled.status !== 0) fail(`disabled CLI exited ${disabled.status}`, disabled);
  if (disabled.models.length !== 0) {
    fail(`OPENDESIGN_DISABLE=1 should register nothing, listed ${disabled.models.length}`, disabled);
  }

  console.log(
    `smoke: ok (fallback listed ${fallback.models.length} models, pinning and disable honoured)`,
  );
} finally {
  rmSync(agentDir, { recursive: true, force: true });
}
