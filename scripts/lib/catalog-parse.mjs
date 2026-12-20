/**
 * Pure parsing helpers for the OpenDesign Router catalog pages.
 *
 * Split out of refresh-models.mjs so the page parsing can be tested against
 * fixtures without a network fetch; the site's markup changes without notice
 * and a silent parser break would otherwise only show up as a shrunken catalog.
 */

/** Visible text of an HTML page, one trimmed non-empty line per element/text node. */
export function textLines(html) {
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

/** "1.05M" -> 1050000, "262K" -> 262000, "393,216" -> 393216. */
export function tokens(raw) {
  const match = /^\$?([\d.,]+)\s*([KM])?$/i.exec(raw.trim());
  if (!match) return undefined;
  const value = Number.parseFloat(match[1].replace(/,/g, ""));
  if (!Number.isFinite(value)) return undefined;
  const unit = (match[2] ?? "").toUpperCase();
  const scale = unit === "M" ? 1_000_000 : unit === "K" ? 1_000 : 1;
  return Math.round(value * scale);
}

/** "$0.0012 (-98%)" -> 0.0012. */
export function money(raw) {
  const match = /^\$([\d.,]+)/.exec(raw.trim());
  return match ? Number.parseFloat(match[1].replace(/,/g, "")) : undefined;
}

function indexOf(lines, predicate, from = 0) {
  for (let i = Math.max(0, from); i < lines.length; i += 1) if (predicate(lines[i], i)) return i;
  return -1;
}

/**
 * Parse one model page. Returns undefined for a page that is not a chat model
 * or that is missing a figure the provider needs, so the caller can refuse to
 * publish a partial catalog.
 */
export function parseModelPage(slug, html) {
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

  // Both markers must exist: a page without the price block is not shippable.
  const priceIndex = indexOf(lines, (line) => line === "In / Out Price");
  const usdIndex = indexOf(lines, (line) => line.startsWith("USD / 1M"), priceIndex + 1);
  const priceLines =
    priceIndex >= 0 && usdIndex > priceIndex
      ? lines.slice(priceIndex + 1, usdIndex).filter((line) => line.includes("/"))
      : [];
  const price = priceLines.at(-1);
  const [priceIn, priceOut] = (price ?? "").split("/").map(money);

  const cacheIndex = indexOf(lines, (line) => line === "Cache Read");
  // Discounted pages list the list price first and the router price second, so
  // the last value in each run is what the router charges. Read and write must
  // follow the same rule, or a discounted model ships one inflated rate.
  let cacheCursor = cacheIndex >= 0 ? cacheIndex + 1 : -1;
  let cacheRead;
  let cacheWrite;
  if (cacheCursor >= 0) {
    while (cacheCursor < lines.length && lines[cacheCursor].startsWith("$")) {
      cacheRead = money(lines[cacheCursor]);
      cacheCursor += 1;
    }
    if (lines[cacheCursor] === "Write") cacheCursor += 1;
    while (cacheCursor < lines.length && lines[cacheCursor].startsWith("$")) {
      cacheWrite = money(lines[cacheCursor]);
      cacheCursor += 1;
    }
  }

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

/** name -> URL pairs from the catalog page's JSON-LD model list. */
export function parseCatalogIndex(html) {
  const entries = new Map();
  for (const match of html.matchAll(/"name":"([^"]+)","url":"(https:\/\/[^"]+\/models\/[^"]+)"/g)) {
    entries.set(match[2], match[1]);
  }
  return entries;
}

/** Render the models.ts source for a parsed catalog. */
export function renderModelsModule(models, { source } = {}) {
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

  return `// Generated by scripts/refresh-models.mjs from ${source}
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

/**
 * Ids the user has verified as image-capable. The router's own
 * input_modalities field is not reliable, so this stays a human decision.
 */
export const OPENDESIGN_VISION_MODELS_ENV = "OPENDESIGN_VISION_MODELS";

/** Chat models published by the router, with its own limits and router prices. */
export const ROUTER_MODELS: RouterChatModel[] = [
${body}
];

export const ROUTER_MODEL_IDS: string[] = ROUTER_MODELS.map((model) => model.id);
`;
}
