/**
 * VCS-JOURNEYQA-001-DEV-6: database obligations of VA-L05, VA-L06, VA-B04,
 * VA-B07 and VA-B08 that no earlier R03 test asserts.
 *
 * D1 component probes, not complete VA cases. Every booking, change,
 * cancellation and case goes through the formal prepare, readback and confirm
 * steps. Fixtures are the harness admission rows, selected stops, synthetic
 * caller audio and whatever is marked "Fixture:" below. No telephony, model,
 * tenant quota, payment provider or vehicle matching takes part.
 */
import { ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { VoiceAgentToolCall } from "@drts/contracts";
import { VoiceBookingAuthorizationService } from "../../../apps/api/src/modules/voice-booking/voice-booking-authorization.service";
import { captureR03CallerEvidence } from "../../unit/voice-r03-confirm-utterance-evidence-20261210/bridge-fixture";
import { createJourneyHarness } from "./w7-journey-geo/postgres-harness";
import { dispatchSnapshot, ref } from "./w7-rebook/assigned-taxi";

describe.skipIf(!process.env.UV_BOOKING_TEST_DATABASE_URL)(
  "W7 case and cancellation obligations (real PostgreSQL)",
  { timeout: 60_000 },
  () => {
    const h = createJourneyHarness();
    const authorization = new VoiceBookingAuthorizationService(
      h.repository,
      h.orders,
    );
    type Session = Awaited<ReturnType<typeof h.seedSession>>;
    type Context = Parameters<typeof h.ports.executeToolCall>[1];
    type Timing = Extract<
      VoiceAgentToolCall,
      { name: "prepare_booking" }
    >["args"]["timing"];
    type Tables = Record<string, string[]>;

    const observations: { label: string; rows: unknown[] }[] = [];
    const outcomes: { test: string; status: string; readbacks: unknown[] }[] =
      [];
    let database: unknown;

    beforeAll(async () => {
      await h.open();
      // The harness leaves this table out. With it, "no row" is a readback of
      // the outbox the cancellation code can write, not a missing table.
      const runtime = readFileSync(
        "infra/migrations/V0056__multi_taxi_runtime_compliance_closure.sql",
        "utf8",
      );
      const from = runtime.indexOf(
        "CREATE TABLE IF NOT EXISTS ops.consumer_notification_outbox",
      );
      ok(from > 0);
      await h.read().query(runtime.slice(from, runtime.indexOf(";", from)));
      [database] = await sql(
        "SELECT current_setting('server_version') AS postgres_version, postgis_full_version() AS postgis_version",
      );
    }, 60_000);
    afterEach((ctx) => {
      outcomes.push({
        test: ctx.task.name,
        status: ctx.task.result?.state ?? "unknown",
        readbacks: observations.splice(0),
      });
    });
    afterAll(async () => {
      try {
        const dir = ".artifacts/voice-r03-postgres";
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          `${dir}/w7-case-cancel-obligations-readbacks.json`,
          JSON.stringify(
            {
              taskId: "VCS-JOURNEYQA-001-DEV-6",
              sourceSha: execFileSync("git", ["rev-parse", "HEAD"], {
                encoding: "utf8",
              }).trim(),
              workflowSha: process.env.GITHUB_SHA ?? null,
              runId: process.env.GITHUB_RUN_ID ?? null,
              database,
              fullJourneyAcceptance: false,
              outcomes,
            },
            null,
            2,
          ),
        );
      } finally {
        await h.close();
      }
    }, 60_000);

    async function sql(text: string, values: unknown[] = []) {
      return (await h.read().query(text, values)).rows;
    }
    /** An independent SELECT that is also kept in the readback file. */
    async function read(label: string, text: string, values: unknown[] = []) {
      const rows = await sql(text, values);
      observations.push({ label, rows });
      return rows;
    }

    async function context(s: Session): Promise<Context> {
      const session = await h.repository.findSessionById(s.sid);
      ok(session);
      const ctx: Context = h.makeCtx(s, randomUUID());
      ctx.trustedContext.sessionVersion = session.sessionVersion;
      ctx.trustedContext.inputEpoch = session.inputEpoch;
      ctx.authorizedOrderIds = await authorization.listAuthorizedOrderIds(
        s.sid,
        s.scopeId,
      );
      return ctx;
    }

    async function tool(s: Session, call: VoiceAgentToolCall) {
      const result = await h.ports.executeToolCall(call, await context(s));
      expect(result.outcome, result.error_message).toBe("ok");
      return result.data;
    }

    /** Play the readback to the end, then answer yes. */
    async function confirm(s: Session, proposal: unknown) {
      const proposal_ref = ref(proposal);
      const shown = await tool(s, {
        name: "present_confirmation",
        args: { proposal_ref },
      });
      const confirmationId = ref(shown.confirmation_id);
      const answer = await captureR03CallerEvidence(
        s.sid,
        confirmationId,
        (playback) =>
          h.confirmation.markProposalReadbackCompleted({
            voiceSessionId: s.sid,
            confirmationId,
            ...playback,
          }),
      );
      const send = (ctx: Context) =>
        h.ports.executeToolCall(
          {
            name: "respond_to_confirmation",
            args: { proposal_ref, decision: "confirm" },
          },
          { ...ctx, trustedContext: { ...ctx.trustedContext, ...answer } },
        );
      const first = await context(s);
      const result = await send(first);
      expect(result.outcome, result.error_message).toBe("ok");
      return {
        data: result.data,
        /** The same answer again: the same request, then a new one. */
        async repeat() {
          for (const ctx of [first, await context(s)])
            expect(await send(ctx)).toMatchObject({
              outcome: "ok",
              data: { receipt_status: "succeeded", idempotent_replay: true },
            });
        },
      };
    }

    async function book(s: Session, timing: Timing) {
      const task_ref = randomUUID();
      async function stop(
        field: "pickup" | "dropoff",
        lat: number,
        lng: number,
      ) {
        const place = h.place(`Synthetic ${field}`, lat, lng);
        const saved = await h.repository.upsertLocationTask({
          voiceSessionId: s.sid,
          taskRef: task_ref,
          field,
          locationTaskRef: randomUUID(),
          resolutionState: "operationally_validated",
          currentClues: [],
          rejectedCandidateRefs: [],
          candidates: [],
          selectedCandidateRef: place.selectedCandidateId,
          locationRef: randomUUID(),
          locationKind: "street_address",
          resolvedLocation: place,
          pickupPlan: null,
          operationalStatus: "eligible",
          expiresAt: place.validUntil,
        });
        return ref(saved?.locationRef);
      }
      const prepared = await tool(s, {
        name: "prepare_booking",
        args: {
          task_ref,
          pickup_location_ref: await stop("pickup", 25.055, 121.525),
          dropoff_location_ref: await stop("dropoff", 25.0375, 121.5637),
          timing,
          passenger_count: 1,
        },
      });
      return ref((await confirm(s, prepared.proposal_ref)).data.booking_ref);
    }

    const tomorrow = new Date(Date.now() + 86_400_000).toLocaleDateString(
      "en-CA",
      { timeZone: "Asia/Taipei" },
    );
    function tomorrowAt(time: string) {
      return {
        mode: "scheduled" as const,
        pickup_at: `${tomorrow}T${time}:00+08:00`,
        time_zone: "Asia/Taipei" as const,
      };
    }

    /** Fixture: a trip booked just now becomes one that ended yesterday. */
    async function bookYesterday(s: Session) {
      const id = await book(s, { mode: "on_demand" });
      const at = new Date(Date.now() - 86_400_000).toISOString();
      await sql(
        `UPDATE ops.phase1_owned_orders
         SET status='completed', created_at=$2::timestamptz, updated_at=$2::timestamptz,
             record=record || $3::jsonb
         WHERE order_id=$1`,
        [id, at, { status: "completed", createdAt: at, updatedAt: at }],
      );
      return id;
    }

    /** Fixture: another call to the same brand. SQL places it in the scope and
     * on the line of the earlier call, because a call whose line belongs to
     * another brand is refused. The grant row stands for a passed OTP check. */
    async function laterCall(earlier: Session, bookings: string[] = []) {
      const later = await h.seedSession();
      await sql(
        `UPDATE voice.session l SET resource_scope_id=e.resource_scope_id, line_binding_id=e.line_binding_id
         FROM voice.session e WHERE l.voice_session_id=$1 AND e.voice_session_id=$2`,
        [later.sid, earlier.sid],
      );
      if (bookings.length)
        await h.repository.createIdentityGrant({
          grantRef: randomUUID(),
          voiceSessionId: later.sid,
          purpose: "booking_access",
          subjectRef: "synthetic",
          actorRole: "booker",
          contactRef: null,
          maskedDestination: "***",
          verifiedMethod: "otp",
          accountVerified: false,
          allowedResourceRefs: bookings,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        });
      return { ...later, scopeId: earlier.scopeId, brandId: earlier.brandId };
    }

    /** Fixture: supply without the matching step. The production bundle,
     * workflow writer and paired reservations store the assignment. A
     * scheduled order needs an open hold first. Whether a phone booking gets
     * one is DEV-FIX-2F622F45761AA8DE, so SQL opens it and nothing here
     * asserts it. */
    async function assign(orderId: string) {
      await sql(
        `UPDATE ops.phase1_owned_orders
         SET record=record || '{"reservationHoldStatus":"requested"}'
         WHERE order_id=$1 AND dispatch_semantics='reservation'`,
        [orderId],
      );
      const vehicleId = randomUUID();
      const driverId = randomUUID();
      return h.orders.withTransaction(async (tx) => {
        const { order } = await h.orders.loadOrderCancellationForUpdate(
          tx,
          orderId,
        );
        const bundle = await h.service["buildDispatchAssignmentBundle"](
          {
            dispatchJobId: randomUUID(),
            orderId,
            mode: "auto",
            status: "matching",
            createdAt: order.createdAt,
            updatedAt: order.updatedAt,
            latestEtaMinutes: null,
          },
          order,
          vehicleId,
          driverId,
        );
        await h.orders.persistOrderWorkflow(tx, {
          orders: [bundle.order],
          dispatchJobs: [bundle.dispatchJob],
          dispatchAssignments: [bundle.assignment],
          driverTasks: [bundle.task],
          dispatchAttempts: [bundle.dispatchAttempt],
          dispatchTraceLogs: bundle.traceLogs,
        });
        const { assignmentId, acceptanceDeadline } = bundle.assignment;
        await h.orders.reserveDispatchResources(tx, {
          orderId,
          assignmentId,
          driverId,
          vehicleId,
          expiresAt: acceptanceDeadline ?? null,
        });
        return assignmentId;
      });
    }

    /** Every operation of a call with what it stored. */
    function operations(s: Session) {
      return read(
        "operations of this call with confirmation, links and events",
        `SELECT i.operation_ref, i.effect, i.status, i.bound_order_id, i.target_resource_ref,
           (SELECT json_agg(c.state) FROM voice.confirmation c WHERE c.intent_id=i.intent_id) AS confirmations,
           (SELECT json_agg(l.resource_type || ' ' || l.resource_ref)
              FROM voice.call_resource_link l WHERE l.intent_id=i.intent_id) AS links,
           (SELECT json_agg(json_build_object('type', e.event_type, 'data', e.public_projection))
              FROM voice.application_event e
             WHERE e.voice_session_id=i.voice_session_id AND e.operation_ref=i.operation_ref) AS events
         FROM voice.intent i WHERE i.voice_session_id=$1 ORDER BY i.effect`,
        [s.sid],
      );
    }

    /** One committed case operation, as `operations` returns it. */
    function caseOperation(
      effect: string,
      operation: unknown,
      caseRef: string,
    ) {
      return {
        operation_ref: operation,
        effect,
        status: "committed",
        bound_order_id: null,
        target_resource_ref: caseRef,
        confirmations: ["consumed"],
        links: [`customer_case ${caseRef}`],
        events: [
          {
            type: `${effect}_completed`,
            data: {
              effect,
              case_ref: caseRef,
              operation_ref: operation,
              receipt_status: "succeeded",
            },
          },
        ],
      };
    }

    async function caseRows(caseRef: string) {
      return {
        cases: await read(
          "case row",
          "SELECT * FROM crm.phase1_complaint_cases WHERE case_no=$1",
          [caseRef],
        ),
        timeline: await read(
          "case timeline",
          "SELECT * FROM crm.phase1_complaint_timelines WHERE case_no=$1 ORDER BY created_at, entry_id",
          [caseRef],
        ),
        commands: await read(
          "case commands",
          "SELECT command_key, action, status, timeline_snapshot FROM crm.phase1_complaint_pending_commits WHERE case_no=$1 ORDER BY created_at",
          [caseRef],
        ),
      };
    }

    /** The whole business database, to see everything one step writes. */
    async function everyRow() {
      const tables = await sql(
        `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
         WHERE schemaname IN ('voice','ops','crm','admin') ORDER BY 1`,
      );
      const all: Tables = {};
      for (const { name } of tables)
        all[name] = (
          await sql(`SELECT to_jsonb(t)::text AS row FROM ${name} t ORDER BY 1`)
        ).map(({ row }) => row);
      return all;
    }
    /** Rows of `a` that `b` does not have. */
    function only(a: Tables, b: Tables, tables = Object.keys(a)) {
      return tables.flatMap((table) => {
        const known = new Set(b[table]);
        return a[table]!.filter((row) => !known.has(row)).map((row) => ({
          table,
          row: JSON.parse(row) as Record<string, unknown>,
        }));
      });
    }

    it("VA-L05: a lost-property case for yesterday's trip and tomorrow's order moved to 09:30 commit in one call with their own operation records", async () => {
      const earlier = await h.seedSession();
      const yesterdayId = await bookYesterday(earlier);
      const tomorrowId = await book(earlier, tomorrowAt("08:00"));
      const s = await laterCall(earlier, [yesterdayId, tomorrowId]);
      const order = (id: string) =>
        sql("SELECT * FROM ops.phase1_owned_orders WHERE order_id=$1", [id]);
      const yesterdayRow = await order(yesterdayId);
      const tomorrowRow = await order(tomorrowId);

      // The change is prepared first and waits while the case is filed.
      const change = await tool(s, {
        name: "prepare_booking_change",
        args: {
          booking_ref: tomorrowId,
          changes: { timing: tomorrowAt("09:30") },
        },
      });
      const lost = await tool(s, {
        name: "prepare_customer_case",
        args: {
          mode: "create",
          category: "lost_property",
          booking_ref: yesterdayId,
          description: "synthetic black folding umbrella",
        },
      });
      expect(lost.operation_ref).not.toBe(change.operation_ref);
      expect(lost.task_ref).not.toBe(change.task_ref);
      const caseRef = ref((await confirm(s, lost.proposal_ref)).data.case_ref);
      expect(await order(tomorrowId)).toEqual(tomorrowRow);
      expect(
        (await h.repository.findProposalByRef(ref(change.proposal_ref)))
          ?.status,
      ).toBe("prepared");
      await confirm(s, change.proposal_ref);

      expect(
        await read(
          "the case belongs to yesterday's trip",
          `SELECT record->>'category' AS category, record->>'relatedOrderId' AS order_id,
             record->>'relatedCallId' AS call_id
           FROM crm.phase1_complaint_cases WHERE case_no=$1`,
          [caseRef],
        ),
      ).toEqual([
        {
          category: "lost_and_found",
          order_id: yesterdayId,
          call_id: s.callId,
        },
      ]);
      expect(
        await read(
          "only tomorrow's order moved, to 09:30",
          `SELECT order_id, status, aggregate_version,
             (record->>'reservationWindowStart')::timestamptz AS pickup_at
           FROM ops.phase1_owned_orders WHERE order_id=$1`,
          [tomorrowId],
        ),
      ).toEqual([
        {
          order_id: tomorrowId,
          status: tomorrowRow[0].status,
          aggregate_version: 2,
          pickup_at: new Date(`${tomorrow}T09:30:00+08:00`),
        },
      ]);
      expect(await order(yesterdayId)).toEqual(yesterdayRow);
      expect(await operations(s)).toEqual([
        {
          operation_ref: change.operation_ref,
          effect: "change_booking",
          status: "committed",
          bound_order_id: tomorrowId,
          target_resource_ref: tomorrowId,
          confirmations: ["consumed"],
          links: [`order ${tomorrowId}`],
          events: [
            {
              type: "change_booking_completed",
              data: expect.objectContaining({
                booking_ref: tomorrowId,
                operation_ref: change.operation_ref,
                receipt_status: "succeeded",
              }),
            },
          ],
        },
        caseOperation("create_customer_case", lost.operation_ref, caseRef),
      ]);
      for (const [operation_ref, resource_ref] of [
        [change.operation_ref, tomorrowId],
        [lost.operation_ref, caseRef],
      ])
        expect(
          await tool(s, {
            name: "get_operation_status",
            args: { operation_ref: ref(operation_ref) },
          }),
        ).toMatchObject({ operation_ref, resource_ref, status: "succeeded" });
    });

    it("VA-L06: with both orders assigned, cancelling the later one releases its driver and vehicle and changes no row of the earlier one", async () => {
      const s = await h.seedSession();
      const early = await book(s, tomorrowAt("09:00"));
      const late = await book(s, tomorrowAt("14:00"));
      const earlyAssignment = await assign(early);
      const lateAssignment = await assign(late);
      const held = await dispatchSnapshot(h, earlyAssignment, false);
      await dispatchSnapshot(h, lateAssignment, false);

      const preview = await tool(s, {
        name: "prepare_booking_cancellation",
        args: { booking_ref: late },
      });
      const before = await everyRow();
      await confirm(s, preview.proposal_ref);
      const after = await everyRow();

      observations.push({
        label: "later assignment, driver task and reservations",
        rows: await dispatchSnapshot(h, lateAssignment, true),
      });
      observations.push({
        label: "earlier assignment, driver task and reservations",
        rows: await dispatchSnapshot(h, earlyAssignment, false),
      });
      expect(observations.at(-1)!.rows).toEqual(held);
      expect(
        await read(
          "both orders after the cancellation",
          "SELECT order_id, status, aggregate_version FROM ops.phase1_owned_orders WHERE order_id IN ($1,$2) ORDER BY status",
          [early, late],
        ),
      ).toEqual([
        { order_id: early, status: "assigned", aggregate_version: 1 },
        { order_id: late, status: "cancelled", aggregate_version: 2 },
      ]);
      // Whole rows: order, job, attempt, assignment, task, trace, reservation.
      const operational = Object.keys(before).filter((t) =>
        t.startsWith("ops."),
      );
      const touched = [
        ...only(before, after, operational),
        ...only(after, before, operational),
      ];
      expect(touched.map(({ table }) => table)).toContain(
        "ops.phase1_owned_orders",
      );
      expect(new Set(touched.map(({ row }) => row.order_id))).toEqual(
        new Set([late]),
      );
    });

    it("VA-B04: a confirmed cancellation stores one completed event and one dispatch trace, and repeating the confirmation stores nothing", async () => {
      const s = await h.seedSession();
      const id = await book(s, { mode: "on_demand" });
      const assignment = await assign(id);
      const preview = await tool(s, {
        name: "prepare_booking_cancellation",
        args: { booking_ref: id },
      });
      const before = await everyRow();
      const cancelled = await confirm(s, preview.proposal_ref);
      const after = await everyRow();
      await dispatchSnapshot(h, assignment, true);

      // An ordinary taxi has no passenger notice in the consumer outbox, and
      // the cancellation queues no work item. These two rows are all there is.
      const written = only(after, before, [
        "ops.consumer_notification_outbox",
        "ops.phase1_dispatch_trace_logs",
        "voice.application_event",
        "voice.work_item",
      ]);
      observations.push({ label: "outbox and event rows", rows: written });
      expect(written).toEqual([
        {
          table: "ops.phase1_dispatch_trace_logs",
          row: expect.objectContaining({
            order_id: id,
            event_type: "order.cancelled",
            record: expect.objectContaining({
              orderId: id,
              eventType: "order.cancelled",
              details: { reason: "passenger_requested" },
            }),
          }),
        },
        {
          table: "voice.application_event",
          row: expect.objectContaining({
            voice_session_id: s.sid,
            event_type: "cancel_booking_completed",
            task_ref: preview.task_ref,
            operation_ref: preview.operation_ref,
            resource_version: "2",
            public_projection: cancelled.data,
          }),
        },
      ]);
      expect(cancelled.data).toMatchObject({
        booking_ref: id,
        operation_ref: preview.operation_ref,
        status: "cancelled",
        receipt_status: "succeeded",
      });

      await cancelled.repeat();
      expect(await everyRow()).toEqual(after);
    });

    it("VA-B07: a confirmed complaint creates a phone case tied to its call and trip, with one opening timeline entry and its operation record", async () => {
      const earlier = await h.seedSession();
      const trip = await bookYesterday(earlier);
      const s = await laterCall(earlier, [trip]);
      const prepared = await tool(s, {
        name: "prepare_customer_case",
        args: {
          mode: "create",
          category: "complaint",
          booking_ref: trip,
          description: "synthetic complaint about the driver's manner",
        },
      });
      const caseRef = ref(
        (await confirm(s, prepared.proposal_ref)).data.case_ref,
      );

      const { cases, timeline, commands } = await caseRows(caseRef);
      expect(cases).toEqual([
        expect.objectContaining({
          case_no: caseRef,
          status: "new",
          record: expect.objectContaining({
            caseSource: "phone",
            category: "driver_service",
            relatedOrderId: trip,
            relatedCallId: s.callId,
            description: "synthetic complaint about the driver's manner",
            status: "new",
            resolutionCode: null,
          }),
        }),
      ]);
      expect(timeline).toEqual([
        expect.objectContaining({
          action: "case_created",
          created_at: cases[0].created_at,
          record: expect.objectContaining({
            caseNo: caseRef,
            action: "case_created",
            note: "Created driver_service complaint from phone.",
          }),
        }),
      ]);
      expect(commands).toEqual([
        {
          command_key: expect.any(String),
          action: "create_complaint_case",
          status: "confirmed",
          timeline_snapshot: [timeline[0].record],
        },
      ]);
      expect(await operations(s)).toEqual([
        caseOperation("create_customer_case", prepared.operation_ref, caseRef),
      ]);
    });

    it("VA-B08: a confirmed note adds exactly one timeline entry once, and another call cannot add to the case", async () => {
      const s = await h.seedSession();
      const trip = await book(s, { mode: "on_demand" });
      const created = await tool(s, {
        name: "prepare_customer_case",
        args: {
          mode: "create",
          category: "lost_property",
          booking_ref: trip,
          description: "synthetic glasses",
        },
      });
      const caseRef = ref(
        (await confirm(s, created.proposal_ref)).data.case_ref,
      );
      const opened = await caseRows(caseRef);

      const note = await tool(s, {
        name: "prepare_customer_case",
        args: {
          mode: "append",
          category: "lost_property",
          case_ref: caseRef,
          description: "synthetic dark blue glasses case",
        },
      });
      expect(note.operation_ref).not.toBe(created.operation_ref);
      const appended = await confirm(s, note.proposal_ref);
      const noted = await caseRows(caseRef);
      expect(noted.timeline).toEqual([
        ...opened.timeline,
        expect.objectContaining({
          action: "case_note_added",
          record: expect.objectContaining({
            caseNo: caseRef,
            note: "synthetic dark blue glasses case",
          }),
        }),
      ]);
      expect(noted.commands).toEqual([
        ...opened.commands,
        {
          command_key: expect.any(String),
          action: "add_complaint_case_note",
          status: "confirmed",
          timeline_snapshot: [noted.timeline[1].record],
        },
      ]);
      expect(await operations(s)).toEqual([
        // The call keeps one link per case, made when the case was opened.
        {
          ...caseOperation("append_customer_case", note.operation_ref, caseRef),
          links: null,
        },
        expect.objectContaining({ effect: "create_booking" }),
        caseOperation("create_customer_case", created.operation_ref, caseRef),
      ]);

      const stored = await everyRow();
      await appended.repeat();
      expect(await everyRow()).toEqual(stored);

      // Same brand, with a trip and a case of its own. Only this case is foreign.
      const other = await laterCall(s);
      const ownTrip = await book(other, { mode: "on_demand" });
      const own = await tool(other, {
        name: "prepare_customer_case",
        args: {
          mode: "create",
          category: "lost_property",
          booking_ref: ownTrip,
          description: "synthetic scarf",
        },
      });
      const ownCase = ref(
        (await confirm(other, own.proposal_ref)).data.case_ref,
      );
      const append = (case_ref: string) =>
        ({
          name: "prepare_customer_case",
          args: {
            mode: "append",
            category: "lost_property",
            case_ref,
            booking_ref: ownTrip,
            description: "synthetic foreign note",
          },
        }) as const;
      const untouched = await everyRow();
      for (const foreign of [caseRef, "CASE-DOES-NOT-EXIST"]) {
        const refused = await h.ports.executeToolCall(
          append(foreign),
          await context(other),
        );
        observations.push({ label: "foreign note refused", rows: [refused] });
        expect(refused).toMatchObject({
          outcome: "rejected",
          error_code: "RESOURCE_NOT_ACCESSIBLE",
        });
      }
      expect(await everyRow()).toEqual(untouched);
      expect(await caseRows(caseRef)).toEqual(noted);
      await tool(other, append(ownCase));
    });
  },
);
