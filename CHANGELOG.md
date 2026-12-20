# Changelog

## 0.1.0

First cut, unpublished.

- Live limits no longer borrow the marketing figures: a completion cap the router omits falls back to
  16,384 and an unstated window to the catalog's value or 32,768, so a model the catalog has never seen
  is registered instead of dropped. Previously a missing cap produced either the overstated 393K or a
  silently missing model.
- Cache-write prices now take the router rate like every other price; 12 discounted models had shipped
  the list rate, up to 5.3% high (the router rate is 5% below list).
- A snapshot is bound to its base URL and a hash prefix of the key that wrote it, and is used on a start
  before `/login` too. Another account's snapshot is no longer reused.
- A keyless start that finds a snapshot no longer treats it as proof of entitlement: a pin the snapshot
  lacks used to throw before registration, leaving the extension unloaded with no `/opendesign-refresh`
  to recover. The snapshot binding also ignores trailing slashes, so one endpoint is not two.
- `refresh-models.mjs` refuses to drop an id the existing catalog has, and fails loudly when the
  existing catalog cannot be read (a renderer change used to disable that guard silently), so a page that stops parsing
  cannot shrink the catalog while the drift check stays green.
- `refresh-models.mjs` bounds each page request at 30 seconds, so an unresponsive host fails the weekly
  catalog job instead of stalling it until the runner limit.
- `/opendesign-refresh` reports a registration failure and keeps the working catalog instead of leaving
  the command rejected.
- `npm run coverage` reports V8 coverage with floors (100% lines, 90% branches) enforced on Node 24.x in
  CI, the runner where strip-types mapping is exact; the same tests report ~99% lines on 22.19, which is
  why the floor cannot live there. Measuring it found three untested paths — a router answering with no usable
  models, the disable switch, and a login that can only reach non-chat models — and one unreachable
  `try/catch` that Pi's own credential reader had already made redundant.
- `OPENDESIGN_VISION_MODELS` widens a model's input modalities to what you have verified. Measured on
  the live router: four of the six models `/v1/models` labels text-only read a two-colour image
  correctly, while the other two answer "cannot-see" with and without one. Neither the API nor the
  model pages can be trusted on vision, and advertising images for a blind model is not free, so the
  override is per id and opt-in.
- `npm run check-tarball` now also runs `pi install npm:<name>@file:<tarball>` and requires the installed
  copy to register the catalog, so the path a user takes after `npm publish` is proven before publishing.
- Verified end to end through Pi: without the override Pi replaces the image with
  `"(image omitted: model does not support images)"` (`downgradeUnsupportedImages`), so `glm-5.4` answers
  `cannot-see`; with it the same turn answers `red,blue`. A blind model given the override answers
  `cannot-see` instead of inventing a description.
- Fixed after an independent review of the vision override: a pin resolved from the generated catalog
  bypassed the override (the user's verified model silently lost images while a warning claimed the id
  was unknown), the unknown-id warning fired only at startup so a refresh could drop the model silently,
  and the artifact gate compared only model counts so a different package with the same count would have
  passed. The gate also gained child-process timeouts and now keeps npm's final output line.
- `test/workflow.test.ts` asserts the publish workflow's invariants (tags only, pinned actions, no
  dependency install in the token job, tag matches the manifest, republish guard, post-publish poll) so a
  one-line regression cannot reintroduce a hole.
- `publish.yml` lost `workflow_dispatch` (a manual run could publish an arbitrary branch's version),
  no longer installs dependencies in the job that mints the npm token, and refuses a tag that does not
  match `package.json`.
- Registers the OpenDesign Router (`https://amr-link.open-design.ai/v1`) as an OpenAI-compatible
  provider with an API-key `/login`.
- Discovers the catalog from `GET /v1/models` at load, so limits match what the API enforces. The
  marketing pages overstate them: `deepseek-v4.1-flash` is advertised with 1.05M context and a 393K
  completion cap, while the API reports 1,048,000 and 128,000.
- Falls back to a last-good snapshot in the agent directory, then to the generated `models.ts` catalog,
  so an offline or unauthenticated start still lists models.
- Per-1M prices come from the generated catalog, matched by id, then by an unambiguous version-family
  sibling; otherwise the model reports zero cost with a `price unknown` label.
- Validating login: the `OpenDesign (API key)` entry checks the pasted key against `/v1/models` before
  storing it.
- `/opendesign-refresh` re-runs discovery mid-session.
- `/opendesign-refresh` is now tested by running its handler: live re-registration, the snapshot
  fallback after a failed refresh, the shipped catalog when there is no snapshot, and the idle wait.
  The README previously claimed this coverage while the test only asserted the command existed.
- Snapshots are written atomically (temp file plus rename in the same directory), so concurrent
  sessions, a full disk, or a killed process cannot leave a half-written file that later reads as no
  snapshot at all.
- The snapshot now records `savedAt`; a stale one (over a week) is still used but reported with its age,
  and the older bare-array format is read as age unknown. `401`/`403` during discovery now ends with the
  remedy (`run /login opendesign`) instead of reading like a network fault.
- `OPENDESIGN_MODEL` refuses a pin the router does not offer when the live or cached catalog is in use,
  because `/v1/models` is the entitled set and unlisted ids answer `403 tier_model_not_entitled`.
- Drops non-chat entries such as the `magi-2` video generator, and clamps a completion cap that exceeds
  the context window.
- Environment: `OPENDESIGN_API_KEY`, `OPENDESIGN_MODEL`, `OPENDESIGN_BASE_URL`,
  `OPENDESIGN_MODELS_CACHE`, `OPENDESIGN_CATALOG_TIMEOUT_MS`, `OPENDESIGN_DISABLE`.
- `scripts/refresh-models.mjs` regenerates `models.ts` from the public model pages and refuses to write
  a catalog that lost most models or contains duplicate ids; `--check` fails on drift. Its parser lives
  in `scripts/lib/catalog-parse.mjs` and is fixture-tested: a page missing a price or limit block is
  rejected instead of half-parsed.
- A hanging router is proven bounded: discovery rejects near the timeout and startup falls back
  instead of waiting.
- `scripts/verify-tarball.mjs` packs the artifact, extracts it, and loads that copy through the real
  CLI, so a `files` entry that drops a module fails in CI rather than after an install.
- `.github/workflows/publish.yml` publishes on a `v*.*.*` tag only: it verifies, refuses to republish an
  existing version, exchanges a GitHub OIDC token for an npm token, and polls the registry until the
  artifact is downloadable.
- `test/smoke.mjs` loads the extension through the real Pi CLI in a throwaway agent directory against
  a fake router: live discovery (dropping a video model), reuse of the cached snapshot after the
  router disappears, the generated-catalog fallback, `OPENDESIGN_MODEL` pinning, and
  `OPENDESIGN_DISABLE=1`. It runs as part of `npm run check` and in CI.
- CI: typecheck and tests on the Node floor, LTS, and current; the catalog drift check runs weekly.
