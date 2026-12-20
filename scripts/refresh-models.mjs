#!/usr/bin/env node
/**
 * Regenerate models.ts from the OpenDesign Router model catalog.
 *
 * The router publishes no machine-readable price/limit feed at a stable public
 * URL, so this script reads the public model pages and extracts the numbers a
 * Pi provider needs: context window, max output, per-1M prices, cache prices,
 * input modalities, and whether reasoning effort is supported.
 *
 * Usage: node scripts/refresh-models.mjs [--check]
 *   --check  exit 1 when models.ts is out of date instead of rewriting it
 */
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MODELS_PAGE = "https://router.open-design.ai/models/";
const OUTPUT = path.join(ROOT, "models.ts");
const CHECK = process.argv.includes("--check");

function textLines(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, "\n")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function tokens(raw) {
  const match = /^\$?([\d.,]+)\s*([KM])?$/i.exec(raw.trim());
  if (!match) return undefined;
  const value = Number.parseFloat(match[1].replace(/,/g, ""));
  if (!Number.isFinite(value)) return undefined;
  const unit = (match[2] ?? "").toUpperCase();
  const scale = unit === "M" ? 1_000_000 : unit === "K" ? 1_000 : 1;
  return Math.round(value * scale);
}

function money(raw) {
  const match = /^\$([\d.,]+)/.exec(raw.trim());
  return match ? Number.parseFloat(match[1].replace(/,/g, "")) : undefined;
}

function indexOf(lines, predicate, from = 0) {
  for (let i = from; i < lines.length; i += 1) if (predicate(lines[i], i)) return i;
  return -1;
}

function parsePage(slug, html) {
  const lines = textLines(html);
  const header = lines.slice(0, 90);
  const typeIndex = header.indexOf("LLM");
  if (typeIndex < 0) return undefined;

  const name = header[typeIndex - 1];
  if (!name) return undefined;

  let cursor = typeIndex + 1;
  while (cursor < header.length && !/^[a-z0-9][a-z0-9.-]*$/.test(header[cursor])) cursor += 1;
  const id = header[cursor];
  if (!id) return undefined;

  // Discounted pages repeat the bare model title; add the breadcrumb vendor.
  const vendor = header[typeIndex - 3] === "/" ? header[typeIndex - 4] : undefined;
  const displayName = name.includes(": ") || !vendor ? name : `${vendor}: ${name}`;

  const priceIndex = indexOf(lines, (line) => line === "In / Out Price");
  const usdIndex = indexOf(lines, (line) => line.startsWith("USD / 1M"), priceIndex);
  const priceLines = lines.slice(priceIndex + 1, usdIndex).filter((line) => line.includes("/"));
  const price = priceLines.at(-1);
  const [priceIn, priceOut] = (price ?? "").split("/").map(money);

  const cacheIndex = indexOf(lines, (line) => line === "Cache Read");
  // Discounted pages list the list price first and the router price second.
  let cacheCursor = cacheIndex + 1;
  let cacheRead;
  while (cacheCursor < lines.length && lines[cacheCursor].startsWith("$")) {
    cacheRead = money(lines[cacheCursor]);
    cacheCursor += 1;
  }
  if (lines[cacheCursor] === "Write") cacheCursor += 1;
  const cacheWrite = lines[cacheCursor]?.startsWith("$") ? money(lines[cacheCursor]) : undefined;

  const ctxIndex = indexOf(lines, (line) => line === "Context Window");
  const ctxRaw = ctxIndex >= 0 ? lines[ctxIndex + 1] : undefined;
  const maxLine = lines.find((line) => line.startsWith("Max output "));
  const maxRaw = maxLine ? /^Max output ([\d.,]+[KM]?)/.exec(maxLine)?.[1] : undefined;
  // The spec table carries the exact token count; the header rounds to "393K".
  const specMaxIndex = indexOf(lines, (line) => line === "Max Output");
  const specMaxRaw = specMaxIndex >= 0 ? lines[specMaxIndex + 1] : undefined;

  const reasoning = /^Reasoning effort:\s*(\w+)/.exec(
    lines.find((line) => line.startsWith("Reasoning effort:")) ?? "",
  )?.[1];
  const modalities = lines.find((line) => line.includes("→ Text")) ?? "";

  const contextWindow = tokens(ctxRaw ?? "");
  const maxTokens = tokens(specMaxRaw ?? "") ?? tokens(maxRaw ?? "");
  if (!contextWindow || !maxTokens || priceIn === undefined || priceOut === undefined) return undefined;

  return {
    id,
    name: displayName,
    slug,
    reasoning: reasoning !== undefined && reasoning !== "none",
    input: modalities.includes("Image") ? ["text", "image"] : ["text"],
    contextWindow,
    maxTokens,
    cost: { input: priceIn, output: priceOut, cacheRead: cacheRead ?? 0, cacheWrite: cacheWrite ?? 0 },
  };
}

async function fetchText(url) {
  const response = await fetch(url, { headers: { "user-agent": "pi-provider-opendesign refresh" } });
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  return response.text();
}

const catalogHtml = await fetchText(MODELS_PAGE);
const entries = new Map();
for (const match of catalogHtml.matchAll(/"name":"([^"]+)","url":"(https:\/\/router\.open-design\.ai\/models\/[^"]+)"/g)) {
  entries.set(match[2], match[1]);
}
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
    const model = parsePage(slug, page.html);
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
if (models.length < 40) throw new Error(`only ${models.length} chat models parsed; refusing to rewrite the catalog`);

const body = models
  .map((model) =>
    [
      "  {",
      `    id: ${JSON.stringify(model.id)},`,
      `    name: ${JSON.stringify(model.name)},`,
      `    reasoning: ${model.reasoning},`,
      `    input: [${model.input.map((value) => JSON.stringify(value)).join(", ")}],`,
      `    cost: { input: ${model.cost.input}, output: ${model.cost.output}, cacheRead: ${model.cost.cacheRead}, cacheWrite: ${model.cost.cacheWrite} },`,
      `    contextWindow: ${model.contextWindow},`,
      `    maxTokens: ${model.maxTokens},`,
      "  },",
    ].join("\n"),
  )
  .join("\n");

const output = `// Generated by scripts/refresh-models.mjs from ${MODELS_PAGE}
// Do not edit by hand; rerun \`node scripts/refresh-models.mjs\`.
export interface RouterChatModel {
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  /** Short note shown next to the model, e.g. when pricing is unknown. */
  label?: string;
}

export const OPENDESIGN_PROVIDER = "opendesign";
export const OPENDESIGN_BASE_URL = "https://amr-link.open-design.ai/v1";
export const OPENDESIGN_API_KEY_ENV = "OPENDESIGN_API_KEY";
export const OPENDESIGN_MODEL_ENV = "OPENDESIGN_MODEL";

/** Chat models published by the router, with its own limits and router prices. */
export const ROUTER_MODELS: RouterChatModel[] = [
${body}
];

export const ROUTER_MODEL_IDS: string[] = ROUTER_MODELS.map((model) => model.id);
`;

let current;
try {
  current = await readFile(OUTPUT, "utf8");
} catch {
  current = undefined;
}

if (current === output) {
  console.log(`models.ts is up to date (${models.length} models)`);
} else if (CHECK) {
  console.error(`models.ts is stale; rerun node scripts/refresh-models.mjs (${models.length} models)`);
  process.exit(1);
} else {
  await writeFile(OUTPUT, output);
  console.log(`wrote models.ts (${models.length} models)`);
}
