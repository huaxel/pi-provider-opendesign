/**
 * OpenDesign Router provider for Pi.
 *
 * Registers https://amr-link.open-design.ai/v1 as an OpenAI-compatible provider.
 * The model list comes from the router's own GET /v1/models at load, so limits
 * match what the API enforces (the marketing pages advertise up to 393K output
 * where the API caps at 128K). A last-good snapshot, then the generated catalog
 * in models.ts, cover an offline or unauthenticated start.
 *
 * Auth is `$OPENDESIGN_API_KEY`, which gives `/login opendesign` an API-key
 * flow; a stored key also powers startup discovery and outranks the variable.
 *
 * Environment:
 *   OPENDESIGN_API_KEY     API key for inference and discovery
 *   OPENDESIGN_MODEL       pin one model id instead of registering the catalog
 *   OPENDESIGN_BASE_URL    override the router base URL
 *   OPENDESIGN_MODELS_CACHE  override the catalog snapshot path
 *   OPENDESIGN_CATALOG_TIMEOUT_MS  discovery timeout, 500-30000 (default 5000)
 *   OPENDESIGN_DISABLE     set to 1 to skip registration entirely
 *   OPENDESIGN_VISION_MODELS  ids to treat as image-capable (see applyVisionOverride)
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createKeyLogin, getApiKey, refreshKey } from "./auth.ts";
import {
  loadCatalog,
  resolveApiKey,
  resolveBaseUrl,
  resolveCatalogTimeoutMs,
  applyVisionOverride,
  parseVisionOverrides,
  selectModels,
  unknownVisionIds,
} from "./catalog.ts";
import {
  OPENDESIGN_API_KEY_ENV,
  OPENDESIGN_MODEL_ENV,
  OPENDESIGN_VISION_MODELS_ENV,
  OPENDESIGN_PROVIDER,
  ROUTER_MODELS,
  type RouterChatModel,
} from "./models.ts";

export { KEY_NEVER_EXPIRES, createKeyLogin, getApiKey, refreshKey } from "./auth.ts";

export {
  CATALOG_CACHE_FILE,
  CATALOG_TIMEOUT_MS,
  catalogCachePath,
  fetchLiveCatalog,
  loadCatalog,
  mergeCatalog,
  readCachedCatalog,
  resolveApiKey,
  resolveBaseUrl,
  resolveCatalogTimeoutMs,
  applyVisionOverride,
  parseVisionOverrides,
  selectModels,
  unknownVisionIds,
  toModelConfig,
  writeCachedCatalog,
  type LiveModelInfo,
} from "./catalog.ts";

export {
  OPENDESIGN_API_KEY_ENV,
  OPENDESIGN_BASE_URL,
  OPENDESIGN_MODEL_ENV,
  OPENDESIGN_VISION_MODELS_ENV,
  OPENDESIGN_PROVIDER,
  ROUTER_MODELS,
  ROUTER_MODEL_IDS,
  type RouterChatModel,
} from "./models.ts";

export default async function opendesign(pi: ExtensionAPI): Promise<void> {
  if (process.env.OPENDESIGN_DISABLE?.trim() === "1") {
    console.info("[opendesign] disabled by OPENDESIGN_DISABLE=1");
    return;
  }
  const baseUrl = resolveBaseUrl();
  const requested = process.env[OPENDESIGN_MODEL_ENV];
  const visionIds = parseVisionOverrides(process.env[OPENDESIGN_VISION_MODELS_ENV]);

  const register = (models: readonly RouterChatModel[], source: "live" | "cache" | "fallback"): void => {
    // Both lists are widened: a pin the discovered list lacks resolves from the
    // generated catalog, and skipping the override there would silently drop a
    // capability the user named -- for the one model they pinned.
    const chosen = selectModels(applyVisionOverride(models, visionIds), requested, {
      fallback: applyVisionOverride(ROUTER_MODELS, visionIds),
      // Entitlement is knowable only when a key discovered the list. A keyless
      // start can neither prove nor disprove a pin, so refusing one there would
      // break a session that has no way to check it.
      allowUnlisted: source === "fallback" || !resolveApiKey(),
    });
    // Checked against what actually registered, and on every registration: a
    // refresh can drop the model a stale id names, and a pin narrows the list.
    const unknownVision = unknownVisionIds(chosen, visionIds);
    if (unknownVision.length > 0) {
      console.warn(
        `[opendesign] OPENDESIGN_VISION_MODELS names ids this catalog does not register: ${unknownVision.join(", ")}`,
      );
    }
    pi.registerProvider(OPENDESIGN_PROVIDER, {
      name: "OpenDesign",
      baseUrl,
      apiKey: `$${OPENDESIGN_API_KEY_ENV}`,
      api: "openai-completions",
      headers: { "user-agent": "pi-provider-opendesign" },
      models: chosen,
      // Router keys do not expire; validating login keeps a bad key from
      // surfacing as a 401 on the first request.
      oauth: {
        name: "OpenDesign (API key)",
        login: createKeyLogin(),
        refreshToken: refreshKey,
        getApiKey,
      },
    });
  };

  const timeoutMs = resolveCatalogTimeoutMs();
  const catalog = await loadCatalog({ apiKey: resolveApiKey(), baseUrl, timeoutMs });
  if (catalog.source === "live") {
    console.info(`[opendesign] loaded ${catalog.models.length} models from the router`);
  } else if (catalog.warning) {
    console.warn(`[opendesign] ${catalog.source} catalog (${catalog.warning})`);
  }
  register(catalog.models, catalog.source);

  pi.registerCommand("opendesign-refresh", {
    description: "Refresh the OpenDesign Router model catalog",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      // A refresh can fail at registration (a pin the router no longer offers,
      // for example). Report it and keep the working catalog instead of leaving
      // the command rejected and the session on a stale list.
      try {
        const fresh = await loadCatalog({ apiKey: resolveApiKey(), baseUrl, timeoutMs: resolveCatalogTimeoutMs() });
        register(fresh.models, fresh.source);
        ctx.ui.notify(`OpenDesign catalog refreshed: ${fresh.models.length} models (${fresh.source}).`, "info");
      } catch (error) {
        ctx.ui.notify(`OpenDesign catalog refresh failed: ${(error as Error).message}`, "error");
      }
    },
  });
}
