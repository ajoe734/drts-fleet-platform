/**
 * The driver API as the App sees it, for one emulator run, and the judge of
 * what happened. See README.md.
 *
 * One log holds everything in order: each request of the App, each thing
 * run-emulator.sh did to the emulator and saw there ("fact"), and each screen
 * the driver saw ("mark"). `checkScenario` and `buildReceipt` read only that
 * log, so the offline tests can judge logs that go wrong in every way.
 *
 * Synthetic data only. Tokens are never logged.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { pathToFileURL } from "node:url";

export const TASK_ID = "SR-LIVE-DRIVER-001-DEV-4";
export const PARENT_TASK_ID = "SR-LIVE-DRIVER-001";

export const API_HOST = "api.driver-android.test";
/** Every other API address in the App and its build settings. */
export const REFUSED_HOSTS = Object.freeze([
  "api.smarttransport.tw",
  "drts-dev-api-r6ykdme3wa-uc.a.run.app",
  "drts-api-kdhu6wzufa-uc.a.run.app",
]);
/** Android itself asks this once, because the App claims a link on that host. */
const LINK_CHECK_PATH = "/.well-known/assetlinks.json";

export const DRIVER = Object.freeze({
  driverId: "sim-driver-android-1",
  vehicleId: "SIM-0001",
  bindingId: "sim-binding-android-1",
  activationToken: "simulated-driver-activation-not-a-secret",
});
export const TASK = Object.freeze({
  taskId: "sim-task-android-1",
  orderId: "sim-order-android-1",
  pickup: "模擬上車點（虛構）",
  dropoff: "模擬下車點（虛構）",
});
const ACTIVATION_LINK = `https://api.smarttransport.tw/driver-activate#token=${DRIVER.activationToken}`;

/** Never part of a pass, whatever the run shows. */
export const UNVERIFIED = Object.freeze({
  physicalPhone: "unverified",
  productionSigning: "unverified",
  pushNotifications: "unverified",
  iosLifecycle: "unverified",
});

const FORCE_STOP_STATEMENT =
  "Android does not run an App after a forced stop. The App recorded and sent no position until the driver opened it again.";

/** A straight road east, one place every 302 m, never the same place twice. */
export function routePoint(index) {
  return { lat: 25.033, lng: Number((121.5 + index * 0.003).toFixed(6)) };
}
/** Half the way to the next place: a smoothed position still has one nearest. */
const ON_ROUTE_M = 160;
const AT_POINT_M = 60;
/** The App itself waits 10 s for a position and 15 s for an SOS. Anything
 * faster would be the network library repeating the request on its own. */
const APP_RETRY_MS = 8_000;
/** How long answers stay lost, so that such a repeat is lost as well. */
const LOSS_MS = 5_000;
const CLOCK_TOLERANCE_MS = 2_000;
/** On opening, the App may take a position Android itself still knows, if it is
 * under 15 s old. That one is from just before the App ran. */
const LAST_KNOWN_MS = 15_000 + CLOCK_TOLERANCE_MS;

/** What the App says about a position, as the judge needs it. */
const POSITION_FIELDS = [
  "eventId",
  "deviceId",
  "sequenceNo",
  "recordedAt",
  "lat",
  "lng",
  "workState",
  "appState",
  "transportMode",
  "taskId",
];

const LOCATIONS = "/api/driver/location-heartbeats/batch";
const SOS = "/api/driver/sos-events";
const REGISTER = "/api/auth/driver/device/register";
const CLOCK_IN = "/api/shift-attendance/clock-in";
const SHIFTS = "/api/shift-attendance/shifts";

/* ------------------------------------------------------------ reading a log */

function hasCoords(item) {
  return (
    item != null &&
    typeof item.lat === "number" &&
    typeof item.lng === "number" &&
    Number.isFinite(item.lat) &&
    Number.isFinite(item.lng) &&
    item.lat >= -90 &&
    item.lat <= 90 &&
    item.lng >= -180 &&
    item.lng <= 180
  );
}

function distanceM(from, to) {
  if (!hasCoords(from) || !hasCoords(to)) return Number.POSITIVE_INFINITY;
  const rad = Math.PI / 180;
  const x =
    (to.lng - from.lng) * rad * Math.cos(((from.lat + to.lat) / 2) * rad);
  return Math.hypot(x, (to.lat - from.lat) * rad) * 6_371_000;
}
const time = (iso) => Date.parse(iso);
const list = (values) =>
  values.length > 6
    ? `${values.slice(0, 6).join(", ")} and ${values.length - 6} more`
    : values.join(", ");

const isApp = (entry) => entry.caller === "app";
const isFact = (fact, state) => (entry) =>
  entry.fact === fact && (state === undefined || entry.state === state);
const isMark = (mark) => (entry) => entry.mark === mark;
const isPost = (path) => (entry) =>
  isApp(entry) && entry.method === "POST" && entry.path === path;
const answered = (entry) => entry.status === 200;

/** Every time a position reached the service, in the order it arrived. */
export function deliveries(log) {
  return log.filter(isPost(LOCATIONS)).flatMap((entry) =>
    (entry.positions ?? []).map((position) => ({
      ...position,
      seq: entry.seq,
      at: entry.at,
      answered: answered(entry),
    })),
  );
}
/** What the server counts: each eventId once, when it first arrived. */
const counted = (log) => deliveries(log).filter((item) => !item.duplicate);

function nearestPoint(position, points) {
  if (!hasCoords(position)) return null;
  let best = null;
  for (const point of points) {
    if (!hasCoords(point)) continue;
    const metres = distanceM(position, point);
    if (Number.isFinite(metres) && (!best || metres < best.metres))
      best = { index: point.index, metres };
  }
  return best;
}

/**
 * The order of a set of positions. `sequenceNo` is the App's own count, so it
 * is compared with two things the App cannot make up afterwards: the places the
 * emulator was moved to, and the recording times.
 *
 * Whole requests may arrive late: each position waits out its own retry time,
 * and the server keeps the newest recording time whatever comes in after it.
 * Those are counted in the receipt, not refused.
 */
export function orderProblems(log, positions) {
  const problems = [];
  const points = log.filter(isFact("point"));
  const requests = Map.groupBy(positions, (item) => item.seq);
  for (const items of requests.values())
    if (
      items.some((item, i) => i && item.sequenceNo <= items[i - 1].sequenceNo)
    )
      problems.push("a request carried positions out of order");

  const track = positions.toSorted((a, b) => a.sequenceNo - b.sequenceNo);
  let furthest = -1;
  for (const [i, item] of track.entries()) {
    if (item.eventId !== `${item.deviceId}:${item.sequenceNo}`)
      problems.push(`${item.eventId} does not carry its own sequence number`);
    if (i && time(item.recordedAt) < time(track[i - 1].recordedAt))
      problems.push(
        `position ${item.sequenceNo} was recorded before position ${track[i - 1].sequenceNo}`,
      );
    const near = nearestPoint(item, points);
    if (!near || !Number.isFinite(near.metres) || near.metres > ON_ROUTE_M)
      problems.push(`position ${item.sequenceNo} is not on the route`);
    else if (near.index < furthest)
      problems.push(
        `position ${item.sequenceNo} is at place ${near.index}, after place ${furthest}`,
      );
    else furthest = near.index;
  }
  return [...new Set(problems)];
}
/** Positions that came in after a newer one. */
const lateArrivals = (positions) => {
  let newest = -Infinity;
  return positions.filter((item) => {
    const late = item.sequenceNo < newest;
    newest = Math.max(newest, item.sequenceNo);
    return late;
  }).length;
};
/** The App's own count must have no hole between two positions. */
function gaps(positions) {
  const missing = [];
  for (const items of Map.groupBy(
    positions,
    (item) => item.deviceId,
  ).values()) {
    const numbers = new Set(items.map((item) => item.sequenceNo));
    const last = Math.max(...numbers);
    for (let n = Math.min(...numbers); n < last && missing.length < 50; n += 1)
      if (!numbers.has(n)) missing.push(n);
  }
  return missing;
}

/** Collects what is wrong with one scenario, and finds things in its order. */
function reader(name, log) {
  const own = log.filter((entry) => entry.scenario === name);
  const problems = [];
  const facts = {};
  const need = (ok, problem) => {
    if (!ok) problems.push(problem);
    return Boolean(ok);
  };
  return {
    log,
    own,
    problems,
    facts,
    need,
    /** The first match after `after`; its absence is a problem. */
    step(what, match, after = null) {
      const found = own.find(
        (entry) => entry.seq > (after?.seq ?? 0) && match(entry),
      );
      need(found, `missing or in the wrong order: ${what}`);
      return found ?? null;
    },
    between: (from, to) =>
      from && to
        ? own.filter((entry) => entry.seq > from.seq && entry.seq < to.seq)
        : [],
    /** All of these arrived and count once, whenever that was. */
    allCounted(ids, what) {
      const arrivals = Map.groupBy(deliveries(log), (item) => item.eventId);
      const missing = ids.filter((id) => !arrivals.has(id));
      need(missing.length === 0, `${what} never arrived: ${list(missing)}`);
      const wrong = ids.filter((id) => {
        const items = arrivals.get(id) ?? [];
        return (
          items.length > 0 &&
          items.filter((item) => !item.duplicate).length !== 1
        );
      });
      need(
        wrong.length === 0,
        `${what} counted more or less than once: ${list(wrong)}`,
      );
      return counted(log).filter((item) => ids.includes(item.eventId));
    },
    order: (positions) => problems.push(...orderProblems(log, positions)),
  };
}

/** The places without a position. Each place is passed only once. */
const missingPlaces = (points, positions) =>
  points
    .filter(
      (point) =>
        !hasCoords(point) ||
        positions.every((item) => {
          const metres = distanceM(item, point);
          return !Number.isFinite(metres) || metres > AT_POINT_M;
        }),
    )
    .map((point) => point.index);

/** The emulator was really offline: the script saw it, and nothing got out. */
function checkOffline(run, from) {
  const offline = run.step(
    "the network was switched off",
    isFact("network", "offline"),
    from,
  );
  const online = run.step(
    "the network was switched on again",
    isFact("network", "online"),
    offline,
  );
  const leaked = run.between(offline, online).filter(isApp);
  run.need(
    leaked.length === 0,
    `the App reached the service while the network was off: ${list(leaked.map((entry) => entry.path))}`,
  );
  return { offline, online };
}

/** The process the driver had is gone, and opening the App gave a new one. */
function checkReopened(run, ended, before) {
  const opening = run.step(
    "the App was being opened again",
    isFact("app", "opening"),
    ended,
  );
  const reopened = run.step(
    "the App was open again",
    isFact("app", "reopened"),
    opening,
  );
  run.need(
    ended?.processId && before?.processId === ended.processId,
    "the process that ended is not the one that was running",
  );
  run.need(
    reopened?.processId && reopened.processId !== ended?.processId,
    "the App still has the process it had before",
  );
  return { opening, reopened };
}

const queueOf = (label) => (entry) =>
  entry.fact === "queue" && entry.label === label;
const queuedIds = (snapshot) =>
  (snapshot?.rows ?? []).map((row) => row.eventId);

/* ---------------------------------------------------------------- scenarios */

function checkPermissionMissing(run) {
  const permission = run.step(
    "Android reports no background permission",
    (entry) =>
      entry.fact === "permission" &&
      entry.foreground === true &&
      entry.background === false,
  );
  const signedIn = run.step(
    "the driver signed in through the formal registration",
    (entry) => isPost(REGISTER)(entry) && answered(entry),
    permission,
  );
  const shifts = run.step(
    "the shift screen loaded",
    (entry) => isApp(entry) && entry.path === SHIFTS && answered(entry),
    signedIn,
  );
  const shown = run.step(
    "the screen asked for background location",
    isMark("gate_shown"),
    shifts,
  );
  run.step(
    "the driver tried to go on duty anyway",
    isMark("clock_in_tapped"),
    shown,
  );
  run.need(
    !run.own.some(isPost(CLOCK_IN)),
    "the App started a shift without background location",
  );
  const available = deliveries(run.own).filter(
    (item) => item.workState === "available",
  );
  run.need(
    available.length === 0,
    `the App reported the driver as available ${available.length} times`,
  );
  run.facts.clockInRequests = run.own.filter(isPost(CLOCK_IN)).length;
}

function checkOnDuty(run) {
  const permission = run.step(
    "Android reports background permission",
    (entry) => entry.fact === "permission" && entry.background === true,
  );
  const clockIn = run.step(
    "the shift started",
    (entry) => isPost(CLOCK_IN)(entry) && answered(entry),
    permission,
  );
  run.step("the screen showed the shift", isMark("on_duty_shown"), clockIn);
  run.step(
    "a position of an available driver",
    (entry) =>
      isPost(LOCATIONS)(entry) &&
      entry.positions.some((item) => item.workState === "available"),
    clockIn,
  );
}

function checkBackground(run, workState, taskId, places) {
  const background = run.step(
    "the App went to the background",
    isFact("app", "background"),
  );
  const front = run.step(
    "the App came back to the front",
    isFact("app", "front"),
    background,
  );
  run.need(
    background?.foregroundService === true,
    "Android does not list the App's location service",
  );
  const during = run.between(background, front);
  const points = during.filter(isFact("point"));
  run.need(
    points.length >= places,
    `the emulator moved ${points.length} times in the background, not ${places}`,
  );
  // Not the ones the App still had from before.
  const positions = counted(during).filter(
    (item) => time(item.recordedAt) >= time(background.at) - CLOCK_TOLERANCE_MS,
  );
  const missing = missingPlaces(points, positions);
  run.need(
    missing.length === 0,
    `nothing arrived from place ${list(missing)} while the App was in the background`,
  );
  const mislabelled = positions.filter(
    (item) =>
      item.appState !== "background" || item.transportMode !== "background",
  );
  run.need(
    mislabelled.length === 0,
    `positions not marked as background: ${list(mislabelled.map((item) => item.sequenceNo))}`,
  );
  const wrongWork = positions.filter(
    (item) => item.workState !== workState || item.taskId !== taskId,
  );
  run.need(
    wrongWork.length === 0,
    `positions with another work state or job: ${list(wrongWork.map((item) => item.sequenceNo))}`,
  );
  run.order(positions);
  run.facts.places = points.length;
  run.facts.positions = positions.length;
  run.facts.requests = during.filter(isPost(LOCATIONS)).length;
}

function checkOfflineInBackground(run) {
  const background = run.step(
    "the App went to the background",
    isFact("app", "background"),
  );
  const { offline, online } = checkOffline(run, background);
  const during = run.between(offline, online);
  const points = during.filter(isFact("point"));
  run.need(points.length >= 3, "the emulator moved less than 3 times offline");
  const snapshot = during.find(queueOf("offline")) ?? null;
  const ids = queuedIds(snapshot);
  run.need(
    ids.length >= points.length,
    `the phone held ${ids.length} positions for ${points.length} places`,
  );
  run.need(
    !run.own.some(
      (entry) =>
        entry.seq > (background?.seq ?? 0) && isFact("app", "front")(entry),
    ),
    "the App was opened, so this does not show the background",
  );
  const positions = run.allCounted(ids, "positions recorded offline");
  const missing = missingPlaces(points, positions);
  run.need(
    missing.length === 0,
    `no position from place ${list(missing)}, passed offline`,
  );
  run.order(positions);
  run.facts.queuedOffline = ids.length;
  run.facts.arrivedAfterANewerOne = lateArrivals(positions);
}

function checkResponseLost(run) {
  const sent = deliveries(run.own);
  const lost = sent.filter((item) => !item.answered);
  const ids = [...new Set(lost.map((item) => item.eventId))];
  run.need(ids.length > 0, "no answer was lost, so nothing was tested");
  const content = (item) =>
    JSON.stringify(POSITION_FIELDS.map((field) => item[field]));
  for (const id of ids) {
    const attempts = sent.filter((item) => item.eventId === id);
    const again = attempts.find((item) => item.answered);
    if (!run.need(again, `${id} was not sent again`)) continue;
    run.need(
      time(again.at) - time(attempts[0].at) >= APP_RETRY_MS,
      `${id} came again too soon to be the App's own retry`,
    );
    run.need(
      attempts.every((item) => content(item) === content(attempts[0])),
      `${id} was sent again with other content`,
    );
    run.need(again.duplicate, `${id} was counted again`);
  }
  run.allCounted(ids, "positions whose answer was lost");
  const copies = counted(run.own).filter(
    (item) =>
      !ids.includes(item.eventId) &&
      lost.some((first) => first.recordedAt === item.recordedAt),
  );
  run.need(
    copies.length === 0,
    `the same position came under another eventId: ${list(copies.map((item) => item.eventId))}`,
  );
  run.facts.positionsWithLostAnswer = ids.length;
}

function checkSystemEnded(run) {
  const { offline, online } = checkOffline(run, null);
  const before = run.step(
    "the phone's queue was read before the end",
    queueOf("before_end"),
    offline,
  );
  const background = run.step(
    "the App went to the background",
    isFact("app", "background"),
    before,
  );
  const ended = run.step(
    "Android reported the end of the process",
    (entry) =>
      isFact("app", "ended_by_system")(entry) && entry.reported === true,
    background,
  );
  const { reopened } = checkReopened(run, ended, background);
  const home = run.step(
    "the App showed its home",
    isMark("home_shown"),
    reopened,
  );
  const after = run.step(
    "the phone's queue was read after opening",
    queueOf("after_reopen"),
    home,
  );
  run.need(
    !after || !online || after.seq < online.seq,
    "the network was back before the App was opened again",
  );
  const ids = queuedIds(before);
  run.need(ids.length >= 2, "fewer than 2 positions were waiting");
  const kept = new Set(queuedIds(after));
  const gone = ids.filter((id) => !kept.has(id));
  run.need(
    gone.length === 0,
    `positions gone from the phone after the end: ${list(gone)}`,
  );
  const positions = run.allCounted(ids, "positions waiting before the end");
  run.order(positions);
  run.facts.queuedBeforeTheEnd = ids.length;
  run.facts.stillQueuedAfterOpening = ids.length - gone.length;
  run.facts.arrivedAfterANewerOne = lateArrivals(positions);
}

function checkForceStopped(run) {
  const { offline } = checkOffline(run, null);
  const before = run.step(
    "the phone's queue was read before the stop",
    queueOf("before_stop"),
    offline,
  );
  const running = run.step(
    "the App was running",
    isFact("app", "front"),
    before,
  );
  const stopped = run.step(
    "Android reports the App as stopped",
    (entry) => isFact("app", "force_stopped")(entry) && entry.stopped === true,
    running,
  );
  const { opening, reopened } = checkReopened(run, stopped, running);
  const during = run.between(stopped, opening);
  const points = during.filter(isFact("point"));
  run.need(
    points.length >= 2 && during.some(isFact("network", "online")),
    "the emulator did not move with the network on while the App was stopped",
  );
  const requests = during.filter(isApp).length;
  run.need(
    requests === 0,
    `the App sent ${requests} requests while it was stopped`,
  );
  const inside =
    !stopped || !opening
      ? []
      : counted(run.log).filter(
          (item) =>
            time(item.recordedAt) > time(stopped.at) + CLOCK_TOLERANCE_MS &&
            time(item.recordedAt) < time(opening.at) - LAST_KNOWN_MS,
        );
  // Android remembers where the phone was last, and hands that to the App when it
  // is opened. Then it is one place, the last one, at one time.
  const last = points.at(-1);
  const remembered = inside.every(
    (item) =>
      last &&
      hasCoords(item) &&
      distanceM(item, last) <= AT_POINT_M &&
      time(item.recordedAt) >= time(last.at) - CLOCK_TOLERANCE_MS &&
      item.recordedAt === inside[0].recordedAt,
  );
  run.need(
    remembered,
    `${inside.length} positions claim to be from while the App was stopped`,
  );
  const beforePoints = run.between(offline, before).filter(isFact("point"));
  run.need(
    beforePoints.length >= 2,
    `the emulator moved ${beforePoints.length} times offline before the stop, not 2`,
  );
  const beforeRows = before?.rows ?? [];
  const ids = queuedIds(before);
  run.need(ids.length >= 1, "nothing was waiting when the App was stopped");
  const isValidQueuedRow = (row) =>
    typeof row?.eventId === "string" &&
    row.eventId.length > 0 &&
    hasCoords(row);
  const invalidRows = beforeRows.filter((row) => !isValidQueuedRow(row));
  run.need(
    invalidRows.length === 0,
    `queued positions before the stop had invalid coordinates: ${list(invalidRows.map((row) => row?.eventId ?? "unknown"))}`,
  );
  const uniqueIds = [...new Set(ids)];
  run.need(
    uniqueIds.length === ids.length,
    "duplicate eventId in the phone's queue before the stop",
  );
  const validRows = beforeRows.filter(isValidQueuedRow);
  const eligibleBeforeRows = validRows.filter((row) => {
    if (!offline || !before) return false;
    const recordedAtMs = time(row.recordedAt);
    return (
      Number.isFinite(recordedAtMs) &&
      recordedAtMs >= time(offline.at) - CLOCK_TOLERANCE_MS &&
      recordedAtMs <= time(before.at) + CLOCK_TOLERANCE_MS
    );
  });
  const usedQueuedIds = new Set();
  const matchedBeforeRows = [];
  const missingQueuedBefore = [];
  for (const point of beforePoints) {
    const match = eligibleBeforeRows.find(
      (row) =>
        !usedQueuedIds.has(row.eventId) && distanceM(row, point) <= AT_POINT_M,
    );
    if (!match) {
      missingQueuedBefore.push(point.index);
    } else {
      usedQueuedIds.add(match.eventId);
      matchedBeforeRows.push({ point, row: match });
    }
  }
  run.need(
    missingQueuedBefore.length === 0,
    `no queued position from place ${list(missingQueuedBefore)}, passed offline before the stop`,
  );
  const beforePositions = run.allCounted(
    uniqueIds,
    "positions waiting before the stop",
  );
  const deliveredById = new Map(
    beforePositions.map((item) => [item.eventId, item]),
  );
  const mismatchedDelivered = [];
  for (const row of validRows) {
    const delivered = deliveredById.get(row.eventId);
    if (!delivered) continue;
    const sameRecordedAt =
      typeof row.recordedAt !== "string" ||
      row.recordedAt.length === 0 ||
      delivered.recordedAt === row.recordedAt;
    if (
      !hasCoords(delivered) ||
      Math.abs(delivered.lat - row.lat) > 1e-6 ||
      Math.abs(delivered.lng - row.lng) > 1e-6 ||
      !sameRecordedAt
    ) {
      mismatchedDelivered.push(row.eventId);
    }
  }
  run.need(
    mismatchedDelivered.length === 0,
    `positions delivered after the stop did not match the phone's queue: ${list(mismatchedDelivered)}`,
  );
  const matchedDelivered = [];
  for (const { point, row } of matchedBeforeRows) {
    const delivered = deliveredById.get(row.eventId);
    if (!delivered) continue;
    if (!opening || delivered.seq <= opening.seq) {
      run.problems.push(
        `position ${row.eventId} for place ${point.index} was delivered before the App was opened again`,
      );
    }
    matchedDelivered.push(delivered);
  }
  const missingBefore = missingPlaces(beforePoints, matchedDelivered);
  run.need(
    missingBefore.length === 0,
    `no position from place ${list(missingBefore)}, passed offline before the stop`,
  );
  run.order(beforePositions);
  run.step("the App showed its home", isMark("home_shown"), reopened);
  run.need(
    reopened &&
      counted(run.own).some(
        (item) => time(item.recordedAt) >= time(reopened.at),
      ),
    "no new position after the App was opened again",
  );
  run.facts.queuedBeforeTheStop = ids.length;
  run.facts.placesPassedWhileStopped = points.length;
  run.facts.positionsWhileStopped = remembered ? 0 : inside.length;
  run.facts.sentAndroidsLastKnownPlaceOnOpening =
    remembered && inside.length > 0;
  run.facts.requestsWhileStopped = requests;
  run.facts.secondsStopped =
    stopped && opening
      ? Math.round((time(opening.at) - time(stopped.at)) / 1000)
      : null;
  if (run.problems.length === 0) run.facts.statement = FORCE_STOP_STATEMENT;
}

function checkSos(run) {
  const { offline, online } = checkOffline(run, null);
  const waiting = run.step(
    "the screen said the SOS has not arrived",
    isMark("sos_waiting_shown"),
    offline,
  );
  const background = run.step(
    "the App went to the background",
    isFact("app", "background"),
    waiting,
  );
  const ended = run.step(
    "Android reported the end of the process",
    (entry) =>
      isFact("app", "ended_by_system")(entry) && entry.reported === true,
    background,
  );
  const { reopened } = checkReopened(run, ended, background);
  const stillWaiting = run.step(
    "after opening, the screen still said it has not arrived",
    isMark("sos_still_waiting_shown"),
    reopened,
  );
  run.need(
    !stillWaiting || !online || stillWaiting.seq < online.seq,
    "the network was back before the App was opened again",
  );
  const sent = run.log.filter(isPost(SOS));
  const first = sent[0];
  const landed = sent.find(answered);
  run.need(first && !answered(first), "the first answer was not lost");
  run.need(landed, "no SOS was answered");
  if (first && landed)
    run.need(
      time(landed.at) - time(first.at) >= APP_RETRY_MS,
      "the SOS came again too soon to be the App's own retry",
    );
  run.need(
    new Set(sent.map((entry) => entry.sos.clientEventId)).size <= 1,
    "the SOS was sent under more than one number",
  );
  run.need(
    sent.every((entry) => entry.sos.idempotencyKey === entry.sos.clientEventId),
    "an SOS request had another idempotency key",
  );
  const cases = sent.filter((entry) => !entry.sos.duplicate).length;
  run.need(cases === 1, `${cases} cases were opened instead of 1`);
  const triggered = time(first?.sos.originalTriggeredAt);
  run.need(
    offline &&
      ended &&
      triggered >= time(offline.at) - CLOCK_TOLERANCE_MS &&
      triggered <= time(ended.at) + CLOCK_TOLERANCE_MS,
    "the SOS that arrived is not the one sent offline",
  );
  run.step(
    "the screen said it has arrived, with the case number",
    isMark("sos_delivered_shown"),
    landed,
  );
  run.facts.requests = sent.length;
  run.facts.cases = cases;
}

/** In this order: each starts from what the one before it left behind. */
export const SCENARIOS = Object.freeze({
  background_permission_missing: {
    acceptance: "未授予背景定位權限時不能進入可接單狀態",
    check: checkPermissionMissing,
  },
  on_duty: {
    acceptance: "對照：授予背景定位權限後可以上線並回報可派遣位置",
    check: checkOnDuty,
  },
  background_on_duty: {
    acceptance: "上線待命時 App 退到背景，定位仍持續送達並標示 background",
    check: (run) => checkBackground(run, "available", null, 3),
  },
  background_on_trip: {
    acceptance: "行程中 App 退到背景，定位仍持續送達並標示 background",
    check: (run) => checkBackground(run, "on_trip", TASK.taskId, 4),
  },
  offline_in_background: {
    acceptance: "斷網期間的定位在恢復連線後全部補送；順序正確且沒有遺漏",
    check: checkOfflineInBackground,
  },
  response_lost: {
    acceptance: "伺服器已收下但回應遺失時以相同 eventId 重送；最終只計一筆",
    check: checkResponseLost,
  },
  system_ended_offline: {
    acceptance: "斷網時由系統結束 App 程序再重開；原先排隊的定位仍在並完成補送",
    check: checkSystemEnded,
  },
  force_stopped: {
    acceptance: "強制停止後的行為單獨記錄；停止期間沒有定位",
    check: checkForceStopped,
  },
  sos_offline: {
    acceptance:
      "斷網時送出的 SOS 顯示尚未送達；重開並恢復連線後同一案件只成立一次",
    check: checkSos,
  },
});

export function checkScenario(name, log) {
  const run = reader(name, log);
  if (run.own.length === 0)
    return { passed: false, problems: ["was not run"], facts: {} };
  SCENARIOS[name].check(run);
  return {
    passed: run.problems.length === 0,
    problems: run.problems,
    facts: run.facts,
  };
}

/** The whole run at once: nothing lost, nothing doubled, nothing sent out. */
export function checkRun(log) {
  const problems = [];
  const all = deliveries(log);
  const positions = counted(log);
  const missing = gaps(positions);
  if (missing.length)
    problems.push(`positions the App numbered never arrived: ${list(missing)}`);
  const doubled = [...Map.groupBy(positions, (item) => item.eventId)]
    .filter(([, items]) => items.length > 1)
    .map(([id]) => id);
  if (doubled.length) problems.push(`counted twice: ${list(doubled)}`);
  const final = log.findLast(queueOf("final"));
  if (!final) problems.push("the phone's queue was not read at the end");
  const refused = (final?.rows ?? []).filter(
    (row) => row.status === "failed_permanent",
  );
  if (refused.length)
    problems.push(
      `positions the App gave up on: ${list(refused.map((row) => row.eventId))}`,
    );
  const outside = log.filter(
    (entry) =>
      entry.caller === "outside" &&
      !(entry.method === "GET" && entry.path === LINK_CHECK_PATH),
  );
  if (outside.length)
    problems.push(
      `requests to an address outside this run: ${list(outside.map((entry) => `${entry.method} ${entry.host}${entry.path}`))}`,
    );
  return {
    problems,
    facts: {
      positionsCounted: positions.length,
      positionsSentAgain: all.length - positions.length,
      leftOnThePhone: final?.rows.length ?? null,
      notSimulated: [
        ...new Set(
          log
            .filter((entry) => isApp(entry) && entry.status === 404)
            .map((entry) => `${entry.method} ${entry.path}`),
        ),
      ],
    },
  };
}

const REQUIRED_BUILD = [
  "commit",
  "android.release",
  "android.api",
  "android.fingerprint",
  "app.apkSha256",
  "app.bundleSha256",
];

/** `steps`: what run-emulator.sh reported per scenario, "passed" or "failed". */
export function buildReceipt({ build, steps, log }) {
  const scenarios = Object.entries(SCENARIOS).map(([name, { acceptance }]) => {
    const requests = checkScenario(name, log);
    const emulator = steps[name] ?? "not_run";
    return {
      scenario: name,
      acceptance,
      passed: emulator === "passed" && requests.passed,
      emulator,
      requests: requests.passed ? "passed" : "failed",
      problems: requests.problems,
      facts: requests.facts,
    };
  });
  const run = checkRun(log);
  const problems = [
    ...run.problems,
    ...REQUIRED_BUILD.filter(
      (key) => !key.split(".").reduce((value, part) => value?.[part], build),
    ).map((key) => `the receipt does not know ${key}`),
  ];
  return {
    task: TASK_ID,
    parentTask: PARENT_TASK_ID,
    environment: "Android emulator with a simulated driver API",
    passed: problems.length === 0 && scenarios.every((item) => item.passed),
    build,
    scenarios,
    wholeRun: { problems, ...run.facts },
    observations: observe(log),
    unverified: UNVERIFIED,
  };
}

/** Seen on the way. Not conditions of the task, so not part of a pass. */
export function observe(log) {
  const ended = log.find(isFact("app", "ended_by_system"));
  const after = "observe_on_duty_after_returning";
  const own = log.filter((entry) => entry.scenario === after);
  const points = own.filter(isFact("point"));
  return {
    androidRestartedTheProcessByItself: ended?.restartedByAndroid ?? null,
    onDutyAfterReturningToTheApp: points.length
      ? {
          places: points.length,
          // Not the ones the App still had from the background.
          positions: counted(own).filter(
            (item) =>
              item.workState === "available" &&
              missingPlaces(points, [item]).length < points.length,
          ).length,
        }
      : null,
  };
}

/* --------------------------------------------------------- simulated service */

export function createLocalService({ now = () => new Date() } = {}) {
  const log = [];
  let scenario = "setup";
  let points = 0;
  let shift = null;
  const losing = { positions: null, sos: null };
  const tokens = new Map();
  const seen = new Set();
  const cases = new Map();
  let newestRecordedAt = "";

  function record(entry) {
    const full = {
      ...entry,
      seq: log.length + 1,
      at: now().toISOString(),
      scenario,
    };
    log.push(full);
    return full;
  }
  const onTrip = () =>
    Object.keys(SCENARIOS).indexOf(scenario) >=
    Object.keys(SCENARIOS).indexOf("background_on_trip");
  /** Whether this answer is lost. The first one starts the clock. */
  function isLost(kind) {
    if (losing[kind] === null) return false;
    const at = now().getTime();
    if (losing[kind] === "armed") losing[kind] = at + LOSS_MS;
    if (at < losing[kind]) return true;
    losing[kind] = null;
    return false;
  }

  const refresh = () => ({
    generatedAt: now().toISOString(),
    staleAfterMs: 30_000,
    dataFreshness: "fresh",
    source: "live",
    lastSuccessfulRefreshAt: now().toISOString(),
    nextSuggestedRefreshAt: null,
  });
  const withRefresh = (items) => ({
    items,
    opsInstructions: [],
    matchingSuppressions: [],
    refresh: refresh(),
  });
  const task = () => ({
    taskId: TASK.taskId,
    orderId: TASK.orderId,
    dispatchJobId: "sim-job-android-1",
    assignmentId: "sim-assignment-android-1",
    serviceProductCode: "taxi_realtime",
    driverId: DRIVER.driverId,
    vehicleId: DRIVER.vehicleId,
    sourcePlatform: null,
    routeProvided: false,
    waypoints: [],
    status: "on_trip",
    acceptedAt: "2026-12-25T00:00:00.000Z",
    departedAt: "2026-12-25T00:01:00.000Z",
    arrivedPickupAt: "2026-12-25T00:02:00.000Z",
    startedAt: "2026-12-25T00:03:00.000Z",
    completedAt: null,
    actualDistanceKm: null,
    actualDurationSec: null,
    fare: null,
    proof: null,
    availableActions: [],
    opsInstructions: [],
    matchingSuppressions: [],
    refresh: refresh(),
  });
  const taskView = () => ({
    taskId: TASK.taskId,
    orderId: TASK.orderId,
    orderDomain: "owned",
    sourcePlatform: "drts",
    platformDisplayName: "DRTS",
    externalOrderId: null,
    nativeStatus: null,
    localStatus: "on_trip",
    driverActionState: "in_progress",
    allowedActions: [],
    routeLocked: true,
    fareAuthority: "drts",
    settlementAuthority: "drts",
    driverPayoutAuthority: "drts",
    requiresManualFallback: false,
    requiresReauth: false,
    syncIssueSummary: null,
    blockingReason: null,
    pickupSummary: TASK.pickup,
    dropoffSummary: TASK.dropoff,
    orderSummary: null,
    deadlineAt: null,
    updatedAt: now().toISOString(),
    availableActions: [],
    opsInstructions: [],
    matchingSuppressions: [],
    refresh: refresh(),
  });
  const identity = () => ({
    actorType: "driver_user",
    actorId: DRIVER.driverId,
    realm: "driver",
  });

  function session(deviceId) {
    const accessToken = `sim-access-${randomBytes(12).toString("hex")}`;
    const refreshToken = `sim-refresh-${randomBytes(12).toString("hex")}`;
    tokens.set(accessToken, deviceId);
    tokens.set(refreshToken, deviceId);
    return {
      accessToken,
      refreshToken,
      tokenType: "Bearer",
      expiresIn: "86400s",
      refreshExpiresIn: "2592000s",
      driverId: DRIVER.driverId,
      deviceId,
      bindingId: DRIVER.bindingId,
      issuedAt: now().toISOString(),
      identity: identity(),
    };
  }

  /** Same rules as the real API: an eventId counts once, a position for
   * another driver is refused, and only a newer one moves the driver. */
  function takePositions(items) {
    return items.map((item) => {
      const duplicate = seen.has(item.eventId);
      seen.add(item.eventId);
      const newer = !duplicate && item.recordedAt > newestRecordedAt;
      if (newer) newestRecordedAt = item.recordedAt;
      return {
        eventId: item.eventId,
        accepted: true,
        duplicate,
        currentLocationUpdated: newer,
        serverReceivedAt: now().toISOString(),
      };
    });
  }

  function takeSos(command) {
    const duplicate = cases.has(command.clientEventId);
    if (!duplicate) {
      const number = String(cases.size + 1).padStart(4, "0");
      const at = now().toISOString();
      cases.set(command.clientEventId, {
        sosEventId: `sim-sos-${number}`,
        incidentId: `sim-incident-${number}`,
        eventNo: `SIM-SOS-${number}`,
        serverReceivedAt: at,
        fleetReportConfirmedAt: at,
      });
    }
    const known = cases.get(command.clientEventId);
    return {
      event: sosEvent(command, known),
      receipt: { ...known, clientEventId: command.clientEventId, duplicate },
    };
  }
  const sosEvent = (command, known) => ({
    ...known,
    clientEventId: command.clientEventId,
    driverId: DRIVER.driverId,
    vehicleId: command.vehicleId ?? null,
    plateNo: command.plateNo ?? null,
    orderId: command.orderId ?? null,
    taskId: command.taskId ?? null,
    status: "submitted",
    eventType: command.eventType ?? null,
    severity: command.severity ?? null,
    description: command.description ?? null,
    location: command.location ?? null,
    originalTriggeredAt: command.originalTriggeredAt,
    offlineAtTrigger: command.offlineAtTrigger === true,
    falseAlarm: {
      dismissed: false,
      dismissedAt: null,
      dismissedByDriverId: null,
      note: null,
    },
    dutyAcknowledgement: { acknowledgedAt: null, acknowledgedByActorId: null },
    createdAt: known.serverReceivedAt,
    updatedAt: known.serverReceivedAt,
  });

  const ok = (data) => ({ status: 200, body: { data } });
  const no = (status, code) => ({
    status,
    body: { error: { code, message: code } },
  });

  /** The answer, and in `entry` what the judge needs to know about it. */
  function answer(request, body, entry) {
    const { path } = entry;
    const route = `${entry.method} ${path}`;
    if (route === `POST ${REGISTER}`) {
      if (body?.activationToken !== DRIVER.activationToken || !body?.deviceId)
        return no(401, "DRIVER_REGISTRATION_INVALID");
      return ok(session(body.deviceId));
    }
    if (route === "POST /api/auth/driver/device/refresh") {
      const deviceId = tokens.get(body?.refreshToken);
      if (!deviceId) return no(401, "DRIVER_DEVICE_REFRESH_INVALID");
      tokens.delete(body.refreshToken);
      return ok(session(deviceId));
    }
    const [, token] =
      /^Bearer (.+)$/.exec(request.headers.authorization ?? "") ?? [];
    if (!tokens.has(token)) return no(401, "UNAUTHORIZED");

    if (route === `POST ${LOCATIONS}`) {
      const items = Array.isArray(body?.items) ? body.items : [];
      if (items.some((item) => item.driverId !== DRIVER.driverId))
        return no(403, "DRIVER_IDENTITY_MISMATCH");
      const acks = takePositions(items);
      entry.positions = items.map((item, i) => ({
        ...Object.fromEntries(
          POSITION_FIELDS.map((field) => [field, item[field]]),
        ),
        duplicate: acks[i].duplicate,
      }));
      return isLost("positions") ? null : ok({ items: acks });
    }
    if (route === `POST ${SOS}`) {
      const result = takeSos(body);
      entry.sos = {
        clientEventId: body.clientEventId,
        idempotencyKey: request.headers["idempotency-key"] ?? null,
        originalTriggeredAt: body.originalTriggeredAt,
        eventNo: result.receipt.eventNo,
        duplicate: result.receipt.duplicate,
      };
      return isLost("sos") ? null : ok(result);
    }
    if (entry.method === "GET" && path.startsWith(`${SOS}/`)) {
      const id = decodeURIComponent(path.slice(SOS.length + 1));
      const known = [...cases].find(([, item]) => item.sosEventId === id);
      if (!known) return no(404, "SOS_EVENT_NOT_FOUND");
      const event = {
        ...known[1],
        clientEventId: known[0],
        status: "submitted",
        dutyAcknowledgement: {
          acknowledgedAt: null,
          acknowledgedByActorId: null,
        },
      };
      return ok({ event, refresh: refresh() });
    }

    if (route === `POST ${CLOCK_IN}`) {
      shift = {
        shiftId: "sim-shift-android-1",
        driverId: DRIVER.driverId,
        vehicleId: body?.vehicleId ?? null,
        status: "active",
        clockedInAt: now().toISOString(),
        clockedOutAt: null,
        startLocation: body?.location ?? null,
        endLocation: null,
        startOdometer: body?.odometer ?? null,
        endOdometer: null,
        notes: null,
        totalHours: null,
      };
      return ok(shift);
    }
    const flag = /^\/api\/admin\/flags\/([^/]+)\/enabled$/.exec(path);
    if (entry.method === "GET") {
      if (flag) return ok({ key: decodeURIComponent(flag[1]), enabled: true });
      switch (path) {
        case SHIFTS:
          return ok({ items: shift ? [shift] : [] });
        case "/api/driver/tasks":
          return ok(withRefresh(onTrip() ? [task()] : []));
        case "/api/driver/task-views":
          return ok(withRefresh(onTrip() ? [taskView()] : []));
        case "/api/platform-presence":
          return ok({
            driverId: DRIVER.driverId,
            presences: [],
            bindablePlatforms: [],
            driverSuppression: { incidentHeld: false, onLeave: false },
            ownedDispatchBlock: null,
            adapterStatuses: [],
            matchingSuppressions: [],
            opsInstructions: [],
            refresh: refresh(),
          });
        case "/api/admin/flags":
          return ok({ flags: [], notes: [] });
        case "/api/identity/context":
          return ok(identity());
        case `/api/driver-settings/${DRIVER.driverId}`:
          return ok({
            driverId: DRIVER.driverId,
            language: "zh-TW",
            notificationsEnabled: true,
            autoAcceptEnabled: false,
            maxAcceptRadius: null,
            preferredAreas: [],
            updatedAt: now().toISOString(),
          });
        case "/api/driver/platform-notices":
        case "/api/driver/platform-notices/notifications":
        case "/api/notifications":
          return ok({ items: [] });
      }
    }
    return no(404, "NOT_SIMULATED");
  }

  function send(response, status, body) {
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.end(JSON.stringify(body));
  }
  async function readBody(request) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
  }

  async function handlePublic(request, response) {
    const host = String(request.headers.host ?? "").replace(/:\d+$/, "");
    const { method } = request;
    const path = new URL(request.url, `https://${API_HOST}`).pathname;
    try {
      // run-emulator.sh asks each name for "/" to see where it leads.
      if (method === "GET" && path === "/") {
        request.resume();
        return send(response, 200, { thisRun: true });
      }
      if (host !== API_HOST) {
        request.resume();
        record({ caller: "outside", method, host, path, status: 421 });
        return send(response, 421, { error: { code: "OUTSIDE_THIS_RUN" } });
      }
      const body = await readBody(request);
      const entry = record({ caller: "app", method, host, path, status: null });
      const reply = answer(request, body, entry);
      if (reply === null) {
        entry.status = "answer_lost";
        request.socket.destroy();
        return;
      }
      entry.status = reply.status;
      send(response, reply.status, reply.body);
    } catch {
      if (!response.headersSent)
        send(response, 400, { error: { code: "INVALID_REQUEST" } });
    }
  }

  /** What run-emulator.sh waits for, within the current scenario. */
  const WAITS = {
    registered: (own) =>
      own.some((entry) => isPost(REGISTER)(entry) && answered(entry)),
    position_on_duty: (own) =>
      deliveries(own).some((item) => item.workState === "available"),
    position_on_trip: (own) =>
      deliveries(own).some((item) => item.workState === "on_trip"),
    position_from_here: (own) => {
      const point = own.findLast(isFact("point"));
      return (
        Boolean(point) && missingPlaces([point], deliveries(own)).length === 0
      );
    },
    lost_answer_repeated: (own) => {
      const sent = deliveries(own);
      const lost = sent.filter((item) => !item.answered);
      return (
        lost.length > 0 &&
        lost.every((first) =>
          sent.some((item) => item.answered && item.eventId === first.eventId),
        )
      );
    },
    queue_delivered: (own) => {
      const snapshot = own.findLast(isFact("queue"));
      return (
        Boolean(snapshot) && queuedIds(snapshot).every((id) => seen.has(id))
      );
    },
    position_after_opening: (own) => {
      const opened = own.findLast(isFact("app", "reopened"));
      return (
        Boolean(opened) &&
        counted(own).some((item) => time(item.recordedAt) >= time(opened.at))
      );
    },
  };

  /** For run-emulator.sh and the flow only; loopback, no TLS. */
  async function handleControl(request, response) {
    const url = new URL(request.url, "http://127.0.0.1");
    const [, action, name] = url.pathname.split("/");
    if (action === "fact" && request.method === "POST") {
      try {
        const body = await readBody(request);
        if (typeof body?.fact !== "string") throw new Error("no fact");
        return send(response, 200, record({ ...body, caller: "script" }));
      } catch {
        return send(response, 400, { error: "not a fact" });
      }
    }
    request.resume();
    if (action === "health") return send(response, 200, { ok: true });
    if (action === "log") return send(response, 200, log);
    if (action === "scenario" && name) {
      scenario = name;
      record({ caller: "script", fact: "started" });
      return send(response, 200, { scenario });
    }
    if (action === "move") {
      const index = points;
      points += 1;
      const point = { index, ...routePoint(index) };
      record({ caller: "script", fact: "point", ...point });
      return send(response, 200, point);
    }
    if (action === "mark" && name) {
      record({ caller: "flow", mark: name });
      return send(response, 200, { marked: name });
    }
    if (action === "lose" && name in losing) {
      losing[name] = "armed";
      record({ caller: "script", fact: "losing_answers", of: name });
      return send(response, 200, { losing: name });
    }
    if (action === "wait" && Object.hasOwn(WAITS, name)) {
      const giveUpAt =
        Date.now() + Number(url.searchParams.get("seconds") ?? 60) * 1000;
      const look = () => {
        if (response.destroyed) return;
        const served = WAITS[name](
          log.filter((entry) => entry.scenario === scenario),
        );
        if (served || Date.now() >= giveUpAt)
          send(response, 200, { served: Boolean(served) });
        else setTimeout(look, 200);
      };
      return look();
    }
    return send(response, 404, { error: "unknown control action" });
  }

  return { log, handlePublic, handleControl };
}

/* --------------------------------------------------------------------- CLI */

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}
async function serve(env) {
  const service = createLocalService();
  const server = https.createServer(
    {
      cert: readFileSync(env.DRIVER_ANDROID_TLS_CERT),
      key: readFileSync(env.DRIVER_ANDROID_TLS_KEY),
    },
    service.handlePublic,
  );
  // Longer than the App waits between positions, so it never meets a
  // connection that is closing.
  server.keepAliveTimeout = 120_000;
  await listen(server, Number(env.DRIVER_ANDROID_TLS_PORT ?? 443), "::");
  await listen(
    http.createServer(service.handleControl),
    Number(env.DRIVER_ANDROID_CONTROL_PORT),
    "127.0.0.1",
  );
  console.log("driver local service is ready");
}

/** The rows the App still has to send, from a copy of its database. */
export async function readQueue(file) {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(file);
  try {
    return database
      .prepare(
        `SELECT event_id AS eventId, sequence_no AS sequenceNo, status,
           retry_count AS retryCount, recorded_at AS recordedAt,
           payload_json ->> 'lat' AS lat, payload_json ->> 'lng' AS lng
         FROM pending_location_events ORDER BY sequence_no`,
      )
      .all();
  } finally {
    database.close();
  }
}

function writeReceipt([buildFile, stepsFile, logFile, receiptFile]) {
  const steps = {};
  for (const line of readFileSync(stepsFile, "utf8").split("\n")) {
    const [name, result] = line.split("\t");
    // A failure is not undone by anything after it.
    if (name && steps[name] !== "failed") steps[name] = result;
  }
  const receipt = buildReceipt({
    build: JSON.parse(readFileSync(buildFile, "utf8")),
    steps,
    log: JSON.parse(readFileSync(logFile, "utf8")),
  });
  writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);
  for (const item of receipt.scenarios)
    console.log(
      `${item.passed ? "PASS" : "FAIL"} ${item.scenario} (emulator ${item.emulator}, requests ${item.requests})${item.problems.map((problem) => `\n     ${problem}`).join("")}`,
    );
  for (const problem of receipt.wholeRun.problems)
    console.log(`FAIL whole run: ${problem}`);
  if (!receipt.passed) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "serve") await serve(process.env);
  else if (command === "receipt") writeReceipt(rest);
  else if (command === "hosts")
    console.log([API_HOST, ...REFUSED_HOSTS].join("\n"));
  else if (command === "scenarios")
    console.log(Object.keys(SCENARIOS).join("\n"));
  else if (command === "activation-link") console.log(ACTIVATION_LINK);
  else if (command === "queue")
    console.log(JSON.stringify(await readQueue(rest[0])));
  else {
    console.error(
      "usage: local-service.mjs serve|receipt|hosts|scenarios|activation-link|queue",
    );
    process.exitCode = 2;
  }
}
