/**
 * R03 F08. The shared W7 extension of DBQA's isolated V0147 harness wires
 * VoiceCallbackService(sessionRepo, database, contactService). The gateway,
 * grant, proposal, confirmation, contact ledger and callback are real. Only
 * the OTP provider and media/provider boundaries use synthetic inputs.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { VoiceAgentToolCall } from "@drts/contracts";
import { DatabaseService } from "../../../apps/api/src/common/db";
import { computePayloadHash } from "../../../apps/api/src/common/idempotency/canonical-json";
import { VoiceCallbackController } from "../../../apps/api/src/modules/voice-booking/voice-callback.controller";
import { VoiceCallbackService } from "../../../apps/api/src/modules/voice-booking/voice-callback.service";
import { VoiceContactService } from "../../../apps/api/src/modules/voice-booking/voice-contact.service";
import { VoiceSessionRepository } from "../../../apps/api/src/modules/voice-booking/voice-session.repository";
import {
  decryptDialogueSnapshotContent,
  resolveDialogueSnapshotEncryptionKey,
} from "../../../apps/api/src/modules/voice-booking/voice-dialogue-snapshot-crypto";
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import {
  createW7PgHarness,
  type W7PgHarness,
} from "./w7-handoff-recovery/harness";

const connectionString = process.env.UV_BOOKING_TEST_DATABASE_URL;
const requireApi = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const { Pool } = requireApi("pg") as typeof import("pg");
const originalPhone = "0900000111";
const phoneB = "0912000222";

describe.skipIf(!connectionString)(
  "R03 F08 callback recipient on PostgreSQL",
  () => {
    let h: W7PgHarness;
    beforeAll(async () => {
      h = await createW7PgHarness(connectionString!);
      // Controller detail also reads command history, outside W7's voice migrations.
      await h.pool.query(
        readFileSync(
          new URL(
            "../../../infra/migrations/V0079__shared_idempotency_records.sql",
            import.meta.url,
          ),
          "utf8",
        ),
      );
    }, 60_000);
    afterAll(async () => {
      if (h) await h.close();
    }, 30_000);

    async function readBackB(
      priorConsent: boolean,
      phoneA: string = originalPhone,
      callbackWindow?: string,
    ) {
      const session = await h.seedSession({ callerPhone: phoneA });
      const { voiceSessionId } = session;
      const initial = await h.contactService.initializeContacts({
        voiceSessionId,
        callerPhone: phoneA,
        ...(priorConsent
          ? ({
              callbackRecipientRole: "custom",
              customCallbackRecipient: { name: "原聯絡人", phone: phoneA },
              consentRef: "old-consent-A",
            } as const)
          : {}),
      });
      const before =
        await h.contactService.getEffectiveContactsDurable(voiceSessionId);
      expect(before?.callbackRecipient.phone).toBe(phoneA);
      expect(before?.callbackRecipientConsentRef).toBe(
        priorConsent ? "old-consent-A" : null,
      );

      const gateway = h.createGatewayForSession(session);
      const run = async (toolCall: VoiceAgentToolCall) => {
        const result = await gateway.executeToolCall({
          toolCall,
          trustedContext: h.makeTrustedContext(session),
        });
        expect(result, toolCall.name).toMatchObject({ outcome: "ok" });
        return result.data;
      };
      const challenge = await run({
        name: "begin_identity_verification",
        args: {
          purpose: "callback_contact",
          method: "sms_otp",
          target: { kind: "claimed_contact", phone: phoneB },
        },
      });
      const grant = await run({
        name: "complete_identity_verification",
        args: {
          challenge_ref: String(challenge.challenge_ref),
          code: "246810",
        },
      });
      expect(grant).toMatchObject({
        purpose: "callback_contact",
        actor_role: "callback_recipient",
        account_verified: false,
        masked_destination: "0912***222",
      });
      async function prepareAndReadBack() {
        const prepared = await run({
          name: "prepare_callback",
          args: {
            contact_ref: String(grant.contact_ref),
            callback_window:
              callbackWindow ?? new Date(Date.now() + 3_600_000).toISOString(),
            pending_goal: "請專員回電",
          },
        });
        const proposalRef = String(prepared.proposal_ref);
        const present = await run({
          name: "present_confirmation",
          args: { proposal_ref: proposalRef },
        });
        expect(present.authoritative_readback).toContain("0912***222");
        expect(present.authoritative_readback).not.toContain(phoneB);
        const confirmationId = String(present.confirmation_id);
        const answer = await captureR03CallerEvidence(
          voiceSessionId,
          confirmationId,
          (playback) =>
            h.confirmationService.markProposalReadbackCompleted({
              voiceSessionId,
              confirmationId,
              ...playback,
            }),
        );
        const confirm = () =>
          gateway.executeToolCall({
            toolCall: {
              name: "respond_to_confirmation",
              args: { proposal_ref: proposalRef, decision: "confirm" },
            },
            trustedContext: h.makeTrustedContext(session, answer),
          });
        return { confirmationId, confirm, proposalRef };
      }
      return {
        voiceSessionId,
        scopeId: session.scopeId,
        ...(await prepareAndReadBack()),
        prepareAndReadBack,
        grantRef: String(grant.grant_ref),
        latestRevision: initial.latestRevisionNumber,
        previousRecipient: before!.activeRevisions.callbackRecipient!.revision,
      };
    }

    it("keeps the confirmed undated recipient and public callback receipt together", async () => {
      const proposal = await readBackB(true, originalPhone, "未指定");
      const result = await proposal.confirm();
      expect(result).toMatchObject({
        outcome: "ok",
        data: { effect: "schedule_callback", receipt_status: "succeeded" },
      });
      const taskId = String(result.data.callback_ref);
      const api = new VoiceCallbackController(h.callbackService, h.sessionRepo);
      const { task } = (await api.get(taskId)).data;
      expect(task).toMatchObject({
        taskId,
        voiceSessionId: proposal.voiceSessionId,
        contactPhone: phoneB,
        consentRef: proposal.confirmationId,
        contactRevisionNumber: proposal.latestRevision + 1,
        dueAt: null,
      });
      expect((await api.receipt(task.actionKey)).data).toMatchObject({
        receipt: { taskId, status: "succeeded" },
        task: { taskId, dueAt: null },
      });
      expect((await api.list(proposal.scopeId)).data.items).toMatchObject([
        { taskId, dueAt: null },
      ]);
      expect(await proposal.confirm()).toMatchObject({
        outcome: "ok",
        data: { callback_ref: taskId, idempotent_replay: true },
      });
    });

    async function createForQueue(
      schedule: { dueAt?: string | null; priority?: "urgent" },
      scopeId?: string,
    ) {
      const session = await h.seedSession();
      const { voiceSessionId, callerPhone } = session;
      // W7 seeds an isolated scope per call. Group peer sessions before
      // creating contacts so the controller resolves one queue from the DB.
      if (scopeId) {
        await h.pool.query(
          "UPDATE voice.session SET resource_scope_id = $1 WHERE voice_session_id = $2",
          [scopeId, voiceSessionId],
        );
      }
      const consentRef = `consent-${voiceSessionId}`;
      const contacts = await h.contactService.initializeContacts({
        voiceSessionId,
        callerPhone,
        callbackRecipientRole: "custom",
        customCallbackRecipient: { name: "聯絡人", phone: phoneB },
        consentRef,
      });
      const request = {
        contactRevisionNumber: contacts.latestRevisionNumber,
        consentRef,
        ...schedule,
      };
      const api = new VoiceCallbackController(h.callbackService, h.sessionRepo);
      const { data } = await api.create(voiceSessionId, request, "c11");
      expect(data.replayed).toBe(false);
      expect(data.receipt).toMatchObject({
        taskId: data.task.taskId,
        status: "succeeded",
      });
      expect(data.task).toMatchObject({
        voiceSessionId,
        consentRef,
        contactPhone: phoneB,
        contactRevisionNumber: request.contactRevisionNumber,
        resourceScopeId: scopeId ?? session.scopeId,
        dueAt:
          schedule.dueAt == null
            ? null
            : new Date(schedule.dueAt).toISOString(),
      });
      return { ...data, request };
    }

    it.each([
      ["omitted", {}, null],
      ["explicit null", { dueAt: null }, null],
      [
        "offset",
        { dueAt: "2032-01-01T03:04:05.678+08:00" },
        "2031-12-31T19:04:05.678Z",
      ],
    ] as const)(
      "preserves %s dueAt on create, reads and a fresh PG connection",
      async (_, schedule, dueAt) => {
        const { task, request, receipt } = await createForQueue(schedule);
        const {
          taskId,
          voiceSessionId,
          resourceScopeId,
          actionKey,
          consentRef,
          contactRevisionNumber,
        } = task;
        const expected = {
          taskId,
          voiceSessionId,
          dueAt,
          consentRef,
          contactRevisionNumber,
          contactPhone: phoneB,
        };
        async function checkReads(api: VoiceCallbackController) {
          expect((await api.get(taskId)).data.task).toMatchObject(expected);
          expect((await api.list(resourceScopeId)).data.items).toMatchObject([
            expected,
          ]);
          expect((await api.receipt(actionKey)).data).toMatchObject({
            task: expected,
            receipt,
          });
        }
        await checkReads(
          new VoiceCallbackController(h.callbackService, h.sessionRepo),
        );

        const url = new URL(connectionString!);
        url.pathname = `/${h.databaseName}`;
        const pool = new Pool({ connectionString: url.toString(), max: 1 });
        try {
          const { rows } = await pool.query(
            "SELECT due_at FROM voice.callback_task WHERE task_id = $1 AND voice_session_id = $2",
            [taskId, voiceSessionId],
          );
          expect(rows).toEqual([
            { due_at: dueAt === null ? null : new Date(dueAt) },
          ]);
          const database = new DatabaseService(pool);
          const sessions = new VoiceSessionRepository(database);
          const service = new VoiceCallbackService(
            sessions,
            database,
            new VoiceContactService(sessions),
          );
          const cold = new VoiceCallbackController(service, sessions);
          await checkReads(cold);
          expect(
            (await cold.create(voiceSessionId, { ...request, dueAt }, "c11"))
              .data,
          ).toMatchObject({
            replayed: true,
            task: expected,
            receipt,
          });
          await expect(
            cold.create(
              voiceSessionId,
              { ...request, dueAt: "1970-01-01T00:00:00Z" },
              "c11",
            ),
          ).rejects.toMatchObject({ code: "VOICE_ACTION_PAYLOAD_CONFLICT" });
        } finally {
          await pool.end();
        }
      },
    );

    it("orders nulls last within priority and only breaches active past deadlines", async () => {
      const { task: unset } = await createForQueue({});
      const scope = unset.resourceScopeId;
      const past = { dueAt: "2020-01-01T00:00:00Z" };
      const { task: future } = await createForQueue(
        { dueAt: "2099-01-01T00:00:00Z" },
        scope,
      );
      const { task: overdue } = await createForQueue(past, scope);
      const { task: urgent } = await createForQueue(
        { priority: "urgent" },
        scope,
      );
      const { task: completed } = await createForQueue(past, scope);
      const { task: cancelled } = await createForQueue(past, scope);
      await h.callbackService.completeCallbackDurable({
        taskId: completed.taskId,
        expectedVersion: completed.version,
        operatorId: "c11",
      });
      await h.callbackService.cancelCallbackDurable({
        taskId: cancelled.taskId,
        expectedVersion: cancelled.version,
        reason: "withdrawn",
      });
      const api = new VoiceCallbackController(h.callbackService, h.sessionRepo);
      const queue = (await api.list(scope)).data.items;
      expect(
        queue.map(({ taskId, status, dueAt }) => [taskId, status, dueAt]),
      ).toEqual([
        [urgent.taskId, "pending", null],
        [overdue.taskId, "pending", overdue.dueAt],
        [completed.taskId, "completed", completed.dueAt],
        [cancelled.taskId, "cancelled", cancelled.dueAt],
        [future.taskId, "pending", future.dueAt],
        [unset.taskId, "pending", null],
      ]);
      // The synchronous SLA method only consults its in-memory map. Feed it
      // the actual DB projections, including an overdue positive control.
      const sla = new VoiceCallbackService();
      for (const task of queue) sla["tasks"].set(task.taskId, task);
      expect(
        queue.filter((t) => sla.isSlaBreached(t.taskId)).map((t) => t.taskId),
      ).toEqual([overdue.taskId]);
    });

    it.each([
      ["first callback without existing consent", false, originalPhone],
      ["switch from previously consented A to B", true, originalPhone],
      ["switch from A to B with the same mask", true, "0912999222"],
    ] as const)(
      "%s seals B with this confirmation exactly once",
      async (_, priorConsent, phoneA) => {
        const {
          voiceSessionId,
          confirmationId,
          confirm,
          latestRevision,
          previousRecipient,
        } = await readBackB(priorConsent, phoneA);
        const result = await confirm();
        expect(result).toMatchObject({
          outcome: "ok",
          data: { effect: "schedule_callback" },
        });
        const taskId = String(result.data.callback_ref);
        const { rows } = await h.pool.query<{
          sealed: string;
          revision_number: number;
          role: string;
          role_source: string;
          replaced_revision: number;
          consent_ref: string;
        }>(
          `SELECT t.contact_phone_encrypted AS sealed, b.revision_number,
              r.role, r.role_source, r.replaced_revision, r.consent_ref
         FROM voice.callback_task t
         JOIN voice.callback_task_contact_binding b USING (task_id, voice_session_id)
         JOIN voice.contact_role_revision r USING (voice_session_id, revision_number)
        WHERE t.voice_session_id = $1 AND t.task_id = $2`,
          [voiceSessionId, taskId],
        );
        expect(rows).toHaveLength(1);
        const row = rows[0]!;
        const envelope = JSON.parse(row.sealed);
        const key = resolveDialogueSnapshotEncryptionKey()!;
        const decrypted = decryptDialogueSnapshotContent(
          {
            keyVersion: envelope.keyVersion,
            nonce: Buffer.from(envelope.nonce, "base64"),
            ciphertext: Buffer.from(envelope.ciphertext, "base64"),
            authTag: Buffer.from(envelope.authTag, "base64"),
          },
          (version) => (version === key.version ? key.key : null),
          JSON.stringify([
            "voice.callback.contact.v1",
            voiceSessionId,
            row.revision_number,
          ]),
        );
        expect(decrypted).toEqual({ phone: phoneB });
        expect(row).toMatchObject({
          revision_number: latestRevision + 1,
          role: "callbackRecipient",
          role_source: "explicit",
          replaced_revision: previousRecipient,
          consent_ref: confirmationId,
        });
        expect(await h.callbackService.getTaskForRead(taskId)).toMatchObject({
          contactPhone: phoneB,
          contactRevisionNumber: row.revision_number,
          consentRef: confirmationId,
        });
        expect(await confirm()).toMatchObject({
          outcome: "ok",
          data: { callback_ref: taskId, idempotent_replay: true },
        });
        const state =
          await h.contactService.getEffectiveContactsDurable(voiceSessionId);
        expect(state?.assertedCallerPhone).toBe(phoneA);
        expect(state?.totalRevisions).toBe(latestRevision + 1);
        expect(
          (
            await h.pool.query(
              "SELECT task_id FROM voice.callback_task WHERE voice_session_id = $1",
              [voiceSessionId],
            )
          ).rows,
        ).toEqual([{ task_id: taskId }]);
      },
    );

    it("rolls back the new revision and consent when an active callback blocks insertion", async () => {
      const first = await readBackB(false);
      const result = await first.confirm();
      expect(result.outcome).toBe("ok");
      // A different operation for the same session reaches the active-task
      // unique index after the new explicit contact has already been inserted.
      const second = await first.prepareAndReadBack();
      expect(second.confirmationId).not.toBe(first.confirmationId);
      expect(await second.confirm()).toMatchObject({
        outcome: "rejected",
        error_code: "CAPABILITY_UNAVAILABLE",
      });
      const state = await h.contactService.getEffectiveContactsDurable(
        first.voiceSessionId,
      );
      expect(state?.totalRevisions).toBe(first.latestRevision + 1);
      expect(state?.callbackRecipientConsentRef).toBe(first.confirmationId);
      expect(
        (
          await h.pool.query(
            "SELECT state FROM voice.confirmation WHERE confirmation_id = $1",
            [second.confirmationId],
          )
        ).rows,
      ).toEqual([{ state: "awaiting_answer" }]);
      expect(
        (
          await h.pool.query(
            "SELECT task_id FROM voice.callback_task WHERE voice_session_id = $1",
            [first.voiceSessionId],
          )
        ).rows,
      ).toEqual([{ task_id: result.data.callback_ref }]);
      expect(await first.confirm()).toMatchObject({
        outcome: "ok",
        data: {
          callback_ref: result.data.callback_ref,
          idempotent_replay: true,
        },
      });
    });

    it.each([
      ["contact revision", "IDENTITY_REQUIRED"],
      ["grant revocation", "IDENTITY_REQUIRED"],
      ["grant purpose", "IDENTITY_REQUIRED"],
      ["grant role", "IDENTITY_REQUIRED"],
      ["masked destination", "IDENTITY_REQUIRED"],
      ["payload without its sealed hash", "CAPABILITY_UNAVAILABLE"],
    ] as const)(
      "refuses a post-readback change to %s without consuming consent",
      async (change, errorCode) => {
        const {
          voiceSessionId,
          confirmationId,
          confirm,
          latestRevision,
          grantRef,
          proposalRef,
        } = await readBackB(true);
        if (change === "contact revision") {
          // Keep the slot armed so this specifically tests the in-transaction
          // revision fence even when a write did not invalidate the slot.
          await h.contactService.updateContactRole({
            voiceSessionId,
            role: "callbackRecipient",
            phone: "0923000333",
            consentRef: "newer-consent-C",
            reason: "recipient correction",
            invalidateConfirmation: false,
          });
        } else if (change === "grant revocation") {
          await h.pool.query(
            "UPDATE voice.identity_grant SET revoked_at = now() WHERE grant_ref = $1",
            [grantRef],
          );
        } else if (change === "grant purpose") {
          await h.pool.query(
            "UPDATE voice.identity_grant SET purpose = 'booking_access' WHERE grant_ref = $1",
            [grantRef],
          );
        } else if (change === "grant role") {
          await h.pool.query(
            "UPDATE voice.identity_grant SET actor_role = 'booker' WHERE grant_ref = $1",
            [grantRef],
          );
        } else {
          const { rows } = await h.pool.query<{
            payload: Record<string, unknown>;
          }>(
            `UPDATE voice.proposal SET payload = jsonb_set(payload, '{maskedDestination}', '"0900***111"')
           WHERE proposal_ref = $1 RETURNING payload`,
            [proposalRef],
          );
          expect(rows).toHaveLength(1);
          if (change === "masked destination") {
            // Reseal so the destination check, not the hash gate, refuses it.
            await h.pool.query(
              "UPDATE voice.proposal SET payload_hash = $2 WHERE proposal_ref = $1",
              [proposalRef, computePayloadHash(rows[0]!.payload)],
            );
          }
        }
        expect(await confirm()).toMatchObject({
          outcome: "rejected",
          error_code: errorCode,
        });
        expect(
          (
            await h.pool.query(
              "SELECT state FROM voice.confirmation WHERE confirmation_id = $1",
              [confirmationId],
            )
          ).rows,
        ).toEqual([{ state: "awaiting_answer" }]);
        expect(
          (
            await h.pool.query(
              "SELECT task_id FROM voice.callback_task WHERE voice_session_id = $1",
              [voiceSessionId],
            )
          ).rows,
        ).toEqual([]);
        const state =
          await h.contactService.getEffectiveContactsDurable(voiceSessionId);
        expect(state?.totalRevisions).toBe(
          latestRevision + Number(change === "contact revision"),
        );
        expect(state?.callbackRecipientConsentRef).toBe(
          change === "contact revision" ? "newer-consent-C" : "old-consent-A",
        );
      },
    );
  },
);
