import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COLLECT_EXIT_CODES,
  DATABASE_URL_ENV,
  nodeEvidenceFileOps,
  runCollectCommand,
  type CollectReport,
  type EvidenceFileOps,
} from "../../../e2e/system-remediation/sr-live-push-001/collect-live-push-evidence";
import {
  computePartnerEndpointFingerprint,
  computePartnerNotificationWireBytes,
  computePartnerNotificationWireHash,
  evaluateSyntheticLivePushBundle,
  loadAndEvaluateLayerFromEnv,
  type LivePushAcceptanceBundle,
} from "../../../e2e/system-remediation/sr-live-push-001/evidence";
import {
  LAYER_B_READBACK_QUERIES,
  LAYER_B_READBACK_TRANSACTION_SQL,
  type LayerBDeliveryCapture,
  type LayerBPersistentRows,
  type LayerBReadbackCaptures,
  type LayerBReadbackQueryClient,
} from "../../../e2e/system-remediation/sr-live-push-001/layer-b-readback";
import {
  LAYER_C_READBACK_QUERIES,
  type LayerCReadbackCaptures,
  type ReferralEmbedHandoffRow,
} from "../../../e2e/system-remediation/sr-live-push-001/layer-c-readback";
import {
  BASE_SHA,
  CANDIDATE_SHA,
  OTHER_SHA,
  createSyntheticBundle,
} from "./partner-event-fixtures";

const REPO_ROOT = resolve(__dirname, "../../../..");
const COLLECTOR = join(
  REPO_ROOT,
  "tests/e2e/system-remediation/sr-live-push-001/collect-live-push-evidence.ts",
);
const DB_PASSWORD = "Unit-Db-Pa55-7c41";
const DB_URL = `postgresql://collector:${DB_PASSWORD}@db.unit.invalid:5432/drts_unit`;
const DRIVER_ERROR = `FATAL: password authentication failed for "collector" using ${DB_URL} detail=Bearer driver-secret-token-0001`;
const NOW = new Date("2026-12-13T10:20:00.000Z");
const { begin, commit, rollback } = LAYER_B_READBACK_TRANSACTION_SQL;

interface Fixture {
  bundle: LivePushAcceptanceBundle;
  rows: LayerBPersistentRows & { handoffRows: ReferralEmbedHandoffRow[] };
  authorization: Record<"layerB" | "layerC", Record<string, unknown>>;
  captures: { layerB: LayerBReadbackCaptures; layerC: LayerCReadbackCaptures };
  deliveryIds: string[];
  nonDeliveryIds: string[];
  orderIds: string[];
}

/**
 * The same records with every synthetic marker renamed, so that the formal
 * verdict can be exercised. Still made-up data; it never leaves the test.
 */
function renameSyntheticMarkers(
  source: LivePushAcceptanceBundle,
): LivePushAcceptanceBundle {
  const bundle = JSON.parse(
    JSON.stringify(source)
      .replaceAll("notify-sandbox.partner-example.com", "hooks.pilot-unit.tw")
      .replaceAll("SYNTH", "PILOT")
      .replaceAll("synth", "pilot"),
  ) as LivePushAcceptanceBundle;
  bundle.evidenceSource = "live_authorized";
  bundle.isSynthetic = false;
  const layerB = bundle.layerB!;
  const binding = layerB.bindingSnapshot!;
  const fingerprint = computePartnerEndpointFingerprint({
    url: layerB.authorization!.endpointUrl,
    events: binding.endpointEvents,
    secretVersion: binding.secretVersion,
    ownerRef: null,
  });
  binding.validatedEndpointFingerprint = fingerprint;
  binding.currentEndpointFingerprint = fingerprint;
  binding.activationTransition!.validatedEndpointFingerprint = fingerprint;
  for (const delivery of layerB.deliveries!) {
    const hash = computePartnerNotificationWireHash(delivery.wirePayload);
    delivery.wirePayloadHash = hash;
    delivery.deliveryContext.wirePayloadHash = hash;
    delivery.deliveryContext.endpointFingerprint = fingerprint;
    for (const attempt of delivery.attempts ?? []) {
      attempt.wirePayloadHash = hash;
      attempt.wirePayloadBytes = computePartnerNotificationWireBytes(
        delivery.wirePayload,
      );
    }
  }
  return bundle;
}

/** Turns an evidence bundle back into the rows and captures it came from. */
function createFixture(shape: "synthetic" | "live-shaped"): Fixture {
  const synthetic = createSyntheticBundle();
  const bundle =
    shape === "synthetic" ? synthetic : renameSyntheticMarkers(synthetic);
  const layerB = bundle.layerB!;
  const layerC = bundle.layerC!;
  const binding = layerB.bindingSnapshot!;
  const { attemptTimeoutMs, maxAckBodyBytes, ...retryPolicy } =
    binding.retryPolicySnapshot!;
  const rows: Fixture["rows"] = {
    entry: {
      entry_slug: binding.entrySlug,
      tenant_id: binding.tenantId,
      partner_id: binding.partnerId,
      status: "active",
    },
    binding: {
      entry_slug: binding.entrySlug,
      binding_id: binding.bindingId,
      tenant_id: binding.tenantId,
      partner_id: binding.partnerId,
      webhook_id: binding.webhookId,
      version: binding.version,
      state: "ready",
      purpose: "passenger_notification",
      event_types: binding.bindingEventTypes,
      schema_version: "1.0",
      acknowledgement_policy: "durable_partner_acceptance_v1",
      validated_endpoint_fingerprint: binding.validatedEndpointFingerprint,
      validated_at: "2026-12-13T09:56:00.000000+00",
      updated_at: "2026-12-13T09:57:00.000000+00",
    },
    webhookEndpoint: {
      webhook_id: binding.webhookId,
      tenant_id: binding.tenantId,
      status: "active",
      url: layerB.authorization!.endpointUrl,
      events: binding.endpointEvents,
      secret_version: binding.secretVersion,
      owner_ref: null,
      retry_policy: retryPolicy,
    },
    outboxRows: [],
    deliveryContextRows: [],
    routeRows: [],
    claimRows: [],
    receiptRows: [],
    handoffRows: [],
  };
  const push = <T>(list: readonly T[], row: T) => (list as T[]).push(row);
  const deliveries: Record<string, LayerBDeliveryCapture> = {};

  for (const d of layerB.deliveries!) {
    push(rows.outboxRows, {
      outbox_id: d.outboxId,
      order_id: d.orderId,
      event_type: d.eventType,
      assignment_version: d.wirePayload.data.assignment_version ?? null,
      partner_notification: {
        deliveryTarget: "partner_endpoint",
        deliveryStage: "partner_accepted",
        downstreamStatus: "unknown",
        receiptId: d.ack.receipt_id,
        failureReason: null,
        retryDisposition: "none",
        expiresAt: d.deliveryContext.expiresAtUtc,
      },
      channel_routing: null,
      status: "delivered",
      attempt_count: d.outbox.attemptCount,
      next_attempt_at: d.outbox.nextAttemptAtUtc!,
      created_at: d.timestamps.queuedAtUtc,
      delivered_at: d.outbox.deliveredAtUtc,
    });
    push(rows.deliveryContextRows, {
      outbox_id: d.outboxId,
      delivery_id: d.deliveryId,
      order_id: d.orderId,
      entry_slug: d.entrySlug,
      tenant_id: d.tenantId,
      partner_id: d.partnerId,
      binding_id: binding.bindingId,
      binding_version: d.deliveryContext.bindingVersion,
      webhook_id: binding.webhookId,
      endpoint_fingerprint: d.deliveryContext.endpointFingerprint,
      wire_payload: d.wirePayload,
      wire_payload_hash: d.wirePayloadHash,
      // The pg driver returns bigint columns as strings.
      event_sequence: String(d.eventSequence),
      expires_at: d.deliveryContext.expiresAtUtc,
      retry_policy_snapshot: d.deliveryContext.retryPolicySnapshot,
      delivery_target: "partner_endpoint",
      delivery_stage: "partner_accepted",
      retry_disposition: "none",
      failure_reason: null,
      receipt_id: d.ack.receipt_id,
      downstream_status: "unknown",
      created_at: d.timestamps.queuedAtUtc,
      delivered_at: d.deliveryContext.deliveredAtUtc,
    });
    push(rows.routeRows, {
      order_id: d.orderId,
      tenant_id: d.tenantId,
      partner_id: d.partnerId,
      entry_slug: d.entrySlug,
      partner_user_ref: d.partnerUserRef,
      notification_policy_version: d.route.notificationPolicyVersion,
      ride_ref: d.rideRef,
      created_at: d.route.frozenAtUtc,
    });
    push(rows.claimRows, {
      outbox_id: d.outboxId,
      claim_state: "released",
      fence_token: d.claim.fenceToken,
      lease_expires_at: "2026-12-13T10:30:00.000Z",
      claimed_at: null,
    });
    for (const attempt of d.attempts ?? [
      { fenceToken: d.claim.fenceToken, outcome: "partner_accepted" },
    ]) {
      const accepted = attempt.outcome === "partner_accepted";
      push(rows.receiptRows, {
        receipt_id: accepted
          ? d.pushDeliveryReceipt.localReceiptRowId
          : `local-rejected-${d.outboxId}-${attempt.fenceToken}`,
        outbox_id: d.outboxId,
        dedupe_key: `${d.outboxId}:${attempt.fenceToken}`,
        fence_token: attempt.fenceToken,
        provider_name: "partner_webhook",
        provider_ack_state: accepted
          ? "provider_acknowledged"
          : "provider_rejected",
        provider_message_ref: accepted ? d.ack.receipt_id : null,
        device_delivery_state: "unknown",
        acked_at: null,
        created_at: d.timestamps.partnerAcceptedAtUtc,
      });
    }
    const ack = { schema_version: "1.0", ...d.ack };
    deliveries[d.outboxId] = {
      http: {
        ...d.http,
        ackBodyBytes: Buffer.byteLength(JSON.stringify(ack), "utf8"),
      },
      ack,
      timestamps: {
        firstAttemptAtUtc: d.timestamps.firstAttemptAtUtc,
        partnerAcceptedAtUtc: d.timestamps.partnerAcceptedAtUtc,
      },
      ...(d.attempts ? { attempts: d.attempts } : {}),
    };
  }

  const expectedNonDeliveries: Record<string, { fallbackUsed: boolean }> = {};
  for (const n of layerB.expectedNonDeliveries!) {
    push(rows.outboxRows, {
      outbox_id: n.outboxId,
      order_id: n.orderId,
      event_type: "assignment_disclosure_ready",
      assignment_version: 1,
      partner_notification: null,
      channel_routing: {
        resolvedChannel: "none",
        deliveryTarget: null,
        deliveryStage: null,
        retryDisposition: "none",
        failureReason: "no_notification_channel",
        receiptId: null,
        downstreamStatus: "unknown",
        expiresAt: null,
      },
      status: "failed",
      attempt_count: 1,
      next_attempt_at: "2026-12-13T10:12:00.000Z",
      created_at: "2026-12-13T10:12:00.000Z",
      delivered_at: null,
    });
    push(rows.claimRows, {
      outbox_id: n.outboxId,
      claim_state: "released",
      fence_token: 3,
      lease_expires_at: "2026-12-13T10:30:00.000Z",
      claimed_at: null,
    });
    push(rows.receiptRows, {
      receipt_id: `local-${n.outboxId}`,
      outbox_id: n.outboxId,
      dedupe_key: `${n.outboxId}:3`,
      fence_token: 3,
      provider_name: null,
      provider_ack_state: "provider_not_configured",
      provider_message_ref: null,
      device_delivery_state: "unknown",
      acked_at: null,
      created_at: "2026-12-13T10:12:01.000Z",
    });
    expectedNonDeliveries[n.outboxId] = { fallbackUsed: false };
  }

  for (const click of layerC.clickHandoffs!) {
    const issuedMs = Date.parse(click.clickedAtUtc) + 1000;
    rows.handoffRows.push({
      entry_slug: click.entrySlug,
      partner_user_ref: click.partnerUserRef,
      tenant_id: binding.tenantId,
      partner_id: binding.partnerId,
      issued_at: new Date(issuedMs),
      expires_at: new Date(issuedMs + 120_000),
      consumed_at: new Date(issuedMs + 500),
      navigation_order_id: click.orderId,
      navigation_screen: click.landedView,
    });
  }

  return {
    bundle,
    rows,
    authorization: {
      layerB: { ...layerB.authorization! },
      layerC: { ...layerC.authorization! },
    },
    captures: {
      layerB: {
        binding: {
          contractTestEvent: binding.contractTestEvent,
          contractTestPassed: binding.contractTestPassed,
          contractTestBindingVersion: binding.contractTestBindingVersion,
          activationTransition: binding.activationTransition!,
          attemptTimeoutMs: attemptTimeoutMs!,
          maxAckBodyBytes: maxAckBodyBytes!,
        },
        deliveries,
        expectedNonDeliveries,
      },
      layerC: {
        deviceDeliveries: layerC.deviceDeliveries!,
        dedupeVerifications: layerC.dedupeVerifications!,
        negativeSecurity: layerC.negativeSecurity!,
        clickHandoffs: layerC.clickHandoffs!.map((c) => ({
          notificationId: c.notificationId,
          receiptId: c.receiptId,
          deviceCode: c.deviceCode,
          appState: c.appState,
          clickedAtUtc: c.clickedAtUtc,
          openedAtUtc: c.openedAtUtc,
          resolveEndpoint: c.resolveEndpoint,
          resolveHttpStatus: c.resolveHttpStatus,
          freshHttpOnlySessionIssued: true,
          stalePayloadIgnored: true,
          handoffArtifactRedacted: true,
          orderStatusAtClick: c.latestOrderStatus,
          replayRejected: { ...c.replayRejected },
        })),
      },
    },
    deliveryIds: layerB.deliveries!.map((d) => d.outboxId),
    nonDeliveryIds: layerB.expectedNonDeliveries!.map((n) => n.outboxId),
    orderIds: layerB.deliveries!.map((d) => d.orderId),
  };
}

/**
 * Stub connection. It answers only the statements exported by the two readback
 * modules and applies their parameters, so a wrong identifier returns no row.
 */
function createStubConnection(
  rows: Fixture["rows"],
  hook?: (sql: string) => void,
) {
  const statements: string[] = [];
  const b = LAYER_B_READBACK_QUERIES;
  const client: LayerBReadbackQueryClient = {
    async query<TRow = Record<string, unknown>>(
      text: string,
      values: readonly unknown[] = [],
    ) {
      statements.push(text);
      hook?.(text);
      const has = (index: number, value: unknown) =>
        (values[index] as unknown[]).includes(value);
      const byOutbox = <T extends { outbox_id: string }>(list: readonly T[]) =>
        list.filter((row) => has(0, row.outbox_id));
      const answers: Record<string, () => readonly unknown[]> = {
        [begin]: () => [],
        [commit]: () => [],
        [rollback]: () => [],
        [b.partnerChannelEntry]: () =>
          rows.entry?.entry_slug === values[0] ? [rows.entry] : [],
        [b.partnerNotificationBinding]: () =>
          rows.binding?.entry_slug === values[0] ? [rows.binding] : [],
        [b.tenantWebhookEndpoint]: () =>
          rows.webhookEndpoint?.webhook_id === values[0]
            ? [rows.webhookEndpoint]
            : [],
        [b.consumerNotificationOutbox]: () => byOutbox(rows.outboxRows),
        [b.partnerNotificationDeliveryContexts]: () =>
          byOutbox(rows.deliveryContextRows),
        [b.pushDeliveryClaims]: () => byOutbox(rows.claimRows),
        [b.pushDeliveryReceipts]: () => byOutbox(rows.receiptRows),
        [b.orderPartnerNotificationRoutes]: () =>
          rows.routeRows.filter((row) => has(0, row.order_id)),
        [LAYER_C_READBACK_QUERIES.referralEmbedHandoffs]: () =>
          rows.handoffRows.filter(
            (row) =>
              row.entry_slug === values[0] && has(1, row.navigation_order_id),
          ),
      };
      const answer = answers[text];
      if (!answer)
        throw new Error("statement is not one of the readback queries");
      return { rows: structuredClone(answer()) as TRow[] };
    },
  };
  return { client, statements };
}

const HANDOFF_SQL = LAYER_C_READBACK_QUERIES.referralEmbedHandoffs;

describe("SR-LIVE-PUSH-001-DEV-7 live push evidence collector", () => {
  let dir: string;
  let outDir: string;
  let output: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sr-live-push-collect-"));
    outDir = mkdtempSync(join(dir, "out-"));
    output = join(outDir, "evidence.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  type Options = Record<string, string | string[] | true | undefined>;

  function optionsFor(fx: Fixture, layers: "B" | "B,C"): Options {
    const authorizationFile = join(dir, "authorization.json");
    const capturesFile = join(dir, "captures.json");
    const pick = <T>(source: Record<"layerB" | "layerC", T>) =>
      layers === "B" ? { layerB: source.layerB } : source;
    writeFileSync(
      authorizationFile,
      JSON.stringify(pick<unknown>(fx.authorization)),
    );
    writeFileSync(capturesFile, JSON.stringify(pick<unknown>(fx.captures)));
    return {
      layers,
      "entry-slug": fx.bundle.layerB!.bindingSnapshot!.entrySlug,
      "delivery-outbox-id": fx.deliveryIds,
      "expected-non-delivery-outbox-id": fx.nonDeliveryIds,
      "order-id": fx.orderIds,
      "authorization-file": authorizationFile,
      "captures-file": capturesFile,
      "evidence-source": fx.bundle.evidenceSource!,
      "is-synthetic": String(fx.bundle.isSynthetic),
      "base-sha": BASE_SHA,
      "candidate-sha": CANDIDATE_SHA,
      "deployed-sha": CANDIDATE_SHA,
      output,
    };
  }

  function toArgv(options: Options): string[] {
    return Object.entries(options).flatMap(([name, value]) => {
      if (value === undefined) return [];
      if (value === true) return [`--${name}`];
      return [value].flat().flatMap((item) => [`--${name}`, item]);
    });
  }

  async function run(
    fx: Fixture,
    options: Options,
    overrides: {
      env?: NodeJS.ProcessEnv;
      files?: Partial<EvidenceFileOps>;
      now?: () => Date;
      onQuery?: (sql: string) => void;
      connectError?: Error;
      closeError?: Error;
    } = {},
  ) {
    const stub = createStubConnection(fx.rows, overrides.onQuery);
    const printed: string[] = [];
    const connection = { opened: [] as string[], closed: 0 };
    const exitCode = await runCollectCommand(
      toArgv(options),
      overrides.env ?? {
        [DATABASE_URL_ENV]: DB_URL,
        DRTS_LIVE_PUSH_CANDIDATE_SHA: CANDIDATE_SHA,
      },
      {
        files: { ...nodeEvidenceFileOps, ...overrides.files },
        now: overrides.now ?? (() => NOW),
        print: (text) => printed.push(text),
        async openConnection(connectionString) {
          connection.opened.push(connectionString);
          if (overrides.connectError) throw overrides.connectError;
          return {
            client: stub.client,
            async close() {
              connection.closed += 1;
              if (overrides.closeError) throw overrides.closeError;
            },
          };
        },
      },
    );
    const text = printed.join("");
    expect(printed).toHaveLength(1);
    const report = JSON.parse(text) as CollectReport;
    expect(report.exitCode).toBe(exitCode);
    // Nothing the operator must keep private is ever printed.
    for (const secret of [DB_URL, DB_PASSWORD, "driver-secret-token"]) {
      expect(text).not.toContain(secret);
    }
    return {
      exitCode,
      text,
      report,
      connection,
      statements: stub.statements,
    };
  }

  function expectNoFile() {
    expect(readdirSync(outDir)).toEqual([]);
  }

  describe("collecting", () => {
    it("collects Layer B alone without device data, and the formal entry calls it synthetic", async () => {
      const fx = createFixture("synthetic");
      const result = await run(fx, optionsFor(fx, "B"));

      expect(result.exitCode, result.text).toBe(
        COLLECT_EXIT_CODES.writtenNotVerified,
      );
      expect(result.report).toMatchObject({
        stage: "written",
        fileWritten: true,
        layers: ["B"],
        missing: [],
        issues: [],
      });
      expect(readdirSync(outDir)).toEqual(["evidence.json"]);
      expect(statSync(output).mode & 0o777).toBe(0o600);

      const content = readFileSync(output);
      expect(result.report.sha256).toBe(
        createHash("sha256").update(content).digest("hex"),
      );
      const written = JSON.parse(
        content.toString("utf8"),
      ) as LivePushAcceptanceBundle;
      expect(written.layerC).toBeUndefined();
      expect(written).toMatchObject({
        evidenceSource: "synthetic_offline",
        isSynthetic: true,
        baseSha: BASE_SHA,
        candidateSha: CANDIDATE_SHA,
        deployedSha: CANDIDATE_SHA,
        generatedAtUtc: NOW.toISOString(),
      });
      expect(written.layerB!.deliveries!.map((d) => d.outboxId)).toEqual(
        fx.deliveryIds,
      );

      const formal = loadAndEvaluateLayerFromEnv("B", {
        DRTS_LIVE_PUSH_LAYER_B_EVIDENCE_PATH: output,
        DRTS_LIVE_PUSH_CANDIDATE_SHA: CANDIDATE_SHA,
      });
      expect(formal.state).toBe("rejected");
      expect(formal.proof).toBeNull();
      expect(formal.reasons.map((r) => r.code)).toContain(
        "synthetic_evidence_not_live",
      );
      expect(result.report.verdicts).toHaveLength(1);
      expect(result.report.verdicts[0]).toMatchObject({
        layer: "B",
        state: "rejected",
        passed: false,
      });
      expect(result.report.verdicts[0]!.reasons).toContainEqual({
        layer: "common",
        code: "synthetic_evidence_not_live",
      });

      // Layer C tables are not touched, and the report holds no evidence value.
      expect(result.statements).not.toContain(HANDOFF_SQL);
      expect(result.connection).toEqual({ opened: [DB_URL], closed: 1 });
      for (const value of [
        ...fx.deliveryIds,
        ...fx.orderIds,
        fx.bundle.layerB!.authorization!.endpointUrl,
        "partner-rcpt-synth",
      ]) {
        expect(result.text).not.toContain(value);
      }
    });

    it("collects Layers B and C into one bundle from the same Layer B result", async () => {
      const fx = createFixture("synthetic");
      const result = await run(fx, optionsFor(fx, "B,C"));

      expect(result.exitCode, result.text).toBe(
        COLLECT_EXIT_CODES.writtenNotVerified,
      );
      const written = JSON.parse(
        readFileSync(output, "utf8"),
      ) as LivePushAcceptanceBundle;
      const synthetic = evaluateSyntheticLivePushBundle(written, {
        expectedCandidateSha: CANDIDATE_SHA,
      });
      expect(synthetic.overallState).toBe("synthetic_valid");
      expect(written.layerC!.clickHandoffs!.map((c) => c.orderId)).toEqual(
        fx.bundle.layerC!.clickHandoffs!.map((c) => c.orderId),
      );
      for (const layer of ["B", "C"] as const) {
        const formal =
          layer === "B"
            ? loadAndEvaluateLayerFromEnv("B", {
                DRTS_LIVE_PUSH_EVIDENCE_PATH: output,
                DRTS_LIVE_PUSH_CANDIDATE_SHA: CANDIDATE_SHA,
              })
            : loadAndEvaluateLayerFromEnv("C", {
                DRTS_LIVE_PUSH_EVIDENCE_PATH: output,
                DRTS_LIVE_PUSH_CANDIDATE_SHA: CANDIDATE_SHA,
              });
        expect(formal.passed).toBe(false);
        expect(formal.reasons.map((r) => r.code)).toContain(
          "synthetic_evidence_not_live",
        );
      }
      expect(result.report.verdicts.map((v) => [v.layer, v.state])).toEqual([
        ["B", "rejected"],
        ["C", "rejected"],
      ]);

      // Two read-only transactions, Layer B first; no other statement.
      const { statements } = result;
      expect(statements.filter((sql) => sql === begin)).toHaveLength(2);
      expect(begin).toContain("READ ONLY");
      expect(statements.filter((sql) => sql === commit)).toHaveLength(2);
      expect(statements.indexOf(HANDOFF_SQL)).toBeGreaterThan(
        statements.indexOf(commit),
      );
      // Layer B is read once and reused for Layer C.
      expect(
        statements.filter(
          (sql) => sql === LAYER_B_READBACK_QUERIES.consumerNotificationOutbox,
        ),
      ).toHaveLength(1);
    });

    it("exits 0 only when the formal entry verifies every layer", async () => {
      const fx = createFixture("live-shaped");
      const both = await run(fx, optionsFor(fx, "B,C"));
      expect(both.exitCode, both.text).toBe(COLLECT_EXIT_CODES.verified);
      expect(both.report.verdicts).toEqual(
        ["B", "C"].map((layer) => ({
          layer,
          state: "verified",
          passed: true,
          missingRequirements: [],
          reasons: [],
        })),
      );
    });

    it("never supplies the expected SHA to the formal entry itself", async () => {
      const fx = createFixture("live-shaped");
      const withoutSha = await run(fx, optionsFor(fx, "B"), {
        env: { [DATABASE_URL_ENV]: DB_URL },
      });
      expect(withoutSha.exitCode).toBe(COLLECT_EXIT_CODES.writtenNotVerified);
      expect(withoutSha.report.verdicts[0]).toMatchObject({
        state: "unverified",
        missingRequirements: ["live_candidate_sha"],
      });

      rmSync(output);
      const otherSha = await run(fx, optionsFor(fx, "B"), {
        env: {
          [DATABASE_URL_ENV]: DB_URL,
          DRTS_LIVE_PUSH_CANDIDATE_SHA: OTHER_SHA,
          // A leftover path must not redirect the check to another file.
          DRTS_LIVE_PUSH_LAYER_B_EVIDENCE_PATH: join(dir, "other.json"),
        },
      });
      expect(otherSha.exitCode).toBe(COLLECT_EXIT_CODES.writtenNotVerified);
      expect(otherSha.report.verdicts[0]!.reasons).toEqual([
        { layer: "common", code: "candidate_sha_mismatch" },
      ]);
    });

    it("accepts an explicit statement that no non-delivery is expected", async () => {
      const fx = createFixture("synthetic");
      const result = await run(fx, {
        ...optionsFor(fx, "B"),
        "expected-non-delivery-outbox-id": undefined,
        "no-expected-non-delivery": true,
      });
      expect(result.report.stage, result.text).toBe("written");
      const written = JSON.parse(
        readFileSync(output, "utf8"),
      ) as LivePushAcceptanceBundle;
      expect(written.layerB!.expectedNonDeliveries).toBeUndefined();
    });

    it("keeps its result when closing the connection fails", async () => {
      const fx = createFixture("synthetic");
      const result = await run(fx, optionsFor(fx, "B"), {
        closeError: new Error(DRIVER_ERROR),
      });
      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.writtenNotVerified);
      expect(existsSync(output)).toBe(true);
    });
  });

  describe("incomplete or contradictory evidence", () => {
    it("stops at Layer B, lists what is missing by position and never reads Layer C", async () => {
      const fx = createFixture("synthetic");
      fx.rows.deliveryContextRows = fx.rows.deliveryContextRows.slice(1);
      delete fx.captures.layerB.deliveries![fx.deliveryIds[1]!]!.http!
        .hmacVerified;
      const result = await run(fx, optionsFor(fx, "B,C"));

      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.evidenceNotAssembled);
      expect(result.report).toMatchObject({
        stage: "layer_b",
        fileWritten: false,
        sha256: null,
      });
      expect(result.report.missing).toEqual([
        {
          source: "database",
          path: "layerB.deliveries[delivery#1].deliveryContext",
        },
        {
          source: "capture",
          path: "layerB.deliveries[delivery#2].http.hmacVerified",
        },
      ]);
      expect(result.statements).not.toContain(HANDOFF_SQL);
      expect(result.connection.closed).toBe(1);
      expectNoFile();
    });

    it("lists contradictions between tables as issues", async () => {
      const fx = createFixture("synthetic");
      fx.rows.routeRows[0]!.partner_user_ref = "someone-else";
      const result = await run(fx, optionsFor(fx, "B"));
      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.evidenceNotAssembled);
      expect(result.report.issues.length).toBeGreaterThan(0);
      expect(
        result.report.issues.every((issue) =>
          issue.path.startsWith("layerB.deliveries[delivery#1]"),
        ),
        result.text,
      ).toBe(true);
      expect(result.text).not.toContain("someone-else");
      expectNoFile();
    });

    it("stops when the existing Layer B verdict rejects assembled evidence", async () => {
      const fx = createFixture("synthetic");
      const result = await run(fx, {
        ...optionsFor(fx, "B,C"),
        "deployed-sha": OTHER_SHA,
      });
      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.evidenceNotAssembled);
      expect(result.report.stage).toBe("layer_b");
      expect(result.report.issues.map((i) => i.code)).toContain(
        "candidate_deployed_sha_mismatch",
      );
      expect(result.statements).not.toContain(HANDOFF_SQL);
      expectNoFile();
    });

    it("does not let synthetic records pass as live ones", async () => {
      const fx = createFixture("synthetic");
      const result = await run(fx, {
        ...optionsFor(fx, "B"),
        "evidence-source": "live_authorized",
        "is-synthetic": "false",
      });
      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.evidenceNotAssembled);
      expect(result.report.issues.map((i) => i.code)).toContain(
        "synthetic_evidence_not_live",
      );
      expectNoFile();
    });

    it("reports a provenance pair that disagrees", async () => {
      const fx = createFixture("synthetic");
      const result = await run(fx, {
        ...optionsFor(fx, "B"),
        "is-synthetic": "false",
      });
      expect(result.report.issues).toEqual([
        { code: "invalid_provenance_combination", path: "isSynthetic" },
      ]);
      expectNoFile();
    });

    it("lists every missing Layer C block and leaves no file, not even for Layer B", async () => {
      const fx = createFixture("synthetic");
      const options = optionsFor(fx, "B,C");
      writeFileSync(
        options["authorization-file"] as string,
        JSON.stringify({ layerB: fx.authorization.layerB }),
      );
      writeFileSync(
        options["captures-file"] as string,
        JSON.stringify({ layerB: fx.captures.layerB }),
      );
      const result = await run(fx, options);
      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.evidenceNotAssembled);
      expect(result.report.stage).toBe("layer_c");
      const paths = result.report.missing.map((item) => item.path);
      for (const path of [
        "layerC.authorization",
        "layerC.deviceDeliveries",
        "layerC.dedupeVerifications",
        "layerC.clickHandoffs",
        "layerC.negativeSecurity.logoutRevoked",
      ]) {
        expect(paths).toContain(path);
      }
      expectNoFile();
    });

    it("reports a click without a stored handoff", async () => {
      const fx = createFixture("synthetic");
      fx.rows.handoffRows.shift();
      const result = await run(fx, optionsFor(fx, "B,C"));
      expect(result.report.stage).toBe("layer_c");
      expect(result.report.issues).toContainEqual({
        code: "handoff_not_uniquely_matched",
        path: "layerC.clickHandoffs[0]",
      });
      expectNoFile();
    });

    it("stops when the existing Layer C verdict rejects assembled evidence", async () => {
      const fx = createFixture("synthetic");
      fx.authorization.layerC.partnerCode = "PARTNER-SYNTH-99";
      const result = await run(fx, optionsFor(fx, "B,C"));
      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.evidenceNotAssembled);
      expect(result.report.stage).toBe("layer_c");
      expect(result.report.issues.map((i) => i.code)).toContain(
        "layer_c_partner_endpoint_mismatch",
      );
      expectNoFile();
    });

    it("lists a missing Layer B authorization or capture block instead of assuming one", async () => {
      const fx = createFixture("synthetic");
      const options = optionsFor(fx, "B");
      writeFileSync(options["authorization-file"] as string, "{}");
      writeFileSync(options["captures-file"] as string, "{}");
      const result = await run(fx, options);
      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.evidenceNotAssembled);
      expect(result.report.missing).toContainEqual({
        source: "caller",
        path: "layerB.authorization",
      });
      expect(result.report.missing).toContainEqual({
        source: "capture",
        path: "layerB.deliveries[delivery#1].http.status",
      });
      expectNoFile();
    });

    it.each(["http", "ack"] as const)(
      "stops with a fixed code when a Layer B %s capture block is null",
      async (block) => {
        const fx = createFixture("synthetic");
        fx.captures.layerB.deliveries![fx.deliveryIds[0]!]![block] =
          null as never;
        const result = await run(fx, optionsFor(fx, "B,C"));
        expect(result.exitCode).toBe(COLLECT_EXIT_CODES.evidenceNotAssembled);
        expect(result.report).toMatchObject({
          stage: "layer_b",
          issues: [{ code: "layer_b_assembly_failed", path: "layerB" }],
        });
        expect(result.statements).not.toContain(HANDOFF_SQL);
        expectNoFile();
      },
    );

    it("compares the declared orders with the rows in both directions", async () => {
      const fx = createFixture("synthetic");
      const phoneOrder = fx.bundle.layerB!.expectedNonDeliveries![0]!.orderId;
      const run1 = await run(fx, {
        ...optionsFor(fx, "B"),
        "order-id": [...fx.orderIds, "order-typo"],
      });
      expect(run1.report.issues).toEqual([
        { code: "order_id_not_in_rows", path: "--order-id" },
      ]);
      const run2 = await run(fx, {
        ...optionsFor(fx, "B"),
        "order-id": fx.orderIds.slice(1),
      });
      expect(run2.report.issues).toEqual([
        { code: "delivery_order_not_declared", path: "--order-id" },
      ]);
      expectNoFile();
      const run3 = await run(fx, {
        ...optionsFor(fx, "B"),
        "order-id": [...fx.orderIds, phoneOrder],
      });
      expect(run3.report.stage).toBe("written");
    });
  });

  describe("output file", () => {
    it.each(["file", "dangling link"])(
      "refuses an existing %s before opening a connection",
      async (kind) => {
        const fx = createFixture("synthetic");
        if (kind === "file") writeFileSync(output, "keep me");
        else symlinkSync(join(dir, "nowhere"), output);
        const result = await run(fx, optionsFor(fx, "B"));
        expect(result.exitCode).toBe(COLLECT_EXIT_CODES.outputFailed);
        expect(result.report.issues).toEqual([
          { code: "output_exists", path: "--output" },
        ]);
        expect(result.connection.opened).toEqual([]);
        expect(readdirSync(outDir)).toEqual(["evidence.json"]);
        if (kind === "file") {
          expect(readFileSync(output, "utf8")).toBe("keep me");
        } else {
          expect(existsSync(join(dir, "nowhere"))).toBe(false);
        }
      },
    );

    it("does not replace a file that appears while it is writing", async () => {
      const fx = createFixture("synthetic");
      const result = await run(fx, optionsFor(fx, "B"), {
        files: {
          linkNew(from, to) {
            writeFileSync(to, "someone else's file");
            nodeEvidenceFileOps.linkNew(from, to);
          },
        },
      });
      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.outputFailed);
      expect(result.report).toMatchObject({
        fileWritten: false,
        issues: [{ code: "output_exists", path: "--output" }],
      });
      expect(readFileSync(output, "utf8")).toBe("someone else's file");
      expect(readdirSync(outDir)).toEqual(["evidence.json"]);
    });

    it.each<[string, Partial<EvidenceFileOps>]>([
      [
        "the write stops halfway",
        {
          writeNew(path, content) {
            writeFileSync(path, content.slice(0, 200));
            throw Object.assign(new Error(`ENOSPC ${path}`), {
              code: "ENOSPC",
            });
          },
        },
      ],
      [
        "the write is short without an error",
        {
          writeNew: (path, content) =>
            writeFileSync(path, content.slice(0, 200)),
        },
      ],
      [
        "the file cannot be created",
        {
          writeNew() {
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          },
        },
      ],
      [
        "the final name cannot be given",
        {
          linkNew() {
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          },
        },
      ],
    ])("leaves nothing behind when %s", async (_name, files) => {
      const fx = createFixture("synthetic");
      const result = await run(fx, optionsFor(fx, "B"), { files });
      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.outputFailed);
      expect(result.report).toMatchObject({
        stage: "output",
        fileWritten: false,
        sha256: null,
        issues: [{ code: "write_failed", path: "--output" }],
      });
      expectNoFile();
    });

    it("says so when the temporary file cannot be removed", async () => {
      const fx = createFixture("synthetic");
      const result = await run(fx, optionsFor(fx, "B"), {
        files: {
          remove() {
            throw new Error("EBUSY");
          },
        },
      });
      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.outputFailed);
      expect(result.report).toMatchObject({
        fileWritten: true,
        issues: [{ code: "temporary_file_not_removed", path: "--output" }],
      });
    });

    it("needs an existing output directory", async () => {
      const fx = createFixture("synthetic");
      const result = await run(fx, {
        ...optionsFor(fx, "B"),
        output: join(outDir, "missing", "evidence.json"),
      });
      expect(result.report.issues).toEqual([
        { code: "output_directory_missing", path: "--output" },
      ]);
      expect(result.connection.opened).toEqual([]);
      expectNoFile();
    });
  });

  describe("private values", () => {
    it("replaces a connection error by a fixed code", async () => {
      const fx = createFixture("synthetic");
      const result = await run(fx, optionsFor(fx, "B"), {
        connectError: new Error(DRIVER_ERROR),
      });
      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.databaseFailed);
      expect(result.report.issues).toEqual([
        { code: "connection_failed", path: DATABASE_URL_ENV },
      ]);
      expect(result.text).not.toContain("collector:");
      expectNoFile();
    });

    it.each([
      ["layer_b_read_failed", LAYER_B_READBACK_QUERIES.pushDeliveryReceipts],
      ["layer_b_read_failed", begin],
      ["layer_c_read_failed", HANDOFF_SQL],
    ])("replaces a query error by %s", async (code, failingSql) => {
      const fx = createFixture("synthetic");
      const result = await run(fx, optionsFor(fx, "B,C"), {
        onQuery(sql) {
          if (sql === failingSql || sql === rollback) {
            throw new Error(DRIVER_ERROR);
          }
        },
      });
      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.databaseFailed);
      expect(result.report).toMatchObject({
        stage: "database",
        issues: [{ code, path: "database" }],
      });
      expect(result.text).not.toMatch(/authentication|FATAL|Bearer/);
      expect(result.connection.closed).toBe(1);
      expectNoFile();
    });

    it.each([
      ["connection string", DB_URL],
      ["password", `ticket ${DB_PASSWORD}`],
    ])("refuses evidence that contains the %s", async (_name, value) => {
      const fx = createFixture("synthetic");
      fx.authorization.layerB.approvalRef = value;
      const result = await run(fx, optionsFor(fx, "B"));
      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.evidenceNotAssembled);
      expect(result.report.issues).toEqual([
        { code: "connection_secret_in_evidence", path: "evidence" },
      ]);
      expectNoFile();
    });

    it("finds a percent-encoded password in its decoded form", async () => {
      const fx = createFixture("synthetic");
      fx.authorization.layerB.approvalRef = 'p@ss"word/9';
      const result = await run(fx, optionsFor(fx, "B"), {
        env: {
          [DATABASE_URL_ENV]:
            "postgresql://u:p%40ss%22word%2F9@db.unit.invalid/drts_unit",
        },
      });
      expect(result.report.issues).toEqual([
        { code: "connection_secret_in_evidence", path: "evidence" },
      ]);
      expectNoFile();
    });

    it.each(["Bearer abcdef0123456789", "whsec_abcdef0123456789"])(
      "refuses a token inside a capture and does not print it: %s",
      async (token) => {
        const fx = createFixture("synthetic");
        fx.captures.layerB.deliveries![
          fx.deliveryIds[1]!
        ]!.attempts![0]!.reason = token;
        const result = await run(fx, optionsFor(fx, "B"));
        expect(result.exitCode).toBe(COLLECT_EXIT_CODES.evidenceNotAssembled);
        expect(result.report.issues).toContainEqual({
          code: "prohibited_pii_or_secret_detected",
          path: "layerB.deliveries[1]",
        });
        expect(result.text).not.toContain(token);
        expectNoFile();
      },
    );

    it("does not quote an unreadable input file or an unknown argument", async () => {
      const fx = createFixture("synthetic");
      const options = optionsFor(fx, "B");
      writeFileSync(options["captures-file"] as string, "whsec_leaked0001 {");
      const badFile = await run(fx, options);
      expect(badFile.exitCode).toBe(COLLECT_EXIT_CODES.invalidInput);
      expect(badFile.report.issues).toEqual([
        { code: "input_file_unreadable", path: "--captures-file" },
      ]);
      expect(badFile.text).not.toContain("leaked");

      const badOption = await run(fx, {
        ...optionsFor(fx, "B"),
        "database-url": DB_URL,
      });
      expect(badOption.exitCode).toBe(COLLECT_EXIT_CODES.invalidInput);
      expect(badOption.report.issues).toEqual([
        { code: "arguments_not_recognized", path: "argv" },
      ]);
      expect(badOption.connection.opened).toEqual([]);
    });

    it("reports an unexpected failure by a fixed code", async () => {
      const fx = createFixture("synthetic");
      const result = await run(fx, optionsFor(fx, "B"), {
        now() {
          throw new Error(DRIVER_ERROR);
        },
      });
      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.unexpected);
      expect(result.report).toMatchObject({
        stage: "internal",
        fileWritten: false,
        issues: [{ code: "unexpected_failure", path: "internal" }],
      });
      expect(result.connection.closed).toBe(1);
      expectNoFile();
    });
  });

  describe("explicit input", () => {
    it("stops on each omitted option, names it and opens no connection", async () => {
      const fx = createFixture("synthetic");
      const complete = optionsFor(fx, "B,C");
      const names = Object.keys(complete);
      expect(names).toHaveLength(13);
      for (const name of names) {
        for (const value of [undefined, ""]) {
          const result = await run(fx, { ...complete, [name]: value });
          expect(result.exitCode, name).toBe(COLLECT_EXIT_CODES.invalidInput);
          expect(result.connection.opened).toEqual([]);
          if (value === undefined) {
            expect(result.report.missing, name).toEqual([
              { source: "caller", path: `--${name}` },
            ]);
          } else {
            expect(result.text).toContain(`--${name}`);
          }
        }
      }
      expectNoFile();
    });

    it.each<[string, Options, string]>([
      ["a short SHA", { "candidate-sha": "2222222" }, "sha_not_full"],
      ["an unknown layer", { layers: "C" }, "invalid_option_value"],
      [
        "an unknown source",
        { "evidence-source": "live" },
        "invalid_option_value",
      ],
      ["a loose boolean", { "is-synthetic": "yes" }, "invalid_option_value"],
      ["an inherited name", { layers: "constructor" }, "invalid_option_value"],
      [
        "a repeated option",
        { "deployed-sha": [CANDIDATE_SHA, OTHER_SHA] },
        "option_repeated",
      ],
      [
        "a repeated identifier",
        { "delivery-outbox-id": ["a", "a"] },
        "duplicate_identifier",
      ],
      [
        "an identifier in both lists",
        { "expected-non-delivery-outbox-id": "outbox-synth-001" },
        "identifier_in_both_lists",
      ],
      [
        "contradicting statements",
        { "no-expected-non-delivery": true },
        "options_contradict",
      ],
    ])("rejects %s", async (_name, change, code) => {
      const fx = createFixture("synthetic");
      const result = await run(fx, { ...optionsFor(fx, "B"), ...change });
      expect(result.exitCode).toBe(COLLECT_EXIT_CODES.invalidInput);
      expect(result.report.issues.map((i) => i.code)).toEqual([code]);
      expect(result.connection.opened).toEqual([]);
      expectNoFile();
    });

    it.each<[string, string | undefined, "missing" | "issues"]>([
      ["no setting", undefined, "missing"],
      ["another protocol", "mysql://u:p@h/db", "issues"],
      ["no host", "postgresql:///db", "issues"],
      ["no database", "postgresql://u:p@h", "issues"],
      ["plain text", "h db user", "issues"],
    ])(
      "takes the connection from its own variable only: %s",
      async (_n, url, kind) => {
        const fx = createFixture("synthetic");
        const result = await run(fx, optionsFor(fx, "B"), {
          env: {
            // The API's own variable must not be used as a fallback.
            DATABASE_URL: DB_URL,
            ...(url === undefined ? {} : { [DATABASE_URL_ENV]: url }),
          },
        });
        expect(result.exitCode).toBe(COLLECT_EXIT_CODES.invalidInput);
        expect(result.report[kind]).toHaveLength(1);
        expect(result.report[kind][0]!.path).toBe(DATABASE_URL_ENV);
        expect(result.connection.opened).toEqual([]);
      },
    );

    it.each<[string, "authorization-file" | "captures-file", unknown, string]>([
      ["a list", "captures-file", [], "input_file_invalid_shape"],
      [
        "an unknown block",
        "authorization-file",
        { layerB: {}, layerb: {} },
        "input_file_invalid_shape",
      ],
      [
        "a block that is not an object",
        "captures-file",
        { layerB: "x" },
        "input_file_invalid_shape",
      ],
      [
        "Layer C authorization among the captures",
        "captures-file",
        { layerC: { authorization: {} } },
        "authorization_in_captures_file",
      ],
    ])(
      "rejects an input file with %s",
      async (_name, option, content, code) => {
        const fx = createFixture("synthetic");
        const options = optionsFor(fx, "B,C");
        writeFileSync(options[option] as string, JSON.stringify(content));
        const result = await run(fx, options);
        expect(result.exitCode).toBe(COLLECT_EXIT_CODES.invalidInput);
        expect(result.report.issues).toEqual([{ code, path: `--${option}` }]);
        expect(result.connection.opened).toEqual([]);
      },
    );
  });

  describe("command line", () => {
    function runProcess(options: Options, env: NodeJS.ProcessEnv) {
      return spawnSync(
        join(REPO_ROOT, "node_modules/.bin/tsx"),
        [COLLECTOR, ...toArgv(options)],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          timeout: 30_000,
          env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
        },
      );
    }

    it("runs as a command and reports missing input", () => {
      const result = runProcess({}, {});
      expect(result.status, result.stderr).toBe(
        COLLECT_EXIT_CODES.invalidInput,
      );
      const report = JSON.parse(result.stdout) as CollectReport;
      expect(report.missing.map((item) => item.path)).toContain("--output");
    }, 40_000);

    it("uses the real driver and hides its connection error", () => {
      const fx = createFixture("synthetic");
      const result = runProcess(optionsFor(fx, "B"), {
        // Port 1 on this machine refuses the connection at once.
        [DATABASE_URL_ENV]: `postgresql://collector:${DB_PASSWORD}@127.0.0.1:1/drts_unit`,
      });
      expect(result.status, result.stderr).toBe(
        COLLECT_EXIT_CODES.databaseFailed,
      );
      const report = JSON.parse(result.stdout) as CollectReport;
      expect(report.issues).toEqual([
        { code: "connection_failed", path: DATABASE_URL_ENV },
      ]);
      expect(result.stdout + result.stderr).not.toMatch(
        /ECONNREFUSED|127\.0\.0\.1|collector:|Unit-Db/,
      );
      expectNoFile();
    }, 40_000);
  });
});
