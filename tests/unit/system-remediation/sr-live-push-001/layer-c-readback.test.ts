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
  if (
    ["cancelled", "dispatch_failed", "dispatch_timeout", "no_supply"].includes(
      status,
    )
  ) {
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
      if (failOn && text.includes(failOn))
        throw new Error("driver says artifact=SECRET");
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
      expect(sql).not.toMatch(
        /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE|FOR\s+UPDATE)\b/i,
      );
      expect(sql).not.toMatch(
        /artifact_hash|drts_passenger_id|entry_host|SELECT \*/,
      );
    }
    for (const sql of Object.values(LAYER_C_READBACK_QUERIES)) {
      expect(sql).toMatch(/^SELECT /);
      expect(sql).not.toMatch(
        /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE)\b/i,
      );
    }
  });

  it("reuses Layer B's route query instead of copying it", () => {
    expect(LAYER_C_READBACK_QUERIES.orderPartnerNotificationRoutes).toBe(
      LAYER_B_READBACK_QUERIES.orderPartnerNotificationRoutes,
    );
  });

  it("rolls back and throws a fixed message on DB errors without echoing driver text", async () => {
    const fx = buildFixture();
    const { client, calls } = mockClient(
      fx.input.rows,
      "admin.phase1_referral_embed_handoffs",
    );
    await expect(
      readLayerCPersistentRows(client, { entrySlug: "e", orderIds: ["o"] }),
    ).rejects.toThrow(
      /^Layer C persistent readback failed and was rolled back$/,
    );
    expect(calls.at(-1)).toBe(LAYER_B_READBACK_TRANSACTION_SQL.rollback);
  });

  it("rejects empty reader input", async () => {
    const { client } = mockClient({ handoffRows: [], routeRows: [] });
    await expect(
      readLayerCPersistentRows(client, { entrySlug: "", orderIds: ["o"] }),
    ).rejects.toThrow();
    await expect(
      readLayerCPersistentRows(client, { entrySlug: "e", orderIds: [] }),
    ).rejects.toThrow();
  });

  it("assembles synthetic evidence judged synthetic_valid, and the formal verdict still rejects it", () => {
    const fx = buildFixture();
    const result = assembleLayerCEvidence(fx.input);
    expect(result.ok, JSON.stringify([result.missing, result.issues])).toBe(
      true,
    );
    if (!result.ok) return;
    const bundle: LivePushAcceptanceBundle = clone(fx.bundle);
    bundle.layerC = result.layerC;
    const synthetic = evaluateSyntheticLivePushBundle(bundle, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(
      synthetic.overallState,
      JSON.stringify(synthetic.layerC.reasons),
    ).toBe("synthetic_valid");
    expect(synthetic.isLiveProof).toBe(false);
    const formal = evaluateLivePushAcceptanceBundle(bundle, {
      expectedCandidateSha: CANDIDATE_SHA,
    });
    expect(formal.passed).toBe(false);
    expect(formal.overallState).not.toBe("verified");
  });

  it("takes ttl, order, screen and partner user from rows, not from caller values", () => {
    const fx = buildFixture();
    const row = fx.input.rows.handoffRows[0]!;
    row.expires_at = new Date(
      Date.parse(row.issued_at as string) + 90_000,
    ).toISOString();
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
    const dup = {
      ...fx.input.rows.handoffRows[0]!,
      issued_at: new Date(
        Date.parse(fx.input.rows.handoffRows[0]!.issued_at as string) + 500,
      ).toISOString(),
    };
    (fx.input.rows.handoffRows as ReferralEmbedHandoffRow[]).push(dup);
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(false);
    expect(
      r.issues.find((i) => i.code === "handoff_not_uniquely_matched")?.message,
    ).toMatch(/2 handoff rows/);
  });

  it("treats a row issued outside the click..open window as unmatched (clock skew is not corrected)", () => {
    const fx = buildFixture();
    const row = fx.input.rows.handoffRows[0]!;
    row.issued_at = new Date(
      Date.parse(row.issued_at as string) - 60_000,
    ).toISOString();
    const r = assembleLayerCEvidence(fx.input);
    expect(codes(r)).toContain("handoff_not_uniquely_matched");
    expect(
      r.issues.find((i) => i.code === "handoff_not_uniquely_matched")?.message,
    ).toMatch(/outside click\.\.open window: 1/);
  });

  it("does not mark a consumed handoff as an issued session without a capture", () => {
    const fx = buildFixture();
    delete fx.input.captures.clickHandoffs![0]!.freshHttpOnlySessionIssued;
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(false);
    expect(r.missing.map((m) => m.path)).toContain(
      "layerC.clickHandoffs[0].freshHttpOnlySessionIssued",
    );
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
    expect(codes(assembleLayerCEvidence(fx.input))).toContain(
      "handoff_not_consumed",
    );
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
      d.orderId === "order-synth-001"
        ? { ...d, partnerUserRef: "opaque-other" }
        : d,
    );
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain("route_partner_user_ref_mismatch");
    expect(codes(r)).toContain("handoff_partner_user_ref_mismatch");
  });

  it("rejects when the stored screen disagrees with the order status at click", () => {
    const fx = buildFixture();
    fx.input.captures.clickHandoffs![0]!.orderStatusAtClick = "completed";
    expect(codes(assembleLayerCEvidence(fx.input))).toContain(
      "screen_status_mismatch",
    );
  });

  it("reports device-after-click ordering without correcting clocks", () => {
    const fx = buildFixture();
    const dev = fx.input.captures.deviceDeliveries!.find(
      (d) => d.notificationId === "outbox-synth-001",
    )!;
    (dev as { deviceReceivedAtUtc: string }).deviceReceivedAtUtc =
      "2026-12-13T10:30:00.000Z";
    expect(codes(assembleLayerCEvidence(fx.input))).toContain(
      "timestamp_order_invalid",
    );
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
    for (const name of [
      "logoutRevoked",
      "accountSwitch",
      "wrongEntrySlug",
      "replayConsumedArtifact",
      "expiredArtifact",
      "expiredWebViewSessionWithAuthenticatedPartner",
      "unauthenticatedPartner",
    ]) {
      expect(paths).toContain(`layerC.negativeSecurity.${name}`);
    }
    expect(r.layerC).toBeNull();
  });

  it("requires partner resend dispatch records for partner_resend dedupe", () => {
    const fx = buildFixture();
    fx.input.captures.dedupeVerifications = [
      {
        ...fx.input.captures.dedupeVerifications![0]!,
        resendSource: "partner_resend",
      },
    ];
    const r = assembleLayerCEvidence(fx.input);
    expect(r.missing.map((m) => m.path)).toContain(
      "layerC.dedupeVerifications[0].partnerResendDispatches",
    );
  });

  it("requires explicit provenance and never defaults it", () => {
    const fx = buildFixture();
    const bad = { ...fx.input } as Record<string, unknown>;
    delete bad.evidenceSource;
    delete bad.isSynthetic;
    const r = assembleLayerCEvidence(
      bad as unknown as AssembleLayerCEvidenceInputAlias,
    );
    expect(r.missing.map((m) => m.path)).toEqual(
      expect.arrayContaining(["evidenceSource", "isSynthetic"]),
    );
    const mism = assembleLayerCEvidence({ ...fx.input, isSynthetic: false });
    expect(codes(mism)).toContain("invalid_provenance_combination");
  });

  it("rejects token, hash, passenger id, cookie and login URL material and never echoes it", () => {
    const secret = "SECRETVALUE123";
    const variants: Array<
      (c: AssembleLayerCEvidenceInputAlias["captures"]) => void
    > = [
      (c) =>
        ((c.clickHandoffs![0] as Record<string, unknown>).artifact = secret),
      (c) =>
        ((c.clickHandoffs![0] as Record<string, unknown>).artifactHash =
          secret),
      (c) =>
        ((c.clickHandoffs![0] as Record<string, unknown>).drtsPassengerId =
          secret),
      (c) => ((c.clickHandoffs![0] as Record<string, unknown>).cookie = secret),
      (c) =>
        ((c.clickHandoffs![0] as Record<string, unknown>).resolveEndpoint =
          `https://x/api/referral/notification-navigation?artifact=${secret}`),
      (c) =>
        ((c.clickHandoffs![0] as Record<string, unknown>).deviceCode =
          `Set-Cookie: drts_session=${secret}`),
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
    (
      fx.input.rows.handoffRows[0] as unknown as Record<string, unknown>
    ).artifact_hash = "a".repeat(64);
    const r = assembleLayerCEvidence(fx.input);
    expect(codes(r)).toContain("forbidden_secret_material");
    expect(JSON.stringify(r)).not.toContain("a".repeat(64));
  });

  it("emits evidence without token, hash, passenger id, cookie or login URL", () => {
    const fx = buildFixture();
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(true);
    const text = JSON.stringify(r);
    expect(text).not.toMatch(
      /artifact=|artifact_hash|artifactHash|drts_passenger|drtsPassenger|set-cookie|drts_session|notification-navigation\?/i,
    );
  });

  it("documents the source of every output field and never uses a default source", () => {
    const sample = buildFixture().synthClicks[0] as LayerCClickHandoffRecord;
    const covered = new Set(
      LAYER_C_FIELD_SOURCE_TABLE.map((e) => e.evidencePath.split(".")[0]),
    );
    for (const key of Object.keys(sample)) {
      expect(covered.has(key), key).toBe(true);
    }
    for (const e of LAYER_C_FIELD_SOURCE_TABLE) {
      expect([
        "database",
        "database_derived",
        "capture_required",
        "caller_provenance",
      ]).toContain(e.sourceKind);
      expect(e.notes.length).toBeGreaterThan(0);
    }
    const v67 = readFileSync(
      resolve(
        REPO_ROOT,
        "infra/migrations/V0067__referral_embed_handoff_and_consent_ledger.sql",
      ),
      "utf8",
    );
    for (const col of [
      "entry_slug",
      "partner_user_ref",
      "issued_at",
      "expires_at",
      "consumed_at",
      "record jsonb",
    ]) {
      expect(v67).toContain(col);
    }
  });
});

type Mutator = (fx: ReturnType<typeof buildFixture>) => void;

function rowMs(v: string | Date | null): number {
  return Date.parse(v as string);
}

function rejects(mutate: Mutator, code: string) {
  const fx = buildFixture();
  mutate(fx);
  const r = assembleLayerCEvidence(fx.input);
  expect(r.ok).toBe(false);
  expect(codes(r)).toContain(code);
  return r;
}

describe("SR-LIVE-PUSH-001-DEV-6 layer C review round 1 fixes", () => {
  const SECRET = "ZZSECRETZZ";
  const HASH = "ab12".repeat(16);
  const sensitiveValues = [
    `drts_referral_embed_session=${SECRET}`,
    `drts_referral_embed_bearer=${SECRET}`,
    `x ${HASH} ${SECRET}`,
    `passenger_123e4567-e89b-12d3-a456-426614174000${SECRET}`,
    `https%3A%2F%2Fx%2Fapi%2Freferral%2Fnotification-navigation%3Fartifact%3D${SECRET}`,
    `Cookie: a=${SECRET}`,
    `https://partner.example/login?code=${SECRET}`,
  ];

  it.each(sensitiveValues)(
    "rejects %# in a device delivery observation ref and never echoes it",
    (value) => {
      const fx = buildFixture();
      fx.input.captures.deviceDeliveries![0]!.deviceObservationRef = value;
      const r = assembleLayerCEvidence(fx.input);
      expect(r.ok).toBe(false);
      expect(codes(r)).toContain("forbidden_secret_material");
      const text = JSON.stringify(r);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(HASH);
    },
  );

  it("rejects unknown pass-through fields in every block without echoing their names", () => {
    const blocks: Array<
      (fx: ReturnType<typeof buildFixture>, k: string) => void
    > = [
      (fx, k) =>
        ((
          fx.input.captures.authorization as unknown as Record<string, unknown>
        )[k] = "v"),
      (fx, k) =>
        ((
          fx.input.captures.deviceDeliveries![0] as unknown as Record<
            string,
            unknown
          >
        )[k] = "v"),
      (fx, k) =>
        ((
          fx.input.captures.dedupeVerifications![0] as unknown as Record<
            string,
            unknown
          >
        )[k] = "v"),
      (fx, k) =>
        ((
          fx.input.captures.negativeSecurity!
            .logoutRevoked as unknown as Record<string, unknown>
        )[k] = "v"),
      (fx, k) =>
        ((
          fx.input.captures.negativeSecurity as unknown as Record<
            string,
            unknown
          >
        )[k] = { a: 1 }),
      (fx, k) =>
        ((
          fx.input.captures.clickHandoffs![0] as unknown as Record<
            string,
            unknown
          >
        )[k] = "v"),
    ];
    for (const key of ["handoff", "passengerRef", `tokenLike${SECRET}`]) {
      for (const mutate of blocks) {
        const fx = buildFixture();
        mutate(fx, key);
        const r = assembleLayerCEvidence(fx.input);
        expect(r.ok).toBe(false);
        expect(r.issues.length).toBeGreaterThan(0);
        expect(JSON.stringify(r)).not.toContain(SECRET);
        expect(JSON.stringify(r)).not.toContain("passengerRef");
      }
    }
  });

  it("copies only known fields and the result still evaluates as synthetic_valid", () => {
    const fx = buildFixture();
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(Object.keys(r.layerC.deviceDeliveries![0]!).sort()).toEqual(
      Object.keys(fx.bundle.layerC!.deviceDeliveries![0]!).sort(),
    );
  });

  it("does not echo driver text when BEGIN fails", async () => {
    const fx = buildFixture();
    const { client } = mockClient(fx.input.rows, "BEGIN");
    await expect(
      readLayerCPersistentRows(client, { entrySlug: "e", orderIds: ["o"] }),
    ).rejects.toThrow(
      /^Layer C persistent readback failed and was rolled back$/,
    );
  });

  it("does not echo a token-bearing field name in the path", () => {
    const fx = buildFixture();
    (fx.input.captures.clickHandoffs![0] as unknown as Record<string, unknown>)[
      `a${HASH}`
    ] = "x";
    (
      fx.input.captures.deviceDeliveries![0] as unknown as Record<
        string,
        unknown
      >
    )[`b${HASH}`] = { c: `Cookie: ${SECRET}` };
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(HASH);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });
});

describe("SR-LIVE-PUSH-001-DEV-6 layer C single-use and ordering", () => {
  it("reports every click that maps to the same single-use handoff row", () => {
    const fx = buildFixture();
    const first = fx.input.captures.clickHandoffs![0]!;
    (fx.input.captures.clickHandoffs as LayerCClickCapture[]).push({
      ...first,
      deviceCode: "other-device",
    });
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(false);
    const dup = r.issues
      .filter((i) => i.code === "handoff_not_uniquely_matched")
      .map((i) => i.path);
    expect(dup).toEqual(
      expect.arrayContaining([
        "layerC.clickHandoffs[0]",
        `layerC.clickHandoffs[${fx.input.captures.clickHandoffs!.length - 1}]`,
      ]),
    );
  });

  it("rejects consumed_at later than openedAtUtc", () => {
    rejects((fx) => {
      const click = fx.input.captures.clickHandoffs![0]!;
      fx.input.rows.handoffRows[0]!.consumed_at = new Date(
        rowMs(click.openedAtUtc!) + 60_000,
      ).toISOString();
      fx.input.rows.handoffRows[0]!.expires_at = new Date(
        rowMs(click.openedAtUtc!) + 600_000,
      ).toISOString();
    }, "timestamp_order_invalid");
  });

  it("rejects consumed_at later than expires_at", () => {
    rejects((fx) => {
      const h = fx.input.rows.handoffRows[0]!;
      h.expires_at = new Date(rowMs(h.consumed_at) - 1000).toISOString();
    }, "timestamp_order_invalid");
  });

  it("rejects consumed_at earlier than issued_at", () => {
    rejects((fx) => {
      const h = fx.input.rows.handoffRows[0]!;
      h.consumed_at = new Date(rowMs(h.issued_at) - 1).toISOString();
    }, "timestamp_order_invalid");
  });

  it("rejects clickedAtUtc later than openedAtUtc", () => {
    rejects((fx) => {
      const c = fx.input.captures.clickHandoffs![0]!;
      const clicked = c.clickedAtUtc!;
      c.clickedAtUtc = c.openedAtUtc!;
      c.openedAtUtc = clicked;
    }, "timestamp_order_invalid");
  });

  it("does not match a handoff issued after openedAtUtc", () => {
    rejects((fx) => {
      const c = fx.input.captures.clickHandoffs![0]!;
      const h = fx.input.rows.handoffRows[0]!;
      h.issued_at = new Date(rowMs(c.openedAtUtc!) + 1).toISOString();
      h.consumed_at = new Date(rowMs(c.openedAtUtc!) + 2).toISOString();
      h.expires_at = new Date(rowMs(c.openedAtUtc!) + 120_001).toISOString();
    }, "handoff_not_uniquely_matched");
  });

  it("rejects an expires_at that is not a whole number of seconds after issued_at", () => {
    rejects((fx) => {
      const h = fx.input.rows.handoffRows[0]!;
      h.expires_at = new Date(rowMs(h.issued_at) + 120_500).toISOString();
    }, "handoff_ttl_invalid");
  });

  it("rejects a handoff that is not consumed", () => {
    rejects((fx) => {
      fx.input.rows.handoffRows[0]!.consumed_at = null;
    }, "handoff_not_consumed");
  });

  it.each([
    [
      "tenant_id null",
      (h: ReferralEmbedHandoffRow) => (h.tenant_id = null),
      "handoff_tenant_mismatch",
    ],
    [
      "partner_id null",
      (h: ReferralEmbedHandoffRow) => (h.partner_id = null),
      "handoff_partner_mismatch",
    ],
    [
      "tenant_id differs",
      (h: ReferralEmbedHandoffRow) => (h.tenant_id = "other"),
      "handoff_tenant_mismatch",
    ],
    [
      "partner_id differs",
      (h: ReferralEmbedHandoffRow) => (h.partner_id = "other"),
      "handoff_partner_mismatch",
    ],
  ])("rejects handoff ownership: %s", (_n, mutate, code) => {
    rejects((fx) => void mutate(fx.input.rows.handoffRows[0]!), code);
  });

  it.each([
    ["ride_ref", "route_ride_ref_mismatch"],
    ["tenant_id", "route_tenant_mismatch"],
    ["partner_id", "route_partner_mismatch"],
    ["entry_slug", "route_entry_slug_mismatch"],
    ["partner_user_ref", "route_partner_user_ref_mismatch"],
  ] as const)(
    "rejects a route row whose %s differs from Layer B",
    (field, code) => {
      rejects((fx) => {
        (fx.input.rows.routeRows[0] as unknown as Record<string, string>)[
          field
        ] = "other";
      }, code);
    },
  );

  it("rejects when the click maps to zero or several Layer B deliveries", () => {
    rejects((fx) => {
      fx.input.layerBDeliveries = [
        ...fx.input.layerBDeliveries,
        structuredClone(fx.input.layerBDeliveries[0]!),
      ];
    }, "layer_b_delivery_not_unique");
    rejects((fx) => {
      fx.input.layerBDeliveries = [];
    }, "layer_b_delivery_not_unique");
  });

  it("rejects an observed landedView that differs from the stored screen", () => {
    rejects((fx) => {
      const c = fx.input.captures.clickHandoffs![0]!;
      const screen = fx.input.rows.handoffRows[0]!.navigation_screen;
      c.landedView = screen === "trip" ? "receipt" : "trip";
    }, "landed_view_mismatch");
  });

  it("rejects stored screen that disagrees with the order status at click", () => {
    rejects((fx) => {
      fx.input.rows.handoffRows[0]!.navigation_screen = "trip";
      fx.input.captures.clickHandoffs![0]!.orderStatusAtClick = "completed";
    }, "screen_status_mismatch");
  });

  it("rejects invalid SHAs", () => {
    rejects((fx) => {
      fx.input.candidateSha = "abc";
    }, "invalid_sha");
    rejects((fx) => {
      fx.input.deployedSha = "A".repeat(40);
    }, "invalid_sha");
  });
});

describe("SR-LIVE-PUSH-001-DEV-6 layer C itemized missing captures", () => {
  function missingOf(mutate: Mutator): string[] {
    const fx = buildFixture();
    mutate(fx);
    const r = assembleLayerCEvidence(fx.input);
    expect(r.ok).toBe(false);
    return r.missing.map((m) => m.path);
  }

  it("lists each field of an empty authorization", () => {
    const paths = missingOf(
      (fx) => void (fx.input.captures.authorization = {} as never),
    );
    for (const f of [
      "authorized",
      "approvalRef",
      "partnerCode",
      "endpointCode",
      "nativeAppVersion",
      "supportedPlatforms",
      "verifiedPlatforms",
      "devices",
    ]) {
      expect(paths).toContain(`layerC.authorization.${f}`);
    }
  });

  it("lists fields of empty negative cases and treats null as missing", () => {
    const paths = missingOf((fx) => {
      const n = fx.input.captures.negativeSecurity as Record<string, unknown>;
      for (const k of Object.keys(n)) n[k] = {};
    });
    expect(paths).toContain("layerC.negativeSecurity.logoutRevoked.httpStatus");
    expect(paths).toContain(
      "layerC.negativeSecurity.unauthenticatedPartner.orderEnumerated",
    );
    expect(paths).toContain(
      "layerC.negativeSecurity.replayConsumedArtifact.autoCreatedOrder",
    );
    const nullPaths = missingOf((fx) => {
      (
        fx.input.captures.negativeSecurity as Record<string, unknown>
      ).accountSwitch = null;
      (
        fx.input.captures.authorization as unknown as Record<string, unknown>
      ).approvalRef = null;
      (
        fx.input.captures.clickHandoffs![0] as unknown as Record<
          string,
          unknown
        >
      ).resolveHttpStatus = null;
      fx.input.captures.clickHandoffs![0]!.replayRejected!.getNavigationStatus =
        null as never;
    });
    expect(nullPaths).toEqual(
      expect.arrayContaining([
        "layerC.negativeSecurity.accountSwitch",
        "layerC.authorization.approvalRef",
        "layerC.clickHandoffs[0].resolveHttpStatus",
        "layerC.clickHandoffs[0].replayRejected.getNavigationStatus",
      ]),
    );
  });

  it("lists fields of empty dedupe records and device deliveries", () => {
    const paths = missingOf((fx) => {
      fx.input.captures.dedupeVerifications = [{} as never];
      fx.input.captures.deviceDeliveries = [{} as never];
    });
    expect(paths).toContain("layerC.dedupeVerifications[0].resendAttemptCount");
    expect(paths).toContain(
      "layerC.dedupeVerifications[0].renderedCountOnDevice",
    );
    expect(paths).toContain("layerC.deviceDeliveries[0].platform");
    expect(paths).toContain("layerC.deviceDeliveries[0].deviceObservationRef");
    expect(paths).toContain("layerC.deviceDeliveries[0].deliveryStage");
    expect(paths).toContain("layerC.deviceDeliveries[0].deviceReceivedAtUtc");
  });

  it("lists a single click without a matching device receipt", () => {
    const paths = missingOf((fx) => {
      fx.input.captures.deviceDeliveries =
        fx.input.captures.deviceDeliveries!.filter(
          (d) =>
            d.notificationId !==
            fx.input.captures.clickHandoffs![0]!.notificationId,
        );
    });
    expect(paths).toContain("layerC.clickHandoffs[0].deviceDelivery");
  });

  it("lists a replay missing only the GET or only the POST status", () => {
    expect(
      missingOf(
        (fx) =>
          void delete fx.input.captures.clickHandoffs![0]!.replayRejected!
            .getNavigationStatus,
      ),
    ).toEqual(["layerC.clickHandoffs[0].replayRejected.getNavigationStatus"]);
    expect(
      missingOf(
        (fx) =>
          void delete fx.input.captures.clickHandoffs![0]!.replayRejected!
            .postSessionExchangeStatus,
      ),
    ).toEqual([
      "layerC.clickHandoffs[0].replayRejected.postSessionExchangeStatus",
    ]);
  });

  it("lists a single absent negative case", () => {
    expect(
      missingOf(
        (fx) => void delete fx.input.captures.negativeSecurity!.expiredArtifact,
      ),
    ).toEqual(["layerC.negativeSecurity.expiredArtifact"]);
  });

  it("lists absent provenance, SHAs and click list", () => {
    const paths = missingOf((fx) => {
      const raw = fx.input as unknown as Record<string, unknown>;
      delete raw.candidateSha;
      delete raw.deployedSha;
      fx.input.captures.clickHandoffs = [];
    });
    expect(paths).toEqual(
      expect.arrayContaining([
        "candidateSha",
        "deployedSha",
        "layerC.clickHandoffs",
      ]),
    );
  });
});

type AssembleLayerCEvidenceInputAlias = AssembleLayerCEvidenceInput;
