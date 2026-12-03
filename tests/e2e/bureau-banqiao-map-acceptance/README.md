# Bureau Banqiao Hosted Mock Tile Acceptance

Task ID: `BUREAU-BANQIAO-HOSTED-MOCK-TILE-ACCEPTANCE-20261203`  
Aligned parent task: `BUREAU-OPS-MAP-BANQIAO-TILES-20261123` (locked product PR `#3397`, candidate `aa396bdd794027fffd3ad1abf9170832a98b3e02`, merge `aa33794689146a5c8def95485250dd5c5df73869`)  
Diagnostic baseline: PR `#3571` (`ea8667f7a258aed286ceec65c598ec1adb6f9320`)

## Purpose & Boundaries

This directory and `.github/workflows/bureau-banqiao-map-acceptance.yml` provide the opt-in GitHub-hosted acceptance path for the Banqiao Station (`25.0142, 121.4636`) ↔ New Taipei City Hall (`25.012, 121.4654`) schematic mock-tile case without modifying product source code, deployment workflows, IAM, DNS, Cloud Run services, or parent task state.

- **Opt-in only**: `.github/workflows/bureau-banqiao-map-acceptance.yml` triggers strictly via `workflow_dispatch` (to be invoked by the release controller against an immutable commit/release SHA).
- **Two separated evidence streams**:
  1. `isolated-hosted-mock-tile-acceptance` (`bureau-banqiao-isolated-browser-evidence-<product_sha>`): builds immutable `product_sha` under `NODE_ENV=production` with explicit `NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE=/mock-map-tiles/{z}/{x}/{y}.svg` (required because `apps/ops-console-web/app/callcenter/page.tsx` is a `"use client"` component), starts the production standalone server (`control-plane-web-proxy.mjs` + `server.js`) with `MAP_PROVIDER_MODE=mock`, and runs Playwright against real `/dispatch` (`720×360`) and `/callcenter` (`640×280`) for zooms `3–18`, 4-direction pan, all 22 historically missing tile coordinates (SVG 200), pickup/dropoff/driver markers, schematic vs live map distinction, negative non-coordinate `/mock-map-tiles/labels.svg` (404), and original `/downloads/:kind/:subjectId` rewrite.
  2. `shared-dev-cloud-run-readback` (`bureau-banqiao-shared-dev-readback-evidence-<expected_sha>`): uses existing read-only WIF identity to describe `drts-dev-ops-console-web` and probe `x-drts-candidate-sha`, `/api/map-provider-config`, all 22 historically missing `/mock-map-tiles/*` URLs, `/mock-map-tiles/labels.svg`, and `/downloads/*`. **Fails closed** (exits non-zero while still uploading the redacted gap receipt) whenever authorized identity, matching SHA, or live mock tile configuration (`MAP_PROVIDER_MODE=mock` + mock tile template) is absent.
- **VM policy compliance**: Both `bureau-banqiao-map.acceptance.ts` and `shared-dev-readback.ts` enforce `GITHUB_ACTIONS === "true"` and never start product servers, browsers, preview servers, or containers on the worker VM.

## Release Controller Dispatch Example

```bash
# Same-commit verification after merge to dev or a cut publish/v* snapshot:
gh workflow run bureau-banqiao-map-acceptance.yml \
  --ref dev \
  -f product_sha=<40-char-immutable-product-sha> \
  -f harness_sha=<40-char-immutable-harness-sha> \
  -f run_shared_dev_readback=true \
  -f shared_dev_expected_sha=<40-char-deployed-shared-dev-sha>
```

## Verification Summary (`AI_COLLABORATION_GUIDE.md` §0.7)

| Finding / Acceptance Item                                                                                                                                                                                                                   | Source & Changed Paths                                                                                                                     | Offline Verification Result                                                                                                                                                 | Hosted / External Gate & Remaining Limits                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Immutable `product_sha` + `harness_sha` pinning, `#3397` ancestry (`aa3379468914`), 1,212-tile tree (`c5f862797e6e`), and build-time `NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE=/mock-map-tiles/{z}/{x}/{y}.svg` + runtime `MAP_PROVIDER_MODE=mock` | `.github/workflows/bureau-banqiao-map-acceptance.yml`, `tests/e2e/bureau-banqiao-map-acceptance/banqiao-acceptance-contract.ts`            | Verified offline via `vitest` contract test, YAML parse, `tsc`, `eslint`, `prettier`, and `check-repo-classification.mjs`                                                   | Real GitHub-hosted workflow execution requires release-controller `workflow_dispatch` after independent review and CI                                                                                                      |
| Real Dispatch (`720×360`) & Callcenter (`640×280`) zoom `3–18`, 4-direction pan, 22 historical missing SVG 200 tiles, pickup/dropoff/driver markers, schematic distinction, and `/downloads` route with safe redacted receipt               | `tests/e2e/bureau-banqiao-map-acceptance/bureau-banqiao-map.acceptance.ts`, `tests/e2e/bureau-banqiao-map-acceptance/playwright.config.ts` | Contract, 22-tile computation (2/6/6/8 at z15–18), and sensitive-data redaction gate verified via `vitest`; Playwright browser execution NOT run on worker VM per VM policy | Requires GitHub-hosted Chromium + PostGIS run via `workflow_dispatch`                                                                                                                                                      |
| Separate Cloud Run shared-dev readback with fail-closed gap reporting (no false green when shared-dev runs `MAP_PROVIDER_MODE=external` or lacks WIF identity)                                                                              | `.github/workflows/bureau-banqiao-map-acceptance.yml`, `tests/e2e/bureau-banqiao-map-acceptance/shared-dev-readback.ts`                    | Fail-closed evaluator verified for missing identity, `external` mode, and configured `mock` mode via `vitest`                                                               | Shared-dev currently runs `MAP_PROVIDER_MODE=external` without `NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE`; parent task `BUREAU-OPS-MAP-BANQIAO-TILES-20261123` acceptance remains pending actual hosted run/job/artifact evidence |
