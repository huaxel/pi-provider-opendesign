import assert from "node:assert/strict";
import { test } from "node:test";

import {
  money,
  parseCatalogIndex,
  parseModelPage,
  renderModelsModule,
  textLines,
  tokens,
} from "../scripts/lib/catalog-parse.mjs";

/** Wrap text lines the way the site's markup flattens, so the parser sees real input. */
function page(lines: string[]): string {
  return `<!doctype html><html><body>${lines.map((line) => `<div class="x">${line}</div>`).join("")}</body></html>`;
}

const OFFICIAL_PAGE = page([
  "OpenDesign Router",
  "/",
  "Models",
  "/",
  "OpenAI",
  "/",
  "GPT-6.3 Astra",
  "OpenAI: GPT-6.3 Astra",
  "LLM",
  "New",
  "gpt-6.3-astra",
  "Copy ID",
  "Context Window",
  "1.05M",
  "Max output 128K · Agent budget 304K",
  "In / Out Price",
  "$8 / $40",
  "USD / 1M · Official list rate",
  "Cache Read",
  "$0.4 (-95%)",
  "Write",
  "$10",
  "Modalities & Effort",
  "Text + Image + File → Text",
  "Reasoning effort: medium",
  "Max Output",
  "128,000",
]);

const DISCOUNTED_PAGE = page([
  "OpenDesign Router",
  "/",
  "Models",
  "/",
  "DeepSeek",
  "/",
  "DeepSeek V4.1 Flash",
  "DeepSeek V4.1 Flash",
  "LLM",
  "New",
  "-60%",
  "deepseek-v4.1-flash",
  "Copy ID",
  "Context Window",
  "1.05M",
  "Max output 393K · Agent budget 232K",
  "In / Out Price",
  "$0.15 / $0.6",
  "$0.06 / $0.24",
  "USD / 1M · OpenDesign Router -60%",
  "Cache Read",
  "$0.003",
  "$0.0012 (-98%)",
  "Modalities & Effort",
  "Text + Image → Text",
  "Reasoning effort: high",
  "Max Output",
  "393,216",
]);

test("unit suffixes and prices parse the way the pages write them", () => {
  assert.equal(tokens("1.05M"), 1_050_000);
  assert.equal(tokens("262K"), 262_000);
  assert.equal(tokens("393,216"), 393_216);
  assert.equal(tokens("500K"), 500_000);
  assert.equal(tokens("nope"), undefined);
  assert.equal(money("$0.0012 (-98%)"), 0.0012);
  assert.equal(money("$8"), 8);
  assert.equal(money("free"), undefined);
});

test("an official-list page keeps max output above the rounded header", () => {
  const model = parseModelPage("gpt-6.3-astra", OFFICIAL_PAGE);
  assert.ok(model);
  assert.equal(model.id, "gpt-6.3-astra");
  assert.equal(model.name, "OpenAI: GPT-6.3 Astra");
  assert.equal(model.slug, "gpt-6.3-astra");
  assert.equal(model.contextWindow, 1_050_000);
  // Header says 128K; the spec table says 128,000.
  assert.equal(model.maxTokens, 128_000);
  assert.deepEqual(model.cost, { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 });
  assert.deepEqual(model.input, ["text", "image"]);
  assert.equal(model.reasoning, true);
});

test("a discounted page uses the router price, not the list price", () => {
  const model = parseModelPage("deepseek-v4.1-flash", DISCOUNTED_PAGE);
  assert.ok(model);
  // The bare title needs the breadcrumb vendor.
  assert.equal(model.name, "DeepSeek: DeepSeek V4.1 Flash");
  assert.deepEqual(model.cost, { input: 0.06, output: 0.24, cacheRead: 0.0012, cacheWrite: 0 });
  assert.equal(model.maxTokens, 393_216);
});

test("a discounted cache-write rate uses the router price too", () => {
  // Read and write are both discounted on these pages: list price first, router
  // price second. Taking the first write value would ship an inflated rate.
  const discountedWrite = page([
    "Models",
    "/",
    "Kimmy",
    "/",
    "Kimmy K2.7 Code",
    "Kimmy K2.7 Code",
    "LLM",
    "kimi-k2.7-code",
    "Copy ID",
    "Context Window",
    "256K",
    "Max output 32K",
    "In / Out Price",
    "$7.6 / $38",
    "$3.8 / $19",
    "USD / 1M · OpenDesign Router -50%",
    "Cache Read",
    "$0.38",
    "$0.19 (-50%)",
    "Write",
    "$12.5",
    "$10",
    "Max Output",
    "32,768",
  ]);
  const model = parseModelPage("kimi-k2.7-code", discountedWrite);
  assert.ok(model);
  assert.deepEqual(model.cost, { input: 3.8, output: 19, cacheRead: 0.19, cacheWrite: 10 });
});

test("non-chat pages and pages missing a needed figure are rejected", () => {
  const video = page([
    "Alibaba",
    "/",
    "HappyWan",
    "HappyWan",
    "Video",
    "happywan",
    "Context Window",
    "1M",
    "In / Out Price",
    "$0.04 / $0.16",
    "USD / 1M · Official list rate",
    "Text + Image → Text",
  ]);
  assert.equal(parseModelPage("happywan", video), undefined);

  const noPrice = page([
    "OpenDesign Router",
    "/",
    "Models",
    "/",
    "xAI",
    "/",
    "Grok 4.6",
    "xAI: Grok 4.6",
    "LLM",
    "grok-4.6",
    "Context Window",
    "500K",
    "Max output 450K",
    "Max Output",
    "450,000",
    "Text + Image → Text",
  ]);
  assert.equal(parseModelPage("grok-4.6", noPrice), undefined);

  const noLimits = page([
    "OpenDesign Router",
    "/",
    "Models",
    "/",
    "xAI",
    "/",
    "Grok 4.6",
    "xAI: Grok 4.6",
    "LLM",
    "grok-4.6",
    "In / Out Price",
    "$2 / $6",
    "USD / 1M · Official list rate",
    "Text → Text",
  ]);
  assert.equal(parseModelPage("grok-4.6", noLimits), undefined);
});

test("the catalog index yields unique name/url pairs", () => {
  const html = `{"@type":"ListItem","name":"DeepSeek: DeepSeek V4.1 Flash","url":"https://router.open-design.ai/models/deepseek-v4-1-flash/"}
{"@type":"ListItem","name":"DeepSeek: DeepSeek V4.1 Flash","url":"https://router.open-design.ai/models/deepseek-v4-1-flash/"}
{"@type":"ListItem","name":"Z.ai: GLM-5.4","url":"https://router.open-design.ai/models/glm-5-4/"}
<link href="https://router.open-design.ai/models/">`;
  const entries = parseCatalogIndex(html);
  assert.equal(entries.size, 2);
  assert.equal(entries.get("https://router.open-design.ai/models/glm-5-4/"), "Z.ai: GLM-5.4");
});

test("renderModelsModule is stable for the same input", () => {
  const model = parseModelPage("deepseek-v4.1-flash", DISCOUNTED_PAGE);
  assert.ok(model);
  const first = renderModelsModule([model], { source: "https://router.open-design.ai/models/" });
  const second = renderModelsModule([model], { source: "https://router.open-design.ai/models/" });
  assert.equal(first, second);
  assert.match(first, /export const ROUTER_MODEL_IDS/);
  assert.match(first, /id: "deepseek-v4.1-flash"/);
});

test("textLines drops scripts and styles", () => {
  const html = `<style>.a{color:red}</style><script>var x = "<div>";</script><p>Keep &amp; me</p>`;
  assert.deepEqual(textLines(html), ["Keep & me"]);
});
