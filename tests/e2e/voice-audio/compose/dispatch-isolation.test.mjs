import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DISPATCH_ISOLATION_SQL as sql } from "../api-db/dispatch-isolation.mjs";
import { effectNames } from "./rejection-call.mjs";
import { randomUUID } from "node:crypto";
import { digestBytes as hash } from "../evidence/format.mjs";
import {
  bookingLine,
  withBookingPair,
  positionBeforeCall,
  withPairDatabases,
  bookingInput,
  readBookingInput,
  openBookingDatabase,
  readIsolatedCall,
} from "./dispatch-isolation.mjs";

function make(expectedOutcome = "consent") {
  const candidateSha = "d".repeat(40);
  const namespace = hash("ns");
  const runId = randomUUID(),
    suffix = runId.replaceAll("-", "");
  const scopeId = randomUUID(),
    callBinding = randomUUID() + "@compose";
  const fixture = {
    runId,
    scopeId,
    tenantId: scopeId,
    lineBindingId: randomUUID(),
    providerAccountId: "spike-endpoint",
    brandId: "voice-audio-" + suffix,
    driverId: "audio-driver-" + suffix,
    vehicleId: "audio-vehicle-" + suffix,
    dnis: bookingLine(candidateSha),
  };
  const name = "voice_audio_" + suffix,
    oid = "123456789";
  const identity = {
    databaseOidSha256: hash(oid),
    databaseNameSha256: hash(name),
    callBindingSha256: hash(callBinding),
  };
  const row = {
    session: "s",
    call: "c",
    provider: "p",
    order: "o",
    job: "j",
    assignment: "a",
    task: "t",
    command: "cmd",
    work: "work",
    closed: true,
    links: 1,
    linked: true,
    confirmation: "q",
    proposal: "r",
    state: "consumed",
    decision: "confirm",
  };
  const rows = [row],
    source = {
      fixture,
      callBinding,
      identity,
      run: {
        runId,
        database: {
          query: async (sql, values) => {
            assert.match(sql, /l.ended_at>=l.started_at/u);
            assert.deepEqual(values, [
              scopeId,
              fixture.providerAccountId,
              fixture.lineBindingId,
            ]);
            return { rows };
          },
        },
      },
    };
  const env = {
    VOICE_AUDIO_HOSTED_PG: "1",
    VOICE_ISOLATED_CANDIDATE_SHA: candidateSha,
    VOICE_COMPOSE_REJECTION_DIAGNOSTIC:
      expectedOutcome === "refusal" ? "1" : "",
  };
  const read = () => {
    env.VOICE_COMPOSE_DISPATCH_PAIR = bookingInput({
      source,
      candidateSha,
      namespace,
      expectedOutcome,
    });
    return readBookingInput(env, namespace, candidateSha);
  };
  const binding = {
    run: hash("cli"),
    namespace,
    candidateSha,
    session: hash("s"),
    call: hash(callBinding),
  };
  const booking = {
    ...binding,
    database: hash(runId),
    position: { driverIdSha256: hash(fixture.driverId), inRadius: true },
    receivedFrames: 100,
    decision: "confirm",
    uaToPbx: { lostPackets: 0 },
    pbxToUa: { lostPackets: 0 },
    pcap: hash("capture"),
    apiCall: hash("c"),
    channel: hash("p"),
    proposal: hash("r"),
    confirmation: hash("q"),
    booking: "passed",
    receipt: "succeeded",
    order: hash("o"),
    command: hash("cmd"),
    work: hash("work"),
    closure: hash("close"),
  };
  const dispatch = {
    ...binding,
    result: { status: "passed" },
    closure: hash("close"),
    offer: {
      job_sha256: hash("j"),
      assignment_sha256: hash("a"),
      task_sha256: hash("t"),
      driver_sha256: hash(fixture.driverId),
      vehicle_sha256: hash(fixture.vehicleId),
      order_sha256: hash("o"),
      work_sha256: hash("work"),
      receipt_sha256: hash("cmd"),
    },
  };
  if (expectedOutcome === "refusal") {
    Object.assign(row, {
      order: null,
      job: null,
      assignment: null,
      task: null,
      command: null,
      work: null,
      links: 0,
      linked: false,
      state: "invalidated",
      decision: "reject",
    });
    Object.assign(booking, {
      booking: "blocked",
      receipt: null,
      decision: "reject",
      order: undefined,
      command: undefined,
      work: undefined,
      closure: undefined,
      rejected: {
        session: hash("s"),
        call: hash("c"),
        confirmation: hash("q"),
        proposal: hash("r"),
        decision: "reject",
        state: "invalidated",
      },
    });
    Object.assign(dispatch, {
      result: { status: "blocked", reason: "missing_booking_receipt" },
      offer: undefined,
      closure: undefined,
      rejected: structuredClone(booking.rejected),
    });
  }
  return {
    source,
    read,
    env,
    namespace,
    name,
    oid,
    row,
    rows,
    booking,
    dispatch,
    check: () =>
      readIsolatedCall({ source, expectedOutcome, booking, dispatch }),
  };
}
test("no dispatch scope is opened for a normal smoke run", () =>
  assert.equal(readBookingInput({}, ""), null));
for (const side of ["consent", "refusal"]) {
  test(
    "private child descriptor names only its " + side + " database",
    async () => {
      const f = make(side),
        input = f.read();
      assert.equal(input.callBinding, f.source.callBinding);
      assert.equal(
        f.env.VOICE_COMPOSE_DISPATCH_PAIR.includes("postgresql"),
        false,
      );
      assert.throws(() =>
        readBookingInput(
          f.env,
          hash("other"),
          f.env.VOICE_ISOLATED_CANDIDATE_SHA,
        ),
      );
      f.env.VOICE_COMPOSE_FAULT = "cut_return";
      assert.throws(f.read);
    },
  );
  test(
    "an ended " + side + " returns only identifiers backed by this call",
    async () => {
      const f = make(side);
      assert.deepEqual(await f.check(), {
        callBinding: f.source.callBinding,
        crmClosed: true,
        orderLinks: Number(side === "consent"),
        voiceSessionId: "s",
        callId: "c",
        providerCallId: "p",
        ...(side === "consent"
          ? { orderId: "o", dispatchJobId: "j", assignmentId: "a", taskId: "t" }
          : {}),
      });
    },
  );
  for (const field of [
    "session",
    "provider",
    "call",
    "confirmation",
    "proposal",
    "order",
    "job",
    "state",
    "command",
    "work",
    "assignment",
    "task",
    "decision",
  ]) {
    test(side + " will not borrow another " + field, async () => {
      const f = make(side);
      f.row[field] = "other";
      await assert.rejects(f.check());
    });
  }
  for (const [label, mutate] of [
    ["active CRM or unequal end time", (f) => (f.row.closed = false)],
    ["wrong durable link", (f) => (f.row.linked = !f.row.linked)],
    ["extra order link", (f) => f.row.links++],
    ["wrong booking database", (f) => (f.booking.database = hash("elsewhere"))],
    ["prior dispatch run", (f) => (f.dispatch.run = hash("older"))],
    ["prior candidate", (f) => (f.dispatch.candidateSha = "c".repeat(40))],
    ["peer namespace", (f) => (f.dispatch.namespace = hash("peer"))],
    ["missing position", (f) => delete f.booking.position],
    ["missing carrier", (f) => f.rows.pop()],
    ["extra row", (f) => f.rows.push(f.row)],
    ["lost frame", (f) => (f.booking.uaToPbx.lostPackets = 1)],
    ["other SIP Call-ID", (f) => (f.booking.call = hash("foreign"))],
    ["silent", (f) => (f.booking.receivedFrames = 0)],
    ["absent dispatch result", (f) => (f.dispatch.result = undefined)],
  ]) {
    test(side + " refuses " + label, async () => {
      const f = make(side);
      mutate(f);
      await assert.rejects(f.check());
    });
  }
}
for (const field of [
  "driverId",
  "vehicleId",
  "scopeId",
  "tenantId",
  "brandId",
  "lineBindingId",
  "providerAccountId",
  "dnis",
  "runId",
]) {
  test("the child rejects a changed " + field, () => {
    const f = make();
    f.source.fixture[field] = "cross";
    assert.throws(f.read);
  });
}
test("a refused call with a later offer cannot be accepted", async () => {
  const f = make("refusal");
  f.dispatch.offer = make().dispatch.offer;
  await assert.rejects(f.check());
});
test("DB ownership checks run before starting the API and clean up mismatches", async () => {
  for (const kind of ["good", "wrong_oid", "wrong_name", "late"]) {
    const f = make(),
      input = f.read();
    let closed = 0;
    const args = {
      input,
      environment: f.env,
      hostedControlUrl: () =>
        new URL("postgresql://127.0.0.1/voice_audio_control"),
      Pool: class {
        constructor({ connectionString }) {
          assert.equal(new URL(connectionString).pathname, "/" + f.name);
        }
      },
      DatabaseService: class {
        async query() {
          return {
            rows: [
              {
                name: kind === "wrong_name" ? "wrong" : f.name,
                oid: kind === "wrong_oid" ? "321" : f.oid,
                sessions: Number(kind === "late"),
              },
            ],
          };
        }
        async onModuleDestroy() {
          closed++;
        }
      },
    };
    if (kind === "good") {
      const { database } = await openBookingDatabase(args);
      assert.equal(closed, 0);
      await database.onModuleDestroy();
    } else await assert.rejects(openBookingDatabase(args));
    assert.equal(closed, 1);
  }
});
for (const failure of ["none", "open", "read", "cleanup", "missing"]) {
  test("both database owners finish after " + failure, async () => {
    const active = new Set(),
      released = [];
    let calls = 0,
      read = false;
    const create = async (env, body) => {
      const id = ++calls;
      if (id === 2 && failure === "open") throw new Error("create failed");
      if (id === 2 && failure === "missing") return;
      active.add(id);
      try {
        await body({ id });
      } finally {
        active.delete(id);
        released.push(id);
      }
      if (id === 1 && failure === "cleanup") throw new Error("drop failed");
    };
    const result = withPairDatabases(create, {}, async (left, right) => {
      assert.equal(active.size, 2);
      read = true;
      assert.deepEqual([left.id, right.id], [1, 2]);
      if (failure === "read") throw new Error("read failed");
      return 42;
    });
    if (failure === "none") assert.equal(await result, 42);
    else await assert.rejects(result);
    assert.equal(active.size, 0);
    assert.equal(calls, 2);
    assert.deepEqual(
      released.sort(),
      ["open", "missing"].includes(failure) ? [1] : [1, 2],
    );
    assert.equal(read, !["open", "missing"].includes(failure));
  });
}

test("the PBX number is pinned across cold databases and separated by revision", () => {
  const sha = "d".repeat(40);
  const dnis = bookingLine(sha);
  assert.match(dnis, /^700[1-9]\d{36}$/u);
  assert.equal(dnis, bookingLine(sha));
  assert.notEqual(dnis, bookingLine("e".repeat(40)));
  for (const bad of ["", sha + "a", "g".repeat(40), null])
    assert.throws(() => bookingLine(bad));
});

function stationary() {
  const f = make().source;
  const { fixture } = f;
  fixture.pickup = { lat: 24.92, lng: 121.23 };
  Object.assign(f.run, {
    runId: fixture.runId,
    database: { query: async () => ({ rows: [{ sessions: 0 }] }) },
  });
  const old = new Date(Date.now() - 120000).toISOString();
  const pos = {
    ...fixture.pickup,
    accuracyM: 5,
    recordedAt: old,
    updatedAt: old,
    driverId: fixture.driverId,
  };
  let changed = 0;
  const registry = {
    findLatestDriverLocation: async (id) => {
      assert.equal(id, fixture.driverId);
      return { ...pos };
    },
    upsertDriverLocation: async (v) => {
      assert.equal(v.driverId, fixture.driverId);
      assert.equal(v.lat, 24.92);
      assert.equal(v.lng, 121.23);
      assert.equal(v.accuracyM, 5);
      assert.ok(Date.parse(v.recordedAt) <= Date.now());
      changed++;
      Object.assign(pos, v, { updatedAt: new Date().toISOString() });
      return true;
    },
  };
  const source = {
    registry,
    withinRadius: (pickup, candidate) => {
      assert.deepEqual(pickup, fixture.pickup);
      assert.equal(candidate.driverId, fixture.driverId);
      return (
        Date.now() - Date.parse(candidate.currentLocation.recordedAt) <= 90000
      );
    },
  };
  const run = () =>
    positionBeforeCall({
      run: f.run,
      fixture,
      store: { stationaryDriver: () => source },
    });
  return {
    run,
    fixture,
    source,
    registry,
    database: f.run.database,
    changed: () => changed,
    pos,
  };
}
test("one real-time stationary position precedes the private call", async () => {
  const f = stationary();
  const trace = await f.run();
  assert.equal(f.changed(), 1);
  assert.equal(trace.wasInRadius, false);
  assert.equal(trace.inRadius, true);
  assert.ok(trace.startAgeMs >= 120000);
  assert.ok(trace.updatedAgeMs >= 0);
  assert.equal(trace.driverIdSha256, hash(f.fixture.driverId));
  assert.equal(JSON.stringify(trace).includes(f.fixture.driverId), false);
});
for (const [label, alter] of [
  [
    "no position",
    (f) => (f.registry.findLatestDriverLocation = async () => null),
  ],
  ["other supply", (f) => (f.pos.driverId = "peer")],
  ["other line", (f) => (f.fixture.providerAccountId = "other")],
  ["changed coordinates", (f) => (f.pos.lat = 25)],
  ["missing accuracy", (f) => delete f.pos.accuracyM],
  [
    "already admitted",
    (f) => (f.database.query = async () => ({ rows: [{ sessions: 1 }] })),
  ],
  [
    "clock in future",
    (f) => (f.pos.recordedAt = new Date(Date.now() + 3600000).toISOString()),
  ],
  [
    "missed write",
    (f) => (f.registry.upsertDriverLocation = async () => false),
  ],
  [
    "old position after write",
    (f) => (f.registry.upsertDriverLocation = async () => true),
  ],
  ["not eligible after update", (f) => (f.source.withinRadius = () => false)],
]) {
  test("the dispatch fixture must reject " + label, async () => {
    const f = stationary();
    alter(f);
    await assert.rejects(f.run);
  });
}

// Exercise the real immutable-file hook and all five comparisons. Only the
// product database and the two CLI results are doubles in this lifecycle test.
function pairSide(side, oid) {
  const { source, row, booking, dispatch, name } = make(side);
  const { fixture, run } = source;
  const tables = {
    databaseIdentity: [
      {
        database_name: name,
        database_oid: oid,
        db_epoch_us: "1000",
        db_iso: "2026-12-28T00:00:00Z",
      },
    ],
    resourceScopes: [
      {
        scope_id: fixture.scopeId,
        brand_id: fixture.brandId,
        status: "active",
      },
    ],
    registryDrivers: [
      { driver_id: fixture.driverId, record_driver_id: fixture.driverId },
    ],
    registryVehicles: [
      { vehicle_id: fixture.vehicleId, record_vehicle_id: fixture.vehicleId },
    ],
    sessions: [],
    callLegs: [],
    crmCallSessions: [],
    orders: [],
    jobs: [],
    assignments: [],
    tasks: [],
  };
  let released = false;
  run.database.withTransaction = async (work) =>
    work({
      async query(statement) {
        if (released) throw Error("dropped");
        if (statement === sql.setReadOnlyTx) return { rows: [] };
        const table = Object.keys(tables).find((k) => sql[k] === statement);
        assert.ok(table);
        return { rows: tables[table] };
      },
    });
  const effects = Object.fromEntries(effectNames.map((k) => [k, 0]));
  function settle(input) {
    const namespace = hash(side);
    const { callBinding } = JSON.parse(input(side, namespace));
    const entry = { candidateSha: booking.candidateSha, runId: side };
    row.session += side;
    row.call += side;
    row.provider += side;
    const ids = { voice_session_id: row.session, call_id: row.call };
    const provider_account_id = fixture.providerAccountId;
    tables.sessions.push({
      ...ids,
      provider_account_id,
      provider_call_id: row.provider,
      resource_scope_id: fixture.scopeId,
      line_binding_id: fixture.lineBindingId,
      dialog_state: "closed",
      media_state: "ended",
      created_at_epoch_us: "1001",
    });
    tables.callLegs.push({
      voice_session_id: row.session,
      provider_account_id,
      provider_leg_id: row.provider,
      leg_role: "inbound_carrier",
      started_at_epoch_us: "1001",
      ended_at_epoch_us: "1002",
    });
    tables.crmCallSessions.push({
      ...ids,
      record_call_id: row.call,
      record_voice_session_id: row.session,
      status: "closed",
      record_status: "closed",
    });
    const binding = {
      call: hash(callBinding),
      session: hash(row.session),
      run: hash(side),
      namespace,
    };
    Object.assign(booking, binding, {
      apiCall: hash(row.call),
      channel: hash(row.provider),
    });
    Object.assign(dispatch, binding);
    if (side === "refusal") {
      for (const snapshot of [booking.rejected, dispatch.rejected])
        Object.assign(snapshot, {
          session: booking.session,
          call: booking.apiCall,
        });
    } else {
      const order = { order_id: row.order, record_order_id: row.order };
      const scope = {
        has_top_scope: true,
        top_scope_type: "string",
        top_scope: fixture.scopeId,
      };
      const job = {
        ...order,
        dispatch_job_id: row.job,
        record_dispatch_job_id: row.job,
      };
      const offer = {
        ...job,
        ...scope,
        assignment_id: row.assignment,
        record_assignment_id: row.assignment,
        task_id: row.task,
        record_task_id: row.task,
        driver_id_type: "string",
        driver_id: fixture.driverId,
        vehicle_id_type: "string",
        vehicle_id: fixture.vehicleId,
      };
      tables.orders.push({
        ...order,
        ...scope,
        call_id: row.call,
        record_call_id: row.call,
        actor_voice_session_id: row.session,
      });
      tables.jobs.push(job);
      tables.assignments.push({ ...offer });
      tables.tasks.push({ ...offer });
      for (const k of effectNames) effects[k] = 1;
    }
    const bytes = Buffer.from(JSON.stringify(booking));
    dispatch.bookingSha256 = hash(bytes);
    return { entry, booking: JSON.parse(bytes), bytes, dispatch };
  }
  return {
    tables,
    fixture,
    run,
    settle,
    effects,
    release: () => {
      released = true;
    },
    released: () => released,
  };
}

async function paired(t, alter) {
  const root = mkdtempSync(join(tmpdir(), "dispatch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const left = pairSide("consent", "201"),
    right = pairSide("refusal", "202");
  const sides = [left, right];
  let index = 0;
  const find = (run) => sides.find((s) => s.run === run);
  const product = {
    withVoiceAudioDatabase: async (_env, use) => {
      const side = sides[index++];
      try {
        await use(side.run);
      } finally {
        side.release();
      }
    },
    seedVoiceAudioRun: async (run) => find(run).fixture,
    loadCallModules: () => ({ effects: async (run) => find(run).effects }),
  };
  try {
    return await withBookingPair(
      {
        candidateSha: "d".repeat(40),
        product,
        environment: {},
        root,
        policy: () => ({}),
      },
      async (input) => {
        const dir = join(root, readdirSync(root)[0]);
        assert.deepEqual(readdirSync(dir).sort(), [
          "consent.json",
          "refusal.json",
        ]);
        const file = join(dir, "consent.json");
        assert.equal(statSync(file).mode & 0o777, 0o400);
        const traces = {
          consent: left.settle(input),
          refusal: right.settle(input),
        };
        assert.throws(() => input("consent", hash("replay")));
        alter?.({ traces, left, right, file });
        return traces;
      },
    );
  } finally {
    assert.ok(sides.every((side) => side.released()));
    assert.deepEqual(readdirSync(root), []);
  }
}
test("only a clean pair proves the three independent swaps and the seven effects", async (t) => {
  const result = await paired(t);
  assert.equal(result.livePasses, 0);
  for (const [side, n] of [
    ["consent", 1],
    ["refusal", 0],
  ]) {
    const { preCall, postCall, effects } = result[side];
    assert.equal(preCall.allowlistSha256, postCall.allowlistSha256);
    assert.equal(postCall.dispatchAcceptanceEligible, Boolean(n));
    assert.deepEqual(
      effects,
      Object.fromEntries(effectNames.map((k) => [k, n])),
    );
    for (const [name, s, d, v] of [
      ["own", 0, 0, 0],
      ["swapScope", 1, 0, 0],
      ["swapDriver", 0, 1, 0],
      ["swapVehicle", 0, 0, 1],
      ["swapAll", 1, 1, 1],
    ]) {
      assert.deepEqual(postCall.controls[name], {
        orders: n,
        jobs: n,
        assignments: n,
        tasks: n,
        outsideScope: s * n * 4,
        outsideDriver: d * n * 2,
        outsideVehicle: v * n * 2,
        otherScopes: s,
        otherDrivers: d,
        otherVehicles: v,
      });
    }
  }
});
for (const [name, alter] of [
  ["absent pre-call file", ({ file }) => unlinkSync(file)],
  ["missing refusal", ({ traces }) => delete traces.refusal],
  [
    "mixed booking bytes",
    ({ traces }) => (traces.refusal.bytes = traces.consent.bytes),
  ],
  [
    "swapped receipt",
    ({ traces }) => (traces.refusal.dispatch = traces.consent.dispatch),
  ],
  ["wrong CLI run", ({ traces }) => (traces.consent.entry.runId = "other")],
  [
    "equal session time",
    ({ left }) => (left.tables.sessions[0].created_at_epoch_us = "1000"),
  ],
  [
    "session before freeze",
    ({ right }) => (right.tables.sessions[0].created_at_epoch_us = "999"),
  ],
  [
    "replaced database",
    ({ left }) => (left.tables.databaseIdentity[0].database_oid = "991"),
  ],
  ["early drop of first database", ({ left }) => left.release()],
  ["extra unlinked order", ({ left }) => left.tables.orders.push({})],
  ["extra unlinked task", ({ right }) => right.tables.tasks.push({})],
  ["extra driver", ({ right }) => right.tables.registryDrivers.push({})],
  ["late refusal receipt", ({ right }) => right.effects.receipts++],
  [
    "missing carrier end",
    ({ left }) => (left.tables.callLegs[0].ended_at_epoch_us = null),
  ],
])
  test("pair fails and releases both owners on " + name, async (t) =>
    assert.rejects(paired(t, alter)),
  );
