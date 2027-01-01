/**
 * VOICE-LOCATION-SELECT-GUIDANCE-20261216.
 *
 * A searched location is never auto-selected: `resolve_location` in
 * `mode: "search"` or `"refine"` only returns candidates. A real call
 * (hosted run 49696507468) showed the model calling `prepare_booking`
 * straight off a search result instead of first calling
 * `mode: "select"`, which the backend correctly rejected
 * (`LOCATION_AMBIGUOUS`) -- but nothing in the tool contract told the
 * model that select step existed. These tests pin the fixed-text
 * guidance added to the shared contract (`packages/contracts/src/
 * voice-agent-tools.ts`) so both native providers see it without a
 * schema/behavior change.
 */
import { describe, expect, it } from "vitest";
import {
  parseVoiceProviderToolCall,
  VOICE_AGENT_TOOL_REGISTRY,
} from "../../../packages/contracts/src/voice-agent-tools";
import { fixture as rebookFixture } from "../voice-w7-rebook-preflight-20261212/fixture";

describe("resolve_location tool description teaches the select step", () => {
  const description = VOICE_AGENT_TOOL_REGISTRY.resolve_location.description;

  it("distinguishes the booking task from the location task in the tool and both reference fields", () => {
    const props = VOICE_AGENT_TOOL_REGISTRY.resolve_location
      .parametersJsonSchema.properties as Record<
      string,
      { description: string }
    >;
    for (const text of [description, props.task_ref!.description]) {
      expect(text).toContain("task_ref is optional for search");
      expect(text).toContain("Omit task_ref for refine and select");
    }
    for (const text of [description, props.location_task_ref!.description]) {
      expect(text).toContain(
        "location_task_ref is required for refine and select",
      );
      expect(text).toContain("Omit location_task_ref for search");
    }
    expect(props.task_ref!.description).toContain(
      "other stop of the same trip",
    );
  });

  it("never implies search/refine already resolved a location_ref", () => {
    expect(description).toMatch(/never (set|invent)/i);
  });

  it("states how to obtain location_ref via mode=select with location_task_ref, expected_resolution_version and candidate_ref", () => {
    expect(description).toMatch(/mode=select/);
    expect(description).toMatch(/location_task_ref/);
    expect(description).toMatch(/expected_resolution_version/);
    expect(description).toMatch(/resolution_version/);
    expect(description).toMatch(/candidate_ref/);
  });

  it("tells the model when to ask the caller first vs. select directly", () => {
    expect(description).toMatch(/zero or more than one/i);
    expect(description).toMatch(/exactly one/i);
  });
});

describe("prepare_booking / prepare_booking_change teach what pickup/dropoff_location_ref must be", () => {
  it("distinguishes fresh stops, an existing draft and a requested vehicle replacement", () => {
    const props = VOICE_AGENT_TOOL_REGISTRY.prepare_booking.parametersJsonSchema
      .properties as { task_ref: { description: string } };
    const rule = props.task_ref.description;
    expect(rule).toMatch(
      /new booking, omit task_ref unless both selected stops share/,
    );
    expect(rule).toContain("draft's prepare_booking task_ref");
    expect(rule).toContain(
      "task_ref returned by prepare_booking_change with requires_rebooking=true",
    );
    const bad = parseVoiceProviderToolCall("prepare_booking", {
      task_ref: "private-".repeat(21),
      pickup_location_ref: "private-pickup",
      dropoff_location_ref: "private-dropoff",
      passenger_count: 1,
      timing: { mode: "on_demand" },
    });
    if (bad.success) throw new Error("accepted an oversized task_ref");
    expect(bad.feedback?.error_message).toContain(rule);
    expect(JSON.stringify(bad.feedback)).not.toContain("private-");
  });

  it("requires the authorized change request before a replacement preview can use its task_ref", async () => {
    // Real domain ports and qualification, with the existing offline storage
    // and order doubles. A syntactically valid handle alone grants no access.
    const h = rebookFixture();
    const original = await h.run("get_booking", { booking_ref: "original" });
    const task_ref = original.data.replacement_task_ref;
    expect(task_ref).toEqual(expect.any(String));
    const refusal = {
      outcome: "rejected",
      error_code: "RESOURCE_NOT_ACCESSIBLE",
    };
    expect(await h.preview(task_ref)).toMatchObject(refusal);
    const request = await h.run("prepare_booking_change", {
      booking_ref: "original",
      task_ref,
      changes: { passenger_count: 3, timing: { mode: "on_demand" } },
    });
    expect(request).toMatchObject({
      outcome: "ok",
      data: { requires_rebooking: true, task_ref },
    });
    expect(await h.preview(`${task_ref}-other`)).toMatchObject(refusal);
    const orderIds = h.authorized.splice(0);
    expect(await h.preview(task_ref)).toMatchObject(refusal);
    expect(h.proposals.size).toBe(0);
    h.authorized.push(...orderIds);
    expect(await h.preview(request.data.task_ref)).toMatchObject({
      outcome: "ok",
      data: { task_ref, proposal_ref: expect.any(String) },
    });
    expect(h.create).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it("prepare_booking's declared parameters say location_ref must come from a successful select", () => {
    const props = VOICE_AGENT_TOOL_REGISTRY.prepare_booking.parametersJsonSchema
      .properties as Record<string, { description?: string }>;
    for (const field of ["pickup_location_ref", "dropoff_location_ref"]) {
      expect(props[field]?.description).toMatch(
        /location_ref returned by a successful resolve_location select call/,
      );
      expect(props[field]?.description).toMatch(/candidate_ref/);
      expect(props[field]?.description).toMatch(/location_task_ref/);
    }
  });

  it("prepare_booking_change's changes.pickup/dropoff_location_ref carry the same rule", () => {
    const changes = VOICE_AGENT_TOOL_REGISTRY.prepare_booking_change
      .parametersJsonSchema.properties as {
      changes: { properties: Record<string, { description?: string }> };
    };
    for (const field of ["pickup_location_ref", "dropoff_location_ref"]) {
      expect(changes.changes.properties[field]?.description).toMatch(
        /location_ref returned by a successful resolve_location select call/,
      );
    }
  });
});

describe("local argument-validation guidance repeats the same rule for a blank location_ref", () => {
  it("prepare_booking: a blank pickup_location_ref gets select-step guidance, not a raw Zod issue", () => {
    const parsed = parseVoiceProviderToolCall("prepare_booking", {
      pickup_location_ref: "",
      dropoff_location_ref: "locref_2",
      timing: { mode: "on_demand" },
      passenger_count: 1,
    });
    expect(parsed.success).toBe(false);
    if (parsed.success) throw new Error("expected parse failure");
    expect(parsed.feedback?.error_code).toBe("INVALID_TOOL_ARGUMENTS");
    expect(parsed.feedback?.error_message).toMatch(
      /location_ref returned by a successful resolve_location select call/,
    );
    expect(parsed.feedback?.error_message).not.toMatch(/Zod|issue/i);
  });

  it("prepare_booking_change: a blank changes.pickup_location_ref gets the same guidance", () => {
    const parsed = parseVoiceProviderToolCall("prepare_booking_change", {
      booking_ref: "bk_1",
      changes: { pickup_location_ref: "" },
    });
    expect(parsed.success).toBe(false);
    if (parsed.success) throw new Error("expected parse failure");
    expect(parsed.feedback?.error_message).toMatch(
      /location_ref returned by a successful resolve_location select call/,
    );
  });
});
