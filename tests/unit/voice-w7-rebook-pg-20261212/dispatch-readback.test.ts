import { expect, it } from "vitest";
import { dispatchSnapshot } from "../../integration/voice-customer-service/w7-rebook/assigned-taxi";

// Only the SELECT result is synthetic. Exercise the hosted assertion without PG.
function released(version: number) {
  const rows = ["driver", "vehicle"].map((resource_type) => ({
    assignment_id: "assignment",
    assignment: "cancelled",
    task: "cancelled",
    resource_type,
    reservation: "released",
    version: resource_type === "driver" ? version : 2,
  }));
  const h = {
    read: () => ({ query: async () => ({ rows }) }),
  } as unknown as Parameters<typeof dispatchSnapshot>[0];
  return dispatchSnapshot(h, "assignment", true);
}

it("requires a single release of each pending dispatch reservation", async () => {
  await expect(released(2)).resolves.toHaveLength(2);
  await expect(released(3)).rejects.toThrow();
  await expect(released(1)).rejects.toThrow();
});
