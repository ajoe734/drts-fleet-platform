import { describe, expect, it } from "vitest";
import {
  buildProviderToolCatalog,
  parseVoiceProviderToolCall,
  voiceAgentToolCallSchema,
  voiceAgentToolArgsSchemas,
  VOICE_AGENT_TOOL_REGISTRY,
  type VoiceAgentToolName,
} from "../../../packages/contracts/src/voice-agent-tools";

type Args = Record<string, unknown>;
type Schema = {
  type?: string;
  enum?: string[];
  description?: string;
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean;
  items?: Schema;
};

const catalog = buildProviderToolCatalog();
const keywords = [
  "type",
  "properties",
  "items",
  "required",
  "enum",
  "additionalProperties",
  "description",
];

// Read the declaration as a client would. No production mode table, Zod
// introspection or provider parser supplies these examples or their bounds.
function fields(schema: Schema, variant: number) {
  const props = schema.properties!;
  const tag = ["mode", "op", "kind"].find((key) => props[key]?.enum);
  const options = tag && props[tag]!.enum;
  const mode = options ? options[variant % options.length] : undefined;
  let required = schema.required ?? [];
  let allowed = Object.keys(props);
  if (tag && mode) {
    const guide = props[tag]!.description!;
    if (mode === "create" || mode === "append") {
      expect(guide).toContain("append requires case_ref");
      if (mode === "append") required = [...required, "case_ref"];
    } else {
      const clause = guide.split(`${mode} required `)[1];
      expect(clause, guide).toBeDefined();
      const [common, optional] = clause!.split(". ");
      required = common!.replace(/\.$/, "").split(", ");
      allowed = [...required];
      if (optional?.startsWith("Optional "))
        allowed.push(...optional.slice(9).replace(/\.$/, "").split(", "));
      for (const key of schema.required ?? []) expect(required).toContain(key);
    }
  }
  return { tag, mode, allowed, required };
}

function example(schema: Schema, variant: number): unknown {
  if (schema.type === "object") {
    const { tag, mode, allowed } = fields(schema, variant);
    return Object.fromEntries(
      allowed.map((key) => [
        key,
        key === tag ? mode : example(schema.properties![key]!, variant),
      ]),
    );
  }
  if (schema.type === "array") return [example(schema.items!, variant)];
  if (schema.type === "integer") return 1;
  if (schema.description?.includes("required offset"))
    return "2026-12-17T09:20+08:00";
  if (schema.description?.includes("ASCII digits")) return "+12345678";
  return schema.enum?.[0] ?? "x";
}

type Check = (value: unknown, valid: boolean, reason: string) => void;

// Mutate a single leaf and re-submit the entire real call, including its
// ancestors. Cases with cross-field dependencies have separate probes below.
function probe(schema: Schema, value: unknown, variant: number, check: Check) {
  for (const key of Object.keys(schema)) expect(keywords).toContain(key);
  check(null, false, "active null");
  if (schema.type === "object") {
    expect(schema.additionalProperties).toBe(false);
    const args = value as Args;
    const { tag, allowed, required } = fields(schema, variant);
    check({ ...args, unknown_key: "" }, false, "unknown key");
    for (const [key, child] of Object.entries(schema.properties!)) {
      if (!allowed.includes(key)) {
        check(
          { ...args, [key]: example(child, variant) },
          false,
          `inactive ${key}`,
        );
        continue;
      }
      const omitted = { ...args };
      delete omitted[key];
      check(omitted, !required.includes(key), `omit ${key}`);
      const replace: Check = (next, valid, reason) =>
        check({ ...args, [key]: next }, valid, `${key} ${reason}`);
      if (key === tag || (tag === "op" && key === "field")) {
        expect(child.type).toBe("string");
        for (const keyword of Object.keys(child))
          expect(keywords).toContain(keyword);
        replace("invalid", false, "unknown discriminator/field");
      } else {
        probe(child, args[key], variant, replace);
      }
    }
    return;
  }
  if (schema.enum) {
    for (const choice of schema.enum) check(choice, true, choice);
    check("invalid", false, "unknown enum");
    return;
  }
  const text = schema.description!;
  if (text.includes("required offset")) {
    expect(text).toMatch(
      /YYYY-MM-DDTHH:mm.*:ss.*fractional.*Z.*±HH:mm.*±HHmm.*\+08:00/,
    );
    for (const date of [
      "2024-02-29T00:00Z",
      "2026-12-17T09:20:01.5-0500",
      "2026-12-17T09:20:01+08:00",
    ])
      check(date, true, date);
    for (const date of [
      "2025-02-29T09:20Z",
      "2026-12-17T09:20",
      "2026-12-17T24:00Z",
      "2026-12-17T09:20+08",
    ])
      check(date, false, date);
    return;
  }
  if (text.includes("ASCII digits")) {
    expect(text).toContain("optional + followed by 8-15");
    for (const phone of ["12345678", " +123456789012345 "])
      check(phone, true, "phone");
    for (const phone of ["1234567", "1234567890123456", "1234-5678"])
      check(phone, false, "phone");
    return;
  }
  if (!schema.type) {
    expect(text).toContain("For relation");
    return;
  }
  const bounds = /^(\d+)-(\d+)/.exec(text);
  expect(bounds, text).not.toBeNull();
  const min = Number(bounds![1]);
  const max = Number(bounds![2]);
  if (schema.type === "array") {
    const item = (value as unknown[])[0];
    probe(schema.items!, item, variant, (next, valid, reason) =>
      check([next], valid, reason),
    );
    check([], min === 0, "empty array");
    check(Array(max).fill(item), true, "max items");
    check(Array(max + 1).fill(item), false, "over max items");
  } else if (schema.type === "integer") {
    for (const n of [min, max]) check(n, true, "bound");
    for (const n of [min - 1, max + 1, 1.5, "1"]) check(n, false, "integer");
  } else {
    expect(schema.type).toBe("string");
    expect(text).toContain("UTF-16 units after trimming");
    check(" ", false, "blank");
    check("x".repeat(min - 1), false, "short");
    check("x".repeat(min), true, "min");
    check(` ${"x".repeat(max)} `, true, "trim/max");
    check("x".repeat(max + 1), false, "long");
  }
}

function verify(
  name: VoiceAgentToolName,
  schema: Schema,
  validator = VOICE_AGENT_TOOL_REGISTRY[name].argSchema,
) {
  const check: Check = (args, valid, reason) => {
    expect(validator.safeParse(args).success, reason).toBe(valid);
    expect(
      voiceAgentToolCallSchema.safeParse({ name, args }).success,
      reason,
    ).toBe(valid);
  };
  // Three location modes, two timing/target/update variants (exercise set
  // and remove on separate refine passes), and both case modes.
  const count =
    name === "resolve_location"
      ? 5
      : [
            "prepare_booking",
            "prepare_booking_change",
            "begin_identity_verification",
            "prepare_customer_case",
          ].includes(name)
        ? 2
        : 1;
  for (let v = 0; v < count; v++) {
    const sample = example(schema, v);
    check(sample, true, `example ${v}`);
    probe(schema, sample, v, check);
  }
}

describe("model-visible declarations vs strict arguments and full tool calls", () => {
  it.each(catalog)(
    "generates and mutates $name arguments",
    ({ name, parameters }) => {
      verify(name, parameters);
      const parsed = parseVoiceProviderToolCall(name, {
        "private-key": "private-value",
        mode: "private-mode",
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.feedback?.tool).toBe(name);
        expect(parsed.feedback?.error_message).not.toMatch(
          /private-|correlation_ref|call_id/,
        );
        expect(parsed.feedback!.error_message.length).toBeLessThan(1000);
      }
    },
  );

  it("detects one-sided changes to requiredness and numeric limits", () => {
    const schema: Schema = structuredClone(
      VOICE_AGENT_TOOL_REGISTRY.prepare_booking.parametersJsonSchema,
    );
    schema.required = schema.required!.filter(
      (key) => key !== "passenger_count",
    );
    expect(() => verify("prepare_booking", schema)).toThrow(
      /omit passenger_count/,
    );
    schema.required.push("passenger_count");
    schema.properties!.passenger_count!.description = "1-9.";
    expect(() => verify("prepare_booking", schema)).toThrow(
      /passenger_count bound/,
    );
  });
});

// The converse catches optional fields, enum members and branches added
// only on the validator side, which generation from a catalog cannot see.
type ZodJson = Schema & {
  oneOf?: ZodJson[];
  anyOf?: ZodJson[];
  const?: string;
};
// begin_identity_verification.method intentionally advertises fewer enum
// members than the validator accepts: the validator stays permissive so an
// unsupported/not-yet-connected method still parses and reaches
// handleBeginIdentityVerification's CAPABILITY_UNAVAILABLE business
// response (with available_methods guidance) instead of failing args
// validation outright. See IMPLEMENTED_VERIFICATION_METHODS in
// voice-agent-tools.ts. This is the only path exempted from the strict
// equality below; every other tool/field still requires an exact match.
const INTENTIONAL_PUBLIC_ENUM_NARROWING = new Set([
  "begin_identity_verification.method",
]);

function checkInventory(
  publicField: Schema,
  actual: ZodJson[],
  path: string[] = [],
) {
  const branches = actual.flatMap((node) => node.oneOf ?? node.anyOf ?? [node]);
  const unique = (items: string[]) => [...new Set(items)].sort();
  const types = unique(branches.map((node) => node.type!));
  if (!publicField.type) {
    // clue_updates[].value depends on field. Its description and all
    // concrete value variants are tested against real calls below.
    expect(types).toEqual(["array", "string"]);
    return;
  }
  expect(types).toEqual([publicField.type]);
  const members = branches.flatMap(
    (node) => node.enum ?? (node.const ? [node.const] : []),
  );
  if (INTENTIONAL_PUBLIC_ENUM_NARROWING.has(path.join("."))) {
    expect(unique(members), "enum members (validator superset)").toEqual(
      expect.arrayContaining([...(publicField.enum ?? [])].sort()),
    );
  } else {
    expect(unique(members), "enum members").toEqual(
      [...(publicField.enum ?? [])].sort(),
    );
  }
  if (publicField.type === "array")
    checkInventory(
      publicField.items!,
      branches.map((node) => node.items!),
      [...path, "[]"],
    );
  if (publicField.type !== "object") return;
  const keys = unique(
    branches.flatMap((node) => Object.keys(node.properties!)),
  );
  expect(keys, "declared properties").toEqual(
    Object.keys(publicField.properties!).sort(),
  );
  const required = keys.filter((key) =>
    branches.every((node) => node.required?.includes(key)),
  );
  expect(required).toEqual([...(publicField.required ?? [])].sort());
  for (const key of keys)
    checkInventory(
      publicField.properties![key]!,
      branches.flatMap((node) => node.properties![key] ?? []),
      [...path, key],
    );
}

it.each(catalog)(
  "accounts for every Zod property and enum of $name",
  ({ name, parameters }) => {
    const actual = VOICE_AGENT_TOOL_REGISTRY[
      name
    ].argSchema.toJSONSchema() as ZodJson;
    checkInventory(parameters, [actual], [name]);
  },
);

it("detects validator-only changes without mutating the real registry", () => {
  const schema = VOICE_AGENT_TOOL_REGISTRY.prepare_booking.parametersJsonSchema;
  const booking = voiceAgentToolArgsSchemas.prepare_booking;
  const reduced = booking.extend({
    passenger_count: booking.shape.passenger_count.max(7),
  });
  expect(() => verify("prepare_booking", schema, reduced)).toThrow(
    /passenger_count bound/,
  );
  const extra = booking.extend({ extra: booking.shape.task_ref });
  expect(() =>
    checkInventory(schema, [extra.toJSONSchema() as ZodJson]),
  ).toThrow(/declared properties/);
  const more = booking.extend({
    luggage_size: booking.shape.luggage_size
      .unwrap()
      .or(voiceAgentToolArgsSchemas.respond_to_confirmation.shape.decision)
      .optional(),
  });
  expect(() =>
    checkInventory(schema, [more.toJSONSchema() as ZodJson]),
  ).toThrow(/enum members/);
});

const search = { mode: "search", field: "pickup", description: "place" };
const refine = {
  mode: "refine",
  field: "pickup",
  description: "place",
  expected_resolution_version: 1,
  location_task_ref: "ref",
  clue_updates: [],
};
const select = {
  mode: "select",
  field: "pickup",
  expected_resolution_version: 1,
  location_task_ref: "ref",
  candidate_ref: "candidate",
};
const booking = {
  pickup_location_ref: "a",
  dropoff_location_ref: "b",
  passenger_count: 1,
};
const onDemand = { mode: "on_demand" };

function accepts(name: VoiceAgentToolName, args: Args) {
  return voiceAgentToolCallSchema.safeParse({ name, args }).success;
}

it("requires actual changes, a case lookup key, and a real refinement", () => {
  const params = (name: VoiceAgentToolName) =>
    (VOICE_AGENT_TOOL_REGISTRY[name].parametersJsonSchema as Schema)
      .properties!;
  expect(params("prepare_booking_change").changes!.description).toMatch(
    /at least one/i,
  );
  expect(params("get_customer_case").case_ref!.description).toMatch(
    /at least one of case_ref or hint/i,
  );
  expect(params("resolve_location").mode!.description).toMatch(
    /at least one entry in clue_updates or reject_candidate_refs/,
  );
  expect(
    accepts("prepare_booking_change", { booking_ref: "b", changes: {} }),
  ).toBe(false);
  for (const changes of [
    { timing: onDemand },
    { luggage_count: 0 },
    { required_capabilities: [] },
  ])
    expect(
      accepts("prepare_booking_change", { booking_ref: "b", changes }),
    ).toBe(true);
  expect(accepts("get_customer_case", {})).toBe(false);
  expect(accepts("resolve_location", refine)).toBe(false);
  expect(
    accepts("resolve_location", { ...refine, reject_candidate_refs: ["old"] }),
  ).toBe(true);
  expect(
    accepts("resolve_location", {
      ...refine,
      clue_updates: [{ op: "remove", clue_ref: "old" }],
    }),
  ).toBe(true);
});

it("distinguishes scalar, relation and array updates including the 6 vs 8 road_names limits", () => {
  const spec: Schema =
    VOICE_AGENT_TOOL_REGISTRY.resolve_location.parametersJsonSchema;
  const updates = spec.properties!.clue_updates!.items!.properties!;
  const rule = updates.value!.description!;
  expect(rule).toMatch(
    /locality, landmark or entrance_description.*string.*road_names or mobility_constraints.*1-8 strings.*1-200/,
  );
  const relations = spec.properties!.clues!.properties!.relation!.enum!;
  expect(rule).toContain(relations.join(", "));
  for (const field of updates.field!.enum!) {
    const set = (value: unknown) =>
      accepts("resolve_location", {
        ...refine,
        clue_updates: [{ op: "set", field, value }],
      });
    if (field === "relation") {
      for (const relation of relations) expect(set(relation)).toBe(true);
      expect(set("other")).toBe(false);
    } else {
      const list = ["road_names", "mobility_constraints"].includes(field);
      expect(set(list ? Array(8).fill("x".repeat(200)) : "x".repeat(200))).toBe(
        true,
      );
      for (const item of [" ", "x".repeat(201)])
        expect(set(list ? [item] : item)).toBe(false);
      for (const value of [[], Array(9).fill("x"), list ? "x" : ["x"]])
        expect(set(value)).toBe(false);
    }
  }
});

it.each([[""], [null], [[]]])(
  "only drops known inactive placeholders %# without mutating the input",
  (empty) => {
    const cases: [VoiceAgentToolName, Args, Args][] = [
      [
        "resolve_location",
        {
          ...search,
          location_task_ref: empty,
          candidate_ref: empty,
          clue_updates: empty,
        },
        search,
      ],
      [
        "resolve_location",
        { ...select, description: empty, task_ref: empty },
        select,
      ],
      [
        "resolve_location",
        {
          ...refine,
          task_ref: empty,
          clue_updates: [
            { op: "remove", clue_ref: "a", field: empty, value: empty },
          ],
        },
        { ...refine, clue_updates: [{ op: "remove", clue_ref: "a" }] },
      ],
      [
        "prepare_booking",
        {
          ...booking,
          timing: { ...onDemand, pickup_at: empty, time_zone: empty },
        },
        { ...booking, timing: onDemand },
      ],
      [
        "prepare_booking_change",
        {
          booking_ref: "b",
          changes: { timing: { ...onDemand, time_zone: empty } },
        },
        { booking_ref: "b", changes: { timing: onDemand } },
      ],
      [
        "begin_identity_verification",
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "contact_ref", contact_ref: "r", phone: empty },
        },
        {
          purpose: "booking_access",
          method: "sms_otp",
          target: { kind: "contact_ref", contact_ref: "r" },
        },
      ],
    ];
    for (const [name, args, normalized] of cases) {
      const original = structuredClone(args);
      expect(voiceAgentToolCallSchema.parse({ name, args })).toEqual({
        name,
        args: normalized,
      });
      expect(args).toEqual(original);
      expect(accepts(name, { ...args, unexpected: empty })).toBe(false);
    }
    expect(accepts("resolve_location", { ...search, task_ref: empty })).toBe(
      false,
    );
    for (const args of [select, { ...refine, reject_candidate_refs: ["old"] }])
      expect(
        accepts("resolve_location", { ...args, location_task_ref: empty }),
      ).toBe(false);
    expect(
      accepts("prepare_booking", {
        ...booking,
        timing: onDemand,
        task_ref: empty,
      }),
    ).toBe(false);
    expect(accepts("resolve_location", { ...search, description: empty })).toBe(
      false,
    );
    expect(
      accepts("prepare_booking", {
        ...booking,
        timing: {
          mode: "scheduled",
          pickup_at: empty,
          time_zone: "Asia/Taipei",
        },
      }),
    ).toBe(false);
  },
);

it("never strips populated references or lets a booking task stand in for a location task", () => {
  const task_ref = "task_booking_1";
  const edits = [select, { ...refine, reject_candidate_refs: ["old"] }];
  const name = "resolve_location";
  const lookup = { ...search, task_ref };
  expect(voiceAgentToolCallSchema.parse({ name, args: lookup }).args).toEqual(
    lookup,
  );
  expect(accepts(name, { ...lookup, location_task_ref: "loc_1" })).toBe(false);
  for (const args of edits) {
    for (const value of [task_ref, " ", 0, false, {}, ["ref"]]) {
      const parsed = voiceAgentToolCallSchema.safeParse({
        name,
        args: { ...args, task_ref: value },
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success)
        expect(parsed.error.issues).toContainEqual(
          expect.objectContaining({
            code: "unrecognized_keys",
            keys: ["task_ref"],
          }),
        );
    }
    for (const key of [
      "field",
      "location_task_ref",
      "expected_resolution_version",
    ]) {
      const missing: Args = { ...args };
      delete missing[key];
      expect(accepts(name, missing)).toBe(false);
      expect(accepts(name, { ...missing, task_ref })).toBe(false);
    }
  }
});

it("rejects invented authority, coordinates, content and invalid discriminators", () => {
  for (const extra of [
    { mode: "private-mode", candidate_ref: null },
    { candidate_ref: " " },
    { clues: { lat: 25, lng: 121 } },
    { clues: { lat: null } },
    { location_task_ref: {} },
    { clue_updates: [null] },
    { expected_resolution_version: 0 },
  ])
    expect(accepts("resolve_location", { ...search, ...extra })).toBe(false);
  expect(
    accepts("prepare_booking", {
      ...booking,
      timing: onDemand,
      amount_minor: 0,
    }),
  ).toBe(false);
  expect(
    accepts("respond_to_confirmation", {
      proposal_ref: "p",
      decision: "confirm",
      confirmed: true,
    }),
  ).toBe(false);
  expect(
    accepts("complete_identity_verification", {
      challenge_ref: "c",
      code: "1",
      verified: true,
    }),
  ).toBe(false);
  expect(
    accepts("prepare_refund", {
      booking_ref: "b",
      reason: "r",
      requested_amount_minor: 0,
    }),
  ).toBe(false);
});
