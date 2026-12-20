#!/usr/bin/env node
/**
 * Regenerate models.ts from the OpenDesign Router model catalog.
 *
 * The router publishes no machine-readable price/limit feed at a stable public
 * URL, so this script reads the public model pages and extracts the numbers a
 * Pi provider needs: context window, max output, per-1M prices, cache prices,
 * input modalities, and whether reasoning effort is supported.
 *
 * Parsing lives in scripts/lib/catalog-parse.mjs so it can be tested without a
 * network fetch (test/parse.test.ts).
 *
 * Usage: node scripts/refresh-models.mjs [--check]
 *   --check  exit 1 when models.ts is out of date instead of rewriting it
 */
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { parseCatalogIndex, parseModelPage, renderModelsModule } from "./lib/catalog-parse.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MODELS_PAGE = "https://router.open-design.ai/models/";
const OUTPUT = path.join(ROOT, "models.ts");
const CHECK = process.argv.includes("--check");
const MIN_MODELS = 40;
/** A page that never answers must fail the run, not hang the weekly job. */
const PAGE_TIMEOUT_MS = 30_000;

async function fetchText(url) {
  const response = await fetch(url, {
    headers: { "user-agent": "pi-provider-opendesign refresh" },
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  return response.text();
}

const entries = parseCatalogIndex(await fetchText(MODELS_PAGE));
if (entries.size === 0) throw new Error("no model URLs found on the catalog page");

const urls = [...entries.keys()];
const models = [];
const failures = [];

for (let i = 0; i < urls.length; i += 6) {
  const batch = urls.slice(i, i + 6);
  const pages = await Promise.all(
    batch.map(async (url) => {
      try {
        return { url, html: await fetchText(url) };
      } catch (error) {
        failures.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    }),
  );
  for (const page of pages) {
    if (!page) continue;
    const slug = page.url.replace(/\/$/, "").split("/").at(-1);
    const model = parseModelPage(slug, page.html);
    if (model) models.push(model);
  }
}

if (failures.length > 0) {
  throw new Error(`could not read ${failures.length} model pages:\n${failures.join("\n")}`);
}

models.sort((a, b) => a.id.localeCompare(b.id));
const seen = new Set();
for (const model of models) {
  if (seen.has(model.id)) throw new Error(`duplicate model id ${model.id}`);
  seen.add(model.id);
}
if (models.length < MIN_MODELS) {
  throw new Error(`only ${models.length} chat models parsed; refusing to rewrite the catalog`);
}

let current;
try {
  current = await readFile(OUTPUT, "utf8");
} catch {
  current = undefined;
}

// The floor alone would let a third of the catalog vanish: a page that stops
// parsing (a renamed price block, a layout change) is indistinguishable from a
// deleted model, and the weekly drift check then agrees with the shrunken file.
// An id the catalog already knows must still be there; removing a model has to
// be a deliberate edit.
if (current) {
  const known = [...current.matchAll(/^    id: "([^"]+)",$/gm)].map((match) => match[1]);
  // An empty read means the renderer's shape changed, not that the catalog is
  // empty; without this the guard above silently guards nothing.
  if (known.length < MIN_MODELS) {
    throw new Error(
      `could not read model ids from the existing catalog (found ${known.length}); ` +
        "the rendered shape probably changed, so the id-loss guard cannot run.",
    );
  }
  const fresh = new Set(models.map((model) => model.id));
  const lost = known.filter((id) => !fresh.has(id));
  if (lost.length > 0) {
    throw new Error(
      `refusing to drop ${lost.length} model(s) the catalog already has: ${lost.join(", ")}. ` +
        "A page that no longer parses looks like a removal; fix the parser, or delete the ids from models.ts deliberately.",
    );
  }
}

const output = renderModelsModule(models, { source: MODELS_PAGE });

if (current === output) {
  console.log(`models.ts is up to date (${models.length} models)`);
} else if (CHECK) {
  console.error(`models.ts is stale; rerun node scripts/refresh-models.mjs (${models.length} models)`);
  process.exit(1);
} else {
  await writeFile(OUTPUT, output);
  console.log(`wrote models.ts (${models.length} models)`);
}
