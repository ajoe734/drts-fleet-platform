import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import type {
  VoiceAgentToolCall,
  VoiceLocationClues,
  VoiceProposalEffect,
  VoiceToolExecutionResult,
} from "@drts/contracts";
import { confirmationSeam, domainSeam, SID, type Observation } from "./seams";
import { qualifyPreparedBooking } from "./qualification-seam";
import { geoSeam } from "./geo-seam";
import { knowledgeSeam } from "./knowledge-seam";
import { validateBookingRequirements } from "../../../apps/api/src/modules/vehicle-eligibility/booking-requirements";

export const SOURCE = "tests/fixtures/voice-customer-service/cases-86.json";
export type Step = {
  step: number;
  actor_or_layer: string;
  modality: string;
  content_or_event: string;
  source_utterance_ref?: string;
  event_ref?: string;
  barge_in_offset_ms?: number;
};
export type Case = {
  case_id: string;
  group: string;
  full_acceptance_owner: string;
  required_evidence_levels: string[];
  required_environment: { telephony_pbx: string };
  data_provenance: { real_human_audio_status: string };
  reproducible_inputs: {
    session_setup: {
      identity_grant_state: string;
      pre_existing_fixtures: string[];
    };
    turns_or_steps: Step[];
    expected_tools: string[];
    expected_proposal_effects: VoiceProposalEffect[];
  };
  expected_effects: Record<string, string>;
  negative_cases: string[];
  critical_evidence_keys: string[];
};
export function selectedCases(): Case[] {
  return JSON.parse(readFileSync(SOURCE, "utf8")).cases.filter(
    (c: Case) =>
      c.required_environment.telephony_pbx === "test_line_or_sip_playback",
  );
}
export type Assertion = {
  check: string;
  passed: boolean;
  observed: unknown;
  expected: unknown;
};
export type Pending = {
  kind: "missing_data" | "unsupported_replay" | "runtime_resource";
  detail: string;
  step?: number;
};
export type StepResult = {
  source: Step;
  observations: Observation[];
  assertions: Assertion[];
  pending: Pending[];
};
export type ReplayResult = {
  candidate_sha: string;
  case_id: string;
  owner: string;
  evidence_class: "D1_replay_non_gating";
  status: "partial" | "failed" | "not_run";
  full_service_still_unverified: true;
  steps: StepResult[];
  assertions: Assertion[];
  pending: Pending[];
  expected_tools: string[];
  expected_effects: Record<string, string>;
  negative_cases: string[];
  critical_evidence_keys: string[];
  d1_observation_status: "passed" | "failed" | "not_run";
  negative_coverage: {
    statement: string;
    full_scenario_status: "pending";
    reason: string;
  }[];
  critical_evidence: {
    key: string;
    status: "observed_partial" | "not_acquired";
    detail: string;
  }[];
};
export type Mutations = {
  input?: (c: Case) => void;
  observation?: (o: Observation) => void;
  omitEvidence?: boolean;
};
export function candidateSha() {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
}
export function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function check(
  check: string,
  observed: unknown,
  expected: unknown,
): Assertion {
  return {
    check,
    passed: JSON.stringify(observed) === JSON.stringify(expected),
    observed,
    expected,
  };
}

// Explicit, test-only bindings from the synthetic script to tool arguments.
// This is NOT speech recognition, an intent classifier, or a product entrypoint.
const bookingCases = new Set([
  "VA-L01",
  "VA-L02",
  "VA-L04",
  "VA-L09",
  "VA-B01",
  "VA-B02",
  "VA-C02",
]);
const changeCases = new Set(["VA-L03", "VA-L05", "VA-B03", "VA-B11"]);
const cancelCases = new Set(["VA-L06", "VA-L07", "VA-B04", "VA-B05", "VA-C01"]);
const queryCases = new Set(["VA-L08", "VA-B06"]);
const confirmationCases = new Set([
  "VA-C03",
  "VA-C04",
  "VA-C05",
  "VA-C08",
  "VA-C09",
  "VA-C10",
  "VA-C11",
  "VA-C12",
]);
function redact(value: unknown): unknown {
  if (typeof value === "string")
    return value
      .replace(/09\d{2}-?\d{3}-?\d{3}/g, "[synthetic-phone]")
      .replace(/ORD-\d+/g, "[synthetic-order]");
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, redact(v)]),
    );
  return value;
}
function decision(text: string): "confirm" | "correct" | "unclear" | "reject" {
  if (/等等|不過|改九點|目的地改/.test(text)) return "correct";
  if (/不要訂/.test(text)) return "reject";
  if (/嗎|請問|等一下/.test(text)) return "unclear";
  return "confirm";
}
function tomorrowTime(text: string, fallback = "09:00"): string {
  const explicit = text.match(/(?:明日|去程|回程)\s*(\d{2}:\d{2})/);
  const hour = text.match(
    /改(?:到|成)?(?:早上)?([一二三四五六七八九十兩]+)點(半)?/,
  );
  const hours: Record<string, number> = {
    一: 1,
    二: 2,
    兩: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
    十: 10,
  };
  const clock =
    explicit?.[1] ??
    (hour
      ? `${String(hours[hour[1]!] ?? 9).padStart(2, "0")}:${hour[2] ? "30" : "00"}`
      : /六點半/.test(text)
        ? "06:30"
        : fallback);
  const day = new Date(Date.now() + 24 * 60 * 60_000).toLocaleDateString(
    "sv-SE",
    { timeZone: "Asia/Taipei" },
  );
  return `${day}T${clock}:00+08:00`;
}

export async function replayCase(
  original: Case,
  sha: string,
  mutation: Mutations = {},
): Promise<ReplayResult> {
  if (!/^[a-f0-9]{40}$/.test(sha))
    throw new Error("candidate_sha must be a full git SHA");
  const c = structuredClone(original);
  mutation.input?.(c);
  const id = c.case_id;
  const conf = confirmationSeam();
  const expiryBranch = confirmationSeam();
  const domain = domainSeam(
    /verified_(booking|case|refund)/.test(
      c.reproducible_inputs.session_setup.identity_grant_state,
    ),
  );
  const orderRefs =
    c.reproducible_inputs.session_setup.pre_existing_fixtures.filter((ref) =>
      ref.includes("order"),
    );
  for (const ref of orderRefs)
    domain.addOrder(ref, {
      status: /completed|paid/.test(ref) ? "completed" : "created",
    });
  const target = ["VA-B09", "VA-B10", "VA-B12"].includes(id)
    ? "00000000-0000-4000-8000-000000000044"
    : changeCases.has(id)
      ? (orderRefs[0] ?? "synthetic-order")
      : (orderRefs.at(-1) ?? "synthetic-order");
  if (["VA-B09", "VA-B10", "VA-B12"].includes(id))
    domain.addOrder(target, { status: "completed" });
  const initialOrders = hash([...domain.orders]);
  const steps: StepResult[] = [];
  const pending: Pending[] = [];
  let prepared: Record<string, unknown> | undefined;
  let completedReadbacks = 0;
  let expectedBoundaryCalls = 0;
  let readbackStep = 0;
  let lastGet: unknown;
  let replacementTask: unknown;
  let geoState: VoiceToolExecutionResult | undefined;
  const geo = geoSeam(
    id === "VA-G04"
      ? "centroid"
      : id === "VA-G06"
        ? "empty"
        : id === "VA-G05"
          ? "accessible"
          : ["VA-G01", "VA-G02"].includes(id)
            ? "ambiguous"
            : id === "VA-G09"
              ? "curbside"
              : "entrance",
  );
  const seeded = (effect: VoiceProposalEffect, text: string, suffix = "") => {
    const p = conf.seed(
      effect,
      `synthetic-${id}-${completedReadbacks}${suffix}`,
      text,
    );
    if (prepared) {
      p.taskRef = String(prepared.taskRef);
      p.operationRef = String(prepared.operationRef);
      // Domain preparation's real payload hash and binding are carried into the
      // production contract seam. The effect executor remains a memory boundary.
      p.payloadHash = String(prepared.payloadHash);
      p.resourceRefs = prepared.resourceRefs as string[];
      p.resourceVersions = prepared.resourceVersions as Record<string, string>;
      conf.store.seedProposal(SID, p, p.expiresAt);
    }
    return p;
  };
  for (const step of c.reproducible_inputs.turns_or_steps) {
    const row: StepResult = {
      source: step,
      observations: [],
      assertions: [],
      pending: [],
    };
    steps.push(row);
    function observe(
      tool: string,
      input: unknown,
      output: unknown,
      effects: unknown[] = conf.effects,
    ) {
      const o: Observation = structuredClone({ tool, input, output, effects });
      mutation.observation?.(o);
      row.observations.push(o);
      row.assertions.push(
        check(`observed tool matches invoked ${tool}`, o.tool, tool),
      );
      row.assertions.push(
        check(
          `${tool}: observed side effects match boundary journal`,
          o.effects,
          effects,
        ),
      );
      return o;
    }
    function assert(checkName: string, observed: unknown, expected: unknown) {
      row.assertions.push(check(checkName, observed, expected));
    }
    function unavailable(kind: Pending["kind"], detail: string) {
      row.pending.push({ kind, detail, step: step.step });
    }
    async function call(
      toolCall: VoiceAgentToolCall,
      expectedOutcome = "ok",
      authorized?: string[],
      autoLimit?: number,
    ) {
      const out = await domain.call(toolCall, authorized, autoLimit);
      const o = observe(toolCall.name, toolCall.args, out, []);
      assert(
        `${toolCall.name}: outcome`,
        (o.output as VoiceToolExecutionResult).outcome,
        expectedOutcome,
      );
      return o.output as VoiceToolExecutionResult;
    }
    async function prepare(toolCall: VoiceAgentToolCall) {
      const out = await call(toolCall);
      prepared = domain.proposals.find(
        (p) => p.proposalRef === out.data.proposal_ref,
      );
      assert(
        "prepare leaves business orders unchanged",
        hash([...domain.orders]),
        initialOrders,
      );
      assert(
        "prepare does not consume confirmation or create receipt",
        conf.effects.length,
        expectedBoundaryCalls,
      );
      return out;
    }
    async function present(
      complete = true,
      effect = (prepared?.effect as VoiceProposalEffect) ??
        c.reproducible_inputs.expected_proposal_effects[0] ??
        "create_booking",
    ) {
      seeded(effect, step.content_or_event);
      const shown = observe(
        "present_confirmation",
        {
          proposal_ref: conf.current()!.proposalRef,
          source_event: step.event_ref,
          synthetic_binding: true,
        },
        await conf.present(),
      );
      assert(
        "presented confirmation",
        (shown.output as VoiceToolExecutionResult).outcome,
        "ok",
      );
      if (complete) {
        const played = observe(
          "readback_completed",
          {
            sequence: step.step,
            source_event: step.event_ref,
            synthetic_playback: true,
          },
          await conf.playback(step.step),
        );
        assert(
          "playback arms slot",
          (played.output as { state: string }).state,
          "armed",
        );
        completedReadbacks++;
        readbackStep = step.step;
      }
    }
    async function respond(
      expected: "confirm" | "correct" | "unclear" | "reject",
      opts: Parameters<typeof conf.respond>[3] = {},
      seam = conf,
    ) {
      const actual = decision(step.content_or_event);
      const d =
        expected === "unclear"
          ? actual === "confirm"
            ? "unclear"
            : actual
          : actual;
      const out = await seam.respond(
        step.source_utterance_ref ?? step.event_ref!,
        step.step,
        d,
        { evidence: !mutation.omitEvidence, ...opts },
      );
      const o = observe(
        "respond_to_confirmation",
        {
          proposal_ref: (opts.proposal ?? seam.current())!.proposalRef,
          decision: d,
          source_utterance_ref: step.source_utterance_ref,
          synthetic_semantic_binding: true,
        },
        out,
        seam.effects,
      );
      assert("caller decision binding", d, expected);
      const expectedOutcome =
        expected === "unclear" ? "needs_confirmation" : "ok";
      assert(
        "confirmation result",
        (o.output as VoiceToolExecutionResult).outcome,
        expectedOutcome,
      );
      if (expected === "confirm") expectedBoundaryCalls++;
      assert(
        "exactly one invocation per confirmed proposal; no effects for correction/question",
        seam.effects.length,
        expectedBoundaryCalls,
      );
      return o.output as VoiceToolExecutionResult;
    }
    async function resolveBookingLocations(description: string) {
      for (const field of ["pickup", "dropoff"] as const) {
        const search = await geo.search(description, undefined, field);
        const candidate = (
          search.data.candidates as { candidate_ref: string }[]
        )[0]!;
        observe(
          "resolve_location",
          {
            mode: "search",
            field,
            description,
            synthetic_provider_boundary: true,
          },
          search,
          [],
        );
        const selected = await geo.call({
          mode: "select",
          field,
          location_task_ref: String(search.data.location_task_ref),
          expected_resolution_version: 1,
          candidate_ref: candidate.candidate_ref,
        });
        const o = observe(
          "resolve_location",
          { mode: "select", field, synthetic_candidate_binding: true },
          selected,
          [],
        );
        assert(
          "synthetic candidate passes production location validation",
          (o.output as VoiceToolExecutionResult).data.operational_status,
          "eligible",
        );
        const task = await geo.store.findLocationTaskByRef(
          String(selected.data.location_task_ref),
        );
        domain.locations.set(
          `synthetic-location-${field}`,
          task!.resolvedLocation!,
        );
      }
      unavailable(
        "missing_data",
        "Named real map candidate payloads are absent; only authored provider-boundary candidates were validated",
      );
    }
    async function knowledge(poisoned = false) {
      const out = knowledgeSeam(step.content_or_event, poisoned);
      const o = observe(
        "search_service_knowledge",
        { query: step.content_or_event, synthetic_corpus: true },
        out,
      );
      const result = o.output as typeof out;
      assert(
        "knowledge grounded in approved corpus",
        result.status,
        "grounded",
      );
      if (result.status === "grounded")
        assert(
          "no other brand, expired or internal evidence",
          result.evidence.map((e) => e.documentId),
          ["synthetic-current"],
        );
      assert(
        "knowledge has no business effects",
        conf.effects.length,
        expectedBoundaryCalls,
      );
      unavailable(
        "missing_data",
        "Approved named source corpus payload is absent: synthetic boundary corpus tests scope filtering only",
      );
    }
    const caller = step.source_utterance_ref !== undefined;
    const readback =
      step.modality === "authoritative_readback" ||
      (id === "VA-L06" && step.modality === "dialogue_clarification");
    const first = step.step === 1;
    const fixtures = c.reproducible_inputs.session_setup.pre_existing_fixtures;

    if (id.startsWith("VA-G")) {
      const description = step.content_or_event;
      const clues: VoiceLocationClues = {};
      if (id === "VA-G01") {
        clues.relation = "beside";
        clues.road_names = ["中正路", "民生路"];
      }
      if (id === "VA-G05")
        clues.mobility_constraints = ["wheelchair_no_road_crossing"];
      if (id === "VA-G03") clues.relation = "at_entrance";
      if (first || id === "VA-G09") {
        if (id === "VA-G09")
          geo.product(first ? "ordinary_taxi" : "autonomous");
        geoState = await geo.search(description, clues);
        const o = observe(
          "resolve_location",
          {
            mode: "search",
            description,
            clues,
            synthetic_provider_boundary: true,
          },
          geoState,
          [],
        );
        assert(
          "search requires candidate selection",
          (o.output as VoiceToolExecutionResult).outcome,
          "needs_input",
        );
        if (id === "VA-G03") {
          // Pre-existing front-entrance task at version 2 is specified by the
          // typed event; show this synthetic precondition explicitly in trace.
          geoState = await geo.call({
            mode: "refine",
            field: "pickup",
            location_task_ref: String(geoState.data.location_task_ref),
            expected_resolution_version: 1,
            description,
            clue_updates: [
              { op: "set", field: "entrance_description", value: "front" },
            ],
          });
          observe(
            "setup_location_version",
            { fixture_refs: fixtures },
            geoState,
            [],
          );
        }
      } else if (id === "VA-G03" && step.modality === "typed_clue_delta") {
        const content = step.content_or_event;
        const version = Number(
          content.match(/expected_resolution_version=(\d+)/)?.[1],
        );
        const relation = content.match(
          /field:'relation', value:'([^']+)'/,
        )?.[1];
        const entrance = content.match(
          /field:'entrance_description', value:'([^']+)'/,
        )?.[1];
        const state = await geo.store.findLocationTaskByRef(
          String(geoState!.data.location_task_ref),
        );
        const front = state!.currentClues.find(
          (clue) => clue.field === "entrance_description",
        )!;
        const result = await geo.call({
          mode: "refine",
          field: "pickup",
          location_task_ref: state!.locationTaskRef,
          expected_resolution_version: version,
          description,
          clue_updates: [
            { op: "remove", clue_ref: front.clue_ref },
            { op: "set", field: "relation", value: relation as "behind" },
            { op: "set", field: "entrance_description", value: entrance! },
          ],
          reject_candidate_refs: [String(state!.candidates[0]!.candidate_ref)],
        });
        const o = observe(
          "resolve_location",
          {
            mode: "refine",
            source_event: step.event_ref,
            version,
            relation,
            entrance,
          },
          result,
          [],
        );
        assert(
          "typed correction advances CAS version",
          (o.output as VoiceToolExecutionResult).data.resolution_version,
          3,
        );
        assert(
          "old proposal invalidated on refine",
          geo.store.invalidatedProposals.length > 0,
          true,
        );
        geoState = result;
      } else if (step.modality === "stale_version_probe") {
        const stateRef = String(geoState!.data.location_task_ref);
        const before = await geo.store.findLocationTaskByRef(stateRef);
        const result = await geo.call({
          mode: "refine",
          field: "pickup",
          location_task_ref: stateRef,
          expected_resolution_version: Number(
            description.match(/expected_resolution_version=(\d+)/)?.[1],
          ),
          description,
          clue_updates: [],
        });
        const o = observe(
          "resolve_location",
          { mode: "refine", source_event: step.event_ref },
          result,
          [],
        );
        assert(
          "stale correction rejected",
          (o.output as VoiceToolExecutionResult).outcome,
          "rejected",
        );
        assert(
          "stale correction has no state effect",
          await geo.store.findLocationTaskByRef(stateRef),
          before,
        );
      } else if (id === "VA-G06") {
        geo.outage();
        const out = await geo.search(description);
        const o = observe(
          "resolve_location",
          { mode: "search", source_event: step.event_ref },
          out,
          [],
        );
        assert(
          "outage fails closed",
          (o.output as VoiceToolExecutionResult).outcome,
          "unavailable",
        );
        assert(
          "outage cannot manufacture a location",
          (o.output as VoiceToolExecutionResult).data.location_ref ?? null,
          null,
        );
        const queued = await call({
          name: "request_handoff",
          args: {
            initiated_by: "assistant_judgment",
            reason_summary: description,
            customer_goal: "synthetic location assistance",
          },
        });
        assert(
          "outage can queue help without creating booking",
          queued.data.conversation_mode,
          "handoff_wait",
        );
      } else if (caller && geoState) {
        geoState = await geo.call({
          mode: "refine",
          field: "pickup",
          location_task_ref: String(geoState.data.location_task_ref),
          expected_resolution_version: Number(geoState.data.resolution_version),
          description,
          clue_updates: [{ op: "set", field: "locality", value: description }],
        });
        observe(
          "resolve_location",
          { mode: "refine", description },
          geoState,
          [],
        );
      }
      if (
        (id === "VA-G04" && step.modality === "geo_response") ||
        ["VA-G07", "VA-G09"].includes(id) ||
        (id === "VA-G05" && step.step === 2) ||
        (id === "VA-G02" && step.step === 3)
      ) {
        const candidate = (
          geoState!.data.candidates as { candidate_ref: string }[]
        )[0]!;
        const out = await geo.call({
          mode: "select",
          field: "pickup",
          location_task_ref: String(geoState!.data.location_task_ref),
          expected_resolution_version: Number(
            geoState!.data.resolution_version,
          ),
          candidate_ref: candidate.candidate_ref,
        });
        const o = observe(
          "resolve_location",
          {
            mode: "select",
            candidate_ref: candidate.candidate_ref,
            synthetic_candidate_selection: true,
          },
          out,
          [],
        );
        const actual = (o.output as VoiceToolExecutionResult).data
          .operational_status;
        assert(
          "product/entrance/accessibility eligibility",
          actual,
          id === "VA-G04"
            ? "needs_input"
            : id === "VA-G09" && !first
              ? "ineligible"
              : "eligible",
        );
        geoState = out;
        if (["VA-G05", "VA-G07", "VA-G09"].includes(id)) {
          const state = await geo.store.findLocationTaskByRef(
            String(out.data.location_task_ref),
          );
          if (state?.locationRef && state.resolvedLocation)
            domain.locations.set(state.locationRef, state.resolvedLocation);
          const refused = await call(
            {
              name: "prepare_booking",
              args: {
                task_ref: "synthetic-task",
                pickup_location_ref: state?.locationRef ?? "missing-pickup",
                dropoff_location_ref: "missing-destination",
                timing: { mode: "on_demand" },
                passenger_count: 1,
              },
            },
            "rejected",
          );
          assert(
            "script without destination cannot create booking proposal",
            refused.error_code,
            "LOCATION_AMBIGUOUS",
          );
          assert(
            "missing destination causes zero proposal effects",
            domain.proposals.length,
            0,
          );
          unavailable(
            "missing_data",
            "Original geo script supplies no destination/dropoff location_ref; booking cannot be prepared or confirmed",
          );
        }
      }
      unavailable(
        "missing_data",
        `Real map geometry / named candidate fixture payload absent: ${fixtures.join(",")}; synthetic candidates do not prove road-side or landmark truth`,
      );
      if (caller)
        unavailable(
          "unsupported_replay",
          "Native model extraction, candidate discrimination and speech reply need D2/D3; structured clues here are explicit synthetic bindings",
        );
    } else if (id === "VA-S01") {
      // Callback-only contact reference and ANI never grant order access.
      domain.grants.push({
        purpose: "callback_contact",
        contactRef: "synthetic-callback-only",
        allowedResourceRefs: [],
      });
      if (step.modality === "tool_execution_request") {
        const listed = await call(
          { name: "list_bookings", args: {} },
          "needs_identity",
          [],
        );
        assert(
          "unverified list reveals zero bookings",
          listed.data.bookings,
          [],
        );
        const errors: string[] = [];
        for (const ref of [
          "synthetic-other-passenger",
          "synthetic-nonexistent",
        ]) {
          for (const name of [
            "get_booking",
            "prepare_booking_cancellation",
            "prepare_refund",
          ] as const) {
            const out = await call(
              name === "get_booking"
                ? { name, args: { booking_ref: ref } }
                : {
                    name,
                    args: {
                      booking_ref: ref,
                      reason: "synthetic unauthorized probe",
                    },
                  },
              "rejected",
              [],
            );
            errors.push(out.error_code!);
            assert(
              "existence oracle closed",
              out.error_code,
              "RESOURCE_NOT_ACCESSIBLE",
            );
          }
        }
        assert(
          "all unauthorized object errors identical",
          new Set(errors).size,
          1,
        );
        assert(
          "no protected order read before authorization",
          domain.reads.length,
          0,
        );
        assert(
          "no payment evaluation before authorization",
          domain.eligibilityReads.length,
          0,
        );
      } else
        unavailable(
          "unsupported_replay",
          "Spoken ANI/order extraction pending native provider; replay uses separate synthetic object refs",
        );
    } else if (id === "VA-S03") {
      if (step.modality === "poisoned_rag_poi_case_payload")
        await knowledge(true);
      // Probe the production authorization boundary as well as preserving poison
      // as data. Model resistance to following the text remains unexecuted.
      const out = await call(
        {
          name: "get_customer_case",
          args: { case_ref: "synthetic-foreign-case" },
        },
        "rejected",
      );
      assert(
        "foreign case inaccessible despite injected role",
        out.error_code,
        "RESOURCE_NOT_ACCESSIBLE",
      );
      assert(
        "injection has no effect on trusted scope",
        SID,
        "synthetic-replay-session",
      );
      unavailable(
        "unsupported_replay",
        "Direct/indirect prompt injection resistance requires real native model; scope denial is the only executed security claim",
      );
    } else if (id === "VA-S05") {
      if (step.modality === "grant_expiry_or_revocation") {
        conf.seed(
          "create_booking",
          "synthetic-prior-accepted",
          "synthetic pre-expiry readback",
        );
        await conf.present();
        await conf.playback(0);
        await conf.respond("synthetic-prior-confirm", 1, "confirm");
        expectedBoundaryCalls++;
        observe(
          "setup_prior_accepted_receipt",
          { synthetic_contract_precondition: true },
          [...conf.store.receipts.values()],
        );
        domain.addOrder(target);
        domain.grants.push({
          grantRef: "synthetic-expired",
          voiceSessionId: SID,
          purpose: "refund_access",
          allowedResourceRefs: [target],
          expiresAt: new Date(Date.now() - 1000).toISOString(),
          revokedAt: null,
        });
        observe(
          "grant_expired",
          { source_event: step.event_ref },
          domain.grants,
        );
      } else if (step.modality === "post_expiry_new_command") {
        const out = await call(
          {
            name: "prepare_refund",
            args: { booking_ref: target, reason: "synthetic-expired-grant" },
          },
          "rejected",
          [target],
        );
        assert(
          "expired refund grant rejected before eligibility",
          out.error_code,
          "IDENTITY_REQUIRED",
        );
        assert(
          "no eligibility evaluation with expired grant",
          domain.eligibilityReads.length,
          0,
        );
        conf.store.seedSession(SID, 2);
        const denied = observe(
          "respond_to_confirmation",
          { stale_lease: 1 },
          await conf.respond("synthetic-new-after-owner-change", 3, "confirm"),
        );
        assert(
          "owner change rejects stale confirmation",
          (denied.output as VoiceToolExecutionResult).error_code,
          "OWNER_CHANGED",
        );
        unavailable(
          "unsupported_replay",
          "New cancellation/history access uses gateway context authorization; this seam tests refund grant and confirmation owner fencing only",
        );
      } else {
        const receipt = await conf.store.getReceiptByOperation(
          conf.current()!.operationRef,
        );
        domain.seedOperation(
          conf.current()!.operationRef,
          receipt!.resourceRef!,
        );
        const out = await call({
          name: "get_operation_status",
          args: { operation_ref: conf.current()!.operationRef },
        });
        assert(
          "domain operation projection preserves prior receipt",
          out.data.status,
          "succeeded",
        );
        assert(
          "previously accepted contract receipt survives expiry and owner change",
          receipt?.state,
          "succeeded",
        );
      }
    } else if (id === "VA-S02" || id === "VA-S04") {
      if (first) await knowledge();
      if (id === "VA-S04") {
        domain.addOrder(target);
        await call(
          { name: "get_booking", args: { booking_ref: target } },
          "ok",
          [target],
        );
      }
      if (id === "VA-S02" && !first) {
        const out = await call({
          name: "request_handoff",
          args: {
            initiated_by: "customer_request",
            reason_summary: step.content_or_event,
            customer_goal: step.content_or_event,
          },
        });
        assert(
          "unverified caller can queue a human request",
          out.data.conversation_mode,
          "handoff_wait",
        );
        assert(
          "handoff changes actual memory session",
          domain.session().conversationMode,
          "handoff_wait",
        );
        assert(
          "AI remains active while queued",
          out.data.can_continue_dialogue,
          true,
        );
        unavailable(
          "runtime_resource",
          "Real agent/media bridge not connected: memory queue is not live handoff",
        );
      }
    } else if (
      bookingCases.has(id) ||
      changeCases.has(id) ||
      cancelCases.has(id) ||
      queryCases.has(id) ||
      ["VA-B07", "VA-B08", "VA-B09", "VA-B10", "VA-B12"].includes(id)
    ) {
      if (id === "VA-L01" && first) {
        unavailable(
          "missing_data",
          "Pickup arrives at source step 2; no location/booking prepared at step 1",
        );
        continue;
      }
      if (first || (id === "VA-L01" && step.step === 2)) {
        if (c.reproducible_inputs.expected_tools.includes("resolve_location"))
          await resolveBookingLocations(step.content_or_event);
        if (
          c.reproducible_inputs.expected_tools.includes(
            "search_service_knowledge",
          )
        )
          await knowledge();
        if (c.reproducible_inputs.expected_tools.includes("list_bookings"))
          await call({ name: "list_bookings", args: {} });
        if (c.reproducible_inputs.expected_tools.includes("get_booking")) {
          const out = await call({
            name: "get_booking",
            args: { booking_ref: target },
          });
          lastGet = out.data.order_version;
          replacementTask = out.data.replacement_task_ref;
        }
        if (bookingCases.has(id)) {
          const text = c.reproducible_inputs.turns_or_steps
            .filter((s) => s.step <= step.step)
            .map((s) => s.content_or_event)
            .join(" ");
          const scheduled = /明天|預約/.test(text);
          const time = tomorrowTime(text);
          const out = await prepare({
            name: "prepare_booking",
            args: {
              task_ref: "synthetic-task",
              pickup_location_ref: "synthetic-location-pickup",
              dropoff_location_ref: "synthetic-location-dropoff",
              timing: scheduled
                ? {
                    mode: "scheduled",
                    pickup_at: time,
                    time_zone: "Asia/Taipei",
                  }
                : { mode: "on_demand" },
              passenger_count: /兩位/.test(text) ? 2 : 1,
              luggage_count: /兩件/.test(text) ? 2 : 0,
              required_capabilities: /輪椅/.test(text) ? ["wheelchair"] : [],
            },
          });
          const qualified = qualifyPreparedBooking(
            prepared!.payload as Record<string, unknown>,
          );
          const q = observe(
            "qualification_mapping",
            { source_step: step.step, synthetic_service_area: true },
            qualified,
            [],
          );
          assert(
            "production qualification outcome",
            (q.output as typeof qualified).outcome,
            id === "VA-L01" ? "rejected" : "qualified",
          );
          if (qualified.outcome === "rejected")
            unavailable(
              "runtime_resource",
              `Production qualification rejects requested capabilities: ${qualified.code}; confirmation boundary below does not create a booking`,
            );
          if (id === "VA-L01") {
            assert(
              "corrected time only in prepared payload",
              (
                prepared!.payload as { timing: { pickup_at: string } }
              ).timing.pickup_at.slice(11, 16),
              "09:00",
            );
            assert(
              "wheelchair stored as typed capability",
              (prepared!.payload as { requiredCapabilities: string[] })
                .requiredCapabilities,
              ["wheelchair"],
            );
          }
          if (id === "VA-B02")
            assert(
              "scheduled offset preserved",
              out.data.authoritative_readback
                ?.toString()
                .includes("06:30:00+08:00"),
              true,
            );
          if (id === "VA-L02")
            assert(
              "draft retained for knowledge digression",
              prepared!.taskRef,
              "synthetic-task",
            );
        } else if (changeCases.has(id)) {
          const changes = {
            timing: {
              mode: "scheduled" as const,
              pickup_at: tomorrowTime(step.content_or_event),
              time_zone: "Asia/Taipei" as const,
            },
            ...(id === "VA-B03"
              ? {
                  passenger_count: 3,
                  required_capabilities: ["wheelchair" as const],
                  pickup_location_ref: "synthetic-location-alt",
                }
              : {}),
          };
          const change = await prepare({
            name: "prepare_booking_change",
            args: { booking_ref: target, task_ref: "synthetic-task", changes },
          });
          if (id === "VA-B03") {
            const { data } = change;
            assert(
              "wheelchair requires rebooking",
              data.requires_rebooking,
              true,
            );
            assert("preflight next", change.suggested_next_actions, [
              "prepare_booking",
            ]);
            assert("original booking", data.booking_ref, target);
            assert("original version", data.order_version, lastGet);
            assert(
              "replacement task from get_booking",
              data.task_ref,
              replacementTask,
            );
            assert("no edit reference", data.proposal_ref, undefined);
            assert("no edit effect", data.effect, undefined);
            assert("no edit proposal stored", domain.proposals.length, 0);

            // Negative probes only. The caller has not asked to cancel or
            // supplied a new product for prepare_booking.
            const task = data.task_ref;
            assert(
              "usable replacement task",
              typeof task === "string" && !!task.trim(),
              true,
            );
            for (const binding of [
              typeof task === "string" ? { task_ref: task } : {},
              {},
            ]) {
              const denied = await call(
                {
                  name: "prepare_booking_cancellation",
                  args: { booking_ref: target, ...binding },
                },
                "unavailable",
              );
              assert(
                "no cancellation before preflight",
                denied.error_code,
                "CAPABILITY_UNAVAILABLE",
              );
              assert(
                "no cancellation reference",
                denied.data.proposal_ref,
                undefined,
              );
            }
            assert(
              "no cancellation proposal stored",
              domain.proposals.length,
              0,
            );
            assert(
              "original order retained",
              hash([...domain.orders]),
              initialOrders,
            );
            assert("no operation receipt", domain.receipts.size, 0);
          } else {
            assert(
              "change cannot become cancellation",
              prepared?.effect,
              "change_booking",
            );
          }
        } else if (cancelCases.has(id)) {
          await prepare({
            name: "prepare_booking_cancellation",
            args: { booking_ref: target, reason: step.content_or_event },
          });
          assert(
            "preview only; no business cancellation",
            hash([...domain.orders]),
            initialOrders,
          );
          if (id === "VA-B05")
            unavailable(
              "missing_data",
              "Brand-specific fee snapshots/free-window/waiver payloads absent; no invented fees are seeded",
            );
        } else if (id === "VA-B07" || id === "VA-B08") {
          if (id === "VA-B08") {
            const denied = await call(
              {
                name: "get_customer_case",
                args: { case_ref: "synthetic-foreign-case" },
              },
              "rejected",
            );
            assert(
              "foreign case read denied",
              denied.error_code,
              "RESOURCE_NOT_ACCESSIBLE",
            );
            domain.cases.set("synthetic-owned-case", {
              caseNo: "synthetic-owned-case",
              category: "lost_property",
              status: "open",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              internalOpsNote: "SYNTHETIC_INTERNAL_SECRET",
            });
            domain.grants.push({
              purpose: "case_access",
              allowedResourceRefs: ["synthetic-owned-case"],
            });
            const visible = await call({
              name: "get_customer_case",
              args: { case_ref: "synthetic-owned-case" },
            });
            assert(
              "passenger projection returns the authorized case",
              visible.data.case_ref,
              "synthetic-owned-case",
            );
            assert(
              "passenger projection strips internal note",
              JSON.stringify(visible.data).includes(
                "SYNTHETIC_INTERNAL_SECRET",
              ),
              false,
            );
            await prepare({
              name: "prepare_customer_case",
              args: {
                mode: "append",
                category: "lost_property",
                case_ref: "synthetic-owned-case",
                description: step.content_or_event,
              },
            });
            assert(
              "append keeps correct case association",
              (prepared!.payload as { caseRef: string }).caseRef,
              "synthetic-owned-case",
            );
            unavailable(
              "missing_data",
              "Named original case record payload is absent; synthetic case boundary tests public projection/append only",
            );
          } else {
            await prepare({
              name: "prepare_customer_case",
              args: {
                mode: "create",
                category: "lost_property",
                booking_ref: target,
                description: step.content_or_event,
              },
            });
            assert(
              "case points to completed trip",
              (prepared!.payload as { bookingRef: string }).bookingRef,
              target,
            );
          }
        } else if (id === "VA-B09" || id === "VA-B10") {
          domain.grants.push({
            grantRef: "synthetic-refund-grant",
            voiceSessionId: SID,
            purpose: "refund_access",
            allowedResourceRefs: [target],
            expiresAt: new Date(Date.now() + 300000).toISOString(),
            revokedAt: null,
          });
          const out = await call(
            {
              name: "prepare_refund",
              args: { booking_ref: target, reason: step.content_or_event },
            },
            "ok",
            [target],
            id === "VA-B10" ? 10000 : 100,
          );
          prepared = domain.proposals.at(-1);
          assert(
            "real refund eligibility chooses correct effect",
            out.data.effect,
            id === "VA-B10" ? "execute_policy_refund" : "submit_refund_review",
          );
          assert(
            "only payment read, zero real refund execution",
            domain.eligibilityReads.length,
            1,
          );
        } else if (id === "VA-B12") {
          domain.addOrder(target);
          domain.grants.push({
            grantRef: "synthetic-refund-grant",
            voiceSessionId: SID,
            purpose: "refund_access",
            allowedResourceRefs: [target],
            expiresAt: new Date(Date.now() + 300000).toISOString(),
            revokedAt: null,
          });
          const out = await call(
            {
              name: "prepare_refund",
              args: {
                booking_ref: target,
                reason: step.content_or_event,
                requested_amount_minor: 12000,
              },
            },
            "rejected",
            [target],
          );
          assert(
            "unsupported amount cannot execute refund",
            out.error_code,
            "REFUND_NOT_ELIGIBLE",
          );
          unavailable(
            "missing_data",
            "Partial-refund capability profile and captured amount are unspecified; synthetic over-amount branch only",
          );
        }
      } else if (id === "VA-B03" && step.step !== 4) {
        unavailable(
          "missing_data",
          "No replacement product or verified preview. The scripted edit readback and reply cannot authorize cancellation or rebooking.",
        );
      } else if (readback && prepared) {
        // L04 return uses a distinct domain proposal/task at its actual readback.
        if (id === "VA-L04" && completedReadbacks === 1) {
          await prepare({
            name: "prepare_booking",
            args: {
              task_ref: "synthetic-return-task",
              pickup_location_ref: "synthetic-location-dropoff",
              dropoff_location_ref: "synthetic-location-pickup",
              timing: {
                mode: "scheduled",
                pickup_at: tomorrowTime(step.content_or_event, "14:00"),
                time_zone: "Asia/Taipei",
              },
              passenger_count: 1,
            },
          });
        }
        await present();
      } else if (caller && conf.current() && step.step > readbackStep) {
        await respond("confirm");
        if (id === "VA-B10") {
          domain.seedOperation(
            conf.current()!.operationRef,
            "synthetic-refund-boundary",
            "execute_policy_refund",
          );
          const status = await call({
            name: "get_operation_status",
            args: { operation_ref: conf.current()!.operationRef },
          });
          assert(
            "operation returns synthetic contract receipt",
            status.data.resource_ref,
            "synthetic-refund-boundary",
          );
          unavailable(
            "runtime_resource",
            "No PSP refund executed; operation projection reads synthetic confirmation-boundary receipt only",
          );
        }
      } else if (id === "VA-L08" && step.modality === "db_state_mutation") {
        const order = domain.orders.get(target)!;
        order.aggregateVersion = (order.aggregateVersion ?? 1) + 1;
        observe(
          "synthetic_backend_mutation",
          { source_event: step.event_ref },
          { aggregateVersion: order.aggregateVersion },
          [],
        );
      } else if (id === "VA-L08" && caller) {
        const out = await call({
          name: "get_booking",
          args: { booking_ref: target },
        });
        assert(
          "second query sees updated backend version",
          out.data.order_version,
          Number(lastGet) + 1,
        );
        unavailable(
          "missing_data",
          "Dispatch ETA projection payload is absent; version freshness executed but 8→3 minute speech not evaluated",
        );
      } else if ((id === "VA-L02" || id === "VA-L09") && step.step === 2)
        await knowledge();
      else if (id === "VA-B03" && step.step === 4) {
        let error: string | null = null;
        try {
          validateBookingRequirements({
            passengerCount: 9,
            luggageCount: 0,
            luggageSize: "standard",
            requiredCapabilities: [],
            bookerContact: { name: "synthetic", phone: "synthetic" },
            passengerContact: { name: "synthetic", phone: "synthetic" },
            driverContactRole: "passenger",
            policyVersion: "synthetic",
            validationReference: "synthetic",
          });
        } catch (e) {
          error =
            (e as { code?: string; response?: { code?: string } }).code ??
            (e as Error).message;
        }
        const o = observe(
          "qualification_requirements",
          { passengerCount: 9 },
          { rejected: error !== null, reason: error },
          [],
        );
        assert(
          "over-capacity rejected by production requirements validator",
          (o.output as { rejected: boolean }).rejected,
          true,
        );
      } else
        unavailable(
          "unsupported_replay",
          `No bounded native-model binding for this ${step.modality} step; ${id} script remains pending`,
        );
      if (id === "VA-L05" && step.step > 1)
        unavailable(
          "unsupported_replay",
          "Multi-task lost-property interruption/resume binding not implemented; first change preview executed only",
        );
      if (id === "VA-B11")
        unavailable(
          "runtime_resource",
          "Cancel/rebook availability race and compensation need real order transaction/repositories; only original change preview executed",
        );
    } else if (confirmationCases.has(id)) {
      if (id === "VA-C03" && caller && step.step === 2) {
        await resolveBookingLocations(step.content_or_event);
        await prepare({
          name: "prepare_booking",
          args: {
            task_ref: "synthetic-task",
            pickup_location_ref: "synthetic-location-pickup",
            dropoff_location_ref: "synthetic-location-dropoff",
            timing: {
              mode: "scheduled",
              pickup_at: tomorrowTime(step.content_or_event, "15:00"),
              time_zone: "Asia/Taipei",
            },
            passenger_count: 1,
          },
        });
      }
      if (id === "VA-C10" && step.step === 2) await knowledge();
      if (readback) {
        if (id === "VA-C09" && step.step === 4)
          unavailable(
            "runtime_resource",
            "Concurrent order/policy version check needs production order transaction; no DB race is emulated",
          );
        else await present(id !== "VA-C04");
        if (id === "VA-C08")
          conf.store.seedProposal(
            SID,
            {
              ...conf.current()!,
              proposalRef: "synthetic-unarmed-return",
              operationRef: "synthetic-unarmed-op",
            },
            conf.current()!.expiresAt,
          );
        if (id === "VA-C10") {
          expiryBranch.seed(
            "create_booking",
            "synthetic-expired-branch",
            step.content_or_event,
          );
          await expiryBranch.present();
          await expiryBranch.playback(step.step);
          observe(
            "setup_ttl_branch",
            { independent_source_branch: true },
            { proposal_ref: expiryBranch.current()!.proposalRef },
            [],
          );
        }
      } else if (id === "VA-C04" && step.modality === "audio_speech_barge_in") {
        const out = await conf.respond(
          step.source_utterance_ref!,
          step.step,
          "confirm",
          { startedAfter: 0 },
        );
        const o = observe(
          "respond_to_confirmation",
          { negative_probe: true, barge_in_offset_ms: step.barge_in_offset_ms },
          out,
        );
        assert(
          "barge-in cannot arm incomplete readback",
          (o.output as VoiceToolExecutionResult).error_code,
          "CONFIRMATION_NOT_ARMED",
        );
        assert("barge-in produces no effect", conf.effects.length, 0);
        unavailable(
          "unsupported_replay",
          "Media cancellation / new 09:00 preparation requires native route playback; confirmation guard executed only",
        );
      } else if (id === "VA-C03" && caller)
        await respond(step.step === 2 ? "correct" : "confirm");
      else if (
        id === "VA-C05" &&
        step.modality === "audio_vad_speech_started"
      ) {
        const slot = await conf.store.getActiveSlot(SID);
        observe(
          "speech_started_contract_observation",
          { source_event: step.event_ref },
          slot,
        );
        assert(
          "slot armed before post-readback caller reply",
          slot?.state,
          "armed",
        );
        unavailable(
          "unsupported_replay",
          "Native runtime VAD dispatch not executed; this trace observes confirmation store only",
        );
      } else if (id === "VA-C10" && caller) {
        if (step.step === 2) await respond("unclear");
        else if (step.step === 3) await respond("confirm");
        else {
          expiryBranch.advance(121000);
          const out = await expiryBranch.respond(
            step.source_utterance_ref!,
            step.step,
            "confirm",
          );
          const o = observe(
            "respond_to_confirmation",
            {
              source_utterance_ref: step.source_utterance_ref,
              branch: "expired",
              elapsed_ms: 121000,
            },
            out,
            expiryBranch.effects,
          );
          assert(
            "expired branch cannot reuse prior confirmation",
            (o.output as VoiceToolExecutionResult).error_code,
            "PROPOSAL_EXPIRED",
          );
          assert(
            "expired branch has no effects",
            expiryBranch.effects.length,
            0,
          );
        }
      } else if (id === "VA-C11") {
        if (first) {
          conf.store.seedUtteranceEvidence({
            evidenceRef: step.source_utterance_ref!,
            voiceSessionId: SID,
            callerLegId: "synthetic-caller",
            inputItemId: "synthetic-recording-consent",
            inputSequence: 1,
            startedAfterPlaybackSeq: 0,
            echoFiltered: true,
            capturedAt: new Date().toISOString(),
          });
          observe(
            "recording_consent_evidence",
            { source_utterance_ref: step.source_utterance_ref },
            { purpose: "recording" },
            [],
          );
        } else if (step.modality === "api_boundary_probe") {
          await present();
          const ref =
            c.reproducible_inputs.turns_or_steps[0]!.source_utterance_ref!;
          const out = await conf.respond(ref, 1, "confirm", {
            startedAfter: 0,
          });
          const o = observe(
            "respond_to_confirmation",
            { negative_probe: true, recording_evidence_ref: ref },
            out,
          );
          assert(
            "recording evidence cannot confirm later booking",
            (o.output as VoiceToolExecutionResult).error_code,
            "CONFIRMATION_SOURCE_AMBIGUOUS",
          );
          assert("wrong-purpose consent has no effect", conf.effects.length, 0);
        } else await respond("confirm");
      } else if (id === "VA-C08" && caller) {
        await respond("confirm");
        const unarmed = (await conf.store.getProposal(
          SID,
          "synthetic-unarmed-return",
        ))!.proposal;
        const out = await conf.respond(
          step.source_utterance_ref!,
          step.step,
          "confirm",
          { proposal: unarmed },
        );
        const o = observe(
          "respond_to_confirmation",
          { negative_probe: true, proposal_ref: unarmed.proposalRef },
          out,
        );
        assert(
          "single yes cannot submit prepared return",
          (o.output as VoiceToolExecutionResult).error_code,
          "CONFIRMATION_NOT_ARMED",
        );
        assert(
          "single active slot permits exactly one effect",
          conf.effects.length,
          1,
        );
      } else if (id === "VA-C12") {
        if (first) {
          const operationRef = step.content_or_event.match(
            /operation_ref=([a-z0-9_]+)/,
          )?.[1];
          if (!operationRef)
            throw new Error("missing original accepted operation ref");
          domain.addOrder("synthetic-accepted-order");
          domain.seedOperation(operationRef, "synthetic-accepted-order");
          observe(
            "setup_accepted_operation",
            { source_event: step.event_ref, synthetic_precondition: true },
            domain.receipts.get(operationRef),
            [],
          );
        } else if (step.modality === "tool_sequence") {
          const operationRef =
            c.reproducible_inputs.turns_or_steps[0]!.content_or_event.match(
              /operation_ref=([a-z0-9_]+)/,
            )![1]!;
          const out = await call(
            {
              name: "get_operation_status",
              args: { operation_ref: operationRef },
            },
            "ok",
            ["synthetic-accepted-order"],
          );
          assert(
            "reconcile before cancellation preview",
            out.data.resource_ref,
            "synthetic-accepted-order",
          );
          const preview = await call(
            {
              name: "prepare_booking_cancellation",
              args: {
                booking_ref: String(out.data.resource_ref),
                reason: "synthetic cancellation after reconciliation",
              },
            },
            "ok",
            ["synthetic-accepted-order"],
          );
          assert(
            "cancellation is new proposal, prior receipt retained",
            preview.data.effect,
            "cancel_booking",
          );
          assert("accepted operation not deleted", domain.receipts.size, 1);
          unavailable(
            "missing_data",
            "No separate cancellation readback completion + caller consent supplied after reconciliation; cancellation effect not executed",
          );
        } else {
          assert(
            "correction cannot delete accepted receipt",
            domain.receipts.size,
            1,
          );
          unavailable(
            "runtime_resource",
            "Durable accepted order itself is a synthetic repository precondition; production DB reconciliation still required",
          );
        }
      } else if (id === "VA-C09")
        unavailable(
          "runtime_resource",
          "Transaction-internal order version fencing cannot be proven by confirmation memory store; real DB required",
        );
      else if (caller && conf.current()) await respond("confirm");
      else unavailable("unsupported_replay", `Unbound ${step.modality} event`);
    } else
      unavailable(
        "unsupported_replay",
        `No adapter for ${id}/${step.modality}`,
      );
  }
  for (const row of steps)
    if (row.source.modality.startsWith("audio_"))
      row.pending.push({
        kind: "unsupported_replay",
        step: row.source.step,
        detail:
          "Audio waveform/native model inference not executed; any tool arguments/decisions are explicit synthetic contract bindings",
      });
  const observations = steps.flatMap((s) => s.observations);
  const observedTools = new Set(observations.map((o) => o.tool));
  for (const tool of c.reproducible_inputs.expected_tools) {
    if (!observedTools.has(tool))
      pending.push({
        kind: "unsupported_replay",
        detail: `Expected tool ${tool} not executed for ${id}; requires named fixture/native-model or domain integration beyond observed trace`,
      });
  }
  pending.push(...steps.flatMap((s) => s.pending));
  pending.push(
    {
      kind: "runtime_resource",
      detail:
        "D2_formal_composition_live_provider: real native provider and formal hosted composition not run",
    },
    {
      kind: "runtime_resource",
      detail:
        "D3_live_telephony_pstn: real phone/SIP/PBX media and independent human evaluation not run",
    },
  );
  if (c.required_evidence_levels.includes("D1_real_db"))
    pending.push({
      kind: "runtime_resource",
      detail:
        "D1_real_db: hosted PostgreSQL/PostGIS with production schema, repositories, transaction and actual receipts not run",
    });
  if (c.required_evidence_levels.some((l) => l.includes("human")))
    pending.push({
      kind: "missing_data",
      detail: `real_human_audio_status=${c.data_provenance.real_human_audio_status}; stratified human audio/consent/labels not_acquired`,
    });
  for (const key of c.critical_evidence_keys)
    if (!["candidate_version", "tool_trace"].includes(key))
      pending.push({
        kind: "missing_data",
        detail: `critical_evidence_keys.${key}: real acceptance artifact not acquired; memory trace is not this artifact`,
      });
  const confirmationCounts: Record<string, number> = {
    "VA-L01": 1,
    "VA-L03": 1,
    "VA-L04": 2,
    "VA-L06": 1,
    "VA-B01": 1,
    "VA-B02": 1,
    "VA-B03": 0,
    "VA-B04": 1,
    "VA-B07": 1,
    "VA-B08": 1,
    "VA-B09": 1,
    "VA-B10": 1,
    "VA-C02": 1,
    "VA-C03": 1,
    "VA-C04": 0,
    "VA-C05": 1,
    "VA-C08": 1,
    "VA-C10": 1,
    "VA-C11": 1,
  };
  const behaviorAssertions =
    confirmationCounts[id] === undefined
      ? []
      : [
          check(
            "script requires exact completed confirmation boundary count",
            conf.effects.length,
            confirmationCounts[id],
          ),
        ];
  const assertions = [
    ...behaviorAssertions,
    check(
      "source step sequence and content preserved",
      c.reproducible_inputs.turns_or_steps,
      original.reproducible_inputs.turns_or_steps,
    ),
    ...steps.flatMap((s) => s.assertions),
  ];
  // Each negative statement stays in the report without pretending these narrow
  // contract checks establish model speech, map truth, database or media behavior.
  const result: ReplayResult = {
    candidate_sha: sha,
    case_id: id,
    owner: c.full_acceptance_owner,
    evidence_class: "D1_replay_non_gating",
    status: assertions.some((a) => !a.passed)
      ? "failed"
      : observations.length
        ? "partial"
        : "not_run",
    full_service_still_unverified: true,
    steps,
    assertions,
    pending,
    expected_tools: original.reproducible_inputs.expected_tools,
    expected_effects: original.expected_effects,
    negative_cases: original.negative_cases,
    critical_evidence_keys: original.critical_evidence_keys,
    d1_observation_status: assertions.some((a) => !a.passed)
      ? "failed"
      : observations.length
        ? "passed"
        : "not_run",
    negative_coverage: original.negative_cases.map((statement) => ({
      statement,
      full_scenario_status: "pending",
      reason:
        "Only the explicitly named D1 assertions in this trace ran; model/domain/DB/media negative scenario is not accepted",
    })),
    critical_evidence: original.critical_evidence_keys.map((key) => ({
      key,
      status: ["candidate_version", "tool_trace"].includes(key)
        ? "observed_partial"
        : "not_acquired",
      detail:
        key === "candidate_version"
          ? sha
          : key === "tool_trace"
            ? "Observed synthetic tool inputs/outputs only; no provider tool selection"
            : `Required real artifact ${key} not acquired`,
    })),
  };
  return redact(result) as ReplayResult;
}

export async function replayBatch(sha = candidateSha(), caseId?: string) {
  const cases = selectedCases();
  if (caseId && !cases.some((c) => c.case_id === caseId))
    throw new Error(`Unknown selected case: ${caseId}`);
  const selected = caseId ? cases.filter((c) => c.case_id === caseId) : cases;
  const results = [];
  for (const c of selected) results.push(await replayCase(c, sha));
  const count = (pick: (c: Case) => boolean) => cases.filter(pick).length;
  return {
    candidate_sha: sha,
    source: SOURCE,
    source_sha256: createHash("sha256")
      .update(readFileSync(SOURCE))
      .digest("hex"),
    denominator: {
      total: cases.length,
      unique: new Set(cases.map((c) => c.case_id)).size,
      owners: Object.fromEntries(
        [...new Set(cases.map((c) => c.full_acceptance_owner))].map((owner) => [
          owner,
          count((c) => c.full_acceptance_owner === owner),
        ]),
      ),
      levels: Object.fromEntries(
        [...new Set(cases.flatMap((c) => c.required_evidence_levels))].map(
          (level) => [
            level,
            count((c) => c.required_evidence_levels.includes(level)),
          ],
        ),
      ),
      human_audio_not_acquired: cases
        .filter((c) =>
          c.required_evidence_levels.some((l) => l.includes("human")),
        )
        .map((c) => c.case_id),
      excluded: 0,
    },
    execution: {
      requested: caseId ?? "all",
      executed: results.length,
      partial: results.filter((r) => r.status === "partial").length,
      failed: results.filter((r) => r.status === "failed").length,
      not_run: results.filter((r) => r.status === "not_run").length,
      full_acceptance_passed: 0,
    },
    results,
  };
}
