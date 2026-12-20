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
   directory. It is used whenever the router cannot answer, including a start before `/login`, so an
   offline or unauthenticated start still shows the real limits.
3. **Generated catalog** in `models.ts`, from the router's public model pages.

The completion cap is never taken from the marketing page — that page advertises 393K for a model that
answers 128K, and Pi sends the cap as `max_tokens` on every request. An omitted cap falls back to Pi's
own 16,384. An omitted *window* does use the catalog's figure when the catalog knows the model, because
the page figure tracked the API within 0.2% in every case observed and a 32,768 default would shrink a
million-token model to a thirtieth of its capacity; a model the catalog does not know gets 32,768.

Prices are the exception: `/v1/models` carries no numeric price, so per-1M rates always come from the
generated catalog. An id the catalog has not seen yet borrows the price of the single sibling in its
version family (`muse-ember-1.1` takes `muse-ember-1.0`'s rates); a family with several versions, or an
id with no sibling, reports zero cost and a `price unknown` label rather than a guessed rate. Non-chat
entries (e.g. the `magi-2` video generator) are not registered.

The snapshot records when it was written, the base URL it came from, and a hash prefix of the key that
produced it (never the key itself). The base URL is compared with trailing slashes stripped, so
`https://host/v1/` and `https://host/v1` are the same endpoint for both the request and the snapshot.
With a key, a snapshot from another key is ignored, so one account's entitled list is not served to
another. Without a key there is no identity to compare, so a start before `/login` uses whatever
snapshot matches the base URL — that is the one case where a foreign list can be shown, and the warning
names the snapshot's age. Rotating a key also discards the old snapshot until the next discovery
succeeds; discovery runs at every start, so that costs one request. A snapshot older than a week is
still used (it beats the marketing figures) but the startup warning reports its age, and a snapshot in
the older bare-array format is reported as having an unknown age. Discovery failures that are really
auth failures (`401`/`403`) name the remedy: run `/login opendesign`.

`/opendesign-refresh` re-runs discovery mid-session. The snapshot still records what the router
answered — that is a discovery result, not a registration result — so a failed refresh leaves a fresh
snapshot and an unchanged in-memory catalog. If the fresh catalog cannot be registered (for example a
pinned model the router no longer offers), it reports the failure and keeps the working
catalog instead of leaving the session without a provider.

### Vision metadata is not trustworthy

`/v1/models` reports `input_modalities`, and the model pages report modalities too, but neither is a
reliable statement about vision. Measured on 2026-12-20 with a two-colour 4x1 PNG and a "say cannot-see"
escape: four of the six models the API labels text-only read the image correctly (`glm-5.4`,
`deepseek-v4-flash`, `deepseek-v4.1-flash-eco`, `deepseek-v4.1-flash-eco-1214`), while `deepseek-v4-pro`
and `minimax-m4` answered "cannot-see" — and the same two answered "cannot-see" with no image attached,
so they were not bluffing.

Believing the API hides a working capability; disbelieving it would let a blind model accept an image and
answer from the prompt alone. So the default stays the API's claim and the override is explicit:

```sh
OPENDESIGN_VISION_MODELS="glm-5.4,deepseek-v4-flash" pi
```

That adds `image` to those models' input without touching any other, and an id the catalog does not
register is reported on every registration — at startup and after `/opendesign-refresh`, where a retired
model would otherwise stop being widened without a word. A pinned run registers one model, so the
override only widens that one. Verify a model yourself before adding it: attach an
image whose answer you know and ask for it.

What the override changes is Pi's request shaping, not the router's: for a model declared text-only Pi
replaces every image block with `"(image omitted: model does not support images)"`
(`pi-ai/dist/api/transform-messages.js`, `downgradeUnsupportedImages`), so the model is told it cannot
see the picture. Measured end to end through this provider with a 4x1 red|blue PNG: `glm-5.4` answered
`cannot-see` without the override and `red,blue` with it. Forcing the override onto `deepseek-v4-pro`,
which is genuinely blind, produced `cannot-see` rather than an invented answer.

### Generated catalog

```sh
npm run refresh-models   # rewrite models.ts from router.open-design.ai/models/
npm run check-models     # exit 1 when models.ts is stale
```

The script refuses to write a catalog that lost most models, contains duplicate ids, or drops an id the
existing `models.ts` already has — the last one matters because a page that stops parsing looks exactly
like a deleted model, and the weekly drift check would then agree with the shrunken file. Removing a
model has to be a deliberate edit. The catalog supplies names,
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

One upstream limitation: Pi runs the validating prompt as an ordinary text field, so the key is visible
while you paste it, unlike the plain entry's masked input. If that matters to you, use the plain entry
and let the first request or `/opendesign-refresh` do the validating.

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
| `OPENDESIGN_VISION_MODELS` | Ids to treat as image-capable, comma or space separated |
| `OPENDESIGN_DISABLE` | `1` skips registration entirely |

`OPENDESIGN_MODEL` pins one model. With a key and a live or cached catalog, an id the router does not
list is refused at startup: `/v1/models` is the entitled set, and other ids answer
`403 tier_model_not_entitled` (for example `gpt-6.3-astra` on the current plan). Without a key —
`/login` not done, no `OPENDESIGN_API_KEY` — entitlement cannot be checked at all, so a pin resolves
from the generated catalog even when a snapshot is present, and the session still starts. An unknown id
always fails with the valid list, so a typo cannot silently select a different model.

## Checks

```sh
npm run check            # tsc --noEmit && node --test && npm run smoke
npm run smoke            # load the extension through the real Pi CLI
npm run check-tarball    # pack, extract, load it, then install it through Pi's npm path
npm run coverage         # c8-free V8 coverage with the CI floors (100% lines, 90% branches)
```

Coverage is reported by Node itself. V8 maps `--experimental-strip-types` slightly differently per Node
version — the same tests report 100% of lines on 24 and about 99% on 22.19 — so the floors are enforced
on the runner whose mapping is exact (24.x), not on the oldest one.

`test/catalog.test.ts` covers the merge rules (router limits only, conservative defaults for a field the
router omits, caps clamped to the window, disabled and non-chat entries dropped, family pricing,
`price unknown` labelling), the bearer request and a trailing-slash base URL, snapshot ages, binding
and atomic writes, the cache round-trip, the timeout clamp, and the live → cache → catalog chain with a
stubbed fetch. `test/auth.test.ts` covers login validation, its failure modes, and the credential
helpers. `test/parse.test.ts` covers the scraper against page fixtures: official-list and discounted
pages, missing price or limit blocks, non-chat pages, and the catalog index. `test/provider.test.ts`
covers both auth surfaces, pinning, and `/opendesign-refresh` by running its handler the way Pi does:
a live refresh re-registers the router's list, a failure re-registers from the snapshot, with no
snapshot it re-registers the shipped catalog, and a refresh that cannot register reports the error and
keeps the working catalog — waiting for idle first, and reporting the source.

`scripts/verify-tarball.mjs` is the artifact gate. It packs, extracts, asserts the ten files that must
ship, walks every relative import, matches the CHANGELOG to the version, loads the extracted copy through
the real CLI, and finally runs `pi install npm:<name>@file:<tarball>` — the same install path the user
takes after `npm publish`, with the registry excluded — requiring the installed copy to register the same
models. A broken `pi` manifest or a `files` mistake therefore fails before the irreversible publish.

`test/workflow.test.ts` holds the publish workflow to its own rules: tags only, every action pinned to a
commit, no dependency install in the job that mints the npm token, and a tag that must match the
manifest. Each assertion is a property someone could otherwise remove in one line.

`test/smoke.mjs` is the end-to-end check. It writes a throwaway agent directory that lists `index.ts`
as an extension and runs the real `pi --list-models` against a fake router on `127.0.0.1`:

1. **live** — serves four `/v1/models` entries (known, family-priced, unknown, and a video model), and
   asserts the three chat models register while the video model is dropped
2. **cache** — with the router closed, asserts the snapshot written by the first run is reused
3. **fallback** — snapshot removed and the port closed, asserts every id in `models.ts` registers
4. **pinning and disable** — `OPENDESIGN_MODEL` registers one model, `OPENDESIGN_DISABLE=1` registers none

No network and no real key are involved; a dummy `OPENDESIGN_API_KEY` exists only because
`--list-models` hides providers without a credential.

`scripts/verify-tarball.mjs` packs what npm would publish, extracts it, and checks the artifact holds
together on its own: every file the extension imports is present, the newest `CHANGELOG.md` heading
matches the version, and the extracted copy registers the whole catalog through the real CLI. CI runs
it on one matrix entry; the publish workflow runs it again before any tag can ship.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `/model` does not list `opendesign` | No credential yet (`pi` hides credential-less providers): run `/login opendesign`, or export `OPENDESIGN_API_KEY`. |
| Provider missing right after `/reload` | The extension failed to load; the error names the reason. A refused `OPENDESIGN_MODEL` is the usual one. |
| `403 tier_model_not_entitled` on first request | The key is not entitled to that model. `/v1/models` is the entitled set; pick a model it lists. |
| Startup warning `fallback catalog (…)` | Discovery failed, so the shipped catalog is in use. `HTTP 401`/`403` means the key: run `/login opendesign`. |
| Startup warning `cache catalog (…; snapshot 30 days old)` | The router was unreachable and an old snapshot was reused. `/opendesign-refresh` once it is reachable. |
| `node --experimental-strip-types: unknown` | Node older than 22.19; the package requires 22.19+ (see `engines`). |

## Releasing

Tags publish; nothing else does.

1. Bump `version` in `package.json` and add the matching `CHANGELOG.md` heading.
2. `npm run check && npm run check-tarball`.
3. `git tag v0.1.0 && git push origin v0.1.0` — `.github/workflows/publish.yml` verifies, refuses to
   republish an existing version, and publishes with provenance through npm trusted publishing
   (no stored token).

Trusted publishing requires a first publish that exists on the registry, so the very first version goes
out by hand (`npm publish --access public`), with the trusted publisher then configured on npmjs.com for
this repository and `publish.yml`.

Before the first publish, `npm publish --dry-run --access public` needs no credentials and prints what
would be uploaded — the same ten files the artifact gate checks, 23 kB, tag `latest`, public access.

After that first hand-publish, verify it the way a user would — the registry lookup, then a clean agent
directory installing from the registry rather than a local path:

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://registry.npmjs.org/@juanbenjumea%2Fpi-provider-opendesign/0.1.0
PI_CODING_AGENT_DIR=$(mktemp -d) pi install npm:@juanbenjumea/pi-provider-opendesign@0.1.0
PI_CODING_AGENT_DIR=… OPENDESIGN_API_KEY=… pi --no-session --list-models | grep -c '^opendesign '
```

The first should print `200`; the install should report the package; the last should print `18` with the
key this machine uses, or `60` without one.

There is no `workflow_dispatch`: a manual run could publish whatever version an arbitrary branch
carries. The verify job also refuses a tag whose name does not match `package.json` (`v0.2.0` must
carry `0.2.0`), and the publish job installs no dependencies — the only job that can mint an npm token
does not run third-party install scripts.
