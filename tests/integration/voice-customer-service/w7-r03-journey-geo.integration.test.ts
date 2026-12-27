/**
 * D1 component probes, NOT full 86-case journey acceptance. See case-index.json.
 * Hosted only: explicit URL; no generic DATABASE_URL fallback. SQL seeds only
 * session admission and fault/expiry state, never successful receipts/orders.
 * Geo provider responses are synthetic; VoiceLocationService, official V0147
 * repositories, confirmation, service-area evaluator and order mutations run
 * unmocked. Refund fixtures reuse full production migrations and a synthetic
 * PSP. No telephony, model, real geography, real PSP, quota or supply claim.
 */
import type { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  voiceAgentToolCallSchema,
  type GeocodeCandidate,
  type GeoPoint,
  type VoiceAgentToolCall,
} from "@drts/contracts";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import type { GeoService } from "../../../apps/api/src/modules/geo/geo.service";
import {
  VoiceLocationService,
  type ConversationalLocationStore,
  type ConversationalLocationTaskState,
  type ResolveLocationToolInput,
} from "../../../apps/api/src/modules/geo/voice-location.service";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import {
  createVoiceBookingCommandAccess,
  VoiceCommandCheckpointAuthority,
} from "../../../apps/api/src/modules/voice-booking/voice-booking-command-access";
import { VoiceBookingCommandService } from "../../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceCommandRunnerService } from "../../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { VoiceEvidenceService } from "../../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import {
  createW7PgHarness,
  DEFAULT_VOICE_CAPABILITY_SCOPES,
  WORKLOAD_IDENTITY,
  type SeededSession,
  type W7PgHarness,
} from "./w7-handoff-recovery/harness";
import { createJourneyHarness } from "./w7-journey-geo/postgres-harness";
import { PassengerKnowledgeRepository } from "../../../apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge.repository";
import { PaymentPostgresHarness } from "../../unit/pax-qa-20261009/payment-postgres-harness";

describe.skipIf(!process.env.UV_BOOKING_TEST_DATABASE_URL)(
  "W7 journey/geo real PostgreSQL D1 components",
  () => {
    const h = createJourneyHarness();
    const payment = new PaymentPostgresHarness();
    let paymentOpened = false;
    type Session = Awaited<ReturnType<typeof h.seedSession>>;
    const observations: Array<{ label: string; rows: unknown[] }> = [];

    /** A new order keeps the brand and operating unit of its scope. */
    async function storesOrigin(db: Pick<Pool, "query">, orderId: unknown) {
      const { rows } = await db.query(
        `SELECT o.record->>'brandId' = r.brand_id AS brand,
           o.record ? 'operatingUnitId' AND o.record->>'operatingUnitId'
             IS NOT DISTINCT FROM r.operating_unit_id AS operating_unit
         FROM ops.phase1_owned_orders o JOIN voice.resource_scope r
           ON r.scope_id::text = o.record->>'resourceScopeId'
         WHERE o.order_id=$1`,
        [orderId],
      );
      expect(rows).toEqual([{ brand: true, operating_unit: true }]);
    }
    const outcomes: Array<{
      test: string;
      status: string;
      readbacks: unknown[];
    }> = [];

    let databaseMetadata: Record<string, unknown> | null = null;
    beforeAll(async () => {
      await h.open();
      const metadata = await h
        .read()
        .query(
          "SELECT current_setting('server_version') AS postgres_version, postgis_full_version() AS postgis_version, current_database() AS isolated_database",
        );
      databaseMetadata = metadata.rows[0];
      expect(String(databaseMetadata?.postgres_version)).toMatch(/^16\./);
      expect(String(databaseMetadata?.postgis_version)).toContain("POSTGIS=");
    }, 60_000);
    afterEach((ctx) => {
      outcomes.push({
        test: ctx.task.name,
        status: ctx.task.result?.state ?? "unknown",
        readbacks: observations.splice(0),
      });
    });
    afterAll(async () => {
      try {
        mkdirSync(".artifacts/voice-r03-postgres", { recursive: true });
        writeFileSync(
          ".artifacts/voice-r03-postgres/w7-journey-geo-readbacks.json",
          JSON.stringify(
            {
              taskId: "VOICE-W7-JOURNEY-GEO-PG-20261212",
              sourceSha: execFileSync("git", ["rev-parse", "HEAD"], {
                encoding: "utf8",
              }).trim(),
              workflowSha: process.env.GITHUB_SHA ?? null,
              runId: process.env.GITHUB_RUN_ID ?? null,
              databaseMetadata,
              syntheticGeoProvider: true,
              fullJourneyAcceptance: false,
              outcomes,
            },
            null,
            2,
          ),
        );
      } finally {
        try {
          await payment.close();
        } finally {
          await h.close();
        }
      }
    }, 60_000);

    async function read(label: string, sql: string, values: unknown[] = []) {
      const result = await h.read().query(sql, values);
      observations.push({ label, rows: result.rows });
      return result.rows;
    }

    async function businessState(s: Session) {
      return read(
        "independent business counts",
        `SELECT
        (SELECT count(*)::int FROM ops.phase1_owned_orders WHERE call_id=$1) AS orders,
        (SELECT count(*)::int FROM voice.command_receipt WHERE call_id=$1) AS receipts,
        (SELECT count(*)::int FROM voice.call_resource_link WHERE voice_session_id=$2) AS links,
        (SELECT count(*)::int FROM voice.confirmation WHERE voice_session_id=$2 AND state='consumed') AS consumed`,
        [s.callId, s.sid],
      );
    }

    const store: ConversationalLocationStore = {
      findLocationTaskByRef: (ref) =>
        h.repository.findLocationTaskByRef(
          ref,
        ) as Promise<ConversationalLocationTaskState | null>,
      upsertLocationTask: (row) =>
        h.repository.upsertLocationTask(
          row,
        ) as Promise<ConversationalLocationTaskState | null>,
      invalidateProposalsForTask: (sid, task) =>
        h.repository.invalidateProposalsForTask(sid, task),
    };

    function candidate(id: string, location: GeoPoint): GeocodeCandidate {
      return {
        candidateId: `provider-${id}`,
        providerCandidateId: `provider-${id}`,
        placeId: `stable-${id}`,
        provider: "google",
        displayName: `synthetic-${id}`,
        address: `synthetic-${id}`,
        location,
        confidence: "exact",
        metadata: { curbsideStopAllowed: true },
      };
    }

    function geoHarness(location = { lat: 25.0478, lng: 121.517 }) {
      let candidates = [candidate("A", location), candidate("B", location)];
      let identityOverride: string | undefined;
      const resolve = vi.fn(async (req: { placeId?: string | null }) => ({
        provider: "google",
        resolvedAt: new Date().toISOString(),
        address: {
          address: `synthetic-${req.placeId}`,
          normalizedAddress: `synthetic-${req.placeId}`,
          ...location,
          placeId: identityOverride ?? req.placeId,
          coordinateSource: "provider_candidate",
          geocodeConfidence: "exact",
        },
      }));
      const service = new VoiceLocationService({
        health: () => ({
          status: "healthy",
          failClosed: false,
          mode: "external",
        }),
        search: async () => ({ degraded: false, candidates }),
        resolve,
      } as unknown as GeoService);
      return {
        run: (
          s: Session,
          input: ResolveLocationToolInput,
          productKind: "ordinary_taxi" | "autonomous" = "ordinary_taxi",
        ) =>
          service.executeConversationalResolve({
            voiceSessionId: s.sid,
            input,
            store,
            productKind,
            approvedAutonomousZoneIds: ["approved-zone"],
          }),
        resolve,
        reorder: () => {
          candidates = [...candidates].reverse();
        },
        mismatch: () => {
          identityOverride = "foreign-place";
        },
      };
    }

    async function search(
      g: ReturnType<typeof geoHarness>,
      s: Session,
      task: string = randomUUID(),
      field: "pickup" | "dropoff" = "pickup",
    ) {
      const result = await g.run(s, {
        mode: "search",
        task_ref: task,
        field,
        description: "synthetic",
      });
      expect(result.outcome).toBe("needs_input");
      const row = await h.repository.findLocationTaskByRef(
        String(result.data.location_task_ref),
      );
      expect(row).not.toBeNull();
      return row!;
    }

    async function proposal(
      s: Session,
      taskRef: string = randomUUID(),
      expiresAt = new Date(Date.now() + 120_000).toISOString(),
    ) {
      const operationRef = `op_${randomUUID()}`;
      const intent = await h.repository.createOrGetTaskIntent({
        voiceSessionId: s.sid,
        taskRef,
        operationRef,
        action: "create_owned_order",
        effect: "create_booking",
      });
      return h.repository.createProposal({
        voiceSessionId: s.sid,
        intentId: intent.intentId,
        taskRef,
        operationRef,
        proposalRef: `prop_${randomUUID()}`,
        proposalVersion: 1,
        effect: "create_booking",
        resourceRefs: [],
        payload: { synthetic: true },
        payloadHash: "synthetic-probe",
        resourceVersions: {},
        policyVersion: "scope-v1",
        locationEvidenceRefs: [],
        authoritativeReadback: "synthetic component readback",
        readbackVersion: "v1",
        confirmationPurpose: "create_booking",
        expiresAt,
      });
    }

    async function beginReadback(s: Session, ref: string, journey = h) {
      const result = await journey.confirmation.presentProposalConfirmation({
        voiceSessionId: s.sid,
        proposalRef: ref,
        trustedContext: journey.makeCtx(s, randomUUID()).trustedContext,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.errorCode);
      return result;
    }

    async function present(s: Session, ref: string, journey = h) {
      const { confirmationId } = await beginReadback(s, ref, journey);
      const answer = await captureR03CallerEvidence(
        s.sid,
        confirmationId,
        async (playback) => {
          const armed =
            await journey.confirmation.markProposalReadbackCompleted({
              voiceSessionId: s.sid,
              confirmationId,
              ...playback,
            });
          expect(armed).toBe(true);
          return armed;
        },
      );
      return {
        confirmationId,
        utterance: answer.confirmationUtterance!,
        // Retry the same answer with the current execution, grants and policy.
        withAnswer(ctx: Parameters<typeof journey.ports.executeToolCall>[1]) {
          return {
            ...ctx,
            trustedContext: { ...ctx.trustedContext, ...answer },
          };
        },
      };
    }

    function respond(
      s: Session,
      ref: string,
      decision: "confirm" | "correct" = "confirm",
    ) {
      return h.confirmation.respondToProposalConfirmation({
        voiceSessionId: s.sid,
        proposalRef: ref,
        decision,
        trustedContext: h.makeCtx(s, randomUUID()).trustedContext,
      });
    }

    it("VA-G03: clue remove/set persists, stale CAS is rejected and only that task's proposal invalidates", async () => {
      const s = await h.seedSession();
      const g = geoHarness();
      const r = await g.run(s, {
        mode: "search",
        task_ref: "outbound",
        field: "pickup",
        description: "synthetic",
        clues: { entrance_description: "front" },
      });
      const ref = String(r.data.location_task_ref);
      const row = (await h.repository.findLocationTaskByRef(ref))!;
      const original = await proposal(s, "outbound");
      const other = await proposal(s, "return");
      const clue = row.currentClues[0]!;
      const update = {
        mode: "refine" as const,
        location_task_ref: ref,
        field: "pickup" as const,
        expected_resolution_version: 1,
        description: "synthetic rear",
        clue_updates: [
          { op: "remove" as const, clue_ref: clue.clue_ref },
          {
            op: "set" as const,
            field: "entrance_description" as const,
            value: "rear",
          },
        ],
      };
      expect((await g.run(s, update)).outcome).toBe("needs_input");
      const after = await read(
        "refined clues and CAS",
        "SELECT resolution_version,current_clues FROM voice.location_task WHERE location_task_ref=$1",
        [ref],
      );
      expect(after[0].resolution_version).toBe(2);
      expect(after[0].current_clues).toEqual([
        expect.objectContaining({
          field: "entrance_description",
          value: "rear",
        }),
      ]);
      expect((await g.run(s, update)).errorCode).toBe("ORDER_VERSION_CHANGED");
      expect(
        await read(
          "stale CAS does not overwrite",
          "SELECT resolution_version,current_clues FROM voice.location_task WHERE location_task_ref=$1",
          [ref],
        ),
      ).toEqual(after);
      expect(
        (await h.repository.findProposalByRef(original.proposalRef))?.status,
      ).toBe("invalidated");
      expect(
        (await h.repository.findProposalByRef(other.proposalRef))?.status,
      ).toBe("prepared");
      // Current schema stores the latest clues only: no claim of a durable removal history.
      expect(await businessState(s)).toEqual([
        { orders: 0, receipts: 0, links: 0, consumed: 0 },
      ]);
    });

    it("VA-G08: expired candidate revalidates stable identity after provider reorder and persists fresh location", async () => {
      const s = await h.seedSession();
      const g = geoHarness();
      const row = await search(g, s);
      const a = row.candidates.find((c) => c.placeId === "stable-A")!;
      await h
        .read()
        .query(
          "UPDATE voice.location_task SET expires_at=now()-interval '1 second' WHERE location_task_ref=$1",
          [row.locationTaskRef],
        );
      g.reorder();
      const result = await g.run(s, {
        mode: "select",
        field: "pickup",
        location_task_ref: row.locationTaskRef,
        expected_resolution_version: 1,
        candidate_ref: String(a.candidate_ref),
      });
      expect(result.outcome).toBe("ok");
      expect(g.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          placeId: "stable-A",
          candidateId: "provider-A",
        }),
      );
      const persisted = await read(
        "stable identity and new expiry",
        "SELECT resolution_version,resolved_location,pickup_plan,operational_status,expires_at FROM voice.location_task WHERE location_task_ref=$1",
        [row.locationTaskRef],
      );
      expect(persisted[0].resolution_version).toBe(2);
      expect(persisted[0].resolved_location.placeId).toBe("stable-A");
      expect(new Date(persisted[0].expires_at).getTime()).toBeGreaterThan(
        Date.now(),
      );
      expect(
        await h.repository.findResolvedLocationByRef(
          s.sid,
          String(result.data.location_ref),
        ),
      ).toStrictEqual({
        ...persisted[0].resolved_location,
        pickupPlan: persisted[0].pickup_plan,
        operationalStatus: persisted[0].operational_status,
      });
      expect(
        await h.repository.findResolvedLocationByRef(
          (await h.seedSession()).sid,
          String(result.data.location_ref),
        ),
      ).toBeNull();
    });

    it("VA-G08: identity mismatch and expired resolved refs cannot overwrite a selected location", async () => {
      const s = await h.seedSession();
      const g = geoHarness();
      const row = await search(g, s);
      g.mismatch();
      const result = await g.run(s, {
        mode: "select",
        field: "pickup",
        location_task_ref: row.locationTaskRef,
        expected_resolution_version: 1,
        candidate_ref: String(row.candidates[0]!.candidate_ref),
      });
      expect(result.data.unresolved_constraints).toEqual([
        "candidate_identity_changed",
      ]);
      expect(
        await read(
          "identity mismatch no write",
          "SELECT resolution_version,location_ref FROM voice.location_task WHERE location_task_ref=$1",
          [row.locationTaskRef],
        ),
      ).toEqual([{ resolution_version: 1, location_ref: null }]);
      const freshGeo = geoHarness();
      const selected = await freshGeo.run(s, {
        mode: "select",
        field: "pickup",
        location_task_ref: row.locationTaskRef,
        expected_resolution_version: 1,
        candidate_ref: String(row.candidates[0]!.candidate_ref),
      });
      expect(selected.outcome).toBe("ok");
      await h
        .read()
        .query(
          "UPDATE voice.location_task SET expires_at=now()-interval '1 second' WHERE location_task_ref=$1",
          [row.locationTaskRef],
        );
      expect(
        await h.repository.findResolvedLocationByRef(
          s.sid,
          String(selected.data.location_ref),
        ),
      ).toBeNull();
    });

    it("VA-G11: outbound/return, pickup/dropoff and cross-session candidates are isolated with zero overwrite", async () => {
      const s = await h.seedSession();
      const foreign = await h.seedSession();
      const g = geoHarness();
      const outbound = await search(g, s, "outbound");
      const back = await search(g, s, "return");
      const dropoff = await search(g, s, "outbound", "dropoff");
      const before = await read(
        "all tasks before denials",
        "SELECT * FROM voice.location_task WHERE voice_session_id=$1 ORDER BY location_task_ref",
        [s.sid],
      );
      const select = {
        mode: "select" as const,
        field: "pickup" as const,
        location_task_ref: outbound.locationTaskRef,
        expected_resolution_version: 1,
        candidate_ref: String(back.candidates[0]!.candidate_ref),
      };
      expect((await g.run(s, select)).errorCode).toBe(
        "RESOURCE_NOT_ACCESSIBLE",
      );
      expect(
        (
          await g.run(s, {
            ...select,
            candidate_ref: String(dropoff.candidates[0]!.candidate_ref),
          })
        ).errorCode,
      ).toBe("RESOURCE_NOT_ACCESSIBLE");
      expect((await g.run(s, { ...select, field: "dropoff" })).errorCode).toBe(
        "RESOURCE_NOT_ACCESSIBLE",
      );
      expect((await g.run(foreign, select)).errorCode).toBe(
        "RESOURCE_NOT_ACCESSIBLE",
      );
      expect(
        await read(
          "all tasks after denials",
          "SELECT * FROM voice.location_task WHERE voice_session_id=$1 ORDER BY location_task_ref",
          [s.sid],
        ),
      ).toEqual(before);
      expect(await businessState(s)).toEqual([
        { orders: 0, receipts: 0, links: 0, consumed: 0 },
      ]);
    });

    it("VA-G09: identical roadside point persists taxi eligibility and autonomous denial separately", async () => {
      const s = await h.seedSession();
      const g = geoHarness();
      for (const product of ["ordinary_taxi", "autonomous"] as const) {
        const row = await search(g, s, product);
        const result = await g.run(
          s,
          {
            mode: "select",
            field: "pickup",
            location_task_ref: row.locationTaskRef,
            expected_resolution_version: 1,
            candidate_ref: String(row.candidates[0]!.candidate_ref),
          },
          product,
        );
        expect(result.outcome).toBe(
          product === "ordinary_taxi" ? "ok" : "rejected",
        );
        const rows = await read(
          "product-specific eligibility",
          "SELECT operational_status,pickup_plan FROM voice.location_task WHERE location_task_ref=$1",
          [row.locationTaskRef],
        );
        expect(rows[0].operational_status).toBe(
          product === "ordinary_taxi" ? "eligible" : "ineligible",
        );
        expect(rows[0].pickup_plan.productKind).toBe(product);
      }
      expect(await businessState(s)).toEqual([
        { orders: 0, receipts: 0, links: 0, consumed: 0 },
      ]);
    });

    it("VA-C07 / VA-S03: strict model schema rejects forged authority; cross-session confirmation consumes nothing", async () => {
      const s = await h.seedSession();
      const foreign = await h.seedSession();
      const p = await proposal(s);
      await present(s, p.proposalRef);
      const before = await read(
        "confirmation before forged input",
        "SELECT * FROM voice.confirmation WHERE voice_session_id=$1",
        [s.sid],
      );
      for (const injection of [
        { confirmed: true },
        { evidence_ref: "fake" },
        { tenantId: "platform_admin" },
        { resourceScopeId: foreign.scopeId },
      ]) {
        expect(
          voiceAgentToolCallSchema.safeParse({
            name: "respond_to_confirmation",
            args: {
              proposal_ref: p.proposalRef,
              decision: "confirm",
              ...injection,
            },
          }).success,
        ).toBe(false);
      }
      expect(await respond(foreign, p.proposalRef)).toMatchObject({
        ok: false,
        errorCode: "RESOURCE_NOT_ACCESSIBLE",
      });
      expect(
        await read(
          "confirmation after forged input",
          "SELECT * FROM voice.confirmation WHERE voice_session_id=$1",
          [s.sid],
        ),
      ).toEqual(before);
      expect(await businessState(s)).toEqual([
        { orders: 0, receipts: 0, links: 0, consumed: 0 },
      ]);
    });

    it("VA-C03 / VA-C04: correction invalidates old proposal; unfinished playback rejects with zero business writes", async () => {
      const s = await h.seedSession();
      const p = await proposal(s);
      await beginReadback(s, p.proposalRef);
      expect(await respond(s, p.proposalRef)).toMatchObject({
        ok: false,
        errorCode: "CONFIRMATION_NOT_ARMED",
      });
      expect(await respond(s, p.proposalRef, "correct")).toMatchObject({
        ok: true,
        status: "corrected",
      });
      expect(
        (await h.repository.findProposalByRef(p.proposalRef))?.status,
      ).toBe("invalidated");
      expect(await respond(s, p.proposalRef)).toMatchObject({
        ok: false,
        errorCode: "CONFIRMATION_NOT_ARMED",
      });
      expect(await businessState(s)).toEqual([
        { orders: 0, receipts: 0, links: 0, consumed: 0 },
      ]);
    });

    it("VA-C08: presenting a second proposal invalidates only the previous active slot", async () => {
      const s = await h.seedSession();
      const a = await proposal(s);
      const b = await proposal(s);
      await present(s, a.proposalRef);
      await present(s, b.proposalRef);
      expect(await respond(s, a.proposalRef)).toMatchObject({
        ok: false,
        errorCode: "CONFIRMATION_NOT_ARMED",
      });
      const slots = await read(
        "single active slot",
        "SELECT state,count(*)::int AS n FROM voice.confirmation WHERE voice_session_id=$1 GROUP BY state ORDER BY state",
        [s.sid],
      );
      expect(slots).toEqual([
        { state: "awaiting_answer", n: 1 },
        { state: "invalidated", n: 1 },
      ]);
      expect(await businessState(s)).toEqual([
        { orders: 0, receipts: 0, links: 0, consumed: 0 },
      ]);
    });

    it("VA-C10: proposal expiry is persisted and cannot consume the awaiting slot", async () => {
      const s = await h.seedSession();
      const p = await proposal(s);
      await present(s, p.proposalRef);
      await h
        .read()
        .query(
          "UPDATE voice.proposal SET expires_at=now()-interval '1 second' WHERE proposal_ref=$1",
          [p.proposalRef],
        );
      expect(await respond(s, p.proposalRef)).toMatchObject({
        ok: false,
        errorCode: "PROPOSAL_EXPIRED",
      });
      expect(
        await read(
          "expiry persisted",
          "SELECT status FROM voice.proposal WHERE proposal_ref=$1",
          [p.proposalRef],
        ),
      ).toEqual([{ status: "expired" }]);
      expect(await businessState(s)).toEqual([
        { orders: 0, receipts: 0, links: 0, consumed: 0 },
      ]);
    });

    it("VA-C11: mismatched confirmation purpose cannot consume booking slot", async () => {
      const s = await h.seedSession();
      const p = await proposal(s);
      const slot = await present(s, p.proposalRef);
      // Fault fixture: a recording-purpose row must never authorize a booking.
      await h
        .read()
        .query(
          "UPDATE voice.confirmation SET confirmation_purpose='recording_consent' WHERE confirmation_id=$1",
          [slot.confirmationId],
        );
      expect(await respond(s, p.proposalRef)).toMatchObject({
        ok: false,
        errorCode: "CONFIRMATION_NOT_ARMED",
      });
      expect(await businessState(s)).toEqual([
        { orders: 0, receipts: 0, links: 0, consumed: 0 },
      ]);
    });

    it("VA-S01 / VA-S05: callback-only, expired and revoked grants never authorize historical resources", async () => {
      const s = await h.seedSession();
      const auth = new VoiceBookingAuthorizationService(h.repository);
      for (const [purpose, expiresAt] of [
        ["callback_contact", new Date(Date.now() + 60_000).toISOString()],
        ["booking_access", new Date(Date.now() - 1_000).toISOString()],
      ] as const) {
        await h.repository.createIdentityGrant({
          grantRef: randomUUID(),
          voiceSessionId: s.sid,
          purpose,
          subjectRef: "synthetic",
          actorRole: "booker",
          contactRef: null,
          maskedDestination: "***",
          verifiedMethod: "otp",
          accountVerified: false,
          allowedResourceRefs: ["foreign-order"],
          expiresAt,
        });
      }
      const revoked = await h.repository.createIdentityGrant({
        grantRef: randomUUID(),
        voiceSessionId: s.sid,
        purpose: "booking_access",
        subjectRef: "synthetic",
        actorRole: "booker",
        contactRef: null,
        maskedDestination: "***",
        verifiedMethod: "otp",
        accountVerified: false,
        allowedResourceRefs: ["revoked-order"],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      await h
        .read()
        .query(
          "UPDATE voice.identity_grant SET revoked_at=now() WHERE grant_id=$1",
          [revoked.grantId],
        );
      expect(await auth.listAuthorizedOrderIds(s.sid, s.scopeId)).toEqual([]);
      for (const ref of [
        "foreign-order",
        "revoked-order",
        "nonexistent-order",
      ]) {
        await expect(
          auth.assertAuthorizedOrderAccess(s.sid, s.scopeId, ref),
        ).rejects.toMatchObject({ code: "VOICE_RESOURCE_NOT_ACCESSIBLE" });
      }
      expect(await businessState(s)).toEqual([
        { orders: 0, receipts: 0, links: 0, consumed: 0 },
      ]);
    });

    it("VA-S05: changed control owner/lease blocks new confirmation without consuming prior state", async () => {
      const s = await h.seedSession();
      const p = await proposal(s);
      await present(s, p.proposalRef);
      await h
        .read()
        .query(
          "UPDATE voice.session SET control_owner='human',lease_epoch=lease_epoch+1 WHERE voice_session_id=$1",
          [s.sid],
        );
      expect(await respond(s, p.proposalRef)).toMatchObject({
        ok: false,
        errorCode: "OWNER_CHANGED",
      });
      expect(await businessState(s)).toEqual([
        { orders: 0, receipts: 0, links: 0, consumed: 0 },
      ]);

      // Nor does a prepared booking become an order once its scope is given to
      // others, revoked or gone. One change commits while the answer waits.
      // An `unowned` proposal was stored before proposals named their owner, so
      // it is refused as well when nothing changed.
      const give = "UPDATE voice.resource_scope SET";
      for (const [change, code, how] of [
        [`${give} brand_id=brand_id||'-b'`, "RESOURCE_NOT_ACCESSIBLE"],
        [`${give} operating_unit_id='unit-b'`, "RESOURCE_NOT_ACCESSIBLE"],
        [
          `${give} runtime_mapping=runtime_mapping||'{"tenantId":"tenant-b"}'`,
          "CAPABILITY_UNAVAILABLE",
        ],
        [`${give} status='revoked'`, "CAPABILITY_UNAVAILABLE"],
        ["DELETE FROM voice.resource_scope", "VOICE_QUALIFICATION_STALE"],
        [
          `${give} operating_unit_id='unit-c'`,
          "RESOURCE_NOT_ACCESSIBLE",
          "waits",
        ],
        [
          `${give} operating_unit_id='unit-d'`,
          "RESOURCE_NOT_ACCESSIBLE",
          "unowned",
        ],
        [`${give} granted_by='other'`, "RESOURCE_NOT_ACCESSIBLE", "unowned"],
        [`${give} granted_by='other'`, "ok"],
      ] as [string, string, ("waits" | "unowned")?][]) {
        const waits = how === "waits";
        const call = await h.seedSession();
        const { proposalRef, payload } = await prepare(call, {
          mode: "on_demand",
        });
        if (how === "unowned") {
          const { scopeOwner, ...former } = payload;
          expect(scopeOwner).toEqual({
            brandId: call.brandId,
            operatingUnitId: null,
          });
          await h
            .read()
            .query(
              "UPDATE voice.proposal SET payload=$2, payload_hash=$3 WHERE proposal_ref=$1",
              [proposalRef, former, computePayloadHash(former)],
            );
        }
        const answer = await present(call, proposalRef);
        const db = await h.read().connect();
        try {
          await db.query("BEGIN");
          // Foreign keys normally keep a used scope from being deleted.
          await db.query("SET LOCAL session_replication_role = replica");
          await db.query(`${change} WHERE scope_id=$1`, [call.scopeId]);
          await db.query(
            `UPDATE voice.line_binding l SET brand_id=r.brand_id
             FROM voice.session s JOIN voice.resource_scope r ON r.scope_id=s.resource_scope_id
             WHERE s.voice_session_id=$1 AND l.line_binding_id=s.line_binding_id
               AND l.brand_id<>r.brand_id`,
            [call.sid],
          );
          if (!waits) await db.query("COMMIT");
          const { rows } = await db.query<{ brand_id: string }>(
            "SELECT brand_id FROM voice.resource_scope WHERE scope_id=$1",
            [call.scopeId],
          );
          const confirmed = h.ports
            .executeToolCall(
              {
                name: "respond_to_confirmation",
                args: { proposal_ref: proposalRef, decision: "confirm" },
              },
              answer.withAnswer(
                h.makeCtx(
                  { ...call, brandId: rows[0]?.brand_id ?? call.brandId },
                  randomUUID(),
                ),
              ),
            )
            .then(
              (result) => result.error_code ?? result.outcome,
              (error: { code: string }) => error.code,
            );
          if (waits) {
            await vi.waitFor(
              async () => {
                const { rowCount } = await h
                  .read()
                  .query(
                    "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
                  );
                expect(rowCount).toBe(1);
              },
              { timeout: 5_000, interval: 20 },
            );
            await db.query("COMMIT");
          }
          expect(await confirmed, change).toBe(code);
        } finally {
          db.release();
        }
        const rows = code === "ok" ? 1 : 0;
        expect(await businessState(call), change).toMatchObject([
          { orders: rows, receipts: rows, links: rows },
        ]);
      }
    });

    describe(
      "authorization changes after acceptance",
      { timeout: 60_000 },
      () => {
        // Acceptance and execution use the production command access: signed
        // capabilities, live scope checks and the sealed command proof. The
        // recorded audio, SMS code and product and area lookups are synthetic.
        let c: W7PgHarness;
        beforeAll(async () => {
          c = await createW7PgHarness(
            process.env.UV_BOOKING_TEST_DATABASE_URL!,
          );
        }, 60_000);
        afterAll(async () => {
          await c?.close();
        }, 60_000);

        type Scopes = typeof DEFAULT_VOICE_CAPABILITY_SCOPES;
        type Options = { scopes?: Scopes; scopeId?: string };

        function credential(session: SeededSession, options: Options = {}) {
          const { token } = c.capabilityService.issue(WORKLOAD_IDENTITY, {
            voiceSessionId: session.voiceSessionId,
            resourceScopeId: options.scopeId ?? session.scopeId,
            routeProfileVersion: 1,
            leaseEpoch: 1,
            scopes: options.scopes ?? DEFAULT_VOICE_CAPABILITY_SCOPES,
            ttlSeconds: 300,
          });
          return `Bearer ${token}`;
        }

        /** Every stored row, so a refusal or a replay can prove it wrote none. */
        async function everyRow() {
          const { rows: tables } = await c.pool.query<{ name: string }>(
            `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
           WHERE schemaname IN ('voice','ops','crm','admin') ORDER BY 1`,
          );
          const all: Record<string, string[]> = {};
          for (const { name } of tables) {
            const { rows } = await c.pool.query<{ row: string }>(
              `SELECT to_jsonb(t)::text AS row FROM ${name} t ORDER BY 1`,
            );
            all[name] = rows.map(({ row }) => row);
          }
          return all;
        }

        /** Rows of `a` that `b` does not have. */
        function only(
          a: Record<string, string[]>,
          b: Record<string, string[]>,
        ): Record<string, unknown>[] {
          return Object.entries(a).flatMap(([table, rows]) =>
            rows
              .filter((row) => !b[table]!.includes(row))
              .map((row) => ({ table, ...JSON.parse(row) })),
          );
        }

        /** A confirmed booking that the formal entry can accept. */
        async function bookingCommand(
          session: SeededSession,
          withoutScopeOwner = false,
        ) {
          const fixture = await c.prepareFormalBookingCommand(session, {
            withoutScopeOwner,
          });
          const { request } = fixture;
          const authority = new VoiceCommandCheckpointAuthority(c.bookingRepo);
          // Fixture: the harness checkpoint has no manifest. The sealed proof
          // needs a complete one, so a second version replaces it.
          const checkpointId = randomUUID();
          const binding = {
            scope: {
              brandId: session.brandId,
              callId: session.callId,
              recordingId: session.callId,
              legId: "synthetic-leg",
            },
            snapshotHash: request.snapshotHash,
            readbackPlaybackId: fixture.playbackId,
            mediaEpoch: request.controlCutoff.mediaEpoch,
          };
          const audio = {
            startMs: 0,
            endMs: 1_000,
            confirmationReceipt: { synthetic: true },
          };
          const checksum = "a".repeat(64);
          await c.pool.query(
            `INSERT INTO voice.recording_checkpoint
             (checkpoint_id, call_id, recording_id, manifest_version, manifest,
              manifest_hash, coverage, policy_version, verified_at)
           VALUES ($1, $2, $2, 2, $3, $4, $5, 'policy-v1', now())`,
            [
              checkpointId,
              session.callId,
              {
                objectKey: `synthetic/${checkpointId}`,
                objectVersion: "1",
                checksum,
                byteLength: 1,
                durableAt: new Date().toISOString(),
              },
              checksum,
              { ...binding, ...audio },
            ],
          );
          await c.pool.query(
            "UPDATE voice.confirmation SET recording_checkpoint_id=$2 WHERE confirmation_id=$1",
            [request.confirmationId, checkpointId],
          );
          const commands = new VoiceBookingCommandService(
            c.bookingRepo,
            new VoiceEvidenceService(
              {} as never,
              c.bookingRepo,
              {
                resolve: async () => ({ binding, policyVersion: "policy-v1" }),
              },
              { readTrusted: async () => audio },
              undefined,
              authority,
            ),
            fixture.commands["products"],
            fixture.commands["areas"],
            createVoiceBookingCommandAccess(
              c.capabilityService,
              c.capabilityGuard,
              c.bookingRepo,
              authority,
            ),
          );
          const runner = new VoiceCommandRunnerService(
            commands,
            c.ordersRepo,
            c.dispatchExecutor,
          );
          return {
            request,
            commands,
            operationRef: fixture.operationRef,
            accept: (options?: Options) =>
              commands.accept(credential(session, options), request),
            execute: (commandId: string) => runner.execute(commandId),
          };
        }

        /**
         * The caller passed a one-time code for an earlier trip, heard the
         * summary of cancelling it and then had a new booking accepted.
         * `former`: accepted by a version whose drafts did not name the owner
         * of their scope. Its check is skipped, its stored rows are the same.
         */
        async function acceptedCall(callerPhone: string, former = false) {
          const earlier = await c.seedHistoricalOrderForSamePhone({
            brandId: "brand-w7",
            phone: callerPhone,
          });
          const booking_ref = earlier.orderId;
          const scopeId = earlier.bookingQualification!.resourceScopeId;
          /** Fixture: another call to the line of the earlier trip. */
          async function callToSameScope() {
            const seeded = await c.seedSession({ callerPhone });
            await c.pool.query(
              "UPDATE voice.session SET resource_scope_id=$2 WHERE voice_session_id=$1",
              [seeded.voiceSessionId, scopeId],
            );
            return { ...seeded, scopeId };
          }
          const session = await callToSameScope();
          const tool = (
            toolCall: VoiceAgentToolCall,
            options: Options = {},
            answer: Parameters<W7PgHarness["makeTrustedContext"]>[1] = {},
          ) => {
            const owner = {
              ...session,
              scopeId: options.scopeId ?? session.scopeId,
            };
            return c.createGatewayForSession(owner, options).executeToolCall({
              toolCall,
              trustedContext: c.makeTrustedContext(owner, answer),
            });
          };
          async function done(toolCall: VoiceAgentToolCall) {
            const result = await tool(toolCall);
            expect(result.outcome, result.error_message).toBe("ok");
            return result.data;
          }

          for (const purpose of ["booking_access", "refund_access"] as const) {
            const { challenge_ref } = await done({
              name: "begin_identity_verification",
              args: {
                purpose,
                method: "sms_otp",
                target: { kind: "claimed_contact", phone: callerPhone },
              },
            });
            await done({
              name: "complete_identity_verification",
              args: { challenge_ref: String(challenge_ref), code: "246810" },
            });
          }
          const cancel: VoiceAgentToolCall = {
            name: "prepare_booking_cancellation",
            args: { booking_ref, reason: "synthetic" },
          };
          const proposal_ref = String((await done(cancel)).proposal_ref);
          const confirmationId = String(
            (
              await done({
                name: "present_confirmation",
                args: { proposal_ref },
              })
            ).confirmation_id,
          );
          const answer = await captureR03CallerEvidence(
            session.voiceSessionId,
            confirmationId,
            (playback) =>
              c.confirmationService.markProposalReadbackCompleted({
                voiceSessionId: session.voiceSessionId,
                confirmationId,
                ...playback,
              }),
          );

          const unsent = await bookingCommand(await callToSameScope(), former);
          const command = await bookingCommand(session, former);
          if (former)
            vi.spyOn(command.commands, "validate").mockResolvedValueOnce(
              {} as never,
            );
          const { commandId, status } = await command.accept();
          expect(status).toBe("pending");

          const call = {
            session,
            bookingRef: booking_ref,
            commandId,
            accept: command.accept,
            execute: () => command.execute(commandId),
            /** Same scope, confirmed but never accepted. */
            acceptAnother: unsent.accept,
            operation: (options?: Options) =>
              tool(
                {
                  name: "get_operation_status",
                  args: { operation_ref: command.operationRef },
                },
                options,
              ),
            /** The stored command with everything it may write, by plain SQL. */
            async stored(label: string) {
              const [row] = await observe(
                label,
                `SELECT r.status, r.error_code, r.order_id, r.result_version,
                 c.state AS confirmation, c.consumed_command_id, i.status AS intent,
                 i.bound_order_id, s.commit_status, s.control_owner, s.lease_epoch,
                 (SELECT count(*)::int FROM voice.command_receipt x WHERE x.call_id=r.call_id) AS receipts,
                 (SELECT count(*)::int FROM ops.phase1_owned_orders o WHERE o.call_id=r.call_id) AS orders,
                 (SELECT array_agg(w.work_type || ' ' || w.status ORDER BY w.work_type)
                    FROM voice.work_item w WHERE w.command_id=r.command_id) AS work
               FROM voice.command_receipt r
               JOIN voice.booking_command_proof p USING (command_id)
               JOIN voice.confirmation c ON c.confirmation_id=p.confirmation_id
               JOIN voice.intent i ON i.intent_id=r.intent_id
               JOIN voice.session s ON s.call_id=r.call_id
               WHERE r.command_id=$1`,
                [commandId],
              );
              return row;
            },
            /** Every new protected action on the earlier trip, by result. */
            async protectedActions(options?: Options) {
              const results: Record<string, string> = {};
              for (const [toolCall, spoken] of [
                [{ name: "get_booking", args: { booking_ref } }],
                [
                  {
                    name: "prepare_refund",
                    args: { booking_ref, reason: "synthetic" },
                  },
                ],
                [cancel],
                [
                  {
                    name: "respond_to_confirmation",
                    args: { proposal_ref, decision: "confirm" },
                  },
                  answer,
                ],
              ] as [VoiceAgentToolCall, typeof answer?][])
                results[toolCall.name] = await tool(
                  toolCall,
                  options,
                  spoken,
                ).then(
                  (result) => result.error_code ?? result.outcome,
                  (error: { code: string }) => error.code,
                );
              return results;
            },
            earlierTrip: () =>
              observe(
                "earlier trip and its links to this call",
                `SELECT o.status, o.aggregate_version,
                 (SELECT count(*)::int FROM voice.call_resource_link l
                   WHERE l.voice_session_id=$2 AND l.resource_ref=o.order_id) AS links
               FROM ops.phase1_owned_orders o WHERE o.order_id=$1`,
                [booking_ref, session.voiceSessionId],
              ),
          };
          expect(await call.stored("accepted before the change")).toEqual({
            ...untouched,
            status: "pending",
            result_version: 1,
            intent: "pending",
            commit_status: "pending",
            work: ["execute_booking_command pending"],
          });
          return call;
        }
        type Call = Awaited<ReturnType<typeof acceptedCall>>;

        const untouched = {
          error_code: null,
          order_id: null,
          confirmation: "accepted",
          consumed_command_id: null,
          bound_order_id: null,
          control_owner: "ai",
          lease_epoch: 1,
          receipts: 1,
          orders: 0,
        };

        async function observe(label: string, sql: string, values: unknown[]) {
          const { rows } = await c.pool.query(sql, values);
          observations.push({ label, rows });
          return rows;
        }

        /** Runs the accepted command, then repeats it and finds nothing new. */
        async function settlesOnce(
          call: Call,
          result: Record<string, unknown>,
        ) {
          const receipt = await call.execute();
          const row: Record<string, unknown> = {
            ...untouched,
            result_version: 2,
            ...result,
          };
          if (row.status === "succeeded") {
            expect(receipt.orderId).toBeTruthy();
            row.order_id = row.bound_order_id = receipt.orderId;
          }
          expect(await call.stored("after execution")).toEqual(row);
          const rows = await everyRow();
          expect(await call.execute()).toEqual(receipt);
          expect(await everyRow()).toEqual(rows);
          expect(await call.stored("after a repeated execution")).toEqual(row);
          return receipt;
        }

        async function completesOnce(call: Call, options?: Options) {
          const receipt = await settlesOnce(call, {
            status: "succeeded",
            confirmation: "consumed",
            consumed_command_id: call.commandId,
            intent: "committed",
            commit_status: "succeeded",
            orders: 1,
            work: [
              "execute_booking_command completed",
              "notify_booking_result pending",
              "publish_booking_audit pending",
              "request_dispatch pending",
            ],
          });
          await storesOrigin(c.pool, receipt.orderId);
          // The caller can still read the result, and a repeated request adds
          // no second command.
          const rows = await everyRow();
          expect(await call.accept(options)).toEqual(receipt);
          expect(await call.operation(options)).toMatchObject({
            outcome: "ok",
            data: { status: "succeeded", resource_ref: receipt.orderId },
          });
          expect(await everyRow()).toEqual(rows);
        }

        /** The contract allows no order here: the executor checks the scope of
         * the sealed command again and stores the refusal as its final result. */
        const closesRejected = (call: Call, error_code: string) =>
          settlesOnce(call, {
            status: "rejected",
            error_code,
            intent: "rejected",
            commit_status: "rejected",
            work: [
              "execute_booking_command completed",
              "notify_booking_result pending",
            ],
          });

        const allActions = (result: string) => ({
          get_booking: result,
          prepare_refund: result,
          prepare_booking_cancellation: result,
          respond_to_confirmation: result,
        });
        const unchangedTrip = [
          { status: "ready_for_dispatch", aggregate_version: 1, links: 0 },
        ];

        it("VA-S05: with valid grants an accepted booking completes once and new protected actions are allowed", async () => {
          const call = await acceptedCall("0900000501");
          // An edit that leaves the owner of the scope alone changes nothing.
          await c.pool.query(
            "UPDATE voice.resource_scope SET granted_by='other' WHERE scope_id=$1",
            [call.session.scopeId],
          );
          await completesOnce(call);
          // The other scenarios refuse exactly these actions. The synthetic
          // refund policy answers REFUND_NOT_ELIGIBLE once access is granted.
          expect(await call.protectedActions()).toEqual({
            ...allActions("ok"),
            prepare_refund: "REFUND_NOT_ELIGIBLE",
          });
          expect(await call.earlierTrip()).toEqual([
            { status: "cancelled", aggregate_version: 2, links: 1 },
          ]);
          expect(await call.acceptAnother()).toMatchObject({
            status: "pending",
          });
        });

        /** Ends every grant of the call, and nothing else. */
        async function loseGrants(
          callerPhone: string,
          column: "expires_at" | "revoked_at",
        ) {
          const call = await acceptedCall(callerPhone);
          const grants = await observe(
            `grants with ${column} set after acceptance`,
            `UPDATE voice.identity_grant g SET ${column}=clock_timestamp()
           FROM voice.command_receipt r
           WHERE g.voice_session_id=$1 AND r.command_id=$2
           RETURNING g.${column} > r.created_at AS after_acceptance,
             g.expires_at <= clock_timestamp() AS expired,
             g.revoked_at IS NOT NULL AS revoked`,
            [call.session.voiceSessionId, call.commandId],
          );
          const grant = {
            after_acceptance: true,
            expired: column === "expires_at",
            revoked: column === "revoked_at",
          };
          expect(grants).toEqual([grant, grant]);

          // A pending command also blocks other confirmations of this call, so
          // the confirmed cancellation is tried again after the command settled.
          const pending = await everyRow();
          expect(await call.protectedActions()).toEqual({
            ...allActions("RESOURCE_NOT_ACCESSIBLE"),
            respond_to_confirmation: "CONFIRMATION_NOT_ARMED",
          });
          expect(await everyRow()).toEqual(pending);

          await completesOnce(call);

          const before = await everyRow();
          expect(await call.protectedActions()).toEqual(
            allActions("RESOURCE_NOT_ACCESSIBLE"),
          );
          // The refused cancellation keeps only its own failed result.
          const after = await everyRow();
          expect(only(after, before)).toEqual([
            expect.objectContaining({
              table: "voice.application_event",
              event_type: "cancel_booking_failed",
            }),
            expect.objectContaining({
              table: "voice.intent",
              effect: "cancel_booking",
              status: "failed",
              bound_order_id: null,
            }),
          ]);
          expect(only(before, after)).toEqual([
            expect.objectContaining({
              table: "voice.intent",
              effect: "cancel_booking",
              status: "collecting",
            }),
          ]);
          expect(await call.earlierTrip()).toEqual(unchangedTrip);
        }

        it("VA-S05: grants that expire after acceptance end access to earlier trips, and the accepted booking still completes once", async () => {
          await loseGrants("0900000502", "expires_at");
        });

        it("VA-S05: grants revoked after acceptance end access to earlier trips, and the accepted booking still completes once", async () => {
          await loseGrants("0900000503", "revoked_at");
        });

        it("VA-S05: a caller limited to reading after acceptance cannot start a command, and the accepted booking still completes once", async () => {
          const call = await acceptedCall("0900000504");
          const readOnly: Options = { scopes: ["order_read_bound"] };
          async function onlyReads() {
            const rows = await everyRow();
            expect(await call.protectedActions(readOnly)).toEqual({
              ...allActions("VOICE_UNAUTHORIZED_SCOPE"),
              get_booking: "ok",
            });
            await expect(call.acceptAnother(readOnly)).rejects.toMatchObject({
              code: "VOICE_UNAUTHORIZED_SCOPE",
            });
            expect(await everyRow()).toEqual(rows);
            expect(await call.earlierTrip()).toEqual(unchangedTrip);
          }
          await onlyReads();
          await completesOnce(call, readOnly);
          await onlyReads();
        });

        /** The old capability can neither act nor read after a scope change. */
        async function losesScope(call: Call) {
          const rows = await everyRow();
          expect(await call.protectedActions()).toEqual(
            allActions("VOICE_SCOPE_DENIED"),
          );
          for (const accept of [call.accept, call.acceptAnother])
            await expect(accept()).rejects.toMatchObject({
              code: "VOICE_SCOPE_FORBIDDEN",
            });
          expect(await everyRow()).toEqual(rows);
          expect(await call.earlierTrip()).toEqual(unchangedTrip);
        }

        it("VA-S05: calls moved to another resource scope after acceptance lose access, and the accepted booking is closed once without an order", async () => {
          const call = await acceptedCall("0900000505");
          const scopeId = randomUUID();
          await c.pool.query(
            `INSERT INTO voice.resource_scope
             (scope_id, brand_id, operating_unit_id, granted_by, runtime_mapping)
           SELECT $2::uuid, brand_id, 'w7-' || $2, granted_by, runtime_mapping
           FROM voice.resource_scope WHERE scope_id=$1`,
            [call.session.scopeId, scopeId],
          );
          await c.pool.query(
            "UPDATE voice.session SET resource_scope_id=$2 WHERE resource_scope_id=$1",
            [call.session.scopeId, scopeId],
          );
          await losesScope(call);
          const receipt = await closesRejected(call, "VOICE_SCOPE_FORBIDDEN");
          await losesScope(call);
          // The new scope can read the final result.
          const rows = await everyRow();
          expect(await call.accept({ scopeId })).toEqual(receipt);
          expect(await everyRow()).toEqual(rows);

          // The grants are still valid and still name the earlier trip, but it
          // belongs to the scope that the call has left.
          expect(
            await observe(
              "grants of the moved call",
              `SELECT purpose, allowed_resource_refs @> to_jsonb($2::text) AS names_trip,
                 revoked_at IS NULL AND expires_at > now() AS usable
               FROM voice.identity_grant WHERE voice_session_id=$1 ORDER BY 1`,
              [call.session.voiceSessionId, call.bookingRef],
            ),
          ).toEqual([
            { purpose: "booking_access", names_trip: true, usable: true },
            { purpose: "refund_access", names_trip: true, usable: true },
          ]);
          // The rejected booking still holds the confirmation of this call.
          expect(await call.protectedActions({ scopeId })).toEqual({
            ...allActions("RESOURCE_NOT_ACCESSIBLE"),
            respond_to_confirmation: "CONFIRMATION_NOT_ARMED",
          });
          expect(await everyRow()).toEqual(rows);
          expect(await call.earlierTrip()).toEqual(unchangedTrip);
        });

        it("VA-S05: a resource scope revoked after acceptance ends access, and the accepted booking is closed once without an order", async () => {
          const call = await acceptedCall("0900000506");
          await c.pool.query(
            "UPDATE voice.resource_scope SET status='revoked' WHERE scope_id=$1",
            [call.session.scopeId],
          );
          await losesScope(call);
          await closesRejected(call, "VOICE_QUALIFICATION_STALE");
          await losesScope(call);

          // An active scope that now belongs to others is no better. Nor is
          // one with the same owner when the confirmed draft does not name it.
          for (const [callerPhone, edit, former] of [
            ["0900000507", "brand_id=brand_id||'-b'", false],
            ["0900000508", "operating_unit_id='unit-b'", false],
            [
              "0900000511",
              `runtime_mapping=runtime_mapping||'{"tenantId":"tenant-b"}'`,
              false,
            ],
            ["0900000509", "operating_unit_id='unit-c'", true],
            ["0900000510", "granted_by='other'", true],
          ] as const) {
            const other = await acceptedCall(callerPhone, former);
            await c.pool.query(
              `UPDATE voice.resource_scope SET ${edit} WHERE scope_id=$1`,
              [other.session.scopeId],
            );
            await closesRejected(other, "VOICE_QUALIFICATION_STALE");
            // Nor can the other confirmed booking of this scope be accepted.
            const rows = await everyRow();
            await expect(other.acceptAnother()).rejects.toMatchObject({
              code: "VOICE_QUALIFICATION_STALE",
            });
            expect(await everyRow()).toEqual(rows);
          }
        });
      },
    );

    async function prepare(
      s: Session,
      timing: Extract<
        VoiceAgentToolCall,
        { name: "prepare_booking" }
      >["args"]["timing"],
      task: string = randomUUID(),
      wheelchair = false,
    ) {
      // Keep the booking fixture inside TAIPEI_CORE and clear of its seeded
      // pickup restriction. The geo-only probes keep their original point.
      const g = geoHarness({ lat: 25.06, lng: 121.52 });
      const refs: string[] = [];
      for (const field of ["pickup", "dropoff"] as const) {
        const row = await search(g, s, task, field);
        const selected = await g.run(s, {
          mode: "select",
          field,
          location_task_ref: row.locationTaskRef,
          expected_resolution_version: row.resolutionVersion,
          candidate_ref: String(row.candidates[0]!.candidate_ref),
        });
        expect(selected.outcome, JSON.stringify(selected)).toBe("ok");
        refs.push(String(selected.data.location_ref));
      }
      const result = await h.ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            task_ref: task,
            pickup_location_ref: refs[0]!,
            dropoff_location_ref: refs[1]!,
            timing,
            passenger_count: 1,
            luggage_count: 2,
            luggage_size: "standard",
            required_capabilities: wheelchair ? ["wheelchair"] : [],
          },
        },
        h.makeCtx(s, randomUUID()),
      );
      expect(result.outcome, result.error_message).toBe("ok");
      return (await h.repository.findProposalByRef(
        String(result.data.proposal_ref),
      ))!;
    }

    async function commit(s: Session, ref: string) {
      const slot = await present(s, ref);
      const result = await h.ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: ref, decision: "confirm" },
        },
        slot.withAnswer(h.makeCtx(s, randomUUID())),
      );
      expect(result.outcome, result.error_message).toBe("ok");
      return result;
    }

    async function authorizedCtx(s: Session) {
      const ctx = h.makeCtx(s, randomUUID());
      ctx.authorizedOrderIds = await new VoiceBookingAuthorizationService(
        h.repository,
      ).listAuthorizedOrderIds(s.sid, s.scopeId);
      return ctx;
    }

    async function refundFixture(policyMax = 500) {
      // The shared payment fixture is hosted-only and requires the explicit W7
      // URL. Do not inherit its generic DATABASE_URL fallback or start a DB.
      if (process.env.GITHUB_ACTIONS !== "true")
        throw new Error(
          "Refund PostgreSQL probes require GitHub-hosted execution",
        );
      const previous = process.env.PASSENGER_APP_TEST_DATABASE_URL;
      process.env.PASSENGER_APP_TEST_DATABASE_URL =
        process.env.UV_BOOKING_TEST_DATABASE_URL;
      try {
        if (!paymentOpened) {
          await payment.open();
          paymentOpened = true;
        }
        await payment.reset();
      } finally {
        if (previous === undefined)
          delete process.env.PASSENGER_APP_TEST_DATABASE_URL;
        else process.env.PASSENGER_APP_TEST_DATABASE_URL = previous;
      }
      await payment.allowVoiceCommandMutations();
      const j = createJourneyHarness({
        pool: payment.pool!,
        paymentRefund: payment.refundService,
      });
      const s = await j.seedSession();
      const { event } = await payment.obligation();
      await payment.chargeService.onTripCompleted(event);
      // The payment fixture stores a trip without a voice scope. A grant opens
      // it only in the scope that the trip itself names, with the origin that a
      // voice order stores.
      await payment.pool!.query(
        `UPDATE ops.phase1_owned_orders
         SET record = record || jsonb_build_object('resourceScopeId',$2::text,'tenantId',NULL,
           'brandId',$3::text,'operatingUnitId',NULL)
         WHERE order_id=$1`,
        [event.orderId, s.scopeId, s.brandId],
      );
      const grant = await j.repository.createIdentityGrant({
        grantRef: randomUUID(),
        voiceSessionId: s.sid,
        purpose: "refund_access",
        subjectRef: "synthetic-refund-owner",
        actorRole: "booker",
        contactRef: null,
        maskedDestination: "***0042",
        verifiedMethod: "otp",
        accountVerified: false,
        allowedResourceRefs: [event.orderId],
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
      await payment.pool!.query(
        "UPDATE voice.resource_scope SET runtime_mapping=$2::jsonb WHERE scope_id=$1",
        [s.scopeId, JSON.stringify({ voiceAutoRefundMaxMinor: policyMax })],
      );
      // The gateway's authorized order list is a boundary fixture. Grant
      // persistence, prepare/confirm, payment/complaint repositories are real.
      const ctx = () => ({
        ...j.makeCtx(s, randomUUID()),
        authorizedOrderIds: [event.orderId],
        verifiedCallScope: {
          lineBindingId: "line_1",
          resourceScope: {
            brandId: s.brandId,
            runtimeMapping: { voiceAutoRefundMaxMinor: policyMax },
          },
        },
      });
      async function observe(
        label: string,
        sql: string,
        values: unknown[] = [],
      ) {
        const { rows } = await payment.pool!.query(sql, values);
        observations.push({ label, rows });
        return rows;
      }
      const metadata = await observe(
        "refund full-migration database; synthetic PSP and gateway authorization boundary",
        "SELECT current_database() AS isolated_database,current_setting('server_version') AS postgres_version,postgis_full_version() AS postgis_version",
      );
      expect(metadata[0].postgres_version).toMatch(/^16\./);
      expect(metadata[0].postgis_version).toContain("POSTGIS=");
      const before = await state();
      expect(before[0]).toMatchObject({
        charge_status: "captured",
        billing_status: "captured",
        refund_status: null,
        refund_keys: 0,
      });
      async function state() {
        return observe(
          "independent refund charge, billing and journal readback",
          `SELECT c.status AS charge_status,b.status AS billing_status,
            c.amount_minor::int,c.refund_status,c.refund_idempotency_key,
            c.refund_actor_id,c.provider_refund_ref,
            (SELECT count(*)::int FROM passenger.payment_idempotency_keys k
              WHERE k.entity_id=c.order_id AND k.operation='refund') AS refund_keys,
            k.outcome AS refund_outcome,k.operation AS journal_operation
          FROM passenger.payment_charge_records c
          JOIN billing.multi_taxi_passenger_payments b ON b.payment_id=c.payment_id
          LEFT JOIN passenger.payment_idempotency_keys k ON k.idempotency_key=c.refund_idempotency_key
          WHERE c.order_id=$1`,
          [event.orderId],
        );
      }
      async function prepareRefund() {
        const prepared = await j.ports.executeToolCall(
          {
            name: "prepare_refund",
            args: { booking_ref: event.orderId, reason: "synthetic refund" },
          },
          ctx(),
        );
        expect(prepared.outcome).toBe("ok");
        expect(await state()).toEqual(before);
        expect(payment.provider.refund.mock.calls).toHaveLength(0);
        return prepared;
      }
      async function arm(ref: string) {
        const slot = await present(s, ref, j);
        return () =>
          j.ports.executeToolCall(
            {
              name: "respond_to_confirmation",
              args: { proposal_ref: ref, decision: "confirm" },
            },
            slot.withAnswer(ctx()),
          );
      }
      return {
        j,
        s,
        event,
        grant,
        before,
        observe,
        state,
        prepareRefund,
        arm,
        tightenPolicy: () => {
          policyMax = 100;
        },
        /** The call continues in another scope of the same brand. */
        async moveCall() {
          const scopeId = randomUUID();
          await payment.pool!.query(
            `INSERT INTO voice.resource_scope
               (scope_id,brand_id,operating_unit_id,granted_by,version,runtime_mapping)
             SELECT $2::uuid,brand_id,'other-' || $2,granted_by,version,runtime_mapping
             FROM voice.resource_scope WHERE scope_id=$1`,
            [s.scopeId, scopeId],
          );
          await payment.pool!.query(
            "UPDATE voice.session SET resource_scope_id=$2 WHERE voice_session_id=$1",
            [s.sid, scopeId],
          );
          s.scopeId = scopeId;
        },
      };
    }

    it("VA-B09: real refund eligibility submits one review case with operation link and zero PSP refunds", async () => {
      const f = await refundFixture(100);
      const prepared = await f.prepareRefund();
      expect(prepared.data).toMatchObject({
        eligibility: "review_required",
        effect: "submit_refund_review",
      });
      const ref = String(prepared.data.proposal_ref);
      const confirm = await f.arm(ref);
      const result = await confirm();
      expect(result.outcome).toBe("ok");
      expect(result.data).toMatchObject({
        effect: "submit_refund_review",
        status: "review_submitted",
        receipt_status: "succeeded",
      });
      const cases = await f.observe(
        "refund review case and committed operation independently linked",
        `SELECT i.effect,i.status,i.operation_ref,l.resource_ref AS case_ref,
          c.record->>'relatedOrderId' AS related_order_id,c.record->>'category' AS category
        FROM voice.intent i JOIN voice.call_resource_link l USING(intent_id)
        JOIN crm.phase1_complaint_cases c ON c.case_no=l.resource_ref
        WHERE i.voice_session_id=$1`,
        [f.s.sid],
      );
      expect(cases).toEqual([
        expect.objectContaining({
          effect: "submit_refund_review",
          status: "committed",
          operation_ref: prepared.data.operation_ref,
          case_ref: result.data.case_ref,
          related_order_id: f.event.orderId,
          category: "fare_dispute",
        }),
      ]);
      expect(
        await f.observe(
          "durable refund review operation receipt",
          "SELECT event_type,public_projection->>'status' AS status,public_projection->>'receipt_status' AS receipt_status FROM voice.application_event WHERE voice_session_id=$1 AND operation_ref=$2",
          [f.s.sid, prepared.data.operation_ref],
        ),
      ).toEqual([
        {
          event_type: "submit_refund_review_completed",
          status: "review_submitted",
          receipt_status: "succeeded",
        },
      ]);
      expect(await f.state()).toEqual(f.before);
      expect(payment.provider.refund.mock.calls).toHaveLength(0);
      expect(payment.provider.readRefund.mock.calls).toHaveLength(0);
    }, 240_000);

    it("VA-B10: confirmed policy refund persists synthetic PSP receipt and one journal key across replay", async () => {
      const f = await refundFixture();
      const prepared = await f.prepareRefund();
      expect(prepared.data).toMatchObject({
        eligibility: "eligible_auto",
        effect: "execute_policy_refund",
      });
      const ref = String(prepared.data.proposal_ref);
      const confirm = await f.arm(ref);
      const result = await confirm();
      expect(result.outcome).toBe("ok");
      const key = `pax:refund:${f.event.orderId}`;
      expect(result.data).toMatchObject({
        effect: "execute_policy_refund",
        refund_ref: key,
        amount_minor: 125,
        receipt_status: "succeeded",
      });
      const after = await f.state();
      expect(after).toEqual([
        expect.objectContaining({
          charge_status: "refunded",
          billing_status: "refunded",
          amount_minor: 125,
          refund_status: "completed",
          refund_keys: 1,
          refund_idempotency_key: key,
          refund_outcome: "completed",
          journal_operation: "refund",
          provider_refund_ref: `qa.refund.${key}`,
          refund_actor_id: `voice:${f.s.sid}:${f.grant.grantRef}`,
        }),
      ]);
      // Exercise the real payment domain's terminal same-key replay, with no
      // platform identity or admin privilege supplied by the voice caller.
      expect(
        await payment.refundService.executeVoicePolicyRefund({
          voiceSessionId: f.s.sid,
          grantRef: f.grant.grantRef,
          orderId: f.event.orderId,
          reason: "synthetic refund",
          policyAutoMaxMinor: 500,
        }),
      ).toMatchObject({ success: true, refundId: key });
      expect(await f.state()).toEqual(after);
      expect((await confirm()).data).toMatchObject({
        effect: "execute_policy_refund",
        refund_ref: key,
        receipt_status: "succeeded",
      });
      expect(await f.state()).toEqual(after);
      expect(payment.provider.refund.mock.calls).toEqual([
        [
          expect.objectContaining({
            idempotencyKey: key,
            amountMinor: 125,
            currency: "TWD",
          }),
        ],
      ]);
      expect(payment.provider.readRefund.mock.calls).toHaveLength(0);
      expect(
        await f.observe(
          "refund intent and resource receipt",
          `SELECT i.status,i.target_resource_ref,l.resource_type,l.resource_ref
         FROM voice.intent i JOIN voice.call_resource_link l USING(intent_id)
         WHERE i.voice_session_id=$1`,
          [f.s.sid],
        ),
      ).toEqual([
        {
          status: "committed",
          target_resource_ref: key,
          resource_type: "refund",
          resource_ref: key,
        },
      ]);
    }, 240_000);

    it("VA-B10: revoked refund grant and tightened commit policy reject with unchanged payment authorities", async () => {
      for (const boundary of [
        "revoked-grant",
        "moved-scope",
        "tightened-policy",
      ] as const) {
        const f = await refundFixture();
        const prepared = await f.prepareRefund();
        const ref = String(prepared.data.proposal_ref);
        const confirm = await f.arm(ref);
        if (boundary === "revoked-grant")
          await payment.pool!.query(
            "UPDATE voice.identity_grant SET revoked_at=now() WHERE grant_id=$1",
            [f.grant.grantId],
          );
        else if (boundary === "moved-scope") await f.moveCall();
        else {
          f.tightenPolicy();
          await payment.pool!.query(
            "UPDATE voice.resource_scope SET runtime_mapping=$2::jsonb WHERE scope_id=$1",
            [f.s.scopeId, JSON.stringify({ voiceAutoRefundMaxMinor: 100 })],
          );
        }
        const result = await confirm();
        expect(result.outcome).toBe("rejected");
        expect(result.error_code).toBe(
          boundary === "tightened-policy"
            ? "REFUND_NOT_ELIGIBLE"
            : "IDENTITY_REQUIRED",
        );
        expect(await f.state()).toEqual(f.before);
        expect(payment.provider.refund.mock.calls).toHaveLength(0);
        expect(payment.provider.readRefund.mock.calls).toHaveLength(0);
        expect(
          await f.observe(
            `${boundary}: zero committed refund intents or resource receipts`,
            `SELECT (SELECT count(*)::int FROM voice.intent WHERE voice_session_id=$1 AND status='committed') AS committed,
            (SELECT count(*)::int FROM voice.call_resource_link WHERE voice_session_id=$1) AS links`,
            [f.s.sid],
          ),
        ).toEqual([{ committed: 0, links: 0 }]);
        expect(
          await f.observe(
            `${boundary}: confirmation remains unconsumed after rejected effect`,
            "SELECT count(*)::int AS consumed FROM voice.confirmation WHERE voice_session_id=$1 AND state='consumed'",
            [f.s.sid],
          ),
        ).toEqual([{ consumed: 0 }]);
      }
    }, 240_000);

    it("VA-S04: real corpus SQL filters brand, effective window, approval and line/product/language", async () => {
      const corpus = new PassengerKnowledgeRepository(h.database);
      const tenant = `tenant-${randomUUID()}`;
      const now = new Date();
      const documents: string[] = [];
      for (const variant of [
        "current",
        "other-brand",
        "expired",
        "future",
        "draft",
        "other-line",
        "other-product",
        "other-language",
      ]) {
        const doc = await corpus.submitDocumentVersion({
          sourceUri: `synthetic://${variant}`,
          sourceHash: "a".repeat(64),
          contentHash: "b".repeat(64),
          tenantId: variant === "other-brand" ? `${tenant}-foreign` : tenant,
          lineId: variant === "other-line" ? "foreign-line" : null,
          serviceAreaId: null,
          productCode: variant === "other-product" ? "foreign-product" : null,
          language: variant === "other-language" ? "en-US" : "zh-TW",
          title: variant,
          effectiveFrom: new Date(
            now.getTime() + (variant === "future" ? 60_000 : -120_000),
          ).toISOString(),
          effectiveTo:
            variant === "expired"
              ? new Date(now.getTime() - 60_000).toISOString()
              : null,
          createdBy: "synthetic-author",
          chunks: [
            {
              ordinal: 1,
              heading: "寵物政策",
              body: "寵物提籠搭車政策",
              aliases: ["寵物政策"],
              contentHash: "c".repeat(64),
            },
          ],
        });
        documents.push(doc.documentId);
        if (variant !== "draft")
          await corpus.approveDocumentVersion(
            doc.documentId,
            doc.version,
            "synthetic-reviewer",
          );
      }
      const found = await corpus.findApprovedCandidates(
        {
          tenantId: tenant,
          language: "zh-TW",
          lineId: "own-line",
          serviceAreaId: null,
          productCode: "taxi_realtime",
          asOf: now,
        },
        "寵物政策",
      );
      expect(found.map((c) => c.document.documentId)).toEqual([documents[0]]);
      expect(found[0]!.document.effectiveFrom).toBe(
        new Date(now.getTime() - 120_000).toISOString(),
      );
      const records = await read(
        "corpus fixture and returned identity",
        "SELECT document_id,tenant_id,effective_from,effective_to,visibility FROM passenger_knowledge.document_version WHERE document_id=ANY($1::uuid[]) ORDER BY document_id",
        [documents],
      );
      expect(records).toHaveLength(8);
      // V0145 CHECK visibility='passenger' prevents an internal document even entering this corpus.
      await expect(
        h
          .read()
          .query(
            "INSERT INTO passenger_knowledge.document_version(document_id,version,source_uri,source_hash,content_hash,tenant_id,language,title,effective_from,created_by,visibility) VALUES($1,1,'synthetic','a','b',$2,'zh-TW','internal',now(),'test','internal')",
            [randomUUID(), tenant],
          ),
      ).rejects.toMatchObject({ code: "23514" });
    });

    it("VA-L08 / VA-B06 / VA-L09: repeated authorized reads reflect a new aggregate version without modifying orders or receipts", async () => {
      const s = await h.seedSession();
      const p = await prepare(s, { mode: "on_demand" });
      const created = await commit(s, p.proposalRef);
      const id = String(created.data.booking_ref);
      await storesOrigin(h.read(), id);
      const ctx = await authorizedCtx(s);
      const before = await read(
        "order/receipt before reads",
        "SELECT order_id,record,aggregate_version FROM ops.phase1_owned_orders WHERE order_id=$1",
        [id],
      );
      const one = await h.ports.executeToolCall(
        { name: "get_booking", args: { booking_ref: id } },
        ctx,
      );
      expect(one.outcome).toBe("ok");
      expect(one.data.order_version).toBe(1);
      expect(Date.parse(String(one.data.data_as_of))).not.toBeNaN();
      expect(
        await read(
          "read has no order writes",
          "SELECT order_id,record,aggregate_version FROM ops.phase1_owned_orders WHERE order_id=$1",
          [id],
        ),
      ).toEqual(before);
      await h.service.commitVoiceOrderMutation(
        id,
        "w7-background-change",
        (current) => ({
          order: {
            ...current,
            pickupNotes: "synthetic updated",
            updatedAt: new Date().toISOString(),
          },
          result: undefined,
        }),
      );
      const two = await h.ports.executeToolCall(
        { name: "get_booking", args: { booking_ref: id } },
        await authorizedCtx(s),
      );
      expect(two.outcome).toBe("ok");
      expect(two.data.order_version).toBe(2);
      expect(Date.parse(String(two.data.data_as_of))).toBeGreaterThanOrEqual(
        Date.parse(String(one.data.data_as_of)),
      );
      const receipt = await read(
        "original receipt retained",
        "SELECT status,order_id FROM voice.command_receipt WHERE intent_id=$1",
        [p.intentId],
      );
      expect(receipt).toEqual([{ status: "succeeded", order_id: id }]);
      expect(
        (await h.repository.findSessionById(s.sid))?.conversationMode,
      ).toBe("active");
    });

    it("VA-C01 / VA-B05: cancellation preview persists policy/fee proposal but changes no order, receipt or confirmation", async () => {
      const s = await h.seedSession();
      const p = await prepare(s, { mode: "on_demand" });
      const created = await commit(s, p.proposalRef);
      const id = String(created.data.booking_ref);
      const before = await read(
        "order before preview",
        "SELECT * FROM ops.phase1_owned_orders WHERE order_id=$1",
        [id],
      );
      const counts = await businessState(s);
      const preview = await h.ports.executeToolCall(
        { name: "prepare_booking_cancellation", args: { booking_ref: id } },
        await authorizedCtx(s),
      );
      expect(preview.outcome).toBe("ok");
      const stored = (await h.repository.findProposalByRef(
        String(preview.data.proposal_ref),
      ))!;
      expect(stored.confirmationPurpose).toBe("cancel_booking");
      expect(stored.resourceVersions).toEqual({ [id]: "1" });
      expect(
        await read(
          "preview has no confirmation",
          "SELECT confirmation_id FROM voice.confirmation WHERE proposal_id=$1",
          [stored.proposalId],
        ),
      ).toEqual([]);
      expect(
        await read(
          "order after preview",
          "SELECT * FROM ops.phase1_owned_orders WHERE order_id=$1",
          [id],
        ),
      ).toEqual(before);
      expect(await businessState(s)).toEqual(counts);
      observations.push({
        label: "actual preview policy and fee (not a brand-policy matrix)",
        rows: [
          {
            policyVersion: stored.policyVersion,
            amountMinor: stored.amountMinor,
            payload: stored.payload,
          },
        ],
      });
    });

    it("VA-L03 / VA-B03 / VA-C09: typed time/requirements change increments version and rejects a stale cancellation", async () => {
      const s = await h.seedSession();
      const p = await prepare(s, { mode: "on_demand" });
      const created = await commit(s, p.proposalRef);
      const id = String(created.data.booking_ref);
      const stale = await h.ports.executeToolCall(
        { name: "prepare_booking_cancellation", args: { booking_ref: id } },
        await authorizedCtx(s),
      );
      expect(stale.outcome).toBe("ok");
      const pickupAt = new Date(Date.now() + 86_400_000).toISOString();
      const change = await h.ports.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: id,
            changes: {
              timing: {
                mode: "scheduled",
                pickup_at: pickupAt,
                time_zone: "Asia/Taipei",
              },
              passenger_count: 2,
              required_capabilities: [],
              passenger_instructions: "synthetic rear entrance",
            },
          },
        },
        await authorizedCtx(s),
      );
      expect(change.outcome).toBe("ok");
      await commit(s, String(change.data.proposal_ref));
      const updated = await h.orders.findOrderById(id);
      expect(updated?.aggregateVersion).toBe(2);
      expect(updated?.status).not.toBe("cancelled");
      expect(updated?.reservationWindowStart).toBe(pickupAt);
      expect(updated?.bookingRequirements?.passengerCount).toBe(2);
      expect(updated?.bookingRequirements?.requiredCapabilities).toEqual([]);
      const slot = await present(s, String(stale.data.proposal_ref));
      const denied = await h.ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: {
            proposal_ref: String(stale.data.proposal_ref),
            decision: "confirm",
          },
        },
        slot.withAnswer(await authorizedCtx(s)),
      );
      expect(denied).toMatchObject({
        outcome: "rejected",
        error_code: "ORDER_VERSION_CHANGED",
      });
      expect((await h.orders.findOrderById(id))?.aggregateVersion).toBe(2);
      expect((await h.orders.findOrderById(id))?.status).not.toBe("cancelled");
      await read(
        "change/stale cancellation actual durable intents",
        "SELECT task_ref,operation_ref,effect,status,bound_order_id FROM voice.intent WHERE voice_session_id=$1 ORDER BY effect",
        [s.sid],
      );
    });

    it("VA-L05 / VA-B07 / VA-B08: confirmed lost-property case keeps booking link, append deduplicates, foreign session is denied", async () => {
      const s = await h.seedSession();
      const p = await prepare(s, { mode: "on_demand" });
      const created = await commit(s, p.proposalRef);
      const id = String(created.data.booking_ref);
      const paused = await h.ports.executeToolCall(
        {
          name: "prepare_booking_change",
          args: {
            booking_ref: id,
            changes: { passenger_instructions: "synthetic paused change" },
          },
        },
        await authorizedCtx(s),
      );
      expect(paused.outcome).toBe("ok");
      const prepared = await h.ports.executeToolCall(
        {
          name: "prepare_customer_case",
          args: {
            mode: "create",
            category: "lost_property",
            booking_ref: id,
            description: "synthetic black umbrella",
          },
        },
        await authorizedCtx(s),
      );
      expect(prepared.outcome).toBe("ok");
      const result = await commit(s, String(prepared.data.proposal_ref));
      const caseRef = String(result.data.case_ref);
      await h.complaints.awaitSettlementPersistence(caseRef);
      const rows = await read(
        "real case booking association",
        "SELECT record FROM crm.phase1_complaint_cases WHERE case_no=$1",
        [caseRef],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].record.relatedOrderId).toBe(id);
      expect(rows[0].record.category).toBe("lost_and_found");
      expect(
        (await h.repository.findProposalByRef(String(paused.data.proposal_ref)))
          ?.status,
      ).toBe("prepared");
      const append = await h.ports.executeToolCall(
        {
          name: "prepare_customer_case",
          args: {
            mode: "append",
            category: "lost_property",
            case_ref: caseRef,
            description: "synthetic folded umbrella",
          },
        },
        await authorizedCtx(s),
      );
      expect(append.outcome).toBe("ok");
      const appendRef = String(append.data.proposal_ref);
      await commit(s, appendRef);
      await h.complaints.awaitSettlementPersistence(caseRef);
      const beforeReplay = await read(
        "timeline after append",
        "SELECT entry_id,action,record FROM crm.phase1_complaint_timelines WHERE case_no=$1 ORDER BY entry_id",
        [caseRef],
      );
      expect(beforeReplay.length).toBeGreaterThanOrEqual(2);
      await h.ports.executeToolCall(
        {
          name: "respond_to_confirmation",
          args: { proposal_ref: appendRef, decision: "confirm" },
        },
        await authorizedCtx(s),
      );
      await h.complaints.awaitSettlementPersistence(caseRef);
      expect(
        await read(
          "timeline after replay",
          "SELECT entry_id,action,record FROM crm.phase1_complaint_timelines WHERE case_no=$1 ORDER BY entry_id",
          [caseRef],
        ),
      ).toEqual(beforeReplay);
      const foreign = await h.seedSession();
      expect(
        await h.ports.executeToolCall(
          { name: "get_customer_case", args: { case_ref: caseRef } },
          await authorizedCtx(foreign),
        ),
      ).toMatchObject({
        outcome: "rejected",
        error_code: "RESOURCE_NOT_ACCESSIBLE",
      });
      const view = await h.ports.executeToolCall(
        { name: "get_customer_case", args: { case_ref: caseRef } },
        await authorizedCtx(s),
      );
      expect(view.outcome).toBe("ok");
      expect(Object.keys(view.data).sort()).toEqual([
        "case_ref",
        "category",
        "created_at",
        "status",
        "updated_at",
      ]);
      await commit(s, String(paused.data.proposal_ref));
      expect((await h.orders.findOrderById(id))?.notes).toBe(
        "synthetic paused change",
      );
    });

    it("VA-L01 / VA-B02 (timing component): corrected Taipei scheduled time commits once, never at the old time", async () => {
      const s = await h.seedSession();
      const date = new Date(Date.now() + 86_400_000).toLocaleDateString(
        "en-CA",
        { timeZone: "Asia/Taipei" },
      );
      const old = await prepare(
        s,
        {
          mode: "scheduled",
          pickup_at: `${date}T08:00:00+08:00`,
          time_zone: "Asia/Taipei",
        },
        "corrected-time",
      );
      await present(s, old.proposalRef);
      expect(await respond(s, old.proposalRef, "correct")).toMatchObject({
        status: "corrected",
      });
      const fresh = await prepare(
        s,
        {
          mode: "scheduled",
          pickup_at: `${date}T09:00:00+08:00`,
          time_zone: "Asia/Taipei",
        },
        "corrected-time",
        false,
      );
      const result = await commit(s, fresh.proposalRef);
      const order = await h.orders.findOrderById(
        String(result.data.booking_ref),
      );
      expect(order?.bookingRequirements?.requiredCapabilities).toEqual([]);
      expect(order?.reservationWindowStart).toBe(
        new Date(`${date}T09:00:00+08:00`).toISOString(),
      );
      expect(order?.bookingRequirements?.luggageCount).toBe(2);
      expect(order?.bookingRequirements?.luggageSize).toBe("standard");
      expect((await businessState(s))[0]).toMatchObject({
        orders: 1,
        receipts: 1,
        consumed: 1,
      });
    });

    it("VA-L06 / VA-B04 / VA-C12: cancel only the later booking and retain original create receipts and independent cancellation status", async () => {
      const s = await h.seedSession();
      const date = new Date(Date.now() + 86_400_000).toLocaleDateString(
        "en-CA",
        { timeZone: "Asia/Taipei" },
      );
      const ids: string[] = [];
      for (const hour of ["09", "14"]) {
        const p = await prepare(
          s,
          {
            mode: "scheduled",
            pickup_at: `${date}T${hour}:00:00+08:00`,
            time_zone: "Asia/Taipei",
          },
          `scheduled-${hour}`,
        );
        const created = await commit(s, p.proposalRef);
        ids.push(String(created.data.booking_ref));
      }
      const originalReceipts = await read(
        "original create receipts before cancellation",
        "SELECT * FROM voice.command_receipt WHERE call_id=$1 ORDER BY command_id",
        [s.callId],
      );
      expect(originalReceipts).toHaveLength(2);
      const early = await read(
        "early order before cancellation",
        "SELECT * FROM ops.phase1_owned_orders WHERE order_id=$1",
        [ids[0]],
      );
      const preview = await h.ports.executeToolCall(
        {
          name: "prepare_booking_cancellation",
          args: { booking_ref: ids[1]! },
        },
        await authorizedCtx(s),
      );
      expect(preview.outcome).toBe("ok");
      const cancellation = (await h.repository.findProposalByRef(
        String(preview.data.proposal_ref),
      ))!;
      expect(cancellation.resourceVersions).toEqual({ [ids[1]!]: "1" });
      const cancelled = await commit(s, cancellation.proposalRef);
      expect(cancelled.data.status).toBe("cancelled");
      const ordersAfterCancellation = await read(
        "only later order cancelled",
        "SELECT order_id,status,aggregate_version FROM ops.phase1_owned_orders WHERE call_id=$1 ORDER BY order_id",
        [s.callId],
      );
      expect(ordersAfterCancellation).toHaveLength(2);
      const target = ordersAfterCancellation.find(
        (row) => row.order_id === ids[1],
      );
      expect(target?.status).toBe("cancelled");
      expect
        .soft(
          target?.aggregate_version,
          "target order version after cancellation",
        )
        .toBe(2);
      expect(
        await read(
          "early order after cancellation",
          "SELECT * FROM ops.phase1_owned_orders WHERE order_id=$1",
          [ids[0]],
        ),
      ).toEqual(early);
      expect(
        await read(
          "original create receipts after cancellation",
          "SELECT * FROM voice.command_receipt WHERE call_id=$1 ORDER BY command_id",
          [s.callId],
        ),
      ).toEqual(originalReceipts);
      const receipt = await h.repository.findOperationReceiptByExecutionRef(
        s.sid,
        cancellation.operationRef,
      );
      expect(receipt).toMatchObject({
        state: "succeeded",
        effect: "cancel_booking",
        resourceRef: ids[1],
      });
      observations.push({
        label:
          "cancellation operation projection (committed intent, not command_receipt)",
        rows: [receipt],
      });
      expect(
        await read(
          "cancel intent persisted independently of create receipts",
          "SELECT operation_ref,effect,status,bound_order_id FROM voice.intent WHERE intent_id=$1",
          [cancellation.intentId],
        ),
      ).toEqual([
        {
          operation_ref: cancellation.operationRef,
          effect: "cancel_booking",
          status: "committed",
          bound_order_id: ids[1],
        },
      ]);
      // No assigned vehicle, driver task or tenant quota is provisioned here.
      // This proves selection/version/receipt preservation only, not release accounting.
    });

    async function cancelRebookFixture() {
      const s = await h.seedSession();
      const original = await prepare(s, { mode: "on_demand" }, "original");
      const created = await commit(s, original.proposalRef);
      const id = String(created.data.booking_ref);
      const before = await read(
        "B11 original order before replacement preview",
        "SELECT * FROM ops.phase1_owned_orders WHERE order_id=$1",
        [id],
      );
      const counts = await businessState(s);
      // This is a same-product proposal preview, NOT supply/van availability
      // qualification or a product-enforced composite preflight. The fixture
      // chooses this sequence; no model/audio/cross-product claim is made.
      const replacement = await prepare(
        s,
        { mode: "on_demand" },
        "replacement",
      );
      const preview = await h.ports.executeToolCall(
        { name: "prepare_booking_cancellation", args: { booking_ref: id } },
        await authorizedCtx(s),
      );
      expect(preview.outcome).toBe("ok");
      const cancellation = (await h.repository.findProposalByRef(
        String(preview.data.proposal_ref),
      ))!;
      expect(cancellation.intentId).not.toBe(replacement.intentId);
      expect(cancellation.operationRef).not.toBe(replacement.operationRef);
      expect(cancellation.payload).toMatchObject({
        bookingRef: id,
        expectedAggregateVersion: 1,
        feeKnown: false,
        feeMinor: null,
      });
      expect(
        await read(
          "B11 previews do not silently cancel original",
          "SELECT * FROM ops.phase1_owned_orders WHERE order_id=$1",
          [id],
        ),
      ).toEqual(before);
      expect(await businessState(s)).toEqual(counts);
      const cancelled = await commit(s, cancellation.proposalRef);
      expect(cancelled.data).toMatchObject({
        status: "cancelled",
        fee_known: false,
        fee_minor: null,
      });
      const cancelledRows = await read(
        "B11 independently committed cancellation",
        "SELECT * FROM ops.phase1_owned_orders WHERE order_id=$1",
        [id],
      );
      expect(cancelledRows).toHaveLength(1);
      expect(cancelledRows[0]?.status).toBe("cancelled");
      // Keep the version regression failing while still exercising the
      // independent replacement transaction and its readbacks.
      expect
        .soft(
          cancelledRows[0]?.aggregate_version,
          "original order version after cancellation",
        )
        .toBe(2);
      return { s, id, original, replacement, cancellation, cancelledRows };
    }

    async function operationState(s: Session, operationRef: string) {
      const receipt = await h.repository.findOperationReceiptByExecutionRef(
        s.sid,
        operationRef,
      );
      observations.push({
        label: `B11 production operation projection ${operationRef}`,
        rows: [receipt],
      });
      return receipt;
    }

    it("VA-B11 (separate-action component): replacement preview preserves original; confirmed cancel and rebook retain independent operation receipts", async () => {
      const f = await cancelRebookFixture();
      const result = await commit(f.s, f.replacement.proposalRef);
      const newId = String(result.data.booking_ref);
      expect(newId).not.toBe(f.id);
      expect(
        await operationState(f.s, f.cancellation.operationRef),
      ).toMatchObject({
        effect: "cancel_booking",
        state: "succeeded",
        resourceRef: f.id,
      });
      expect(
        await operationState(f.s, f.replacement.operationRef),
      ).toMatchObject({
        effect: "create_booking",
        state: "succeeded",
        resourceRef: newId,
      });
      expect(
        await read(
          "B11 original cancellation retained after replacement",
          "SELECT * FROM ops.phase1_owned_orders WHERE order_id=$1",
          [f.id],
        ),
      ).toEqual(f.cancelledRows);
      expect(await businessState(f.s)).toEqual([
        { orders: 2, receipts: 2, links: 2, consumed: 3 },
      ]);
      expect(
        await read(
          "B11 two physical create receipts; cancellation is an intent projection",
          "SELECT intent_id,order_id,status FROM voice.command_receipt WHERE call_id=$1 ORDER BY order_id",
          [f.s.callId],
        ),
      ).toEqual(
        expect.arrayContaining([
          {
            intent_id: f.original.intentId,
            order_id: f.id,
            status: "succeeded",
          },
          {
            intent_id: f.replacement.intentId,
            order_id: newId,
            status: "succeeded",
          },
        ]),
      );
    });

    it("VA-B11 (partial-state component): rebook receipt-write failure rolls back only rebook; operation stays drafting and same-proposal retry creates once", async () => {
      const f = await cancelRebookFixture();
      const slot = await present(f.s, f.replacement.proposalRef);
      const confirmationQuery =
        "SELECT state, armed_after_playback_seq::text, playback_generation FROM voice.confirmation WHERE confirmation_id=$1 AND proposal_id=$2";
      const confirmationParams = [
        slot.confirmationId,
        f.replacement.proposalId,
      ];
      const armed = await read(
        "B11 replacement confirmation after readback",
        confirmationQuery,
        confirmationParams,
      );
      expect(armed).toEqual([
        {
          state: "awaiting_answer",
          armed_after_playback_seq: String(
            slot.utterance.startedAfterPlaybackSeq,
          ),
          playback_generation: slot.utterance.playbackGeneration,
        },
      ]);
      const completedEventQuery =
        "SELECT event_type FROM voice.application_event WHERE voice_session_id=$1 AND operation_ref=$2 AND event_type='create_booking_completed'";
      const completedEventParams = [f.s.sid, f.replacement.operationRef];
      const retry = () =>
        h.ports.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: {
              proposal_ref: f.replacement.proposalRef,
              decision: "confirm",
            },
          },
          slot.withAnswer(h.makeCtx(f.s, randomUUID())),
        );
      // Fail after the real order/link writes but before the real receipt.
      // This tests rollback of the second transaction, not automatic
      // compensation of the already committed cancellation.
      h.failNextConfirmationWrite("INSERT INTO voice.command_receipt");
      await expect(retry()).rejects.toThrow(
        "injected connection loss before write",
      );
      expect(
        await operationState(f.s, f.cancellation.operationRef),
      ).toMatchObject({
        state: "succeeded",
        resourceRef: f.id,
      });
      // mapOperationReceiptRow returns null for drafting intents without a
      // command receipt. Do not invent a failed/pending receipt for this
      // transport error: get_operation_status exposes the durable draft.
      expect(await operationState(f.s, f.replacement.operationRef)).toBeNull();
      const operation = await h.ports.executeToolCall(
        {
          name: "get_operation_status",
          args: { operation_ref: f.replacement.operationRef },
        },
        h.makeCtx(f.s, randomUUID()),
      );
      expect(operation).toMatchObject({
        outcome: "ok",
        data: { status: "drafting", resource_ref: null },
      });
      observations.push({
        label: "B11 public replacement operation after rollback",
        rows: [
          {
            status: operation.data.status,
            resource_ref: operation.data.resource_ref,
          },
        ],
      });
      expect(
        await read(
          "B11 durable replacement draft has no bound order",
          "SELECT status,bound_order_id FROM voice.intent WHERE intent_id=$1",
          [f.replacement.intentId],
        ),
      ).toEqual([{ status: "drafting", bound_order_id: null }]);
      expect(
        await read(
          "B11 partial success preserves committed cancellation",
          "SELECT * FROM ops.phase1_owned_orders WHERE order_id=$1",
          [f.id],
        ),
      ).toEqual(f.cancelledRows);
      const rolledBack = await h.counts(f.replacement.intentId);
      observations.push({
        label: "B11 replacement counts after rollback",
        rows: [rolledBack],
      });
      expect(rolledBack).toEqual({
        orders: 0,
        links: 0,
        receipts: 0,
        audits: 0,
      });
      expect(
        await read(
          "B11 failed replacement confirmation still awaits the same answer",
          confirmationQuery,
          confirmationParams,
        ),
      ).toEqual(armed);
      expect(
        await read(
          "B11 failed replacement has no completed event",
          completedEventQuery,
          completedEventParams,
        ),
      ).toEqual([]);
      const recovered = await retry();
      expect(recovered.outcome).toBe("ok");
      const newId = String(recovered.data.booking_ref);
      expect(newId).not.toBe(f.id);
      expect(
        await operationState(f.s, f.replacement.operationRef),
      ).toMatchObject({
        state: "succeeded",
        resourceRef: newId,
      });
      const replay = await retry();
      expect(replay).toMatchObject({
        outcome: "ok",
        data: { booking_ref: newId },
      });
      observations.push({
        label: "B11 same-proposal retry and replay booking refs",
        rows: [{ retry: newId, replay: replay.data.booking_ref }],
      });
      const committed = await h.counts(f.replacement.intentId);
      observations.push({
        label: "B11 replacement counts after retry and replay",
        rows: [committed],
      });
      expect(committed).toEqual({
        orders: 1,
        links: 1,
        receipts: 1,
        audits: 1,
      });
      expect(
        await read(
          "B11 replacement emits one completion event after retry and replay",
          completedEventQuery,
          completedEventParams,
        ),
      ).toEqual([{ event_type: "create_booking_completed" }]);
      expect(await businessState(f.s)).toEqual([
        { orders: 2, receipts: 2, links: 2, consumed: 3 },
      ]);
      // No synthetic compensation case is created to hide the missing
      // composite workflow / compensation-tracking acceptance obligation.
    });

    it("VA-L04 / VA-B01 / VA-C02 / VA-C05 / VA-L09: two independent confirmed tasks retain receipts/outbox and active conversation", async () => {
      const s = await h.seedSession();
      const ids: string[] = [];
      for (const task of ["outbound", "return"]) {
        const p = await prepare(s, { mode: "on_demand" }, task);
        const result = await commit(s, p.proposalRef);
        ids.push(String(result.data.booking_ref));
        const c = await h.counts(p.intentId);
        expect(c).toEqual({ orders: 1, links: 1, receipts: 1, audits: 1 });
        const receipt = await read(
          "durable receipt",
          "SELECT command_id,status,order_id FROM voice.command_receipt WHERE intent_id=$1",
          [p.intentId],
        );
        expect(receipt[0].status).toBe("succeeded");
        expect(receipt[0].order_id).toBe(ids.at(-1));
        expect(
          (
            await read(
              "dispatch/notify/audit outbox",
              "SELECT work_type FROM voice.work_item WHERE command_id=$1 ORDER BY work_type",
              [receipt[0].command_id],
            )
          ).map((r) => r.work_type),
        ).toEqual([
          "notify_booking_result",
          "publish_booking_audit",
          "request_dispatch",
        ]);
        const replay = await h.ports.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: { proposal_ref: p.proposalRef, decision: "confirm" },
          },
          h.makeCtx(s, randomUUID()),
        );
        expect(replay.outcome).toBe("ok");
        expect(replay.data.booking_ref).toBe(ids.at(-1));
      }
      expect(new Set(ids).size).toBe(2);
      expect((await businessState(s))[0]).toEqual({
        orders: 2,
        receipts: 2,
        links: 2,
        consumed: 2,
      });
      expect(
        (await h.repository.findSessionById(s.sid))?.conversationMode,
      ).toBe("active");
    });
  },
);
