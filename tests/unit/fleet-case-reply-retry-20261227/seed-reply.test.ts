import { expect, it } from "vitest";
import { AuditNotificationService } from "../../../apps/api/src/modules/audit-notification/audit-notification.service";
import { ComplaintService } from "../../../apps/api/src/modules/complaint/complaint.service";
import { FleetPartnerCaseService } from "../../../apps/api/src/modules/fleet-partner/fleet-partner-case.service";
import { fleetStorageFixture } from "../helpers/fleet-document-fixture";

it("keeps one local timeline ID on retry when CRM has no matching Fleet seed case", async () => {
  const crm = new ComplaintService(new AuditNotificationService());
  const cases = new FleetPartnerCaseService(
    crm,
    undefined,
    undefined,
    fleetStorageFixture().storage,
  );
  const submit = () =>
    cases.submitReply("METRO_FLEET", "cmp_0908", "manager", {
      content: "Driver contacted",
      idempotencyKey: "contact-driver",
    });

  const first = await submit();
  expect(await submit()).toEqual({ ...first, deduplicated: true });
  const timeline = await cases.getCaseTimeline("METRO_FLEET", first.caseId);
  expect(timeline.filter((entry) => entry.body === first.content)).toEqual([
    expect.objectContaining({
      entryId: `tl-${first.replyId}`,
      actorRealm: "tenant",
      at: first.repliedAt,
    }),
  ]);
});
