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

describe("resolve_location tool description teaches the select step", () => {
  const description = VOICE_AGENT_TOOL_REGISTRY.resolve_location.description;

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
