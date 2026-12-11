/** Offline source reconciliation. Never admits calls or emits live metrics. */
import fs from "node:fs";
import { createPublicKey } from "node:crypto";

const ROLES = ["carrier", "provider", "gcp", "human"];
const SOURCES = {
  carrier: "carrier_usage_ledger",
  provider: "provider_usage_ledger",
  gcp: "gcp_billing_export",
  human: "human_handling_records",
};
const BINDING = [
  "run",
  "candidate_sha",
  "authorization_sha256",
  "candidate_id",
  "runtime_profile_sha256",
  "measurement_sha256",
];
const opaque = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value);
const micros = (value) => Number.isSafeInteger(value) && value >= 0;

// Limit untrusted files and refuse pipes/devices, including in offline mode.
function readBundle(file, gate) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    gate(
      stat.isFile() && stat.size > 0 && stat.size <= 2 * 1024 * 1024,
      "Source bundle size is invalid.",
    );
    const bytes = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    gate(size === stat.size, "Source bundle changed while reading.");
    return JSON.parse(bytes.subarray(0, size).toString("utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

export function reconcileSourceReceipts({
  options,
  authority,
  evidence,
  ledgerKeys,
  helpers,
}) {
  const {
    gate,
    exactFields,
    sha256,
    decodeSignedArtifact,
    verifySignedEnvelope,
    sameHostedRun,
    utcTimestamp,
    measurementDigest,
  } = helpers;
  const report = evidence.data;
  const approval = authority.data;
  const files = Object.fromEntries(
    ROLES.map((role) => [role, options[`${role}Records`]]),
  );
  gate(
    Boolean(files.carrier) === Boolean(files.provider),
    "Both carrier and provider source bundles are required together.",
  );
  gate(
    files.carrier || (!files.gcp && !files.human),
    "Cloud/human reconciliation requires both usage sources.",
  );
  if (!files.carrier)
    return {
      scoring_status: "pending_source_verification",
      cost_status: "missing",
      missing_sources: ROLES,
    };

  // The root and registry location are provisioned by the verifier operator,
  // outside the executor's CLI/artifacts. Keys embedded in receipts are never
  // used as trust anchors. A caller-controlled environment can establish only
  // an offline fixture; this module cannot grant live evidence status.
  const trusted = decodeSignedArtifact(
    process.env.UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY,
    process.env.UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY,
    "Independent source trust registry",
  );
  const registry = trusted.data;
  gate(
    exactFields(registry, [
      "schema_version",
      "evidence_class",
      "candidate_sha",
      "authorization_sha256",
      "run",
      "authority_key_sha256",
      "executor_key_sha256",
      "sources",
      "batches",
    ]) &&
      registry.schema_version === 1 &&
      registry.evidence_class === "offline_source_trust_registry" &&
      registry.candidate_sha === approval.candidate_sha &&
      registry.authorization_sha256 === authority.digest &&
      sameHostedRun(registry.run, approval.run),
    "Source trust registry does not bind this approved run.",
  );
  gate(
    registry.authority_key_sha256 === sha256(authority.key) &&
      registry.executor_key_sha256 === sha256(evidence.key),
    "Registry does not pin the approval/executor identities.",
  );
  const keyBytes = (pem) => {
    const key = createPublicKey(pem);
    gate(key.asymmetricKeyType === "ed25519", "Source keys must be Ed25519.");
    return key.export({ type: "spki", format: "der" });
  };
  const allKeys = [
    trusted.key,
    authority.key,
    evidence.key,
    keyBytes(ledgerKeys.carrierKeyPem),
    keyBytes(ledgerKeys.providerKeyPem),
  ];
  const identities = new Set();
  gate(
    exactFields(registry.sources, ROLES),
    "Registry must declare four independent source roles.",
  );
  for (const role of ROLES) {
    const source = registry.sources[role];
    gate(
      exactFields(source, [
        "identity",
        "source",
        "public_key",
        "ledger_key_sha256",
      ]) &&
        opaque(source.identity) &&
        !identities.has(source.identity) &&
        source.source === SOURCES[role],
      "Invalid or shared source identity/role.",
    );
    identities.add(source.identity);
    allKeys.push(keyBytes(source.public_key));
    const ledgerKey =
      role === "carrier"
        ? ledgerKeys.carrierKeyPem
        : role === "provider"
          ? ledgerKeys.providerKeyPem
          : null;
    gate(
      source.ledger_key_sha256 ===
        (ledgerKey ? sha256(keyBytes(ledgerKey)) : null),
      "Registry does not pin the source-specific ledger key.",
    );
  }
  gate(
    new Set(allKeys.map(sha256)).size === allKeys.length,
    "Root, approval, executor, ledger and source signers must all be distinct.",
  );

  const bindingMatches = (item, entry) =>
    sameHostedRun(item.run, report.run) &&
    item.candidate_sha === report.candidate_sha &&
    item.authorization_sha256 === authority.digest &&
    item.candidate_id === entry.candidate_id &&
    item.runtime_profile_sha256 === entry.runtime_profile_sha256 &&
    item.measurement_sha256 === measurementDigest(entry);
  const entries = new Map(
    report.profiles.map((entry) => [entry.candidate_id, entry]),
  );
  const batches = new Map();
  const globalCalls = new Set();
  const globalBatches = new Set();
  gate(
    Array.isArray(registry.batches) && registry.batches.length === entries.size,
    "Registry batch coverage is incomplete.",
  );
  for (const batch of registry.batches) {
    const entry = entries.get(batch.candidate_id);
    gate(
      exactFields(batch, [...BINDING, "batch_id", "calls"]) &&
        entry &&
        bindingMatches(batch, entry) &&
        !batches.has(batch.candidate_id) &&
        opaque(batch.batch_id) &&
        !globalBatches.has(batch.batch_id) &&
        Array.isArray(batch.calls) &&
        batch.calls.length === entry.cases.length,
      "Approved call batch binding is invalid.",
    );
    const scenarios = new Map(
      entry.cases.map((item) => [item.scenario_id, item.input_audio_sha256]),
    );
    for (const call of batch.calls) {
      gate(
        exactFields(call, ["call_id", "scenario_id", "input_audio_sha256"]) &&
          opaque(call.call_id) &&
          !globalCalls.has(call.call_id) &&
          scenarios.has(call.scenario_id) &&
          scenarios.get(call.scenario_id) === call.input_audio_sha256,
        "Approved call batch has duplicate or unapproved calls.",
      );
      globalCalls.add(call.call_id);
      scenarios.delete(call.scenario_id);
    }
    globalBatches.add(batch.batch_id);
    batches.set(batch.candidate_id, batch);
  }

  const resolved = Object.fromEntries(ROLES.map((role) => [role, new Map()]));
  const seenRows = new Set();
  const safeSum = (amounts) => {
    let total = 0;
    for (const amount of amounts) {
      gate(
        micros(amount) && Number.isSafeInteger(total + amount),
        "Source amount exceeds integer micros precision.",
      );
      total += amount;
    }
    return total;
  };
  for (const role of ROLES) {
    if (!files[role]) continue;
    const bundle = readBundle(files[role], gate);
    gate(
      exactFields(bundle, ["schema_version", "receipts"]) &&
        bundle.schema_version === 1 &&
        Array.isArray(bundle.receipts) &&
        bundle.receipts.length === entries.size,
      `${role} source bundle coverage is incomplete.`,
    );
    const source = registry.sources[role];
    for (const envelope of bundle.receipts) {
      const verified = verifySignedEnvelope(
        envelope,
        source.public_key,
        `${role} source records`,
      );
      const item = verified.data;
      const entry = entries.get(item.candidate_id);
      const batch = batches.get(item.candidate_id);
      gate(
        exactFields(item, [
          "schema_version",
          ...BINDING,
          "source",
          "identity",
          "batch_id",
          "currency",
          "period",
          "allocation",
          "rows",
        ]) &&
          item.schema_version === 1 &&
          entry &&
          bindingMatches(item, entry) &&
          !resolved[role].has(item.candidate_id) &&
          item.batch_id === batch.batch_id &&
          item.source === source.source &&
          item.identity === source.identity &&
          item.currency === approval.currency,
        `${role} source records do not match approved batch, measurement, identity or currency.`,
      );
      gate(
        exactFields(item.period, ["start", "end"]) &&
          utcTimestamp(item.period.start) <= utcTimestamp(report.started_at) &&
          utcTimestamp(item.period.end) >= utcTimestamp(report.finished_at) &&
          utcTimestamp(item.period.start) < utcTimestamp(item.period.end),
        "Source accounting period must cover the measured run.",
      );
      gate(
        Array.isArray(item.rows) && item.rows.length > 0,
        "An empty source record set cannot establish zero cost.",
      );
      for (const row of item.rows) {
        const rowKey = `${role}:${row.record_id}`;
        gate(
          opaque(row.record_id) &&
            !seenRows.has(rowKey) &&
            micros(row.amount_micros),
          "Duplicate source pricing row or invalid integer micros.",
        );
        seenRows.add(rowKey);
      }
      const rawTotal = safeSum(item.rows.map((row) => row.amount_micros));
      const calls = new Map(batch.calls.map((call) => [call.call_id, call]));
      let amount = rawTotal;
      let status = "reconciled";
      if (role !== "gcp") {
        gate(
          item.allocation === null && item.rows.length === calls.size,
          "Per-call source records must cover the exact approved call denominator.",
        );
        for (const row of item.rows) {
          const fields = ["record_id", "call_id", "amount_micros"];
          if (role === "human") fields.push("handled", "handling_seconds");
          gate(
            exactFields(row, fields) && calls.has(row.call_id),
            "Duplicate, missing or cross-batch call pricing.",
          );
          const call = calls.get(row.call_id);
          if (role === "human") {
            const measured = entry.cases.find(
              (value) => value.scenario_id === call.scenario_id,
            );
            gate(
              typeof row.handled === "boolean" &&
                micros(row.handling_seconds) &&
                (row.handled
                  ? row.handling_seconds > 0 && row.amount_micros > 0
                  : row.handling_seconds === 0 && row.amount_micros === 0) &&
                (measured.outcome !== "handoff_human" || row.handled),
              "Human zero requires explicit independent no-handling records; handoffs require actual handling and cost.",
            );
          }
          calls.delete(row.call_id);
        }
      } else {
        gate(
          item.rows.every((row) =>
            exactFields(row, ["record_id", "amount_micros"]),
          ),
          "Cloud rows contain unknown fields.",
        );
        // Shared cloud cost is allocated uniformly over the independently
        // attested scope. No inferred rate, empty denominator or rounded zero.
        const allocation = item.allocation;
        gate(
          allocation === null ||
            exactFields(allocation, [
              "method",
              "scope_id",
              "candidate_sha",
              "candidate_id",
              "denominator_call_ids",
              "allocated_call_ids",
            ]),
          "Invalid cloud allocation schema.",
        );
        gate(
          !allocation ||
            (allocation.candidate_sha === report.candidate_sha &&
              allocation.candidate_id === entry.candidate_id),
          "Cloud allocation belongs to a different candidate/profile.",
        );
        const uniqueIds = (ids) =>
          Array.isArray(ids) &&
          ids.length > 0 &&
          ids.every(opaque) &&
          new Set(ids).size === ids.length;
        if (allocation) {
          for (const ids of [
            allocation.denominator_call_ids,
            allocation.allocated_call_ids,
          ]) {
            gate(
              !Array.isArray(ids) ||
                ids.every((id) => !globalCalls.has(id) || calls.has(id)),
              "Cloud allocation mixes calls from another approved batch/profile.",
            );
          }
        }
        const allocatable =
          allocation &&
          allocation.method === "equal_per_call" &&
          opaque(allocation.scope_id) &&
          allocation.candidate_sha === report.candidate_sha &&
          allocation.candidate_id === entry.candidate_id &&
          uniqueIds(allocation.denominator_call_ids) &&
          uniqueIds(allocation.allocated_call_ids) &&
          allocation.allocated_call_ids.length === calls.size &&
          allocation.allocated_call_ids.every((id) => calls.has(id)) &&
          allocation.allocated_call_ids.every((id) =>
            allocation.denominator_call_ids.includes(id),
          ) &&
          // Calls assigned to another evaluated profile cannot be hidden in this scope.
          allocation.denominator_call_ids.every(
            (id) => !globalCalls.has(id) || calls.has(id),
          );
        if (allocatable) {
          const numerator = BigInt(rawTotal) * BigInt(calls.size);
          const denominator = BigInt(allocation.denominator_call_ids.length);
          if (numerator % denominator === 0n)
            amount = Number(numerator / denominator);
          else status = "unallocatable";
        } else status = "unallocatable";
        if (status === "unallocatable") amount = null;
      }
      if (role === "carrier" || role === "provider") {
        const ledger = verifySignedEnvelope(
          entry.billing[role],
          role === "carrier"
            ? ledgerKeys.carrierKeyPem
            : ledgerKeys.providerKeyPem,
          `${role} billing ledger`,
        ).data;
        gate(
          ledger.source === item.source &&
            ledger.evidence_sha256 === verified.digest &&
            ledger.amount_micros === amount,
          "Independent raw content digest or amount does not match billing evidence_sha256/amount_micros.",
        );
      }
      resolved[role].set(item.candidate_id, {
        status,
        amount_micros: amount,
        source: item.source,
        identity: item.identity,
        evidence_sha256: verified.digest,
        batch_id: item.batch_id,
        period: item.period,
        allocation: item.allocation,
        call_denominator: batch.calls.length,
      });
    }
  }
  const profiles = report.profiles.map((entry) => {
    const sources = Object.fromEntries(
      ROLES.map((role) => [
        role,
        resolved[role].get(entry.candidate_id) || {
          status: "missing",
          amount_micros: null,
        },
      ]),
    );
    const subtotal = safeSum([
      sources.carrier.amount_micros,
      sources.provider.amount_micros,
    ]);
    const complete = ROLES.every(
      (role) => sources[role].status === "reconciled",
    );
    const total = complete
      ? safeSum(ROLES.map((role) => sources[role].amount_micros))
      : null;
    return {
      candidate_id: entry.candidate_id,
      batch_id: batches.get(entry.candidate_id).batch_id,
      currency: approval.currency,
      sources,
      cost_status: complete ? "complete" : "partial",
      reconciled_usage_subtotal_micros: subtotal,
      offline_full_cost_micros: total,
      // Exact rational micros per call; no silent integer rounding.
      offline_full_cost_per_call: complete
        ? { numerator_micros: total, denominator_calls: entry.cases.length }
        : null,
    };
  });
  return {
    scoring_status: "offline_sources_reconciled",
    source_registry_sha256: trusted.digest,
    cost_status: profiles.every((profile) => profile.cost_status === "complete")
      ? "complete"
      : "partial",
    profiles,
  };
}
