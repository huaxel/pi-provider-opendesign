/**
 * `/login opendesign` support.
 *
 * Router keys are opaque, non-expiring strings, so they are carried as
 * non-expiring OAuth credentials: Pi stores one credential per provider, and
 * this is the only way to validate a pasted key during login instead of
 * discovering it is wrong on the first request.
 *
 * The API-key registration stays in place next to this flow: it keeps the env
 * var working for CI and gives users who prefer Pi's plain prompt a choice.
 */
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";

import { fetchLiveCatalog, mergeCatalog, resolveBaseUrl, type LiveModelInfo } from "./catalog.ts";

/** Router keys do not expire; a far-future date stops Pi from refreshing. */
export const KEY_NEVER_EXPIRES = Date.now() + 10 * 365 * 24 * 60 * 60 * 1000;

export interface LoginDeps {
  /** Fetch the catalog for a candidate key. Defaults to the router's /v1/models. */
  fetchCatalog?: (apiKey: string, signal?: AbortSignal) => Promise<LiveModelInfo[]>;
}

export function createKeyLogin(deps: LoginDeps = {}) {
  const fetchCatalog =
    deps.fetchCatalog ??
    ((apiKey: string, signal?: AbortSignal) => fetchLiveCatalog({ apiKey, baseUrl: resolveBaseUrl(), signal }));

  return async function login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
    callbacks.onProgress?.("Create a router key at https://router.open-design.ai/, then paste it here.");
    const key = (
      await callbacks.onPrompt({
        message: "OpenDesign Router API key:",
        placeholder: "paste your router API key",
      })
    ).trim();
    if (!key) throw new Error("No API key entered");

    callbacks.onProgress?.("Validating key against the router…");
    let models: LiveModelInfo[];
    try {
      models = await fetchCatalog(key, callbacks.signal);
    } catch (error) {
      throw new Error(`Key validation failed: ${(error as Error).message}`);
    }
    if (models.length === 0) throw new Error("Key validation failed: the router returned no models");
    // Count what the provider will actually register, not every entry the router lists.
    const chatModels = mergeCatalog(models).length;
    callbacks.onProgress?.(
      chatModels > 0
        ? `Key accepted: ${chatModels} chat models available.`
        : "Key accepted, but the router listed no chat models.",
    );

    return { access: key, refresh: key, expires: KEY_NEVER_EXPIRES };
  };
}

/** Keys never rotate, so the refresh hook returns the stored credential. */
export async function refreshKey(credentials: OAuthCredentials): Promise<OAuthCredentials> {
  return credentials;
}

/** Requests use the stored key as the bearer token. */
export function getApiKey(credentials: OAuthCredentials): string {
  if (typeof credentials.access !== "string" || !credentials.access) {
    throw new Error("OpenDesign credential has no API key; run /login opendesign again");
  }
  return credentials.access;
}
