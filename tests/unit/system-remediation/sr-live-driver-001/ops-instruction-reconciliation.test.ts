import { describe, expect, it } from "vitest";
import {
  isValidReferenceId,
  parseUtcTimestampUs,
} from "../../../e2e/system-remediation/sr-live-driver-001/evidence";
import {
  checkOpsDetail,
  checkOpsReadback,
  getSingleExplicitRequestId,
  hasApiEnvelopeError,
  hasBodylessSuccessHttpStatus,
  isRetryableApiEnvelopeError,
  type OpsDetail,
  type OpsReadback,
} from "../../../e2e/system-remediation/sr-live-driver-001/ops-instruction-reconciliation";

// These are projections of the proof_required instruction, the Trip confirmation
// and the owned task write. The loader tests exercise both platforms end to end.
function proofCase() {
  const binding = {
    platform: "ANDROID" as const,
    device_alias: "driver-android-01",
    build_receipt_ref: "BUILD-AND-01",
    source_SHA: "a".repeat(40),
    observed_runtime_SHA: "b".repeat(40),
    synthetic_task_event_ref: "ORDER-01",
  };
  const instructionId = "inst:task:TASK-01:proof_required";
  const ops_detail: OpsDetail = {
    instruction: {
      ...binding,
      observedAt: "2026-12-13T10:13:01Z",
      value: {
        instructionId,
        kind: "proof_required",
        severity: "warning",
        driverId: "DRIVER-01",
        taskId: "TASK-01",
        orderId: "ORDER-01",
        platformCode: null,
        effectiveAt: "2026-12-13T10:12:59Z",
        expiresAt: "2026-12-13T10:13:02.000001Z",
        availableActions: [
          { action: "complete", enabled: true, riskLevel: "medium" },
        ],
      },
    },
    screen: {
      ...binding,
      instructionId,
      surface: "trip",
      driverId: "DRIVER-01",
      action: "complete",
      resourceType: "driver_task",
      resourceId: "TASK-01",
      requestId: "REQ-01",
      submittedAt: "2026-12-13T10:13:02Z",
      displayedAt: "2026-12-13T10:13:04Z",
      banner: { status: "completed", actionId: "REQ-01", auditId: "AUD-01" },
    },
  };
  const readback: OpsReadback = {
    ...binding,
    state: "completed",
    actionReceipt: {
      actionId: "REQ-01",
      auditId: "AUD-01",
      requestId: "REQ-01",
      actorId: "DRIVER-01",
      resourceType: "driver_task",
      resourceId: "TASK-01",
      status: "completed",
      actionName: "driver_complete_task",
      createdAt: "2026-12-13T10:13:03Z",
    },
  };
  const row = {
    ...binding,
    scenario: "proof_photo_capture_and_readback",
    UTC_start: "2026-12-13T10:13:00Z",
    UTC_end: "2026-12-13T10:13:06Z",
    ops_detail,
  };
  return { row, readback, observedAt: "2026-12-13T10:13:05Z" };
}

type Sample = ReturnType<typeof proofCase>;
function issue({ row, readback, observedAt }: Sample) {
  const detail = checkOpsDetail(row, parseUtcTimestampUs, isValidReferenceId);
  if (typeof detail === "string") return detail;
  return checkOpsReadback(
    detail,
    readback,
    parseUtcTimestampUs(observedAt),
    parseUtcTimestampUs,
  );
}

describe("redacted DriverOpsInstruction and ActionReceipt joins", () => {
  it("accepts the enabled action just before expiry and allows a later receipt", () => {
    expect(issue(proofCase())).toBeNull();
  });

  describe("retained write response", () => {
    const { row, readback, observedAt } = proofCase();
    const { actionReceipt } = readback;
    function check(
      obj: Record<string, unknown>,
      meta: Record<string, unknown> | null,
    ) {
      return checkOpsReadback(
        row.ops_detail,
        readback,
        parseUtcTimestampUs(observedAt),
        parseUtcTimestampUs,
        [{ obj, meta }],
      );
    }

    describe("retained screen projection", () => {
      const { screen } = row.ops_detail;
      it.each([
        [{ request_id: "REQ-02" }, "OPS_RECEIPT_MISMATCH"],
        [
          { banner: { ...screen.banner, audit_id: "AUD-02" } },
          "OPS_RECEIPT_MISMATCH",
        ],
        [{ resource_type: "platform_presence" }, "OPS_RESOURCE_MISMATCH"],
        [{ instruction_id: "OTHER" }, "OPS_RESOURCE_MISMATCH"],
        [{ surface: "platform-presence" }, "OPS_RESOURCE_MISMATCH"],
        [{ submitted_at: screen.displayedAt }, "INVALID_OPS_TIMELINE"],
        [{ displayedAt: screen.submittedAt }, "INVALID_OPS_TIMELINE"],
        [
          { banner: { ...screen.banner, source_sha: "c".repeat(40) } },
          "OPS_CAPTURE_MISMATCH",
        ],
      ] as const)(
        "checks explicit screen or banner fields %j",
        (change, code) => {
          expect(check({ ...screen, ...change }, null)).toBe(code);
        },
      );
      it("accepts just the visible fields and equivalent UTC times", () => {
        expect(
          check(
            { banner: screen.banner, displayed_at: "2026-12-13T10:13:04.000Z" },
            null,
          ),
        ).toBeNull();
      });
    });

    describe("retained ops_detail sibling group", () => {
      const { instruction, screen } = row.ops_detail;
      function checkGroup(
        instFields: Record<string, unknown> = {},
        valueFields: Record<string, unknown> = {},
        screenFields: Record<string, unknown> = {},
        bannerFields: Record<string, unknown> = {},
      ) {
        return checkOpsReadback(
          row.ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [
            {
              container: "ops_detail",
              obj: {
                screen: {
                  ...screen,
                  ...screenFields,
                  banner: { ...screen.banner, ...bannerFields },
                },
                instruction: {
                  ...instruction,
                  ...instFields,
                  value: { ...instruction.value, ...valueFields },
                },
              },
              meta: null,
            },
          ],
        );
      }
      it("rejects mismatched provenance, time and instructionId in the same ops_detail", () => {
        expect(checkGroup({ device_alias: "driver-ios-01" })).toBe(
          "OPS_CAPTURE_MISMATCH",
        );
        expect(checkGroup({ platform: "IOS" })).toBe("OPS_CAPTURE_MISMATCH");
        expect(checkGroup({ observedAt: screen.displayedAt })).toBe(
          "INVALID_OPS_TIMELINE",
        );
        expect(checkGroup({}, { effectiveAt: screen.displayedAt })).toBe(
          "INVALID_OPS_TIMELINE",
        );
        expect(
          checkGroup({}, { instructionId: "inst:task:OTHER:proof_required" }),
        ).toBe("OPS_RESOURCE_MISMATCH");
      });
      it("keeps matching group and unrelated actions", () => {
        expect(checkGroup()).toBeNull();
        expect(
          checkGroup(
            { device_alias: "driver-ios-01" },
            { instructionId: "inst:task:OTHER:proof_required" },
            { requestId: "REQ-OTHER" },
            { actionId: "REQ-OTHER", auditId: "AUD-OTHER", status: "failed" },
          ),
        ).toBeNull();
      });
    });

    describe("owned task instruction version", () => {
      const { value, observedAt: shownAt } = row.ops_detail.instruction;
      const meta = { requestId: "REQ-READ", timestamp: shownAt };
      const owned = {
        taskId: value.taskId,
        orderId: value.orderId,
        driverId: value.driverId,
        sourcePlatform: null,
        status: "proof_pending",
        opsInstructions: [value],
      };
      it("follows startedAt then explicit-null acceptedAt priority", () => {
        expect(
          check(
            {
              ...owned,
              startedAt: "2026-12-13T10:13:00Z",
              acceptedAt: "2026-12-13T10:12:00Z",
            },
            meta,
          ),
        ).toBe("INVALID_OPS_TIMELINE");
        expect(
          check(
            {
              ...owned,
              startedAt: null,
              acceptedAt: "2026-12-13T10:12:00Z",
            },
            meta,
          ),
        ).toBe("INVALID_OPS_TIMELINE");
        expect(
          check(
            {
              ...owned,
              startedAt: "2026-12-13T10:13:00Z",
              acceptedAt: value.effectiveAt,
            },
            meta,
          ),
        ).toBe("INVALID_OPS_TIMELINE");
        expect(
          check(
            {
              ...owned,
              startedAt: value.effectiveAt,
              acceptedAt: "2026-12-13T10:12:00Z",
            },
            meta,
          ),
        ).toBeNull();
        expect(
          check(
            { ...owned, startedAt: null, acceptedAt: value.effectiveAt },
            meta,
          ),
        ).toBeNull();
        expect(
          check({ ...owned, acceptedAt: "2026-12-13T10:12:00Z" }, meta),
        ).toBeNull();
      });

      it("rejects non-null sourcePlatform on same-response owned proof_required record", () => {
        expect(check({ ...owned, sourcePlatform: "drts" }, meta)).toBe(
          "OPS_RESOURCE_MISMATCH",
        );
        expect(check({ ...owned, source_platform: "drts" }, meta)).toBe(
          "OPS_RESOURCE_MISMATCH",
        );
        expect(
          check(
            {
              taskId: value.taskId,
              orderId: value.orderId,
              orderDomain: "owned",
              sourcePlatform: "drts",
              localStatus: "proof_pending",
              updatedAt: value.effectiveAt,
              opsInstructions: [value],
            },
            meta,
          ),
        ).toBeNull();
      });

      it("rejects stale proof_required instruction and actions on completed task response", () => {
        const done = {
          taskId: value.taskId,
          orderId: value.orderId,
          driverId: value.driverId,
          sourcePlatform: null,
          status: "completed",
        };
        expect(check({ ...done, opsInstructions: [value] }, null)).toBe(
          "INVALID_TASK_STATUS_TRANSITION",
        );
        expect(
          check({ ...done, availableActions: value.availableActions }, null),
        ).toBe("OPS_ACTION_NOT_ENABLED");
        expect(check({ ...done, allowedActions: ["complete"] }, null)).toBe(
          "OPS_ACTION_NOT_ENABLED",
        );
        expect(
          check({ ...done, availableActions: [], opsInstructions: [] }, null),
        ).toBeNull();
        expect(
          check(
            {
              ...done,
              opsInstructions: [
                {
                  ...value,
                  instructionId: "inst:task:TASK-OTHER:proof_required",
                  taskId: "TASK-OTHER",
                  orderId: "ORDER-OTHER",
                },
              ],
            },
            null,
          ),
        ).toBeNull();
      });
    });

    describe("retained audit identity", () => {
      const full = { ...actionReceipt, actorType: "ops_user", tenantId: null };
      it.each([{ actor_type: "system" }, { tenant_id: "TEN-02" }])(
        "checks aliases on a single copy %j",
        (change) => {
          expect(check({ actionReceipt: { ...full, ...change } }, null)).toBe(
            "OPS_RECEIPT_MISMATCH",
          );
        },
      );
      it("compares meta and standalone copies in either order, per readback", () => {
        const meta = {
          action_receipt: full,
          request_id: full.requestId,
          timestamp: full.createdAt,
        };
        function compare(actorType: string) {
          const layers = [
            { obj: {}, meta },
            { obj: { ...actionReceipt, actor_type: actorType }, meta: null },
          ];
          for (const history of [layers, [...layers].reverse()]) {
            expect(
              checkOpsReadback(
                row.ops_detail,
                readback,
                parseUtcTimestampUs(observedAt),
                parseUtcTimestampUs,
                history,
              ),
            ).toBe(actorType === "ops_user" ? null : "OPS_RECEIPT_MISMATCH");
          }
        }
        compare("system");
        compare("ops_user");
      });
    });

    it("checks ApiSuccessEnvelope.meta.actionReceipt and its request", () => {
      const meta = {
        requestId: actionReceipt.requestId,
        actionReceipt,
        timestamp: actionReceipt.createdAt,
      };
      expect(check({}, meta)).toBeNull();
      expect(
        check(
          {},
          { ...meta, action_receipt: { ...actionReceipt, status: "failed" } },
        ),
      ).toBe("OPS_RECEIPT_MISMATCH");
      expect(check({}, { ...meta, requestId: "OTHER-01" })).toBe(
        "OPS_RECEIPT_MISMATCH",
      );
    });

    it("checks offline direct resource status with meta receipt and updatedAt bounds", () => {
      const { ops_detail: offlineDetail } = {
        ops_detail: {
          ...row.ops_detail,
          instruction: {
            ...row.ops_detail.instruction,
            observedAt: "2026-12-13T10:11:27Z",
            value: {
              ...row.ops_detail.instruction.value,
              instructionId:
                "inst:platform:DRIVER-01:forwarder_sandbox:go_offline_required",
              kind: "go_offline_required" as const,
              platformCode: "forwarder_sandbox" as const,
              taskId: null,
              orderId: null,
              effectiveAt: "2026-12-13T10:11:01Z",
              expiresAt: null,
              availableActions: [
                {
                  action: "go_offline" as const,
                  enabled: true,
                  riskLevel: "medium" as const,
                },
              ],
            },
          },
          screen: {
            ...row.ops_detail.screen,
            instructionId:
              "inst:platform:DRIVER-01:forwarder_sandbox:go_offline_required",
            surface: "platform-presence" as const,
            action: "go_offline" as const,
            resourceType: "platform_presence",
            resourceId: "DRIVER-01:forwarder_sandbox",
            submittedAt: "2026-12-13T10:11:28Z",
            displayedAt: "2026-12-13T10:11:30Z",
          },
        },
      };
      const offlineReadback = {
        ...readback,
        state: "offline" as const,
        actionReceipt: {
          ...actionReceipt,
          resourceType: "platform_presence",
          resourceId: "DRIVER-01:forwarder_sandbox",
          actionName: "set_platform_offline",
          createdAt: "2026-12-13T10:11:29Z",
        },
      };
      const offObservedAt = parseUtcTimestampUs("2026-12-13T10:11:45Z");
      const meta = {
        requestId: offlineReadback.actionReceipt.requestId,
        timestamp: "2026-12-13T10:11:29Z",
        actionReceipt: offlineReadback.actionReceipt,
      };
      const checkOffline = (data: Record<string, unknown>) =>
        checkOpsReadback(
          offlineDetail,
          offlineReadback,
          offObservedAt,
          parseUtcTimestampUs,
          [
            {
              obj: { ...data, meta },
              meta,
              container: "other",
            },
          ],
        );
      expect(
        checkOffline({
          driverId: "DRIVER-01",
          canReceiveOrders: false,
          status: "online",
        }),
      ).toBe("OPS_RESOURCE_MISMATCH");
      expect(
        checkOffline({
          driverId: "DRIVER-01",
          canReceiveOrders: false,
          status: "busy",
        }),
      ).toBe("OPS_RESOURCE_MISMATCH");
      expect(
        checkOffline({
          driverId: "DRIVER-01",
          canReceiveOrders: false,
          status: "offline",
          lastOfflineAt: "2026-12-13T10:11:28.5Z",
          updatedAt: "2026-12-13T10:11:45Z",
        }),
      ).toBe("INVALID_OPS_READBACK_TIMELINE");
      expect(
        checkOffline({
          driverId: "DRIVER-01",
          canReceiveOrders: false,
          status: "offline",
          lastOfflineAt: "2026-12-13T10:11:28.5Z",
          updatedAt: "2026-12-13T10:11:28.75Z",
        }),
      ).toBeNull();
      const checkOfflineLayers = (
        layers: Array<{ obj: Record<string, unknown> }>,
      ) =>
        checkOpsReadback(
          offlineDetail,
          offlineReadback,
          offObservedAt,
          parseUtcTimestampUs,
          layers.map(({ obj }) => ({
            obj: { ...obj, meta },
            meta,
            container: "other" as const,
          })),
        );
      expect(
        checkOfflineLayers([
          {
            obj: {
              driverId: "DRIVER-01",
              status: "offline",
              bindingEpoch: "TEST-EPOCH-A",
            },
          },
          {
            obj: {
              driverId: "DRIVER-01",
              status: "offline",
              bindingEpoch: "TEST-EPOCH-B",
            },
          },
        ]),
      ).toBe("OPS_RESOURCE_MISMATCH");
      expect(
        checkOffline({
          driverId: "DRIVER-01",
          status: "offline",
          bindingState: "degraded",
          availableActions: [
            { action: "go_online", enabled: true, riskLevel: "medium" },
          ],
        }),
      ).toBe("OPS_ACTION_NOT_ENABLED");
      expect(
        checkOffline({
          driverId: "DRIVER-01",
          status: "offline",
          bindingState: "degraded",
          availableActions: [
            { action: "go_online", enabled: false, riskLevel: "medium" },
          ],
        }),
      ).toBeNull();
      expect(
        checkOffline({
          driverId: "DRIVER-01",
          status: "offline",
          lastOnlineAt: "2026-12-13T10:11:45Z",
        }),
      ).toBe("INVALID_OPS_READBACK_TIMELINE");
      expect(
        checkOffline({
          driverId: "DRIVER-01",
          status: "offline",
          lastOnlineAt: null,
        }),
      ).toBeNull();
    });

    it("requires the mutation timestamp between creation and display, inclusive", () => {
      const meta = { requestId: actionReceipt.requestId };
      for (const timestamp of [
        actionReceipt.createdAt,
        row.ops_detail.screen.displayedAt,
      ]) {
        expect(check({ actionReceipt }, { ...meta, timestamp })).toBeNull();
      }
      for (const timestamp of [
        undefined,
        "2026-12-13T10:13:02.999999Z",
        "2026-12-13T10:13:04.000001Z",
      ]) {
        expect(
          check({ actionReceipt }, timestamp ? { ...meta, timestamp } : meta),
        ).toBe("INVALID_OPS_READBACK_TIMELINE");
      }
    });

    it("requires a request ID on retained mutation metadata and checks both aliases", () => {
      expect(check({ actionReceipt }, { timestamp: observedAt })).toBe(
        "OPS_RECEIPT_MISMATCH",
      );
      expect(
        check(
          { actionReceipt },
          { requestId: actionReceipt.requestId, request_id: "OTHER-01" },
        ),
      ).toBe("OPS_RECEIPT_MISMATCH");
      expect(
        check(
          { actionReceipt: { ...actionReceipt, audit_id: "OTHER-02" } },
          null,
        ),
      ).toBe("OPS_RECEIPT_MISMATCH");
    });

    it.each([
      { taskId: "TASK-01", task_id: "TASK-02" },
      { order_id: "ORDER-01", orderId: "ORDER-02" },
      { driverId: "DRIVER-01", driver_id: "DRIVER-02" },
      { task_status: "accepted" },
      { localStatus: "on_trip" },
      { orderStatus: "proof_pending" },
    ])(
      "checks all explicit fields on the completion request without a receipt %j",
      (fields) => {
        const meta = {
          requestId: actionReceipt.requestId,
          timestamp: actionReceipt.createdAt,
        };
        expect(check(fields, meta)).toBe("OPS_RESOURCE_MISMATCH");
      },
    );

    describe("proof completion chronology", () => {
      const meta = {
        requestId: actionReceipt.requestId,
        timestamp: row.ops_detail.screen.displayedAt,
      };
      it.each([null, "invalid", "2026-12-13T10:13:03.000001Z"])(
        "rejects invalid or post-audit completedAt %s even when the response is later",
        (completedAt) => {
          expect(check({ actionReceipt, completedAt }, meta)).toBe(
            "INVALID_TASK_STATUS_TRANSITION",
          );
        },
      );
      it("accepts completion at submission but checks both aliases", () => {
        const completedAt = row.ops_detail.screen.submittedAt;
        expect(check({ actionReceipt, completedAt }, meta)).toBeNull();
        expect(
          check(
            {
              actionReceipt,
              completedAt,
              completed_at: actionReceipt.createdAt,
            },
            meta,
          ),
        ).toBe("INCONSISTENT_TASK_COMPLETED_AT");
      });
      it("orders earlier task queries by explicit completion independently of list order", () => {
        const layers = [
          {
            obj: {
              actionReceipt,
              completed_at: row.ops_detail.screen.submittedAt,
            },
            meta,
          },
          {
            obj: { task_id: actionReceipt.resourceId, status: "proof_pending" },
            meta: { request_id: "REQ-02", timestamp: "2026-12-13T10:13:02.5Z" },
          },
        ];
        for (const history of [layers, [...layers].reverse()]) {
          expect(
            checkOpsReadback(
              row.ops_detail,
              readback,
              parseUtcTimestampUs(observedAt),
              parseUtcTimestampUs,
              history,
            ),
          ).toBe("INVALID_TASK_STATUS_TRANSITION");
        }
      });
    });

    describe("retained instruction version", () => {
      const { observedAt: timestamp, value } = row.ops_detail.instruction;
      const meta = { requestId: "REQ-READ", timestamp };
      const enabled = value.availableActions[0]!;
      it.each([
        [
          { expires_at: row.ops_detail.screen.submittedAt },
          "INVALID_OPS_TIMELINE",
        ],
        [
          { effective_at: "2026-12-13T10:13:01.000001Z" },
          "INVALID_OPS_TIMELINE",
        ],
        [{ available_actions: [] }, "OPS_ACTION_NOT_ENABLED"],
        [
          { availableActions: [{ ...enabled, requires_reason: true }] },
          "OPS_ACTION_NOT_ENABLED",
        ],
        [
          { availableActions: [{ ...enabled, risk_level: "high" }] },
          "OPS_ACTION_NOT_ENABLED",
        ],
        [
          { instruction_id: "inst:task:OTHER:proof_required" },
          "OPS_RESOURCE_MISMATCH",
        ],
        [{ taskId: "OTHER" }, "OPS_RESOURCE_MISMATCH"],
      ] as const)("checks conflicting fields %j", (fields, expected) => {
        expect(check({ ...value, ...fields }, meta)).toBe(expected);
      });
      it("matches equivalent UTC instants even without query metadata", () => {
        expect(
          check(
            {
              ...value,
              effectiveAt: "2026-12-13T10:12:59.000000Z",
              availableActions: [],
            },
            null,
          ),
        ).toBe("OPS_ACTION_NOT_ENABLED");
      });
      it("keeps another instruction for the same task separate", () => {
        expect(
          check(
            {
              ...value,
              instructionId: "inst:task:TASK-01:contact_ops",
              kind: "contact_ops",
              availableActions: [],
            },
            meta,
          ),
        ).toBeNull();
      });
      it("checks the task descriptor at display only", () => {
        const item = {
          taskId: value.taskId,
          localStatus: "proof_pending",
          availableActions: [{ ...enabled, enabled: false }],
        };
        expect(check(item, meta)).toBe("OPS_ACTION_NOT_ENABLED");
        expect(
          check(item, { ...meta, timestamp: "2026-12-13T10:13:00Z" }),
        ).toBeNull();
      });
      it.each([
        { allowedActions: ["complete"], allowed_actions: [] },
        { allowedActions: [], allowed_actions: ["complete"] },
        { allowedActions: "complete" },
        {
          allowed_actions: ["complete"],
          availableActions: [enabled],
          available_actions: [],
        },
      ])(
        "rejects a conflicting or malformed task action projection %j",
        (fields) => {
          expect(check({ taskId: value.taskId, ...fields }, meta)).toBe(
            "OPS_ACTION_NOT_ENABLED",
          );
        },
      );
      it("allows an empty action list after completion", () => {
        expect(
          check(
            {
              task_id: value.taskId,
              local_status: "completed",
              allowed_actions: [],
            },
            { ...meta, timestamp: observedAt },
          ),
        ).toBeNull();
      });
    });

    it("allows an independent query and a distinct write but rejects shared audit identity", () => {
      const meta = { requestId: "REQ-02" };
      const other = {
        ...actionReceipt,
        actionName: "driver_accept_task",
        auditId: "AUD-02",
        actionId: meta.requestId,
        requestId: meta.requestId,
      };
      expect(check({ taskId: "TASK-01" }, meta)).toBeNull();
      expect(check({ actionReceipt: other }, meta)).toBeNull();
      expect(
        check(
          { actionReceipt: { ...other, auditId: actionReceipt.auditId } },
          meta,
        ),
      ).toBe("OPS_RECEIPT_MISMATCH");
    });
  });

  it.each([
    "platform",
    "device_alias",
    "build_receipt_ref",
    "source_SHA",
    "observed_runtime_SHA",
    "synthetic_task_event_ref",
  ] as const)(
    "binds %s independently on instruction, screen and server",
    (key) => {
      const other = {
        platform: "IOS",
        device_alias: "driver-android-02",
        build_receipt_ref: "BUILD-AND-02",
        source_SHA: "c".repeat(40),
        observed_runtime_SHA: "d".repeat(40),
        synthetic_task_event_ref: "ORDER-02",
      };
      for (const part of ["instruction", "screen", "server"] as const) {
        const sample = proofCase();
        const target =
          part === "server" ? sample.readback : sample.row.ops_detail[part];
        Object.assign(target, { [key]: other[key] });
        expect(issue(sample), part).toBe(
          part === "server" ? "INVALID_OPS_READBACK" : "OPS_CAPTURE_MISMATCH",
        );
      }
    },
  );

  const changes: Array<[string, string, (sample: Sample) => void]> = [
    [
      "none is hidden",
      "UNSUPPORTED_OPS_INSTRUCTION",
      ({ row }) => {
        row.ops_detail.instruction.value.kind = "none";
      },
    ],
    [
      "wrong driver",
      "INVALID_OPS_INSTRUCTION",
      ({ row }) => {
        row.ops_detail.screen.driverId = "DRIVER-02";
      },
    ],
    [
      "different instruction",
      "INVALID_OPS_INSTRUCTION",
      ({ row }) => {
        row.ops_detail.screen.instructionId =
          "inst:task:TASK-02:proof_required";
      },
    ],
    [
      "foreign order",
      "OPS_RESOURCE_MISMATCH",
      ({ row }) => {
        row.ops_detail.instruction.value.orderId = "ORDER-02";
      },
    ],
    [
      "forwarded task",
      "OPS_RESOURCE_MISMATCH",
      ({ row }) => {
        row.ops_detail.instruction.value.platformCode = "uber";
      },
    ],
    [
      "order as task",
      "OPS_RESOURCE_MISMATCH",
      ({ row, readback }) => {
        row.ops_detail.screen.resourceId = readback.actionReceipt.resourceId =
          "ORDER-01";
      },
    ],
    [
      "unrelated action",
      "OPS_RESOURCE_MISMATCH",
      ({ row }) => {
        row.ops_detail.screen.action = "accept";
      },
    ],
    [
      "disabled",
      "OPS_ACTION_NOT_ENABLED",
      ({ row }) => {
        row.ops_detail.instruction.value.availableActions[0]!.enabled = false;
      },
    ],
    [
      "missing descriptor",
      "OPS_ACTION_NOT_ENABLED",
      ({ row }) => {
        row.ops_detail.instruction.value.availableActions = [];
      },
    ],
    [
      "conflicting descriptors",
      "OPS_ACTION_NOT_ENABLED",
      ({ row }) => {
        row.ops_detail.instruction.value.availableActions.push({
          action: "complete",
          riskLevel: "medium",
          enabled: false,
        });
      },
    ],
    [
      "effective after display",
      "INVALID_OPS_TIMELINE",
      ({ row }) => {
        row.ops_detail.instruction.value.effectiveAt =
          "2026-12-13T10:13:01.000001Z";
      },
    ],
    [
      "expires at submission",
      "INVALID_OPS_TIMELINE",
      ({ row }) => {
        row.ops_detail.instruction.value.expiresAt =
          row.ops_detail.screen.submittedAt;
      },
    ],
    [
      "invalid calendar date",
      "INVALID_OPS_TIMELINE",
      ({ row }) => {
        row.ops_detail.instruction.value.expiresAt = "2027-02-29T00:00:00Z";
      },
    ],
    [
      "action before instruction",
      "INVALID_OPS_TIMELINE",
      ({ row }) => {
        row.ops_detail.screen.submittedAt = row.UTC_start;
      },
    ],
    [
      "screen outside scenario",
      "INVALID_OPS_TIMELINE",
      ({ row }) => {
        row.ops_detail.screen.displayedAt = "2026-12-13T10:13:06.000001Z";
      },
    ],
    [
      "receipt before submission",
      "INVALID_OPS_READBACK_TIMELINE",
      ({ row, readback }) => {
        readback.actionReceipt.createdAt =
          row.ops_detail.instruction.observedAt;
      },
    ],
    [
      "receipt after banner",
      "INVALID_OPS_READBACK_TIMELINE",
      ({ readback, observedAt }) => {
        readback.actionReceipt.createdAt = observedAt;
      },
    ],
    [
      "readback before banner",
      "INVALID_OPS_READBACK_TIMELINE",
      (s) => {
        s.observedAt = s.readback.actionReceipt.createdAt;
      },
    ],
    [
      "accepted pending proof",
      "OPS_ACTION_PENDING",
      ({ row, readback }) => {
        row.ops_detail.screen.banner.status = readback.actionReceipt.status =
          "accepted";
        readback.state = "proof_pending";
        readback.actionReceipt.actionName =
          "driver_complete_task_proof_pending";
      },
    ],
    [
      "failed",
      "OPS_ACTION_FAILED",
      ({ row, readback }) => {
        row.ops_detail.screen.banner.status = readback.actionReceipt.status =
          "failed";
      },
    ],
    [
      "pending server state",
      "OPS_RECEIPT_MISMATCH",
      ({ readback }) => {
        readback.state = "proof_pending";
      },
    ],
    [
      "conflicting server status",
      "OPS_RECEIPT_MISMATCH",
      ({ readback }) => {
        readback.actionReceipt.status = "failed";
      },
    ],
    [
      "relabelled request",
      "INVALID_OPS_BANNER",
      ({ row, readback }) => {
        row.ops_detail.screen.requestId = readback.actionReceipt.requestId =
          "REQ-02";
      },
    ],
    [
      "placeholder audit",
      "INVALID_OPS_BANNER",
      ({ row, readback }) => {
        row.ops_detail.screen.banner.auditId = readback.actionReceipt.auditId =
          "pending";
      },
    ],
    [
      "missing banner",
      "INVALID_OPS_BANNER",
      ({ row }) => {
        Reflect.deleteProperty(row.ops_detail.screen, "banner");
      },
    ],
    [
      "success flag alone",
      "INVALID_OPS_READBACK",
      ({ readback }) => {
        Object.assign(readback, { actionReceipt: { success: true } });
      },
    ],
    [
      "shadow status",
      "INVALID_OPS_READBACK",
      ({ readback }) => {
        Object.assign(readback.actionReceipt, { success: false });
      },
    ],
  ];
  it.each(changes)("rejects %s", (_name, expected, change) => {
    const sample = proofCase();
    change(sample);
    expect(issue(sample)).toBe(expected);
  });

  it.each([
    "actionId",
    "auditId",
    "requestId",
    "actorId",
    "resourceType",
    "resourceId",
    "actionName",
    "status",
    "createdAt",
  ] as const)("rejects missing or substituted server %s", (field) => {
    const sample = proofCase();
    Reflect.deleteProperty(sample.readback.actionReceipt, field);
    expect(issue(sample)).not.toBeNull();
    Object.assign(sample.readback.actionReceipt, { [field]: "OTHER-002" });
    expect(issue(sample)).not.toBeNull();
  });

  function offlineCase() {
    const binding = {
      platform: "ANDROID" as const,
      device_alias: "driver-android-01",
      build_receipt_ref: "BUILD-AND-01",
      source_SHA: "a".repeat(40),
      observed_runtime_SHA: "b".repeat(40),
      synthetic_task_event_ref: "ORDER-01",
    };
    const instructionId =
      "inst:platform:DRIVER-01:forwarder_sandbox:go_offline_required";
    const ops_detail: OpsDetail = {
      instruction: {
        ...binding,
        observedAt: "2026-12-13T10:11:27Z",
        value: {
          instructionId,
          kind: "go_offline_required",
          severity: "warning",
          driverId: "DRIVER-01",
          platformCode: "forwarder_sandbox",
          taskId: null,
          orderId: null,
          effectiveAt: "2026-12-13T10:11:25Z",
          expiresAt: null,
          availableActions: [
            { action: "go_offline", enabled: true, riskLevel: "medium" },
          ],
        },
      },
      screen: {
        ...binding,
        instructionId,
        surface: "platform-presence",
        driverId: "DRIVER-01",
        action: "go_offline",
        resourceType: "platform_presence",
        resourceId: "DRIVER-01:forwarder_sandbox",
        requestId: "REQ-OFF-01",
        submittedAt: "2026-12-13T10:11:28Z",
        displayedAt: "2026-12-13T10:11:30Z",
        banner: {
          status: "completed",
          actionId: "REQ-OFF-01",
          auditId: "AUD-OFF-01",
        },
      },
    };
    const readback: OpsReadback = {
      ...binding,
      state: "offline",
      actionReceipt: {
        actionId: "REQ-OFF-01",
        auditId: "AUD-OFF-01",
        requestId: "REQ-OFF-01",
        actorId: "DRIVER-01",
        resourceType: "platform_presence",
        resourceId: "DRIVER-01:forwarder_sandbox",
        status: "completed",
        actionName: "set_platform_offline",
        createdAt: "2026-12-13T10:11:29Z",
      },
    };
    return { ops_detail, readback, observedAt: "2026-12-13T10:11:31Z" };
  }

  describe("round-18 direct checkOpsReadback regressions", () => {
    it("rejects stale go_offline_required on offline presence summary and keeps empty list", () => {
      const { ops_detail, readback, observedAt } = offlineCase();
      const presence = {
        driverId: "DRIVER-01",
        platformCode: "forwarder_sandbox",
        status: "offline",
        bindingState: "degraded",
        canReceiveOrders: false,
      };
      const meta = { requestId: "REQ-READ-01", timestamp: observedAt };
      expect(
        checkOpsReadback(
          ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: presence,
              meta,
              presenceSummary: {
                driverId: "DRIVER-01",
                presences: [presence],
                opsInstructions: [ops_detail.instruction.value],
              },
            },
          ],
        ),
      ).toBe("OPS_RESOURCE_MISMATCH");
      expect(
        checkOpsReadback(
          ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: presence,
              meta,
              presenceSummary: {
                driverId: "DRIVER-01",
                presences: [presence],
                opsInstructions: [],
              },
            },
          ],
        ),
      ).toBeNull();
    });

    it("rejects same-response proof_required on on_trip task and keeps uninstructed on_trip", () => {
      const { row, readback, observedAt } = proofCase();
      const inst = row.ops_detail.instruction.value;
      const task = {
        taskId: inst.taskId,
        orderId: inst.orderId,
        driverId: inst.driverId,
        sourcePlatform: null,
        status: "on_trip",
        startedAt: inst.effectiveAt,
      };
      const meta = {
        requestId: "REQ-READ-01",
        timestamp: "2026-12-13T10:13:00Z",
      };
      expect(
        checkOpsReadback(
          row.ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [{ obj: { ...task, opsInstructions: [inst] }, meta }],
        ),
      ).toBe("INVALID_TASK_STATUS_TRANSITION");
      expect(
        checkOpsReadback(
          row.ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [{ obj: task, meta }],
        ),
      ).toBeNull();
    });

    it("rejects ineligible/reauth/blank-account contradictions on offline write and keeps eligible positive", () => {
      const { ops_detail, readback, observedAt } = offlineCase();
      const meta = {
        requestId: readback.actionReceipt.requestId,
        timestamp: readback.actionReceipt.createdAt,
      };
      const base = {
        driverId: "DRIVER-01",
        platformCode: "forwarder_sandbox",
        status: "offline",
        canReceiveOrders: false,
        actionReceipt: readback.actionReceipt,
      };
      const goOnline = {
        action: "go_online",
        enabled: true,
        riskLevel: "medium",
      };
      expect(
        checkOpsReadback(
          ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: {
                ...base,
                eligibility: "ineligible",
                availableActions: [goOnline],
              },
              meta,
            },
          ],
        ),
      ).toBe("OPS_ACTION_NOT_ENABLED");
      expect(
        checkOpsReadback(
          ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: {
                ...base,
                reauthRequired: true,
                availableActions: [goOnline],
              },
              meta,
            },
          ],
        ),
      ).toBe("OPS_ACTION_NOT_ENABLED");
      expect(
        checkOpsReadback(
          ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [{ obj: { ...base, accountId: "   " }, meta }],
        ),
      ).toBe("OPS_RESOURCE_MISMATCH");
      expect(
        checkOpsReadback(
          ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: {
                ...base,
                eligibility: "eligible",
                reauthRequired: false,
                availableActions: [goOnline],
              },
              meta,
            },
          ],
        ),
      ).toBeNull();
    });
  });

  describe("round-19 same-version resource actions and offline command bindings", () => {
    it("rejects disabled resource actions alongside same-version instructions at non-shown timestamps", () => {
      const offline = offlineCase();
      const offlineInst = offline.ops_detail.instruction.value;
      const midOffline = offline.ops_detail.instruction.observedAt.replace(
        "27Z",
        "27.5Z",
      );
      const disabledGoOffline = [
        {
          ...offlineInst.availableActions[0]!,
          enabled: false,
          disabledReasonCode: "DRIVER_BUSY",
        },
      ];
      const busyPresence = {
        driverId: offlineInst.driverId,
        platformCode: offlineInst.platformCode,
        status: "busy",
        bindingState: "degraded",
        canReceiveOrders: false,
        availableActions: disabledGoOffline,
      };
      expect(
        checkOpsReadback(
          offline.ops_detail,
          offline.readback,
          parseUtcTimestampUs(offline.observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: busyPresence,
              meta: { requestId: "REQ-READ-01", timestamp: midOffline },
              presenceSummary: {
                driverId: offlineInst.driverId,
                presences: [busyPresence],
                opsInstructions: [offlineInst],
              },
            },
          ],
        ),
      ).toBe("OPS_ACTION_NOT_ENABLED");
      expect(
        checkOpsReadback(
          offline.ops_detail,
          offline.readback,
          parseUtcTimestampUs(offline.observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: {
                ...busyPresence,
                status: "online",
                availableActions: offlineInst.availableActions,
              },
              meta: { requestId: "REQ-READ-01", timestamp: midOffline },
              presenceSummary: {
                driverId: offlineInst.driverId,
                presences: [
                  {
                    ...busyPresence,
                    status: "online",
                    availableActions: offlineInst.availableActions,
                  },
                ],
                opsInstructions: [offlineInst],
              },
            },
          ],
        ),
      ).toBeNull();

      const proof = proofCase();
      const proofInst = proof.row.ops_detail.instruction.value;
      const midProof = "2026-12-13T10:13:01.5Z";
      const disabledComplete = [
        {
          ...proofInst.availableActions[0]!,
          enabled: false,
          disabledReasonCode: "DRIVER_WRITE_FORBIDDEN",
        },
      ];
      const proofTask = {
        driverId: proofInst.driverId,
        taskId: proofInst.taskId,
        orderId: proofInst.orderId,
        sourcePlatform: null,
        status: "proof_pending",
        startedAt: proofInst.effectiveAt,
        availableActions: disabledComplete,
      };
      expect(
        checkOpsReadback(
          proof.row.ops_detail,
          proof.readback,
          parseUtcTimestampUs(proof.observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: { ...proofTask, opsInstructions: [proofInst] },
              meta: { requestId: "REQ-READ-01", timestamp: midProof },
            },
          ],
        ),
      ).toBe("OPS_ACTION_NOT_ENABLED");
      expect(
        checkOpsReadback(
          proof.row.ops_detail,
          proof.readback,
          parseUtcTimestampUs(proof.observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: {
                ...proofTask,
                availableActions: proofInst.availableActions,
                opsInstructions: [proofInst],
              },
              meta: { requestId: "REQ-READ-01", timestamp: midProof },
            },
          ],
        ),
      ).toBeNull();
      // Earlier unrelated snapshot without matching version remains allowed
      expect(
        checkOpsReadback(
          proof.row.ops_detail,
          proof.readback,
          parseUtcTimestampUs(proof.observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: {
                ...proofTask,
                opsInstructions: [
                  { ...proofInst, effectiveAt: "2026-12-13T10:12:58Z" },
                ],
              },
              meta: {
                requestId: "REQ-READ-01",
                timestamp: "2026-12-13T10:13:00Z",
              },
            },
          ],
        ),
      ).toBeNull();
    });

    it("rejects mismatched expectedAccountId and expectedBindingEpoch on same-request offline command", () => {
      const { ops_detail, readback, observedAt } = offlineCase();
      const meta = {
        requestId: readback.actionReceipt.requestId,
        timestamp: readback.actionReceipt.createdAt,
      };
      const response = {
        driverId: "DRIVER-01",
        platformCode: "forwarder_sandbox",
        status: "offline",
        bindingState: "bound_offline",
        canReceiveOrders: false,
        accountId: "TEST-ACCT-A",
        bindingEpoch: "TEST-EPOCH-A",
        actionReceipt: readback.actionReceipt,
      };
      expect(
        checkOpsReadback(
          ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [
            { obj: response, meta },
            {
              obj: {
                platformCode: "forwarder_sandbox",
                expectedAccountId: "TEST-OTHER-B",
                expectedBindingEpoch: "TEST-EPOCH-A",
              },
              meta,
            },
          ],
        ),
      ).toBe("OPS_RESOURCE_MISMATCH");
      expect(
        checkOpsReadback(
          ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [
            { obj: response, meta },
            {
              obj: {
                platform_code: "forwarder_sandbox",
                expected_account_id: "TEST-ACCT-A",
                expected_binding_epoch: "TEST-OTHER-B",
              },
              meta,
            },
          ],
        ),
      ).toBe("OPS_RESOURCE_MISMATCH");
      expect(
        checkOpsReadback(
          ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [
            { obj: response, meta },
            {
              obj: {
                platformCode: "forwarder_sandbox",
                expectedAccountId: "TEST-ACCT-A",
                expected_account_id: "TEST-OTHER-B",
              },
              meta,
            },
          ],
        ),
      ).toBe("OPS_RESOURCE_MISMATCH");
      expect(
        checkOpsReadback(
          ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [
            { obj: response, meta },
            {
              obj: {
                platformCode: "forwarder_sandbox",
                expectedAccountId: "TEST-ACCT-A",
                expectedBindingEpoch: "TEST-EPOCH-A",
              },
              meta,
            },
          ],
        ),
      ).toBeNull();
      expect(
        checkOpsReadback(
          ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [
            { obj: { ...response, bindingEpoch: null }, meta },
            {
              obj: {
                platformCode: "forwarder_sandbox",
                expectedAccountId: "TEST-ACCT-A",
                expectedBindingEpoch: null,
              },
              meta,
            },
          ],
        ),
      ).toBeNull();
      expect(
        checkOpsReadback(
          ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [
            { obj: response, meta },
            {
              obj: {
                platformCode: "forwarder_sandbox",
                expectedAccountId: "TEST-OTHER-B",
                expectedBindingEpoch: "TEST-OTHER-B",
              },
              meta: { requestId: "REQ-OTHER-01", timestamp: observedAt },
            },
          ],
        ),
      ).toBeNull();
    });
  });

  describe("round-20 unified same-version consistency and omitted-driver display checks", () => {
    it("rejects contradictory same-version presence data at non-shown and omitted-driverId display timestamps", () => {
      const offline = offlineCase();
      const offlineInst = offline.ops_detail.instruction.value;
      const shownAt = offline.ops_detail.instruction.observedAt;
      const midOffline = shownAt.replace("27Z", "27.5Z");
      const basePresence = {
        driverId: offlineInst.driverId,
        platformCode: offlineInst.platformCode,
        status: "online",
        bindingState: "degraded",
        canReceiveOrders: false,
        availableActions: offlineInst.availableActions,
      };
      const baseAdapter = {
        platformCode: offlineInst.platformCode,
        status: "degraded",
        lastSyncAt: offlineInst.effectiveAt,
      };
      const runOffline = (
        presence: Record<string, unknown>,
        adapter: Record<string, unknown>,
        timestamp: string,
        omitSummaryDriver = false,
      ) =>
        checkOpsReadback(
          offline.ops_detail,
          offline.readback,
          parseUtcTimestampUs(offline.observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: presence,
              meta: { requestId: "REQ-READ-01", timestamp },
              presenceSummary: {
                ...(omitSummaryDriver
                  ? {}
                  : { driverId: offlineInst.driverId }),
                presences: [presence],
                adapterStatuses: [adapter],
                opsInstructions: [offlineInst],
              },
            },
          ],
        );

      expect(
        runOffline(
          basePresence,
          { ...baseAdapter, lastSyncAt: "2026-12-13T10:11:26Z" },
          midOffline,
        ),
      ).toBe("INVALID_OPS_TIMELINE");
      expect(
        runOffline(
          { ...basePresence, bindingState: "bound_online" },
          { ...baseAdapter, status: "healthy" },
          midOffline,
        ),
      ).toBe("OPS_RESOURCE_MISMATCH");
      expect(
        runOffline(
          { ...basePresence, canReceiveOrders: true },
          baseAdapter,
          midOffline,
        ),
      ).toBe("OPS_RESOURCE_MISMATCH");
      expect(
        runOffline(
          { ...basePresence, accountId: null },
          baseAdapter,
          midOffline,
        ),
      ).toBe("OPS_RESOURCE_MISMATCH");
      expect(runOffline(basePresence, baseAdapter, midOffline)).toBeNull();

      const noDriverPresence: Record<string, unknown> = { ...basePresence };
      delete noDriverPresence.driverId;
      expect(
        runOffline(
          {
            ...noDriverPresence,
            availableActions: [
              {
                ...offlineInst.availableActions[0]!,
                enabled: false,
                disabledReasonCode: "DRIVER_BUSY",
              },
            ],
          },
          baseAdapter,
          shownAt,
          true,
        ),
      ).toBe("OPS_ACTION_NOT_ENABLED");
      expect(
        runOffline(
          { ...noDriverPresence, status: "offline" },
          baseAdapter,
          shownAt,
          true,
        ),
      ).toBe("OPS_RESOURCE_MISMATCH");
      expect(
        runOffline(noDriverPresence, baseAdapter, shownAt, true),
      ).toBeNull();
    });

    it("rejects contradictory same-version proof task timestamps and sourcePlatform at non-shown timestamp", () => {
      const proof = proofCase();
      const proofInst = proof.row.ops_detail.instruction.value;
      const midProof = "2026-12-13T10:13:01.5Z";
      const runProof = (
        obj: Record<string, unknown>,
        taskSummary?: Record<string, unknown>,
      ) =>
        checkOpsReadback(
          proof.row.ops_detail,
          proof.readback,
          parseUtcTimestampUs(proof.observedAt),
          parseUtcTimestampUs,
          [
            {
              obj,
              meta: { requestId: "REQ-READ-01", timestamp: midProof },
              ...(taskSummary ? { taskSummary } : {}),
            },
          ],
        );

      const owned = {
        driverId: proofInst.driverId,
        taskId: proofInst.taskId,
        orderId: proofInst.orderId,
        sourcePlatform: null,
        status: "proof_pending",
        startedAt: proofInst.effectiveAt,
        availableActions: proofInst.availableActions,
      };
      expect(
        runProof({
          ...owned,
          startedAt: "2026-12-13T10:13:26Z",
          opsInstructions: [proofInst],
        }),
      ).toBe("INVALID_OPS_TIMELINE");
      expect(
        runProof({
          ...owned,
          sourcePlatform: "drts",
          opsInstructions: [proofInst],
        }),
      ).toBe("OPS_RESOURCE_MISMATCH");
      expect(runProof({ ...owned, opsInstructions: [proofInst] })).toBeNull();

      const viewItem = {
        driverId: proofInst.driverId,
        taskId: proofInst.taskId,
        orderId: proofInst.orderId,
        orderDomain: "owned",
        localStatus: "proof_pending",
        sourcePlatform: "drts",
        updatedAt: "2026-12-13T10:13:26Z",
        allowedActions: ["complete"],
        availableActions: proofInst.availableActions,
      };
      expect(
        runProof(viewItem, { items: [viewItem], opsInstructions: [proofInst] }),
      ).toBe("INVALID_OPS_TIMELINE");
      expect(
        runProof(
          { ...viewItem, updatedAt: proofInst.effectiveAt },
          {
            items: [{ ...viewItem, updatedAt: proofInst.effectiveAt }],
            opsInstructions: [proofInst],
          },
        ),
      ).toBeNull();
    });
  });

  describe("round-21 summary driverId and explicit receipt actorType checks", () => {
    it("rejects PlatformPresenceSummary driverId mismatch when carrying the same instruction version", () => {
      const offline = offlineCase();
      const offlineInst = offline.ops_detail.instruction.value;
      const shownAt = offline.ops_detail.instruction.observedAt;
      const midOffline = shownAt.replace("27Z", "27.5Z");
      const other = "DRIVER-OTHER";
      const basePresence: Record<string, unknown> = {
        driverId: offlineInst.driverId,
        platformCode: offlineInst.platformCode,
        status: "online",
        bindingState: "degraded",
        canReceiveOrders: false,
        availableActions: offlineInst.availableActions,
      };
      const baseAdapter = {
        platformCode: offlineInst.platformCode,
        status: "degraded",
        lastSyncAt: offlineInst.effectiveAt,
      };
      const checkSummaryLayer = (
        presence: Record<string, unknown>,
        summary: Record<string, unknown>,
        timestamp: string,
      ) =>
        checkOpsReadback(
          offline.ops_detail,
          offline.readback,
          parseUtcTimestampUs(offline.observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: presence,
              meta: { requestId: "REQ-READ-01", timestamp },
              presenceSummary: summary,
            },
          ],
        );
      const checkStandaloneSummary = (
        summary: Record<string, unknown>,
        timestamp: string,
      ) =>
        checkOpsReadback(
          offline.ops_detail,
          offline.readback,
          parseUtcTimestampUs(offline.observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: summary,
              meta: { requestId: "REQ-READ-01", timestamp },
            },
          ],
        );

      const presenceOther = { ...basePresence, driverId: other };
      const presenceNoDriver: Record<string, unknown> = { ...basePresence };
      delete presenceNoDriver.driverId;

      for (const timestamp of [shownAt, midOffline]) {
        for (const presence of [
          presenceOther,
          presenceNoDriver,
          basePresence,
        ]) {
          expect(
            checkSummaryLayer(
              presence,
              {
                driverId: other,
                presences: [presence],
                adapterStatuses: [baseAdapter],
                opsInstructions: [offlineInst],
              },
              timestamp,
            ),
          ).toBe("OPS_RESOURCE_MISMATCH");
        }
        expect(
          checkSummaryLayer(
            presenceNoDriver,
            {
              driver_id: other,
              presences: [presenceNoDriver],
              adapterStatuses: [baseAdapter],
              opsInstructions: [offlineInst],
            },
            timestamp,
          ),
        ).toBe("OPS_RESOURCE_MISMATCH");
        expect(
          checkSummaryLayer(
            basePresence,
            {
              driverId: offlineInst.driverId,
              driver_id: other,
              presences: [basePresence],
              adapterStatuses: [baseAdapter],
              opsInstructions: [offlineInst],
            },
            timestamp,
          ),
        ).toBe("OPS_RESOURCE_MISMATCH");
        for (const badDriverId of ["", null]) {
          expect(
            checkSummaryLayer(
              presenceNoDriver,
              {
                driverId: badDriverId,
                presences: [presenceNoDriver],
                adapterStatuses: [baseAdapter],
                opsInstructions: [offlineInst],
              },
              timestamp,
            ),
          ).toBe("OPS_RESOURCE_MISMATCH");
        }
        expect(
          checkStandaloneSummary(
            {
              driverId: other,
              presences: [],
              adapterStatuses: [baseAdapter],
              opsInstructions: [offlineInst],
            },
            timestamp,
          ),
        ).toBe("OPS_RESOURCE_MISMATCH");
      }

      // Positive controls
      expect(
        checkSummaryLayer(
          basePresence,
          {
            presences: [basePresence],
            adapterStatuses: [baseAdapter],
            opsInstructions: [offlineInst],
          },
          midOffline,
        ),
      ).toBeNull();
      expect(
        checkSummaryLayer(
          presenceNoDriver,
          {
            presences: [presenceNoDriver],
            adapterStatuses: [baseAdapter],
            opsInstructions: [offlineInst],
          },
          shownAt,
        ),
      ).toBeNull();
      expect(
        checkSummaryLayer(
          basePresence,
          {
            driverId: offlineInst.driverId,
            presences: [basePresence],
            adapterStatuses: [baseAdapter],
            opsInstructions: [offlineInst],
          },
          midOffline,
        ),
      ).toBeNull();
      expect(
        checkSummaryLayer(
          presenceOther,
          {
            driverId: other,
            presences: [presenceOther],
            adapterStatuses: [baseAdapter],
            opsInstructions: [
              {
                ...offlineInst,
                instructionId: `inst:platform:${other}:${offlineInst.platformCode}:go_offline_required`,
                driverId: other,
              },
            ],
          },
          midOffline,
        ),
      ).toBeNull();
      expect(
        checkSummaryLayer(
          presenceOther,
          {
            driverId: other,
            presences: [presenceOther],
            adapterStatuses: [baseAdapter],
            opsInstructions: [],
          },
          midOffline,
        ),
      ).toBeNull();
      expect(
        checkSummaryLayer(
          presenceOther,
          {
            driverId: other,
            presences: [presenceOther],
            adapterStatuses: [baseAdapter],
          },
          midOffline,
        ),
      ).toBeNull();
      expect(
        checkSummaryLayer(
          presenceOther,
          {
            driverId: other,
            presences: [presenceOther],
            adapterStatuses: [baseAdapter],
            opsInstructions: [
              { ...offlineInst, effectiveAt: "2026-12-13T10:11:00Z" },
            ],
          },
          "2026-12-13T10:11:00Z",
        ),
      ).toBeNull();
      expect(
        checkSummaryLayer(
          {
            ...presenceOther,
            status: "offline",
            availableActions: [
              {
                ...offlineInst.availableActions[0]!,
                enabled: false,
                disabledReasonCode: "DRIVER_BUSY",
              },
            ],
          },
          {
            presences: [presenceOther],
            adapterStatuses: [baseAdapter],
            opsInstructions: [offlineInst],
          },
          shownAt,
        ),
      ).toBeNull();
    });

    it("enforces allowed explicit actorType values on offline and proof write receipts", () => {
      const offline = offlineCase();
      const offlineReceipt = offline.readback.actionReceipt;
      const checkOfflineReceipt = (obj: Record<string, unknown>) =>
        checkOpsReadback(
          offline.ops_detail,
          offline.readback,
          parseUtcTimestampUs(offline.observedAt),
          parseUtcTimestampUs,
          [{ obj, meta: null }],
        );

      for (const badActor of [
        { actorType: "first_party_passenger" },
        { actor_type: "first_party_passenger" },
        { actorType: "" },
        { actorType: "ops_user" },
        { actorType: "driver_user" },
        { actorType: "platform_admin" },
        { actorType: null },
      ]) {
        expect(
          checkOfflineReceipt({
            actionReceipt: { ...offlineReceipt, ...badActor },
          }),
        ).toBe("OPS_RECEIPT_MISMATCH");
      }
      expect(
        checkOfflineReceipt({
          ...offline.ops_detail.screen,
          actorType: "first_party_passenger",
        }),
      ).toBe("OPS_RECEIPT_MISMATCH");
      expect(
        checkOfflineReceipt({
          actionReceipt: { ...offlineReceipt, actorType: "system" },
        }),
      ).toBeNull();
      expect(
        checkOfflineReceipt({
          actionReceipt: { ...offlineReceipt, actor_type: "system" },
        }),
      ).toBeNull();
      expect(checkOfflineReceipt({ actionReceipt: offlineReceipt })).toBeNull();
      expect(
        checkOfflineReceipt({
          actionReceipt: {
            ...offlineReceipt,
            actionId: "REQ-OTHER-01",
            auditId: "AUD-OTHER-01",
            requestId: "REQ-OTHER-01",
            actionName: "other_action",
            resourceId: "OTHER-RES-01",
            actorType: "first_party_passenger",
          },
        }),
      ).toBeNull();

      const proof = proofCase();
      const proofReceipt = proof.readback.actionReceipt;
      const checkProofLayers = (
        layers: Array<{
          obj: Record<string, unknown>;
          meta: Record<string, unknown> | null;
        }>,
      ) =>
        checkOpsReadback(
          proof.row.ops_detail,
          proof.readback,
          parseUtcTimestampUs(proof.observedAt),
          parseUtcTimestampUs,
          layers,
        );
      for (const badActor of [
        { actorType: "first_party_passenger" },
        { actor_type: "first_party_passenger" },
        { actorType: "" },
        { actorType: "driver_user" },
        { actorType: "referral_passenger" },
        { actorType: "platform_admin" },
        { actorType: null },
      ]) {
        expect(
          checkProofLayers([
            {
              obj: { actionReceipt: { ...proofReceipt, ...badActor } },
              meta: null,
            },
          ]),
        ).toBe("OPS_RECEIPT_MISMATCH");
      }
      expect(
        checkProofLayers([
          {
            obj: { actionReceipt: { ...proofReceipt, actorType: "ops_user" } },
            meta: null,
          },
        ]),
      ).toBeNull();
      expect(
        checkProofLayers([
          {
            obj: { actionReceipt: { ...proofReceipt, actor_type: "ops_user" } },
            meta: null,
          },
        ]),
      ).toBeNull();
      expect(
        checkProofLayers([
          {
            obj: { actionReceipt: { ...proofReceipt, actorType: "system" } },
            meta: null,
          },
        ]),
      ).toBeNull();
      expect(
        checkProofLayers([
          {
            obj: { actionReceipt: { ...proofReceipt, actor_type: "system" } },
            meta: null,
          },
        ]),
      ).toBeNull();
      expect(
        checkProofLayers([
          {
            obj: { actionReceipt: { ...proofReceipt, actorType: "ops_user" } },
            meta: null,
          },
          {
            obj: { actionReceipt: { ...proofReceipt, actor_type: "system" } },
            meta: null,
          },
        ]),
      ).toBe("OPS_RECEIPT_MISMATCH");
      expect(
        checkProofLayers([
          { obj: { actionReceipt: proofReceipt }, meta: null },
        ]),
      ).toBeNull();
      expect(
        checkProofLayers([
          {
            obj: {
              actionReceipt: {
                ...proofReceipt,
                actionId: "REQ-OTHER-01",
                auditId: "AUD-OTHER-01",
                requestId: "REQ-OTHER-01",
                actionName: "other_action",
                resourceId: "OTHER-RES-01",
                actorType: "first_party_passenger",
              },
            },
            meta: null,
          },
        ]),
      ).toBeNull();
    });
  });

  describe("round-22 direct proof task resource and same-summary presence bindings", () => {
    it("rejects a task carrying this proof_required instruction directly when its resource disagrees", () => {
      const sample = proofCase();
      const detail = sample.row.ops_detail;
      const V = detail.instruction.value;
      const shownAt = detail.instruction.observedAt;
      const midProof = shownAt.replace("01Z", "01.5Z");
      const checkProof = (
        obj: Record<string, unknown>,
        meta: Record<string, unknown> | null,
        extra: { taskSummary?: Record<string, unknown> } = {},
      ) =>
        checkOpsReadback(
          detail,
          sample.readback,
          parseUtcTimestampUs(sample.observedAt),
          parseUtcTimestampUs,
          [{ obj, meta, ...extra }],
        );

      const ownedBase: Record<string, unknown> = {
        taskId: "TASK-OTHER-01",
        orderId: V.orderId,
        driverId: V.driverId,
        sourcePlatform: null,
        status: "proof_pending",
        startedAt: V.effectiveAt,
        availableActions: V.availableActions,
        opsInstructions: [V],
      };
      const viewBase: Record<string, unknown> = {
        taskId: "TASK-OTHER-01",
        orderId: V.orderId,
        orderDomain: "owned",
        localStatus: "proof_pending",
        sourcePlatform: "drts",
        updatedAt: V.effectiveAt,
        allowedActions: ["complete"],
        availableActions: V.availableActions,
        opsInstructions: [V],
      };
      const snakeInst = {
        instruction_id: V.instructionId,
        kind: V.kind,
        effective_at: V.effectiveAt,
      };

      const mismatchedTasks: Array<Record<string, unknown>> = [
        ownedBase,
        { ...ownedBase, orderId: "ORDER-OTHER-01" },
        viewBase,
        { ...viewBase, orderId: "ORDER-OTHER-01" },
        {
          task_id: "TASK-OTHER-01",
          order_id: V.orderId,
          driver_id: V.driverId,
          source_platform: null,
          status: "proof_pending",
          started_at: V.effectiveAt,
          ops_instructions: [snakeInst],
        },
        {
          task_id: "TASK-OTHER-01",
          order_id: "ORDER-OTHER-01",
          order_domain: "owned",
          local_status: "proof_pending",
          source_platform: "drts",
          updated_at: V.effectiveAt,
          ops_instructions: [snakeInst],
        },
        {
          orderId: "ORDER-OTHER-01",
          driverId: V.driverId,
          sourcePlatform: null,
          status: "proof_pending",
          startedAt: V.effectiveAt,
          opsInstructions: [V],
        },
        {
          order_id: "ORDER-OTHER-01",
          driver_id: V.driverId,
          status: "proof_pending",
          ops_instructions: [snakeInst],
        },
        {
          driverId: "DRIVER-OTHER",
          sourcePlatform: null,
          status: "proof_pending",
          opsInstructions: [V],
        },
        {
          orderDomain: "forwarded",
          sourcePlatform: "drts",
          localStatus: "proof_pending",
          opsInstructions: [V],
        },
        {
          sourcePlatform: "forwarder_sandbox",
          status: "proof_pending",
          opsInstructions: [V],
        },
        {
          platformCode: "uber",
          status: "proof_pending",
          opsInstructions: [V],
        },
        {
          taskId: "",
          orderId: V.orderId,
          status: "proof_pending",
          opsInstructions: [V],
        },
        {
          taskId: null,
          orderId: V.orderId,
          status: "proof_pending",
          opsInstructions: [V],
        },
      ];

      for (const task of mismatchedTasks) {
        for (const meta of [
          { requestId: "REQ-READ-01", timestamp: shownAt },
          { requestId: "REQ-READ-01", timestamp: midProof },
          null,
        ]) {
          expect(checkProof(task, meta)).toBe("OPS_RESOURCE_MISMATCH");
        }
      }

      // List item carrying this instruction directly on itself
      const listSummary = { items: [ownedBase] };
      expect(
        checkProof(
          ownedBase,
          { requestId: "REQ-READ-01", timestamp: midProof },
          { taskSummary: listSummary },
        ),
      ).toBe("OPS_RESOURCE_MISMATCH");

      // At shownAt, instructionId match alone (omitted effectiveAt) still binds the task
      expect(
        checkProof(
          {
            ...ownedBase,
            opsInstructions: [{ instructionId: V.instructionId }],
          },
          { requestId: "REQ-READ-01", timestamp: shownAt },
        ),
      ).toBe("OPS_RESOURCE_MISMATCH");

      // Positive controls
      const matchingOwned = { ...ownedBase, taskId: V.taskId };
      const matchingView = { ...viewBase, taskId: V.taskId };
      const otherTaskOwnInst = {
        ...ownedBase,
        opsInstructions: [
          {
            ...V,
            instructionId: "inst:task:TASK-OTHER-01:proof_required",
            taskId: "TASK-OTHER-01",
          },
        ],
      };
      const reassignedPredecessor = {
        taskId: "TASK-OLD-01",
        orderId: V.orderId,
        driverId: V.driverId,
        status: "cancelled",
        opsInstructions: [],
      };
      const unrelatedSibling = {
        taskId: "TASK-OTHER-01",
        orderId: "ORDER-OTHER-01",
        orderDomain: "forwarded",
        sourcePlatform: "uber",
        localStatus: "on_trip",
      };
      const listLevelSummary = {
        items: [matchingView, unrelatedSibling],
        opsInstructions: [V],
      };
      const otherTaskDifferentVersion = {
        ...ownedBase,
        opsInstructions: [{ ...V, effectiveAt: "2026-12-13T10:12:00Z" }],
      };

      for (const task of [
        matchingOwned,
        matchingView,
        otherTaskOwnInst,
        reassignedPredecessor,
      ]) {
        expect(
          checkProof(task, { requestId: "REQ-READ-01", timestamp: midProof }),
        ).toBeNull();
      }
      expect(
        checkProof(
          unrelatedSibling,
          { requestId: "REQ-READ-01", timestamp: midProof },
          { taskSummary: listLevelSummary },
        ),
      ).toBeNull();
      expect(
        checkProof(otherTaskDifferentVersion, {
          requestId: "REQ-READ-01",
          timestamp: midProof,
        }),
      ).toBeNull();
    });

    it("rejects conflicting presence binding fields across projections in the same summary", () => {
      const offline = offlineCase();
      const V = offline.ops_detail.instruction.value;
      const shownAt = offline.ops_detail.instruction.observedAt;
      const midOffline = shownAt.replace("27Z", "27.5Z");
      const basePresence: Record<string, unknown> = {
        driverId: V.driverId,
        platformCode: V.platformCode,
        status: "online",
        bindingState: "degraded",
        canReceiveOrders: false,
        availableActions: V.availableActions,
        accountId: "TEST-ACCOUNT-A",
        bindingEpoch: "TEST-EPOCH-A",
        reauthRequired: false,
      };
      const baseAdapter = {
        platformCode: V.platformCode,
        status: "degraded",
        lastSyncAt: V.effectiveAt,
      };
      const makeSummary = (
        presences: Record<string, unknown>[],
        bindablePlatforms: Record<string, unknown>[],
        includeInstructions = true,
      ): Record<string, unknown> => ({
        driverId: V.driverId,
        presences,
        bindablePlatforms,
        adapterStatuses: [baseAdapter],
        ...(includeInstructions ? { opsInstructions: [V] } : {}),
      });
      const checkPair = (
        first: Record<string, unknown>,
        second: Record<string, unknown>,
        meta: Record<string, unknown> | null,
        includeInstructions = true,
      ) => {
        const summary = makeSummary([first], [second], includeInstructions);
        return checkOpsReadback(
          offline.ops_detail,
          offline.readback,
          parseUtcTimestampUs(offline.observedAt),
          parseUtcTimestampUs,
          [
            { obj: first, meta, presenceSummary: summary },
            { obj: second, meta, presenceSummary: summary },
          ],
        );
      };

      const conflictPairs: Array<
        [Record<string, unknown>, Record<string, unknown>]
      > = [
        [basePresence, { ...basePresence, bindingEpoch: "TEST-EPOCH-B" }],
        [basePresence, { ...basePresence, accountId: "TEST-ACCOUNT-B" }],
        [basePresence, { ...basePresence, bindingEpoch: null }],
        [{ ...basePresence, bindingEpoch: null }, basePresence],
        [
          { ...basePresence, maskedAccountId: "acct***A" },
          { ...basePresence, maskedAccountId: "acct***B" },
        ],
        [basePresence, { ...basePresence, bindingState: "reauth_required" }],
        [
          basePresence,
          {
            ...basePresence,
            accountId: undefined,
            account_id: "TEST-ACCOUNT-B",
          },
        ],
        [
          basePresence,
          {
            ...basePresence,
            bindingEpoch: undefined,
            binding_epoch: "TEST-EPOCH-B",
          },
        ],
        [
          { ...basePresence, masked_account_id: "acct***A" },
          { ...basePresence, masked_account_id: "acct***B" },
        ],
        [basePresence, { ...basePresence, binding_state: "reauth_required" }],
        [
          basePresence,
          {
            ...basePresence,
            bindingEpoch: "TEST-EPOCH-A",
            binding_epoch: "TEST-EPOCH-B",
          },
        ],
        [basePresence, { ...basePresence, bindingEpoch: "" }],
        [basePresence, { ...basePresence, bindingEpoch: "   " }],
        [basePresence, { ...basePresence, bindingEpoch: 123 }],
      ];

      for (const [first, second] of conflictPairs) {
        const cleanedSecond = Object.fromEntries(
          Object.entries(second).filter(([, value]) => value !== undefined),
        );
        for (const meta of [
          { requestId: "REQ-READ-01", timestamp: shownAt },
          { requestId: "REQ-READ-01", timestamp: midOffline },
          null,
        ]) {
          expect(checkPair(first, cleanedSecond, meta)).toBe(
            "OPS_RESOURCE_MISMATCH",
          );
        }
      }

      // At shownAt, conflicting bindingEpoch still fails even when opsInstructions is omitted
      expect(
        checkPair(
          basePresence,
          { ...basePresence, bindingEpoch: "TEST-EPOCH-B" },
          { requestId: "REQ-READ-01", timestamp: shownAt },
          false,
        ),
      ).toBe("OPS_RESOURCE_MISMATCH");

      // Positive controls
      expect(
        checkPair(
          basePresence,
          { ...basePresence },
          {
            requestId: "REQ-READ-01",
            timestamp: midOffline,
          },
        ),
      ).toBeNull();
      expect(
        checkPair(
          { ...basePresence, bindingEpoch: null },
          { ...basePresence, bindingEpoch: null },
          { requestId: "REQ-READ-01", timestamp: midOffline },
        ),
      ).toBeNull();
      const omittedBinding: Record<string, unknown> = { ...basePresence };
      delete omittedBinding.accountId;
      delete omittedBinding.bindingEpoch;
      expect(
        checkPair(basePresence, omittedBinding, {
          requestId: "REQ-READ-01",
          timestamp: midOffline,
        }),
      ).toBeNull();
      expect(
        checkPair(
          omittedBinding,
          { ...omittedBinding },
          {
            requestId: "REQ-READ-01",
            timestamp: midOffline,
          },
        ),
      ).toBeNull();
      // Different platform in the same summary
      expect(
        checkPair(
          basePresence,
          {
            ...basePresence,
            platformCode: "uber",
            accountId: "TEST-ACCOUNT-B",
            bindingEpoch: "TEST-EPOCH-B",
          },
          { requestId: "REQ-READ-01", timestamp: midOffline },
        ),
      ).toBeNull();

      // Two independent summary snapshots with different bindings
      const summaryA = makeSummary([basePresence], []);
      const otherPresence = {
        ...basePresence,
        accountId: "TEST-ACCOUNT-B",
        bindingEpoch: "TEST-EPOCH-B",
      };
      const summaryB = makeSummary([otherPresence], []);
      expect(
        checkOpsReadback(
          offline.ops_detail,
          offline.readback,
          parseUtcTimestampUs(offline.observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: basePresence,
              meta: { requestId: "REQ-READ-01", timestamp: shownAt },
              presenceSummary: summaryA,
            },
            {
              obj: otherPresence,
              meta: { requestId: "REQ-READ-02", timestamp: midOffline },
              presenceSummary: summaryB,
            },
          ],
        ),
      ).toBeNull();
      expect(
        checkOpsReadback(
          offline.ops_detail,
          offline.readback,
          parseUtcTimestampUs(offline.observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: basePresence,
              meta: { requestId: "REQ-READ-01", timestamp: shownAt },
              presenceSummary: summaryA,
            },
            {
              obj: otherPresence,
              meta: { requestId: "REQ-READ-02", timestamp: shownAt },
              presenceSummary: summaryB,
            },
          ],
        ),
      ).toBeNull();
    });
  });

  describe("round-23 retained write HTTP error status and error envelope checks", () => {
    it.each(["proof", "offline"] as const)(
      "rejects error envelopes on the same write response and keeps valid/unrelated controls (%s)",
      (kind) => {
        const sample = kind === "proof" ? proofCase() : offlineCase();
        const ops_detail =
          "ops_detail" in sample ? sample.ops_detail : sample.row.ops_detail;
        const { readback, observedAt } = sample;
        const receipt = readback.actionReceipt;
        const checkLayers = (layers: Parameters<typeof checkOpsReadback>[4]) =>
          checkOpsReadback(
            ops_detail,
            readback,
            parseUtcTimestampUs(observedAt),
            parseUtcTimestampUs,
            layers,
          );
        const baseMeta = {
          requestId: receipt.requestId,
          timestamp: receipt.createdAt,
        };
        const baseObj = { actionReceipt: receipt };
        const explicitError = {
          code: "ACTION_NOT_AUTHORIZED",
          message: "Action not authorized",
          retryable: false,
          trace_id: "TEST-TRACE-001",
        };

        // Root HTTP status aliases (numeric, string, malformed)
        for (const patch of [
          { status_code: 403 },
          { statusCode: 500 },
          { http_status: 400 },
          { httpStatus: "403" },
          { http_status_code: "500" },
          { httpStatusCode: 302 },
          { status_code: "403 Forbidden" },
          { status_code: 199 },
          { status_code: 200.5 },
          { status_code: true },
          { error: explicitError },
        ]) {
          expect(
            checkLayers([{ obj: { ...baseObj, ...patch }, meta: baseMeta }]),
          ).toBe("OPS_RECEIPT_MISMATCH");
        }

        // Meta HTTP status aliases and meta.error
        for (const patch of [
          { status_code: 403 },
          { statusCode: 500 },
          { http_status: "403" },
          { httpStatus: 503 },
          { http_status_code: 401 },
          { httpStatusCode: 500 },
          { error: explicitError },
        ]) {
          expect(
            checkLayers([{ obj: baseObj, meta: { ...baseMeta, ...patch } }]),
          ).toBe("OPS_RECEIPT_MISMATCH");
        }

        // Propagated envelopeError flag on layer
        expect(
          checkLayers([{ obj: baseObj, meta: baseMeta, envelopeError: true }]),
        ).toBe("OPS_RECEIPT_MISMATCH");

        // Flat root requestId / request_id without meta
        for (const flatObj of [
          { requestId: receipt.requestId, statusCode: 500 },
          { request_id: receipt.requestId, status_code: 403 },
          { request_id: receipt.requestId, error: explicitError },
          {
            requestId: receipt.requestId,
            status_code: 200,
            envelopeError: true,
          },
        ]) {
          expect(
            checkLayers([
              {
                obj: flatObj,
                meta: null,
                ...(flatObj.envelopeError ? { envelopeError: true } : {}),
              },
            ]),
          ).toBe("OPS_RECEIPT_MISMATCH");
        }

        // Conflicting dual-alias meta.requestId vs meta.request_id
        expect(
          checkLayers([
            {
              obj: { status_code: 403 },
              meta: {
                requestId: receipt.requestId,
                request_id: "REQ-OTHER",
                timestamp: receipt.createdAt,
              },
            },
          ]),
        ).toBe("OPS_RECEIPT_MISMATCH");

        // Positive controls
        for (const okPatch of [
          {},
          { status_code: 200 },
          { statusCode: 201 },
          { httpStatusCode: "204" },
          { status_code: null },
          { error: null },
          { error: false },
        ]) {
          expect(
            checkLayers([{ obj: { ...baseObj, ...okPatch }, meta: baseMeta }]),
          ).toBeNull();
        }
        // Unrelated failed request
        expect(
          checkLayers([
            {
              obj: { status_code: 500, error: explicitError },
              meta: { requestId: "REQ-OTHER", timestamp: receipt.createdAt },
            },
          ]),
        ).toBeNull();
        // Distinct other-action write with failed receipt and status_code 500
        expect(
          checkLayers([
            {
              obj: {
                status_code: 500,
                actionReceipt: {
                  ...receipt,
                  actionId: "REQ-ACCEPT-01",
                  auditId: "AUD-ACCEPT-01",
                  requestId: "REQ-ACCEPT-01",
                  actionName: "driver_accept_task",
                  status: "failed",
                },
              },
              meta: {
                requestId: "REQ-ACCEPT-01",
                timestamp: receipt.createdAt,
              },
            },
          ]),
        ).toBeNull();
      },
    );

    describe("round-24 prior retryable proof completion attempts", () => {
      const retryableError = {
        code: "UPSTREAM_UNAVAILABLE",
        message: "retry",
        retryable: true,
        trace_id: "TEST-TRACE-01",
      };

      it("allows verifiable prior retryable proof attempts only with a succeeding write response", () => {
        const sample = proofCase();
        const { readback, observedAt } = sample;
        const receipt = readback.actionReceipt;
        const checkLayers = (layers: Parameters<typeof checkOpsReadback>[4]) =>
          checkOpsReadback(
            sample.row.ops_detail,
            readback,
            parseUtcTimestampUs(observedAt),
            parseUtcTimestampUs,
            layers,
          );
        const successLayer = {
          container: "resource" as const,
          fromEnvelopeData: true,
          obj: { actionReceipt: receipt, status_code: 200 },
          meta: { requestId: receipt.requestId, timestamp: receipt.createdAt },
        };
        const flatPrior = {
          obj: {
            status_code: 503,
            request_id: receipt.requestId,
            observed_at_utc: "2026-12-13T10:13:02.5Z",
            error: retryableError,
          },
          meta: null,
        };
        const metaPrior = {
          obj: { statusCode: 503, error: retryableError },
          meta: {
            requestId: receipt.requestId,
            timestamp: "2026-12-13T10:13:02.5Z",
          },
        };

        // Positive: both orders, flat & meta
        expect(checkLayers([flatPrior, successLayer])).toBeNull();
        expect(checkLayers([successLayer, flatPrior])).toBeNull();
        expect(checkLayers([metaPrior, successLayer])).toBeNull();
        expect(checkLayers([successLayer, metaPrior])).toBeNull();

        // Missing subsequent success rejects
        expect(checkLayers([flatPrior])).toBe("OPS_RECEIPT_MISMATCH");
        expect(checkLayers([metaPrior])).toBe("OPS_RECEIPT_MISMATCH");

        // Missing or out-of-window timestamp rejects
        expect(
          checkLayers([
            {
              obj: {
                status_code: 503,
                request_id: receipt.requestId,
                error: retryableError,
              },
              meta: null,
            },
            successLayer,
          ]),
        ).toBe("OPS_RECEIPT_MISMATCH");
        expect(
          checkLayers([
            {
              obj: {
                status_code: 503,
                request_id: receipt.requestId,
                observed_at_utc: "2026-12-13T10:13:03Z",
                error: retryableError,
              },
              meta: null,
            },
            successLayer,
          ]),
        ).toBe("OPS_RECEIPT_MISMATCH");

        // Non-retryable, terminal, auth, and receipt-bearing reject
        for (const badObj of [
          {
            ...flatPrior.obj,
            error: { ...retryableError, retryable: false },
          },
          { ...flatPrior.obj, status_code: 403 },
          { ...flatPrior.obj, status_code: 401 },
          {
            ...flatPrior.obj,
            status_code: 500,
            error: { ...retryableError, code: "PROOF_REQUIRED" },
          },
          {
            ...flatPrior.obj,
            actionReceipt: { ...receipt, status: "failed" },
          },
          {
            ...flatPrior.obj,
            requestId: "REQ-OTHER-01",
          },
        ]) {
          expect(checkLayers([{ obj: badObj, meta: null }, successLayer])).toBe(
            "OPS_RECEIPT_MISMATCH",
          );
        }

        // Propagated envelopeError without envelopeErrorRetryable fails closed
        expect(
          checkLayers([
            {
              obj: {
                request_id: receipt.requestId,
                observed_at_utc: "2026-12-13T10:13:02.5Z",
              },
              meta: null,
              envelopeError: true,
            },
            successLayer,
          ]),
        ).toBe("OPS_RECEIPT_MISMATCH");
      });

      it("rejects prior retryable attempts for offline (never generalizes)", () => {
        const sample = offlineCase();
        const { readback, observedAt } = sample;
        const receipt = readback.actionReceipt;
        const result = checkOpsReadback(
          sample.ops_detail,
          readback,
          parseUtcTimestampUs(observedAt),
          parseUtcTimestampUs,
          [
            {
              obj: {
                status_code: 503,
                request_id: receipt.requestId,
                observed_at_utc: "2026-12-13T10:11:28.5Z",
                error: retryableError,
              },
              meta: null,
            },
            {
              obj: { actionReceipt: receipt, status_code: 200 },
              meta: {
                requestId: receipt.requestId,
                timestamp: receipt.createdAt,
              },
            },
          ],
        );
        expect(result).toBe("OPS_RECEIPT_MISMATCH");
      });

      it("classifies retryable API envelope errors and single explicit request IDs", () => {
        expect(isRetryableApiEnvelopeError({ status_code: 503 })).toBe(true);
        expect(isRetryableApiEnvelopeError({ status_code: 429 })).toBe(true);
        expect(isRetryableApiEnvelopeError({ status_code: 408 })).toBe(true);
        expect(
          isRetryableApiEnvelopeError({
            status_code: 503,
            error: retryableError,
          }),
        ).toBe(true);
        expect(
          isRetryableApiEnvelopeError({
            status_code: 503,
            error: { ...retryableError, retryable: false },
          }),
        ).toBe(false);
        expect(
          isRetryableApiEnvelopeError({
            status_code: 403,
            error: retryableError,
          }),
        ).toBe(false);
        expect(
          isRetryableApiEnvelopeError({
            status_code: 500,
            error: { ...retryableError, code: "TASK_ALREADY_COMPLETED" },
          }),
        ).toBe(false);
        expect(
          isRetryableApiEnvelopeError(
            { status_code: 200 },
            { status_code: 503 },
          ),
        ).toBe(false);
        expect(
          isRetryableApiEnvelopeError(
            { status_code: 502 },
            { status_code: 503 },
          ),
        ).toBe(false);

        expect(getSingleExplicitRequestId({ request_id: "REQ-A" })).toBe(
          "REQ-A",
        );
        expect(
          getSingleExplicitRequestId(
            { request_id: "REQ-A", requestId: "REQ-A" },
            { request_id: "REQ-A" },
          ),
        ).toBe("REQ-A");
        expect(
          getSingleExplicitRequestId({
            request_id: "REQ-A",
            requestId: "REQ-B",
          }),
        ).toBeNull();
        expect(
          getSingleExplicitRequestId(
            { request_id: "REQ-A" },
            { request_id: "REQ-B" },
          ),
        ).toBeNull();
        expect(getSingleExplicitRequestId({ request_id: "" })).toBeNull();
        expect(getSingleExplicitRequestId({ status_code: 503 })).toBeNull();
      });
    });

    describe("round-25 requestId consistency, provable success writes, and HTTP body error inspection", () => {
      const retryableError = {
        code: "UPSTREAM_UNAVAILABLE",
        message: "retry",
        retryable: true,
        trace_id: "TEST-TRACE-01",
      };
      const terminalError = {
        code: "PROOF_REQUIRED",
        message: "proof required",
        retryable: false,
        trace_id: "TEST-TRACE-01",
      };

      it("inspects object and JSON-string HTTP bodies in hasApiEnvelopeError and isRetryableApiEnvelopeError", () => {
        expect(
          hasApiEnvelopeError({
            status_code: 200,
            body: { error: retryableError },
          }),
        ).toBe(true);
        expect(
          hasApiEnvelopeError({
            status_code: 200,
            body: JSON.stringify({ error: terminalError }),
          }),
        ).toBe(true);
        expect(
          hasApiEnvelopeError({
            status_code: 200,
            body: "plain text ok",
          }),
        ).toBe(false);

        expect(
          isRetryableApiEnvelopeError({
            status_code: 503,
            body: { error: terminalError },
          }),
        ).toBe(false);
        expect(
          isRetryableApiEnvelopeError({
            status_code: 503,
            body: JSON.stringify({ error: terminalError }),
          }),
        ).toBe(false);
        expect(
          isRetryableApiEnvelopeError({
            status_code: 503,
            body: { error: { ...terminalError, retryable: true } },
          }),
        ).toBe(false);
        expect(
          isRetryableApiEnvelopeError({
            status_code: 503,
            body: { error: { ...retryableError, retryable: false } },
          }),
        ).toBe(false);
        expect(
          isRetryableApiEnvelopeError({
            status_code: 503,
            rawBody: JSON.stringify({ error: terminalError }),
          }),
        ).toBe(false);
        expect(
          isRetryableApiEnvelopeError({
            status_code: 503,
            response_body: { error: terminalError },
          }),
        ).toBe(false);
        expect(
          isRetryableApiEnvelopeError({
            status_code: 503,
            body: { error: retryableError, status_code: 403 },
          }),
        ).toBe(false);
        expect(
          isRetryableApiEnvelopeError({
            status_code: 503,
            body: { error: retryableError },
          }),
        ).toBe(true);
        expect(
          isRetryableApiEnvelopeError({
            status_code: 503,
            body: JSON.stringify({ error: retryableError }),
          }),
        ).toBe(true);
        expect(
          isRetryableApiEnvelopeError({
            status_code: 503,
            body: "Service Unavailable",
          }),
        ).toBe(true);
        expect(
          isRetryableApiEnvelopeError({
            status_code: 503,
            body: "",
          }),
        ).toBe(true);
      });

      it("rejects conflicting flat requestId and requires envelope data actionReceipt to satisfy prior retryable attempts", () => {
        const sample = proofCase();
        const { readback, observedAt } = sample;
        const receipt = readback.actionReceipt;
        const checkLayers = (layers: Parameters<typeof checkOpsReadback>[4]) =>
          checkOpsReadback(
            sample.row.ops_detail,
            readback,
            parseUtcTimestampUs(observedAt),
            parseUtcTimestampUs,
            layers,
          );
        const flatPrior = {
          obj: {
            status_code: 503,
            request_id: receipt.requestId,
            observed_at_utc: "2026-12-13T10:13:02.5Z",
            error: retryableError,
          },
          meta: null,
        };

        // Finding 1: flat request_id / requestId contradiction
        expect(
          checkLayers([
            {
              obj: {
                actionReceipt: receipt,
                request_id: "REQ-OTHER-01",
                status_code: 200,
              },
              meta: {
                requestId: receipt.requestId,
                timestamp: receipt.createdAt,
              },
            },
          ]),
        ).toBe("OPS_RECEIPT_MISMATCH");
        expect(
          checkLayers([
            {
              obj: {
                actionReceipt: receipt,
                requestId: "REQ-OTHER-01",
                status_code: 200,
                timestamp: receipt.createdAt,
              },
              meta: null,
            },
          ]),
        ).toBe("OPS_RECEIPT_MISMATCH");

        // Finding 2: bare receipt, meta-only receipt, and non-envelope data do not prove retry success
        expect(
          checkLayers([flatPrior, { obj: { ...receipt }, meta: null }]),
        ).toBe("OPS_RECEIPT_MISMATCH");
        expect(
          checkLayers([
            flatPrior,
            {
              obj: { data: null },
              meta: {
                requestId: receipt.requestId,
                timestamp: receipt.createdAt,
                actionReceipt: receipt,
              },
            },
          ]),
        ).toBe("OPS_RECEIPT_MISMATCH");
        expect(
          checkLayers([
            flatPrior,
            {
              obj: { actionReceipt: receipt, status_code: 200 },
              meta: {
                requestId: receipt.requestId,
                timestamp: receipt.createdAt,
              },
            },
          ]),
        ).toBe("OPS_RECEIPT_MISMATCH");

        // Finding 2: flat timestamp validation
        expect(
          checkLayers([
            {
              obj: {
                actionReceipt: receipt,
                request_id: receipt.requestId,
                status_code: 200,
                timestamp: "2026-12-13T10:13:02.5Z",
              },
              meta: null,
            },
          ]),
        ).toBe("INVALID_OPS_READBACK_TIMELINE");
        expect(
          checkLayers([
            {
              obj: {
                actionReceipt: receipt,
                request_id: receipt.requestId,
                status_code: 200,
                timestamp: "2026-12-13T10:13:05Z",
              },
              meta: null,
            },
          ]),
        ).toBe("INVALID_OPS_READBACK_TIMELINE");
        expect(
          checkLayers([
            {
              obj: {
                actionReceipt: receipt,
                request_id: receipt.requestId,
                status_code: 200,
                timestamp: "invalid",
              },
              meta: null,
            },
          ]),
        ).toBe("INVALID_OPS_READBACK_TIMELINE");
      });
    });

    describe("round-26 flat requestId correlation, response container traversal, and enclosing constraints", () => {
      const retryableError = {
        code: "UPSTREAM_UNAVAILABLE",
        message: "retry",
        retryable: true,
        trace_id: "TEST-TRACE-01",
      };
      const terminalBody = {
        error: {
          ...retryableError,
          code: "PROOF_REQUIRED",
          retryable: false,
        },
      };

      it("rejects flat requestId paired with another action receipt and allows matching write", () => {
        const sample = proofCase();
        const { readback, observedAt } = sample;
        const receipt = readback.actionReceipt;
        const otherReceipt = {
          ...receipt,
          actionId: "REQ-OTHER-01",
          requestId: "REQ-OTHER-01",
          auditId: "AUDIT-OTHER-01",
          actionName: "driver_accept_task",
        };
        const checkLayers = (layers: Parameters<typeof checkOpsReadback>[4]) =>
          checkOpsReadback(
            sample.row.ops_detail,
            readback,
            parseUtcTimestampUs(observedAt),
            parseUtcTimestampUs,
            layers,
          );

        expect(
          checkLayers([
            {
              obj: {
                request_id: receipt.requestId,
                status_code: 200,
                timestamp: receipt.createdAt,
                action_receipt: otherReceipt,
              },
              meta: null,
            },
          ]),
        ).toBe("OPS_RECEIPT_MISMATCH");
        expect(
          checkLayers([
            {
              obj: {
                requestId: receipt.requestId,
                statusCode: 200,
                timestamp: receipt.createdAt,
                actionReceipt: otherReceipt,
              },
              meta: null,
            },
          ]),
        ).toBe("OPS_RECEIPT_MISMATCH");
        expect(
          checkLayers([
            {
              obj: {
                request_id: otherReceipt.requestId,
                status_code: 200,
                timestamp: receipt.createdAt,
                action_receipt: otherReceipt,
              },
              meta: null,
            },
          ]),
        ).toBeNull();
        expect(
          checkLayers([
            {
              obj: {
                request_id: receipt.requestId,
                status_code: 200,
                timestamp: receipt.createdAt,
                action_receipt: receipt,
              },
              meta: null,
            },
          ]),
        ).toBeNull();
      });

      it("detects errors and retryability nested under response/httpResponse/http_response containers", () => {
        expect(
          hasApiEnvelopeError({
            response: { status_code: 503, body: terminalBody },
          }),
        ).toBe(true);
        expect(
          isRetryableApiEnvelopeError({
            response: { status_code: 503, body: terminalBody },
          }),
        ).toBe(false);
        expect(
          isRetryableApiEnvelopeError({
            response: {
              status_code: 503,
              body: JSON.stringify(terminalBody),
            },
          }),
        ).toBe(false);
        expect(
          isRetryableApiEnvelopeError({
            response: JSON.stringify({ status_code: 503, body: terminalBody }),
          }),
        ).toBe(false);
        expect(
          isRetryableApiEnvelopeError({
            httpResponse: {
              status_code: 403,
              body: { error: retryableError },
            },
          }),
        ).toBe(false);
        expect(
          isRetryableApiEnvelopeError({
            http_response: {
              status_code: 503,
              body: { error: retryableError },
            },
          }),
        ).toBe(true);
      });

      it("classifies bodyless 204/205 responses and enforces enclosing requestId/timestamp constraints", () => {
        expect(hasBodylessSuccessHttpStatus({ status_code: 204 })).toBe(true);
        expect(hasBodylessSuccessHttpStatus({ status_code: 205 })).toBe(true);
        expect(hasBodylessSuccessHttpStatus({ statusCode: "204" })).toBe(true);
        expect(hasBodylessSuccessHttpStatus({}, { http_status: "205" })).toBe(
          true,
        );
        expect(hasBodylessSuccessHttpStatus({ status_code: 200 })).toBe(false);
        expect(hasBodylessSuccessHttpStatus({ status_code: 201 })).toBe(false);
        expect(hasBodylessSuccessHttpStatus({ status_code: 202 })).toBe(false);
        expect(hasBodylessSuccessHttpStatus({ status_code: null })).toBe(false);
        expect(hasBodylessSuccessHttpStatus({})).toBe(false);

        const sample = proofCase();
        const { readback, observedAt } = sample;
        const receipt = readback.actionReceipt;
        const checkLayers = (layers: Parameters<typeof checkOpsReadback>[4]) =>
          checkOpsReadback(
            sample.row.ops_detail,
            readback,
            parseUtcTimestampUs(observedAt),
            parseUtcTimestampUs,
            layers,
          );
        const flatPrior = {
          obj: {
            status_code: 503,
            request_id: receipt.requestId,
            observed_at_utc: "2026-12-13T10:13:02.5Z",
            error: retryableError,
          },
          meta: null,
        };
        const baseSuccess = {
          container: "resource" as const,
          fromEnvelopeData: true,
          obj: { actionReceipt: receipt, status_code: 200 },
          meta: { requestId: receipt.requestId, timestamp: receipt.createdAt },
        };

        expect(
          checkLayers([
            flatPrior,
            { ...baseSuccess, enclosingBodylessHttpStatus: true },
          ]),
        ).toBe("OPS_RECEIPT_MISMATCH");
        expect(
          checkLayers([
            flatPrior,
            {
              ...baseSuccess,
              obj: { actionReceipt: receipt, status_code: 204 },
            },
          ]),
        ).toBe("OPS_RECEIPT_MISMATCH");
        expect(
          checkLayers([
            flatPrior,
            {
              ...baseSuccess,
              obj: { actionReceipt: receipt, status_code: 205 },
            },
          ]),
        ).toBe("OPS_RECEIPT_MISMATCH");
        expect(
          checkLayers([
            { ...baseSuccess, enclosingRequestIds: ["REQ-OTHER-01"] },
          ]),
        ).toBe("OPS_RECEIPT_MISMATCH");
        expect(
          checkLayers([
            {
              ...baseSuccess,
              enclosingResponseTimestamps: ["2026-12-13T10:13:02.5Z"],
            },
          ]),
        ).toBe("INVALID_OPS_READBACK_TIMELINE");
        expect(
          checkLayers([
            {
              ...baseSuccess,
              enclosingRequestIds: [receipt.requestId],
              enclosingResponseTimestamps: [receipt.createdAt],
            },
          ]),
        ).toBeNull();
      });
    });
  });
});
