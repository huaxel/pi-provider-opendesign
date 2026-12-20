/**
 * Live catalog discovery for the OpenDesign Router provider.
 *
 * The router serves GET /v1/models with the machine-readable truth: which model
 * ids this key may call, their real context window and completion cap, which
 * modalities they accept, and whether they reason. Its marketing pages advertise
 * larger figures (a 393K completion cap where the API enforces 128K), so the
 * generated models.ts list is only a fallback for names and prices.
 *
 * Prices have no numeric field in /v1/models, so they always come from the
 * generated catalog, keyed by model id.
 */
import { getAgentDir, readStoredCredential } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  OPENDESIGN_API_KEY_ENV,
  OPENDESIGN_BASE_URL,
  OPENDESIGN_PROVIDER,
  ROUTER_MODELS,
  type RouterChatModel,
} from "./models.ts";

export const CATALOG_TIMEOUT_MS = 5_000;
export const CATALOG_CACHE_FILE = "opendesign-models.json";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** One entry of GET /v1/models. Only the fields we use are typed. */
export interface LiveModelInfo {
  id: string;
  context_length?: number;
  max_completion_tokens?: number;
  supports_reasoning?: boolean;
  enabled?: boolean;
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  metadata?: { output_budget?: number; context_limit?: number };
}

/** Environment variable overrides, read once at load. */
export function resolveBaseUrl(): string {
  return process.env.OPENDESIGN_BASE_URL?.trim() || OPENDESIGN_BASE_URL;
}

/** Discovery timeout, clamped so a bad value cannot hang or instantly abort a start. */
export function resolveCatalogTimeoutMs(): number {
  const raw = Number(process.env.OPENDESIGN_CATALOG_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return CATALOG_TIMEOUT_MS;
  return Math.min(Math.max(Math.trunc(raw), 500), 30_000);
}

/**
 * Credential for startup discovery: the stored /login key first, then the env
 * var, matching Pi's own precedence at request time.
 */
export function resolveApiKey(): string | undefined {
  // Pi's reader already returns undefined for a malformed, locked, or missing
  // auth.json, so an unreadable credential degrades to the environment key here.
  const stored = readStoredCredential(OPENDESIGN_PROVIDER);
  const key = stored && "key" in stored ? stored.key : stored && "access" in stored ? stored.access : undefined;
  if (typeof key === "string" && key.trim()) return key.trim();
  const env = process.env[OPENDESIGN_API_KEY_ENV]?.trim();
  return env ? env : undefined;
}

function modalitiesOf(info: LiveModelInfo): ("text" | "image")[] {
  const declared = info.architecture?.input_modalities ?? [];
  if (declared.length === 0) return ["text"];
  return declared.includes("image") ? ["text", "image"] : ["text"];
}

/**
 * Widen a model's input modalities to what the user has verified.
 *
 * `/v1/models` reports `input_modalities`, but it is not reliable: measured on
 * 2026-12-20, four of the six models it labels text-only read a two-colour image
 * correctly (glm-5.4, deepseek-v4-flash, deepseek-v4.1-flash-eco and its -1214
 * build) while deepseek-v4-pro and minimax-m4 answered "cannot-see". The
 * generated catalog does not agree either, so neither list can be trusted as an
 * authority on vision. Advertising images for a blind model is not free either,
 * so this stays opt-in per id instead of a guess in either direction.
 */
export function applyVisionOverride(
  models: readonly RouterChatModel[],
  ids: readonly string[],
): RouterChatModel[] {
  const wanted = new Set(ids.map((id) => id.trim()).filter(Boolean));
  if (wanted.size === 0) return [...models];
  return models.map((model) =>
    wanted.has(model.id) && !model.input.includes("image")
      ? { ...model, input: [...model.input, "image" as const] }
      : model,
  );
}

/** Ids named by an override that the catalog does not contain (typos, stale pins). */
export function unknownVisionIds(models: readonly RouterChatModel[], ids: readonly string[]): string[] {
  const present = new Set(models.map((model) => model.id));
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))].filter((id) => !present.has(id));
}

/** Parse `OPENDESIGN_VISION_MODELS`, accepting commas or whitespace. */
export function parseVisionOverrides(raw: string | undefined): string[] {
  return (raw ?? "").split(/[,\s]+/).map((id) => id.trim()).filter(Boolean);
}

/**
 * Family key: the id without trailing version segments, so a model the catalog
 * has not seen yet (muse-ember-1.1) can borrow the price of its sibling
 * (muse-ember-1.0) without guessing across unrelated models.
 */
export function familyKey(id: string): string {
  const parts = id.toLowerCase().split("-");
  while (parts.length > 1 && /^v?\d+([._]\d+)*$/.test(parts[parts.length - 1] as string)) parts.pop();
  return parts.join("-");
}

/** Price for an unknown id: an exact match, else a single sibling in its family. */
export function priceForModel(
  id: string,
  catalog: readonly RouterChatModel[] = ROUTER_MODELS,
): RouterChatModel | undefined {
  const exact = catalog.find((model) => model.id === id);
  if (exact) return exact;
  const family = familyKey(id);
  const siblings = catalog.filter((model) => familyKey(model.id) === family);
  return siblings.length === 1 ? siblings[0] : undefined;
}

/** Used when the router and the catalog both leave the window unstated. */
export const DEFAULT_CONTEXT_WINDOW = 32_768;
/** Pi's own default when a model does not state a completion cap. */
export const DEFAULT_MAX_TOKENS = 16_384;

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Build a provider model from a live entry, borrowing names and prices.
 *
 * The completion cap is never borrowed: the catalog's cap is the marketing number
 * the router overstates (393K for a model that answers 128K), and Pi sends it as
 * `max_tokens` on every request. An omitted cap gets Pi's default instead.
 *
 * A window the router omits does fall back to the catalog, because a rounded page
 * figure tracked the API within 0.2% in every case observed, while a 32K default
 * would silently shrink a million-token model to a thirtieth of its capacity.
 */
export function toModelConfig(
  info: LiveModelInfo,
  catalog: readonly RouterChatModel[] = ROUTER_MODELS,
): RouterChatModel {
  const exact = catalog.find((model) => model.id === info.id);
  const priced = exact ?? priceForModel(info.id, catalog);
  const contextWindow =
    positive(info.context_length) ?? positive(info.metadata?.context_limit) ?? positive(exact?.contextWindow) ?? DEFAULT_CONTEXT_WINDOW;
  const requested = positive(info.max_completion_tokens) ?? positive(info.metadata?.output_budget);
  return {
    id: info.id,
    name: exact?.name ?? info.id,
    reasoning: info.supports_reasoning ?? exact?.reasoning ?? false,
    input: modalitiesOf(info),
    cost: priced?.cost ?? ZERO_COST,
    ...(priced ? {} : { label: "price unknown" }),
    contextWindow,
    maxTokens: Math.min(requested ?? DEFAULT_MAX_TOKENS, contextWindow),
  };
}

/**
 * Replace the fallback catalog with what the key can actually call. Models the
 * API omits are dropped: selecting one would fail at request time anyway.
 */
export function mergeCatalog(
  live: readonly LiveModelInfo[],
  fallback: readonly RouterChatModel[] = ROUTER_MODELS,
): RouterChatModel[] {
  const models: RouterChatModel[] = [];
  const seen = new Set<string>();
  for (const info of live) {
    if (!info.id || info.enabled === false || seen.has(info.id)) continue;
    // Video and image generators cannot serve a chat turn.
    const outputs = info.architecture?.output_modalities;
    if (outputs && outputs.length > 0 && !outputs.includes("text")) continue;
    // contextWindow and maxTokens are positive by construction (defaults, then a
    // clamp), and the snapshot reader rejects a hand-edited zero, so nothing is
    // filtered for a missing number.
    seen.add(info.id);
    models.push(toModelConfig(info, fallback));
  }
  return models.sort((a, b) => a.id.localeCompare(b.id));
}

/** GET /v1/models. Throws on HTTP or transport failure. */
export async function fetchLiveCatalog(options: {
  apiKey: string;
  baseUrl?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<LiveModelInfo[]> {
  const timeoutMs = options.timeoutMs ?? resolveCatalogTimeoutMs();
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  const response = await fetch(`${normalizeBaseUrl(options.baseUrl ?? resolveBaseUrl())}/models`, {
    headers: {
      authorization: `Bearer ${options.apiKey}`,
      "user-agent": "pi-provider-opendesign",
    },
    signal,
  });
  if (!response.ok) {
    const hint =
      response.status === 401 || response.status === 403
        ? " (the key is missing, invalid, or not entitled; run /login opendesign)"
        : "";
    throw new Error(`GET /v1/models -> HTTP ${response.status}${hint}`);
  }
  const payload = (await response.json()) as { data?: unknown };
  const data = Array.isArray(payload.data) ? payload.data : [];
  return data.filter(
    (entry): entry is LiveModelInfo =>
      typeof entry === "object" && entry !== null && typeof (entry as LiveModelInfo).id === "string",
  );
}

/** Path of the last-good catalog snapshot, overridable for tests and CI. */
export function catalogCachePath(): string {
  return process.env.OPENDESIGN_MODELS_CACHE?.trim() || join(getAgentDir(), CATALOG_CACHE_FILE);
}

/** A snapshot older than this is still used, but reported as stale. */
export const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type CatalogSnapshot = {
  models: RouterChatModel[];
  savedAt?: number;
  /** Base URL the snapshot was discovered from. */
  baseUrl?: string;
  /** Hash prefix of the key that discovered it, so another account's list is not reused. */
  keyFingerprint?: string;
};

/**
 * Whether a snapshot may be reused for this key.
 *
 * A snapshot written before binding existed has neither field and is accepted
 * once; the next successful discovery binds it. An unauthenticated start has no
 * identity to compare, so it uses the list and lets the first request decide.
 */
export function snapshotMatches(
  snapshot: CatalogSnapshot,
  options: { baseUrl?: string; apiKey?: string } = {},
): boolean {
  if (
    snapshot.baseUrl &&
    normalizeBaseUrl(snapshot.baseUrl) !== normalizeBaseUrl(options.baseUrl ?? resolveBaseUrl())
  ) {
    return false;
  }
  if (!snapshot.keyFingerprint || !options.apiKey) return true;
  return snapshot.keyFingerprint === fingerprint(options.apiKey);
}

/**
 * One spelling of a base URL, so `https://host/v1/` and `https://host/v1` are the
 * same endpoint for the request and for the snapshot binding.
 */
function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

/** Key identity for snapshot binding. The key itself is never written. */
export function fingerprint(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
}

function isModelConfig(value: unknown): value is RouterChatModel {
  const model = value as RouterChatModel;
  return (
    typeof value === "object" &&
    value !== null &&
    typeof model.id === "string" &&
    typeof model.contextWindow === "number" &&
    typeof model.maxTokens === "number" &&
    model.contextWindow > 0 &&
    model.maxTokens > 0
  );
}

/**
 * Read the snapshot written by a previous successful discovery.
 *
 * Current snapshots carry `savedAt`; a bare array is the older format and has
 * no age, which is reported rather than guessed.
 */
export function readCachedCatalog(path = catalogCachePath()): CatalogSnapshot | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(parsed)) {
      const models = parsed.filter(isModelConfig);
      return models.length > 0 ? { models } : undefined;
    }
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const record = parsed as { models?: unknown; savedAt?: unknown; baseUrl?: unknown; keyFingerprint?: unknown };
    if (!Array.isArray(record.models)) return undefined;
    const models = record.models.filter(isModelConfig);
    if (models.length === 0) return undefined;
    const savedAt = typeof record.savedAt === "number" && Number.isFinite(record.savedAt) ? record.savedAt : undefined;
    const baseUrl = typeof record.baseUrl === "string" ? record.baseUrl : undefined;
    const keyFingerprint = typeof record.keyFingerprint === "string" ? record.keyFingerprint : undefined;
    return { models, savedAt, baseUrl, keyFingerprint };
  } catch {
    return undefined;
  }
}

/**
 * Write the snapshot atomically: a concurrent session, a full disk, or a killed
 * process must not leave a half-written file that later reads as no snapshot at
 * all. The rename within one directory is the atomic step.
 */
export function writeCachedCatalog(
  models: readonly RouterChatModel[],
  path = catalogCachePath(),
  binding: { baseUrl?: string; apiKey?: string } = {},
): void {
  const temporary = `${path}.${process.pid}.tmp`;
  const baseUrl = normalizeBaseUrl(binding.baseUrl ?? resolveBaseUrl());
  const record = {
    savedAt: Date.now(),
    ...(baseUrl ? { baseUrl } : {}),
    ...(binding.apiKey ? { keyFingerprint: fingerprint(binding.apiKey) } : {}),
    models,
  };
  try {
    writeFileSync(temporary, `${JSON.stringify(record, null, 1)}\n`);
    renameSync(temporary, path);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Nothing to clean up; the write itself already failed.
    }
    console.warn(`[opendesign] could not cache the catalog at ${path}: ${(error as Error).message}`);
  }
}

/** Explain a snapshot's age next to the reason discovery failed. */
export function describeCacheAge(savedAt: number | undefined, now = Date.now()): string {
  if (savedAt === undefined) return "snapshot age unknown";
  const age = Math.max(0, now - savedAt);
  if (age < CACHE_MAX_AGE_MS) return `snapshot ${Math.round(age / 3_600_000)}h old`;
  return `snapshot ${Math.round(age / 86_400_000)} days old`;
}

/**
 * Resolve the model list: live catalog, then last-good snapshot, then the
 * generated fallback. Returns the models and how they were obtained.
 */
export async function loadCatalog(options: {
  apiKey?: string;
  baseUrl?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{ models: RouterChatModel[]; source: "live" | "cache" | "fallback"; warning?: string }> {
  // A snapshot is better than the marketing catalog even before /login, so it
  // is consulted on every path, not only after a failed request.
  const reusable = (): CatalogSnapshot | undefined => {
    const cached = readCachedCatalog();
    return cached && snapshotMatches(cached, options) ? cached : undefined;
  };

  if (!options.apiKey) {
    const cached = reusable();
    if (cached) {
      return {
        models: cached.models,
        source: "cache",
        warning: `no API key; ${describeCacheAge(cached.savedAt)}`,
      };
    }
    return { models: [...ROUTER_MODELS], source: "fallback" };
  }
  try {
    const live = await fetchLiveCatalog(options as { apiKey: string } & typeof options);
    const models = mergeCatalog(live);
    if (models.length === 0) {
      const cached = reusable();
      if (cached) {
        return {
          models: cached.models,
          source: "cache",
          warning: `router returned no models; ${describeCacheAge(cached.savedAt)}`,
        };
      }
      return { models: [...ROUTER_MODELS], source: "fallback", warning: "router returned no models" };
    }
    writeCachedCatalog(models, catalogCachePath(), { baseUrl: options.baseUrl, apiKey: options.apiKey });
    return { models, source: "live" };
  } catch (error) {
    const reason = (error as Error).message;
    const cached = reusable();
    if (cached) {
      return { models: cached.models, source: "cache", warning: `${reason}; ${describeCacheAge(cached.savedAt)}` };
    }
    return { models: [...ROUTER_MODELS], source: "fallback", warning: reason };
  }
}

/**
 * Pin one model when OPENDESIGN_MODEL is set.
 *
 * The router's /v1/models is the entitled set: an unlisted model answers 403
 * `tier_model_not_entitled`. So a pin that the live catalog omits is refused
 * rather than registered into a guaranteed failure, unless the catalog came
 * from the generated fallback (offline or unauthenticated start, where
 * entitlement is unknown).
 */
export function selectModels(
  models: readonly RouterChatModel[],
  requested: string | undefined,
  options: { fallback?: readonly RouterChatModel[]; allowUnlisted?: boolean } = {},
): RouterChatModel[] {
  const { fallback = ROUTER_MODELS, allowUnlisted = true } = options;
  const wanted = requested?.trim();
  if (!wanted) return [...models];

  const offered = models.find((model) => model.id === wanted);
  if (offered) return [offered];

  const known = fallback.find((model) => model.id === wanted);
  if (known && allowUnlisted) return [known];

  const available = models.map((model) => model.id).sort();
  if (known) {
    throw new Error(
      `OPENDESIGN_MODEL="${wanted}" is not offered to this API key. The router lists ${available.length} models ` +
        `and answers 403 tier_model_not_entitled for the rest, so remove the pin or pick one of: ${available.join(", ")}`,
    );
  }
  throw new Error(
    `OPENDESIGN_MODEL="${wanted}" is not a router model. Run \`npm run refresh-models\` or pick one of: ` +
      [...new Set([...available, ...fallback.map((model) => model.id)])].sort().join(", "),
  );
}
