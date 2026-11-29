import type { Page } from "@playwright/test";

type AssignedTask = {
  taskId: string;
  orderId: string;
  driverId: string;
  status: "pending_acceptance" | "cancelled";
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Observe the actual authenticated Driver read made by navigation/reload.
 * Never issue a substitute request, retry, or report a response body. The DOM
 * assertions remain at the caller, after this independent identity readback.
 */
export async function observeSharedOrderDriverTasks(
  driver: Pick<Page, "waitForResponse">,
  base: string,
  assigned: AssignedTask,
  navigate: () => Promise<unknown>,
): Promise<void> {
  const origin = new URL(base).origin;
  const [response] = await Promise.all([
    driver.waitForResponse(
      (result) => {
        const url = new URL(result.url());
        return (
          url.origin === origin &&
          (url.pathname === "/api/driver/tasks" ||
            url.pathname === "/api/review-driver-api/api/driver/tasks") &&
          result.request().method() === "GET"
        );
      },
      { timeout: 30_000 },
    ),
    Promise.resolve().then(navigate),
  ]);
  if (response.status() !== 200)
    throw new Error(`Driver task readback HTTP ${response.status()}`);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error("Driver task readback is not JSON");
  }
  const items = record(record(body)?.data)?.items;
  if (!Array.isArray(items))
    throw new Error("Driver task readback has no items array");
  const matches = items
    .map(record)
    .filter((task) => (task?.taskId ?? task?.task_id) === assigned.taskId);
  if (matches.length !== 1)
    throw new Error("Driver task readback must contain the assigned task once");
  const task = matches[0]!;
  for (const [field, snakeField] of [
    ["orderId", "order_id"],
    ["driverId", "driver_id"],
    ["status", "status"],
  ] as const) {
    if ((task[field] ?? task[snakeField]) !== assigned[field])
      throw new Error(`Driver task readback ${field} mismatch`);
  }
}
