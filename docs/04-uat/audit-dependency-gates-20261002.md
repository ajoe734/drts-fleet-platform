# UAT: Audit Dependency Gates (2026-10-02)

## Overview

This document serves as evidence and documentation for the dependency audit gate added on 2026-10-02.

[Current Status (2026-12-23)](#current-status-2026-12-23) describes the gate and its exceptions today. The sections marked "historical" are kept as evidence for the 2026-10-02 candidate.

## Actionable Production Dependency Security Gate

We have added an actionable production dependency security gate that runs in our CI pipelines (`.github/workflows/ci.yml` and `.github/workflows/ci-integ.yml`) as part of the primary branch protection checks.
It executes `pnpm audit --prod` and processes the results.

### Runtime-Reachability Distinction

Not all vulnerabilities reported by `pnpm audit` constitute active runtime vulnerabilities for deployed containers:

- **Build/Tooling Dependencies**: Vulnerabilities in packages used exclusively for bundling, compilation, or static analysis (e.g., Babel, Expo CLI, Metro) are generally not exposed to production traffic. They are not active runtime vulnerabilities.
- **Mobile Dependencies**: Dependencies used in the React Native mobile app (`apps/driver-app`) are compiled into static binaries or client-side bundles and are not subject to server-side exploits.
- **Windows-only transitive dependencies**: Code paths only executed on Windows or via development binaries are not reachable in our production Linux container deployments.

When one of these has no usable fix, it can be accepted through an explicitly documented, expiry-bound exception in the `tools/ci/dependency-security-exceptions.json` file. That file has been empty since 2026-12-23.

### Expiry-Bound Exception Mechanism

In cases where a dependency has a vulnerability but no patch is available (e.g. upstream maintainer delay, or transitive dependency blocked by a direct dependency constraint) or it is strictly not reachable at runtime (build/mobile tools), we allow documenting an explicit, expiry-bound exception.
These exceptions are recorded in `tools/ci/dependency-security-exceptions.json`. Each exception must have an `expires_at` timestamp. The CI script will fail if an exception has passed its expiry date. This ensures we follow up on unpatched vulnerabilities without blocking daily deployments indefinitely.

### Deepmerge Patch Verification

`patches/deepmerge@4.3.1.patch` is a local fix for prototype poisoning; npm still publishes only the unfixed 4.3.1. Every run of `tools/ci/dependency_security.py` starts by checking the reviewed patch hash, its binding in `package.json` and `pnpm-lock.yaml`, and the files that both mobile apps actually resolve. The run fails if any of these differ, whether or not an exception for deepmerge exists. The gate therefore needs installed dependencies; both workflows run `pnpm install --frozen-lockfile` first.

If advisory 1243505 is ever listed as an exception again, the entry must also name module `deepmerge`, version `4.3.1` only, and `verified_patch: deepmerge-4.3.1-prototype-poisoning`.

## Current Status (2026-12-23)

Recorded for DEV-FIX-CAE85036082C364D against dev `6c625edf0b0a545d42ae94c4bdb2b144a553e4ca`.

- `pnpm audit --prod` reports no advisories.
- `tools/ci/dependency-security-exceptions.json` is `[]`. No exception is retained or added, so none is waiting to expire.

### Gate Failure of 2026-12-22

Run 51170657025, job 158040624679 (dev `67c537cf42a5fb4d0ad380c8b47cfb4655b6399c`) exited 1 at 2026-12-22T21:12:30Z. The cause was six new advisories, published between 18:47Z and 18:51Z that day, each reported as `No exception found`. It was not an audit service error or a version or path mismatch, and the same log shows that deepmerge patch verification passed.

| Advisory | Severity | GHSA                | Package  | Locked version | Fixed in |
| :------- | :------- | :------------------ | :------- | :------------- | :------- |
| 1254456  | high     | GHSA-42h4-gpjh-8xhf | domutils | 4.0.2, 3.2.2   | 4.1.0    |
| 1254457  | moderate | GHSA-qx47-vpjg-465w | domutils | 4.0.2, 3.2.2   | 4.1.0    |
| 1254458  | moderate | GHSA-f3vc-4w2g-4762 | domutils | 4.0.2, 3.2.2   | 4.1.0    |
| 1254459  | moderate | GHSA-5pwf-qwq7-cwxj | domutils | 4.0.2, 3.2.2   | 4.1.0    |
| 1254460  | moderate | GHSA-pvqx-4ghw-x6gp | domutils | 4.0.2, 3.2.2   | 4.1.0    |
| 1254461  | low      | GHSA-fchq-xxfc-3c5m | hono     | 4.13.16        | 4.13.26  |

Paths:

- domutils 4.0.2: `apps__api>openclaw>linkedom>css-select>domutils`
- domutils 3.2.2: `apps__api>openclaw>linkedom>htmlparser2>domutils`
- hono 4.13.16: `apps__api>openclaw>@modelcontextprotocol/sdk>hono`

All six had a fix, so none was excepted. #4345 upgraded domutils to 4.1.2 and hono to 4.13.28. That upgrade also covers domutils 1254538 (high, GHSA-67qx-9g9r-35qr), which later audits reported but this job's log does not list.

### Disposition of the 24 Former Exceptions

These are the 24 entries at `67c537cf4`, all expiring 2027-01-01T00:00:00Z. "Locked" is the version `pnpm-lock.yaml` resolves on the listed path at `67c537cf4`, then at `6c625edf0`. #4331 removed 14, #4350 removed 8 and #4356 removed 2.

| Advisory | GHSA                | Package                   | Excepted version | Path | Fixed in                     | Locked                         | Disposition                                                         | PR    |
| :------- | :------------------ | :------------------------ | :--------------- | :--- | :--------------------------- | :----------------------------- | :------------------------------------------------------------------ | :---- |
| 1117015  | GHSA-qx2v-qp2m-jg93 | postcss                   | 8.4.49           | P1   | 8.5.10                       | 8.4.49 → 8.5.28                | Upgraded in #4346                                                   | #4350 |
| 1119441  | GHSA-w5hq-g745-h8pq | uuid                      | 8.3.2            | P2   | 11.1.1                       | 8.3.2 → 11.1.1                 | Upgraded in #4346                                                   | #4350 |
| 1119441  | GHSA-w5hq-g745-h8pq | uuid                      | 7.0.3            | P3   | 11.1.1                       | 7.0.3 → 11.1.1                 | Upgraded in #4346                                                   | #4350 |
| 1120422  | GHSA-w7jw-789q-3m8p | shell-quote               | 1.8.3            | P4   | 1.8.4                        | 1.8.3 → 1.12.0                 | Upgraded in #4346                                                   | #4350 |
| 1123260  | GHSA-96hv-2xvq-fx4p | ws                        | 7.5.10           | P5   | 7.5.11                       | 7.5.14 → 7.5.14                | Already fixed                                                       | #4331 |
| 1123261  | GHSA-96hv-2xvq-fx4p | ws                        | 6.2.3            | P6   | 6.2.4                        | 6.2.7 → 6.2.7                  | Already fixed                                                       | #4331 |
| 1123492  | GHSA-f38q-mgvj-vph7 | protobufjs                | 7.6.2            | P7   | 7.6.3                        | 7.6.6 → 7.6.6                  | Already fixed                                                       | #4331 |
| 1123528  | GHSA-4x5r-pxfx-6jf8 | @babel/core               | 7.29.0           | P8   | 7.29.6                       | 7.29.0 → 7.29.7                | Upgraded in #4346                                                   | #4350 |
| 1123944  | GHSA-395f-4hp3-45gv | shell-quote               | 1.8.3            | P4   | 1.9.0                        | 1.8.3 → 1.12.0                 | Upgraded in #4346                                                   | #4350 |
| 1123964  | GHSA-j3f2-48v5-ccww | protobufjs                | 7.6.2            | P7   | 7.6.5                        | 7.6.6 → 7.6.6                  | Already fixed                                                       | #4331 |
| 1123976  | GHSA-v422-hmwv-36x6 | body-parser               | 2.2.2            | P9   | 2.3.0                        | 2.4.0 → 2.4.0                  | Already fixed                                                       | #4331 |
| 1124252  | GHSA-6g55-p6wh-862q | postcss                   | 8.4.49           | P1   | 8.5.12                       | 8.4.49 → 8.5.28                | Upgraded in #4346                                                   | #4350 |
| 1130709  | GHSA-fxqj-rqcc-2cmp | postcss                   | 8.4.49           | P1   | 8.5.23                       | 8.4.49 → 8.5.28                | Upgraded in #4346                                                   | #4350 |
| 1139322  | GHSA-frvp-7c67-39w9 | @hono/node-server         | 1.19.14          | P10  | 1.19.15 (1.x), 2.0.5 (2.x)   | 2.1.6 → 2.1.6                  | Already fixed                                                       | #4331 |
| 1139510  | GHSA-r28c-9q8g-f849 | postcss                   | 8.4.49           | P1   | 8.5.18                       | 8.4.49 → 8.5.28                | Upgraded in #4346                                                   | #4350 |
| 1147955  | GHSA-vcc3-ghjq-m6fr | decode-uri-component      | 0.2.2            | P11  | 0.5.0                        | 0.5.1 → 0.5.1                  | Already fixed                                                       | #4331 |
| 1239765  | GHSA-5p2g-fcmc-qvqq | image-size                | 1.2.1            | P12  | 2.0.3                        | 1.2.1 → not locked             | Dependency dropped with metro 0.83.8                                | #4356 |
| 1239766  | GHSA-w3rx-r6r6-pgpr | image-size                | 1.2.1            | P12  | 2.0.3                        | 1.2.1 → not locked             | Dependency dropped with metro 0.83.8                                | #4356 |
| 1240992  | GHSA-vfj7-8cjw-p6xm | braces                    | 3.0.3            | P13  | None                         | 3.0.3 → 3.0.3                  | Advisory withdrawn 2026-10-23                                       | #4331 |
| 1241339  | GHSA-6qxp-vccf-f47h | @modelcontextprotocol/sdk | 1.30.0           | P14  | 1.31.0                       | 1.32.1 → 1.32.1                | Already fixed                                                       | #4331 |
| 1243505  | GHSA-gcqx-w48m-w2h4 | deepmerge                 | 4.3.1            | P15  | None                         | 4.3.1 → 4.3.1, patched locally | Advisory withdrawn 2026-11-16; patch kept and verified on every run | #4331 |
| 1244012  | Unknown             | minimatch                 | 10.2.6           | P16  | 11.x (exact version unknown) | 11.0.10 → 11.0.10              | No longer reported                                                  | #4331 |
| 1244012  | Unknown             | minimatch                 | 9.0.9            | P17  | 11.x (exact version unknown) | 11.0.10 → 11.0.10              | No longer reported                                                  | #4331 |
| 1244012  | Unknown             | minimatch                 | 5.1.9            | P18  | 11.x (exact version unknown) | 5.1.9 → 5.1.9                  | No longer reported                                                  | #4331 |
| 1244012  | Unknown             | minimatch                 | 3.1.5            | P19  | 11.x (exact version unknown) | 11.0.10 → 11.0.10              | No longer reported                                                  | #4331 |
| 1244013  | GHSA-3g3m-2fjr-6pw4 | glob                      | 13.0.6           | P20  | 13.0.7 (13.x), 14.0.2 (14.x) | 14.0.6 → 14.0.6                | Already fixed                                                       | #4331 |
| 1244623  | GHSA-g3hv-75wg-m249 | minimatch                 | 10.2.6           | P16  | 11.0.1                       | 11.0.10 → 11.0.10              | Already fixed                                                       | #4331 |
| 1244623  | GHSA-g3hv-75wg-m249 | minimatch                 | 9.0.9            | P17  | 11.0.1                       | 11.0.10 → 11.0.10              | Already fixed                                                       | #4331 |
| 1247710  | GHSA-fc5q-39xc-vjpf | picomatch                 | 2.3.2            | P21  | None                         | 2.3.2 → 2.3.2                  | Advisory withdrawn 2026-11-18                                       | #4331 |
| 1247710  | GHSA-fc5q-39xc-vjpf | picomatch                 | 4.0.7            | P22  | None                         | 4.0.7 → 4.0.7                  | Advisory withdrawn 2026-11-18                                       | #4331 |

Advisories with more than one version take one row per version, so 24 advisories fill 30 rows.

1244012 is the only entry whose GHSA number is unknown. None of the saved audit reports checked for this record contains it; the 11.x fix comes from the text of the exception itself. #4331 found that 3.1.5 and 5.1.9 are outside the current minimatch range, which starts at 7.0.0.

Reachability is the reason each exception recorded while it was active. It no longer justifies anything, because no exception remains.

| Path | Dependency path                                                                     | Recorded reachability                                                                      |
| :--- | :---------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------- |
| P1   | `apps__driver-app>expo>@expo/metro-config>postcss`                                  | Mobile build tooling                                                                       |
| P2   | `apps__api>exceljs>uuid`                                                            | exceljs calls only `v4`; the advisory affects v3, v5 and v6                                |
| P3   | `apps__driver-app>expo>@expo/config-plugins>xcode>uuid`                             | Mobile build tooling                                                                       |
| P4   | `apps__driver-app>react-native>react-devtools-core>shell-quote`                     | Mobile build tooling                                                                       |
| P5   | `apps__driver-app>react-native>@react-native/community-cli-plugin>metro>ws`         | Mobile build tooling                                                                       |
| P6   | `apps__driver-app>expo>@expo/cli>@react-native/dev-middleware>ws`                   | Mobile build tooling                                                                       |
| P7   | `apps__api>openclaw>@google/genai>protobufjs`                                       | The SDK does not parse untrusted proto definitions at runtime                              |
| P8   | `apps__driver-app>expo>@expo/cli>@expo/image-utils>@expo/require-utils>@babel/core` | Mobile build tooling                                                                       |
| P9   | `apps__api>@nestjs/platform-express>express>body-parser`                            | Needs an invalid size limit; the API keeps the 100kb default                               |
| P10  | `apps__api>openclaw>@modelcontextprotocol/sdk>@hono/node-server`                    | Windows-only static file serving; the API image is Linux                                   |
| P11  | `apps__driver-app>expo-router>query-string>decode-uri-component`                    | Expo Router does not call the affected parser                                              |
| P12  | `apps__driver-app>expo>@expo/metro>metro>image-size`                                | Mobile build tooling                                                                       |
| P13  | `apps__driver-app>expo>@expo/metro>metro-file-map>micromatch>braces`                | Mobile build tooling                                                                       |
| P14  | `apps__api>openclaw>@modelcontextprotocol/sdk`                                      | Internal tools only; not exposed to untrusted authorization servers                        |
| P15  | `apps__driver-app>expo>@expo/config>deepmerge`                                      | No reachability claim; accepted only with the verified local patch                         |
| P16  | `apps__api>openclaw>minimatch`                                                      | Matches session IDs and policy patterns inside the authenticated platform-admin assistant  |
| P17  | `apps__driver-app>expo>@expo/cli>minimatch`                                         | Mobile build tooling                                                                       |
| P18  | `apps__api>exceljs>archiver>readdir-glob>minimatch`                                 | exceljs adds only in-memory parts and never calls the archiver glob or directory functions |
| P19  | `apps__api>exceljs>archiver>archiver-utils>glob>minimatch`                          | Same as P18. The path now goes through `packages/glob-v7-compat` and glob 14.0.6           |
| P20  | `apps__driver-app>expo>@expo/cli>glob`                                              | Mobile build tooling; no production code passes an abortable glob                          |
| P21  | `apps__driver-app>expo>@expo/metro>metro>jest-worker>jest-util>picomatch`           | Mobile build tooling                                                                       |
| P22  | `apps__driver-app>expo>@expo/cli>picomatch`                                         | Mobile build tooling                                                                       |

Sources: the exception file at `67c537cf4`, `pnpm-lock.yaml` at both commits, the job log, saved `pnpm audit` reports for GHSA numbers and fixed versions, and the GitHub advisory API for withdrawal dates and for 1139322, 1241339 and 1244013.

Merge commits:

- #4345: `be1e462460dfc405054067e1159a58e48ef7be92`
- #4331: `d38064169ae637d9950da53779323de8d8e3d2d0`
- #4346: `0d98e5909f86feee5569653665326b09432630ef`
- #4350: `e8c367055e2e389c0e1c0e9d073d6eebaf0eea04`
- #4356: `3d63fa4d55ee04f9d9e1168c22a6ee86d86137ea`

### Patch Verification Gap and Fix

Until this change, `main()` called `verify_deepmerge_patch` only while an exception for 1243505 existed. #4331 removed that exception, so the gate stopped checking the patch. The call now runs once at the start of `main()`.

The table shows the real gate run in a temporary copy with an empty exception file. Only `pnpm` was replaced, by a stub that prints a saved clean audit report.

| Condition                               | Before (`6c625edf0`)  | After                                              |
| :-------------------------------------- | :-------------------- | :------------------------------------------------- |
| Reviewed patch, unchanged               | exit 0                | exit 0                                             |
| One line added to the patch file        | exit 0 (false accept) | exit 1, `deepmerge patch integrity mismatch`       |
| Patch entry removed from `package.json` | exit 0 (false accept) | exit 1, `deepmerge manifest patch binding missing` |
| Patch file deleted                      | exit 0 (false accept) | exit 1, `No such file or directory`                |

| Finding / acceptance                                         | Source                                                | Command and result                                                                                                                                                       |
| :----------------------------------------------------------- | :---------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Empty exception file skips patch verification                | `dependency_security.py`, `main()`                    | `test_empty_manifest_still_verifies_patch_once` and `test_empty_manifest_rejects_patch_that_differs_from_the_reviewed_hash` fail on the old gate and pass on the new one |
| Rejections not relaxed                                       | `dependency_security.py`, `run_audit()` and `main()`  | Removing each of 38 rejections or conditions in turn makes the tests fail every time                                                                                     |
| Gate tests                                                   | `tools/ci/test_dependency_security.py`                | `python3 -m unittest tools/ci/test_dependency_security.py`: exit 0, 34 passed                                                                                            |
| Gate on the unmodified tree                                  | `tools/ci/dependency_security.py`                     | `python3 tools/ci/dependency_security.py`: exit 0 with a live `pnpm audit --prod`                                                                                        |
| Installed patch behaviour                                    | `tests/unit/dependency-security.test.ts`, not changed | `vitest run tests/unit/dependency-security.test.ts`: exit 0, 49 passed                                                                                                   |
| Hosted `dependency-security` and `ci-integ` on the candidate | `.github/workflows/ci-integ.yml`                      | Pending at the time of writing. They start after handoff and must pass before merge                                                                                      |

Local runs used Python 3.12.3 and Node 22.23.2 in a temporary copy on the development VM, with modules already installed from the same `pnpm-lock.yaml`. Nothing was installed for this check. The reproduction script and its output are in `.local/dev-fix-cae85036082c364d/`.

This work came out of VOICE-E2E-COMPOSE-001, which was waiting for the dev `dependency-security` check. That task and its acceptance conditions are unchanged.

## Audit Results and Remediations (historical, 2026-10-02)

The initial wave of updates successfully patched the majority of vulnerabilities by updating `openclaw`, `next`, `multer`, `express` and `@nestjs/*` to their latest supported versions:

- `apps/api`: NestJS is updated to `11.2.7`, `multer` is updated to `2.4.0` via dependency resolution, `openclaw` to `2026.9.2`, and `express` implicitly to `5.2.1`.

At that time, the remaining vulnerabilities (19 findings) were individually documented and categorized as unreachable tooling paths or un-patchable package exceptions in our strict exception manifest (`tools/ci/dependency-security-exceptions.json`).

Specific Triage Findings:

- **uuid (1119441)**: Missing buffer bounds check in v3/v5/v6. Brought in via `apps__api>exceljs` and `apps__driver-app>expo>@expo/config-plugins`. The `exceljs` library uses `uuid.v4()` (lib/xlsx/xform/sheet/cf-ext/cf-rule-ext-xform.js:1,43,77) which is unaffected by this specific vulnerability. Mobile tooling path is not exposed at runtime. Exception scoped strictly to these paths and versions.
- **decode-uri-component (1147955)**: DoS via query-string. Brought in via `apps__driver-app>expo-router`. While graph inclusion is established via `expo-router/entry`, the vulnerable `queryString.parse` in `getStateFromPath.js:538` is commented out. The fork uses `new URL(...).searchParams` and `expo.parseQueryParams`. Thus, the affected decoder in `query-string` is not actually reachable through Expo Router.
- **image-size (1239765/1239766)**: DoS via Metro bundler. This is a build-time React Native tooling path and is not reachable in production.
- **node-forge (1240912), braces (1240992), postcss (4 findings), tar, ws, shell-quote, @babel/core**: These are all via Expo/React Native build and dev-middleware paths (`apps__driver-app>...`). Not exposed to production backend traffic.
- **protobufjs (1123492/1123964)**: Brought in via `apps__api>openclaw>@google/genai>protobufjs`. Used by the Google GenAI SDK for internal payload structuring, not dynamically parsing untrusted user `.proto` files at runtime.
- **body-parser (1123976)**: Brought in via `apps__api>@nestjs/platform-express>express>body-parser`. A minor size limit bypass. The advisory requires an INVALID supplied limit, not ordinary default parsing. `apps/api/src/main.ts:15-17` uses default NestFactory options which register default JSON/urlencoded parsers with a 100kb limit, without override. Thus, this vulnerability is not reachable with the default configuration.
- **@hono/node-server (1139322)**: Path traversal via `@modelcontextprotocol/sdk`. The vulnerability is Windows serve-static specific. `apps/api/Dockerfile` selects `node:22-alpine` (Linux), meaning this vulnerability is not applicable to our deployed platform.

## Review Provenance and Acceptance Evidence (historical, 2026-10-02 candidate)

This candidate incorporates corrections from consecutive Codex reviews and binds the eventual successor through handoff:

- **Baseline**: `1ae89472e38a56433fe43d192b84d5922257209f`
- **Historical Checked Source (Eighth Review)**: `2022f28e225c37ff197c3b36140e1385e5ef5056`
- **Adjacent Source (Ninth Review)**: `4e04fd073212194139edee4154e4db3f54342552`
- **Gate SHA256**: `ad39abf0bd5f44ab1dd866ef82da8fef0410358a1fb95fa88764e3a2b9d67617`
- **Manifest SHA256**: `a44502fc0a45dfba87d705d5b79517d6fdca52f73029cb4414297d7f274763e4`

### Findings and Acceptance Mapping

The following matrix maps review findings (R1-R9) and required acceptance criteria to traceable commands and results:

| Finding / Criteria                                                                                  | Validation Command / Source                                                                                                                                               | Result & Evidence                                                                                                                                                                                                                                                          |
| :-------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **R1**: Missing CI test wiring                                                                      | `PYTHONDONTWRITEBYTECODE=1 python3 -m unittest tools/ci/test_dependency_security.py -v`<br>`PYTHONDONTWRITEBYTECODE=1 python3 tools/ci/check_test_coverage.py`            | Exits 0, 17 tests PASS.<br>Exits 0, all 80 test files wired. Both CI paths run the suite.                                                                                                                                                                                  |
| **R2**: Audit operational errors pass<br>**R6**: Accurate UAT evidence                              | 61-case actual-main harness (mocking `subprocess.run` to provide `pnpm audit` output to `main -> run_audit`)                                                              | Review source: eighth-review evidence for 2022 (canonical Codex worker_outcome codex-20261003T021410Z-97b64061 at 2026-10-03T02:20:43Z). Valid clean/excepted reports pass (0). Invalid counters correctly reject. See R2 Regression Evidence below for historical matrix. |
| **R3**: Permanent blanket path bypass<br>**R4**: Package-wide exceptions bypass                     | 7-case actual-main manifest harness (mocking file loading, running `main -> real exception matching paths`)                                                               | Review source: eighth-review evidence for 2022. PASS. Unknown/unscoped advisory controls reject. Exact exceptions, missing scopes, duplicates handled correctly.                                                                                                           |
| **R5**: Unrelated production expansion<br>**R7**: Retained rollback<br>**R8**: NextRequest conflict | Code inspection `package.json`, `pnpm-lock.yaml`                                                                                                                          | Resolved: `apps/api` depends on Nest 11.2.7, OpenClaw 2026.9.2, multer 2.4.0, Express 5.2.1, Next 16.3.8.                                                                                                                                                                  |
| **R9**: Local commit policy failures                                                                | `PYTHONDONTWRITEBYTECODE=1 python3 tools/ci/git/check_commit_trailers.py --base 2b4b6b96aed1c41ae4b252681e0466ee808cbd0e --head 5cd63e7d43dc14629c43a3840306378bbdc72bdb` | Historical 5cd63e7d43dc14629c43a3840306378bbdc72bdb / tenth-review evidence: 10 commits OK; run 37097869320/job/111131397237 SUCCESS. The successor's full-range check is rerun before handoff and successor CI is bound through handoff.                                  |
| **Acceptance**: `dependency_audit_triage_and_remediation`                                           | `pnpm audit --prod --json` \| `tools/ci/dependency_security.py`                                                                                                           | Actual pnpm audit exits 1 (19 distinct IDs, 20 counted findings). Gate script on that output exits 0 only after applying the 19 strict exceptions.                                                                                                                         |
| **Acceptance**: `classification_passes_and_ci_enforces`                                             | Local verification and Hosted CI                                                                                                                                          | Workflows `.github/workflows/ci.yml` and `ci-integ.yml` enforce gate and integration aggregate requires success.                                                                                                                                                           |
| **Acceptance**: `same_sha_typecheck_lint_ci`                                                        | Hosted CI pipelines                                                                                                                                                       | Historical 5cd63e7d43dc14629c43a3840306378bbdc72bdb evidence: integration run 37097869344, lint 111131468050 and typecheck 111131468023 SUCCESS. Successor CI remains pending through handoff until observed on its SHA.                                                   |

### R2 Regression Evidence (Guide 0.7)

The table below demonstrates the repair of false-accept operational cases between the baseline (`1ae89472e`), prior candidate (`ac03f8e3c`), and historical checked source (`2022f28e2` / `4e04fd073` / `5cd63e7d4`).

| Condition                                   | Command / Test                                       | Execution Version | Baseline (`1ae89472e`)  | Prior Candidate (`ac03f8e3c`) | Source (`2022`/`4e04`/`5cd63`) |
| :------------------------------------------ | :--------------------------------------------------- | :---------------- | :---------------------- | :---------------------------- | :----------------------------- |
| `rc=0`, missing advisories/vulnerabilities  | `test_rc0_metadata_empty`                            | Python 3.12.3     | `exit 0` (False Accept) | `exit 1` (Reject)             | `exit 1` (Reject)              |
| `rc=0`, non-zero vulnerabilities            | `test_rc0_metadata_vulnerabilities`                  | Python 3.12.3     | `exit 0` (False Accept) | `exit 1` (Reject)             | `exit 1` (Reject)              |
| `rc=0`, empty advisories                    | `test_rc0_advisories_empty_vulnerabilities`          | Python 3.12.3     | `exit 0` (False Accept) | `exit 1` (Reject)             | `exit 1` (Reject)              |
| `rc=1`, empty findings array                | `test_rc1_known_advisory_empty_findings`             | Python 3.12.3     | `exit 0` (False Accept) | `exit 1` (Reject)             | `exit 1` (Reject)              |
| `rc=1`, empty paths array                   | `test_rc1_known_advisory_empty_paths`                | Python 3.12.3     | `exit 0` (False Accept) | `exit 1` (Reject)             | `exit 1` (Reject)              |
| `rc=1`, string path instead of array        | `test_rc1_known_advisory_string_paths`               | Python 3.12.3     | `exit 0` (False Accept) | `exit 1` (Reject)             | `exit 1` (Reject)              |
| `rc=0`, empty counter object `{}`           | `test_rc0_metadata_vulnerabilities_empty`            | Python 3.12.3     | `exit 0` (False Accept) | `exit 0` (False Accept)       | `exit 1` (Reject)              |
| `rc=0`, missing critical counter            | `test_rc0_metadata_vulnerabilities_missing_counter`  | Python 3.12.3     | `exit 0` (False Accept) | `exit 0` (False Accept)       | `exit 1` (Reject)              |
| `rc=0`, negative numeric counts (`-1`)      | `test_rc0_metadata_vulnerabilities_negative_numeric` | Python 3.12.3     | `exit 0` (False Accept) | `exit 0` (False Accept)       | `exit 1` (Reject)              |
| `rc=0`, invalid type counts (`1.5`, `True`) | `test_rc0_metadata_vulnerabilities_invalid_type`     | Python 3.12.3     | `exit 0` (False Accept) | `exit 1` (Reject)             | `exit 1` (Reject)              |
| `rc=0`, string numeric counts (`"0"`)       | `test_rc0_metadata_vulnerabilities_string_numeric`   | Python 3.12.3     | `exit 0` (False Accept) | `TypeError`                   | `exit 1` (Reject)              |
