# Reading back what a run has running

`VOICE-E2E-COMPOSE-001-DEV-25` under `VOICE-E2E-COMPOSE-001`.
[`resource-pins.mjs`](./resource-pins.mjs) compares 19 approved values with what
a run acquired. [`resource-readback.mjs`](./resource-readback.mjs) supplies the
second half: it reads each value from what is running and never sees the approved
scope.

`runHarness` accepts it at all four stages, because each field is compared from the
stage that can first read it. See
[When each field is due](./resource-pins.md#when-each-field-is-due).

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

"Stage" is the first one that can supply the field, and the one at which it is due.
`FIELD_STAGES` exports this column, and nothing else defines it.
`sha256` is `digestBytes` and `manifest` is `manifestSha256`, both from
[`evidence/format.mjs`](../evidence/format.mjs).

| Field               | Stage      | Read from                                                                                                      | Value                                                                              | Source exists today                                    |
| ------------------- | ---------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `runNamespaceHash`  | `api_db`   | Label `drts.voice-e2e.run-namespace-hash` of each running container. All must agree                            | The label                                                                          | Yes. The wiring sets it on the three containers        |
| `candidateSha`      | `api_db`   | Label `org.opencontainers.image.revision` of the running API and Worker images. Both must agree                | The label                                                                          | Yes. `run-isolated.sh` sets it at the build            |
| `apiImageDigest`    | `api_db`   | The API container and its image                                                                                | The one registry digest in the image's `RepoDigests`                               | Yes. The API runs from an image in a loopback registry |
| `schemaVersion`     | `api_db`   | `admin.schema_migrations` in the run's database                                                                | Highest version without its `V`, now `0152`. [Proposed](#definitions-to-confirm)   | Yes                                                    |
| `migrationSha256`   | `api_db`   | `schema.migrationSha256` of the stage's resource                                                               | As measured by [`postgres-run.ts`](../api-db/postgres-run.ts), not calculated here | Yes                                                    |
| `fixtureSha256`     | `api_db`   | Bytes of `cases-86.json` that the run loaded                                                                   | `sha256`, as `fixtureSha256` in `format.mjs`                                       | Yes                                                    |
| `dataSha256`        | `api_db`   | Seeded rows in the run's database                                                                              | `manifest`. [Proposed](#definitions-to-confirm)                                    | Yes. 15 tables, by the seeded IDs                      |
| `pbxPackageDigest`  | `asterisk` | The archive that the running PBX was unpacked from                                                             | `sha256:` and `sha256`                                                             | Yes                                                    |
| `pbxModuleManifest` | `asterisk` | `share/drts-build.json` of the running PBX. Each package file that the process loaded must be in it, unchanged | `artifactRef` of its `sha256`                                                      | Yes                                                    |
| `corpusSha256`      | `asterisk` | Corpus manifest and recordings that the run loaded for the caller                                              | `manifest`, with each recording's digest taken from the loaded bytes               | Yes                                                    |
| `audioProfile`      | `asterisk` | The running PBX endpoint                                                                                       | The four observed values                                                           | **No.** Asterisk shows the codec only                  |
| `workerImageDigest` | `worker`   | The Worker container and its image                                                                             | As `apiImageDigest`                                                                | Yes, as `apiImageDigest`                               |
| `configSha256`      | `worker`   | Environment of the API and Worker processes, and the running PBX's `etc/`                                      | `manifest`. [Proposed](#definitions-to-confirm)                                    | Yes                                                    |
| `promptSha256`      | `worker`   | Baseline instructions in the running Worker                                                                    | `sha256` of the baseline text, without the current time that the Worker appends    | **No.** The Worker does not report it                  |
| `toolSchemaSha256`  | `worker`   | Tool catalog in the running Worker                                                                             | `manifest` of each tool's `name`, `description` and `parameters`, in order         | **No.** The Worker does not report it                  |
| `provider`          | `provider` | The provider stage's report on its session                                                                     | As reported                                                                        | **No.** There is no `provider` stage yet               |
| `model`             | `provider` | As `provider`                                                                                                  | As reported                                                                        | **No.** As `provider`                                  |
| `region`            | `provider` | As `provider`                                                                                                  | As reported                                                                        | **No.** As `provider`                                  |
| `protocol`          | `provider` | As `provider`                                                                                                  | As reported                                                                        | **No.** As `provider`                                  |

[`isolated-wiring.mjs`](./isolated-wiring.mjs) (`DEV-27`) has the readers for the
first three stages. For `apiImageDigest` and `workerImageDigest` it passes on only
digests of a registry on `127.0.0.1`, since Docker can also give a digest to an image
that no registry holds.

### Fields without a source

These stay `missing`. No configured value is put in their place.

| Field                                     | Missing interface                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `audioProfile`                            | A packet time that the PBX reports before a call. The running package answers `pjsip show endpoint` with `allow : (ulaw)` and nothing else about the format. `core show codecs`, `core show settings` and `rtp show settings` do not have it either. Only a call shows it                                                                                   |
| `promptSha256`, `toolSchemaSha256`        | A way to ask the running Worker for the baseline instructions and the tool catalog that it would send. `/health`, `/ready` and `/status` have neither. This needs product code in `apps/voice-media-worker`. Since `20cc24bd5` (#4711) the instructions a session gets end with the current Taipei time, so the digest has to be of the baseline part alone |
| `provider`, `model`, `region`, `protocol` | The `provider` stage, which reports what its session negotiated                                                                                                                                                                                                                                                                                             |

So the formal comparison stops at `asterisk` with `audioProfile_missing`. The comparison
at `worker` needs both Worker fields as well.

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

The repository had no definition of these. The independent review of `DEV-27`
([#4714](https://github.com/ajoe734/drts-fleet-platform/pull/4714)) accepted
`dataSha256` and what `configSha256` covers. Before a `configSha256` is frozen as an
approved value, `VOICE-E2E-COMPOSE-001` has to correct two things in
`resource-readback.mjs`. Neither changes the value of today's settings:

- An empty `password=` in a PBX file masks the line after it as well.
- `…_USE_METADATA_TOKEN` is masked as a secret, so `true` and `false` give one digest.

**`schemaVersion`** is the highest applied migration version. `scopeShape` wants a
leading digit, so the `V` is dropped. Older migrations that are missing show in
`migrationSha256`.

**`dataSha256`** covers the rows that
[`seedVoiceAudioRun`](../api-db/run-fixture.ts) writes: tenant, resource scope,
line binding, route profile, service area, vehicle, driver, supply pair, contract,
policy, exclusivity, driver location, service products, runtime profile policies and
kill switch, and the second line binding that the wiring adds for the PBX endpoint.
These decide whether a booking can be made and dispatched. Rows from migrations are
left to `migrationSha256`.

The digest changes on 2027-01-01 without a change to the code. The seeded vehicle's
contract, insurance and exclusivity end on 2026-12-31. After that its registry rows say
`blocked` instead of `dispatchable`. A value frozen before that day must be frozen again.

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

**Two labels** are needed:

| Label                               | On                                                    | Set by                                                                        | Value                                                                             |
| ----------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `drts.voice-e2e.run-namespace-hash` | The API, PBX and Worker containers. New, for this use | [`isolated-wiring.mjs`](./isolated-wiring.mjs), when it creates the container | The run's namespace hash                                                          |
| `org.opencontainers.image.revision` | The API and Worker images. A standard OCI key         | [`run-isolated.sh`](./run-isolated.sh), when it builds the image              | The commit that the image was built from, taken from the checkout it was built in |

The namespace label covers those three containers only. The database and the
provider session carry none. They belong to the run because its stages opened them,
and the readback does not prove that a second time.

## Verification

The base is `origin/dev` at `72f78fb581dfb9eabaeeb2887ebf7a0b425892e3`, which
includes `7698e9ef8695ad68fe9c096a09bc6996d08bbf68`. No branch, pull request or file
had a readback. Node v22.23.2 on the development VM, offline:

```sh
d=tests/e2e/voice-audio/compose
timeout 60s node --test "$d/resource-readback.test.mjs"
timeout 170s node --test "$d"/*.test.mjs
```

**The defect, reproduced first.** At `3dd1cb20273dae594c23cc06d20fb958a9908baa`
every stage was compared with all 19 fields. The formal `runHarness` refused a run in
which every value matched:

```text
firstFailure.stageId       api_db
firstFailure.error.reason  workerImageDigest_missing
matching fields            7 (those with stage api_db above)
missing fields             12
started afterwards         nothing. api_db is released once
```

The last test keeps this case for a stage without `dueFields`, where comparing all 19
is intended.

| Check                                                                                   | Executed | Passed | Failed | Skipped | Exit |
| --------------------------------------------------------------------------------------- | -------: | -----: | -----: | ------: | ---: |
| The readback and three stage suites as they are now, with the comparison at `3dd1cb202` |      246 |    180 |     66 |       0 |    1 |
| The same suites with the comparison as it is now                                        |      246 |    246 |      0 |       0 |    0 |
| `compose/resource-readback.test.mjs`                                                    |      170 |    170 |      0 |       0 |    0 |
| `compose/resource-pins.test.mjs` (13 existing + 4 new)                                  |       17 |     17 |      0 |       0 |    0 |
| `compose/*.test.mjs`                                                                    |    1,402 |  1,402 |      0 |       0 |    0 |
| `case-map` + `ci/{hosted-plan,discovery,discovery-paths}`                               |       99 |     99 |      0 |       0 |    0 |

The first two rows and the last one were counted at `7890ac50e`, when the readback
suite had 174 cases.
[#4587](https://github.com/ajoe734/drts-fleet-platform/pull/4587) then declared its
subtests with `describe` and `it`. The assertions are the same and four wrappers no
longer count as cases. The three `compose/` rows are from `4e0fce4b9`.

At `4e0fce4b9` the suites of the last row did not all pass: 99 executed, 98 passed,
1 failed, exit 1. The missing-module list still named `FAULT`, which #4619 had
delivered. `DEV-26` corrects the list and adds cases for the workflow. With it the same
suites give 108 executed, 108 passed, exit 0.

Single faults were put into a scratch copy, one at a time: 42 into the readback and
26 into the comparison, the harness and the table. Each made the suites fail, and the
unchanged copy passed. A 27th survived. It removed a redundant check, which is now
gone.

| Acceptance                                                        | Tests                                                                                                                                                                                                      | Not verified here                      |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| 19 fields, each with a stage                                      | The table is written out and compared. Leaving out any one field, or giving it no known stage, throws. Each stage returns exactly the fields it can                                                        |                                        |
| No approved scope                                                 | The option is refused. Two different scopes get the same readback and different verdicts                                                                                                                   |                                        |
| Absent, unreadable or malformed is `missing`                      | 52 losses, at least one per field. Every reader absent, throwing, rejecting and empty                                                                                                                      |                                        |
| Images and package only from running resources                    | Stopped container, no container, other image, no daemon loaded, replaced module                                                                                                                            | Real containers and a real PBX process |
| `migrationSha256` not calculated twice                            | The measured value is passed on even where the ledger differs                                                                                                                                              |                                        |
| Match, drift, loss and mixed runs through the formal entry points | `runHarness` with the real readback at all four stages: one full match, 18 drifts, 52 losses, a foreign container at each stage. Each stops where the field is due: no later start, no call, released once | The real `provider` stage              |
| Later stages compare earlier fields again                         | The namespace or the schema version changes after each stage. The next stage refuses it                                                                                                                    |                                        |
| A field that is not due is no match, and may only be absent       | Each of 18 fields absent, equal, different, `null`, empty and of the wrong type                                                                                                                            |                                        |
| A factory cannot compare less                                     | It is not told `dueFields`, and one that it returns is ignored                                                                                                                                             |                                        |
| No secrets in results                                             | Results, reports and hidden properties of every refused run searched for passwords, tokens and the prompt                                                                                                  |                                        |
| `run.mjs` refuses with `missing_stage`                            | Unchanged. Covered by the existing suites                                                                                                                                                                  |                                        |

The package and Worker readers' formats were also tried on real content, without
starting anything. The 45-module PBX package gave `778615da…` and `be4d4537…`, the
values pinned in [`verify_pbx.py`](../asterisk/isolated/verify_pbx.py), and none after
its daemon was replaced. The tool catalog gave the same digest from
`buildProviderToolCatalog` and `getRealtimeVoiceTools`. The schema query was not run
against PostgreSQL. It uses the table and column that `postgres-run.ts` reads.

Pull request CI did not run `compose/*.test.mjs` at that time, so the review had to run
them again. It does since
[`DEV-26`](./README.md#pull-request-check-voice-e2e-compose-001-dev-26). These offline
results count toward neither hosted nor live acceptance.

## Handback to `VOICE-E2E-COMPOSE-001`

`DEV-27` wired the readers of `api_db`, `asterisk` and `worker` into `run.mjs` and set
both labels. Still open:

1. The seven [fields without a source](#fields-without-a-source). Six wait for the
   `provider` stage and for the Worker to report its content. The packet time needs a
   decision: read it from the first call, or compare it later than at `asterisk`.
2. Freeze the approved values from a reviewed run. `smoke_and_freeze_readiness` stays
   open.

Until 1 is done, a run with these readers stops at `asterisk`.
