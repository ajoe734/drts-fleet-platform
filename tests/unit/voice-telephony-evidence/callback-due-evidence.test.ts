import { expect, it, vi } from "vitest";
import { VoiceCallbackService } from "../../../apps/api/src/modules/voice-booking/voice-callback.service";

const taskId = "00000000-0000-4000-8000-000000000002";
const created = "2026-12-20T00:00:00.000Z";
const deadline = "2026-12-20T06:00:00.000Z";

// Only the DB boundary is synthetic. Exercise getTaskForRead → loadDbTask →
// mapDbTaskRow, including readVoiceRecordingContext, without opening a pool.
async function project(due_at: Date | null) {
  const query = vi
    .fn()
    .mockResolvedValueOnce({
      rows: [
        {
          task_id: taskId,
          voice_session_id: "00000000-0000-4000-8000-000000000004",
          priority: "normal",
          status: "pending",
          version: 1,
          created_at: created,
          updated_at: created,
          scheduled_at: null,
          due_at,
        },
      ],
    })
    .mockResolvedValueOnce({
      rows: [
        { call_id: "synthetic", brand_id: "synthetic", bound_order_id: null },
      ],
    });
  const service = new VoiceCallbackService(undefined, {
    isEnabled: () => true,
    query,
  } as unknown as ConstructorParameters<typeof VoiceCallbackService>[1]);
  const task = await service.getTaskForRead(taskId);
  if (!task) throw new Error("Missing projected task");
  return task;
}

it("preserves an unspecified deadline through the durable read projection", async () => {
  expect((await project(null)).dueAt).toBeNull();
});

it("preserves a specified deadline through the durable read projection", async () => {
  expect((await project(new Date(deadline))).dueAt).toBe(deadline);
});
