import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";

import {
  byteStream,
  fleetIdentity,
  fleetStorageFixture,
} from "../../../../tests/unit/helpers/fleet-document-fixture";
import { DatabaseService } from "../../src/common/db";
import {
  IdempotencyRepository,
  IdempotencyService,
} from "../../src/common/idempotency";
import { AuditNotificationService } from "../../src/modules/audit-notification/audit-notification.service";
import { ComplaintController } from "../../src/modules/complaint/complaint.controller";
import { ComplaintRepository } from "../../src/modules/complaint/complaint.repository";
import { ComplaintService } from "../../src/modules/complaint/complaint.service";
import { buildSettlementDisputeCase } from "../../src/modules/complaint/settlement-dispute";
import {
  FleetPartnerCaseService,
  type SubmitFleetCaseReplyCommand,
} from "../../src/modules/fleet-partner/fleet-partner-case.service";
import { FleetPartnerController } from "../../src/modules/fleet-partner/fleet-partner.controller";
import { FleetPartnerService } from "../../src/modules/fleet-partner/fleet-partner.service";
import { IncidentController } from "../../src/modules/incident/incident.controller";
import { IncidentRepository } from "../../src/modules/incident/incident.repository";
import { IncidentService } from "../../src/modules/incident/incident.service";

// The hosted integration job applies the real migrations. Only the source
// order/affiliation, partner identity and external file/scanner boundaries
// are fixtures. Each replica owns a separate database connection pool.
it.each(["settlement", "complaint", "incident"])(
  "replays the original %s reply across replicas and restart without duplicating either timeline",
  async (kind) => {
    expect(process.env.DATABASE_URL).toBeTruthy();
    const fleetId = `fleet-${randomUUID()}`;
    const orderId = randomUUID();
    const driverId = randomUUID();
    const actor = "fleet-manager";
    const { storage } = fleetStorageFixture();
    const databases = new Set<DatabaseService>();
    function replica() {
      const db = new DatabaseService();
      databases.add(db);
      const audit = new AuditNotificationService();
      const repo = new ComplaintRepository(db);
      const crm = new ComplaintService(audit, repo);
      const incident = new IncidentService(audit, new IncidentRepository(db));
      const ops = new ComplaintController(
        crm,
        incident,
        new IdempotencyService(new IdempotencyRepository(db)),
      );
      const incidentOps = new IncidentController(incident, crm);
      const attribution = new FleetPartnerService(
        {} as never,
        {
          prepareOrderAction: async () => {},
          getDriverTasksForOrder: (id: string) =>
            id === orderId
              ? [
                  {
                    status: "completed",
                    driverId,
                    completedAt: "2026-10-01T00:00:00Z",
                  },
                ]
              : [],
        } as never,
        { listDrivers: () => [{ driverId, name: "Test driver" }] } as never,
        {
          isEnabled: () => true,
          loadDriverAffiliations: async () => [
            {
              affiliationId: "test-affiliation",
              driverId,
              fleetPartnerId: fleetId,
              affiliationType: "managed_by",
              effectiveFrom: "2026-01-01T00:00:00Z",
              effectiveUntil: null,
            },
          ],
        } as never,
      );
      const cases = new FleetPartnerCaseService(
        crm,
        attribution,
        audit,
        storage,
        undefined,
        incident,
      );
      const api = new FleetPartnerController(
        attribution,
        undefined!,
        undefined!,
        undefined!,
        undefined!,
        cases,
      );
      return { db, repo, crm, incident, ops, incidentOps, api, cases, audit };
    }
    const writer = replica();
    const peer = replica();
    const reader = replica();
    type Replica = ReturnType<typeof replica>;
    let caseId = `test-${randomUUID()}`;
    async function seed() {
      // Use unique keys even for the normally sequential display IDs, since
      // other integration suites may run against this database in parallel.
      if (kind === "incident") {
        const prepared = writer.incident.prepareIncident({
          category: "vehicle_damage",
          severity: "high",
          relatedOrderId: orderId,
          title: "Test incident",
          description: "Test damage",
          reportedBy: driverId,
        });
        prepared.incident.incidentId = caseId;
        await writer.incident.publishPreparedIncidentForCommit(prepared);
      } else if (kind === "settlement") {
        const dispute = buildSettlementDisputeCase({
          fleetPartnerId: fleetId,
          statementId: randomUUID(),
          reason: "Missing trip",
          actorId: actor,
          at: new Date().toISOString(),
        });
        caseId = dispute.complaintCases[0]!.caseNo;
        await writer.repo.persistChanges(dispute);
      } else {
        const source = new ComplaintService(new AuditNotificationService());
        const record = source.createComplaintCase({
          caseSource: "web",
          relatedOrderId: orderId,
          category: "driver_service",
          severity: "normal",
          description: "Driver service",
        });
        await writer.repo.persistChanges({
          complaintCases: [{ ...record, caseNo: caseId }],
          complaintTimelines: source
            .getComplaintTimeline(record.caseNo)
            .map((entry) => ({ ...entry, caseNo: caseId })),
        });
      }
    }
    async function upload(bytes: Buffer) {
      const meta = {
        fileName: "evidence.txt",
        fileSize: bytes.length,
        contentType: "text/plain",
      };
      const intent = await writer.cases.createAttachmentUploadUrl(
        fleetId,
        caseId,
        actor,
        meta,
      );
      await writer.cases.uploadAttachmentContent(
        fleetId,
        caseId,
        intent.objectKey,
        byteStream(bytes),
        intent.headers["content-type"]!,
      );
      return writer.cases.confirmAttachmentUpload(fleetId, caseId, actor, {
        ...meta,
        attachmentId: intent.attachmentId,
        objectKey: intent.objectKey,
      });
    }
    async function submit(
      instance: Replica,
      command: SubmitFleetCaseReplyCommand,
      actorId = actor,
    ) {
      return (
        await instance.api.submitPortalCaseReply(
          fleetId,
          undefined,
          caseId,
          command,
          randomUUID(),
          {
            ...fleetIdentity,
            actorId,
            partnerId: fleetId,
          },
        )
      ).data;
    }
    async function timelines(instance: Replica) {
      const ops =
        kind === "incident"
          ? (await instance.incidentOps.getTimeline(caseId)).data.items
          : (await instance.ops.getComplaintTimeline(caseId)).data.items;
      const fleet = (await instance.api.getPortalCaseTimeline(fleetId, caseId))
        .data.items;
      return {
        ops: ops.filter((entry) => entry.note.startsWith("[車行回覆")),
        fleet: fleet.filter(
          (entry) => entry.presentation?.kind === "fleet_reply",
        ),
      };
    }

    try {
      const pids = await Promise.all(
        [...databases].map(
          async (db) =>
            (await db.query("SELECT pg_backend_pid() AS pid")).rows[0]!.pid,
        ),
      );
      expect(new Set(pids).size).toBe(3);
      await seed();
      const bytes = Buffer.from("first file");
      const file = await upload(bytes);
      const other = await upload(Buffer.from("other file"));
      const command = {
        content: "First reply",
        attachmentIds: [file.attachmentId],
        idempotencyKey: randomUUID(),
      };
      const first = await submit(writer, command);
      expect(first).toMatchObject({
        deduplicated: false,
        actorId: actor,
        content: command.content,
        caseId,
        attachments: [
          {
            attachmentId: file.attachmentId,
            name: file.name,
            fileSize: bytes.length,
          },
        ],
      });
      const expected = { ...first, deduplicated: true };
      expect(await submit(writer, command)).toEqual(expected);
      const original = await timelines(reader);
      expect(original.ops).toHaveLength(1);
      expect(original.fleet).toHaveLength(1);
      expect(original.ops[0]).not.toHaveProperty("fleetReplyAttachments");
      expect(original.fleet[0]).toMatchObject({
        entryId: original.ops[0]!.entryId,
        attachments: first.attachments,
        presentation: { body: command.content },
      });
      expect.soft(await submit(peer, command)).toEqual(expected);
      expect.soft(await timelines(reader)).toEqual(original);
      expect(
        peer.audit
          .getAuditLogsSnapshot()
          .filter((event) => event.actionName === "submit_fleet_case_reply"),
      ).toHaveLength(0);
      await expect(
        peer.cases.submitReply("unrelated-fleet", caseId, actor, command),
      ).rejects.toMatchObject({ code: "CASE_NOT_FLEET_SCOPED" });

      const later = await submit(writer, {
        content: "Second reply",
        idempotencyKey: randomUUID(),
      });
      expect(later.deduplicated).toBe(false);
      expect(later.replyId).not.toBe(first.replyId);
      const beforeRestart = await timelines(reader);
      expect.soft(beforeRestart.ops).toHaveLength(2);
      expect.soft(beforeRestart.fleet).toHaveLength(2);
      expect(beforeRestart.fleet.map((event) => event.presentation)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ body: "First reply" }),
          expect.objectContaining({ body: "Second reply" }),
        ]),
      );
      for (const db of [writer.db, peer.db]) {
        await db.onModuleDestroy();
        databases.delete(db);
      }
      const restarted = replica();
      await restarted.crm.onModuleInit();
      await restarted.incident.onModuleInit();
      expect
        .soft(await submit(restarted, command, "another-manager"))
        .toEqual(expected);
      expect.soft(await timelines(restarted)).toEqual(beforeRestart);
      expect.soft(await timelines(reader)).toEqual(beforeRestart);
      const download = await restarted.cases.downloadAttachmentForReview(
        caseId,
        file.attachmentId,
      );
      expect(download.fileContent).toEqual(bytes);
      const link = await restarted.cases.getAttachmentReadUrl(
        fleetId,
        caseId,
        file.attachmentId,
      );
      const params = new URL(link.downloadUrl, "https://test.invalid")
        .searchParams;
      const fleetDownload =
        await restarted.cases.verifyAndGetAttachmentForDownload(
          fleetId,
          caseId,
          file.attachmentId,
          Number(params.get("expiresAt")),
          params.get("sig")!,
        );
      expect(fleetDownload.fileContent).toEqual(bytes);

      const code =
        kind === "incident" ? "IDEMPOTENCY_CONFLICT" : "IDEMPOTENCY_KEY_REUSED";
      await expect(
        submit(restarted, { ...command, content: "Changed reply" }),
      ).rejects.toMatchObject({ code });
      await expect(
        submit(reader, { ...command, content: "Changed reply" }),
      ).rejects.toMatchObject({ code });
      await expect(
        submit(reader, { ...command, attachmentIds: [other.attachmentId] }),
      ).rejects.toMatchObject({ code });
      expect(await timelines(reader)).toEqual(beforeRestart);
      if (kind !== "incident") {
        const notes = (await reader.repo.getTimelineForOps(caseId)).filter(
          (entry) => entry.action === "case_note_added",
        );
        expect(notes).toHaveLength(2);
        expect(
          notes.find((entry) => entry.entryId === original.ops[0]!.entryId),
        ).toMatchObject({
          createdAt: first.repliedAt,
          fleetReplyAttachments: first.attachments,
        });
      }
      const another = await submit(restarted, {
        ...command,
        idempotencyKey: randomUUID(),
      });
      expect(another.deduplicated).toBe(false);
      expect(another.replyId).not.toBe(first.replyId);
      const final = await timelines(reader);
      expect(final.ops).toHaveLength(3);
      expect(final.fleet).toHaveLength(3);
    } finally {
      try {
        if (kind === "incident") {
          await reader.db.query(
            "DELETE FROM ops.phase1_incident_timelines WHERE incident_id = $1",
            [caseId],
          );
          await reader.db.query(
            "DELETE FROM ops.phase1_incidents WHERE incident_id = $1",
            [caseId],
          );
        } else {
          await reader.db.query(
            "DELETE FROM crm.phase1_complaint_pending_commits WHERE case_no = $1",
            [caseId],
          );
          await reader.db.query(
            "DELETE FROM crm.phase1_complaint_timelines WHERE case_no = $1",
            [caseId],
          );
          await reader.db.query(
            "DELETE FROM crm.phase1_complaint_cases WHERE case_no = $1",
            [caseId],
          );
        }
      } finally {
        await Promise.all([...databases].map((db) => db.onModuleDestroy()));
      }
    }
  },
);
