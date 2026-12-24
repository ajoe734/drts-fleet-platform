# Reading back what a run has running

`VOICE-E2E-COMPOSE-001-DEV-25` under `VOICE-E2E-COMPOSE-001`.
[`resource-pins.mjs`](./resource-pins.mjs) compares 19 approved values with what
a run acquired. [`resource-readback.mjs`](./resource-readback.mjs) supplies the
second half: it reads each value from what is running and never sees the approved
scope.

**It cannot be wired into `runHarness` yet.** See
[Blocked](#blocked-every-stage-is-compared-with-all-19-fields).

```js
import { createResourceReadback } from "./resource-readback.mjs";

const readback = createResourceReadback({
  inspectContainer,
  readFixture /* … */,
});
createApiDbStageFactory({ /* … */ observeResources: readback.api_db });
createAsteriskStageFactory({ /* … */ observeResources: readback.asterisk });
createWorkerStageFactory({ /* … */ observeResources: readback.worker });
// The provider stage returns `readback.provider` as its `observeResources`.
```

Each function reads its own stage and the stages before it, so the one of
`provider` returns all 19 fields. A field whose source is absent, unreadable or
malformed is left out, and the comparison reports it as `missing`. A readback
never rejects and passes on no error text, because an error can quote a
connection string, a token or a prompt.

## Where each field comes from

"Stage" is the first one that can supply the field, exported as `FIELD_STAGES`.
`sha256` is `digestBytes` and `manifest` is `manifestSha256`, both from
[`evidence/format.mjs`](../evidence/format.mjs).

| Field               | Stage      | Read from                                                                                                      | Value                                                                              | Source exists today                                                   |
| ------------------- | ---------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `runNamespaceHash`  | `api_db`   | Label `drts.voice-e2e.run-namespace-hash` of each running container. All must agree                            | The label                                                                          | **No.** Nothing sets the label                                        |
| `candidateSha`      | `api_db`   | Label `org.opencontainers.image.revision` of the running API and Worker images. Both must agree                | The label                                                                          | **No.** No build sets the label                                       |
| `apiImageDigest`    | `api_db`   | The API container and its image                                                                                | The one registry digest in the image's `RepoDigests`                               | **No.** The isolated run starts the API from a checkout, not an image |
| `schemaVersion`     | `api_db`   | `admin.schema_migrations` in the run's database                                                                | Highest version without its `V`, now `0152`. [Proposed](#definitions-to-confirm)   | Yes                                                                   |
| `migrationSha256`   | `api_db`   | `schema.migrationSha256` of the stage's resource                                                               | As measured by [`postgres-run.ts`](../api-db/postgres-run.ts), not calculated here | Yes                                                                   |
| `fixtureSha256`     | `api_db`   | Bytes of `cases-86.json` that the run loaded                                                                   | `sha256`, as `fixtureSha256` in `format.mjs`                                       | Yes                                                                   |
| `dataSha256`        | `api_db`   | Seeded rows in the run's database                                                                              | `manifest`. [Proposed](#definitions-to-confirm)                                    | Rows yes, the query is not written                                    |
| `pbxPackageDigest`  | `asterisk` | The archive that the running PBX was unpacked from                                                             | `sha256:` and `sha256`                                                             | Yes                                                                   |
| `pbxModuleManifest` | `asterisk` | `share/drts-build.json` of the running PBX. Each package file that the process loaded must be in it, unchanged | `artifactRef` of its `sha256`                                                      | Yes                                                                   |
| `corpusSha256`      | `asterisk` | Corpus manifest and recordings that the run loaded for the caller                                              | `manifest`, with each recording's digest taken from the loaded bytes               | Yes                                                                   |
| `audioProfile`      | `asterisk` | The running PBX endpoint                                                                                       | The four observed values                                                           | **In part.** Asterisk shows the codec only                            |
| `workerImageDigest` | `worker`   | The Worker container and its image                                                                             | As `apiImageDigest`                                                                | **No.** As `apiImageDigest`                                           |
| `configSha256`      | `worker`   | Environment of the API and Worker processes, and the running PBX's `etc/`                                      | `manifest`. [Proposed](#definitions-to-confirm)                                    | Yes                                                                   |
| `promptSha256`      | `worker`   | Baseline instructions in the running Worker                                                                    | `sha256` of the text the Worker sends                                              | **No.** The Worker does not report it                                 |
| `toolSchemaSha256`  | `worker`   | Tool catalog in the running Worker                                                                             | `manifest` of each tool's `name`, `description` and `parameters`, in order         | **No.** The Worker does not report it                                 |
| `provider`          | `provider` | The provider stage's report on its session                                                                     | As reported                                                                        | **No.** Waits for `VOICE-E2E-LIVE-PROVIDER-001-DEV-4`                 |
| `model`             | `provider` | As `provider`                                                                                                  | As reported                                                                        | **No.** As `provider`                                                 |
| `region`            | `provider` | As `provider`                                                                                                  | As reported                                                                        | **No.** As `provider`                                                 |
| `protocol`          | `provider` | As `provider`                                                                                                  | As reported                                                                        | **No.** As `provider`                                                 |

Three values look like readings and are not used, because they only repeat what
the run was told:

- `runNamespaceHash` on the `asterisk` resource. The stage passes the approved
  value to `startRuntime`, which returns it.
- `candidateSha` in the API's `/api/health`. It is the `DRTS_CANDIDATE_SHA`
  variable that whoever starts the API sets.
- A digest in a deployment file, a tag, or a container that is not running.

## Readers

All are optional. Without one, its fields are `missing`. Each is called at most
once per stage and readback as `(resource, { stage, ctx })`, where `resource` is
that stage's. A reader must find things through the resource it is given, and must
limit its own wait, because `runLifecycle` never gives up on a pending readback.

| Reader              | Returns                                                                                                                                                                                                                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inspectContainer`  | For `api_db`, `asterisk` and `worker`: `{ container, image }`, the `docker container inspect` entry of the container with that stage's process and the `docker image inspect` entry of its image. Refused unless `State.Running` is `true` and both name the same image |
| `readFixture`       | The bytes                                                                                                                                                                                                                                                               |
| `readData`          | `{ "schema.table": rows }`, with times as `Date` or ISO text                                                                                                                                                                                                            |
| `readPbxPackage`    | `{ loadedFiles, manifest, archive, archivedManifest }`. `loadedFiles` maps `opt/drts-pbx/…` to the bytes of each package file in `/proc/<pid>/maps`, the daemon included. `archivedManifest` is the manifest inside the archive                                         |
| `readCorpus`        | `{ manifest, files }`. `files` maps each `location` in the manifest to the loaded bytes                                                                                                                                                                                 |
| `readAudioProfile`  | `{ codec, sampleRateHz, channels, packetizationMs }`, all observed                                                                                                                                                                                                      |
| `readSettings`      | For `api_db` and `worker`, the environment from `/proc/<pid>/environ`. For `asterisk`, `{ "etc/<file>": text }`                                                                                                                                                         |
| `readWorkerContent` | `{ instructions, tools }` from inside the Worker process, for example over IPC from an entry wrapper such as [`worker-entry.mjs`](../asterisk/isolated/worker-entry.mjs)                                                                                                |
| `readProvider`      | `{ provider, model, region, protocol }` from the session                                                                                                                                                                                                                |

The schema version is read with `resource.database`, which the `api_db` stage
already hands over.

## Definitions to confirm

The repository had no definition of these. They are proposals for the independent
review, not settled choices.

**`schemaVersion`** is the highest applied migration version. `scopeShape` wants a
leading digit, so the `V` is dropped. Older migrations that are missing show in
`migrationSha256`.

**`dataSha256`** covers the rows that
[`seedVoiceAudioRun`](../api-db/run-fixture.ts) writes: tenant, resource scope,
line binding, route profile, service area, vehicle, driver, supply pair, contract,
policy, exclusivity, driver location, service products, runtime profile policies and
kill switch. These decide whether a booking can be made and dispatched. Rows from
migrations are left to `migrationSha256`.

**`configSha256`** covers the settings of the API, the PBX and the Worker together,
because a call depends on all three agreeing on ports, codec, route and features.

A new database, new IDs and new secrets are made for every run. Digests that
covered them could never be frozen beforehand, so for both:

- UUIDs, ISO times and the database run's ID become `<run value>`, including the
  forms the seed derives from the ID (hex, decimal in the dialled number, and the
  first eight digits in the plate).
- In the settings, a value becomes `<secret>` if its name contains `KEY`, `SECRET`,
  `PASSWORD`, `TOKEN` or `CREDENTIAL`. The same goes for such lines in a PBX file and
  for the login in a URL. An empty value stays empty.
- `HOME`, `HOSTNAME`, `PATH`, `PWD`, `SHLVL` and `_` are dropped.

So neither digest shows a wrong secret, a changed time, or two rows whose IDs were
swapped. Some harmless names are masked too, such as
`VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION`. The PBX staging path is covered and must
therefore be the same in every run.

**Image digests** are registry digests, as in `image@sha256:…`. An image that was
only built locally has none and is `missing`. So is one with two different digests.

## Blocked: every stage is compared with all 19 fields

`createPinnedResourceStage` compares the whole scope at each stage, and
`runHarness` acquires `api_db` first. At that point no PBX, Worker or provider
runs, so 12 of the 19 fields cannot be read from a running resource. An honest
readback is refused there, and only a readback that copies or guesses gets past.

The smallest reproduction is the last test in
[`resource-readback.test.mjs`](./resource-readback.test.mjs). It gives the formal
`runHarness` a world in which every value matches:

```text
firstFailure.stageId       api_db
firstFailure.error.reason  workerImageDigest_missing
matching fields            7 (those with stage api_db above)
missing fields             12
started afterwards         nothing. api_db is released once
```

Fixing this needs `resource-pins.mjs` and `run-harness.mjs`, which this card may
not change. The proposal is to compare, at each stage, the fields that can be read
by then. The `provider` stage still compares all 19 before any call. A trial in a
scratch copy took 19 added lines in those two files:

- With the real readback at all four stages, the run reached the ten calls and
  released each resource once.
- Each drift, loss and foreign namespace stopped the run at the field's own stage,
  with no call.
- Three existing tests failed, one each in the `api_db`, `asterisk` and `worker`
  stage suites. They require an early stage to refuse the fields of later ones.

Until that is decided, the `runHarness` tests here use the real readback at the
`provider` stage and stand-ins at the three before it.

## Verification

The base is `origin/dev` at `72f78fb581dfb9eabaeeb2887ebf7a0b425892e3`, which
includes `7698e9ef8695ad68fe9c096a09bc6996d08bbf68`. No branch, pull request or file
had a readback. Node v22.23.2 on the development VM, offline:

```sh
d=tests/e2e/voice-audio/compose
timeout 60s node --test "$d/resource-readback.test.mjs"
timeout 110s node --test "$d"/*.test.mjs
```

| Check                                                           | Executed | Passed | Failed | Skipped | Exit |
| --------------------------------------------------------------- | -------: | -----: | -----: | ------: | ---: |
| `compose/resource-readback.test.mjs`, before the module existed |        0 |      0 | 1 file |       0 |    1 |
| `compose/resource-readback.test.mjs`                            |      129 |    129 |      0 |       0 |    0 |
| `compose/*.test.mjs` (1,228 existing + 129 new)                 |    1,357 |  1,357 |      0 |       0 |    0 |
| `case-map` + `ci/{hosted-plan,discovery,discovery-paths}`       |       99 |     99 |      0 |       0 |    0 |

Each of 42 single faults put into a scratch copy of the module made the suite fail,
and the unchanged copy passed. An earlier round let six through. One was a redundant
check, now removed, and the tests cover the other five.

| Acceptance                                                        | Tests                                                                                                                                  | Not verified here                           |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| 19 fields, each with a stage                                      | `FIELD_STAGES` equals the fields of `compareResourcePins`. Each stage returns exactly the fields it can                                |                                             |
| No approved scope                                                 | The option is refused. Two different scopes get the same readback and different verdicts                                               |                                             |
| Absent, unreadable or malformed is `missing`                      | 52 losses, at least one per field. Every reader absent, throwing, rejecting and empty                                                  |                                             |
| Images and package only from running resources                    | Stopped container, no container, other image, no daemon loaded, replaced module                                                        | Real containers and a real PBX process      |
| `migrationSha256` not calculated twice                            | The measured value is passed on even where the ledger differs                                                                          |                                             |
| Match, drift, loss and mixed runs through the formal entry points | `createPinnedResourceStage` with `runLifecycle`, and `runHarness` behind the real three stage factories. No later start, released once | The real readback at the first three stages |
| No secrets in results                                             | Results, reports and hidden properties searched for passwords, tokens and the prompt                                                   |                                             |
| `run.mjs` refuses with `missing_stage`                            | Unchanged. Covered by the existing suites                                                                                              |                                             |

The package and Worker readers' formats were also tried on real content, without
starting anything. The 45-module PBX package gave `778615da…` and `be4d4537…`, the
values pinned in [`verify_pbx.py`](../asterisk/isolated/verify_pbx.py), and none after
its daemon was replaced. The tool catalog gave the same digest from
`buildProviderToolCatalog` and `getRealtimeVoiceTools`. The schema query was not run
against PostgreSQL. It uses the table and column that `postgres-run.ts` reads.

These offline results count toward neither hosted nor live acceptance.

## Handback to `VOICE-E2E-COMPOSE-001`

1. Decide the blocked item above, then wire `readback.*` into the four stages.
2. Provide the sources marked **No** in the table: run the API and Worker from images
   pushed to a registry, label images with the commit and containers with the run's
   namespace, and have the Worker report its instructions and tools.
3. Find a source for the packet time. In a recorded isolated run, Asterisk 22.12.0
   answered `pjsip show endpoint` with `allow : (ulaw)` and no packet time. Before a
   call nothing else reports it, so `audioProfile` stays `missing`.
4. Write the readers, then freeze the approved values from a reviewed run.
   `smoke_and_freeze_readiness` stays open.
