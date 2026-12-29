// Only the measured main checkout supplies this adapter. Storage locations
// are independent protected-environment bindings, never URLs from a request.
import { isDeepStrictEqual } from "node:util";
import {
  artifactRef,
  controlledArtifact,
  list,
  manifestBytes,
  nat,
  positive,
  shape,
} from "../evidence/format.mjs";
import policy from "./d2-approval.json" with { type: "json" };
import { MAX_READBACK_AGE_SECONDS } from "./d2-approval.mjs";
import {
  maxMaterialBytes,
  maxReceiptBytes,
  maxStagedBytes,
  preflightD2Control,
  selectD2Workflow,
} from "./d2-control.mjs";

const github = "https://api.github.com/repos/ajoe734/drts-fleet-platform/";
const environment = "environments/" + policy.environment;
const roles = [
  "plan",
  "grant",
  "deployment",
  "rates",
  "artifacts",
  "records",
  "pins",
  "receipts",
];

function requireRead(ok) {
  if (!ok) throw new Error("unverified");
}

function bindings(env, missing) {
  const stores = {};
  const buckets = new Set();
  const tokens = new Set([env.GH_TOKEN]);
  if (!env.GH_TOKEN) missing.push("GH_TOKEN");
  for (const role of roles) {
    const key = "D2_" + role.toUpperCase();
    const bucket = env[key + "_BUCKET"];
    const token = env[key + "_TOKEN"];
    if (
      !bucket ||
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(bucket) ||
      buckets.has(bucket)
    )
      missing.push(key + "_BUCKET");
    if (!token || !/^[!-~]+$/u.test(token) || tokens.has(token))
      missing.push(key + "_TOKEN");
    buckets.add(bucket);
    tokens.add(token);
    stores[role] = { bucket, token };
  }
  return stores;
}

// Keep the approval gate, body reads, both preflights and the final grant
// check on a single deadline. A new HTTP Date cannot renew an earlier read.
function transport() {
  const maxAge = MAX_READBACK_AGE_SECONDS * 1000;
  const deadline = AbortSignal.timeout(maxAge);
  let oldest = Date.now();
  let last = oldest;
  function clock() {
    deadline.throwIfAborted();
    const now = Date.now();
    requireRead(now >= last && now - oldest <= maxAge);
    last = now;
    return new Date(now).toISOString();
  }
  async function read(url, token, limit, signal, storage = false) {
    clock();
    const response = await fetch(url, {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      headers: {
        Accept: storage ? "*/*" : "application/vnd.github+json",
        "Accept-Encoding": "identity",
        "Cache-Control": "no-cache, no-store",
        Authorization: "Bearer " + token,
      },
      signal: AbortSignal.any([
        deadline,
        signal ?? AbortSignal.timeout(15_000),
      ]),
    });
    const { headers, body } = response;
    try {
      requireRead(response.status === 200 && !response.redirected && body);
      requireRead(
        !headers.has("content-range") && !headers.has("content-encoding"),
      );
      requireRead(!headers.has("age") || headers.get("age") === "0");
      if (storage) {
        requireRead(
          !headers.has("link") &&
            /(?:^|,)\s*no-store\s*(?:,|$)/iu.test(headers.get("cache-control")),
        );
      }
      const date = Date.parse(headers.get("date"));
      requireRead(date <= Date.parse(clock()));
      oldest = Math.min(oldest, date);
      clock();
      const size = headers.get("content-length");
      if (size !== null) requireRead(Number(size) <= limit);
      let length = 0;
      const chunks = [];
      for await (const chunk of body) {
        length += chunk.length;
        requireRead(length <= limit);
        chunks.push(chunk);
      }
      requireRead(length > 0 && (size === null || length === Number(size)));
      clock();
      return { headers, bytes: Buffer.concat(chunks, length) };
    } finally {
      if (body && !body.locked) await body.cancel().catch(() => {});
    }
  }
  return { clock, read };
}

const parse = (bytes) =>
  JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
const owner = (user) =>
  user?.login === policy.approver.login && user.id === policy.approver.id;

function githubReader(workflow, read) {
  const { GH_TOKEN, GITHUB_RUN_ID, GITHUB_SHA } = workflow;
  const current = "actions/runs/" + GITHUB_RUN_ID;
  async function request(path, signal) {
    const { headers, bytes } = await read(
      github + path,
      GH_TOKEN,
      8 * 1024 * 1024,
      signal,
    );
    if (!path.includes("?")) requireRead(!headers.has("link"));
    return { headers, value: parse(bytes) };
  }

  let environmentId;
  async function verifyEnvironment(settings) {
    positive(settings.id, "environment.id");
    environmentId ??= settings.id;
    const branch = settings.deployment_branch_policy;
    const rules = settings.protection_rules.filter(
      (rule) => rule.type === "required_reviewers",
    );
    requireRead(
      settings.name === policy.environment &&
        settings.id === environmentId &&
        typeof settings.can_admins_bypass === "boolean" &&
        rules.length === 1 &&
        typeof rules[0].prevent_self_review === "boolean" &&
        rules[0].reviewers.length === 1 &&
        rules[0].reviewers[0].type === "User" &&
        owner(rules[0].reviewers[0].reviewer) &&
        branch?.custom_branch_policies === true &&
        branch.protected_branches === false,
    );
    const { value } = await request(
      environment + "/deployment-branch-policies",
    );
    const policies = value.branch_policies;
    requireRead(
      value.total_count === 1 &&
        Array.isArray(policies) &&
        policies.length === 1 &&
        policies[0].type === "branch" &&
        policies[0].name === "main",
    );
  }

  async function authorize() {
    const { value: run } = await request(current);
    requireRead(
      run.id === Number(GITHUB_RUN_ID) &&
        run.run_attempt === 1 &&
        run.status === "in_progress" &&
        run.event === "workflow_dispatch" &&
        run.path === ".github/workflows/voice-audio-e2e.yml" &&
        run.repository.full_name === workflow.GITHUB_REPOSITORY &&
        run.head_branch === "main" &&
        run.head_sha === GITHUB_SHA,
    );
    const { value: history } = await request(current + "/approvals");
    const { value: settings } = await request(environment);
    await verifyEnvironment(settings);
    const reviews = history.filter((row) =>
      row.environments.some((env) => env.name === policy.environment),
    );
    requireRead(
      reviews.length > 0 &&
        reviews.every(
          (row) =>
            row.state === "approved" &&
            owner(row.user) &&
            row.environments.every(
              (env) =>
                env.name !== policy.environment || env.id === settings.id,
            ),
        ),
    );
  }

  async function get(url, options) {
    requireRead(
      url.startsWith(github) &&
        options.method === "GET" &&
        options.redirect === "error",
    );
    const path = url.slice(github.length);
    const { headers, value } = await request(path, options.signal);
    if (path === environment) await verifyEnvironment(value);
    return { headers, status: 200, redirected: false, json: async () => value };
  }
  return { authorize, get };
}

function storageReaders(stores, runId, { read, clock }) {
  const prefix = "runs/" + runId + "/1/";
  async function object(role, key, limit) {
    const { bucket, token } = stores[role];
    const url =
      "https://storage.googleapis.com/storage/v1/b/" +
      bucket +
      "/o/" +
      encodeURIComponent(key) +
      "?alt=media";
    return (await read(url, token, limit, undefined, true)).bytes;
  }
  // One complete, canonical object per inventory. A partial page, repeated
  // JSON member, stored readAt or an extra field is never a fresh snapshot.
  async function snapshot(role, root = prefix) {
    const readAt = clock();
    const bytes = await object(role, root + role + ".json", maxStagedBytes);
    const value = parse(bytes);
    requireRead(
      bytes.equals(manifestBytes(value)) && !Object.hasOwn(value, "readAt"),
    );
    return { ...value, readAt };
  }
  let remainingReceipts = maxReceiptBytes;
  return {
    readPlan: () => snapshot("plan"),
    readGrant: () => snapshot("grant"),
    readDeployment: () => snapshot("deployment"),
    readRates: () => snapshot("rates"),
    readRecords: () => snapshot("records", ""),
    readPins: () => snapshot("pins", ""),
    async readArtifacts() {
      const { readAt, ...index } = await snapshot("artifacts");
      shape({ totalCount: nat, rows: list(controlledArtifact, 2) })(
        index,
        "artifacts",
      );
      requireRead(index.rows.length === index.totalCount);
      let remaining = maxMaterialBytes;
      const rows = [];
      for (const reference of index.rows) {
        const bytes = await object(
          "artifacts",
          "sha256/" + reference.sha256,
          remaining,
        );
        remaining -= bytes.length;
        rows.push({ reference, bytes });
      }
      return { readAt, totalCount: index.totalCount, rows };
    },
    async readReceipt(uri) {
      const readAt = clock();
      const { sha256, uri: expected } = artifactRef(uri.slice(-64));
      requireRead(uri === expected);
      const bytes = await object(
        "receipts",
        "sha256/" + sha256,
        remainingReceipts,
      );
      remainingReceipts -= bytes.length;
      return { readAt, bytes };
    },
  };
}

function refused(reason) {
  return { ok: false, reason, liveAuthorized: false, livePasses: 0 };
}

export async function preflightProtectedD2(env) {
  let reason = "invalid_dispatch";
  try {
    const missing = [];
    const stores = bindings(env, missing);
    if (missing.length)
      return refused("source_configuration_missing " + missing.join(","));
    requireRead(env.D2_CONTROL === undefined);
    const workflow = selectD2Workflow(env);
    const io = transport();
    const { authorize, get } = githubReader(workflow, io.read);
    reason = "github_approval_or_main_policy_unverified";
    await authorize();
    const storage = storageReaders(stores, workflow.GITHUB_RUN_ID, io);
    let original;
    const result = await preflightD2Control(workflow, {
      ...storage,
      clock: io.clock,
      get,
      async readGrant() {
        const { readAt, ...grant } = await storage.readGrant();
        original = grant;
        return { readAt, ...grant };
      },
    });
    if (!result.ok) return result;
    reason = "grant_changed";
    const { readAt, ...grant } = await storage.readGrant();
    requireRead(readAt && isDeepStrictEqual(grant, original));
    io.clock();
    return result;
  } catch {
    return refused(reason);
  }
}
