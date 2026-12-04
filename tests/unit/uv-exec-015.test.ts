import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import {
  VOICE_COMMAND_ACCESS,
  VoiceBookingCommandService,
  type VoiceBookingCommandProof,
  voiceCommandPayloadHash,
} from "../../apps/api/src/modules/voice-booking/voice-booking-command.service";
import { VoiceCommandRunnerService } from "../../apps/api/src/modules/voice-booking/voice-command-runner.service";
import { prepareVoiceOrder } from "../../apps/api/src/modules/owned-mobility/voice-order-preparation";
import { voiceCommandFixture } from "../support/voice-booking-command-fixture";
import {
  createVoiceBookingCommandAccess,
  VoiceCommandCheckpointAuthority,
} from "../../apps/api/src/modules/voice-booking/voice-booking-command-access";
import { VoiceBookingController } from "../../apps/api/src/modules/voice-booking/voice-booking.controller";
import { VoiceBookingModule } from "../../apps/api/src/modules/voice-booking/voice-booking.module";
import { VoiceEvidenceService } from "../../apps/api/src/modules/voice-booking/voice-evidence.service";
import { SigningKeyRing } from "../../apps/api/src/common/auth/signing-key-ring";
import { VoiceApiClient } from "../../apps/voice-media-worker/src/server/voice-api-client";

function replayHarness(status: "pending" | "succeeded" | "rejected") {
  const f = voiceCommandFixture();
  const receipt = {
    commandId: "command",
    intentId: f.request.intentId,
    payloadHash: voiceCommandPayloadHash(f.request),
    status,
    orderId: status === "succeeded" ? "order" : null,
  };
  const repository = {
    findSessionById: vi.fn(async () => ({
      ...f.authority,
      callId: f.callId,
      dialogState: "closed",
      controlOwner: "human",
    })),
    findIntentById: vi.fn(async () => ({
      voiceSessionId: f.request.voiceSessionId,
    })),
    findResourceScopeById: vi.fn(async () => ({
      brandId: f.authority.brandId,
    })),
    findReceiptByActionKey: vi.fn(async () => receipt),
    findReceiptById: vi.fn(async () => receipt),
    findActiveConfirmation: vi.fn(() => {
      throw new Error("ticket consumed");
    }),
  };
  const access = {
    authorizeRead: vi.fn(async () => f.authority),
    authorizeAccept: vi.fn(() => {
      throw new Error("expired worker");
    }),
    credentialForCommand: vi.fn(() => {
      throw new Error("not needed");
    }),
  };
  const commands = new VoiceBookingCommandService(
    repository as never,
    {} as never,
    {} as never,
    {} as never,
    access,
  );
  return { ...f, repository, access, commands, receipt };
}

describe("UV-EXEC-015 command boundary", () => {
  it("limits executor authority to the pending command's exact immutable checkpoint", async () => {
    const f = voiceCommandFixture();
    const commandId = randomUUID();
    const checkpointId = randomUUID();
    const scope = {
      brandId: f.authority.brandId,
      callId: f.callId,
      recordingId: "fixture-recording",
      legId: "fixture-leg",
    };
    const binding = {
      scope,
      snapshotHash: f.request.snapshotHash,
      readbackPlaybackId: "readback",
      mediaEpoch: f.request.controlCutoff.mediaEpoch,
    };
    const ref = {
      objectKey: "fixture/manifest",
      objectVersion: "123",
      checksum: "a".repeat(64),
      byteLength: 100,
      durableAt: new Date().toISOString(),
    };
    const confirmationReceipt = { playback: "fixture" };
    const proof: VoiceBookingCommandProof = {
      request: f.request,
      authority: f.authority,
      callId: f.callId,
      checkpoint: {
        checkpointId,
        callId: f.callId,
        recordingId: scope.recordingId,
        manifestVersion: 1,
        manifest: ref,
        manifestHash: ref.checksum,
        coverage: { ...binding, startMs: 0, endMs: 500, confirmationReceipt },
        policyVersion: "retention-v1",
        verifiedAt: ref.durableAt,
      },
    };
    const row = {
      intent_id: f.request.intentId,
      call_id: f.callId,
      brand_id: f.authority.brandId,
      payload_hash: voiceCommandPayloadHash(f.request),
      confirmation_id: f.request.confirmationId,
      proof,
    };
    const query = vi.fn(async (sql: string, params: string[]) => {
      expect(sql).toContain("receipt.status = 'pending'");
      return { rows: params[0] === commandId ? [structuredClone(row)] : [] };
    });
    const repository = {
      withTransaction: async (
        run: (tx: { query: typeof query }) => Promise<unknown>,
      ) => run({ query }),
      findRecordingCheckpointById: vi.fn(async () =>
        structuredClone(proof.checkpoint),
      ),
    };
    const authority = new VoiceCommandCheckpointAuthority(
      repository as never,
      () =>
        new SigningKeyRing({
          JWT_SECRET: "synthetic-local-key-for-checkpoint-unit-tests",
        }),
    );
    const credential = await authority.issue(commandId, proof);
    expect(await authority.resolve(credential, ref)).toMatchObject({
      checkpointId,
      binding,
      confirmationReceipt,
    });
    expect(
      await authority.resolve(credential, { ...ref, objectVersion: "124" }),
    ).toBeNull();
    expect(
      await authority.resolve(credential.replace("voice-command:", ""), ref),
    ).toBeNull();
    expect(
      await authority.resolve(credential.slice(0, -8) + "invalid0", ref),
    ).toBeNull();
    await expect(authority.issue(randomUUID(), proof)).rejects.toMatchObject({
      code: "VOICE_SCOPE_FORBIDDEN",
    });

    const readTrusted = vi.fn(async (token, actualBinding, manifest) => {
      expect(token).toBe(credential);
      expect(actualBinding).toEqual(binding);
      expect(manifest).toEqual(ref);
      return { startMs: 0, endMs: 500, confirmationReceipt };
    });
    const evidence = new VoiceEvidenceService(
      {} as never,
      repository as never,
      undefined,
      { readTrusted },
      undefined,
      authority,
    );
    expect(
      await evidence.resolveRecordingConfirmation(credential, binding, ref),
    ).toEqual(confirmationReceipt);
    expect(
      await evidence.resolveRecordingConfirmation(
        credential,
        { ...binding, readbackPlaybackId: "foreign" },
        ref,
      ),
    ).toBeNull();
    expect(
      await evidence.resolveRecordingConfirmation(credential, binding),
    ).toBeNull();
    const controller = Object.assign(
      Object.create(VoiceBookingController.prototype),
      {
        voiceEvidenceService: evidence,
      },
    ) as VoiceBookingController;
    const worker = new VoiceApiClient(
      {
        baseUrl: "https://fixture-api.invalid",
        async fetchImpl(input, init) {
          const request = new Request(input, init);
          expect(new URL(request.url).pathname).toBe(
            "/callcenter/voice/recording-confirmation-evidence/query",
          );
          return Response.json(
            await controller.readPbxRecordingConfirmation(
              request.headers.get("authorization")!,
              await request.json(),
            ),
          );
        },
      },
      {
        getToken: async () => {
          throw new Error("a command grant only carries its own credential");
        },
      },
    );
    expect(
      await worker.readPbxRecordingConfirmation(credential, binding, ref),
    ).toEqual(confirmationReceipt);
    expect(
      await worker.readPbxRecordingConfirmation(credential, binding, {
        ...ref,
        objectVersion: "124",
      }),
    ).toBeNull();
    expect(
      await evidence.requireCheckpoint(credential, f.callId, checkpointId),
    ).toEqual(proof.checkpoint);
    await expect(
      evidence.checkpoint(credential, {
        callId: f.callId,
        recordingId: scope.recordingId,
        manifestVersion: 2,
        manifest: ref,
      }),
    ).rejects.toThrow();
    expect(readTrusted).toHaveBeenCalledOnce();
    repository.findRecordingCheckpointById.mockResolvedValueOnce({
      ...proof.checkpoint,
      manifestHash: "different",
    });
    expect(await authority.resolve(credential, ref)).toBeNull();
    query.mockResolvedValueOnce({ rows: [] });
    expect(await authority.resolve(credential, ref)).toBeNull();
  });

  it("queries the same durable receipt after an ambiguous command acknowledgement", async () => {
    const f = voiceCommandFixture();
    const sessionId = randomUUID(),
      confirmationId = randomUUID();
    const confirmation = {
      voiceSessionId: sessionId,
      confirmationId,
      intentId: f.request.intentId,
      snapshotHash: f.request.snapshotHash,
      draftVersion: f.request.draftVersion,
      inputEpoch: f.request.inputEpoch,
      mediaEpoch: f.request.controlCutoff.mediaEpoch,
      controlSequence: f.request.controlCutoff.controlSequence,
    };
    const session = {
      voiceSessionId: sessionId,
      resourceScopeId: f.authority.resourceScopeId,
      providerAccountId: f.authority.providerAccountId,
      routeProfileVersion: 1,
      sessionVersion: f.request.sessionVersion,
      leaseEpoch: f.request.leaseEpoch,
    };
    const claims = {
      voiceSessionId: sessionId,
      servicePrincipalId: "fixture-workload",
      scopes: ["session_execute"],
      leaseEpoch: session.leaseEpoch,
      resourceScopeId: session.resourceScopeId,
      routeProfileVersion: 1,
    };
    const capability = { verify: vi.fn(() => claims as never) };
    const guard = { authenticate: vi.fn(async () => claims as never) };
    const repository = {
      findSessionById: vi.fn(async () => session as never),
      findResourceScopeById: vi.fn(
        async () =>
          ({ brandId: f.authority.brandId, status: "active" }) as never,
      ),
      findConfirmationById: vi.fn(async (id: string) => ({
        ...confirmation,
        confirmationId: id,
      })),
    };
    const issue = vi.fn(async () => "sealed-only");
    const providers = Reflect.getMetadata(
      "providers",
      VoiceBookingModule,
    ) as Array<{
      provide?: symbol;
      useFactory?: typeof createVoiceBookingCommandAccess;
    }>;
    const factory = providers.find(
      (provider) => provider.provide === VOICE_COMMAND_ACCESS,
    )?.useFactory;
    expect(factory).toBe(createVoiceBookingCommandAccess);
    const access = factory!(capability, guard, repository, { issue });
    expect(
      await access.authorizeRead("Bearer fixture-capability", sessionId),
    ).toMatchObject({ brandId: f.authority.brandId });
    expect(
      await access.authorizeAccept("Bearer fixture-capability", sessionId),
    ).toMatchObject({ actorId: claims.servicePrincipalId });
    await expect(
      access.authorizeRead("Bearer fixture-capability", randomUUID()),
    ).rejects.toMatchObject({ code: "VOICE_SCOPE_FORBIDDEN" });
    repository.findResourceScopeById.mockResolvedValueOnce({
      brandId: f.authority.brandId,
      status: "inactive",
    } as never);
    await expect(
      access.authorizeRead("Bearer fixture-capability", sessionId),
    ).rejects.toMatchObject({ code: "VOICE_SCOPE_FORBIDDEN" });
    repository.findResourceScopeById.mockResolvedValueOnce({
      brandId: f.authority.brandId,
      status: "inactive",
    } as never);
    await expect(
      access.authorizeAccept("Bearer fixture-capability", sessionId),
    ).rejects.toMatchObject({ code: "VOICE_SCOPE_FORBIDDEN" });
    const receipt = {
      commandId: randomUUID(),
      status: "pending",
      orderId: null,
      resultVersion: 1,
      payloadHash: voiceCommandPayloadHash(confirmation),
    };
    const commands = {
      accept: vi.fn(async () => receipt),
      query: vi.fn(async () => receipt),
    };
    const controller = Object.assign(
      Object.create(VoiceBookingController.prototype),
      {
        voiceCapabilityService: capability,
        voiceCapabilityGuard: guard,
        voiceBookingRepository: repository,
        voiceBookingCommandService: commands,
      },
    ) as VoiceBookingController;
    const identity = {
      actorType: "system",
      principalId: claims.servicePrincipalId,
      scopes: ["voice:capability:issue"],
    } as never;
    const client = new VoiceApiClient(
      {
        baseUrl: "https://fixture-api.invalid",
        async fetchImpl(input, init) {
          const req = new Request(input, init);
          if (req.method === "POST") {
            expect(req.headers.get("authorization")).toBe(
              "Bearer fixture-workload",
            );
            await controller.submitPbxBookingCommand(
              sessionId,
              identity,
              req.headers.get("x-drts-voice-capability")!,
              await req.json(),
            );
            throw new Error("transport lost the acknowledgement");
          }
          expect(req.method).toBe("GET");
          const id = new URL(req.url).pathname.split("/").at(-1)!;
          return Response.json(
            await controller.readPbxBookingReceipt(
              sessionId,
              id,
              req.headers.get("authorization")!,
            ),
          );
        },
      },
      { getToken: async () => "fixture-workload" },
    );
    const token = "fixture-capability";
    await expect(
      client.submitPbxBookingCommand(sessionId, token, confirmationId),
    ).rejects.toThrow();
    expect(
      await client.readPbxBookingReceipt(sessionId, token, confirmationId),
    ).toMatchObject({ status: "pending", orderId: null });
    expect(
      await client.readPbxBookingReceipt(sessionId, token, randomUUID()),
    ).toBeNull();
    expect(commands.accept).toHaveBeenCalledOnce();
    expect(commands.accept.mock.calls[0]).toEqual([
      "Bearer fixture-capability",
      expect.objectContaining({
        confirmationId,
        snapshotHash: f.request.snapshotHash,
      }),
    ]);
    expect(commands.query).toHaveBeenCalledTimes(2);
  });

  it("recovers a receipt committed while another request was preparing", async () => {
    const h = replayHarness("succeeded");
    h.repository.findReceiptByActionKey.mockResolvedValueOnce(null as never);
    expect(await h.commands.accept("reader", h.request)).toEqual(h.receipt);
    expect(h.access.authorizeAccept).toHaveBeenCalledOnce();
    expect(h.repository.findReceiptByActionKey).toHaveBeenCalledTimes(2);
  });
  it.each(["pending", "succeeded", "rejected"] as const)(
    "replays %s before consumed/expired ticket or owner validation",
    async (status) => {
      const h = replayHarness(status);
      expect(await h.commands.accept("reader", h.request)).toEqual(h.receipt);
      expect(h.access.authorizeAccept).not.toHaveBeenCalled();
      expect(h.repository.findActiveConfirmation).not.toHaveBeenCalled();
    },
  );
  it("rejects a changed confirmation or snapshot without hiding the original command locator", async () => {
    const h = replayHarness("succeeded");
    for (const patch of [
      { confirmationId: "different" },
      { snapshotHash: "different" },
      { draftVersion: 2 },
    ])
      await expect(
        h.commands.accept("reader", { ...h.request, ...patch }),
      ).rejects.toMatchObject({ code: "VOICE_ACTION_PAYLOAD_CONFLICT" });
    expect(
      await h.commands.query(
        "reader",
        h.request.voiceSessionId,
        h.request.intentId,
      ),
    ).toEqual(h.receipt);
  });
  it("authorizes even a terminal receipt and denies cross-brand reads", async () => {
    const h = replayHarness("succeeded");
    h.access.authorizeRead.mockResolvedValueOnce({
      ...h.authority,
      brandId: "other-brand",
    });
    await expect(h.commands.accept("reader", h.request)).rejects.toMatchObject({
      code: "VOICE_SCOPE_FORBIDDEN",
    });
    expect(h.repository.findReceiptByActionKey).not.toHaveBeenCalled();
  });
  it("does not put transport lease or session revisions into the business hash", () => {
    const h = replayHarness("pending");
    expect(
      voiceCommandPayloadHash({
        ...h.request,
        sessionVersion: 99,
        leaseEpoch: 99,
      }),
    ).toBe(h.receipt.payloadHash);
  });
  it.each(["succeeded", "rejected"] as const)(
    "executor returns %s without provider access",
    async (status) => {
      const h = replayHarness(status);
      expect(
        await new VoiceCommandRunnerService(h.commands, {} as never).execute(
          "command",
        ),
      ).toEqual(h.receipt);
      expect(h.access.credentialForCommand).not.toHaveBeenCalled();
    },
  );
  it("maps only the confirmed snapshot, trusted actor and immutable evidence into a new order", () => {
    const f = voiceCommandFixture();
    const before = structuredClone(f.snapshot);
    const order = prepareVoiceOrder({
      commandId: "command",
      callId: f.callId,
      intentId: f.request.intentId,
      resourceScopeId: f.scopeId,
      confirmationId: f.request.confirmationId,
      recordingId: "recording",
      checkpointId: f.checkpointId,
      actorId: f.authority.actorId,
      snapshotHash: f.request.snapshotHash,
      snapshot: f.snapshot,
    });
    expect(order.orderSource).toBe("phone");
    expect(order.bookingActor).toEqual({
      type: "voice_agent",
      actorId: "voice-principal",
    });
    expect(order.passenger).toEqual(
      f.snapshot.bookingRequirements.passengerContact,
    );
    expect(order.recordingEvidenceRef).toBe(f.checkpointId);
    expect(order.voiceIntentId).toBe(f.request.intentId);
    expect(order.aggregateVersion).toBe(1);
    expect(f.snapshot).toEqual(before);
  });
});
