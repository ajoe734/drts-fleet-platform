import type { Page } from "@playwright/test";
import type { DriverDeviceProvisioningSession } from "@drts/contracts";

type DriverSession = Pick<
  DriverDeviceProvisioningSession,
  "driverId" | "accessToken"
>;
type DriverRead = {
  screen: "jobs" | "trip";
  runtime: "ci" | "shared";
  session: DriverSession;
};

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

/** Retain only the identity needed to correlate this UI registration's reads.
 * Never print a registration body or credential, including on failure.
 */
export function sharedOrderDriverSession(
  body: unknown,
  expectedDriverId: string,
): DriverSession {
  const data = record(record(body)?.data);
  const driverId = data?.driverId ?? data?.driver_id;
  const accessToken = data?.accessToken ?? data?.access_token;
  if (
    driverId !== expectedDriverId ||
    typeof accessToken !== "string" ||
    !accessToken.trim() ||
    (data?.tokenType ?? data?.token_type) !== "Bearer"
  )
    throw new Error("Driver registration session identity mismatch");
  return { driverId: expectedDriverId, accessToken };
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
  read: DriverRead,
): Promise<void> {
  if (read.session.driverId !== assigned.driverId || !read.session.accessToken)
    throw new Error("Driver task readback session identity mismatch");
  // Match the actual export configuration, never a response-discovered origin.
  // CI exports a standalone UI on :3101 with a fixed direct API on :3001;
  // shared dev exports the review-driver proxy on its configured private host.
  const endpoint = read.screen === "jobs" ? "task-views" : "tasks";
  const target =
    read.runtime === "shared"
      ? new URL(`/api/review-driver-api/api/driver/${endpoint}`, base)
      : new URL(`/api/driver/${endpoint}`, "http://127.0.0.1:3001");
  const [response] = await Promise.all([
    driver.waitForResponse(
      (result) => {
        return (
          result.url() === target.href && result.request().method() === "GET"
        );
      },
      { timeout: 30_000 },
    ),
    Promise.resolve().then(navigate),
  ]);
  // Playwright provisional headers may omit security-related headers.
  const headers = await response.request().allHeaders();
  if (
    headers.authorization !== `Bearer ${read.session.accessToken}` ||
    (headers["x-actor-id"] !== undefined &&
      headers["x-actor-id"] !== assigned.driverId)
  )
    throw new Error("Driver task readback request identity mismatch");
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
  if ((task.orderId ?? task.order_id) !== assigned.orderId)
    throw new Error("Driver task readback orderId mismatch");
  const status =
    read.screen === "jobs"
      ? (task.localStatus ?? task.local_status)
      : task.status;
  if (status !== assigned.status)
    throw new Error("Driver task readback status mismatch");
  // Unified views have no driverId contract. Ownership comes from the verified
  // registration bearer and the authorized assignment, not an absent field.
  // Trip reads legacy records and must also prove their explicit driverId.
  const driverId = task.driverId ?? task.driver_id;
  if (
    (read.screen === "trip" || driverId !== undefined) &&
    driverId !== assigned.driverId
  )
    throw new Error("Driver task readback driverId mismatch");
}
