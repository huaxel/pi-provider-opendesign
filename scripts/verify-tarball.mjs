#!/usr/bin/env node
/**
 * Prove the packed tarball loads, not just the checkout.
 *
 * `files` decides what ships, so a missing entry is invisible until someone
 * installs the package. This packs the artifact, extracts it into a scratch
 * directory, and loads that copy through the real Pi CLI: the same registration
 * path the smoke test uses, but with no checkout in reach.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "opendesign-tarball-"));
/** A stalled child must fail the gate, not occupy a runner until the job limit. */
const CHILD_TIMEOUT_MS = 180_000;
const fail = (message) => {
  console.error(`FAIL: ${message}`);
  rmSync(scratch, { recursive: true, force: true });
  process.exit(1);
};

/** Files the extension resolves at runtime, plus the docs Pi shows on update. */
const REQUIRED = [
  "index.ts",
  "catalog.ts",
  "auth.ts",
  "models.ts",
  "scripts/refresh-models.mjs",
  "scripts/lib/catalog-parse.mjs",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
  "package.json",
];

/** Every relative import must land on a file that also shipped. */
function checkImports(root, file, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  const source = readFileSync(join(root, file), "utf8");
  for (const match of source.matchAll(/(?:from|import)\s+["'](\.\.?\/[^"']+)["']/g)) {
    const target = match[1];
    if (!existsSync(join(root, dirname(file), target))) {
      fail(`${file} imports ${target}, which is missing from the tarball`);
    }
    if (target.endsWith(".ts") || target.endsWith(".mjs")) checkImports(root, join(dirname(file), target), seen);
  }
  return seen;
}

try {
  const packed = execFileSync("npm", ["pack", "--silent", "--pack-destination", scratch], {
    cwd: packageDir,
    encoding: "utf8",
    shell: process.platform === "win32",
  })
    .trim()
    .split("\n")
    .pop();
  execFileSync("tar", ["xzf", join(scratch, packed), "-C", scratch], { encoding: "utf8" });
  const installed = join(scratch, "package");

  for (const file of REQUIRED) {
    if (!existsSync(join(installed, file))) fail(`${file} is missing from the tarball`);
  }
  // Development tooling must not ship: `files` excludes it, and that exclusion
  // is the kind of entry that silently stops working.
  if (existsSync(join(installed, "scripts", "verify-tarball.mjs"))) {
    fail("scripts/verify-tarball.mjs is development tooling and must not be published");
  }
  // The generator is documented as runnable from the package, so its helpers must ship too.
  const libDir = join(installed, "scripts", "lib");
  if (!existsSync(libDir) || readdirSync(libDir).length === 0) fail("scripts/lib is empty in the tarball");

  const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  const changelog = readFileSync(join(installed, "CHANGELOG.md"), "utf8");
  const newest = changelog.match(/^## +\[?v?(\d+\.\d+\.\d+)/m)?.[1];
  if (newest !== manifest.version) {
    fail(`CHANGELOG.md's newest heading is ${newest ?? "missing"}, expected ${manifest.version}`);
  }
  if (!manifest.pi?.extensions?.includes("./index.ts")) fail("package.json does not declare the extension entry");

  for (const file of ["index.ts", "scripts/refresh-models.mjs"]) checkImports(installed, file);

  const catalogIds = [...readFileSync(join(installed, "models.ts"), "utf8").matchAll(/^    id: "([^"]+)",$/gm)].map(
    (match) => match[1],
  );
  if (catalogIds.length === 0) fail("the packed models.ts carries no models");

  // Load the packed copy through the real CLI, the way a user would.
  const piBin = join(packageDir, "node_modules", ".bin", process.platform === "win32" ? "pi.cmd" : "pi");
  if (!existsSync(piBin)) fail("the Pi CLI is not installed; run npm ci first");
  const agentDir = join(scratch, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "settings.json"),
    `${JSON.stringify({ extensions: [join(installed, "index.ts")] }, null, 2)}\n`,
  );
  const output = execFileSync(piBin, ["--agent-dir", agentDir, "--no-session", "--list-models"], {
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
    // Port 9 refuses instantly: the packed copy must load from its own catalog.
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      OPENDESIGN_API_KEY: "sk-tarball",
      OPENDESIGN_BASE_URL: "http://127.0.0.1:9",
      OPENDESIGN_MODELS_CACHE: join(agentDir, "models.json"),
    },
  });
  const registered = output
    .split("\n")
    .filter((line) => line.startsWith("opendesign "))
    .map((line) => line.trim().split(/\s+/)[1]);
  if (registered.length !== catalogIds.length) {
    fail(`the packed extension registered ${registered.length} models, expected ${catalogIds.length}`);
  }
  const missing = catalogIds.filter((id) => !registered.includes(id));
  if (missing.length > 0) fail(`the packed extension did not register: ${missing.join(", ")}`);

  // The publisher's next step is `npm publish` and the user's is
  // `pi install npm:@juanbenjumea/pi-provider-opendesign`. A local `file:`
  // specifier runs that exact install path, registry excluded, so a broken
  // manifest or a `files` mistake that only appears after npm unpacks the
  // artifact fails here instead of after the irreversible publish.
  const npmAgent = join(scratch, "npm-agent");
  mkdirSync(npmAgent, { recursive: true });
  const spec = `npm:${manifest.name}@file:${join(scratch, packed)}`;
  try {
    execFileSync(piBin, ["--agent-dir", npmAgent, "install", spec], {
      encoding: "utf8",
      timeout: CHILD_TIMEOUT_MS,
      env: { ...process.env, PI_CODING_AGENT_DIR: npmAgent },
    });
  } catch (error) {
    // npm reports the useful line last; keep the tail.
    fail(`pi install ${spec} failed: ${(error.stderr || error.message || "").toString().slice(-400)}`);
  }
  const installedOutput = execFileSync(piBin, ["--agent-dir", npmAgent, "--no-session", "--list-models"], {
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: npmAgent,
      OPENDESIGN_API_KEY: "sk-tarball",
      OPENDESIGN_BASE_URL: "http://127.0.0.1:9",
      OPENDESIGN_MODELS_CACHE: join(npmAgent, "models.json"),
    },
  });
  const fromNpm = installedOutput
    .split("\n")
    .filter((line) => line.startsWith("opendesign "))
    .map((line) => line.trim().split(/\s+/)[1]);
  // Compare ids, not just the count: a different artifact with the same number
  // of models would otherwise pass the step that exists to prove this one.
  const notInstalled = catalogIds.filter((id) => !fromNpm.includes(id));
  if (fromNpm.length !== catalogIds.length || notInstalled.length > 0) {
    fail(
      `the npm-installed package registered ${fromNpm.length} models (${notInstalled.join(", ") || "no ids missing"}), expected the tarball's ${catalogIds.length}`,
    );
  }

  const size = statSync(join(scratch, packed)).size;
  console.log(`ok: ${packed} (${(size / 1024).toFixed(0)} kB) ships ${REQUIRED.length} required files`);
  console.log(`ok: the packed extension registers all ${catalogIds.length} models through the real CLI`);
  console.log(`ok: pi install npm:${manifest.name}@file:… installs it and registers the same ${fromNpm.length} models`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
