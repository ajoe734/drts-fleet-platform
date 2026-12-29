// VOICE-E2E-COMPOSE-001-DEV-25 under VOICE-E2E-COMPOSE-001. Reads back what a
// run really has running, for `compareResourcePins` in resource-pins.mjs to
// compare with the approved scope.
//
// This module never sees the approved scope. All process, file and database
// access is injected, and nothing is read until a stage asks for its readback.
// A field whose source is absent, unreadable or malformed is left out, which
// the comparison reports as `missing`. The source of each field, and what the
// injected readers must do, are in resource-readback.md.

import {
  artifactRef,
  check,
  commitSha,
  controlledArtifact,
  digestBytes,
  hash,
  manifestBytes,
  manifestSha256,
  positive,
  shape,
  slug,
} from "../evidence/format.mjs";

/** Container label holding the run's namespace hash, set when it is created. */
export const RUN_NAMESPACE_LABEL = "drts.voice-e2e.run-namespace-hash";
/** Image label holding the commit it was built from, set by the build. */
export const REVISION_LABEL = "org.opencontainers.image.revision";

const READER_NAMES = Object.freeze([
  "inspectContainer",
  "readFixture",
  "readData",
  "readPbxPackage",
  "readCorpus",
  "readAudioProfile",
  "readSettings",
  "readWorkerContent",
  "readProvider",
]);

const PBX_DAEMON = "opt/drts-pbx/sbin/asterisk";
// In acquisition order, as `REQUIRED_STAGE_IDS` in run-harness.mjs.
const STAGES = ["api_db", "asterisk", "worker", "provider"];
// The stages that run a process of their own.
const PROCESS_STAGES = STAGES.slice(0, 3);

const need = (condition) => check(condition, "readback", "unusable_source");
const isText = (value) => typeof value === "string" && value.trim() !== "";
const entriesOf = (value) => {
  need(value !== null && typeof value === "object" && !Array.isArray(value));
  const entries = Object.entries(value);
  need(entries.length > 0);
  return entries;
};
/** A digest needs the content itself. A string could be a declared digest. */
const digestOf = (bytes) => {
  need(bytes instanceof Uint8Array && bytes.length > 0);
  return digestBytes(bytes);
};
const only = (values) => {
  const distinct = new Set(values);
  need(distinct.size === 1);
  return values[0];
};

const imageDigest = (value) => {
  need(isText(value) && value.startsWith("sha256:"));
  hash(value.slice("sha256:".length), "imageDigest");
};
const schemaVersion = (value) => need(/^\d[0-9A-Z]*$/u.test(value));
const audioProfile = shape({
  codec: slug,
  sampleRateHz: positive,
  channels: positive,
  packetizationMs: positive,
});

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const TIME =
  "\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?(?:Z|[+-]\\d\\d:\\d\\d)";

/**
 * Replaces what is new in every run: UUIDs, times, and the database run's ID
 * in the forms `seedVoiceAudioRun` derives from it. A digest of the rest can be
 * frozen before the run.
 */
function withoutRunValues(runId) {
  need(new RegExp(`^${UUID}$`, "u").test(runId));
  const hex = runId.replaceAll("-", "");
  const values = new RegExp(
    [UUID, hex, BigInt(`0x${hex}`), hex.slice(0, 8), TIME].join("|"),
    "giu",
  );
  return (text) => text.replace(values, "<run value>");
}

const SECRET_NAME = /KEY|SECRET|PASSWORD|TOKEN|CREDENTIAL/iu;
const SECRET_LINE =
  /^([ \t]*\w*(?:key|secret|password|token|credential)\w*[ \t]*=>?[ \t]*)\S.*$/gimu;
const URL_LOGIN = /(:\/\/)[^/@\s"]+@/gu;
// Set by the container or the shell, not by the run.
const HOST_NAMES = new Set(["HOME", "HOSTNAME", "PATH", "PWD", "SHLVL", "_"]);

/** One component's settings without secret values and without run values. */
function stableSettings(settings, stable) {
  return Object.fromEntries(
    entriesOf(settings)
      .filter(([name]) => !HOST_NAMES.has(name))
      .map(([name, value]) => {
        need(typeof value === "string");
        if (
          value &&
          SECRET_NAME.test(name) &&
          !name.endsWith("_USE_METADATA_TOKEN")
        )
          return [name, "<secret>"];
        return [
          name,
          stable(
            value
              .replace(SECRET_LINE, "$1<secret>")
              .replace(URL_LOGIN, "$1<secret>@"),
          ),
        ];
      }),
  );
}

/** One table's rows as JSON, in an order that does not depend on the query. */
function stableRows(rows, stable) {
  need(Array.isArray(rows) && rows.length > 0);
  return rows
    .map((row) =>
      // The canonical manifest format has no fractions.
      JSON.parse(stable(JSON.stringify(row)), (_key, value) =>
        typeof value === "number" && !Number.isSafeInteger(value)
          ? String(value)
          : value,
      ),
    )
    .map((row) => [manifestBytes(row).toString("utf8"), row])
    .sort(([a], [b]) => (a < b ? -1 : Number(a > b)))
    .map(([, row]) => row);
}

/** The package manifest, once every file the running PBX loaded is in it. */
function runningPbxManifest({ loadedFiles, manifest }) {
  const packaged = new Map(
    JSON.parse(Buffer.from(manifest).toString("utf8")).elf.map(
      ({ file, sha256 }) => [file, sha256],
    ),
  );
  need(Object.hasOwn(loadedFiles, PBX_DAEMON));
  for (const [file, bytes] of Object.entries(loadedFiles)) {
    need(packaged.get(file) === digestOf(bytes));
  }
  return manifest;
}

// Field: [first stage that can supply it, its format, how it is read].
const SOURCES = {
  runNamespaceHash: [
    "api_db",
    hash,
    async (run) =>
      only(
        (await run.containers(PROCESS_STAGES)).map(
          ({ container }) => container.Config.Labels[RUN_NAMESPACE_LABEL],
        ),
      ),
  ],
  candidateSha: [
    "api_db",
    commitSha,
    async (run) =>
      only(
        (await run.containers(["api_db", "worker"])).map(
          ({ image }) => image.Config.Labels[REVISION_LABEL],
        ),
      ),
  ],
  apiImageDigest: ["api_db", imageDigest, (run) => run.imageOf("api_db")],
  workerImageDigest: ["worker", imageDigest, (run) => run.imageOf("worker")],
  pbxPackageDigest: [
    "asterisk",
    imageDigest,
    async (run) => {
      const files = await run.read("readPbxPackage", "asterisk");
      const manifest = digestOf(runningPbxManifest(files));
      need(digestOf(files.archivedManifest) === manifest);
      return `sha256:${digestOf(files.archive)}`;
    },
  ],
  pbxModuleManifest: [
    "asterisk",
    controlledArtifact,
    async (run) =>
      artifactRef(
        digestOf(
          runningPbxManifest(await run.read("readPbxPackage", "asterisk")),
        ),
      ),
  ],
  schemaVersion: [
    "api_db",
    schemaVersion,
    async (run) => {
      const { rows } = await run
        .resource("api_db")
        .database.query("SELECT version FROM admin.schema_migrations");
      const versions = rows.map(({ version }) => {
        need(/^V\d[0-9A-Z]*$/u.test(version));
        return version.slice(1);
      });
      return versions.sort().at(-1);
    },
  ],
  // Measured by postgres-run.ts on the migrated database.
  migrationSha256: [
    "api_db",
    hash,
    (run) => run.resource("api_db").schema.migrationSha256,
  ],
  fixtureSha256: [
    "api_db",
    hash,
    async (run) => digestOf(await run.read("readFixture", "api_db")),
  ],
  dataSha256: [
    "api_db",
    hash,
    async (run) => {
      const stable = withoutRunValues(run.resource("api_db").dbRunId);
      return manifestSha256(
        Object.fromEntries(
          entriesOf(await run.read("readData", "api_db")).map(
            ([table, rows]) => [table, stableRows(rows, stable)],
          ),
        ),
      );
    },
  ],
  configSha256: [
    "worker",
    hash,
    async (run) => {
      const stable = withoutRunValues(run.resource("api_db").dbRunId);
      const settings = {};
      for (const stage of PROCESS_STAGES) {
        settings[stage] = stableSettings(
          await run.read("readSettings", stage),
          stable,
        );
      }
      return manifestSha256(settings);
    },
  ],
  // The manifest, with each recording's digest taken from the loaded bytes.
  corpusSha256: [
    "asterisk",
    hash,
    async (run) => {
      const corpus = await run.read("readCorpus", "asterisk");
      const manifest = structuredClone(corpus.manifest);
      need(manifest.utterances.length > 0);
      for (const { original, transcoded } of manifest.utterances) {
        for (const asset of [original, transcoded]) {
          asset.sha256 = digestOf(corpus.files[asset.location]);
        }
      }
      return manifestSha256(manifest);
    },
  ],
  promptSha256: [
    "provider",
    hash,
    async (run) => {
      const { instructions } = await run.read("readWorkerContent", "provider");
      need(isText(instructions));
      return digestBytes(instructions);
    },
  ],
  toolSchemaSha256: [
    "provider",
    hash,
    async (run) => {
      const { tools } = await run.read("readWorkerContent", "provider");
      need(Array.isArray(tools) && tools.length > 0);
      return manifestSha256(
        tools.map(({ name, description, parameters }) => {
          need(isText(name));
          return { name, description, parameters };
        }),
      );
    },
  ],
  audioProfile: [
    "provider",
    audioProfile,
    async (run) => ({ ...(await run.read("readAudioProfile", "provider")) }),
  ],
  ...Object.fromEntries(
    ["provider", "model", "region", "protocol"].map((name) => [
      name,
      [
        "provider",
        slug,
        async (run) => (await run.read("readProvider", "provider"))[name],
      ],
    ]),
  ),
};

/** The first stage at which each pinned field can be read back. */
export const FIELD_STAGES = Object.freeze(
  Object.fromEntries(
    Object.entries(SOURCES).map(([name, [stage]]) => [name, stage]),
  ),
);

/** One readback: the acquired stages, and each reader called once per stage. */
function openRun(readers, stages, resource, ctx) {
  const current = stages.at(-1);
  const results = new Map();
  const run = {
    resource(stage) {
      // A stage that is not acquired yet has nothing running to read.
      need(stages.includes(stage));
      const found = stage === current ? resource : ctx?.resources?.get?.(stage);
      need(found !== null && found !== undefined);
      return found;
    },
    read(name, stage) {
      const key = `${name}:${stage}`;
      if (!results.has(key)) {
        results.set(
          key,
          (async () => readers[name](run.resource(stage), { stage, ctx }))(),
        );
      }
      return results.get(key);
    },
    async containerOf(stage) {
      const found = await run.read("inspectContainer", stage);
      need(found.container.State.Running === true);
      need(isText(found.image.Id) && found.container.Image === found.image.Id);
      return found;
    },
    containers: (wanted) =>
      Promise.all(
        wanted.filter((stage) => stages.includes(stage)).map(run.containerOf),
      ),
    async imageOf(stage) {
      const { image } = await run.containerOf(stage);
      return only(
        image.RepoDigests.map((name) => name.slice(name.indexOf("@") + 1)),
      );
    },
  };
  return run;
}

/**
 * Returns `{ api_db, asterisk, worker, provider }`. Each is the
 * `observeResources(resource, ctx)` of that stage's factory and resolves with
 * the pinned fields that can be read once the stage is acquired. It never
 * rejects, because a source's error can quote a URL, a token or a prompt.
 */
export function createResourceReadback(readers) {
  if (
    readers === null ||
    typeof readers !== "object" ||
    Array.isArray(readers)
  ) {
    throw new TypeError("createResourceReadback requires an object of readers");
  }
  for (const [name, reader] of Object.entries(readers)) {
    if (!READER_NAMES.includes(name) || typeof reader !== "function") {
      throw new TypeError("createResourceReadback was given an invalid reader");
    }
  }
  const injected = { ...readers };

  return Object.fromEntries(
    STAGES.map((stageId, index) => {
      const stages = STAGES.slice(0, index + 1);
      return [
        stageId,
        async function observeResources(resource, ctx) {
          const run = openRun(injected, stages, resource, ctx);
          // At the provider stage every process is running. Start its
          // independent observations together and wait for the slowest,
          // including on failure, before release can begin. openRun caches
          // each result for this observation only. The field loop below
          // still validates each pin and omits rejected reads.
          if (stageId === "provider") {
            await Promise.allSettled([
              ...PROCESS_STAGES.map((stage) =>
                run.read("inspectContainer", stage),
              ),
              ...PROCESS_STAGES.map((stage) => run.read("readSettings", stage)),
              run.read("readPbxPackage", "asterisk"),
            ]);
          }
          const observed = {};
          for (const [name, [, format, read]] of Object.entries(SOURCES)) {
            try {
              const value = await read(run);
              format(value, name);
              observed[name] = value;
            } catch {
              // Left out, so that the comparison reports it as missing.
            }
          }
          return observed;
        },
      ];
    }),
  );
}
