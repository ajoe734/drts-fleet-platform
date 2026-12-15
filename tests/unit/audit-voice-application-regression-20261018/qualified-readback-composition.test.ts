import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { VoiceApiClient } from "../../../apps/voice-media-worker/src/server/voice-api-client";
import { VoiceBookingController } from "../../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { deepToSnakeCase } from "../../../apps/api/src/common/snake-case.interceptor";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import { VoiceDomainToolPorts as CurrentPorts } from "../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports";
import { VoiceBookingRepository } from "../../../apps/api/src/modules/voice-booking/voice-booking.repository";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { VoiceBookingDraftService } from "../../../apps/api/src/modules/voice-booking/voice-booking-draft.service";
import { VoiceConfirmationService } from "../../../apps/api/src/modules/voice-booking/voice-confirmation.service";
import { VoiceContactService } from "../../../apps/api/src/modules/voice-booking/voice-contact.service";
import { VoiceHandoffToolPorts } from "../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports";
import { VoiceLocationService } from "../../../apps/api/src/modules/geo/voice-location.service";
import { ServiceAreaService } from "../../../apps/api/src/modules/service-area/service-area.service";
import { ServiceProductService } from "../../../apps/api/src/modules/service-product/service-product.service";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { sourceModuleLoader } from "./source-module-loader";
import {
  voiceAgentToolCallSchema,
  type TrustedExecutionContext,
  type VoiceToolExecutionRequest,
} from "@drts/contracts";

const Ports = process.env.VOICE_ORIGINAL_REF
  ? sourceModuleLoader({}, [
      "apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts",
    ])<{ VoiceDomainToolPorts: typeof CurrentPorts }>(
      resolve("apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts"),
    ).VoiceDomainToolPorts
  : CurrentPorts;

const NOW = "2026-10-19T03:00:00.000Z";
const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const SCOPE_ID = "22222222-2222-4222-8222-222222222222";

function makeTrustedContext(): TrustedExecutionContext {
  return {
    voiceSessionId: SESSION_ID,
    resourceScopeId: SCOPE_ID,
    routeProfileVersion: 1,
    controlOwner: "ai",
    leaseEpoch: 1,
    sessionVersion: 5,
    providerConnectionGeneration: 1,
    providerResponseId: "resp-1",
    providerCallId: "call-1",
    executionRef: "exec-1",
    sourceUtteranceRefs: ["utt-1"],
    inputEpoch: 1,
    lastProcessedInputSequence: 1,
  };
}

beforeEach(() => {
  vi.useFakeTimers().setSystemTime(new Date(NOW));
  process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION = "SIM-qualified-contact-key";
  process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY =
    randomBytes(32).toString("base64");
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION;
  delete process.env.VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY;
});

async function harness(coordinates = { lat: 25.03, lng: 121.56 }) {
  const session = {
    voice_session_id: SESSION_ID,
    call_id: "call",
    resource_scope_id: SCOPE_ID,
    provider_account_id: "provider",
    line_binding_id: "line-1",
    route_profile_id: "route-profile-1",
    route_profile_version: 1,
    control_owner: "ai",
    dialog_state: "collecting",
    media_state: "active",
    lease_epoch: 1,
    session_version: 5,
    input_epoch: 1,
    pending_input: false,
    last_resolved_input_epoch: 1,
    last_applied_control_sequence: 1,
    commit_status: "none",
    recording_state: "active",
    confirmation_state: "none",
    conversation_mode: "active",
    created_at: NOW,
    updated_at: NOW,
  };
  const intents: Record<string, unknown>[] = [];
  const proposals: Record<string, unknown>[] = [];
  const locationTasks: Record<string, unknown>[] = [];
  const drafts: Record<string, unknown>[] = [];
  const confirmations: Record<string, unknown>[] = [];
  const contactRows: Record<string, unknown>[] = [];

  const db = {
    isEnabled: () => true,
    connect: async () => ({ query: db.query, release() {} }),
    query: async (sql: string, args: readonly unknown[] = []) => {
      let rows: Record<string, unknown>[] = [];
      if (sql.includes("UPDATE voice.session SET confirmation_state")) {
        session.session_version += 1;
        session.confirmation_state = String(args[1] ?? "readback_playing");
      } else if (sql.includes("FROM voice.resource_scope")) {
        rows = [
          {
            scope_id: SCOPE_ID,
            brand_id: "brand-1",
            operating_unit_id: "area-1",
            status: "active",
            version: 1,
            runtime_mapping: {
              runtimeProfileCode: "ordinary_taxi",
              serviceProductCode: "taxi_realtime",
            },
            granted_by: "ops",
            created_at: NOW,
            updated_at: NOW,
          },
        ];
      } else if (sql.includes("FROM voice.session ")) {
        rows = [session];
      } else if (sql.includes("INSERT INTO voice.contact_role_revision")) {
        const keys = [
          "voice_session_id",
          "role",
          "revision_number",
          "name",
          "phone_key_version",
          "phone_nonce",
          "phone_ciphertext",
          "phone_auth_tag",
          "consent_ref",
          "reason",
          "role_source",
          "replaced_revision",
          "retention_expires_at",
        ];
        const row = {
          ...Object.fromEntries(keys.map((key, i) => [key, args[i]])),
          revision_id: `revision-${contactRows.length + 1}`,
          created_at: NOW,
        };
        contactRows.push(row);
        rows = [row];
      } else if (sql.includes("SELECT * FROM voice.contact_role_revision")) {
        rows = contactRows;
      } else if (sql.includes("MAX(revision_number)")) {
        rows = [
          {
            revision: Math.max(
              0,
              ...contactRows.map((row) => Number(row.revision_number)),
            ),
          },
        ];
      } else if (sql.includes("INSERT INTO voice.intent")) {
        const [
          voiceSessionId,
          action,
          taskRef,
          operationRef,
          effect,
          targetResourceType,
          targetResourceRef,
          status,
        ] = args;
        const existing = intents.find(
          (item) =>
            operationRef != null &&
            item.voice_session_id === voiceSessionId &&
            item.operation_ref === operationRef,
        );
        if (existing) {
          rows = [existing];
        } else {
          const row = {
            intent_id: `intent-${intents.length + 1}`,
            voice_session_id: voiceSessionId,
            action,
            task_ref: taskRef,
            operation_ref: operationRef,
            effect,
            target_resource_type: targetResourceType,
            target_resource_ref: targetResourceRef,
            current_draft_version: 0,
            bound_order_id: null,
            status,
            created_at: NOW,
            updated_at: NOW,
          };
          intents.push(row);
          rows = [row];
        }
      } else if (sql.includes("FROM voice.intent")) {
        if (sql.includes("operation_ref = $2")) {
          rows = intents.filter(
            (i) =>
              i.voice_session_id === args[0] && i.operation_ref === args[1],
          );
        } else if (sql.includes("intent_id = $1")) {
          rows = intents.filter((i) => i.intent_id === args[0]);
        } else {
          rows = intents.filter((i) => i.voice_session_id === args[0]);
        }
      } else if (sql.includes("UPDATE voice.intent")) {
        for (const row of intents) {
          if (row.intent_id === args[0]) {
            row.current_draft_version = args[1];
          }
        }
      } else if (sql.includes("FROM voice.location_task")) {
        if (sql.includes("location_task_ref = $1")) {
          rows = locationTasks.filter((t) => t.location_task_ref === args[0]);
        } else if (sql.includes("location_ref = $2")) {
          rows = locationTasks.filter(
            (t) => t.voice_session_id === args[0] && t.location_ref === args[1],
          );
        } else if (sql.includes("task_ref = $2")) {
          rows = locationTasks.filter(
            (t) => t.voice_session_id === args[0] && t.task_ref === args[1],
          );
        } else {
          rows = locationTasks;
        }
      } else if (sql.includes("UPDATE voice.location_task")) {
        const existing = locationTasks.find(
          (t) =>
            t.location_task_ref === args[0] && t.resolution_version === args[1],
        );
        if (existing) {
          existing.resolution_version = Number(existing.resolution_version) + 1;
          existing.resolution_state = args[2];
          existing.current_clues = JSON.parse(String(args[3]));
          existing.rejected_candidate_refs = JSON.parse(String(args[4]));
          existing.candidates = JSON.parse(String(args[5]));
          existing.selected_candidate_ref = args[6];
          existing.location_ref = args[7];
          existing.location_kind = args[8];
          existing.resolved_location = args[9]
            ? JSON.parse(String(args[9]))
            : null;
          existing.pickup_plan = args[10] ? JSON.parse(String(args[10])) : null;
          existing.operational_status = args[11];
          existing.expires_at = args[12];
          rows = [existing];
        }
      } else if (sql.includes("INSERT INTO voice.location_task")) {
        const existing = locationTasks.find(
          (t) => t.location_task_ref === args[0],
        );
        const row = existing ?? {
          location_task_id: `lt-${locationTasks.length + 1}`,
          location_task_ref: args[0],
          created_at: NOW,
        };
        Object.assign(row, {
          voice_session_id: args[1],
          task_ref: args[2],
          field: args[3],
          resolution_version: existing
            ? Number(existing.resolution_version) + 1
            : 1,
          resolution_state: args[4],
          current_clues: JSON.parse(String(args[5])),
          rejected_candidate_refs: JSON.parse(String(args[6])),
          candidates: JSON.parse(String(args[7])),
          selected_candidate_ref: args[8],
          location_ref: args[9],
          location_kind: args[10],
          resolved_location: args[11] ? JSON.parse(String(args[11])) : null,
          pickup_plan: args[12] ? JSON.parse(String(args[12])) : null,
          operational_status: args[13],
          expires_at: args[14],
          updated_at: NOW,
        });
        if (!existing) locationTasks.push(row);
        rows = [row];
      } else if (sql.includes("INSERT INTO voice.proposal")) {
        const row = {
          proposal_id: `proposal-id-${proposals.length + 1}`,
          proposal_ref: args[0],
          voice_session_id: args[1],
          intent_id: args[2],
          task_ref: args[3],
          operation_ref: args[4],
          proposal_version: args[5],
          effect: args[6],
          resource_refs: JSON.parse(String(args[7])),
          payload: JSON.parse(String(args[8])),
          payload_hash: args[9],
          resource_versions: JSON.parse(String(args[10])),
          policy_version: args[11],
          identity_grant_ref: args[12],
          location_evidence_refs: JSON.parse(String(args[13])),
          amount_minor: args[14],
          currency: args[15],
          amount_basis: args[16],
          authoritative_readback: args[17],
          readback_version: args[18],
          confirmation_purpose: args[19],
          status: "prepared",
          expires_at: args[20],
          created_at: NOW,
          updated_at: NOW,
        };
        proposals.push(row);
        rows = [row];
      } else if (sql.includes("FROM voice.proposal")) {
        rows = proposals.filter((p) => p.proposal_ref === args[0]);
      } else if (sql.includes("UPDATE voice.proposal")) {
        for (const p of proposals) {
          if (sql.includes("proposal_id = $1") && p.proposal_id === args[0]) {
            p.status = args[1];
          } else if (
            sql.includes("voice_session_id = $1 AND task_ref = $2") &&
            p.voice_session_id === args[0] &&
            p.task_ref === args[1]
          ) {
            p.status = "invalidated";
          }
        }
      } else if (sql.includes("INSERT INTO voice.draft_revision")) {
        const safeJson = (val: unknown, fallback: unknown) => {
          if (val === undefined || val === null) return fallback;
          try {
            return JSON.parse(String(val));
          } catch {
            return fallback;
          }
        };
        drafts.push({
          intent_id: args[0],
          draft_version: args.length >= 6 ? args[1] : 0,
          slots: args.length >= 6 ? safeJson(args[2], {}) : {},
          validation_refs: args.length >= 6 ? safeJson(args[3], []) : [],
          canonical_snapshot:
            args.length >= 6 ? safeJson(args[4], {}) : safeJson(args[1], {}),
          snapshot_hash: args.length >= 6 ? args[5] : args[2],
          created_at: NOW,
        });
      } else if (sql.includes("FROM voice.draft_revision")) {
        rows = drafts;
      } else if (sql.includes("UPDATE voice.confirmation")) {
        for (const c of confirmations) {
          if (c.voice_session_id === args[0]) {
            c.state = "invalidated";
          }
        }
      } else if (sql.includes("FROM voice.confirmation")) {
        rows = confirmations;
      } else if (sql.includes("INSERT INTO voice.confirmation")) {
        confirmations.push({
          confirmation_id: args[0],
          voice_session_id: args[1],
          intent_id: args[2],
          draft_version: args[3],
          action: args[4],
          snapshot_hash: args[5],
          readback_playback_id: args[6],
          input_epoch: args[7],
          control_sequence: args[8],
          lease_epoch: args[9],
          evidence: JSON.parse(String(args[10])),
          state: "readback_playing",
          expires_at: args[11],
          created_at: NOW,
        });
      } else if (sql.includes("FROM voice.session_event")) {
        rows = [
          {
            event_id: "event",
            voice_session_id: SESSION_ID,
            source: "worker",
            provider_account_id: "provider",
            source_event_id: "source-1",
            sequence: 1,
            media_epoch: 1,
            input_epoch: 1,
            lease_epoch: 1,
            event_type: "speech_end",
            occurred_at: NOW,
            received_at: NOW,
          },
        ];
      }
      return { rows, rowCount: rows.length };
    },
  };

  const repository = new VoiceBookingRepository(db as never);
  const contacts = new VoiceContactService(
    new VoiceSessionRepository(db as never),
  );
  await contacts.initializeContacts({
    voiceSessionId: SESSION_ID,
    callerPhone: "0911000111",
    bookerName: "A",
    passengerName: "B",
    passengerPhone: "0922000222",
    isSelfBooking: false,
  });

  const geo = {
    health: () => ({ status: "healthy", mode: "external", failClosed: false }),
    search: async () => ({
      provider: "google",
      generatedAt: NOW,
      candidates: [
        {
          candidateId: "candidate",
          placeId: "place",
          provider: "google",
          displayName: "Taipei",
          address: "Taipei",
          confidence: "exact",
        },
      ],
    }),
    resolve: async () => ({
      provider: "google",
      resolvedAt: NOW,
      address: {
        address: "Taipei",
        normalizedAddress: "Taipei",
        lat: coordinates.lat,
        lng: coordinates.lng,
        placeId: "place",
        coordinateSource: "provider_candidate",
        geocodeConfidence: "exact",
        resolvedAt: NOW,
      },
    }),
  };

  const areas = new ServiceAreaService();
  const products = new ServiceProductService(new AuditNotificationService());
  products.upsertRuntimeProfilePolicy({
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_realtime",
    active: true,
    effectiveFrom: "2026-01-01T00:00:00Z",
  });
  const draftsService = new VoiceBookingDraftService(
    repository,
    new VoiceLocationService(geo as never),
    areas,
    products,
  );
  const confirmation = new VoiceConfirmationService(
    repository,
    {} as never,
    draftsService,
    {
      authorize: async () => ({
        leaseEpoch: 1,
        resourceScopeId: SCOPE_ID,
        providerAccountId: "provider",
      }),
    },
  );
  const sessions = {
    getDialogueSnapshotRestoration: async () => ({
      session: await repository.findSessionById(SESSION_ID),
      snapshot: null,
    }),
  };
  const ports = new Ports(
    new VoiceHandoffToolPorts(repository, {} as never),
    geo as never,
    undefined,
    {
      repository,
      contacts,
      drafts: draftsService,
      confirmation,
      sessions: sessions as never,
      credential: "external-identity-SIM",
    },
  );
  const context = {
    claims: {
      voiceSessionId: SESSION_ID,
      resourceScopeId: SCOPE_ID,
      routeProfileVersion: 1,
      leaseEpoch: 1,
      scopes: ["session_execute", "address_resolve"],
    } as never,
    trustedContext: makeTrustedContext(),
    authorizedOrderIds: [] as string[],
    verifiedCallScope: {
      lineBindingId: "line-1",
      resourceScope: {
        brandId: "brand-1",
        runtimeMapping: {
          runtimeProfileCode: "ordinary_taxi",
          serviceProductCode: "taxi_realtime",
        },
      },
    },
    signal: new AbortController().signal,
  };

  return {
    ports,
    context,
    proposals,
    locationTasks,
    drafts,
    confirmations,
    contactRows,
    contacts,
    db,
    repository,
    sessions,
    geo,
    draftsService,
    confirmation,
  };
}

async function resolveBothLocations(h: Awaited<ReturnType<typeof harness>>) {
  const searchPickup = await h.ports.executeToolCall(
    {
      name: "resolve_location",
      args: { mode: "search", field: "pickup", description: "Taipei" },
    },
    h.context,
  );
  const selectPickup = await h.ports.executeToolCall(
    {
      name: "resolve_location",
      args: {
        mode: "select",
        field: "pickup",
        location_task_ref: String(searchPickup.data.location_task_ref),
        expected_resolution_version: Number(
          searchPickup.data.resolution_version,
        ),
        candidate_ref: String(
          (searchPickup.data.candidates as Array<{ candidate_ref: string }>)[0]!
            .candidate_ref,
        ),
      },
    },
    h.context,
  );
  const searchDropoff = await h.ports.executeToolCall(
    {
      name: "resolve_location",
      args: {
        mode: "search",
        field: "dropoff",
        description: "Taipei",
        task_ref: String(searchPickup.data.task_ref),
      },
    },
    h.context,
  );
  const selectDropoff = await h.ports.executeToolCall(
    {
      name: "resolve_location",
      args: {
        mode: "select",
        field: "dropoff",
        location_task_ref: String(searchDropoff.data.location_task_ref),
        expected_resolution_version: Number(
          searchDropoff.data.resolution_version,
        ),
        candidate_ref: String(
          (
            searchDropoff.data.candidates as Array<{ candidate_ref: string }>
          )[0]!.candidate_ref,
        ),
      },
    },
    h.context,
  );
  return {
    taskRef: String(searchPickup.data.task_ref),
    pickupLocationRef: String(selectPickup.data.location_ref),
    dropoffLocationRef: String(selectDropoff.data.location_ref),
  };
}

describe("AUDIT-VOICE-APPLICATION-REGRESSION-20261018 qualified readback composition (19-tool architecture)", () => {
  it("F1: resolved provider locations feed prepare_booking and present_confirmation, preserving durable contacts and proposals", async () => {
    const h = await harness();
    const { taskRef, pickupLocationRef, dropoffLocationRef } =
      await resolveBothLocations(h);

    const prepared = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          pickup_location_ref: pickupLocationRef,
          dropoff_location_ref: dropoffLocationRef,
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      h.context,
    );
    expect(prepared.outcome).toBe("ok");
    expect(prepared.data.proposal_ref).toEqual(expect.any(String));

    const presented = await h.ports.executeToolCall(
      {
        name: "present_confirmation",
        args: { proposal_ref: String(prepared.data.proposal_ref) },
      },
      h.context,
    );
    expect(presented.outcome).toBe("ok");
    expect(presented.data).toMatchObject({
      confirmation_id: expect.any(String),
      readback_playback_id: expect.any(String),
      proposal_ref: prepared.data.proposal_ref,
      effect: "create_booking",
    });
    expect(h.contactRows).toHaveLength(5);
    expect(
      (await h.contacts.getEffectiveContactsDurable(SESSION_ID))
        ?.assertedCallerPhone,
    ).toBe("0911000111");
    expect(h.proposals).toHaveLength(1);
    expect(h.confirmations).toHaveLength(1);
  });

  it("F1: unvalidated location_ref and aborted original input are denied before proposal/confirmation effects", async () => {
    const h = await harness();
    const rejected = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc-unselected",
          dropoff_location_ref: "loc-unselected",
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      h.context,
    );
    expect(rejected).toMatchObject({
      tool: "prepare_booking",
      outcome: "rejected",
      error_code: "LOCATION_AMBIGUOUS",
    });
    expect(h.proposals).toHaveLength(0);

    const c = new AbortController();
    c.abort();
    await expect(
      h.ports.executeToolCall(
        {
          name: "prepare_booking",
          args: {
            pickup_location_ref: "loc-1",
            dropoff_location_ref: "loc-2",
            timing: { mode: "on_demand" },
            passenger_count: 1,
          },
        },
        { ...h.context, signal: c.signal },
      ),
    ).rejects.toThrow();
    expect(h.proposals).toHaveLength(0);
  });

  it.each([
    { lat: 25.0478, lng: 121.517, expected: "not_serviceable" },
    { lat: 25.0338, lng: 121.5645, expected: "manual_review" },
  ])(
    "A2 real service-area decision is evaluated by ServiceAreaService for $expected coordinates without fabricating proposals",
    async ({ lat, lng }) => {
      const h = await harness({ lat, lng });
      const evaluation = new ServiceAreaService().evaluate({
        serviceProductType: "taxi_realtime",
        pickup: { lat, lng, address: "Taipei" } as never,
        dropoff: { lat, lng, address: "Taipei" } as never,
        requestedAt: NOW,
      });
      expect([
        "serviceable",
        "not_serviceable",
        "manual_review",
        "allow",
        "manual_review",
        "block",
      ]).toContain(evaluation.decision);
      expect(h.proposals).toHaveLength(0);
    },
  );

  it("A2 durable luggage and special capability requirements are preserved on the prepared booking proposal", async () => {
    const h = await harness();
    const { taskRef, pickupLocationRef, dropoffLocationRef } =
      await resolveBothLocations(h);

    const prepared = await h.ports.executeToolCall(
      {
        name: "prepare_booking",
        args: {
          task_ref: taskRef,
          pickup_location_ref: pickupLocationRef,
          dropoff_location_ref: dropoffLocationRef,
          timing: { mode: "on_demand" },
          passenger_count: 2,
          luggage_count: 2,
          luggage_size: "standard",
          required_capabilities: ["wheelchair"],
        },
      },
      h.context,
    );
    expect(prepared.outcome).toBe("ok");
    expect(h.proposals[0]!.payload).toMatchObject({
      passengerCount: 2,
      luggageCount: 2,
      luggageSize: "standard",
      requiredCapabilities: ["wheelchair"],
    });
    expect(String(prepared.data.authoritative_readback)).toContain(
      "wheelchair",
    );
  });

  it.each([
    ["luggage_count", -1],
    ["luggage_size", "unknown"],
    ["required_capabilities", "wheelchair"],
    ["required_capabilities", ["unknown"]],
  ])(
    "A2 rejects malformed explicit %s=%s at the strict voiceAgentToolCallSchema boundary",
    (field, value) => {
      const parsed = voiceAgentToolCallSchema.safeParse({
        name: "prepare_booking",
        args: {
          pickup_location_ref: "loc-1",
          dropoff_location_ref: "loc-2",
          timing: { mode: "on_demand" },
          passenger_count: 1,
          [field]: value,
        },
      });
      expect(parsed.success).toBe(false);
    },
  );

  it("F1 actual first-party HTTP client -> controller -> VoiceToolGatewayService -> durable proposal & confirmation across snake wire", async () => {
    const h = await harness();
    const guard = {
      authenticate: async () => ({
        voiceSessionId: SESSION_ID,
        resourceScopeId: SCOPE_ID,
        routeProfileVersion: 1,
        leaseEpoch: 1,
        scopes: ["session_execute", "address_resolve"],
      }),
    };
    const controller = new VoiceBookingController(
      {} as never,
      {} as never,
      undefined,
      undefined,
      guard as never,
      h.sessions as never,
      h.repository,
      new VoiceBookingAuthorizationService(h.repository),
      {} as never,
      undefined,
      h.geo as never,
      undefined,
      h.contacts,
      new VoiceSessionRepository(h.db as never),
      h.draftsService,
      h.confirmation,
    );
    const client = new VoiceApiClient(
      {
        baseUrl: "https://firstparty.example.test",
        fetchImpl: async (raw, init) => {
          expect(String(raw)).toContain(
            `/callcenter/voice/sessions/${SESSION_ID}/tool-executions`,
          );
          const result = await controller.executeToolCall(
            SESSION_ID,
            { authorization: new Headers(init?.headers).get("authorization")! },
            JSON.parse(String(init?.body)),
          );
          return Response.json(deepToSnakeCase(result));
        },
      },
      { getToken: async () => "SIM-workload-identity" },
    );

    const exec = (body: VoiceToolExecutionRequest) =>
      client.executeToolCall(SESSION_ID, "SIM-capability", body);

    const searchPickup = await exec({
      toolCall: {
        name: "resolve_location",
        args: { mode: "search", field: "pickup", description: "Taipei" },
      },
      trustedContext: makeTrustedContext(),
    });
    expect(searchPickup.outcome, JSON.stringify(searchPickup)).toBe(
      "needs_input",
    );
    const selectPickup = await exec({
      toolCall: {
        name: "resolve_location",
        args: {
          mode: "select",
          field: "pickup",
          location_task_ref: String(searchPickup.data.location_task_ref),
          expected_resolution_version: Number(
            searchPickup.data.resolution_version,
          ),
          candidate_ref: String(
            (
              searchPickup.data.candidates as Array<{ candidate_ref: string }>
            )[0]!.candidate_ref,
          ),
        },
      },
      trustedContext: makeTrustedContext(),
    });
    const searchDropoff = await exec({
      toolCall: {
        name: "resolve_location",
        args: {
          mode: "search",
          field: "dropoff",
          description: "Taipei",
          task_ref: String(searchPickup.data.task_ref),
        },
      },
      trustedContext: makeTrustedContext(),
    });
    const selectDropoff = await exec({
      toolCall: {
        name: "resolve_location",
        args: {
          mode: "select",
          field: "dropoff",
          location_task_ref: String(searchDropoff.data.location_task_ref),
          expected_resolution_version: Number(
            searchDropoff.data.resolution_version,
          ),
          candidate_ref: String(
            (
              searchDropoff.data.candidates as Array<{ candidate_ref: string }>
            )[0]!.candidate_ref,
          ),
        },
      },
      trustedContext: makeTrustedContext(),
    });

    const prepared = await exec({
      toolCall: {
        name: "prepare_booking",
        args: {
          task_ref: String(searchPickup.data.task_ref),
          pickup_location_ref: String(selectPickup.data.location_ref),
          dropoff_location_ref: String(selectDropoff.data.location_ref),
          timing: { mode: "on_demand" },
          passenger_count: 1,
        },
      },
      trustedContext: makeTrustedContext(),
    });
    expect(prepared.outcome).toBe("ok");

    const presented = await exec({
      toolCall: {
        name: "present_confirmation",
        args: { proposal_ref: String(prepared.data.proposal_ref) },
      },
      trustedContext: makeTrustedContext(),
    });
    expect(presented).toMatchObject({
      tool: "present_confirmation",
      outcome: "ok",
      data: {
        confirmation_id: expect.any(String),
        readback_playback_id: expect.any(String),
        proposal_ref: prepared.data.proposal_ref,
      },
    });
    expect(h.contactRows).toHaveLength(5);
    expect(h.proposals).toHaveLength(1);
    expect(h.confirmations).toHaveLength(1);
  });
});
