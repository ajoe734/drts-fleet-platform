// Only the measured main checkout supplies this adapter. Storage locations
// are independent protected-environment bindings, never URLs from a request.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { verifyArtifactBytes } from "../evidence/store.mjs";
import {
  artifactRef,
  controlledArtifact,
  list,
  manifestBytes,
  manifestSha256,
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
  selectD2Recovery,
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

function bindings(env, missing, selected = roles) {
  const stores = {};
  const buckets = new Set();
  const tokens = new Set([env.GH_TOKEN]);
  if (!env.GH_TOKEN) missing.push("GH_TOKEN");
  for (const role of selected) {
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

class SourceUnavailable extends Error {}
const retryDelays = [0, 1000, 3000];

// Only transport failures are retryable. A readable denial, stale snapshot
// or malformed document must never be replaced by a more convenient answer.
async function retryUnavailable(operation, signal) {
  for (const wait of retryDelays) {
    signal?.throwIfAborted();
    if (wait) await delay(wait, undefined, { signal });
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof SourceUnavailable)) throw error;
    }
  }
  throw new SourceUnavailable();
}

async function request200(url, options) {
  let response;
  try {
    response = await fetch(url, options);
  } catch {
    throw new SourceUnavailable();
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new SourceUnavailable();
  }
  return response;
}

// Keep the approval gate, body reads, both preflights and the grant
// recheck on a single deadline. A new HTTP Date cannot renew an earlier read.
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
  async function read(url, token, limit, signal, storage = false, bodyBytes) {
    clock();
    const response = await request200(url, {
      method: bodyBytes ? "POST" : "GET",
      body: bodyBytes,
      redirect: "error",
      cache: "no-store",
      headers: {
        ...(bodyBytes && { "Content-Type": "application/json" }),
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
      requireRead(!response.redirected && body);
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
      const stream = body.values();
      for (;;) {
        const { done, value: chunk } = await stream.next().catch(() => {
          throw new SourceUnavailable();
        });
        if (done) break;
        length += chunk.length;
        if (length > limit) {
          await stream.return().catch(() => {});
          requireRead(false);
        }
        chunks.push(chunk);
      }
      if (size !== null && length < Number(size)) throw new SourceUnavailable();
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
        Array.isArray(rules[0].reviewers) &&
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
        run.run_attempt === Number(workflow.GITHUB_RUN_ATTEMPT) &&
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

function storageReaders(stores, runId, { read, clock }, unavailable) {
  const prefix = "runs/" + runId + "/1/";
  async function object(role, key, limit) {
    const { token } = stores[role];
    const url = objectUrl(stores[role], key);
    try {
      return (await read(url, token, limit, undefined, true)).bytes;
    } catch (error) {
      unavailable(role);
      throw error;
    }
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
    object,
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

async function preflight(env, io, capture, githubAccess) {
  let reason = "invalid_dispatch";
  try {
    const missing = [];
    const stores = bindings(env, missing);
    if (missing.length)
      return refused("source_configuration_missing " + missing.join(","));
    requireRead(env.D2_CONTROL === undefined);
    const workflow = selectD2Workflow(env);
    const { authorize, get } = githubAccess ?? githubReader(workflow, io.read);
    reason = "github_approval_or_main_policy_unverified";
    await authorize();
    let failedSource;
    const storage = storageReaders(
      stores,
      workflow.GITHUB_RUN_ID,
      io,
      (role) => {
        failedSource = role;
      },
    );
    let grant;
    const result = await preflightD2Control(
      workflow,
      {
        ...storage,
        async readGrant() {
          grant = await storage.readGrant();
          return grant;
        },
        clock: io.clock,
        get,
      },
      capture && ((snapshot) => capture(snapshot, grant)),
    );
    return failedSource
      ? refused("source_unavailable " + failedSource)
      : result;
  } catch {
    return refused(reason);
  }
}

export function preflightProtectedD2(env) {
  return preflight(env, transport());
}

function objectUrl({ bucket }, key) {
  return (
    "https://storage.googleapis.com/storage/v1/b/" +
    bucket +
    "/o/" +
    encodeURIComponent(key) +
    "?alt=media"
  );
}

const base64 = (bytes) => Buffer.from(bytes).toString("base64");
function bytesOf(encoded) {
  const bytes = Buffer.from(encoded, "base64");
  requireRead(base64(bytes) === encoded);
  return new Uint8Array(bytes);
}

// Only these two fields in the private preflight are byte maps. No generic
// type tags in arbitrary GitHub JSON may cause data to be reinterpreted.
function snapshotMaps(control, encode) {
  const copy = structuredClone(control);
  const { hosted, spend } = copy.preflight;
  function convert(entries) {
    if (encode)
      return Array.from(entries, ([uri, bytes]) => [uri, base64(bytes)]);
    const map = new Map(entries.map(([uri, value]) => [uri, bytesOf(value)]));
    requireRead(map.size === entries.length);
    return map;
  }
  hosted.artifacts = convert(hosted.artifacts);
  spend.receipts = convert(spend.receipts);
  return copy;
}

// One private object shared by all attempts. The administrator provisions
// { pending: null, settlements: [] }. A missing object never means zero spend.
// Only the controller can replace it, with the generation it just inspected.
function reservationStore(store) {
  const name = "d2-journal.json";
  const limit = 8 * 1024 * 1024;
  async function current() {
    const { bytes, headers } = await retryUnavailable(() =>
      transport().read(
        objectUrl(store, name),
        store.token,
        limit,
        undefined,
        true,
      ),
    );
    const generation = headers.get("x-goog-generation");
    requireRead(/^[1-9][0-9]*$/u.test(generation));
    const state = parse(bytes);
    requireRead(
      bytes.equals(manifestBytes(state)) &&
        Object.keys(state).length === 2 &&
        Object.hasOwn(state, "pending") &&
        Array.isArray(state.settlements),
    );
    return { state, generation };
  }

  async function write(data, generation) {
    const boundary = randomUUID();
    const metadata = JSON.stringify({
      name,
      cacheControl: "private, no-store",
      contentType: "application/json",
    });
    const part = "--" + boundary + "\r\nContent-Type: application/json\r\n\r\n";
    const response = await request200(
      "https://storage.googleapis.com/upload/storage/v1/b/" +
        store.bucket +
        "/o?uploadType=multipart&ifGenerationMatch=" +
        generation,
      {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        headers: {
          Authorization: "Bearer " + store.token,
          "Content-Type": "multipart/related; boundary=" + boundary,
        },
        body:
          part +
          metadata +
          "\r\n" +
          part +
          data.toString("utf8") +
          "\r\n--" +
          boundary +
          "--\r\n",
        signal: AbortSignal.timeout(15_000),
      },
    );
    await response.body?.cancel().catch(() => {});
    requireRead(!response.redirected);
  }

  async function replace({ state, generation }, creating = false) {
    const data = manifestBytes(state);
    requireRead(data.length <= limit);
    // A lost response can hide a successful write. Read back before every
    // retry and never replay against a different generation. A new launch
    // additionally needs its own successful POST, even for identical bytes.
    for (const wait of creating ? [0] : retryDelays) {
      if (wait) await delay(wait);
      try {
        await write(data, generation);
      } catch (error) {
        if (creating || !(error instanceof SourceUnavailable)) throw error;
      }
      const saved = await current();
      if (saved.generation === generation) continue;
      requireRead(isDeepStrictEqual(saved.state, state));
      return;
    }
    throw new SourceUnavailable();
  }

  async function locked(key) {
    const entry = await current();
    const { pending } = entry.state;
    requireRead(
      pending &&
        Object.entries(key).every(([k, v]) => pending.control[k] === v),
    );
    requireRead(
      manifestSha256(pending.row) === pending.control.budgetReservation.sha256,
    );
    return entry;
  }

  return {
    async reserveOnce(key, control, row, pins) {
      const entry = await current();
      const { pending, settlements } = entry.state;
      // Every launch since the first dispatch has gone through this object.
      // Check both directions at the generation we will replace. A bare
      // history row without a journal entry still costs its full ceiling.
      requireRead(pending === null);
      const { records, receipts } = control.preflight.spend;
      const committed = new Map();
      for (const item of settlements) {
        const { runId, attempt, settledUsdMicros } = item.record;
        requireRead(
          attempt === 1 &&
            runId !== key.runId &&
            !committed.has(runId) &&
            settledUsdMicros > 0,
        );
        committed.set(runId, item);
      }
      for (const record of records) {
        const { runId, attempt, settlementReceipt, settledUsdMicros } = record;
        if (settledUsdMicros === undefined && !settlementReceipt) continue;
        const bytes = receipts.get(settlementReceipt?.uri);
        requireRead(bytes && settledUsdMicros !== undefined);
        // Only the ledger's explicit stopped-before-preflight proof admits 0.
        if (settledUsdMicros === 0) continue;
        const saved = committed.get(runId);
        requireRead(
          isDeepStrictEqual(saved?.record, record) &&
            saved.receiptBytes === base64(bytes) &&
            pins.some(
              (pin) =>
                pin.runId === runId &&
                pin.attempt === attempt &&
                isDeepStrictEqual(pin, saved.pin),
            ),
        );
        committed.delete(runId);
      }
      requireRead(committed.size === 0);
      entry.state.pending = {
        row,
        control: {
          ...snapshotMaps(control, true),
          budgetReservation: artifactRef(manifestSha256(row)),
        },
      };
      await replace(entry, true);
      return { created: true };
    },
    async pending(key) {
      const {
        state: { pending },
      } = await locked(key);
      return {
        control: snapshotMaps(pending.control, false),
        outcome: pending.outcome,
        retained: !!pending.anomaly,
        waiting: pending.waiting,
      };
    },
    async saveOutcome(key, outcome) {
      const entry = await locked(key);
      const { pending } = entry.state;
      requireRead(!pending.outcome && !pending.anomaly);
      pending.outcome = outcome;
      await replace(entry);
    },
    async defer(key, previous, waiting) {
      const entry = await locked(key);
      const { pending } = entry.state;
      requireRead(
        !pending.anomaly && isDeepStrictEqual(pending.waiting, previous),
      );
      pending.waiting = waiting;
      await replace(entry);
    },
    async commitOnce(
      key,
      {
        control,
        outcome,
        originalConclusion,
        record,
        receiptBytes,
        pin,
        waiting,
      },
    ) {
      const entry = await locked(key);
      const { pending } = entry.state;
      requireRead(
        !pending.anomaly &&
          isDeepStrictEqual(pending.waiting, waiting) &&
          isDeepStrictEqual(pending.control, snapshotMaps(control, true)) &&
          isDeepStrictEqual(pending.outcome, outcome),
      );
      entry.state.settlements.push({
        outcome,
        originalConclusion,
        record,
        receiptBytes: base64(receiptBytes),
        pin,
      });
      entry.state.pending = null;
      await replace(entry);
      return true;
    },
    async retain(key, anomaly) {
      const entry = await locked(key);
      const { pending } = entry.state;
      // Raw media remains in its independent private store. Keep the bill,
      // usage, actual record and original byte references, never a new pin.
      const { evidence, bill, ...diagnostic } = anomaly;
      const { artifacts, receiptBytes, ...original } = evidence;
      // A later incomplete read must not erase the original evidence for
      // a higher charge or permit automatic release of a retained hold.
      if (pending.anomaly?.accountedUsdMicros >= anomaly.accountedUsdMicros)
        return;
      pending.anomaly = JSON.parse(
        JSON.stringify({
          ...diagnostic,
          accountedUsdMicros: Math.max(
            anomaly.accountedUsdMicros,
            pending.row.reservedUsdMicros,
          ),
          original,
          artifactUris: artifacts ? [...artifacts.keys()] : [],
          receiptBytes: receiptBytes && base64(receiptBytes),
          costReceipt: bill?.costReceipt,
          costBytes: bill?.costBytes && base64(bill.costBytes),
        }),
      );
      await replace(entry);
    },
  };
}

// Settlement sources are independently provisioned, read-only roles. The
// upload itself supplies neither the publication lock nor the cost or pin.
const finalRoles = [
  "publication",
  "archive",
  "billing",
  "records",
  "pins",
  "receipts",
];
function settlementReaders(stores, status) {
  // The archive consists of many objects. Bound each GET separately and
  // limit the entire readback, including backoff, to three minutes.
  const io = transport();
  let deadline;
  async function object(role, path, limit) {
    deadline ??= AbortSignal.timeout(180_000);
    const store = stores[role];
    if (!store) throw new SourceUnavailable();
    return retryUnavailable(async () => {
      const signal = AbortSignal.any([deadline, AbortSignal.timeout(15_000)]);
      return (
        await io.read(objectUrl(store, path), store.token, limit, signal, true)
      ).bytes;
    }, deadline);
  }
  function unavailable(error) {
    if (error instanceof SourceUnavailable || deadline.aborted)
      status.missing = true;
    else status.invalid = true;
    return null;
  }
  async function original(role, key, limit = maxStagedBytes) {
    const path = "runs/" + key.runId + "/1/" + key.jobId + "/" + role + ".json";
    const data = await object(role, path, limit);
    const value = parse(data);
    requireRead(
      value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        data.equals(manifestBytes(value)),
    );
    status.observed[role] = manifestSha256(value);
    return value;
  }
  async function bytes(role, reference, limit) {
    controlledArtifact(reference, role);
    const data = await object(role, "sha256/" + reference.sha256, limit);
    verifyArtifactBytes(reference, data);
    return data;
  }
  return {
    readStatus: () => structuredClone(status),
    publication: (key) => original("publication", key).catch(unavailable),
    pin: (key) => original("pins", key).catch(unavailable),
    async bill(key) {
      const costReceipt = await original("billing", key).catch(unavailable);
      if (!costReceipt) return null;
      const costBytes = await bytes(
        "billing",
        costReceipt,
        maxStagedBytes,
      ).catch(unavailable);
      if (costBytes) {
        // A pre-publication bill may be reissued with the missing run digest.
        // Pass even malformed bytes to the verifier for overrun detection.
        try {
          const bill = parse(costBytes);
          const { runSha256, ...charges } = bill;
          requireRead(costBytes.equals(manifestBytes(bill)));
          status.observed.charges = manifestSha256(charges);
          if (runSha256 === null) {
            delete status.observed.billing;
            status.missing = true;
          }
        } catch {
          status.invalid = true;
        }
      }
      return { costReceipt, costBytes };
    },
    async ledger(key) {
      const record = await original("records", key).catch(unavailable);
      if (!record) return null;
      // An absent receipt must not obscure an overrun in the row itself.
      const receiptBytes = await bytes(
        "receipts",
        record.settlementReceipt,
        maxReceiptBytes,
      ).catch(unavailable);
      return { record, receiptBytes };
    },
    async material(key) {
      const archive = await original("archive", key, 4 * 1024 * 1024).catch(
        unavailable,
      );
      if (!archive) return null;
      const { source, upload, references } = archive;
      const artifacts = new Map();
      let remaining = 64 * 1024 * 1024;
      try {
        list(controlledArtifact, 1)(references, "archive");
        for (const ref of references) {
          requireRead(!artifacts.has(ref.uri));
          const data = await bytes("archive", ref, remaining);
          remaining -= data.length;
          artifacts.set(ref.uri, data);
        }
      } catch (error) {
        unavailable(error);
        // Still account for any known usage in the source.
        return { source };
      }
      return { source, upload, artifacts };
    },
  };
}

// A protected broker terminates authentication outside the candidate. Its
// command body is a fixed projection. The stop-only identity can never start
// a stage. No URL, token or command comes from the candidate checkout.
export function protectedD2Sources(env, finalize, writeSummary) {
  requireRead(env.D2_CONTROL === undefined && env.D2_EXECUTE === "true");
  const workflow = finalize ? selectD2Recovery(env) : selectD2Workflow(env);
  const missing = [];
  const stores = bindings(env, missing, [
    "journal",
    ...(finalize ? finalRoles : roles),
  ]);
  // Missing settlement readers must not prevent a billing stop. Reject the
  // incomplete role and retain the hold while still reading the other costs.
  if (finalize) {
    for (const role of finalRoles) {
      if (
        missing.some((key) => key.startsWith("D2_" + role.toUpperCase() + "_"))
      )
        delete stores[role];
    }
  }
  const host = env.D2_BROKER_HOST;
  const stop = env.D2_STOP_TOKEN;
  const launch = env.D2_LAUNCH_TOKEN;
  requireRead(
    typeof host === "string" &&
      /^[a-z][a-z0-9-]{1,62}\.us-central1\.run\.app$/u.test(host),
  );
  const tokens = new Set([
    workflow.GH_TOKEN,
    ...Object.values(stores).map((s) => s.token),
  ]);
  for (const token of finalize ? [stop] : [stop, launch]) {
    requireRead(
      typeof token === "string" &&
        /^[!-~]+$/u.test(token) &&
        !tokens.has(token),
    );
    tokens.add(token);
  }
  requireRead(
    finalize
      ? missing.every((key) => !key.startsWith("D2_JOURNAL_"))
      : missing.length === 0,
  );
  const io = transport();
  const { get, authorize } = githubReader(workflow, io.read);
  async function broker(token, message, signal) {
    const { bytes } = await transport().read(
      "https://" + host + "/v1/d2",
      token,
      maxStagedBytes,
      signal,
      true,
      manifestBytes(message),
    );
    const result = parse(bytes);
    requireRead(bytes.equals(manifestBytes(result)));
    return result;
  }
  const journal = reservationStore(stores.journal);
  const status = { missing: false, invalid: false, observed: {} };
  // Recovery can repeat only reads and the broker's idempotent teardown.
  // Keep validation failures distinct from a missing transport response.
  async function confirmed(operation) {
    try {
      return await retryUnavailable(operation);
    } catch (error) {
      if (!(error instanceof SourceUnavailable)) status.invalid = true;
      throw error;
    }
  }
  const common = {
    env: workflow,
    pending: journal.pending,
    stopBilling: (key) =>
      confirmed(() => broker(stop, { action: "stop", key })),
    cleanup: (key) => confirmed(() => broker(stop, { action: "cleanup", key })),
  };
  if (finalize)
    return {
      ...common,
      commitOnce: journal.commitOnce,
      retain: journal.retain,
      defer: journal.defer,
      ...settlementReaders(stores, status),
      get(url, options) {
        return confirmed(async () => {
          if (!url.includes("/jobs?")) await authorize();
          return get(url, { ...options, signal: AbortSignal.timeout(15_000) });
        });
      },
    };
  let checkedGrant;
  return {
    ...common,
    reserveOnce: journal.reserveOnce,
    saveOutcome: journal.saveOutcome,
    get,
    clock: io.clock,
    async preflight() {
      let snapshot;
      const result = await preflight(
        env,
        io,
        (checked, grant) => {
          snapshot = checked;
          checkedGrant = grant;
        },
        { authorize, get },
      );
      requireRead(result.ok && snapshot);
      writeSummary(result.json);
      return snapshot;
    },
    confirm() {
      // A delayed reservation must not survive revocation in the meantime.
      return retryUnavailable(async () => {
        await authorize();
        const { readGrant } = storageReaders(
          stores,
          workflow.GITHUB_RUN_ID,
          io,
          () => {},
        );
        const grant = await readGrant();
        requireRead(
          isDeepStrictEqual(grant, { ...checkedGrant, readAt: grant.readAt }),
        );
      });
    },
    isolated: (command, signal) => broker(launch, command, signal),
  };
}
