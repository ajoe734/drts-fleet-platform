import {
  maskPassengerCookies,
  watchPassengerCookies,
} from "./passenger-cookie-mask";
import { safeRequest } from "./safe-request";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { Page, Request, Response, TestInfo } from "@playwright/test";
import { loginPassenger } from "../pax-bureau-acceptance/otp-consent-journey";
import {
  authority,
  camel,
  completeStartedTrip,
  OPS,
  PAX,
  registerDriver,
  type JourneyStep,
} from "./additional-journey";

const load = createRequire(resolve(process.cwd(), "package.json"));
const { finalizeCreatedOrders, passengerPageOperations, summarize } = load(
  "./operations/verification/recover-interrupted-passenger-rehearsals.cjs",
);

type RideSummary = {
  orderId: string;
  status: string;
  assignmentId: string | null;
  driverId: string | null;
  vehicleId: string | null;
};
type FinalizedOrder = {
  orderId: string;
  outcome: string;
  before?: RideSummary;
  after?: RideSummary;
  taskId?: string;
  error?: string;
};
type DriverTask = {
  taskId: string;
  orderId: string;
  assignmentId: string;
  driverId: string;
  status: string;
};
type DriverPage = { driverId: string; page: Page; base: string };

/** The still-open pages a failed journey hands over with its started trip. */
export type StartedTripPages = {
  ops: Page;
  drivers: DriverPage[];
  step: JourneyStep;
};

/** Only these fixed messages reach an attachment. A Playwright error can quote
 * page text, URLs or call logs, so it is recorded as a generic failure. */
class UnresolvedTripError extends Error {}
const safeReason = (error: unknown) =>
  error instanceof UnresolvedTripError
    ? error.message
    : "Original Driver completion did not finish";

/** Opening the task, 0.2 km of live track, the clock and the fare form. */
const STARTED_TRIP_BUDGET_MS = 180_000;
/** The API's per-phone OTP resend cooldown. */
const OTP_COOLDOWN_MS = 60_000;

async function opsGet(ops: Page, path: string) {
  // Same as the main journey's opsRequest: never leave a pooled socket behind.
  const response = await safeRequest(ops).get(
    `${OPS}/control-plane-proxy/${path}`,
    {
      headers: { connection: "close" },
      maxRetries: 0,
    },
  );
  if (response.status() !== 200)
    throw new UnresolvedTripError(`Ops readback HTTP${response.status()}`);
  return camel(await response.json()).data;
}

/** The one started task Ops holds for exactly this order and assignment. */
async function startedTask(ops: Page, ride: RideSummary): Promise<DriverTask> {
  const { items } = await opsGet(ops, `driver/tasks?orderId=${ride.orderId}`);
  const started = (items as DriverTask[]).filter(
    (task) => task.orderId === ride.orderId && task.status === "on_trip",
  );
  const [task] = started;
  if (
    !task ||
    started.length !== 1 ||
    !ride.assignmentId ||
    task.assignmentId !== ride.assignmentId ||
    task.driverId !== ride.driverId
  )
    throw new UnresolvedTripError(
      "The persisted Driver task does not match the passenger's assignment",
    );
  return task;
}

/** The Driver presses the same buttons as in an uninterrupted trip. Nothing
 * here calls a completion API; the caller reads the result back. */
async function completeOnDriverScreen(
  task: DriverTask,
  { page, base }: Pick<DriverPage, "page" | "base">,
  pax: Page,
  ops: Page,
  step: JourneyStep,
) {
  await page.context().setOffline(false);
  await step("Interrupted trip reopens on its original Driver", async () => {
    // A full load restarts the simulated GPS from its first point, so a journey
    // that stopped while the position was paused needs no separate resume.
    await page.goto(`${base}/jobs`, { timeout: 30_000 });
    await page
      .getByTestId(`driver-job-task-${task.taskId}`)
      .click({ timeout: 30_000 });
    await page
      .getByTestId(`driver-trip-order-${task.orderId}`)
      .waitFor({ state: "visible", timeout: 30_000 });
  });
  await completeStartedTrip(page, pax, task.orderId, ops, step);
}

function assertCompleted(before: RideSummary, after: RideSummary) {
  if (
    after.orderId !== before.orderId ||
    after.status !== "completed" ||
    after.driverId !== before.driverId
  )
    throw new UnresolvedTripError("Completion readback is not confirmed");
}

/** Started trips the same drivers hold for orders this journey did not create.
 * They are reported, never touched: such a trip answers the next assignment
 * with 409 DISPATCH_RESOURCE_RESERVATION_CONFLICT. */
async function otherStartedTrips(
  { ops, drivers }: StartedTripPages,
  created: Set<string>,
) {
  try {
    const { items } = await opsGet(ops, "driver/tasks");
    return (items as DriverTask[])
      .filter(
        (task) =>
          task.status === "on_trip" &&
          !created.has(task.orderId) &&
          drivers.some(({ driverId }) => driverId === task.driverId),
      )
      .map(({ orderId, driverId }) => ({
        orderId,
        driverId,
        outcome: "unresolved",
      }));
  } catch {
    return "unavailable";
  }
}

/** A failed assertion remains failed. Only this journey's new orders are finalized. */
export function trackInterruptedRehearsal(
  page: Page,
  info: TestInfo,
  origin: string,
  operationsOverride?: {
    read(orderId: string): Promise<unknown>;
    cancel(orderId: string): Promise<void>;
  },
) {
  // Some bureau journeys log in through the ordinary OTP helper before
  // their first read. Guard that read and the finalizer's own requests too.
  if (!operationsOverride) {
    safeRequest(page);
    watchPassengerCookies(page, origin);
  }
  const cancellations = new Set<string>();
  const observeCancel = (request: Request) => {
    const url = new URL(request.url());
    if (url.origin !== new URL(origin).origin || request.method() !== "POST")
      return;
    const match =
      /^\/api\/passenger-app\/rides\/([a-f0-9-]{36})\/cancel$/i.exec(
        url.pathname,
      );
    if (match) cancellations.add(match[1]!.toLowerCase());
  };
  page.on("request", observeCancel);
  const created = new Set<string>();
  const pending = new Set<Promise<void>>();
  let unknownAcknowledgements = 0;
  const capture = (response: Response) => {
    if (
      new URL(response.url()).origin !== new URL(origin).origin ||
      response.request().method() !== "POST" ||
      response.status() !== 201 ||
      new URL(response.url()).pathname !== "/api/passenger-app/rides"
    )
      return;
    const read = response
      .json()
      .then((body) => {
        const order = body.data?.ride?.order;
        const id = order?.orderId ?? order?.order_id;
        if (typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id))
          created.add(id);
        else unknownAcknowledgements++;
      })
      .catch(() => {
        unknownAcknowledgements++;
      });
    pending.add(read);
    void read.finally(() => pending.delete(read));
  };
  page.on("response", capture);
  /** Without `started` pages a started trip can only be reported. */
  return async (started?: StartedTripPages) => {
    // The runner can close all pages on the total deadline. Still report
    // each acknowledged order. Never use a different passenger to finish it.
    let connected = true;
    try {
      await page.context().setOffline(false);
    } catch {
      connected = false;
    }
    page.off("response", capture);
    await Promise.allSettled([...pending]);
    const operations =
      operationsOverride ??
      passengerPageOperations(() => page, origin, info.outputDir);
    const results: FinalizedOrder[] = await finalizeCreatedOrders(
      [...created],
      {
        read: (id: string) => operations.read(id),
        cancel: async (id: string) => {
          if (
            !connected ||
            page.isClosed?.() ||
            cancellations.has(id.toLowerCase())
          )
            throw new Error("Cannot start another cancellation");
          await operations.cancel(id);
        },
      },
    );
    page.off("request", observeCancel);
    for (const result of results) {
      // proof_pending keeps `original_completion_required`: the trip has ended
      // and is waiting for documents that this rehearsal must not invent.
      if (
        result.outcome !== "original_completion_required" ||
        result.before?.status !== "on_trip"
      )
        continue;
      try {
        const before = result.before;
        const driver = started?.drivers.find(
          ({ driverId }) => driverId === before.driverId,
        );
        if (
          !started ||
          !driver ||
          driver.page.isClosed() ||
          started.ops.isClosed()
        )
          throw new UnresolvedTripError(
            "The original Driver or Ops page is unavailable",
          );
        // The failed journey may have used most of its own time already.
        if (info.timeout)
          info.setTimeout(info.timeout + STARTED_TRIP_BUDGET_MS);
        const task = await startedTask(started.ops, before);
        result.taskId = task.taskId;
        await completeOnDriverScreen(
          task,
          driver,
          page,
          started.ops,
          started.step,
        );
        result.after = summarize(await operations.read(result.orderId));
        assertCompleted(before, result.after!);
        result.outcome = "completed_through_original_driver_flow";
      } catch (error) {
        result.outcome = "unresolved";
        result.error = safeReason(error);
      }
    }
    await info.attach("interrupted-rehearsal-finalization", {
      body: JSON.stringify({
        originalJourneyStillFailed: true,
        onlyNewOrdersCreatedByThisJourney: [...created],
        unknownAcknowledgements,
        results,
        ...(started
          ? {
              startedTripsNotCreatedByThisJourney: await otherStartedTrips(
                started,
                created,
              ),
            }
          : {}),
        recordsDeleted: false,
        quotaOrPolicyChanges: false,
      }),
      contentType: "application/json",
    });
  };
}

export type NamedInterruptedTrip = {
  orderId: string;
  driverId: string;
  /** The rehearsal account that booked it; only its owner can read the fare. */
  phone: string;
};

/** Run 51027807261 (2026-12-22) stopped after this trip had started and left
 * driver A reserved. The phone is derived from that run's id and its output,
 * not from a login, so the order must be read back before anything is done. */
export const INTERRUPTED_TRIP_20261222: NamedInterruptedTrip = {
  orderId: "d982636e-90fe-4af3-9a9c-b5b266f55662",
  driverId: "pax-review-driver-a",
  phone: "0900000066",
};

/**
 * Completes one explicitly named trip an earlier run left on_trip. It never
 * looks for candidates: an order, passenger, driver or assignment that does not
 * read back exactly as named stops it before any device is registered, and the
 * calling test fails. A trip that is already over needs no login at all.
 */
export async function finishNamedInterruptedTrip(
  target: NamedInterruptedTrip,
  {
    ops,
    newPage,
    driverBase,
    step,
  }: {
    ops: Page;
    newPage: (role: "pax" | "driver") => Promise<Page>;
    driverBase: string;
    step: JourneyStep;
  },
  info: TestInfo,
) {
  const result: FinalizedOrder & { driverId: string } = {
    orderId: target.orderId,
    driverId: target.driverId,
    outcome: "unresolved",
  };
  try {
    if (
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(target.orderId) ||
      !/^pax-review-driver-[ab]$/.test(target.driverId) ||
      !/^09000000\d{2}$/.test(target.phone)
    )
      throw new UnresolvedTripError(
        "Name one rehearsal order, driver and phone",
      );
    const order = await step("Interrupted trip read by Ops", async () => {
      await ops.goto(`${OPS}/review`);
      return opsGet(ops, `orders/${target.orderId}`);
    });
    if (order.orderId !== target.orderId)
      throw new UnresolvedTripError("Ops read back a different order");
    if (["completed", "cancelled"].includes(order.status)) {
      result.outcome = "already_terminal";
      return result;
    }
    if (order.status !== "on_trip")
      throw new UnresolvedTripError("The named order is not on_trip");

    const pax = await newPage("pax");
    safeRequest(pax);
    watchPassengerCookies(pax, PAX);
    await step("Interrupted trip passenger ordinary login", () =>
      loginPassenger(pax, target.phone, false),
    );
    await maskPassengerCookies(pax, PAX);
    const loggedInAt = Date.now();
    const before: RideSummary = await step(
      "Interrupted trip read by its own passenger",
      async () => summarize(await authority(pax, target.orderId)),
    );
    result.before = before;
    if (
      before.orderId !== target.orderId ||
      before.status !== "on_trip" ||
      before.driverId !== target.driverId
    )
      throw new UnresolvedTripError(
        "The passenger's order or assigned driver differs from the named trip",
      );
    const task = await startedTask(ops, before);
    result.taskId = task.taskId;

    const driver = await newPage("driver");
    await registerDriver(ops, driver, driverBase, step, target.driverId);
    await completeOnDriverScreen(
      task,
      { page: driver, base: driverBase },
      pax,
      ops,
      step,
    );
    result.after = summarize(await authority(pax, target.orderId));
    assertCompleted(before, result.after!);
    result.outcome = "completed_through_original_driver_flow";
    // The next journey may draw this same phone; let its OTP cooldown pass.
    await pax.waitForTimeout(
      Math.max(0, loggedInAt + OTP_COOLDOWN_MS - Date.now()),
    );
    return result;
  } catch (error) {
    result.error = safeReason(error);
    throw error;
  } finally {
    await info.attach("named-interrupted-trip-completion", {
      body: JSON.stringify({
        ...result,
        countsAsEvidenceForThisRelease: false,
        directCompletionApiOrDatabaseUsed: false,
      }),
      contentType: "application/json",
    });
  }
}
