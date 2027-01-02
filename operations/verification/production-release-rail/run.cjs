/* eslint-disable @typescript-eslint/no-require-imports -- executable CommonJS rail and production TS loader */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const {
  deployArgs,
  reject,
  railTier,
  railFiles,
  iapAuthorizedMembers,
} = require("./rail.cjs");
const {
  checkPublicEntryPolicies,
  verifyPublicEntry,
} = require("./public-entry.cjs");

function sdk(args) {
  try {
    return execFileSync("gcloud", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    reject(`gcloud ${args.slice(0, 3).join(" ")} (SDK output withheld)`);
  }
}
function imageManifest(plan, directory) {
  const images = {};
  for (const file of fs
    .readdirSync(directory)
    .filter((f) => f.endsWith(".json"))) {
    const item = JSON.parse(
      fs.readFileSync(path.join(directory, file), "utf8"),
    );
    if (
      item.sha !== plan.sha ||
      !plan.builds.some((b) => b.id === item.id) ||
      images[item.id] ||
      !/^sha256:[a-f0-9]{64}$/.test(item.digest)
    )
      reject("image manifest identity");
    images[item.id] = `${plan.registry}/${item.id}@${item.digest}`;
  }
  if (Object.keys(images).length !== plan.builds.length)
    reject("complete release-image manifest");
  return images;
}
function migrate(plan, images, cloud = sdk) {
  const db = plan.services[0].secrets.DATABASE_URL;
  let exists;
  // List is read-only and an authorization failure must not become a create.
  const jobs = JSON.parse(
    cloud([
      "run",
      "jobs",
      "list",
      "--project",
      plan.project,
      "--region",
      plan.region,
      "--format=json",
    ]),
  );
  exists = jobs.some((j) => j.metadata.name === plan.migrationJob);
  cloud([
    "run",
    "jobs",
    exists ? "update" : "create",
    plan.migrationJob,
    "--project",
    plan.project,
    "--region",
    plan.region,
    "--image",
    images.migrate,
    "--set-cloudsql-instances",
    plan.cloudsql,
    "--service-account",
    plan.runtime,
    "--set-secrets",
    `DATABASE_URL=${db}`,
    "--max-retries",
    "0",
    "--tasks",
    "1",
    "--parallelism",
    "1",
    "--quiet",
  ]);
  cloud([
    "run",
    "jobs",
    "execute",
    plan.migrationJob,
    "--project",
    plan.project,
    "--region",
    plan.region,
    "--wait",
    "--quiet",
  ]);
}
const IAP_ACCESSOR_ROLE = "roles/iap.httpsResourceAccessor";
// Make the console's unconditional IAP accessor `user:` members exactly the
// configured list: add the missing ones, then revoke the rest. Service agents,
// groups, other roles and other member types are never touched. A conditional
// accessor binding for a user cannot be reconciled safely, so it fails closed.
// Commands and failures never echo a member (sdk prints only the verb).
function reconcileIapAccessors(plan, service, accessors, cloud) {
  const scope = [
    "--resource-type=cloud-run",
    `--service=${service.name}`,
    "--region",
    plan.region,
    "--project",
    plan.project,
  ];
  let policy;
  try {
    policy = JSON.parse(
      cloud(["iap", "web", "get-iam-policy", ...scope, "--format=json"]),
    );
  } catch {
    reject(`${service.id} IAP accessor policy read`);
  }
  const bindings = (policy?.bindings || []).filter(
    (binding) => binding.role === IAP_ACCESSOR_ROLE,
  );
  const isUser = (member) =>
    typeof member === "string" && member.startsWith("user:");
  if (bindings.some((b) => b.condition && (b.members || []).some(isUser)))
    reject(`${service.id} conditional IAP accessor binding`);
  const key = (member) => member.toLowerCase();
  const current = [
    ...new Map(
      bindings
        .filter((binding) => !binding.condition)
        .flatMap((binding) => binding.members || [])
        .filter(isUser)
        .map((member) => [key(member), member]),
    ).values(),
  ];
  const wanted = new Set(accessors.map(key));
  const present = new Set(current.map(key));
  const change = (verb, member) =>
    cloud([
      "iap",
      "web",
      verb,
      ...scope,
      "--member",
      member,
      "--role",
      IAP_ACCESSOR_ROLE,
      "--condition=None",
      "--quiet",
    ]);
  for (const member of accessors)
    if (!present.has(key(member))) change("add-iam-policy-binding", member);
  for (const member of current)
    if (!wanted.has(key(member))) change("remove-iam-policy-binding", member);
}
function deploy(plan, images, cloud = sdk, { iapMembers } = {}) {
  const staging = plan.tier === "staging";
  // Validate staging IAP accessors before the first mutation; never log them.
  const accessors = staging ? iapAuthorizedMembers(iapMembers) : [];
  if (staging && !/^[1-9][0-9]{5,19}$/.test(String(plan.projectNumber)))
    reject("staging project number");
  for (const service of plan.services) {
    cloud(deployArgs(plan, service, images[service.id]));
    if (staging && service.access === "iap") {
      // Cloud Run direct IAP forwards through its service agent; staff reach
      // the console only through explicit per-service IAP access.
      cloud([
        "run",
        "services",
        "add-iam-policy-binding",
        service.name,
        "--region",
        plan.region,
        "--project",
        plan.project,
        "--member",
        `serviceAccount:service-${plan.projectNumber}@gcp-sa-iap.iam.gserviceaccount.com`,
        "--role",
        "roles/run.invoker",
        "--quiet",
      ]);
      reconcileIapAccessors(plan, service, accessors, cloud);
    }
    if (service.id !== "api") continue;
    // Preserve invoker and IAP gates, with failures visible instead of waived.
    cloud([
      "run",
      "services",
      "add-iam-policy-binding",
      plan.services[0].name,
      "--region",
      plan.region,
      "--project",
      plan.project,
      "--member",
      `serviceAccount:${plan.runtime}`,
      "--role",
      "roles/run.invoker",
      "--quiet",
    ]);
    // The staging api is private Cloud Run IAM only; it has no IAP resource.
    if (staging) continue;
    cloud([
      "iap",
      "web",
      "add-iam-policy-binding",
      "--resource-type=cloud-run",
      `--service=${plan.services[0].name}`,
      "--region",
      plan.region,
      "--project",
      plan.project,
      "--member",
      `serviceAccount:${plan.runtime}`,
      "--role",
      "roles/iap.httpsResourceAccessor",
      "--quiet",
    ]);
  }
}
function assertRevision(plan, service, image, description, revision) {
  const status = description.status;
  const ready = status?.conditions?.find((c) => c.type === "Ready");
  if (
    ready?.status !== "True" ||
    !status.latestReadyRevisionName ||
    status.latestReadyRevisionName !== status.latestCreatedRevisionName
  )
    reject(`${service.id} Ready/latest revision`);
  const traffic = status.traffic || [];
  if (
    traffic.reduce((sum, t) => sum + (t.percent || 0), 0) !== 100 ||
    traffic.some(
      (t) => t.percent > 0 && t.revisionName !== status.latestReadyRevisionName,
    )
  )
    reject(`${service.id} exact revision traffic`);
  if (
    revision.metadata?.name !== status.latestReadyRevisionName ||
    revision.spec?.serviceAccountName !== plan.runtime ||
    revision.status?.conditions?.find((c) => c.type === "Ready")?.status !==
      "True"
  )
    reject(`${service.id} revision readiness/runtime`);
  if (service.id === "api" && plan.egress) {
    const annotations = revision.metadata?.annotations || {};
    let interfaces = [];
    try {
      interfaces = JSON.parse(
        annotations["run.googleapis.com/network-interfaces"] || "[]",
      );
    } catch {
      interfaces = [];
    }
    const base = (value) =>
      String(value || "")
        .split("/")
        .pop();
    if (
      annotations["run.googleapis.com/vpc-access-egress"] !== "all-traffic" ||
      !Array.isArray(interfaces) ||
      !interfaces.some(
        (i) =>
          base(i?.network) === plan.egress.network &&
          base(i?.subnetwork) === plan.egress.subnet,
      )
    )
      reject("api fixed egress network");
  }
  const container = revision.spec.containers?.[0];
  const actualImage = revision.status?.imageDigest;
  if (
    container?.image !== image ||
    actualImage !== image ||
    !container.env?.some(
      (e) => e.name === "DRTS_CANDIDATE_SHA" && e.value === plan.sha,
    )
  )
    reject(`${service.id} exact SHA/image digest`);
  return {
    service: service.id,
    name: service.name,
    revision: status.latestReadyRevisionName,
    image: actualImage,
    sourceSha: plan.sha,
    traffic: 100,
  };
}
function assertProbe(service, response, body) {
  if (response.status !== 200)
    reject(`${service.id} protected smoke HTTP status`);
  if (service.id === "bank-console-web") {
    const lines = body.trim().split(/\r?\n/);
    if (
      !lines[0]?.startsWith("Period,StatementNo,TripID,OrderNo,") ||
      lines.length < 2
    )
      reject("bank-console-web protected CSV contract");
    if (
      !lines.slice(1).some((line) => {
        const columns = line.split(",");
        return (
          columns[0] === service.probe.expect.Period &&
          columns[1] === service.probe.expect.StatementNo
        );
      })
    )
      reject("bank-console-web protected CSV fixture");
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    reject(`${service.id} protected smoke JSON`);
  }
  for (const [key, expected] of Object.entries(service.probe.expect)) {
    const actual = key
      .split(".")
      .reduce((value, part) => value?.[part], parsed);
    if (actual !== expected)
      reject(`${service.id} protected smoke response contract (${key})`);
  }
}
async function verifyAgencyEntry(service, request, transportToken) {
  const headers = transportToken
    ? { Authorization: `Bearer ${transportToken}` }
    : {};
  const records = [];
  for (const [path, marker] of [
    ["/login", "/api/auth/agency/login"],
    ["/invite", "接受機關帳號邀請"],
  ]) {
    const response = await request(`${service.origin}${path}`, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
    });
    if (
      response.status !== 200 ||
      response.headers.get("x-drts-candidate-sha") !==
        service.env.DRTS_CANDIDATE_SHA ||
      !(await response.text()).includes(marker)
    )
      reject(`agency-portal-web ${path} entry contract`);
    records.push({ path, status: response.status, result: "pass" });
  }
  for (const cookie of [undefined, "drts_agency_session=invalid"]) {
    const response = await request(`${service.origin}/api/auth/session`, {
      method: "GET",
      headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) },
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
    });
    let body;
    try {
      body = JSON.parse(await response.text());
    } catch {
      reject("agency-portal-web session denial JSON");
    }
    if (
      response.status !== 401 ||
      body.active !== false ||
      body.error !== "AUTHENTICATION_REQUIRED" ||
      body.data !== undefined
    )
      reject("agency-portal-web session denial contract");
    records.push({
      path: "/api/auth/session",
      credentials: cookie ? "invalid-fixture" : "none",
      status: response.status,
      result: "pass",
    });
  }
  return records;
}
// Staging without smoke fixtures: anonymous requests only, asserting what the
// front door and the Next.js header config actually return. No credentials.
async function verifyAnonymousBoundary(plan, service, request) {
  const response = await request(`${service.origin}/`, {
    method: "GET",
    headers: {},
    redirect: "manual",
    signal: AbortSignal.timeout(30000),
  });
  await response.text();
  const status = response.status;
  const candidate = response.headers?.get("x-drts-candidate-sha") ?? null;
  let kind;
  if (service.access === "public") {
    // Every web app sets x-drts-candidate-sha on /:path* pages; a redirect or
    // not-found answer may come without it but must never carry another SHA.
    if (
      !(status < 500) ||
      (candidate !== null && candidate !== plan.sha) ||
      (status === 200 && candidate !== plan.sha)
    )
      reject(`${service.id} anonymous public entry status/candidate SHA`);
    kind = "anonymous-public-entry";
  } else if (service.access === "iap") {
    if (![302, 401].includes(status))
      reject(`${service.id} anonymous request must be stopped by IAP`);
    kind = "anonymous-iap-denied";
  } else if (service.access === "private") {
    if (![401, 403].includes(status))
      reject(`${service.id} anonymous request must be denied by Cloud Run IAM`);
    kind = "anonymous-invoker-denied";
  } else reject(`staging service access ${service.id}`);
  return { path: "/", status, kind, credentials: "none", result: "pass" };
}
function assertStagingAccess(service, description) {
  const iap =
    description.metadata?.annotations?.["run.googleapis.com/iap-enabled"] ===
    "true";
  if (iap !== (service.access === "iap"))
    reject(`${service.id} staging IAP state`);
}
async function verify(
  plan,
  images,
  {
    cloud = sdk,
    request = fetch,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  } = {},
) {
  const { validateSmokeHeaders } = require("./preflight.cjs");
  const staging = plan.tier === "staging";
  // Only staging may omit authenticated smoke fixtures.
  if (!plan.smokeSecret && !staging) reject("release smoke configuration");
  let headers = null;
  if (plan.smokeSecret) {
    const [secret, version] = plan.smokeSecret.split(":");
    headers = validateSmokeHeaders(
      plan,
      cloud([
        "secrets",
        "versions",
        "access",
        version,
        "--secret",
        secret,
        "--project",
        plan.project,
      ]),
    );
  }
  const evidence = {
    schema: 1,
    tier: plan.tier || "production",
    sourceSha: plan.sha,
    tag: plan.tag,
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT,
    project: plan.project,
    region: plan.region,
    migration:
      process.env.SKIP_MIGRATION === "true" ? "operator-skipped" : "completed",
    services: [],
    publicEntryPolicies: checkPublicEntryPolicies(plan, cloud),
    limits: headers
      ? "Deployment smoke only. No device, provider, legal/manual, restore, or complete end-to-end acceptance."
      : "Staging deployment check only: exact revisions, IAP state and anonymous boundary responses. No authenticated smoke, device, provider, legal/manual, restore, or end-to-end acceptance.",
  };
  for (const service of plan.services) {
    let description;
    for (let attempt = 0; attempt < 24; attempt++) {
      description = JSON.parse(
        cloud([
          "run",
          "services",
          "describe",
          service.name,
          "--region",
          plan.region,
          "--project",
          plan.project,
          "--format=json",
        ]),
      );
      if (
        description.status?.conditions?.some(
          (c) => c.type === "Ready" && c.status === "True",
        ) &&
        description.status.latestCreatedRevisionName ===
          description.status.latestReadyRevisionName
      )
        break;
      if (attempt < 23) await sleep(10000);
    }
    const revision = JSON.parse(
      cloud([
        "run",
        "revisions",
        "describe",
        description.status.latestReadyRevisionName,
        "--region",
        plan.region,
        "--project",
        plan.project,
        "--format=json",
      ]),
    );
    const record = assertRevision(
      plan,
      service,
      images[service.id],
      description,
      revision,
    );
    if (staging) assertStagingAccess(service, description);
    if (!headers) {
      const anonymous = await verifyAnonymousBoundary(plan, service, request);
      // The Agency entry/denial contract needs no credentials on a public host.
      const agencyEntry =
        service.id === "agency-portal-web"
          ? await verifyAgencyEntry(service, request, null)
          : undefined;
      evidence.services.push({
        ...record,
        anonymous,
        ...(agencyEntry ? { agencyEntry } : {}),
      });
      continue;
    }
    const publicEntry = service.publicEntry
      ? await verifyPublicEntry(service, request)
      : undefined;
    const agency = service.id === "agency-portal-web";
    // A non-IAP Agency host can use its custom browser origin while a private
    // Cloud Run invocation must address the actual status.url audience.
    const transportAudience = agency
      ? description.status.url
      : service.transportAudience;
    const publicTransport =
      service.publicEntry ||
      (agency && service.allowUnauthenticated) ||
      service.access === "public";
    const token = publicTransport
      ? null
      : cloud([
          "auth",
          "print-identity-token",
          `--impersonate-service-account=${process.env.DEPLOYER_SERVICE_ACCOUNT}`,
          `--audiences=${transportAudience}`,
          "--include-email",
        ]);
    if (!publicTransport && !token)
      reject(
        `${service.id} signed ${agency ? "Cloud Run" : "IAP"} transport token`,
      );
    const agencyEntry = agency
      ? await verifyAgencyEntry(service, request, token)
      : undefined;
    const response = await request(`${service.origin}${service.probe.path}`, {
      method: "GET",
      headers: {
        ...headers[service.id],
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
    });
    assertProbe(service, response, await response.text());
    evidence.services.push({
      ...record,
      publicEntry,
      ...(agencyEntry ? { agencyEntry } : {}),
      smoke: {
        path: service.probe.path,
        status: response.status,
        predicates: Object.keys(service.probe.expect),
        result: "pass",
      },
    });
  }
  return evidence;
}
async function main() {
  const tier = railTier(process.env.RAIL_TIER);
  const files = railFiles(tier);
  const plan = JSON.parse(fs.readFileSync(files.plan, "utf8"));
  if ((plan.tier || "production") !== tier) reject("release tier");
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  if (sha !== plan.sha || sha !== process.env.SOURCE_SHA)
    reject("checked-out source identity");
  const images = imageManifest(plan, files.images);
  if (process.argv[2] === "migrate") migrate(plan, images);
  else if (process.argv[2] === "deploy")
    deploy(
      plan,
      images,
      sdk,
      tier === "staging"
        ? { iapMembers: process.env.STAGING_IAP_AUTHORIZED_EMAILS }
        : {},
    );
  else if (process.argv[2] === "verify")
    fs.writeFileSync(
      files.evidence,
      JSON.stringify(await verify(plan, images), null, 2),
    );
  else reject("release phase");
}
if (require.main === module)
  main().catch((error) => {
    console.error(
      error.message.startsWith("Missing or invalid production configuration:")
        ? error.message
        : "Production release phase failed; response/credentials withheld.",
    );
    process.exitCode = 1;
  });
module.exports = {
  imageManifest,
  migrate,
  deploy,
  assertRevision,
  assertProbe,
  verifyAgencyEntry,
  verifyAnonymousBoundary,
  verify,
};
