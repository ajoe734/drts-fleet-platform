import { expect, it, vi } from "vitest";
import { ApiRequestError } from "../../../apps/api/src/common/api-envelope";
import { FleetPartnerRepository } from "../../../apps/api/src/modules/fleet-partner/fleet-partner.repository";
import { FleetPartnerService } from "../../../apps/api/src/modules/fleet-partner/fleet-partner.service";
import { SupplyReviewService } from "../../../apps/api/src/modules/fleet-partner/supply-review.service";

// Use the real lazy reads with a repository boundary that can change outside this instance.
function setup() {
  const repo = new FleetPartnerRepository();
  vi.spyOn(repo, "isEnabled").mockReturnValue(true);
  const fleet = new FleetPartnerService(
    undefined!,
    undefined!,
    undefined!,
    repo,
  );
  const review = new SupplyReviewService(
    undefined,
    undefined,
    undefined,
    fleet,
  );
  const partner = {
    ...fleet.getCachedFleetPartner("fleet-demo-001"),
    displayName: "同名車行",
  };
  const list = vi
    .spyOn(repo, "loadFleetPartners")
    .mockImplementation(async () => [{ ...partner }]);
  const find = vi
    .spyOn(repo, "findFleetPartnerById")
    .mockImplementation(async (id) =>
      id === partner.fleetPartnerId ? { ...partner } : null,
    );
  return { review, list, find, partner };
}

it("refreshes the submission's fleet name and active flag in the queue and both detail shapes", async () => {
  const { review, list, find, partner } = setup();
  for (const [displayName, active] of [
    ["同名車行", true],
    ["更名車行", true],
    ["更名車行", false],
  ] as const) {
    Object.assign(partner, { displayName, active });
    const expected = {
      submissionId: "sub_s38",
      status: "submitted",
      fleetPartnerId: partner.fleetPartnerId,
      fleetPartnerName: displayName,
      fleetPartnerActive: active,
    };
    const queue = await review.listSubmissions();
    expect(
      queue.find((s) => s.submissionId === expected.submissionId),
    ).toMatchObject(expected);
    const detail = await review.getSubmission(expected.submissionId);
    expect(detail).toMatchObject({ ...expected, submission: expected });
    expect(detail.submission).not.toHaveProperty("contactPhone");
  }
  expect(list).toHaveBeenCalledTimes(3);
  expect(find).toHaveBeenCalledTimes(3);
});

it("keeps the missing fleet ID visible even for a previously hard-coded demo ID", async () => {
  const { review } = setup();
  const expected = {
    submissionId: "sub_t02",
    fleetPartnerId: "fleet-demo-002",
    fleetPartnerName: "車行 (fleet-demo-002)",
    fleetPartnerActive: null,
  };
  const queue = await review.listSubmissions();
  expect(
    queue.find((s) => s.submissionId === expected.submissionId),
  ).toMatchObject(expected);
  expect(await review.getSubmission(expected.submissionId)).toMatchObject({
    ...expected,
    submission: expected,
  });
});

it("propagates a master outage rather than presenting it as a missing fleet", async () => {
  const { review, list, find } = setup();
  const unavailable = new ApiRequestError(503, "UNAVAILABLE", "Try again");
  list.mockRejectedValueOnce(unavailable);
  find.mockRejectedValueOnce(unavailable);
  await expect(review.listSubmissions()).rejects.toBe(unavailable);
  await expect(review.getSubmission("sub_s38")).rejects.toBe(unavailable);
});
