import { afterEach, expect, it, vi } from "vitest";
import type { DatabaseService } from "../../../apps/api/src/common/db";
import { VoiceCallbackService } from "../../../apps/api/src/modules/voice-booking/voice-callback.service";

const now = "2026-12-20T08:00:00.000Z";
const taskId = "task";
const resourceScopeId = "scope";

// Only substitute the DB boundary. Both read paths still load the session
// context and project the task through the production service.
function callbackService(
  dueAt: Date | string | null,
  scheduledAt: string | null = now,
) {
  const row = {
    task_id: taskId,
    resource_scope_id: resourceScopeId,
    voice_session_id: "session",
    create_action_key: "session:pbx_callback:handoff",
    consent_snapshot_hash: "snapshot",
    status: "pending",
    version: 1,
    owner_claim_lease: null as string | null,
    scheduled_at: scheduledAt,
    due_at: dueAt,
    created_at: now,
    updated_at: now,
  };
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith("SELECT t.task_id") || sql.endsWith("FOR UPDATE"))
      return { rows: [{ task_id: taskId }] };
    if (sql.startsWith("SELECT t.*")) return { rows: [row] };
    if (sql.startsWith("SELECT s.call_id"))
      return {
        rows: [{ call_id: "call", brand_id: "brand", bound_order_id: null }],
      };
    if (sql.startsWith("UPDATE voice.callback_task SET status = 'claimed'")) {
      row.owner_claim_lease = String(params[1]);
      row.status = "claimed";
      row.version++;
      return { rows: [] };
    }
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
    throw new Error("Unexpected callback query: " + sql);
  };
  const db = {
    isEnabled: () => true,
    query,
    connect: async () => ({ query, release() {} }),
  };
  return new VoiceCallbackService(undefined, db as unknown as DatabaseService);
}

afterEach(() => {
  vi.useRealTimers();
});

it.each([
  [null, null],
  [new Date(now), now],
  ["2026-12-20T16:00:00+08:00", now],
  [new Date(0), "1970-01-01T00:00:00.000Z"],
] as const)(
  "preserves deadline %s on detail and queue reads",
  async (input, expected) => {
    const service = callbackService(input);
    const detail = await service.getTaskForRead(taskId);
    const queue = await service.listTasksForRead({ resourceScopeId });
    expect.soft(detail).toMatchObject({ taskId, dueAt: expected });
    expect(queue).toMatchObject([{ taskId, dueAt: expected }]);
  },
);

it("checks SLA strictly after an actual deadline and ignores closed tasks", async () => {
  vi.useFakeTimers({ now: new Date(now) });
  const service = callbackService(null);
  const task = (await service.getTaskForRead(taskId))!;
  // isSlaBreached reads the memory store, whose create path always sets a deadline.
  service["tasks"].set(taskId, task);
  expect(service.isSlaBreached(taskId)).toBe(false);
  task.dueAt = "2026-12-20T16:00:00+08:00";
  expect(service.isSlaBreached(taskId)).toBe(false);
  vi.advanceTimersByTime(1);
  expect(service.isSlaBreached(taskId)).toBe(true);
  for (const status of ["completed", "cancelled"] as const) {
    task.status = status;
    expect(service.isSlaBreached(taskId)).toBe(false);
  }
});

it("orders the memory queue like the scoped voice queue", async () => {
  vi.useFakeTimers({ now: new Date(now) });
  const service = new VoiceCallbackService();
  for (const [callId, priority, slaMinutes] of [
    ["later", "normal", 20],
    ["earlier", "normal", 10],
    ["urgent", "urgent", 30],
  ] as const) {
    await service.createCallback({
      voiceSessionId: callId,
      resourceScopeId,
      brandId: "brand",
      callId,
      contactPhone: "+886900000203",
      consentRef: "consent",
      reason: "callback",
      priority,
      slaMinutes,
    });
  }
  const queue = await service.listTasksForRead({ resourceScopeId });
  expect(queue.map((task) => task.callId)).toEqual([
    "urgent",
    "earlier",
    "later",
  ]);
});

const claim = { taskId, operatorId: "operator", expectedVersion: 1 };
const end = "2026-12-20T08:01:00.000Z";
it.each([
  [now, null],
  [null, end],
  [end, "2026-12-20T08:02:00.000Z"],
  ["2026-12-20T07:59:00.000Z", now],
])("rejects PBX claim and attempt outside [%s, %s)", async (start, due) => {
  vi.useFakeTimers({ now: new Date(now) });
  const service = callbackService(due, start);
  const closed = { code: "CALLBACK_CONSENT_WINDOW_CLOSED" };
  await expect(service.claimCallbackDurable(claim)).rejects.toMatchObject(
    closed,
  );
  await expect(
    service.recordAttemptDurable({ ...claim, outcome: "busy" }),
  ).rejects.toMatchObject(closed);
});

it("accepts PBX at the start and caps the lease at the consent deadline", async () => {
  vi.useFakeTimers({ now: new Date(now) });
  await expect(
    callbackService(end).claimCallbackDurable(claim),
  ).resolves.toMatchObject({
    status: "claimed",
    claimExpiresAt: end,
  });
});
