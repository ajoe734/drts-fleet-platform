import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { inspectWav } from "../../../fixtures/voice-audio-e2e/wav.mjs";
import { digestBytes } from "../evidence/format.mjs";
import { canonical } from "../faults/isolated/provider-peer.mjs";
import { startListening } from "../provider/full-booking/caller.mjs";
import { nextTurn } from "../provider/full-booking/policy.mjs";
import {
  computeUlawRms,
  pcm16LeToUlaw,
} from "../sip-to-llm-sim/audio-synth.mjs";
import {
  BOOKING_RESPONSE_SPECS,
  loadBookingResponses,
} from "./booking-responses.mjs";
import { compileCase, indexPlaybackAssets } from "../scenario/timeline.mjs";

// The relation is to the original caller turn, not permission to replay it.
// Only an explicit request to repeat the entire request can use it again.
const questions = [
  "pickup",
  "dropoff",
  "route",
  "entrance",
  "party",
  "timing",
  "contact",
  "needs",
  "affirm",
  "repeat",
  "pardon",
];
function relation(branch) {
  const answer = !questions.includes(branch) && branch !== "request";
  return {
    branch,
    turn_id: answer ? "utt_b01_02" : "utt_b01_01",
    ...(answer && { event_ref: "evt_b01_rb" }),
    ...(branch === "reject" && { source_turn_id: "utt_c12_01" }),
  };
}

/** Inspect exactly the same approved assets that the UA will play. */
export async function bookingMaterials(manifest, options = {}) {
  const { playbackAssets } = await validateCorpus(
    manifest,
    options.assetRoot ? { assetRoot: options.assetRoot } : undefined,
  );
  const responses = await loadBookingResponses({
    assetRoot: options.assetRoot,
    manifest: options.responseManifest,
    corpusAssets: playbackAssets,
    cases: options.cases,
  });
  const index = indexPlaybackAssets(
    playbackAssets.filter((a) => a.source_type === "synthetic_tts"),
  );
  const booking = compileCase("VA-B01", index);
  const refusal = compileCase("VA-C12", index);
  const branches = [
    "request",
    ...questions,
    "confirm",
    "correct",
    "reject",
    "unclear",
  ];
  const rows = branches.map((branch) => {
    const link = relation(branch);
    if (["request", "confirm", "reject"].includes(branch)) {
      const plan = branch === "reject" ? refusal : booking;
      const id = link.source_turn_id ?? link.turn_id;
      const media = plan.steps.find((s) => s.turn_id === id)?.media;
      const allowed_stages =
        branch === "request" ? ["first", "pre_readback"] : ["post_readback"];
      if (!media) {
        return {
          ...link,
          origin: "original_case_turn",
          allowed_stages,
          reason: "missing_branch_audio",
        };
      }
      const asset = playbackAssets.find(
        (a) => a.utterance_id === media.utterance_id,
      );
      return {
        ...link,
        origin: "original_case_turn",
        allowed_stages,
        media,
        duration_ms: asset.transcoded.duration_ms,
      };
    }
    const spec = BOOKING_RESPONSE_SPECS[branch];
    const aux = responses.byBranch.get(branch);
    if (aux) {
      return {
        ...link,
        origin: aux.origin,
        category: aux.category,
        catalog_version: aux.catalog_version,
        text_sha256: aux.text_sha256,
        allowed_stages: [...aux.allowed_stages],
        media: aux.media,
        duration_ms: aux.duration_ms,
      };
    }
    return {
      ...link,
      origin: spec.origin,
      category: spec.category,
      allowed_stages: [...spec.allowed_stages],
      reason: "missing_branch_audio",
      gap_detail:
        spec.refusal_reason ??
        spec.gap_detail ??
        "auxiliary_audio_not_registered",
    };
  });
  return {
    playbackAssets: [...playbackAssets, ...responses.playbackAssets],
    rows: structuredClone(rows),
    responses: {
      catalog_version: responses.catalog_version,
      b01_context_sha256: responses.b01_context_sha256,
      criteria_sha256: responses.criteria_sha256,
      criteria_v2_sha256: responses.criteria_v2_sha256,
      approved_branches: responses.approvedBranches,
      unachieved_branches: responses.unachievedBranches,
      refused_branches: responses.refusedBranches,
    },
    bind: (opts) => bind(rows, opts),
  };
}

const present = (value) => typeof value === "string" && !!value.trim();
const time = (value) => Number.isSafeInteger(value) && value >= 0;
const pickup = "示例市信義區松壽路20號";
const dropoff = "示例市南港區園區街3號";

// These place IDs are also used by full-booking/maps.mjs for Zhongli.
// Never use readSlot.route_matches or an ASR keyword alone as a route check.
function matchesRequest(p) {
  function matchesStop(stop, placeId, address, descriptions) {
    const a = stop?.address;
    const plan = stop?.pickupPlan;
    const note = plan?.passengerDescription ?? "";
    // VoiceLocationService keeps the provider address and appends the
    // passenger's description to the driver address. spokenNotes omits
    // roads already in the address, but retains the park at the destination.
    const spoken = note && address === dropoff ? [note] : [];
    return (
      a?.placeId === placeId &&
      (stop.placeId === undefined || stop.placeId === placeId) &&
      a.normalizedAddress === address &&
      descriptions.includes(note) &&
      a.address === address + (note ? "（乘客描述：" + note + "）" : "") &&
      (!plan ||
        (plan.readback?.address === address &&
          isDeepStrictEqual(
            plan.readback.notes?.map((n) => n.text),
            spoken,
          )))
    );
  }
  return (
    p?.timing?.mode === "on_demand" &&
    p.passengerCount === 1 &&
    matchesStop(p.pickupLocation, "audio-pickup", pickup, [
      "",
      "道路：松壽路",
    ]) &&
    matchesStop(p.dropoffLocation, "audio-dropoff", dropoff, [
      "",
      "南港軟體園區二期",
      "示例南港軟體園區二期",
      "地標：南港軟體園區二期",
      "地標：示例南港軟體園區二期",
    ]) &&
    p.productPreference === "ordinary_taxi" &&
    p.luggageCount === 0 &&
    p.luggageSize === "standard" &&
    isDeepStrictEqual(p.requiredCapabilities, []) &&
    p.passengerInstructions === null
  );
}

// Compare the *entire* observation, retaining negation, numbers and word
// boundaries that affect meaning. Never feed the script to the recognizer.
// Vosk returns simplified Mandarin. Only fold orthographic variants.
const variants = {
  请: "請",
  确: "確",
  认: "認",
  时: "時",
  车: "車",
  点: "點",
  义: "義",
  区: "區",
  寿: "壽",
  号: "號",
  园: "園",
  软: "軟",
  体: "體",
  预: "預",
  费: "費",
  计: "計",
  资: "資",
  诉: "訴",
  问: "問",
  吗: "嗎",
  两: "兩",
  个: "個",
  门: "門",
  轮: "輪",
  儿: "兒",
  联: "聯",
  系: "係",
  电: "電",
  话: "話",
  网: "網",
  约: "約",
  换: "換",
  对: "對",
  错: "錯",
  说: "說",
  听: "聽",
  没: "沒",
  这: "這",
  里: "裡",
  边: "邊",
  无: "無",
  碍: "礙",
  宠: "寵",
  导: "導",
  侧: "側",
  称: "稱",
  贵: "貴",
  机: "機",
  场: "場",
  桥: "橋",
  镇: "鎮",
  华: "華",
  爱: "愛",
  坜: "壢",
  为: "為",
  东: "東",
  后: "後",
  周: "週",
  钱: "錢",
  怎: "怎",
  么: "麼",
  样: "樣",
  还: "還",
  给: "給",
  厅: "廳",
  楼: "樓",
  线: "線",
  几: "幾",
  发: "發",
  从: "從",
  帮: "幫",
  务: "務",
  终: "終",
  数: "數",
  种: "種",
  间: "間",
  现: "現",
  马: "馬",
  订: "訂",
  单: "單",
  层: "層",
  码: "碼",
  栋: "棟",
  馆: "館",
  复: "複",
  内: "內",
  烦: "煩",
  络: "絡",
  统: "統",
  编: "編",
  达: "達",
  类: "類",
  载: "載",
  来: "來",
  会: "會",
  将: "將",
  裏: "裡",
};
function words(text) {
  return text
    .normalize("NFKC")
    .replace(/./gu, (c) => variants[c] ?? c)
    .replace(/[\s。，、！？：,.!?:()]/gu, "")
    .replace(/二十號/gu, "20號")
    .replace(/三號/gu, "3號")
    .replace(/一位/gu, "1位");
}

// The carrier includes the quiet edges that ua_caller.py SpeechDetector
// drops from heard-N.wav. Match all RTP first, then exactly the UA segment.
function heardReadback(source, pinned, bytes, row) {
  if (
    source?.playbackId !== pinned.playbackId ||
    source.scriptSha256 !== row.script_sha256 ||
    !(source.renderedPcmu instanceof Uint8Array) ||
    !(source.receivedPcmu instanceof Uint8Array)
  )
    return false;
  const rendered = canonical(source.renderedPcmu);
  const received = canonical(source.receivedPcmu);
  row.rendered_sha256 = digestBytes(rendered);
  row.received_sha256 = digestBytes(received);
  const frame = 160;
  if (rendered.length % frame || !rendered.equals(received)) return false;

  // PJSUA2 can start its 20 ms frames between RTP packet boundaries.
  // Use the recording only to recover that phase. Scan the entire playback
  // on the UA clock so an exact match in the middle cannot authorize a reply.
  const heard = canonical(bytes);
  const offset = received.indexOf(heard);
  if (offset < 0) return false;
  const phase = offset % frame;
  const aligned = phase
    ? Buffer.concat([
        Buffer.alloc(frame - phase, 0xff),
        received,
        Buffer.alloc(phase, 0xff),
      ])
    : received;
  let onset = 0,
    start,
    end;
  for (let i = 0; i < aligned.length; i += frame) {
    if (computeUlawRms(aligned.subarray(i, i + frame)) >= 300 / 32768) {
      if (++onset === 3 && start === undefined) start = i - 2 * frame;
      end = i + frame;
    } else onset = 0;
  }
  return start !== undefined && aligned.subarray(start, end).equals(heard);
}

function checkSummary(proposal, answer) {
  const script = proposal.authoritativeReadback;
  if (!present(script) || /[0-9][.,][0-9]/u.test(script))
    return "readback_mismatch";
  const text = words(script);
  // The case requires a rate and conditions too. Do not supply missing
  // words on behalf of the booking service, even for a valid armed slot.
  // A refusal can stop the booking even if the rate was omitted.
  if (answer === "confirm" && !text.includes("預估費率")) return "missing_rate";
  const note =
    proposal.payload.dropoffLocation.pickupPlan?.passengerDescription;
  const stops = new RegExp(
    "^(?:請確認本次)?即時叫車上車(?:地點)?" +
      pickup +
      "(?:下車(?:地點)?|目的地)" +
      dropoff +
      (note ? "乘客描述" + words(note) : "") +
      "乘客1位" +
      "(?:預估費率(?:依跳表計費|按表計費))?(?:如果資料正確請告訴我確認|請問正確嗎)$",
    "u",
  );
  return stops.test(text) ? null : "readback_conditions";
}

function boundPresentation(slot, pinned, playback, armed) {
  const p = pinned?.proposal;
  const d = playback.present;
  return (
    p &&
    d &&
    pinned.callId === slot.call_id &&
    pinned.playbackId === slot.readback_playback_id &&
    pinned.playbackSequence === armed.sequence &&
    pinned.playbackGeneration === armed.generation &&
    pinned.armedAtInputEpoch === slot.input_epoch &&
    p.voiceSessionId === slot.voice_session_id &&
    present(p.proposalId) &&
    p.proposalId === slot.proposal_id &&
    present(p.intentId) &&
    p.intentId === slot.intent_id &&
    present(p.operationRef) &&
    p.operationRef === slot.operation_ref &&
    p.status === "awaiting_confirmation" &&
    p.status === slot.proposal_status &&
    p.effect === "create_booking" &&
    p.effect === d.effect &&
    p.confirmationPurpose === "create_booking" &&
    present(p.proposalRef) &&
    p.proposalRef === slot.proposal_ref &&
    p.proposalRef === d.proposal_ref &&
    Number.isSafeInteger(p.proposalVersion) &&
    p.proposalVersion > 0 &&
    p.proposalVersion === d.proposal_version &&
    p.authoritativeReadback === d.authoritative_readback &&
    Date.parse(p.expiresAt) === Date.parse(d.expires_at) &&
    present(d.readback_playback_id) &&
    d.readback_playback_id === pinned.playbackId &&
    d.confirmation_id === armed.confirmation &&
    d.confirmation_id === slot.confirmation_id &&
    playback.playbackGeneration === armed.generation &&
    slot.proposal_current === true &&
    slot.route_matches === true &&
    slot.decision === null &&
    slot.receipt_status === null &&
    slot.order_id === null
  );
}

function armedBy(ack) {
  if (
    ack?.kind !== "confirmation_readback" ||
    ack.data?.armed !== true ||
    !present(ack.confirmation_id) ||
    (ack.data.confirmation_id ?? ack.data.confirmationId) !==
      ack.confirmation_id
  )
    return;
  return {
    session: ack.session_id,
    confirmation: ack.confirmation_id,
    sequence: ack.data.playback_sequence ?? ack.data.playbackSequence,
    generation: ack.data.playback_generation ?? ack.data.playbackGeneration,
  };
}

function questionBranch(text, history) {
  const norm = words(text);
  // 1. Explicitly unsupported facts must never be fabricated or routed elsewhere.
  if (
    /入口|出口|門口|門外|門前|大門|側門|後門|前門|正門|北門|南門|東門|西門|(?:哪(?:一?[個扇道邊側面]?的?)?|幾號|什麼)門(?!牌)|哪一?側|大廳|幾樓|樓層|哪一?個?(?:棟|館|樓|層)|地下室|停車場/u.test(
      norm,
    )
  )
    return "entrance";
  if (
    /輪椅|特殊需求|兒童座椅|安全座椅|行李|寵物|導盲犬|無障礙|車型|車種|車款|幾人座|哪種車|什麼車|休旅|七人座|九人座|多元計程車|計程車類型|付款|付現|刷卡|發票|統編/u.test(
      norm,
    )
  )
    return "needs";
  if (/電話|聯絡|連絡|聯係|聯繫|手機|姓名|貴姓|怎麼稱呼|本人搭/u.test(norm))
    return "contact";

  // 2. Wrong place, edit intent, negation, wrong count, or reservation claim -> correct.
  if (
    /中壢|中山路|中央路|松山機場|桃園機場|台北車站|板橋|東三門|西門町|仁愛路|文華路|更正|改成|改為|修改|改去|改到|換成|換到|不要|不是|不對|沒有|沒要|取消|不用/u.test(
      norm,
    )
  )
    return "correct";
  const streets = norm.match(/[\p{Script=Han}]{1,4}[路街]/gu) ?? [];
  if (streets.some((s) => !s.endsWith("松壽路") && !s.endsWith("園區街")))
    return "correct";
  if (/(?:2|兩|二|3|三|4|四|5|五|6|六)(?:位|名|個人|人)/u.test(norm))
    return "correct";
  if (/(?:明天|後天|下週)|(?:預約.{0,6}(?:對嗎|正確嗎|是嗎))/u.test(norm))
    return "correct";

  // 3. Classify on B01's actual question cues rather than policy.mjs coarse slots.
  const confirmPhrasing = /確認|正確|核對|對嗎|是嗎/u;
  const asksArrivalTime =
    /(?:幾點|什麼時候|何時|時間).{0,3}(?:下車|到達|抵達)|(?:下車|到達|抵達).{0,3}(?:幾點|什麼時候|何時|時間)|(?:幾點|什麼時候|何時)(?:要|會|能|將|可以)?到(?!哪|.{0,4}(?:接|載|上車|出發))|(?:南港|園區街|目的地|終點).{0,4}(?:幾點|什麼時候|何時|時間)/u.test(
      norm,
    );
  if (asksArrivalTime) return "pardon";
  const hasTimingAsk =
    /幾點|什麼時候|何時|(?:上車|出發|用車|搭車|叫車|派車|預約|預定|接送|什麼|哪一?個?|確認|請問.{0,3})時間|時間(?:是|為|要|嗎|呢|對嗎|正確嗎|怎麼|如何)|(?:現在|馬上|立即|即時)(?:就|要|就要|可以|就可以|需要)?(?:出發|上車|叫車|用車|搭車|派車|安排|接您|接你)(?!的)|(?:現在|馬上|立即|即時).{0,4}(?:還是|或).{0,4}(?:預約|預定)|(?:預約|預定).{0,4}(?:還是|或).{0,4}(?:現在|馬上|立即|即時)|(?:是|要|請問)(?:現在|馬上|立即|即時)的?(?:嗎|對嗎|正確嗎|是嗎)|(?:預約|預定)(?:還是|或|嗎|對嗎|正確嗎|是嗎|叫車|用車|出發|上車|時間)/u.test(
      norm,
    );
  const hasPickupLocationCue =
    /(?:出發地|起點|目前位置|上車地點|上車地址|接送地點|接送地址|從哪|哪裡上車|哪邊上車|哪兒上車|在哪上車|哪裡出發|哪邊出發|在哪出發|哪裡接|到哪接|哪邊接|上車在哪)/u.test(
      norm,
    ) ||
    (/上車|出發|接您|接你|載您|載你/u.test(norm) &&
      /哪|地點|地址|位置|幾號|門牌/u.test(norm));
  const hasPickupAsk =
    hasPickupLocationCue || (!hasTimingAsk && /松壽路|信義區/u.test(norm));
  const hasDropoffAsk =
    /(?:目的地|下車地點|下車地址|(?:去|到)哪(?![裡邊兒]?(?:來|去|幫您|幫你)?(?:接|載|上車|出發)|(?:一?個)?(?:地點|位置|地址)(?:接|載|上車|出發))|前往|終點|下車在哪|哪裡下車|哪邊下車|在哪下車)/u.test(
      norm,
    ) ||
    (/下車/u.test(norm) && /哪|地點|地址|位置|幾號|門牌/u.test(norm)) ||
    (!hasTimingAsk && /南港|園區街/u.test(norm));
  const hasPartyAsk =
    /(?:幾(?:位|名|個?人)|人數|幾位乘客|多少人|幾個人搭|1位乘客|乘客幾位|乘客數)/u.test(
      norm,
    );

  // 4. Resolve unique field, keeping affirm/clarification guards strict.
  let field = null;
  if (hasPickupAsk && hasDropoffAsk && !hasPartyAsk && !hasTimingAsk) {
    field = "route";
  } else {
    const active = [
      hasPickupAsk && "pickup",
      hasDropoffAsk && "dropoff",
      hasPartyAsk && "party",
      hasTimingAsk && "timing",
    ].filter(Boolean);
    if (active.length > 1) return "pardon";
    if (active.length === 1) field = active[0];
  }

  if (field) {
    if (confirmPhrasing.test(norm) && history.includes(field)) {
      if (/不清楚|不確定|哪裡|哪邊|哪個|什麼|怎麼|澄清|請說明/u.test(norm))
        return "pardon";
      return "affirm";
    }
    if (field === "route")
      return history.includes("route") ? "repeat" : "route";
    return field;
  }

  // 5. Only an explicit whole-request repeat (or bare repeat right after request)
  //    may replay utt_b01_01; after any follow-up turn a bare repeat asks pardon.
  const explicitFullRepeat =
    /^(?:不好意思|抱歉)?(?:請|麻煩)?(?:再說一次(?:完整|全部|整段)(?:叫車)?(?:需求|訂單|內容)|(?:完整|全部|整段)(?:叫車)?(?:需求|訂單|內容)?再說一次)$/u.test(
      norm,
    );
  const bareRepeat = /^(?:請|麻煩)?再說一次$/u.test(norm);
  if (explicitFullRepeat) return "request";
  if (bareRepeat) return history.at(-1) === "request" ? "request" : "pardon";

  // 6. Generic confirmation phrasing without a specific field requests full readback.
  if (confirmPhrasing.test(norm)) return "repeat";
  return "pardon";
}

function heardAudio(directory, start, end) {
  const expected = resolve(
    realpathSync(directory),
    "heard-" + start.id + ".wav",
  );
  if (realpathSync(end.audio.path) !== expected) throw Error();
  const wav = readFileSync(expected);
  if (digestBytes(wav) !== end.audio.sha256) throw Error();
  const { pcm, format } = inspectWav(wav);
  if (
    format.channels !== 1 ||
    format.sample_rate_hz !== 8000 ||
    format.frame_count % 160 ||
    format.duration_ms !== end.audio.duration_ms ||
    format.duration_ms > end.atMs - start.atMs
  )
    throw Error();
  return pcm16LeToUlaw(pcm);
}

async function transcribe(bytes, signal) {
  const ear = startListening(signal);
  try {
    ear.write(bytes);
    // The whole WAV is fed after the end event, as in caller.recognize.
    return await ear.finish(60_000);
  } finally {
    ear.stop();
  }
}

// For an armed summary, currentPlayback().readback must carry the Worker
// playbackId, the actual TTS input's scriptSha256 and two Uint8Arrays:
// renderedPcmu from that render and receivedPcmu from this call's ordered
// inbound RTP payloads. Neither may be derived from the other or from ASR.
// Bind after admission and recording consent. Frames are the append-only
// onFrame feed of ONE createUaCaller, starting with "calling". Only that
// first frame carries a SIP Call-ID. The DB call_id is a different identity.
function bind(
  rows,
  {
    ua,
    frames,
    directory,
    callId,
    channel,
    sessionId,
    dbCallId,
    clock,
    signal,
    currentPlayback,
    modules,
    run,
    fixture,
    readback,
    observer,
    intent,
    simulateRecognition,
  },
) {
  if (![callId, channel, sessionId, dbCallId].every(present))
    throw Error("missing_binding");
  const simulation = simulateRecognition !== undefined;
  const history = [];
  const trace = [];
  let sent,
    busy = false,
    stopped = false;
  const read = () => modules.readSlot(run, fixture, channel);
  // observeBookingApi keeps successful HTTP exchanges in arrival order.
  // Never select one of several presentations or acknowledgements by guess.
  function snapshot() {
    const observed = observer.exchanges.filter(
      (e) =>
        e.session_id === sessionId &&
        (e.kind === "confirmation_readback" ||
          e.name === "present_confirmation" ||
          e.name === "respond_to_confirmation"),
    );
    const [presentation, ack] = observed;
    if (
      observed.length &&
      (observed.length !== 2 ||
        presentation.kind !== "tool_execution" ||
        presentation.name !== "present_confirmation" ||
        presentation.context?.voiceSessionId !== sessionId ||
        presentation.data?.outcome !== "ok" ||
        !presentation.data.data ||
        ack.kind !== "confirmation_readback")
    )
      return null;
    return structuredClone({
      ...currentPlayback(),
      present: presentation?.data.data,
      ack,
    });
  }
  const feed = () =>
    frames.filter((f) => f.type !== "rtp" && f.type !== "speech_heard");

  async function step(row) {
    const first = !sent;
    const startTime = clock.now();
    const answer = intent();
    const events = structuredClone(feed());
    const playback = snapshot();
    const [calling, answered] = events;
    if (
      !time(startTime) ||
      signal.aborted ||
      calling?.type !== "calling" ||
      calling.callId !== callId ||
      answered?.type !== "answered" ||
      answered.status !== 200 ||
      answered.atMs < calling.atMs ||
      frames.some((f) => f.callId !== undefined && f.callId !== callId) ||
      !frames.some(
        (f) => f.type === "rtp" && f.direction === "pbx_to_ua_rtp",
      ) ||
      events.some(
        (f) =>
          !time(f.atMs) ||
          f.atMs > startTime ||
          ![
            "calling",
            "answered",
            "speech_started",
            "speech_ended",
            "played",
          ].includes(f.type),
      ) ||
      playback?.callId !== callId ||
      playback.sessionId !== sessionId ||
      playback.ready !== true ||
      playback.busy !== false ||
      playback.drained !== true ||
      playback.interrupted !== false
    )
      return "unbound_call";

    let end;
    if (first) {
      // Notice/DTMF belong to the same UA but are not booking questions.
      if (
        playback.phase !== "admitted" ||
        events
          .slice(2)
          .some(
            (f, i) => f.type !== (i % 2 ? "speech_ended" : "speech_started"),
          ) ||
        events.length % 2
      )
        return "not_admitted";
    } else {
      const [played, start, last, extra] = events.slice(sent.cursor);
      end = last;
      if (
        played?.type !== "played" ||
        played.sha256 !== sent.sha ||
        !time(played.startedAtMs) ||
        played.startedAtMs < sent.atMs ||
        played.atMs < played.startedAtMs ||
        start?.type !== "speech_started" ||
        start.atMs < played.atMs ||
        !Number.isSafeInteger(start.id) ||
        start.id <= sent.lastId ||
        end?.type !== "speech_ended" ||
        end.id !== start.id ||
        extra ||
        playback.phase !== "completed" ||
        playback.speechId !== end.id ||
        playback.startedAtMs !== start.atMs ||
        playback.audioSha256 !== end.audio?.sha256 ||
        !time(playback.atMs) ||
        playback.atMs <= start.atMs ||
        !present(end.audio?.sha256) ||
        !/^[a-f0-9]{64}$/u.test(end.audio.sha256) ||
        playback.atMs > startTime ||
        !Number.isSafeInteger(playback.playbackGeneration) ||
        playback.playbackGeneration < sent.generation
      )
        return "incomplete_playback";
      row.speech_id = end.id;
      row.played_sha256 = played.sha256;
      row.heard_sha256 = end.audio.sha256;
      row.started_ms = start.atMs;
      row.ended_ms = end.atMs;
      row.generation = playback.playbackGeneration;
    }

    const slot = structuredClone(await read());
    if (
      slot?.voice_session_id !== sessionId ||
      slot.call_id !== dbCallId ||
      slot.control_owner !== "ai" ||
      slot.media_state !== "active" ||
      ![
        "admitted",
        "greeting",
        "collecting",
        "resolving",
        "confirming",
      ].includes(slot.dialog_state) ||
      slot.handoff_queued !== false ||
      (sent &&
        (slot.session_version < sent.version ||
          slot.input_epoch < sent.epoch)) ||
      !time(slot.session_version) ||
      !time(slot.input_epoch) ||
      slot.input_epoch !== playback.inputEpoch
    )
      return "unbound_session";
    row.epoch = slot.input_epoch;
    row.version = slot.session_version;

    const unchanged = () =>
      intent() === answer &&
      !signal.aborted &&
      isDeepStrictEqual(playback, snapshot()) &&
      isDeepStrictEqual(events, feed());
    const summary = slot.confirmation_state === "awaiting_answer";
    let bytes, question;
    if (end) {
      try {
        bytes = heardAudio(directory, events.at(-2), end);
      } catch {
        return "invalid_audio";
      }
      row.pcmu_sha256 = digestBytes(bytes);
    }
    // Without a reference an ASR result can diagnose unexpected speech,
    // but can never authorize an answer to a presentation.
    if (end && (!summary || simulation || !playback.readback)) {
      try {
        question = await (simulation ? simulateRecognition : transcribe)(
          bytes,
          signal,
        );
      } catch {
        return "recognition_error";
      }
      if (!present(question) || !words(question)) return "asr_empty";
      row.recognition_sha256 = digestBytes(question);
      if (!unchanged()) return "turn_changed";
    }

    let pinned;
    if (
      !summary &&
      (slot.confirmation_state !== "absent" ||
        slot.active_confirmation_id ||
        playback.present ||
        playback.ack)
    )
      return "pending_confirmation";
    const armed = armedBy(playback.ack);
    let branch;
    try {
      branch = nextTurn({
        scenario: answer === "reject" ? "B01-reject" : "B01",
        history,
        session: slot,
        ready: playback.ready,
        drained: playback.drained,
        question,
        armed,
      });
    } catch {
      return "branch_limit";
    }
    if (!branch) return "no_branch";
    if (sent && sent.intent !== "confirm" && answer === "confirm")
      return "changed_intent";
    if (summary) {
      if (
        !end ||
        !armed ||
        !time(playback.presentedAtMs) ||
        playback.presentedAtMs < events.at(-3).atMs ||
        playback.presentedAtMs > playback.startedAtMs ||
        !time(playback.armedAtMs) ||
        playback.armedAtMs < playback.atMs ||
        playback.armedAtMs > startTime
      )
        return "unbound_playback";
      pinned = structuredClone(
        await modules.capturePresentation(run, slot, armed),
      );
      if (!boundPresentation(slot, pinned, playback, armed))
        return "stale_proposal";
      const p = pinned.proposal;
      row.proposal_sha256 = digestBytes(p.proposalRef);
      row.proposal_version = p.proposalVersion;
      row.playback_sha256 = digestBytes(pinned.playbackId);
      row.confirmation_sha256 = digestBytes(armed.confirmation);
      row.script_sha256 = digestBytes(p.authoritativeReadback);
      row.sequence = armed.sequence;
      row.presented_ms = playback.presentedAtMs;
      row.completed_ms = playback.atMs;
      row.armed_ms = playback.armedAtMs;
      if (!matchesRequest(p.payload)) {
        Object.assign(row, relation("correct"));
        return "wrong_booking";
      }
      const heard = simulation
        ? !/[0-9][.,][0-9]/u.test(question) &&
          words(p.authoritativeReadback) === words(question)
        : heardReadback(playback.readback, pinned, bytes, row);
      const reason = heard ? checkSummary(p, answer) : "readback_mismatch";
      if (reason) {
        Object.assign(
          row,
          relation(reason === "readback_mismatch" ? "unclear" : "correct"),
        );
        return reason;
      }
      if (answer !== branch)
        branch = answer === "correct" ? "correct" : "unclear";
    } else if (!first) {
      branch = questionBranch(question, history);
      if (
        (branch === "pardon" &&
          history.filter((t) => t === "pardon").length >= 2) ||
        history.filter((t) => t === branch).length >= 3
      )
        return "branch_limit";
    }

    const stage = first ? "first" : summary ? "post_readback" : "pre_readback";
    const choice = rows.find((r) => r.branch === branch);
    if (!choice) return "no_branch";
    if (
      Array.isArray(choice.allowed_stages) &&
      !choice.allowed_stages.includes(stage)
    )
      return "wrong_stage";
    Object.assign(row, relation(branch), {
      origin: choice.origin,
      ...(choice.category && { category: choice.category }),
      ...(choice.catalog_version && {
        catalog_version: choice.catalog_version,
      }),
      ...(choice.text_sha256 && { text_sha256: choice.text_sha256 }),
    });
    if (!choice.media) return choice.reason;
    const expires = Date.parse(playback.present?.expires_at);
    const inTime = () => expires > Date.now() + choice.duration_ms;
    if (summary) {
      if (!unchanged()) return "turn_changed";
      if (!inTime()) return "expired_proposal";
      await readback.beforeAnswer(channel, armed);
      // readSlot does not project the addresses or other payload fields.
      // Recheck the repository record as well as the slot after the hook.
      const current = await modules.capturePresentation(run, slot, armed);
      if (!isDeepStrictEqual(current, pinned)) return "stale_proposal";
    }
    // ASR, evidence capture and DB reads can all yield to a new input,
    // cancellation, handoff or superseding proposal. Consume only once.
    const latest = await read();
    const now = clock.now();
    if (
      !isDeepStrictEqual(slot, latest) ||
      !unchanged() ||
      !time(now) ||
      now < startTime
    )
      return "turn_changed";
    if (summary && !inTime()) return "expired_proposal";
    const media = choice.media;
    row.original_sha256 = media.original_sha256;
    row.transcoded_sha256 = media.transcoded_sha256;
    row.at_ms = now;
    sent = {
      cursor: events.length,
      intent: answer,
      version: slot.session_version,
      epoch: slot.input_epoch,
      atMs: now,
      sha: media.transcoded_sha256,
      lastId: events.at(-1).id ?? 0,
      generation: playback.playbackGeneration ?? 1,
    };
    history.push(branch);
    stopped = summary;
    if (!simulation) ua.play(structuredClone(media));
    return null;
  }

  return {
    evidence: () => structuredClone(trace),
    async reply() {
      if (stopped || busy)
        return { status: "blocked", reason: stopped ? "stopped" : "busy" };
      busy = true;
      const row = {
        simulation,
        call_sha256: digestBytes(callId),
        session_sha256: digestBytes(sessionId),
        channel_sha256: digestBytes(channel),
        db_call_sha256: digestBytes(dbCallId),
      };
      let reason;
      try {
        reason = await step(row);
      } catch {
        reason = "source_error";
      } finally {
        busy = false;
      }
      if (reason) stopped = true;
      row.status = reason ? "blocked" : simulation ? "would_play" : "sent";
      if (reason) row.reason = reason;
      trace.push(row);
      return structuredClone(row);
    },
  };
}
