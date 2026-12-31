import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { audioTurns } from "../../../../fixtures/voice-audio-e2e/sources.mjs";
import { validateCorpus } from "../../../../fixtures/voice-audio-e2e/validate.mjs";
import { startIdentityServer } from "../../asterisk/isolated/google-identity.mjs";
import { createCorrelationHasher } from "../../evidence/validate.mjs";
import {
  createFaultSchema,
  openFaultReceiptRecorder,
  openFaultStore,
} from "../fault-postgres-store.mjs";
import { runCall } from "./call.mjs";
import { REFUSED_AFTER_END } from "../fault-policy.mjs";
import { createCases } from "./cases.mjs";
import { createRecogniser, echoOf, voice } from "./provider-peer.mjs";
import {
  EMAIL,
  ENDPOINT,
  PORTS,
  attestPackage,
  exited,
  inventory,
  keyRing,
  save,
  secrets,
  startApi,
  stop,
} from "./stack.mjs";

const repo = `${import.meta.dirname}/../../../../..`;
// Scoped to this one call. See asterisk/isolated/database.ts.
const { require: requireTs } = createRequire(`${repo}/apps/api/package.json`)(
  "tsx/cjs/api",
);
process.env.JWT_KEY_RING_JSON = keyRing; // Of the receipt query.
const db = requireTs("./database.ts", import.meta.filename);

const [evidence, work, pbxPackage, ...chosen] = process.argv.slice(2);
const candidateSha = process.env.VOICE_ISOLATED_CANDIDATE_SHA;

const SEED = "voice-fault-20261225";

// ---- The one conversation ------------------------------------------------------
const script = {
  request: "utt_b01_01",
  consent: "utt_b01_02",
  interruption: "utt_g05_02",
  stops: { pickup: "松壽路20號", dropoff: "南港軟體園區二期" },
};
const placesOf = ({ pickup, dropoff }) => [
  {
    placeId: "fault-pickup",
    words: "松壽路20號",
    address: "示例市信義區松壽路20號",
    point: pickup,
  },
  {
    placeId: "fault-dropoff",
    words: "南港軟體園區",
    address: "示例市南港區園區街3號",
    point: dropoff,
  },
];
const assetRoot = new URL(
  "../../../../fixtures/voice-audio-e2e/",
  import.meta.url,
);
const { playbackAssets } = await validateCorpus(
  JSON.parse(readFileSync(new URL("manifest.json", assetRoot), "utf8")),
  { assetRoot },
);
const clip = (turnId) => {
  const { case_id, transcoded } = playbackAssets.find(
    ({ turn_id }) => turn_id === turnId,
  );
  return {
    id: turnId,
    text: audioTurns.get(case_id).get(turnId).content_or_event,
    sha256: transcoded.sha256,
    ulaw: readFileSync(new URL(transcoded.location, assetRoot)),
  };
};
const clips = [script.request, script.consent, script.interruption].map(clip);

// What the caller's line can return of what it was sent.
const echoes = ["readback", "other"].map((prompt) => {
  const ulaw = echoOf(voice(prompt));
  const path = `${work}/echo-${prompt}.ulaw`;
  writeFileSync(path, ulaw, { mode: 0o600 });
  return {
    id: `echo_${prompt}`,
    sha256: createHash("sha256").update(ulaw).digest("hex"),
    location: pathToFileURL(path).href,
  };
});
const sha256Of = (id) =>
  [...clips, ...echoes].find((known) => known.id === id).sha256;

const failures = [];
function fail(prefix, error) {
  failures.push(`${prefix}${error.message}`);
  appendFileSync(`${evidence}/errors.log`, `${prefix}${error.stack}\n`, {
    mode: 0o600,
  });
}

// Developer's copy. Raw IDs, but no credentials.
const debug = (name, value) =>
  writeFileSync(
    `${evidence}/${name}.debug.json`,
    JSON.stringify(
      { ...value, pcap: undefined, worker: undefined, mediaCapture: undefined },
      (key, inner) =>
        [
          "raw",
          "audio",
          "call_authority_token",
          "token",
          "boundaries",
          "attempt",
          "authorization",
        ].includes(key)
          ? undefined
          : key === "session" && inner?.sessionId
            ? { sessionId: inner.sessionId, role: inner.role }
            : inner,
      1,
    ),
  );

await attestPackage(pbxPackage);
const before = new Set(await inventory());
const identity = await startIdentityServer({
  port: PORTS.identity,
  email: EMAIL,
});
const summary = { candidateSha, seed: SEED, node: process.version, calls: {} };
try {
  await db.withVoiceAudioDatabase(process.env, async (databaseRun) => {
    const { database, connectionString, runId } = databaseRun;
    const seeded = await db.seedVoiceAudioRun(databaseRun);
    const line = await database.withTransaction((tx) =>
      new db.VoicePolicyService(undefined, database).upsertLineBindingDurable(
        tx,
        {
          providerAccountId: ENDPOINT, // What the Worker reports.
          dnis: seeded.dnis,
          brandId: seeded.brandId,
          operatingProfileId: "ordinary_taxi",
          queueId: seeded.queueId,
        },
      ),
    );
    const fixture = {
      ...seeded,
      providerAccountId: ENDPOINT,
      lineBindingId: line.lineBindingId,
    };
    const faultRun = { runId, connectionString };
    await createFaultSchema(faultRun);
    const store = await openFaultStore(faultRun);
    const receipts = await openFaultReceiptRecorder(faultRun);
    const clock = {
      now: store.now,
      at(deadlineMs, wake) {
        let timer;
        const arm = () => {
          const left = deadlineMs - store.now();
          if (left <= 0 && timer !== undefined) wake();
          else timer = setTimeout(arm, Math.max(left, 0));
        };
        arm();
        return () => clearTimeout(timer);
      },
      // The UA and the Worker report CLOCK_MONOTONIC, as this process reads it.
      fromMonotonicUs: (us) =>
        Math.floor(
          store.now() - (Number(process.hrtime.bigint() / 1000n) - us) / 1000,
        ),
    };
    let api;
    try {
      api = await startApi({
        logPath: `${evidence}/api.log`,
        connectionString,
        fixture,
        identityOrigin: identity.origin,
        candidateSha,
        places: placesOf(fixture),
      });
      const hashId = createCorrelationHasher(randomBytes(32));
      const cases = createCases({
        db,
        databaseRun,
        store,
        clock,
        hashId,
        script,
        seed: SEED,
        runIdHash: hashId("run", runId),
        fixture,
        queryReceipt: db.createReceiptQuery(databaseRun),
        recognise: createRecogniser(clips),
        sha256: sha256Of,
        receipts,
      });
      const context = {
        evidence,
        work,
        pbxPackage,
        candidateSha,
        fixture,
        clock,
        hashId,
        corpus: {
          playbackAssets: [
            ...playbackAssets,
            ...echoes.map((transcoded) => ({ transcoded })),
          ],
          assetRoot,
          sha256: sha256Of,
        },
        clips,
        script,
        identityOrigin: identity.origin,
        countOpenOffers: async (channelId) => {
          const { rows } = await database.query(
            `SELECT count(*)::int AS open
               FROM voice.handoff h JOIN voice.session s USING (voice_session_id)
              WHERE s.provider_account_id = $1 AND s.provider_call_id = $2
                AND h.state IN ('queued', 'claimed', 'active')
                AND s.dialog_state <> 'closed' AND s.media_state <> 'ended'`,
            [ENDPOINT, channelId],
          );
          return rows[0].open;
        },
      };
      const { scenarios } = cases;
      const selected = chosen.length ? chosen : Object.keys(scenarios);
      const unknown = selected.filter(
        (name) => !Object.hasOwn(scenarios, name),
      );
      if (unknown.length) throw new Error(`Unknown cases: ${unknown}`);
      const calls = [];
      for (const name of selected) {
        try {
          const call = await runCall(context, name, {
            ...scenarios[name],
            finished: (seen) => debug(name, seen),
          });
          const result = (summary.calls[name] = {
            lifecycle: call.lifecycle.status,
            reason: call.lifecycle.reason,
            counts: call.lifecycle.orphanCheck?.counts,
            wrote: call.wrote,
            resent: call.resent?.outcome,
            ...(call.attempt && {
              ...(await cases.judge(call, scenarios[name])),
              ...(await cases.restarted(call)),
              measured: call.measured, // By the judge.
            }),
          });
          if (call.observed) debug(`${name}/observed`, call.observed);
          calls.push(call);
          const { attempt, resent } = call;
          const required = {
            lifecycle: result.lifecycle === "pass",
            // Only the caller who hung up is not there to be answered again.
            resend:
              !resent ||
              result.resent ===
                (name === "hangup" ? REFUSED_AFTER_END : "idempotent_replay"),
            recovery: !attempt || result.assessment.ok,
            once: !attempt || result.injectedAgain === 0,
            receipt: !attempt || result.afterReceipt?.status === "succeeded",
          };
          for (const [what, ok] of Object.entries(required))
            if (!ok) failures.push(`${name}: ${what}`);
        } catch (error) {
          fail(`${name}: `, error);
        }
      }
      // What only the whole run can show, on the calls it has.
      const judged = calls.filter(({ attempt }) => attempt);
      for (const [at, call] of judged.entries()) {
        const other = judged[(at + 1) % judged.length];
        if (other === call) continue;
        const splices = await cases.splice(call, other);
        summary.calls[call.name].splices = splices;
        for (const [part, reason] of Object.entries(splices))
          if (!reason) failures.push(`${call.name}: accepted foreign ${part}`);
      }
      for (const call of calls) {
        const result = summary.calls[call.name];
        if (call.resent) {
          result.expired = await cases.resendExpired(call);
          const { hangupReported, outcome, sameReceipt, wrote } =
            result.expired;
          // By now the caller has hung up, which closes the call as soon as the
          // API hears of it. Only a Worker that was stopped during its call
          // cannot tell, and the next one does not either.
          if (!hangupReported && call.name !== "worker_restart")
            failures.push(`${call.name}: hangup not reported`);
          const expected = hangupReported
            ? REFUSED_AFTER_END
            : "idempotent_replay";
          if (outcome !== expected || !sameReceipt || wrote.length)
            failures.push(`${call.name}: expired resend`);
        }
        await scenarios[call.name].after?.(call);
        if (call.late) {
          result.late = call.late;
          const { outcome, wrote, orderId } = call.late;
          if (outcome !== REFUSED_AFTER_END)
            failures.push(`${call.name}: the late answer was not refused`);
          if (wrote.length || orderId)
            failures.push(`${call.name}: the late answer booked`);
        }
      }
    } finally {
      if (api && !exited(api)) await stop(api);
      await Promise.all([store.close(), receipts.close()]);
    }
  });
} catch (error) {
  fail("", error);
} finally {
  await identity.close();
  summary.leftovers = (await inventory()).filter((entry) => !before.has(entry));
  if (summary.leftovers.length) failures.push("something was left behind");
  summary.failures = failures;
  save(`${evidence}/summary.json`, summary);
}
for (const entry of readdirSync(evidence, {
  recursive: true,
  withFileTypes: true,
})) {
  if (!entry.isFile()) continue;
  const bytes = readFileSync(`${entry.parentPath}/${entry.name}`);
  if (secrets.some((value) => bytes.includes(value)))
    throw new Error(`A run credential reached ${entry.name}`);
}
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else
  console.log(
    `Isolated fault runs passed: ${Object.keys(summary.calls).join(", ")}`,
  );
