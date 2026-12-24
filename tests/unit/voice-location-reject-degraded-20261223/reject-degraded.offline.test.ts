/**
 * VOICE-LOCATION-REJECT-DEGRADED-20261223, without a database, so the hosted
 * unit gate runs it on every candidate. See offline-call.ts for what is real.
 *
 * "timeout" cancels the turn while the provider is still working, as the
 * gateway does at its deadline. The provider then answers after all.
 */
import { describe, expect, it } from "vitest";
import type { VoiceToolExecutionResult } from "@drts/contracts";
import { InMemoryVoiceLocationRevisionRepository } from "../../../apps/api/src/modules/geo/voice-location-revision.repository";
import { VoiceLocationService } from "../../../apps/api/src/modules/geo/voice-location.service";
import {
  P1,
  P2,
  refOf,
  startCall,
  stepOf,
  type Found,
  type Outage,
} from "./offline-call";

const OUTAGES: Outage[] = ["unhealthy", "degraded", "throws", "timeout"];
type Call = ReturnType<typeof startCall>;

async function searchBoth(c: Call) {
  return {
    pickup: await c.search("pickup"),
    dropoff: await c.search("dropoff"),
  };
}

/** The list as it stands after an edit moved its version. */
const at = (c: Call, found: Found): Found => ({
  ...found,
  resolution_version: c.rows.get(found.location_task_ref)!.resolutionVersion,
});

/** Nothing was selected or proposed, and geo was not asked. */
async function refused(c: Call, act: () => Promise<VoiceToolExecutionResult>) {
  const before = structuredClone([...c.rows]);
  const resolved = c.geo.resolved;
  const result = await act();
  expect(result.outcome, JSON.stringify(result)).toBe("rejected");
  expect([...c.rows]).toEqual(before);
  expect(c.geo.resolved).toBe(resolved);
  expect(c.proposals).toHaveLength(0);
  return result;
}

describe.each(OUTAGES)("a place turned down while geo is %s", (outage) => {
  it.each([
    ["candidate_ref", (f: Found) => refOf(f)],
    ["location_task_ref", (f: Found) => f.location_task_ref],
    ["task_ref", (f: Found) => f.task_ref],
  ])("is not booked through its old %s", async (_label, ref) => {
    const c = startCall();
    const { pickup, dropoff } = await searchBoth(c);
    await c.rejectDuring(outage, "pickup", pickup);
    const result = await refused(c, () => c.book(ref(pickup), refOf(dropoff)));
    expect(stepOf(result, "pickup")).toMatchObject({
      status: "details_required",
      next_call: {
        args: {
          mode: "refine",
          location_task_ref: pickup.location_task_ref,
          expected_resolution_version: 2,
        },
      },
    });
  });

  it("is not booked as the dropoff either", async () => {
    const c = startCall();
    const { pickup, dropoff } = await searchBoth(c);
    await c.rejectDuring(outage, "dropoff", dropoff);
    await refused(c, () => c.book(refOf(pickup), refOf(dropoff)));
  });

  it.each([
    ["a new search", false],
    ["a new search on the same task", true],
  ])("is not booked when %s finds it again", async (_label, sameTask) => {
    const c = startCall();
    const { pickup, dropoff } = await searchBoth(c);
    await c.rejectDuring(outage, "pickup", pickup);
    const again = await c.search(
      "pickup",
      sameTask ? pickup.task_ref : undefined,
    );
    expect(again.candidates).toHaveLength(1);
    const result = await refused(c, () => c.book(refOf(again), refOf(dropoff)));
    expect(stepOf(result, "pickup")).toMatchObject({
      status: "caller_confirmation_required",
      fill: ["candidate_ref"],
    });
  });

  it("stays out of the results once geo is back, and the call goes on", async () => {
    const c = startCall();
    const { pickup, dropoff } = await searchBoth(c);
    await c.rejectDuring(outage, "pickup", pickup);
    c.answers.pickup = [P1, P2];
    const refined = await c.locate({
      mode: "refine",
      field: "pickup",
      location_task_ref: pickup.location_task_ref,
      expected_resolution_version: 2,
      description: "上車在診所",
      clue_updates: [{ op: "set", field: "landmark", value: "診所" }],
    });
    expect(refined.outcome, JSON.stringify(refined)).toBe("needs_input");
    const found = refined.data as unknown as Found;
    expect(found.candidates.map((x) => x.label)).toEqual(["測試地點P2"]);
    const booked = await c.book(refOf(found), refOf(dropoff));
    expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
    expect(booked.data.authoritative_readback).toContain(
      "上車地點 測試市測試路P2號",
    );
  });

  it("can still be chosen by an explicit select", async () => {
    const c = startCall();
    const { pickup, dropoff } = await searchBoth(c);
    await c.rejectDuring(outage, "pickup", pickup);

    // A select sent before the rejection was known does not undo it.
    expect(await c.select("pickup", pickup)).toMatchObject({
      outcome: "rejected",
      error_code: "ORDER_VERSION_CHANGED",
    });
    await refused(c, () => c.book(refOf(pickup), refOf(dropoff)));

    const chosen = await c.select("pickup", at(c, pickup));
    expect(chosen.outcome, JSON.stringify(chosen)).toBe("ok");
    const row = c.rows.get(pickup.location_task_ref)!;
    expect(row.rejectedCandidateRefs).not.toContain(refOf(pickup));
    expect(row.rejectedCandidateRefs).not.toContain("place:stable-P1");
    const booked = await c.book(
      String(chosen.data.location_ref),
      refOf(dropoff),
    );
    expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
  });

  it("can still be the other stop", async () => {
    const c = startCall();
    c.answers.dropoff = [P1];
    const { pickup, dropoff } = await searchBoth(c);
    await c.rejectDuring(outage, "pickup", pickup);
    c.answers.pickup = [P2];
    const other = await c.search("pickup");
    const booked = await c.book(refOf(other), refOf(dropoff));
    expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
    expect(booked.data.authoritative_readback).toContain(
      "上車地點 測試市測試路P2號，下車地點 測試市測試路P1號",
    );
  });

  it("loses the selection and the proposal it already had", async () => {
    const c = startCall();
    const { pickup, dropoff } = await searchBoth(c);
    const chosen = await c.select("pickup", pickup);
    const booked = await c.locate({
      mode: "select",
      field: "dropoff",
      location_task_ref: dropoff.location_task_ref,
      expected_resolution_version: 1,
      candidate_ref: refOf(dropoff),
    });
    const pickupRef = String(chosen.data.location_ref);
    const dropoffRef = String(booked.data.location_ref);
    await c.rejectDuring(outage, "pickup", at(c, pickup));
    expect(c.rows.get(pickup.location_task_ref)).toMatchObject({
      resolutionVersion: 3,
      selectedCandidateRef: null,
      locationRef: null,
      resolvedLocation: null,
      pickupPlan: null,
      operationalStatus: "not_checked",
    });
    await refused(c, () => c.book(pickupRef, dropoffRef));
  });
});

describe.each(["unhealthy", "degraded", "throws"] as const)(
  "the answer while geo is %s",
  (outage) => {
    it("says where to continue", async () => {
      const c = startCall();
      const { pickup } = await searchBoth(c);
      c.geo.outage = outage;
      const answer = await c.reject("pickup", pickup);
      expect(answer).toMatchObject({
        outcome: "unavailable",
        data: {
          operational_status: "unknown",
          task_ref: pickup.task_ref,
          location_task_ref: pickup.location_task_ref,
          field: "pickup",
          resolution_version: 2,
          candidates: [],
        },
      });
      // The media worker ends the call on CAPABILITY_UNAVAILABLE.
      expect(answer).not.toHaveProperty("error_code");
      expect(JSON.stringify(answer)).not.toContain("synthetic outage");
      // Still down, and the caller turns down nothing new.
      expect(
        await c.reject("pickup", at(c, pickup), undefined, {
          expected_resolution_version: 1,
        }),
      ).toMatchObject({
        outcome: "rejected",
        error_code: "ORDER_VERSION_CHANGED",
        data: { resolution_version: 2 },
      });
    });

    it("offers what the caller did not turn down, and books it only when selected", async () => {
      const c = startCall();
      c.answers.pickup = [P1, P2];
      const { pickup, dropoff } = await searchBoth(c);
      const answer = (await c.rejectDuring(
        outage,
        "pickup",
        pickup,
      )) as VoiceToolExecutionResult;
      expect(answer.data.candidates).toMatchObject([
        { candidate_ref: refOf(pickup, 1) },
      ]);
      const result = await refused(c, () =>
        c.book(pickup.location_task_ref, refOf(dropoff)),
      );
      const chosen = await c.locate(stepOf(result, "pickup").next_call.args);
      expect(chosen.outcome, JSON.stringify(chosen)).toBe("ok");
      const booked = await c.book(
        String(chosen.data.location_ref),
        refOf(dropoff),
      );
      expect(booked.data.authoritative_readback).toContain("測試路P2號");
    });

    it("records nothing for a refine that is not valid", async () => {
      const c = startCall();
      const { pickup, dropoff } = await searchBoth(c);
      c.geo.outage = outage;
      const before = structuredClone([...c.rows]);
      const searches = c.geo.searches;
      for (const [over, code] of [
        [{ expected_resolution_version: 9 }, "ORDER_VERSION_CHANGED"],
        [{ field: "dropoff" }, "RESOURCE_NOT_ACCESSIBLE"],
        [{ location_task_ref: "loc_other" }, "RESOURCE_NOT_ACCESSIBLE"],
        [
          { reject_candidate_refs: [refOf(pickup), refOf(dropoff)] },
          "RESOURCE_NOT_ACCESSIBLE",
        ],
        [
          { clue_updates: [{ op: "remove", clue_ref: "clue_other" }] },
          "RESOURCE_NOT_ACCESSIBLE",
        ],
      ] as const)
        expect(await c.reject("pickup", pickup, undefined, over)).toMatchObject(
          { outcome: "rejected", error_code: code },
        );
      expect([...c.rows]).toEqual(before);
      expect(c.geo.searches).toBe(searches);
    });
  },
);

describe("while geo answers", () => {
  it("a rejection advances the version once, so the worker keeps the stop", async () => {
    const c = startCall();
    c.answers.pickup = [P1, P2];
    const { pickup, dropoff } = await searchBoth(c);
    const refined = await c.reject("pickup", pickup);
    expect(refined).toMatchObject({
      outcome: "needs_input",
      data: { resolution_version: 2, candidates: [{ label: "測試地點P2" }] },
    });
    const found = refined.data as unknown as Found;
    expect(c.rows.get(pickup.location_task_ref)!.resolutionVersion).toBe(2);
    expect(c.afterReconnect(pickup)).toMatchObject({ resolution_version: 2 });
    const chosen = await c.select("pickup", found);
    expect(c.afterReconnect(pickup)).toMatchObject({
      resolution_version: 3,
      location_ref: chosen.data.location_ref,
    });
    const booked = await c.book(
      String(chosen.data.location_ref),
      refOf(dropoff),
    );
    expect(booked.outcome, JSON.stringify(booked)).toBe("ok");
  });

  it("another edit during the search wins, and the rejection stays", async () => {
    const c = startCall();
    const { pickup } = await searchBoth(c);
    c.geo.outage = "timeout";
    const late = c.reject("pickup", pickup).catch((error: Error) => error);
    await expect(late).resolves.toBeInstanceOf(Error);
    c.geo.outage = undefined;
    const chosen = await c.select("pickup", at(c, pickup));
    expect(chosen.outcome).toBe("ok");
    const before = structuredClone([...c.rows]);
    c.geo.answerLate();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect([...c.rows]).toEqual(before);
  });

  it("the server never chooses a place turned down while it was asking geo", async () => {
    const c = startCall();
    const older = await c.search("pickup");
    const { pickup, dropoff } = await searchBoth(c);
    c.geo.duringResolve = async () => {
      await c.rejectDuring("degraded", "pickup", older);
    };
    const result = await c.book(refOf(pickup), refOf(dropoff));
    expect(result.outcome, JSON.stringify(result)).toBe("rejected");
    expect(c.proposals).toHaveLength(0);
    expect(c.rows.get(pickup.location_task_ref)).toMatchObject({
      selectedCandidateRef: null,
      locationRef: null,
    });
  });

  it("asks again before booking a place that was turned down, chosen, and searched anew", async () => {
    const c = startCall();
    const { pickup, dropoff } = await searchBoth(c);
    await c.rejectDuring("degraded", "pickup", pickup);
    expect((await c.select("pickup", at(c, pickup))).outcome).toBe("ok");
    const again = await c.search("pickup");
    const result = await refused(c, () => c.book(refOf(again), refOf(dropoff)));
    expect(stepOf(result, "pickup").status).toBe(
      "caller_confirmation_required",
    );
  });

  it("a refine that turns nothing down still writes nothing when geo fails", async () => {
    const c = startCall();
    const { pickup } = await searchBoth(c);
    const before = structuredClone([...c.rows]);
    c.geo.outage = "degraded";
    const result = await c.reject("pickup", pickup, undefined, {
      reject_candidate_refs: undefined,
      clue_updates: [{ op: "set", field: "landmark", value: "診所" }],
    });
    expect(result.outcome).toBe("unavailable");
    expect([...c.rows]).toEqual(before);
  });

  it("a select the server makes never lifts a rejection", async () => {
    const store = new InMemoryVoiceLocationRevisionRepository();
    const service = new VoiceLocationService(startCall().provider);
    const list = {
      locationTaskRef: "loc_1",
      voiceSessionId: "call-1",
      taskRef: "task_1",
      field: "pickup" as const,
      resolutionState: "candidates",
      currentClues: [],
      rejectedCandidateRefs: ["cand_1", "place:stable-P1"],
      candidates: [{ ...P1, candidate_ref: "cand_1", label: P1.displayName }],
      selectedCandidateRef: null,
      locationRef: null,
      locationKind: null,
      resolvedLocation: null,
      pickupPlan: null,
      operationalStatus: "not_checked",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    await store.upsertLocationTask(list);
    const select = (version: number, completesMissedSelect: boolean) =>
      service.executeConversationalResolve({
        voiceSessionId: "call-1",
        input: {
          mode: "select",
          field: "pickup",
          location_task_ref: "loc_1",
          expected_resolution_version: version,
          candidate_ref: "cand_1",
        },
        store,
        completesMissedSelect,
      });
    const rejections = async () =>
      (await store.findLocationTaskByRef("loc_1"))!.rejectedCandidateRefs;
    await select(1, true);
    expect(await rejections()).toEqual(list.rejectedCandidateRefs);
    await select(2, false);
    expect(await rejections()).toEqual([]);
  });
});
