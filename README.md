# pi-provider-opendesign

[![CI](https://github.com/huaxel/pi-provider-opendesign/actions/workflows/ci.yml/badge.svg)](https://github.com/huaxel/pi-provider-opendesign/actions/workflows/ci.yml)

OpenDesign Router provider for Pi. Registers https://amr-link.open-design.ai/v1 as an
OpenAI-compatible provider, discovers the models your key can call, and exposes an API-key `/login`
flow.

## Model discovery

At load the provider calls the router's `GET /v1/models`, which reports the authoritative limits:
context window, completion cap, input modalities, and whether the model reasons. That matters,
because the router's marketing pages overstate limits: they advertise a 393K completion cap for
`deepseek-v4.1-flash` while the API enforces 128K, and 1.05M context where the API reports 1,048,000.

Resolution order:

1. **Live** `GET /v1/models` with the stored or environment key.
2. **Snapshot** of the last successful discovery, written to `opendesign-models.json` in the Pi agent
   directory (so an offline start still lists the right models).
3. **Generated catalog** in `models.ts`, from the router's public model pages.

Prices are the exception: `/v1/models` carries no numeric price, so per-1M rates always come from the
generated catalog. An id the catalog has not seen yet borrows the price of the single sibling in its
version family (`muse-ember-1.1` takes `muse-ember-1.0`'s rates); a family with several versions, or an
id with no sibling, reports zero cost and a `price unknown` label rather than a guessed rate. Non-chat
entries (e.g. the `magi-2` video generator) are not registered.

`/opendesign-refresh` re-runs discovery mid-session.

### Generated catalog

```sh
npm run refresh-models   # rewrite models.ts from router.open-design.ai/models/
npm run check-models     # exit 1 when models.ts is stale
```

The script refuses to write a catalog that lost most models or contains duplicate ids, so a markup
change on the site fails loudly instead of shipping an empty provider. The catalog supplies names,
prices, and the offline model list; its token limits are advisory because live discovery overrides
them. Parsing lives in `scripts/lib/catalog-parse.mjs` and is fixture-tested, so a page that loses its
price block or limits is rejected rather than half-parsed.

## Install

```sh
pi install git:github.com/huaxel/pi-provider-opendesign
```

Update later with `pi update --extensions`, then `/reload` in Pi.

Developing on a checkout instead:

```sh
pi install /path/to/pi-provider-opendesign
```

In a home-manager managed Pi setup, put that local path in `pi/agent/settings.local.json` and run
`just pi-settings-merge`; local paths are stripped from the committed settings file on purpose, so they
only survive a pull that way.

## Authenticate

```text
/login opendesign
```

Pi offers two entries: **OpenDesign (API key)** validates the pasted key against `GET /v1/models`
before storing it, so a wrong or revoked key fails at login instead of on your first request; the plain
API-key entry stores it unvalidated. Either way the key lands in `auth.json`, takes precedence over the
environment, and powers startup discovery.

`OPENDESIGN_API_KEY` works too, for CI or a shell-only session:

```sh
OPENDESIGN_API_KEY=sk-... pi --model opendesign/deepseek-v4.1-flash
```

`pi auth` subcommands (`login`, `check`, `print-api-key`) do not load extension providers, so use
`/login` inside Pi for this provider.

## Environment

| Variable | Effect |
| --- | --- |
| `OPENDESIGN_API_KEY` | API key for inference and discovery |
| `OPENDESIGN_MODEL` | Register one model id instead of the discovered catalog |
| `OPENDESIGN_BASE_URL` | Point at another router or a proxy |
| `OPENDESIGN_MODELS_CACHE` | Override the snapshot path |
| `OPENDESIGN_CATALOG_TIMEOUT_MS` | Discovery timeout, clamped to 500-30000 ms (default 5000) |
| `OPENDESIGN_DISABLE` | `1` skips registration entirely |

`OPENDESIGN_MODEL` accepts any id from the generated catalog even when live discovery omits it,
because an explicit pin outranks catalog filtering. An unknown id fails at startup with the valid
list, so a typo cannot silently select a different model.

## Checks

```sh
npm run check            # tsc --noEmit && node --test && npm run smoke
npm run smoke            # load the extension through the real Pi CLI
```

`test/catalog.test.ts` covers the merge rules (live limits over marketing limits, completion caps
clamped to the context window, disabled and non-chat entries dropped, family pricing, `price unknown`
labelling), the cache round-trip, the timeout clamp, and the live → cache → catalog fallback chain with
a stubbed fetch. `test/auth.test.ts` covers login validation, its failure modes, and the credential
helpers. `test/parse.test.ts` covers the scraper against page fixtures: official-list and discounted
pages, missing price or limit blocks, non-chat pages, and the catalog index. `test/provider.test.ts`
covers both auth surfaces, the refresh command, and pinning.

`test/smoke.mjs` is the end-to-end check: it writes a throwaway agent directory that lists `index.ts`
as an extension, runs the real `pi --list-models`, and asserts that every id in `models.ts` registers,
that `OPENDESIGN_MODEL` pins one model, and that `OPENDESIGN_DISABLE=1` registers nothing. Discovery is
pointed at a closed local port, so it exercises the fallback path without a network or a credential
(`--list-models` only shows providers that have a key, which a dummy one supplies).
