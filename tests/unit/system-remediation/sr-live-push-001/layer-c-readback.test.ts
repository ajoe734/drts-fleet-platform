import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluateLivePushAcceptanceBundle,
  evaluateSyntheticLivePushBundle,
  type LayerBDeliveryRecord,
  type LayerCClickHandoffRecord,
  type LivePushAcceptanceBundle,
} from "../../../e2e/system-remediation/sr-live-push-001/evidence";
import {
  LAYER_B_READBACK_QUERIES,
  LAYER_B_READBACK_TRANSACTION_SQL,
  type LayerBReadbackQueryClient,
  type OrderPartnerNotificationRouteRow,
} from "../../../e2e/system-remediation/sr-live-push-001/layer-b-readback";
import {
  LAYER_C_FIELD_SOURCE_TABLE,
  LAYER_C_READBACK_QUERIES,
  assembleLayerCEvidence,
  readLayerCPersistentRows,
  type AssembleLayerCEvidenceInput,
  type LayerCClickCapture,
  type LayerCPersistentRows,
  type ReferralEmbedHandoffRow,
} from "../../../e2e/system-remediation/sr-live-push-001/layer-c-readback";
import { createSyntheticBundle, CANDIDATE_SHA } from "./partner-event-fixtures";

const REPO_ROOT = resolve(__dirname, "../../../..");

function screenFor(status: string): string {
  if (status === "completed") return "receipt";
  if (["cancelled", "dispatch_failed", "dispatch_timeout", "no_supply"].includes(status)) {
    return "cancelled";
  }
  return "trip";
}

function buildFixture() {
  const bundle = createSyntheticBundle();
  const bDeliveries = bundle.layerB!.deliveries as LayerBDeliveryRecord[];
  const synthClicks = bundle.layerC!.clickHandoffs!;
  const handoffRows: ReferralEmbedHandoffRow[] = [];
  const clicks: LayerCClickCapture[] = [];
  const routeRows: OrderPartnerNotificationRouteRow[] = [];
  for (const c of synthClicks) {
    const clicked = Date.parse(c.clickedAtUtc);
    const issued = clicked + 1000;
    handoffRows.push({
      entry_slug: c.entrySlug,
      partner_user_ref: c.partnerUserRef,
      tenant_id: "tenant-synth-001",
      partner_id: "partner-synth-001",
      issued_at: new Date(issued).toISOString(),
      expires_at: new Date(issued + 120_000).toISOString(),
      consumed_at: new Date(issued + 500).toISOString(),
      navigation_order_id: c.orderId,
      navigation_screen: screenFor(c.latestOrderStatus),
    });
    clicks.push({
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
    });
    const b = bDeliveries.find((d) => d.orderId === c.orderId)!;
    routeRows.push({
      order_id: b.orderId,
      tenant_id: b.tenantId,
      partner_id: b.partnerId,
      entry_slug: b.entrySlug,
      partner_user_ref: b.partnerUserRef,
      notification_policy_version: "synthetic",
      ride_ref: b.rideRef,
      created_at: "2026-12-13T09:00:00.000Z",
    });
  }
  const input: AssembleLayerCEvidenceInput = {
    evidenceSource: "synthetic_offline",
    isSynthetic: true,
    candidateSha: CANDIDATE_SHA,
    deployedSha: CANDIDATE_SHA,
    rows: { handoffRows, routeRows },
    layerBDeliveries: bDeliveries,
    captures: {
      authorization: bundle.layerC!.authorization!,
      deviceDeliveries: bundle.layerC!.deviceDeliveries!,
      dedupeVerifications: bundle.layerC!.dedupeVerifications!,
      clickHandoffs: clicks,
      negativeSecurity: bundle.layerC!.negativeSecurity!,
    },
  };
  return { bundle, input, synthClicks };
}

function clone<T>(v: T): T {
  return structuredClone(v);
}

function codes(r: ReturnType<typeof assembleLayerCEvidence>): string[] {
  return r.issues.map((i) => i.code);
}

function mockClient(rows: LayerCPersistentRows, failOn?: string) {
  const calls: string[] = [];
  const client: LayerBReadbackQueryClient = {
    async query<T = Record<string, unknown>>(text: string) {
      calls.push(text);
      if (failOn && text.includes(failOn)) throw new Error("driver says artifact=SECRET");
      if (text === LAYER_C_READBACK_QUERIES.referralEmbedHandoffs) {
        return { rows: rows.handoffRows as unknown as T[] };
      }
      if (text === LAYER_B_READBACK_QUERIES.orderPartnerNotificationRoutes) {
        return { rows: rows.routeRows as unknown as T[] };
      }
      return { rows: [] as T[] };
    },
  };
  return { client, calls };
}

describe("SR-LIVE-PUSH-001-DEV-6 layer C readback", () => {
  it("reads inside a READ ONLY transaction using only SELECT statements", async () => {
    const fx = buildFixture();
    const { client, calls } = mockClient(fx.input.rows);
    const rows = await readLayerCPersistentRows(client, {
      entrySlug: "entry-synth-alpha",
      orderIds: ["order-synth-001", "order-synth-001", "order-synth-003"],
    });
    expect(rows.handoffRows.length).toBe(fx.input.rows.handoffRows.length);
    expect(calls[0]).toBe(LAYER_B_READBACK_TRANSACTION_SQL.begin);
    expect(calls[0]).toMatch(/READ ONLY/);
    expect(calls.at(-1)).toBe(LAYER_B_READBACK_TRANSACTION_SQL.commit);
    for (const sql of calls.slice(1, -1)) {
      expect(sql).toMatch(/^SELECT /);
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE|FOR\s+UPDATE)\b/i);
      expect(sql).not.toMatch(/artifact_hash|drts_passenger_id|entry_host|SELECT \*/);
    }
    for (const sql of Object.values(LAYER_C_READBACK_QUERIES)) {
      expect(sql).toMatch(/^SELECT /);
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE)\b/i);
    }
  });

  it("reuses Layer B's route query instead of copying it", () => {
    expect(LAYER_C_READBACK_QUERIES.orderPartnerNotificationRoutes).toBe(
      LAYER_B_READBACK_QUERIES.orderPartnerNotificationRoutes,
    );
  });

  it("rolls back and throws a fixed message on DB errors without echoing driver text", async () => {
    const fx = buildFixture();
    const { client, calls } = mockClient(fx.input.rows, "admin.phase1_referral_embed_handoffs");
    await expect(
      readLayerCPersistentRows(client, { entrySlug: "e", orderIds: ["o"] }),
    ).rejects.toThrow(/^Layer C persistent readback failed and was rolled back$/);
    expect(calls.at(-1)).toBe(LAYER_B_READBACK_TRANSACTION_SQL.rollback);
  });

  it("rejects empty reader input", async () => {
    const { client } = mockClient({ handoffRows: [], routeRows: [] });
    await expect(readLayerCPersistentRows(client, { entrySlug: "", orderIds: ["o"] })).rejects.toThrow();
    await expect(readLayerCPersistentRows(client, { entrySlug: "e", orderIds: [] })).rejects.toThrow();
  });

  it("assembles synthetic evidence judged synthetic_valid, and the formal verdict still rejects it", () => {
    const fx = buildFixture();
    const result = assembleLayerCEvidence(fx.input);
    expect(result.ok, JSON.stringify([result.missing, result.issues])).toBe(true);
    if (!result.ok) return;
    const bundle: LivePushAcceptanceBundle = clone(fx.bundle);
    bundle.layerC = result.layerC;
    const synthetic = evaluateSyntheticLivePushBundle(bundle, { expectedCandidateSha: CANDIDATE_SHA });
    expect(synthetic.overallState, JSON.stringify(synthetic.layerC.reasons)).toBe("synthetic_valid");
    expect(synthetic.isLiveProof).toBe(false);
    const formal = evaluateLivePushAcceptanceBundle(bundle, { expectedCandidateSha: CANDIDATE_SHA });
    expect(formal.passed).toBe(false);
    expect(formal.overallState).not.toBe("verified");
  });

  it("takes ttl, order, screen and partner user from rows, not from caller values", () => {
    const fx = buildFixture();
    const row = fx.input.rows.handoffRows[0]!;
    row.expires_at = new Date(Date.parse(row.issued_at as string) + 90_000).toISOString();
    row.navigation_screen = "cancelled";
    fx.input.captures.clickHandoffs![0]!.orderStatusAtClick = "cancelled";
    const result = assembleLayerCEvidence(fx.input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const rec = result.layerC.clickHandoffs![0]!;
    expect(rec.handoffTtlSeconds).toBe(90);
    expect(rec.landedView).toBe("cancelled");
    expect(rec.orderId).toBe(row.navigation_order_id);
    expect(rec.partnerUserRef).toBe(row.partner_user_ref);
  });

  it("reports zero matching handoff rows and never picks anything", () => {
    const fx = buildFixture();
    (fx.input.rows.handoffRows as ReferralEmbedHandoffRow[]).shift();
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("handoff_not_uniquely_matched");
    expect(r.layerC).toBeNull();
  });

  it("reports multiple matching rows instead of choosing the latest", () => {
    const fx = buildFixture();
    const dup = { ...fx.input.rows.handoffRows[0]!, issued_at: new Date(Date.parse(fx.input.rows.handoffRows[0]!.issued_at as string) + 500).toISOString() };
    (fx.input.rows.handoffRows as ReferralEmbedHandoffRow[]).push(dup);
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(false);
    expect(r.issues.find((i) => i.code === "handoff_not_uniquely_matched")?.message).toMatch(/2 handoff rows/);
  });

  it("treats a row issued outside the click..open window as unmatched (clock skew is not corrected)", () => {
    const fx = buildFixture();
    const row = fx.input.rows.handoffRows[0]!;
    row.issued_at = new Date(Date.parse(row.issued_at as string) - 60_000).toISOString();
    const r = assembleLayerCEvidence(fx.input);
    expect(codes(r)).toContain("handoff_not_uniquely_matched");
    expect(r.issues.find((i) => i.code === "handoff_not_uniquely_matched")?.message).toMatch(/outside click\.\.open window: 1/);
  });

  it("does not mark a consumed handoff as an issued session without a capture", () => {
    const fx = buildFixture();
    delete fx.input.captures.clickHandoffs![0]!.freshHttpOnlySessionIssued;
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(false);
    expect(r.missing.map((m) => m.path)).toContain("layerC.clickHandoffs[0].freshHttpOnlySessionIssued");
    expect(r.layerC).toBeNull();
  });

  it("refuses when the capture says no session was issued after consumption", () => {
    const fx = buildFixture();
    fx.input.captures.clickHandoffs![0]!.freshHttpOnlySessionIssued = false;
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("session_not_issued");
  });

  it("refuses unconsumed handoffs", () => {
    const fx = buildFixture();
    fx.input.rows.handoffRows[0]!.consumed_at = null;
    expect(codes(assembleLayerCEvidence(fx.input))).toContain("handoff_not_consumed");
  });

  it("rejects an order mismatch with Layer B", () => {
    const fx = buildFixture();
    fx.input.layerBDeliveries = fx.input.layerBDeliveries.map((d) =>
      d.orderId === "order-synth-001" ? { ...d, orderId: "order-other" } : d,
    );
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("route_not_unique");
    expect(codes(r)).toContain("handoff_not_uniquely_matched");
  });

  it("rejects an entry mismatch with Layer B", () => {
    const fx = buildFixture();
    fx.input.layerBDeliveries = fx.input.layerBDeliveries.map((d) =>
      d.orderId === "order-synth-001" ? { ...d, entrySlug: "entry-other" } : d,
    );
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("route_entry_slug_mismatch");
    expect(codes(r)).toContain("handoff_entry_slug_mismatch");
  });

  it("rejects a resident (partnerUserRef) mismatch with Layer B", () => {
    const fx = buildFixture();
    fx.input.layerBDeliveries = fx.input.layerBDeliveries.map((d) =>
      d.orderId === "order-synth-001" ? { ...d, partnerUserRef: "opaque-other" } : d,
    );
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("route_partner_user_ref_mismatch");
    expect(codes(r)).toContain("handoff_partner_user_ref_mismatch");
  });

  it("rejects when the stored screen disagrees with the order status at click", () => {
    const fx = buildFixture();
    fx.input.captures.clickHandoffs![0]!.orderStatusAtClick = "completed";
    expect(codes(assembleLayerCEvidence(fx.input))).toContain("screen_status_mismatch");
  });

  it("reports device-after-click ordering without correcting clocks", () => {
    const fx = buildFixture();
    const dev = fx.input.captures.deviceDeliveries!.find((d) => d.notificationId === "outbox-synth-001")!;
    (dev as { deviceReceivedAtUtc: string }).deviceReceivedAtUtc = "2026-12-13T10:30:00.000Z";
    expect(codes(assembleLayerCEvidence(fx.input))).toContain("timestamp_order_invalid");
  });

  it("itemizes missing device receipt, replay and negative security captures and never passes", () => {
    const fx = buildFixture();
    fx.input.captures.deviceDeliveries = [];
    delete fx.input.captures.clickHandoffs![0]!.replayRejected;
    delete fx.input.captures.negativeSecurity;
    delete fx.input.captures.dedupeVerifications;
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(false);
    const paths = r.missing.map((m) => m.path);
    expect(paths).toContain("layerC.deviceDeliveries");
    expect(paths).toContain("layerC.clickHandoffs[0].replayRejected");
    expect(paths).toContain("layerC.dedupeVerifications");
    for (const name of ["logoutRevoked", "accountSwitch", "wrongEntrySlug", "replayConsumedArtifact", "expiredArtifact", "expiredWebViewSessionWithAuthenticatedPartner", "unauthenticatedPartner"]) {
      expect(paths).toContain(`layerC.negativeSecurity.${name}`);
    }
    expect(r.layerC).toBeNull();
  });

  it("requires partner resend dispatch records for partner_resend dedupe", () => {
    const fx = buildFixture();
    fx.input.captures.dedupeVerifications = [{ ...fx.input.captures.dedupeVerifications![0]!, resendSource: "partner_resend" }];
    const r = assembleLayerCEvidence(fx.input);
    expect(r.missing.map((m) => m.path)).toContain("layerC.dedupeVerifications[0].partnerResendDispatches");
  });

  it("requires explicit provenance and never defaults it", () => {
    const fx = buildFixture();
    const bad = { ...fx.input } as Record<string, unknown>;
    delete bad.evidenceSource;
    delete bad.isSynthetic;
    const r = assembleLayerCEvidence(bad as unknown as AssembleLayerCEvidenceInputAlias);
    expect(r.missing.map((m) => m.path)).toEqual(expect.arrayContaining(["evidenceSource", "isSynthetic"]));
    const mism = assembleLayerCEvidence({ ...fx.input, isSynthetic: false });
    expect(codes(mism)).toContain("invalid_provenance_combination");
  });

  it("rejects token, hash, passenger id, cookie and login URL material and never echoes it", () => {
    const secret = "SECRETVALUE123";
    const variants: Array<(c: AssembleLayerCEvidenceInputAlias["captures"]) => void> = [
      (c) => ((c.clickHandoffs![0] as Record<string, unknown>).artifact = secret),
      (c) => ((c.clickHandoffs![0] as Record<string, unknown>).artifactHash = secret),
      (c) => ((c.clickHandoffs![0] as Record<string, unknown>).drtsPassengerId = secret),
      (c) => ((c.clickHandoffs![0] as Record<string, unknown>).cookie = secret),
      (c) => ((c.clickHandoffs![0] as Record<string, unknown>).resolveEndpoint = `https://x/api/referral/notification-navigation?artifact=${secret}`),
      (c) => ((c.clickHandoffs![0] as Record<string, unknown>).deviceCode = `Set-Cookie: drts_session=${secret}`),
    ];
    for (const mutate of variants) {
      const fx = buildFixture();
      mutate(fx.input.captures);
      const r = assembleLayerCEvidence(fx.input);
      expect(r.ok).toBe(false);
      expect(codes(r)).toContain("forbidden_secret_material");
      expect(JSON.stringify(r)).not.toContain(secret);
    }
    const fx = buildFixture();
    (fx.input.rows.handoffRows[0] as unknown as Record<string, unknown>).artifact_hash = "a".repeat(64);
    const r = assembleLayerCEvidence(fx.input);
    expect(codes(r)).toContain("forbidden_secret_material");
    expect(JSON.stringify(r)).not.toContain("a".repeat(64));
  });

  it("emits evidence without token, hash, passenger id, cookie or login URL", () => {
    const fx = buildFixture();
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(true);
    const text = JSON.stringify(r);
    expect(text).not.toMatch(/artifact=|artifact_hash|artifactHash|drts_passenger|drtsPassenger|set-cookie|drts_session|notification-navigation\?/i);
  });

  it("documents the source of every output field and never uses a default source", () => {
    const sample = buildFixture().synthClicks[0] as LayerCClickHandoffRecord;
    const covered = new Set(LAYER_C_FIELD_SOURCE_TABLE.map((e) => e.evidencePath.split(".")[0]));
    for (const key of Object.keys(sample)) {
      expect(covered.has(key), key).toBe(true);
    }
    for (const e of LAYER_C_FIELD_SOURCE_TABLE) {
      expect(["database", "database_derived", "capture_required", "caller_provenance"]).toContain(e.sourceKind);
      expect(e.notes.length).toBeGreaterThan(0);
    }
    const v67 = readFileSync(resolve(REPO_ROOT, "infra/migrations/V0067__referral_embed_handoff_and_consent_ledger.sql"), "utf8");
    for (const col of ["entry_slug", "partner_user_ref", "issued_at", "expires_at", "consumed_at", "record jsonb"]) {
      expect(v67).toContain(col);
    }
  });
});

type AssembleLayerCEvidenceInputAlias = AssembleLayerCEvidenceInput;
