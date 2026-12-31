// The phone of the synthetic driver. Dispatch only offers a trip to a driver
// whose position is at most 90 seconds old. The API learns positions from the
// app alone, so a position written once before the call is too old by the time
// a long call books. Sign in and report as the driver app does.
import { randomUUID } from "node:crypto";

// The app's own rate for an available driver who is not moving:
// getCadenceForWorkState in apps/driver-app/lib/driver-location-heartbeat.ts.
export const heartbeatMs = 30_000;

/** Reports once before it returns, then at the app's rate until stop().
 * Only counts reach the report, never the token or an identifier. */
export async function startDriverApp({
  api,
  fixture,
  activationToken,
  report,
  everyMs = heartbeatMs,
}) {
  const row = (report.driver_app = {
    signed_in: false,
    accepted: 0,
    refused: 0,
  });
  const deviceId = "synthetic-" + randomUUID();
  const post = async (path, body, token) => {
    const response = await fetch(api + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: "Bearer " + token } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw Error("driver_app_refused");
    return (await response.json()).data;
  };
  // The API answers in snake case.
  const { access_token } = await post("/api/auth/driver/device/register", {
    activationToken,
    deviceId,
  });
  if (!access_token) throw Error("driver_app_refused");
  row.signed_in = true;
  let sequenceNo = 0;
  const beat = async () => {
    const eventId = randomUUID();
    try {
      const { items } = await post(
        "/api/driver/location-heartbeats/batch",
        {
          items: [
            {
              eventId,
              deviceId,
              driverId: fixture.driverId,
              vehicleId: fixture.vehicleId,
              taskId: null,
              sequenceNo: ++sequenceNo,
              recordedAt: new Date().toISOString(),
              ...fixture.pickup,
              accuracyM: 5,
              workState: "available",
              appState: "foreground",
              transportMode: "foreground",
              networkType: "unknown",
            },
          ],
        },
        access_token,
      );
      if (items[0].event_id !== eventId || !items[0].current_location_updated)
        throw Error("driver_app_refused");
      row.accepted++;
    } catch {
      row.refused++;
    }
  };
  await beat();
  if (row.accepted !== 1) throw Error("driver_app_refused");
  let last = Promise.resolve();
  // Never keeps a finished run alive.
  const timer = setInterval(() => (last = last.then(beat)), everyMs).unref();
  return {
    async acceptTask(taskId) {
      if (typeof taskId !== "string" || !taskId)
        throw Error("driver_app_refused");
      const accepted = await post(
        `/api/driver/tasks/${encodeURIComponent(taskId)}/accept`,
        { acceptedAt: new Date().toISOString() },
        access_token,
      );
      if (accepted?.status !== "accepted" || accepted?.task_id !== taskId)
        throw Error("driver_app_refused");
      return accepted;
    },
    async stop() {
      clearInterval(timer);
      await last;
    },
  };
}
